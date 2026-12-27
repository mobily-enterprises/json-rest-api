import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createSystemContext } from '../index.js'
import { createSystemLinkageApi, seedMoreSystemLinkage, seedSystemLinkage } from './fixtures/api-configs.js'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { measureStatements } from './helpers/measure-statements.js'

// A response's to-one links are read for visibility, one read per linked type.
// A link that a declared foreign key protects needs no read when its target
// narrows nothing for the context: a table resource without a row policy or a
// filtering hook of the app's own and, outside a system context, without
// ownership. SQLite enforces foreign keys only on connections that turn them
// on, so there every link is read.
describe('Linkage reads of links a foreign key protects', storageMode.only('knex', 'table storage only'), () => {
  let database
  let api
  const hookCalls = []
  before(async () => {
    database = await createTestDatabase()
    api = await createSystemLinkageApi(database.knex, { onHookedLinkRead: () => hookCalls.push('sl_hooked') })
    await seedSystemLinkage(database.knex)
  })
  after(async () => { await database?.close() })

  const statementsOf = run => measureStatements(database.knex, run)
  const links = document => [document.data].flat().map(resource => Object.fromEntries(
    Object.entries(resource.relationships || {}).map(([name, relationship]) => [name, relationship.data?.id ?? null])))
  const read = (fields, context) => statementsOf(() => api.resources.sl_things.query({ format: 'jsonapi', queryParams: { fields: { sl_things: fields }, sort: ['id'] } }, context))
  const team = () => ({ scopeValues: { teamId: 't1' } })
  const system = () => createSystemContext('linkage test')
  // The statements a link adds to the read of its records.
  const linkReads = async (field, context) => {
    const bare = await read('title', context)
    const linked = await read(`title,${field}`, context)
    return { links: links(linked.result), reads: linked.statements - bare.statements }
  }
  const protectedReads = databaseClient === 'better-sqlite3' ? 1 : 0

  it('reads no link that a foreign key protects to a target that narrows nothing, in any context', async () => {
    for (const context of [team(), system()]) {
      assert.deepEqual(await linkReads('owner', context), { links: [{ owner: '1' }, { owner: '1' }], reads: protectedReads })
    }
  })

  it('still reads a link without a foreign key, and clears one whose row is gone', async () => {
    for (const context of [team(), system()]) {
      assert.deepEqual(await linkReads('loose_owner', context), { links: [{ loose_owner: '1' }, { loose_owner: null }], reads: 1 })
    }
  })

  it('still reads a link to an owned target outside a system context', async () => {
    assert.deepEqual(await linkReads('teamed', team()), { links: [{ teamed: '1' }, { teamed: null }], reads: 1 })
    assert.deepEqual(await linkReads('teamed', system()), { links: [{ teamed: '1' }, { teamed: '2' }], reads: protectedReads })
  })

  it('still reads a link to a resource with a row policy or a filtering hook of its own', async () => {
    for (const context of [team(), system()]) {
      assert.deepEqual(await linkReads('secret', context), { links: [{ secret: '1' }, { secret: null }], reads: 1 })
      hookCalls.length = 0
      assert.deepEqual(await linkReads('hooked', context), { links: [{ hooked: '1' }, { hooked: null }], reads: 1 })
      assert.deepEqual(hookCalls, ['sl_hooked'])
    }
  })

  it('reads the links of a get the same way', async () => {
    const get = (fields, context) => statementsOf(() => api.resources.sl_things.get({ id: '1', format: 'jsonapi', queryParams: { fields: { sl_things: fields } } }, context))
    for (const context of [team(), system()]) {
      const bare = await get('title', context)
      const linked = await get('title,owner', context)
      assert.deepEqual(links(linked.result), [{ owner: '1' }])
      assert.equal(linked.statements - bare.statements, protectedReads)
    }
  })
})

// The same link reads at 2 things as at 302 linking 300 targets of each kind of their own.
describe('Linkage reads of protected and unprotected links at 302 rows', storageMode.only('knex', 'table storage only'), () => {
  let database
  let api
  before(async () => {
    database = await createTestDatabase()
    api = await createSystemLinkageApi(database.knex)
    await seedSystemLinkage(database.knex)
  })
  after(async () => { await database?.close() })

  const statementsOf = run => measureStatements(database.knex, run)
  const read = (fields, context) => statementsOf(() => api.resources.sl_things.query({
    format: 'jsonapi', pageSizeLimit: 1000, queryParams: { fields: { sl_things: fields }, sort: ['id'], page: { size: 1000 } }
  }, context))
  const contexts = { team: () => ({ scopeValues: { teamId: 't1' } }), system: () => createSystemContext('linkage test') }
  // The statements each link adds to the read of every thing, by link and context.
  const linkReads = async () => {
    const reads = {}
    for (const [name, context] of Object.entries(contexts)) {
      for (const field of ['owner', 'loose_owner', 'secret', 'hooked', 'teamed']) {
        const bare = await read('title', context())
        const linked = await read(`title,${field}`, context())
        assert.equal(linked.result.data.length, bare.result.data.length)
        reads[`${name}:${field}`] = linked.statements - bare.statements
      }
    }
    return reads
  }

  it('adds as many link reads at 302 rows as at 2', async () => {
    const small = await linkReads()
    await seedMoreSystemLinkage(database.knex, 300)
    const large = await linkReads()
    assert.deepEqual(large, small)
  })
})
