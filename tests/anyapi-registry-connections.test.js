import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { addAnyApiUniqueBadges, createAnyApiFieldEvolutionApi, emptyAnyApiTables } from './fixtures/api-configs.js'
import { createTestDatabase } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { causesOf, createJsonApiDocument } from './helpers/test-utils.js'
import { interceptTransactionCompletion } from './helpers/transaction-completion.js'
import { ensureAnyApiSchema } from '../plugins/core/lib/anyapi/schema-utils.js'
import { RestApiUniqueViolationError } from '../index.js'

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

// Each transaction takes the pool's one connection; resources added, loaded and written in it,
// and the field a unique clash names (PostgreSQL has aborted the transaction by then), need no other.
test('resources added and loaded in a caller transaction use its connection, and a unique clash in one names its field', async () => {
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
      await registry.register({ tenant, resource: 'stored_notes', schema: { id: { type: 'id' }, title: { type: 'string' } } }, { transaction })
      await api.anyapi.loadResource('stored_notes')
      await addAnyApiUniqueBadges(api)
      await api.resources.stored_notes.post({ transaction, document: createJsonApiDocument('stored_notes', { title: 'Loaded' }) })
      await api.resources.badges.post({ transaction, document: createJsonApiDocument('badges', { code: 'B1' }) })
      await api.resources.badges.reloadSchema()
    })
    assert.equal(acquired, 1, 'only the transaction took a connection')
    // Committed, both stay published.
    assert.equal((await api.resources.badges.query({})).data[0].attributes.code, 'B1')
    assert.equal((await api.resources.stored_notes.query({})).data[0].attributes.title, 'Loaded')

    acquired = 0
    await assert.rejects(api.transaction(async transaction => {
      await api.resources.badges.post({ transaction, document: createJsonApiDocument('badges', { code: 'B2' }) })
      await api.resources.badges.post({ transaction, document: createJsonApiDocument('badges', { code: 'B2' }) })
    }), error => {
      assert.ok(causesOf(error).at(-1) instanceof RestApiUniqueViolationError, `${error?.name}: ${error?.message}`)
      assert.equal(error.details?.field, 'code')
      return true
    })
    assert.equal(acquired, 1, 'only the transaction took a connection')
  } finally {
    pool.removeListener('acquireRequest', counting)
    await api.release()
  }
})

test('a resource published in a caller transaction that rolls back is forgotten with it', async () => {
  await emptyAnyApiTables(database.knex)
  const tenant = 'field_evolution'
  const api = await createAnyApiFieldEvolutionApi(database.knex, { pluginOptions: { ownsKnex: false } })
  const pool = database.knex.client.pool
  let acquired = 0
  const counting = () => { acquired++ }
  pool.on('acquireRequest', counting)
  try {
    const registry = api.anyapi.registry
    const items = () => api.resources.items.vars.schemaInfo
    const itemsVersion = items().descriptor.schemaVersion
    await assert.rejects(api.transaction(async transaction => {
      await registry.allocateField({ tenant, resource: 'items', fieldName: 'nickname', definition: { type: 'string' } }, { transaction })
      assert.equal(await api.resources.items.reloadSchema(), itemsVersion + 1)
      assert.equal(items().schemaStructure.nickname.type, 'string')
      await registry.register({ tenant, resource: 'stored_notes', schema: { id: { type: 'id' }, title: { type: 'string' } } }, { transaction })
      await api.anyapi.loadResource('stored_notes')
      await addAnyApiUniqueBadges(api)
      await api.resources.badges.post({ transaction, document: createJsonApiDocument('badges', { code: 'B1' }) })
      assert.ok(Object.hasOwn(api.resources, 'badges') && Object.hasOwn(api.resources, 'stored_notes'))
      throw new Error('undone')
    }), /undone/)
    assert.equal(acquired, 1, 'only the transaction took a connection')
    assert.equal(Object.hasOwn(api.resources, 'badges'), false)
    assert.equal(Object.hasOwn(api.resources, 'stored_notes'), false)
    // A reload in it is undone too.
    assert.equal(items().descriptor.schemaVersion, itemsVersion)
    assert.equal(items().schemaStructure.nickname, undefined)
    assert.equal(await registry.getDescriptor(tenant, 'badges', { bypassCache: true }), null)
    assert.equal(await registry.getDescriptor(tenant, 'stored_notes', { bypassCache: true }), null)
    // Added again outside a transaction, it registers and serves.
    await addAnyApiUniqueBadges(api)
    await api.resources.badges.post({ document: createJsonApiDocument('badges', { code: 'B1' }) })
    assert.deepEqual((await api.resources.badges.query({})).data.map(record => record.attributes.code), ['B1'])
  } finally {
    pool.removeListener('acquireRequest', counting)
    await api.release()
  }
})

// The other ways a callback loads or reloads resources need no second connection either, and other
// servers hear of a registration made in it only once it commits.
test('loadResources, handleSchemaChange and createKnexTable in a caller transaction use its connection', async () => {
  await emptyAnyApiTables(database.knex)
  const tenant = 'field_evolution'
  const changes = []
  const api = await createAnyApiFieldEvolutionApi(database.knex, {
    pluginOptions: { ownsKnex: false, onSchemaChanged: change => { changes.push(change.resource) } }
  })
  const pool = database.knex.client.pool
  let acquired = 0
  const counting = () => { acquired++ }
  pool.on('acquireRequest', counting)
  try {
    const registry = api.anyapi.registry
    const version = api.resources.items.vars.schemaInfo.descriptor.schemaVersion
    changes.length = 0
    await api.transaction(async transaction => {
      await registry.register({ tenant, resource: 'stored_notes', schema: { id: { type: 'id' }, title: { type: 'string' } } }, { transaction })
      await api.anyapi.loadResources()
      assert.ok(Object.hasOwn(api.resources, 'stored_notes'))
      await registry.allocateField({ tenant, resource: 'items', fieldName: 'nickname', definition: { type: 'string' } }, { transaction })
      assert.equal(await api.anyapi.handleSchemaChange({ tenant, resource: 'items', version: version + 1 }), true)
      assert.equal(api.resources.items.vars.schemaInfo.schemaStructure.nickname.type, 'string')
      // The reload read items in the transaction, so nothing cached answers for it.
      await api.resources.items.createKnexTable()
      await addAnyApiUniqueBadges(api)
      assert.deepEqual(changes, [], 'nothing is announced before the commit')
    })
    assert.equal(acquired, 1, 'only the transaction took a connection')
    assert.deepEqual(changes, ['badges'])
  } finally {
    pool.removeListener('acquireRequest', counting)
    await api.release()
  }
})
