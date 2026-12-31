import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createAnyApiFieldEvolutionApi, emptyAnyApiTables } from './fixtures/api-configs.js'
import { createTestDatabase } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { createJsonApiDocument } from './helpers/test-utils.js'
import { interceptTransactionCompletion } from './helpers/transaction-completion.js'
import { ensureAnyApiSchema } from '../plugins/core/lib/anyapi/schema-utils.js'

// One single-connection database for the file; each test empties it and starts its own server.
let database
before(async () => {
  database = await createTestDatabase(undefined, { concurrent: true, maxConnections: 1 })
  await ensureAnyApiSchema(database.knex)
})
after(async () => {
  try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
})

for (const operation of ['register', 'allocate']) {
  for (const afterExecution of [false, true]) {
    test(`${operation}: failed COMMIT isolates its metadata connection (${afterExecution})`, async () => {
      await emptyAnyApiTables(database.knex)
      // The file's database outlives each server, so releasing one leaves it open.
      const fixture = { knex: database.knex, api: await createAnyApiFieldEvolutionApi(database.knex, { pluginOptions: { ownsKnex: false } }) }
      const registry = fixture.api.anyapi.registry
      const originalTransaction = fixture.knex.transaction.bind(fixture.knex)
      let completion, borrowing, borrowed, pendingAtCommit
      registry.knex = new Proxy(fixture.knex, {
        get (target, key) {
          if (key !== 'transaction') return Reflect.get(target, key)
          return async (...args) => {
            const transaction = await originalTransaction(...args)
            completion = interceptTransactionCompletion(transaction, fixture.knex, { phase: 'commit', afterExecution })
            const commit = transaction.commit
            transaction.commit = async (...values) => {
              borrowing = fixture.knex.client.acquireConnection()
              borrowing.catch(() => {})
              // Recorded, not asserted here: a throw would reach the registry as the commit's own failure.
              pendingAtCommit = fixture.knex.client.pool.numPendingAcquires()
              return commit.apply(transaction, values)
            }
            return transaction
          }
        }
      })
      try {
        const result = operation === 'register'
          ? registry.registerResource({ tenant: 'field_evolution', resource: 'new_items', schema: { id: { type: 'id' }, name: { type: 'string' } } })
          : registry.allocateField({ tenant: 'field_evolution', resource: 'items', fieldName: 'nickname', definition: { type: 'string' } })
        await assert.rejects(result, error => error.transactionOutcome === 'unknown')
        assert.equal(pendingAtCommit, 1, 'another acquire waits for the only connection while COMMIT runs')
        assert.ok(completion.connection, 'the COMMIT was sent')
        borrowed = await borrowing
        borrowing = null
        assert.notEqual(borrowed, completion.connection, 'registry must not recycle unfinished metadata transactions')
        await fixture.knex.client.releaseConnection(borrowed)
        borrowed = null
        registry.knex = fixture.knex
        const descriptor = await registry.getDescriptor('field_evolution', operation === 'register' ? 'new_items' : 'items', { bypassCache: true })
        assert.equal(operation === 'register' ? !!descriptor : !!descriptor.schema.nickname, afterExecution)
        await registry.allocateField({ tenant: 'field_evolution', resource: 'items', fieldName: 'subsequent', definition: { type: 'string' } })
        assert.equal((await registry.getDescriptor('field_evolution', 'items', { bypassCache: true })).schema.subsequent.type, 'string')
      } finally {
        if (!borrowed && borrowing) borrowed = await borrowing.catch(() => null)
        if (borrowed) await fixture.knex.client.releaseConnection(borrowed)
        registry.knex = fixture.knex
        try { await completion?.close() } finally { await fixture.api.release() }
      }
    })
  }
}

// The pool's one connection is the caller's transaction: registry work in it that took another would wait for ever.
test('registry reads and writes in a caller transaction use its connection', async () => {
  await emptyAnyApiTables(database.knex)
  const tenant = 'field_evolution'
  const api = await createAnyApiFieldEvolutionApi(database.knex, { pluginOptions: { ownsKnex: false } })
  const pool = database.knex.client.pool
  let acquired = 0
  const counting = () => { acquired++ }
  pool.on('acquireRequest', counting)
  try {
    const registry = api.anyapi.registry
    await api.transaction(async transaction => {
      await registry.register({ tenant, resource: 'new_items', schema: { id: { type: 'id' }, name: { type: 'string' } } }, { transaction })
      await registry.allocateField({ tenant, resource: 'new_items', fieldName: 'nickname', definition: { type: 'string' } }, { transaction })
      assert.equal(await registry.getSchemaVersion(tenant, 'new_items', { transaction }), 2)
      assert.equal(await api.anyapi.getSchemaVersion('new_items', { transaction }), 2)
      assert.equal((await registry.getDescriptor(tenant, 'new_items', { transaction })).schema.nickname.type, 'string')
      const listed = await registry.listDescriptors(tenant, { transaction })
      assert.deepEqual(listed.map(descriptor => descriptor.resource).sort(), ['groups', 'items', 'new_items'])
      await api.resources.items.post({ document: createJsonApiDocument('items', { name: 'In the transaction' }), transaction })
    })
    assert.equal(acquired, 1, 'only the transaction took a connection')
    // What the transaction read is not remembered for other requests.
    assert.equal(registry.cache.has(JSON.stringify([tenant, 'new_items'])), false)
  } finally {
    pool.removeListener('acquireRequest', counting)
    await api.release()
  }
})
