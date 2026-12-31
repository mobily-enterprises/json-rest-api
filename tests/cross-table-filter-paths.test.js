import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createAggregateApi, createCrossTableFilterApi, registerResourceDeclarations, registerSchemaDeclaration } from './fixtures/api-configs.js'
import { databaseClient, useRefusalDatabase } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { refusalOf } from './helpers/test-utils.js'
import { measureStatements } from './helpers/measure-statements.js'
import { RestApiConfigurationError, RestApiResourceError } from '../lib/rest-api-errors.js'
import { createSystemContext } from '../lib/system-context.js'

const tables = { people: 'cross_table_people', documents: 'cross_table_documents', notes: 'cross_table_notes', remarks: 'cross_table_remarks', memos: 'cross_table_memos' }

describe(`Cross-table filter paths (${storageMode.mode})`, () => {
  let fixture
  before(async () => { fixture = await createConformanceFixture({ createApi: createCrossTableFilterApi, tables, apiOptions: { searchPaths: true } }) })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })

  it('matches a reverse polymorphic path only through rows whose type names the parent resource', async () => {
    const person = await fixture.seed('people', { name: 'Ada' })
    const note = await fixture.seed('notes', { name: 'Memo' })
    assert.equal(note.id, person.id)
    await fixture.seed('remarks', { name: 'on-note' }, { subject: { data: { type: 'notes', id: note.id } } })
    await fixture.seed('remarks', { name: 'on-person' }, { subject: { data: { type: 'people', id: person.id } } })
    const matching = name => fixture.api.resources.people.query({ queryParams: { filters: { remarkName: name } } })
    assert.deepEqual((await matching('on-person')).data.map(record => record.id), [person.id])
    assert.deepEqual((await matching('on-note')).data, [])
  })

  it('matches a reverse polymorphic path whose id field holds numbers', async () => {
    const person = await fixture.seed('people', { name: 'Ada' })
    await fixture.seed('people', { name: 'Bob' })
    await fixture.seed('memos', { name: 'about-ada' }, { about: { data: { type: 'people', id: person.id } } })
    const matching = await fixture.api.resources.people.query({ queryParams: { filters: { memoName: 'about-ada' } } })
    assert.deepEqual(matching.data.map(record => record.id), [person.id])
  })

  it('filters by a polymorphic id kept as text that names a numeric id', async () => {
    const person = await fixture.seed('people', { name: 'Ada' })
    await fixture.seed('remarks', { name: 'on-person' }, { subject: { data: { type: 'people', id: person.id } } })
    await fixture.seed('remarks', { name: 'elsewhere' })
    const matching = await fixture.api.resources.remarks.query({ queryParams: { filters: { subjectId: String(person.id) } } })
    assert.deepEqual(matching.data.map(record => record.attributes.name), ['on-person'])
  })

  it('filters through a polymorphic subject kept as text to targets with numeric ids, and on through their belongsTo', async () => {
    const ada = await fixture.seed('people', { name: 'Ada' })
    const bob = await fixture.seed('people', { name: 'Bob' })
    const note = await fixture.seed('notes', { name: 'Memo' }, { person: { data: { type: 'people', id: ada.id } } })
    await fixture.seed('remarks', { name: 'on-note' }, { subject: { data: { type: 'notes', id: note.id } } })
    await fixture.seed('remarks', { name: 'on-ada' }, { subject: { data: { type: 'people', id: ada.id } } })
    await fixture.seed('remarks', { name: 'on-bob' }, { subject: { data: { type: 'people', id: bob.id } } })
    const matching = async name => (await fixture.api.resources.remarks.query({ queryParams: { filters: { subjectPersonName: name } } }))
      .data.map(record => record.attributes.name).sort()
    assert.deepEqual(await matching('Ada'), ['on-ada', 'on-note'])
    assert.deepEqual(await matching('Bob'), ['on-bob'])
  })

  it('filters through a hasMany with one semi-join, no DISTINCT over the parent row, the same page and count at 5 and 500 children', async () => {
    const counts = []
    for (const children of [5, 500]) {
      await fixture.reset()
      const ada = await fixture.seed('people', { name: 'Ada', profile: { role: 'author' } })
      const bob = await fixture.seed('people', { name: 'Bob', profile: { role: 'editor' } })
      const cy = await fixture.seed('people', { name: 'match', profile: null })
      const note = (person, name) => ({ type: 'notes', attributes: { name }, relationships: { person: { data: { type: 'people', id: person.id } } } })
      await fixture.api.resources.notes.postMany({
        document: { data: [...Array.from({ length: children }, () => note(ada, 'match')), note(bob, 'other'), note(bob, 'match')] },
        returning: 'none'
      })
      const page = queryParams => fixture.api.resources.people.query({ queryParams: { ...queryParams, sort: ['name'], page: { number: 1, size: 10 } } })
      const measured = await measureStatements(fixture.knex, () => page({ filters: { noteName: 'match' } }))
      assert.deepEqual(measured.result.data.map(record => record.id), [ada.id, bob.id], `${children} children`)
      assert.deepEqual(measured.result.data.map(record => record.attributes.profile), [{ role: 'author' }, { role: 'editor' }])
      assert.equal(measured.result.meta.pagination.total, 2)
      const reads = measured.sql.filter(sql => /cross_table_notes|any_records/.test(sql) && /^select/i.test(sql))
      assert.ok(reads.length > 0, measured.sql.join('\n'))
      for (const sql of reads) assert.doesNotMatch(sql, /select distinct /i, sql)
      counts.push(measured.statements)
      // A parent with no children still matches through its own field of a oneOf, as before.
      const either = await page({ filters: { nameOrNote: 'match' } })
      assert.deepEqual(either.data.map(record => record.id), [ada.id, bob.id, cy.id])
      assert.equal(either.meta.pagination.total, 3)
    }
    assert.equal(counts[0], counts[1], 'the statements sent do not grow with the children')
  })
})

// Customers autofiltered by workspace, with a hasMany of sales, autofiltered too.
describe(`One-to-many filter semi-joins read only the caller's rows (${storageMode.mode})`, () => {
  let fixture
  before(async () => { fixture = await createConformanceFixture({ createApi: createAggregateApi, tables: { customers: 'aggregate_customers', sales: 'aggregate_sales' } }) })
  after(async () => { await fixture?.close() })

  it('scopes the semi-join\'s own resource as the read is, not over the whole table', async () => {
    await fixture.reset()
    const seeding = { context: createSystemContext('seed customers and sales of two workspaces') }
    const acme = await fixture.seed('customers', { name: 'Acme', workspace: 'w1' }, undefined, seeding)
    const globex = await fixture.seed('customers', { name: 'Globex', workspace: 'w2' }, undefined, seeding)
    for (const [customer, workspace] of [[acme, 'w1'], [globex, 'w2']]) {
      await fixture.seed('sales', { region: 'north', amount: 1, units: 1, workspace }, { customer: { data: { type: 'customers', id: customer.id } } }, seeding)
    }
    const reads = []
    // The read (and its count): the statements that bind the filter's value.
    const record = query => { if (/^select/i.test(query.sql) && query.bindings?.includes('north')) reads.push(query) }
    fixture.knex.on('query', record)
    let result
    try {
      result = await fixture.api.resources.customers.query({ queryParams: { filters: { saleRegion: 'north' } } }, { workspace: 'w1' })
    } finally { fixture.knex.removeListener('query', record) }
    assert.deepEqual(result.data.map(customer => customer.id), [acme.id])
    assert.ok(reads.length > 0)
    for (const read of reads) assert.match(read.sql, /in \(select/i, 'the read filters through a semi-join')
    // Each source names the caller's workspace: the read's customers, the semi-join's customers and its sales, three
    // for each time the statement holds the filter (a storage may read the filtered rows twice in one statement).
    const count = (read, value) => read.bindings.filter(binding => binding === value).length
    for (const read of reads) assert.equal(count(read, 'w1'), 3 * count(read, 'north'), `${read.sql} ${JSON.stringify(read.bindings)}`)
  })
})

// The plan nodes of a statement, read with sequential scans off: a node that seeks a table's index says so in `Index Cond`.
async function planNodes (knex, { sql, bindings }) {
  return knex.transaction(async trx => {
    await trx.raw('set local enable_seqscan = off')
    const [{ 'QUERY PLAN': [plan] }] = (await trx.raw(`explain (format json) ${sql.replace(/\$\d+/g, '?')}`, bindings)).rows
    const nodes = []
    const walk = node => { nodes.push(node); for (const child of node.Plans || []) walk(child) }
    walk(plan.Plan)
    return nodes
  })
}

// SQLite and MySQL compare text with a number by their own coercion; PostgreSQL is the database the cast is sent to.
const postgresTables = databaseClient === 'pg' ? storageMode.only('knex', 'AnyAPI keeps every id as text') : { skip: 'only PostgreSQL casts an id comparison' }
describe('Polymorphic text ids naming integer ids on PostgreSQL', postgresTables, () => {
  let fixture
  before(async () => { fixture = await createConformanceFixture({ storage: 'knex', createApi: createCrossTableFilterApi, tables, apiOptions: { searchPaths: true } }) })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })

  it('matches only the decimal text of the id, as a text comparison does, and refuses no stored text', async () => {
    const ada = await fixture.seed('people', { name: 'Ada' })
    await fixture.seed('remarks', { name: 'canonical' }, { subject: { data: { type: 'people', id: ada.id } } })
    // Text the API never writes for an id, stored as another program could: none of it names Ada.
    await fixture.knex('cross_table_remarks').insert([['padded', `0${ada.id}`], ['spaced', ` ${ada.id}`], ['signed', `+${ada.id}`],
      ['decimal', `${ada.id}.0`], ['negative zero', '-0'], ['past bigint', '99999999999999999999'], ['word', 'ada']]
      .map(([name, subjectId]) => ({ name, subject_type: 'people', subject_id: subjectId })))
    const names = async filters => (await fixture.api.resources.remarks.query({ queryParams: { filters } })).data.map(record => record.attributes.name)
    assert.deepEqual(await names({ subjectPersonName: 'Ada' }), ['canonical'])
    assert.deepEqual(await names({ subjectId: ada.id }), ['canonical'])
    assert.deepEqual((await fixture.api.resources.people.query({ queryParams: { filters: { remarkName: 'padded' } } })).data, [])
  })

  it('seeks the primary key of the target from a text polymorphic id', async () => {
    const ada = await fixture.seed('people', { name: 'Ada' })
    await fixture.seed('remarks', { name: 'on-ada' }, { subject: { data: { type: 'people', id: ada.id } } })
    const reads = []
    const record = query => { if (/^select/i.test(query.sql) && query.sql.includes('cross_table_remarks')) reads.push(query) }
    fixture.knex.on('query', record)
    try {
      const result = await fixture.api.resources.remarks.query({ queryParams: { filters: { subjectId: ada.id } } })
      assert.deepEqual(result.data.map(row => row.attributes.name), ['on-ada'])
    } finally { fixture.knex.removeListener('query', record) }
    const [read] = reads.filter(entry => entry.sql.includes('cross_table_people'))
    assert.ok(read, reads.map(entry => entry.sql).join('\n'))
    const nodes = await planNodes(fixture.knex, read)
    const seeksPeople = node => node['Index Cond'] && (node['Relation Name'] === 'cross_table_people' || node['Index Name']?.startsWith('cross_table_people'))
    assert.ok(nodes.some(seeksPeople), `${read.sql}\n${JSON.stringify(nodes, null, 1)}`)
  })
})

// A string primary key under its own idProperty, with no declared id field: its stored kind is not known, so the
// comparison is the text one on every database, and PostgreSQL is sent no bigint cast of a text id.
describe(`Polymorphic text ids naming a string primary key no field declares (${storageMode.mode})`, storageMode.only('knex', 'AnyAPI keeps every id as text'), () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      storage: 'knex', createApi: createCrossTableFilterApi, tables: { ...tables, topics: 'cross_table_topics' }, apiOptions: { codeKeyedSubject: true }
    })
  })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })

  it('filters by a polymorphic id naming a topic by its code', async () => {
    const topic = (await fixture.api.resources.topics.post({ document: { data: { type: 'topics', id: 'ada-topic', attributes: { name: 'Topic' } } } })).data
    assert.equal(topic.id, 'ada-topic')
    const ada = await fixture.seed('people', { name: 'Ada' })
    await fixture.seed('remarks', { name: 'on-topic' }, { subject: { data: { type: 'topics', id: topic.id } } })
    await fixture.seed('remarks', { name: 'on-ada' }, { subject: { data: { type: 'people', id: ada.id } } })
    const names = async filters => (await fixture.api.resources.remarks.query({ queryParams: { filters } })).data.map(record => record.attributes.name)
    assert.deepEqual(await names({ subjectId: 'ada-topic' }), ['on-topic'])
    assert.deepEqual(await names({ subjectId: ada.id }), ['on-ada'])
  })
})

describe(`Cross-table filter configuration found wrong at query time (${storageMode.mode})`, () => {
  let fixture
  before(async () => { fixture = await createConformanceFixture({ createApi: createCrossTableFilterApi, tables, apiOptions: { misconfigured: true } }) })
  after(async () => { await fixture?.close() })

  it('refuses a filter through a belongsTo to an undeclared resource', async () => {
    await assert.rejects(fixture.api.resources.documents.query({ queryParams: { filters: { ghostId: '1' } } }), error => {
      const refusal = refusalOf(error, RestApiResourceError)
      assert.ok(refusal, `${error.name}: ${error.message}`)
      assert.equal(refusal.subtype, 'related_type_not_found')
      assert.equal(refusal.code, 'REST_API_CONFIGURATION')
      assert.equal(refusal.message, "Related resource type 'ghosts' is not registered. Add resource 'ghosts' or correct the relationship that names it.")
      return true
    })
  })

  it('refuses a polymorphic filter with an unknown path segment as a configuration error', async () => {
    const remarks = fixture.api.resources.remarks
    await assert.rejects(remarks.query({ queryParams: { filters: { lostPath: 'x' } } }), error => {
      const refusal = refusalOf(error, RestApiConfigurationError)
      assert.ok(refusal, `${error.name}: ${error.message}`)
      assert.equal(refusal.message, "Cannot resolve relationship 'missing' in path 'missing.name' for scope 'people'")
      return true
    })
  })
})

describe(`Search declarations refused at registration (${storageMode.mode})`, () => {
  // Every API here registers declarations only, so they share one database.
  const database = useRefusalDatabase()
  const people = ['people', { schema: { name: { type: 'string', indexed: true }, nickname: { type: 'string', nullable: true } } }]
  const documents = searchSchema => ['documents', {
    schema: { authorId: { type: 'id', belongsTo: 'people', as: 'author', nullable: true }, editorId: { type: 'id', belongsTo: 'people', as: 'editor', nullable: true } },
    searchSchema
  }]
  const notes = searchSchema => ['notes', { schema: { personId: { type: 'id', belongsTo: 'people', as: 'person', nullable: true } }, searchSchema }]
  const refusedAs = (option, message) => error => {
    const refusal = refusalOf(error, RestApiConfigurationError)
    assert.ok(refusal, `${error?.name}: ${error?.message}`)
    assert.equal(refusal.message, message)
    assert.equal(refusal.details.option, option)
    return true
  }
  for (const [label, owner, filter, message] of [
    ['a path whose resource two foreign keys reach', documents, { editorName: { type: 'string', actualField: 'people.name' } },
      "Search filter 'documents.editorName' (path 'people.name'): Ambiguous cross-table path 'people.name' from 'documents': authorId, editorId reach 'people'"],
    ['a path to an unindexed field', notes, { personNickname: { type: 'string', oneOf: ['name', 'people.nickname'] } },
      "Search filter 'notes.personNickname' (path 'people.nickname'): Field 'people.nickname' is not indexed. Add 'indexed: true' to allow cross-table search"]
  ]) {
    for (const order of [[people, owner(filter)], [owner(filter), people]]) {
      it(`refuses ${label} when ${order[1][0]} registers after ${order[0][0]}`, async () => {
        await assert.rejects(registerResourceDeclarations(database.knex, order), refusedAs(`searchSchema.${Object.keys(filter)[0]}`, message))
      })
    }
  }

  it('waits for every resource on a path, then registers a path it can follow', async () => {
    const api = await registerResourceDeclarations(database.knex, [notes({ personName: { type: 'string', actualField: 'people.name' } }), people])
    assert.deepEqual(Object.keys(api.resources), ['notes', 'people'])
  })

  it('refuses a polymorphic filter naming no polymorphic relationship of its resource', async () => {
    await assert.rejects(registerSchemaDeclaration(database.knex, {
      schema: { subjectType: { type: 'string', nullable: true }, subjectId: { type: 'id', nullable: true } },
      relationships: { subject: { belongsToPolymorphic: { types: ['items'], typeField: 'subjectType', idField: 'subjectId' } } },
      searchSchema: { bad: { type: 'string', polymorphicField: 'nope', targetFields: { items: 'name' } } }
    }), { message: "Invalid searchSchema.bad in 'items': polymorphicField 'nope' is not a belongsToPolymorphic relationship of 'items' (it has: subject). Declare it under relationships or name an existing one." })
  })
})
