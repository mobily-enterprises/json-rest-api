import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { waitForLockedStatement } from './helpers/lock-wait.js'
import { causesOf, createJsonApiDocument } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { createAnyApiFieldEvolutionApi } from './fixtures/api-configs.js'
import { RestApiUniqueViolationError, RestApiWriteConflictError } from '../index.js'
import { ensureAnyApiSchema } from '../plugins/core/lib/anyapi/schema-utils.js'

const tenant = 'field_evolution'
const native = databaseClient !== 'better-sqlite3'
const plain = { code: { type: 'string', nullable: true, indexed: true, search: true } }
const unique = { code: { ...plain.code, unique: true } }
const sharedValue = value => error => {
  const refusal = causesOf(error).at(-1)
  assert.ok(refusal instanceof RestApiUniqueViolationError, `${error?.name}: ${error?.message}`)
  assert.equal(refusal.details.field, 'code')
  assert.equal(refusal.details.value, value)
  return true
}

describe(`AnyAPI unique fields with concurrent servers (${databaseClient})`, () => {
  let database, knex
  const server = fields => createAnyApiFieldEvolutionApi(knex, { fields })
  const post = (api, code, transaction) => api.resources.items.post({ transaction, document: createJsonApiDocument('items', { name: 'n', code }) })
  const codes = async () => (await knex('any_records').where({ tenant_id: tenant, resource: 'items' }).whereNotNull('indexed_string_1')
    .select('indexed_string_1 as code')).map(row => row.code).sort()
  const mappings = async () => (await knex('any_unique_keys').where({ tenant_id: tenant, resource: 'items' })).length
  const lockWait = () => waitForLockedStatement(knex, 'any_resource_configs', 'the schema change never waited for the open write')

  before(async () => {
    database = await createTestDatabase(undefined, { maxConnections: 6 })
    knex = database.knex
    await ensureAnyApiSchema(knex)
  })
  after(async () => {
    try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
  })
  beforeEach(async () => {
    await knex('any_records').delete()
    await knex('any_unique_keys').delete()
    await knex('any_resource_configs').where({ tenant_id: tenant }).delete()
  })

  it('refuses a duplicate from a server whose definition predates the unique field', async () => {
    const stale = await server(plain)
    await post(stale, 'dup')
    await server(unique)
    // `stale` still holds the definition without unique and writes no key itself.
    await assert.rejects(post(stale, 'dup'), sharedValue('dup'))
    assert.deepEqual(await codes(), ['dup'])
  })

  // Runs `work` inside one of the writer's transactions, held open until `finish` resolves.
  const holdOpen = (api, work) => {
    let finish, started
    const release = new Promise(resolve => { finish = resolve })
    const begun = new Promise(resolve => { started = resolve })
    const done = api.transaction(async transaction => {
      started(await work(transaction))
      return (await release)(transaction)
    })
    done.catch(() => {})
    return { begun, done, finish }
  }

  it('makes a field unique only after a write in flight commits, and then sees its value', { skip: !native && 'SQLite has one writer at a time' }, async () => {
    const writer = await server(plain)
    await post(writer, 'dup')
    const open = holdOpen(writer, transaction => post(writer, 'dup', transaction))
    let making
    try {
      await open.begun
      making = server(unique)
      making.catch(() => {})
      await lockWait()
    } finally {
      // Ends the write whatever happened, so a failure never leaves a lock behind.
      open.finish(() => {})
      await open.done
    }
    await assert.rejects(making, sharedValue('dup'))
    assert.equal(await mappings(), 0, 'nothing is left of the refused change')
    assert.deepEqual(await codes(), ['dup', 'dup'])
  })

  it('never commits a duplicate from a repeatable-read writer that started before the change', { skip: !native && 'SQLite has one writer at a time' }, async () => {
    const writer = await server(plain)
    await post(writer, 'dup')
    const open = holdOpen(writer, async transaction => {
      // MySQL's transactions are repeatable read already.
      if (databaseClient === 'pg') await transaction.raw('set transaction isolation level repeatable read')
      await transaction('any_records').where({ tenant_id: tenant }).first('id')
    })
    try {
      await open.begun
      await server(unique)
    } finally {
      open.finish(transaction => post(writer, 'dup', transaction))
    }
    // Both are write conflicts the caller retries. PostgreSQL refuses the old snapshot's lock (a serialization
    // failure, the driver's 40001 as its cause); MySQL's locking read sees the version the change stored, newer
    // than the one the writer planned against, and the trigger refuses the write as planned against an old schema.
    await assert.rejects(open.done, error => {
      // What the caller reads, however many write errors wrap the conflict.
      assert.deepEqual([error.code, error.statusCode, error.details?.reason], ['REST_API_WRITE_CONFLICT', 409, databaseClient === 'pg' ? 'serialization' : 'schema_changed'])
      const conflict = causesOf(error).find(cause => cause instanceof RestApiWriteConflictError)
      assert.ok(conflict, `no RestApiWriteConflictError in ${causesOf(error).map(cause => `${cause?.name}: ${cause?.code}`).join(' <- ')}`)
      assert.deepEqual([conflict.code, conflict.statusCode, conflict.details.reason], ['REST_API_WRITE_CONFLICT', 409, databaseClient === 'pg' ? 'serialization' : 'schema_changed'])
      if (databaseClient === 'pg') assert.equal(causesOf(conflict).at(-1).code, '40001')
      return true
    })
    assert.deepEqual(await codes(), ['dup'])
  })
})
