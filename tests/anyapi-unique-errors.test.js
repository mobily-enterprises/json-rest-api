import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import express from 'express'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { causesOf, createJsonApiDocument } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { createUniqueFieldsApi } from './fixtures/api-configs.js'
import { RestApiBulkWriteUnsupportedError, RestApiUniqueViolationError } from '../index.js'
import { violatedUniqueKey } from '../plugins/core/lib/anyapi/unique-keys.js'
import { holdManagedTransaction } from './helpers/transaction-completion.js'

const cause = error => error?.cause ?? error
// The refusal however many write errors wrap it; each copies its code and details.
const violation = (field, value) => error => {
  const refusal = causesOf(error).at(-1)
  assert.equal(error.details?.field, field)
  assert.ok(refusal instanceof RestApiUniqueViolationError, `${error?.name}: ${error?.message}`)
  assert.equal(error.code, 'REST_API_UNIQUE_VIOLATION')
  assert.equal(refusal.subtype, 'conflict')
  assert.equal(refusal.details.resourceType, 'contacts')
  assert.equal(refusal.details.field, field)
  assert.deepEqual(refusal.details.value, value)
  return true
}

describe(`AnyAPI unique violations (${databaseClient})`, () => {
  let database, knex, api
  const post = attributes => api.resources.contacts.post({ document: createJsonApiDocument('contacts', attributes) })
  // Statements that write any_records while the work runs.
  const writes = async work => {
    const sql = []
    const listener = query => { if (/^\s*(insert|update)\b/i.test(query.sql) && /any_records/.test(query.sql)) sql.push(query.sql) }
    knex.on('query', listener)
    try { await work() } finally { knex.off('query', listener) }
    return sql.length
  }

  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    api = await createUniqueFieldsApi(knex, { includeExpress: true })
  })
  after(async () => {
    try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
  })
  beforeEach(async () => { await knex('any_records').delete() })

  it('names the field and the value, once, without retrying', async () => {
    await post({ email: 'ann@example.com', badge: 7 })
    assert.equal(await writes(() => assert.rejects(post({ email: 'ANN@example.com' }), violation('email', 'ANN@example.com'))), 1)
    await assert.rejects(post({ badge: 7 }), violation('badge', 7))

    // Bringing a record back clashes with its stored value.
    const old = await post({ email: 'cy@example.com', obsolete_at: '2026-01-01T00:00:00.000Z' })
    await post({ email: 'cy@example.com' })
    await assert.rejects(api.resources.contacts.patch({
      id: old.data.id, document: { data: { type: 'contacts', id: old.data.id, attributes: { obsolete_at: null } } }
    }), violation('email', 'cy@example.com'))
    // A date slot's stored value, as a read returns it.
    const met = await post({ met_at: '2026-03-01T10:20:30.123Z', obsolete_at: '2026-01-01T00:00:00.000Z' })
    await post({ met_at: '2026-03-01T10:20:30.123Z' })
    const metAt = (await api.resources.contacts.get({ id: met.data.id })).data.attributes.met_at
    await assert.rejects(api.resources.contacts.patch({
      id: met.data.id, document: { data: { type: 'contacts', id: met.data.id, attributes: { obsolete_at: null } } }
    }), violation('met_at', metAt))

    // Many rows: the value when one row names the field, otherwise none.
    await assert.rejects(api.resources.contacts.postMany({ data: [{ phone: '1' }, { email: 'ann@example.com' }] }), violation('email', 'ann@example.com'))
    await assert.rejects(api.resources.contacts.postMany({ data: [{ email: 'd@example.com' }, { email: 'D@example.com' }] }), violation('email', null))

    // Inside a caller's transaction too.
    await assert.rejects(api.transaction(async transaction => api.resources.contacts.post({
      transaction, document: createJsonApiDocument('contacts', { badge: 7 })
    })), violation('badge', 7))
  })

  it('answers 409 with the field over HTTP', async () => {
    await post({ email: 'ann@example.com' })
    const app = express()
    api.http.express.mount(app)
    const server = createServer(app)
    server.listen(0)
    await once(server, 'listening')
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/contacts`, {
        method: 'POST',
        headers: { 'content-type': 'application/vnd.api+json' },
        body: JSON.stringify(createJsonApiDocument('contacts', { email: 'Ann@example.com' }))
      })
      assert.equal(response.status, 409)
      const [error] = (await response.json()).errors
      assert.equal(error.code, 'REST_API_UNIQUE_VIOLATION')
      assert.equal(error.source.pointer, '/data/attributes/email')
    } finally {
      server.close()
      await once(server, 'close')
    }
  })

  it('generates an ID no client chose, even where a client chose the next row number', async () => {
    const generated = Number((await post({ phone: 'generated' })).data.id)
    // The explicit write takes the next row number, so the following generated ID would be generated + 2.
    const chosen = String(generated + 2)
    await api.resources.contacts.post({ document: { data: { type: 'contacts', id: chosen, attributes: { phone: 'chosen' } } } })
    const next = await post({ phone: 'next' })
    assert.notEqual(next.data.id, chosen)
    assert.equal((await api.resources.contacts.get({ id: next.data.id })).data.attributes.phone, 'next')
    assert.equal((await api.resources.contacts.get({ id: chosen })).data.attributes.phone, 'chosen')
    assert.equal(Number(await knex('any_records').where({ resource: 'contacts' }).count({ count: '*' }).first().then(row => row.count)), 3)
  })

  it('generates an ID past any run of client-chosen row numbers in as many statements as past one', async () => {
    // The statements on any_records one generated write sends when a client chose the next `run` row numbers.
    const statementsPast = async run => {
      await knex('any_records').delete()
      const last = Number((await post({ phone: 'generated' })).data.id)
      // Each chosen write takes the next row number, so the next generated write starts at last + run + 1.
      const chosen = Array.from({ length: run }, (_, index) => String(last + run + 1 + index))
      for (const id of chosen) await api.resources.contacts.post({ document: { data: { type: 'contacts', id, attributes: { phone: 'chosen' } } } })
      const sql = []
      const listener = query => { if (/any_records/.test(query.sql)) sql.push(query.sql) }
      knex.on('query', listener)
      let next
      try { next = await post({ phone: 'next' }) } finally { knex.off('query', listener) }
      assert.ok(!chosen.includes(next.data.id), next.data.id)
      assert.equal((await api.resources.contacts.get({ id: next.data.id })).data.attributes.phone, 'next')
      assert.equal(Number((await knex('any_records').where({ resource: 'contacts' }).count({ count: '*' }).first()).count), run + 2)
      return sql.length
    }
    assert.equal(await statementsPast(40), await statementsPast(1))
  })

  it('gives a generated ID in one statement after the insert, at 1 stored record as at 100', async () => {
    // Statements of one post besides transaction control, a PostgreSQL savepoint's included.
    const statements = async work => {
      let sent = 0
      const listener = query => { if (!/^\s*(begin|commit|rollback|savepoint|release|start transaction)\b/i.test(query.sql)) sent++ }
      knex.on('query', listener)
      try { await work() } finally { knex.off('query', listener) }
      return sent
    }
    const costs = []
    for (const stored of [1, 100]) {
      await knex('any_records').delete()
      await api.resources.contacts.postMany({ data: Array.from({ length: stored }, (_, index) => ({ phone: `stored ${index}` })), returning: 'minimal' })
      const chosen = await statements(() => api.resources.contacts.post({ returning: 'minimal', document: { data: { type: 'contacts', id: String(900000 + stored), attributes: { phone: 'chosen' } } } }))
      let created
      const generated = await statements(async () => { created = await api.resources.contacts.post({ returning: 'minimal', document: createJsonApiDocument('contacts', { phone: 'generated' }) }) })
      assert.equal((await api.resources.contacts.get({ id: created.data.id })).data.attributes.phone, 'generated')
      costs.push({ stored, chosen, generated })
    }
    // A chosen ID is written by the insert; a generated one, the row's number, costs one statement more: an update
    // that finds it free, or on PostgreSQL the sequence read that lets the insert write it.
    assert.deepEqual(costs.map(({ stored, chosen, generated }) => ({ stored, extra: generated - chosen })), [{ stored: 1, extra: 1 }, { stored: 100, extra: 1 }])
  })

  it('generates many rows\' IDs past client-chosen row numbers', async () => {
    const last = Number((await post({ phone: 'generated' })).data.id)
    // The two chosen writes take the next two row numbers, so the batch's rows start at last + 3.
    const chosen = [String(last + 3), String(last + 4)]
    for (const id of chosen) await api.resources.contacts.post({ document: { data: { type: 'contacts', id, attributes: { phone: 'chosen' } } } })
    const batch = await api.resources.contacts.postMany({ data: [{ phone: 'first' }, { phone: 'second' }, { phone: 'third' }], returning: 'minimal' })
    const ids = batch.data.map(item => item.id)
    assert.equal(new Set([...ids, ...chosen]).size, 5, JSON.stringify(ids))
    assert.deepEqual(await Promise.all(ids.map(async id => (await api.resources.contacts.get({ id })).data.attributes.phone)), ['first', 'second', 'third'])
    for (const id of chosen) assert.equal((await api.resources.contacts.get({ id })).data.attributes.phone, 'chosen')
  })

  it('refuses upserts on MySQL and MariaDB, and reports a clash inside one elsewhere', async () => {
    const upsert = () => api.resources.contacts.postMany({
      data: [{ id: '900', email: 'ann@example.com' }], onConflict: { keys: ['id'], action: 'merge', merge: ['email'] }
    })
    await post({ email: 'ann@example.com' })
    if (databaseClient === 'mysql2') {
      assert.equal(await writes(() => assert.rejects(upsert(), error => cause(error) instanceof RestApiBulkWriteUnsupportedError)), 0)
    } else {
      await assert.rejects(upsert(), violation('email', 'ann@example.com'))
    }
  })
})

// Two writers that generate IDs at once, once a client chose the next row numbers:
// each reads the IDs before the other's write commits, so both choose the same one.
describe(`AnyAPI IDs generated by two writers at once (${databaseClient})`, { skip: databaseClient === 'better-sqlite3' && 'SQLite runs one writer at a time' }, () => {
  let database, knex, api
  before(async () => {
    database = await createTestDatabase(undefined, { maxConnections: 4 })
    knex = database.knex
    api = await createUniqueFieldsApi(knex)
  })
  after(async () => {
    try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
  })
  beforeEach(async () => { await knex('any_records').delete() })

  const post = (phone, transaction) => api.resources.contacts.post({ document: createJsonApiDocument('contacts', { phone }), transaction })
  // The next generated row number is a client's chosen ID.
  const chooseNextRowNumbers = async () => {
    const last = Number((await post('generated')).data.id)
    for (const id of [last + 2, last + 3, last + 4]) {
      await api.resources.contacts.post({ document: { data: { type: 'contacts', id: String(id), attributes: { phone: 'chosen' } } } })
    }
  }
  // Runs `second` once `first` has written in a held transaction, and commits that
  // transaction only after the second sent the write of its generated ID: an update
  // of the logical id, or on PostgreSQL a single create's insert that writes it.
  const race = async (first, second) => {
    const held = await holdManagedTransaction(api)
    let ids
    try {
      ids = await first(held.transaction)
    } catch (error) {
      await held.rollback()
      throw error
    }
    let listener
    const sent = new Promise(resolve => {
      listener = query => { if (/^update [`"]any_records[`"] set [`"]logical_id[`"]|^insert into "any_records" \([^)]*"logical_id"[^)]*\) values .* on conflict /.test(query.sql)) resolve() }
      knex.on('query', listener)
    })
    const pending = second()
    pending.catch(() => {})
    try { await Promise.race([sent, pending]) } finally { knex.off('query', listener) }
    await held.commit()
    return [...ids, ...await pending]
  }

  for (const [name, second] of [
    ['post', () => post('second').then(result => [result.data.id])],
    ['postMany', () => api.resources.contacts.postMany({ data: [{ phone: 'second' }, { phone: 'third' }], returning: 'minimal' }).then(result => result.data.map(item => item.id))]
  ]) {
    it(`gives a ${name} its own IDs while another generated post is still open`, async () => {
      await chooseNextRowNumbers()
      const ids = await race(async transaction => [(await post('first', transaction)).data.id], second)
      assert.equal(new Set(ids).size, ids.length, JSON.stringify(ids))
      const stored = await knex('any_records').where({ resource: 'contacts' }).whereIn('logical_id', ids).count({ count: '*' }).first()
      assert.equal(Number(stored.count), ids.length)
    })
  }

  // A transaction reading from a snapshot (MySQL's and MariaDB's REPEATABLE READ)
  // misses the IDs others generated since it began, and walks past each of them.
  it('gives a generated post its own ID past every ID others generated since its transaction began reading', async () => {
    const last = Number((await post('generated')).data.id)
    // Chosen IDs last+17..last+32 take rows last+1..last+16: the next 16 row numbers are taken IDs.
    for (let id = last + 17; id <= last + 32; id++) {
      await api.resources.contacts.post({ document: { data: { type: 'contacts', id: String(id), attributes: { phone: 'chosen' } } } })
    }
    const held = await holdManagedTransaction(api)
    let ids
    try {
      await api.resources.contacts.query({ transaction: held.transaction })
      // Each takes one past the largest ID: last+33..last+44, which the held snapshot does not see.
      const others = []
      for (let index = 0; index < 12; index++) others.push((await post('other')).data.id)
      ids = [...others, (await post('held', held.transaction)).data.id]
    } catch (error) {
      await held.rollback().catch(() => {})
      throw error
    }
    await held.commit()
    assert.equal(new Set(ids).size, ids.length, JSON.stringify(ids))
    const stored = await knex('any_records').where({ resource: 'contacts' }).whereIn('logical_id', ids).count({ count: '*' }).first()
    assert.equal(Number(stored.count), ids.length)
  })
})

// MySQL reports some duplicates as ER_DUP_ENTRY_WITH_KEY_NAME (1586), with ER_DUP_ENTRY's (1062) message.
it('reads the broken AnyAPI key from either MySQL duplicate error, through wrapping causes', () => {
  for (const errno of [1062, 1586]) {
    const error = new Error('write failed', { cause: Object.assign(new Error("Duplicate entry 'x' for key 'any_records.any_records_unique_key_3'"), { errno }) })
    assert.equal(violatedUniqueKey(error), 3, String(errno))
  }
  assert.equal(violatedUniqueKey(Object.assign(new Error("Duplicate entry 'x' for key 'any_records.any_records_unique_key_3'"), { errno: 1064 })), null)
})
