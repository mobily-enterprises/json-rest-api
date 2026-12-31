import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createFieldTypesApi, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { cleanTables } from './helpers/test-utils.js'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { RestApiValidationError } from '../lib/rest-api-errors.js'

const tables = { contacts: 'field_type_contacts' }
const token = '3f1c2a4e-9b7d-4c1e-8f00-0123456789ab'
const rejectsWith = (promise, rule, pattern) => assert.rejects(promise, error => {
  const cause = error instanceof RestApiValidationError ? error : error.cause
  return cause instanceof RestApiValidationError &&
    (rule === null || cause.details.violations.some(violation => violation.rule === rule)) &&
    pattern.test(cause.message)
})

describe(`Field types and retired fields (${storageMode.mode})`, () => {
  let fixture, spare
  const contacts = () => fixture.api.resources.contacts
  // Declarations that fail to compile write nothing, so one spare database
  // serves them all instead of a new database for each.
  const register = fields => createFieldTypesApi(spare.knex, { fields })
  const post = attributes => contacts().post({ document: { data: { type: 'contacts', attributes } } })
  const names = async filters => (await contacts().query({ queryParams: { filters, sort: ['id'] } })).data.map(row => row.attributes.name)

  before(async () => {
    fixture = await createConformanceFixture({ createApi: createFieldTypesApi, tables })
    spare = await createTestDatabase()
  })
  beforeEach(async () => { await fixture.reset() })
  after(async () => {
    try { await fixture?.close() } finally {
      try { await spare?.close() } finally { if (spare) storageMode.clearRegistry(spare.knex) }
    }
  })

  it('stores and filters email and uuid fields as strings', async () => {
    const created = await post({ name: 'Ann', email: ' ann@example.com ', token })
    assert.equal(created.data.attributes.email, 'ann@example.com')
    assert.equal(created.data.attributes.token, token)
    await post({ name: 'Bob', email: 'bob@test.org', token: null })

    assert.deepEqual(await names({ email: 'bob@test.org' }), ['Bob'])
    assert.deepEqual(await names({ token }), ['Ann'])
    // Partial matches search fragments, which are not addresses.
    assert.deepEqual(await names({ emailContains: 'example' }), ['Ann'])
  })

  it('stores a number field as the double the number is, on every database', async () => {
    // Past a float(8,2) column's range, with more digits than single precision keeps, and below its 2 decimals.
    const values = [1234567.891, 0.001, -98765432.125]
    for (const score of values) {
      const created = await post({ name: 'Ann', score })
      assert.equal(created.data.attributes.score, score)
      assert.equal((await contacts().get({ id: created.data.id })).data.attributes.score, score)
    }
  })

  it('rejects malformed emails and uuids on writes and equality filters', async () => {
    await rejectsWith(post({ name: 'Ann', email: 'not-an-email' }), null, /validation failed/i)
    await rejectsWith(post({ name: 'Ann', token: '1234' }), null, /validation failed/i)
    await rejectsWith(post({ name: 'Ann', email: 42 }), null, /validation failed/i)
    await assert.rejects(names({ email: 'example' }), RestApiValidationError)
  })

  it('says which format a malformed email or uuid must take, with the cast rule', async () => {
    const email = 'Must be an email address such as name@example.com, at most 254 characters'
    const uuid = 'Must be a UUID such as 123e4567-e89b-12d3-a456-426614174000'
    for (const [attributes, field, message] of [
      [{ email: 'not-an-email' }, 'email', email],
      [{ email: 42 }, 'email', email],
      [{ email: `${'a'.repeat(250)}@b.com` }, 'email', email],
      [{ token: '1234' }, 'token', uuid]
    ]) {
      await assert.rejects(post({ name: 'Ann', ...attributes }), error => {
        const failure = error instanceof RestApiValidationError ? error : error.cause
        assert.deepEqual(failure.details.violations, [{ field: `data.attributes.${field}`, rule: 'TYPE_CAST_FAILED', message }], JSON.stringify(attributes))
        return true
      })
    }
  })

  it('refuses a long email in time that grows with its length, and any email over 254 characters', async () => {
    // Each dot after the @ is a place the domain could split; the space at the end fails every one.
    const hostile = 'a@' + 'a.'.repeat(30000) + ' x'
    const started = performance.now()
    await rejectsWith(post({ name: 'Ann', email: hostile }), null, /validation failed/i)
    await assert.rejects(names({ email: hostile }), RestApiValidationError)
    const elapsed = performance.now() - started
    // Trying each split takes seconds here; one pass over 60 KB takes milliseconds.
    assert.ok(elapsed < 2000, `refusing two 60 KB emails took ${Math.round(elapsed)} ms`)

    const local = 'a'.repeat(64)
    const longest = `${local}@${'b'.repeat(254 - 64 - 1 - 4)}.com`
    assert.equal(longest.length, 254)
    assert.equal((await post({ name: 'Ann', email: longest })).data.attributes.email, longest)
    await rejectsWith(post({ name: 'Ann', email: `a${longest}` }), null, /validation failed/i)
    // The domain is two or more labels, none empty: no dot first, last or beside another.
    for (const email of ['a@b.c', 'a@b.c.d', 'a.b@c.d']) assert.equal((await post({ name: 'Ann', email })).data.attributes.email, email)
    for (const email of ['a@b.', 'a@.b', 'a@b', '@b.c', 'a@b@c.d', 'a b@c.d', 'a@.b.c', 'a@b..c', 'a.b@c.d.']) {
      await rejectsWith(post({ name: 'Ann', email }), null, /validation failed/i)
    }
  })

  // The email pattern, as the transport schema exports it.
  const emailPatternSource = () => {
    let source
    JSON.stringify(contacts().vars.schemaInfo.schemaInstance.toJsonSchema({ mode: 'patch' }), (key, value) => {
      if (value?.format === 'email') source = value.pattern
      return value
    })
    assert.equal(typeof source, 'string')
    return source
  }

  it('refuses an email over 254 characters before its pattern runs', async t => {
    const source = emailPatternSource()
    // The test context restores RegExp.prototype.test when the test ends.
    const spy = t.mock.method(RegExp.prototype, 'test')
    const runs = () => spy.mock.calls.filter(call => call.this.source === source).length
    await rejectsWith(post({ name: 'Ann', email: 'not-an-email' }), null, /validation failed/i)
    assert.ok(runs() > 0, 'the pattern checks a short value')
    spy.mock.resetCalls()
    const hostile = 'a@' + 'a.'.repeat(30000) + ' x'
    await rejectsWith(post({ name: 'Ann', email: hostile }), null, /validation failed/i)
    await assert.rejects(names({ email: hostile }), RestApiValidationError)
    assert.equal(runs(), 0, `${runs()} pattern runs for a 60 KB email`)
  })

  it('matches an email in one pass, so ten times the dots take about ten times as long', () => {
    const pattern = new RegExp(emailPatternSource())
    // Each dot after the @ is a place the domain could split; the space at the end fails every one.
    const hostile = dots => 'a@' + 'a.'.repeat(dots) + ' x'
    const fastest = (value, repeats) => {
      let best = Infinity
      for (let run = 0; run < 3; run++) {
        const started = performance.now()
        for (let index = 0; index < repeats; index++) assert.equal(pattern.test(value), false)
        best = Math.min(best, performance.now() - started)
      }
      return best
    }
    const small = hostile(2000)
    const large = hostile(20000)
    fastest(small, 10)
    // Enough repeats that the smaller input takes at least 20 ms, so timer noise does not decide the ratio.
    let repeats = 1
    while (fastest(small, repeats) < 20 && repeats < 1e6) repeats *= 2
    const smallMs = fastest(small, repeats)
    const largeMs = fastest(large, repeats)
    // One pass grows about 10 times; trying every split grows about 100 times.
    assert.ok(largeMs / smallMs < 30, `${repeats} runs: 4 KB in ${smallMs.toFixed(1)} ms, 40 KB in ${largeMs.toFixed(1)} ms`)
  })

  it('exports formats for transport validation', () => {
    const exported = JSON.stringify(contacts().vars.schemaInfo.schemaInstance.toJsonSchema({ mode: 'patch' }))
    assert.match(exported, /"format":"email"/)
    assert.match(exported, /"format":"uuid"/)
  })

  it('rejects field types no casting function exists for when the resource is added', async () => {
    for (const type of ['text', 'float', 'decimal', 'datetime', 'json', 'phone']) {
      await assert.rejects(register({ extra: { type } }), new RegExp(`Field 'extra' in resource 'contacts' has unknown type '${type}'`))
    }
  })

  it('keeps retired values readable and accepts no new ones', async () => {
    await seedStorageAdapterRecords(fixture.knex, contacts().vars.schemaInfo, [
      { id: '1', name: 'Ann', phone: '555-1000' },
      { id: '2', name: 'Bob', phone: '555-2000' }
    ])
    const ann = await contacts().get({ id: '1' })
    assert.equal(ann.data.attributes.phone, '555-1000')
    assert.deepEqual(await names({ phone: '555-2000' }), ['Bob'])

    await rejectsWith(post({ name: 'Cy', phone: '555-3000' }), 'retired_field', /Field 'phone' is retired/)
    await rejectsWith(post({ name: 'Cy', phone: null }), 'retired_field', /Field 'phone' is retired/)
    await rejectsWith(contacts().patch({ id: '1', document: { data: { type: 'contacts', id: '1', attributes: { phone: '1' } } } }), 'retired_field', /retired/)

    // Required and defaultTo no longer apply, and replacement leaves the stored value alone.
    const created = await post({ name: 'Cy' })
    assert.equal(created.data.attributes.phone, null)
    const replaced = await contacts().put({ id: '1', document: { data: { type: 'contacts', id: '1', attributes: { name: 'Ann B' } } } })
    assert.equal(replaced.data.attributes.name, 'Ann B')
    assert.equal(replaced.data.attributes.phone, '555-1000')
  })

  it('refuses to retire relationships and non-boolean flags', async () => {
    await assert.rejects(register({ ownerId: { type: 'id', belongsTo: 'contacts', as: 'owner', retired: true } }), /'ownerId'.*cannot be retired/)
    await assert.rejects(register({ extra: { type: 'string', retired: 'yes' } }), /non-boolean retired option/)
  })

  it('leaves the format out of the JSON Schema of a partial-match search field', () => {
    const exported = contacts().vars.schemaInfo.searchSchemaInstance.toJsonSchema()
    const properties = exported.properties ?? exported
    assert.equal(properties.emailContains.type, 'string')
    assert.equal(Object.hasOwn(properties.emailContains, 'format'), false, JSON.stringify(properties.emailContains))
    assert.equal(Object.hasOwn(properties.emailContains, 'pattern'), false, JSON.stringify(properties.emailContains))
  })

  it('keeps the spaces of an email or uuid declared noTrim, so a padded value is refused', async () => {
    const api = await register({ strict: { type: 'email', noTrim: true, nullable: true }, strictToken: { type: 'uuid', noTrim: true, nullable: true } })
    const create = attributes => api.resources.contacts.post({ document: { data: { type: 'contacts', attributes: { name: 'Ann', ...attributes } } } })
    await rejectsWith(create({ strict: ' ann@example.com ' }), null, /validation failed/i)
    await rejectsWith(create({ strictToken: ` ${token}` }), null, /validation failed/i)
    const created = await create({ strict: 'ann@example.com', strictToken: token, email: ' ann@example.com ' })
    assert.deepEqual([created.data.attributes.strict, created.data.attributes.strictToken, created.data.attributes.email], ['ann@example.com', token, 'ann@example.com'])
  })
})

// Applications' migrations give money fields BIGINT columns, which PostgreSQL
// returns as strings, and MySQL as strings past 2^53.
describe(`Integer fields over BIGINT columns (${storageMode.mode})`, { skip: storageMode.isAnyApi() && 'AnyAPI keeps fields in its own columns' }, () => {
  let database, contacts
  const unsafe = '9007199254740993'
  before(async () => {
    database = await createTestDatabase()
    contacts = (await createFieldTypesApi(database.knex, { fields: { total_minor: { type: 'integer', nullable: true }, ratio: { type: 'number', nullable: true } } })).resources.contacts
    // SQLite has one INTEGER storage class, which its driver reads as a number, and no exact decimals.
    if (databaseClient !== 'better-sqlite3') {
      await database.knex.schema.alterTable('field_type_contacts', table => {
        table.bigInteger('total_minor').nullable().alter()
        table.decimal('ratio', 30, 10).nullable().alter()
      })
    }
  })
  after(async () => { try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) } })
  // The first test asserts the whole collection, so each test starts from an empty table.
  beforeEach(async () => { await cleanTables(database.knex, ['field_type_contacts']) })

  it('reads safe values as numbers through postMany, get, query and patch, and longer ones as strings', async () => {
    const created = await contacts.postMany({ format: 'plain', returning: 'full', data: [{ name: 'Ann', total_minor: 4400 }, { name: 'Bob', total_minor: -1 }] })
    assert.deepEqual(created.data.map(row => row.total_minor), [4400, -1])
    const [ann, bob] = created.data.map(row => row.id)
    assert.equal((await contacts.get({ id: ann, format: 'plain' })).total_minor, 4400)
    assert.deepEqual((await contacts.query({ format: 'plain', queryParams: { sort: ['id'] } })).data.map(row => row.total_minor), [4400, -1])
    assert.equal((await contacts.patch({ id: ann, format: 'plain', returning: 'full', data: { total_minor: 4500 } })).total_minor, 4500)

    // SQLite's driver cannot read a value past 2^53 exactly, so it has no such case.
    if (databaseClient === 'better-sqlite3') return
    await database.knex('field_type_contacts').where('id', bob).update({ total_minor: unsafe })
    assert.equal((await contacts.get({ id: bob, format: 'plain' })).total_minor, unsafe)
    assert.deepEqual((await contacts.query({ format: 'plain', queryParams: { sort: ['id'] } })).data.map(row => row.total_minor), [4500, unsafe])
    // Past 2^53 a value stays a string even when a number prints back the same digits.
    for (const value of ['9007199254740991', '-9007199254740991']) {
      await database.knex('field_type_contacts').where('id', bob).update({ total_minor: value })
      assert.equal((await contacts.get({ id: bob, format: 'plain' })).total_minor, Number(value), value)
    }
    for (const value of ['9007199254740992', '-9007199254740994', '1000000000000000000']) {
      await database.knex('field_type_contacts').where('id', bob).update({ total_minor: value })
      assert.equal((await contacts.get({ id: bob, format: 'plain' })).total_minor, value, value)
    }
  })

  it('reads a decimal column into a number field as a number only when the number holds it exactly', { skip: databaseClient === 'better-sqlite3' && 'SQLite has no exact decimal column' }, async () => {
    const [row] = (await contacts.postMany({ format: 'plain', returning: 'full', data: [{ name: 'Cy', ratio: 12.5 }] })).data
    // The column returns '12.5000000000'.
    assert.equal(row.ratio, 12.5)
    const exact = '1234567890123.4567890123'
    await database.knex('field_type_contacts').where('id', row.id).update({ ratio: exact })
    assert.equal((await contacts.get({ id: row.id, format: 'plain' })).ratio, exact)
  })
})
