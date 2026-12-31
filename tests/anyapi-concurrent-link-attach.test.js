import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createIdConformanceApi } from './fixtures/api-configs.js'
import { databaseClient } from './helpers/test-database.js'
import { holdManagedTransaction } from './helpers/transaction-completion.js'
import { connectionId, waitForLockWait } from './helpers/lock-wait.js'

// any_links has no unique key on an edge: two attaches of one edge are kept to
// one stored row by the locks each takes on the parent and the target, and on
// MariaDB also by the next-key locks of its locking read of the parent's links.
// Those are row locks, so the case needs a database with concurrent writers.
const native = databaseClient !== 'better-sqlite3'

describe(`AnyAPI attaches of one edge from both sides at once (${databaseClient})`, () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      storage: 'anyapi',
      createApi: createIdConformanceApi,
      apiOptions: { inverseMembership: true, idType: 'string' },
      databaseOptions: { concurrent: true, maxConnections: 4 },
      tables: { links: 'any_links', records: 'any_records' }
    })
  })
  beforeEach(async () => {
    await fixture.reset()
    await fixture.seed('groups', { name: 'Group' })
    await fixture.seed('items', { name: 'Item' })
  })
  after(async () => { await fixture?.close() })

  const fromGroup = transaction => fixture.api.resources.groups.postRelationship({
    id: '1', relationshipName: 'members', relationshipData: [{ type: 'items', id: '1' }], transaction
  })
  const fromItem = transaction => fixture.api.resources.items.postRelationship({
    id: '1', relationshipName: 'groups', relationshipData: [{ type: 'groups', id: '1' }], transaction
  })
  // The stored rows of the group-item edge, in either direction.
  const edges = () => fixture.knex('any_links').where({ tenant_id: 'conformance' }).where(query => query
    .where({ left_resource: 'groups', left_id: '1', right_resource: 'items', right_id: '1' })
    .orWhere({ left_resource: 'items', left_id: '1', right_resource: 'groups', right_id: '1' }))

  for (const [name, first, second] of [['the group first', fromGroup, fromItem], ['the item first', fromItem, fromGroup]]) {
    it(`stores one edge when ${name} attaches it and the other side attaches it before that commits`, { skip: !native && 'SQLite has one writer at a time' }, async () => {
      const held = await holdManagedTransaction(fixture.api)
      let pending
      try {
        await first(held.transaction)
        const started = Promise.withResolvers()
        pending = fixture.api.transaction(async transaction => {
          started.resolve(await connectionId(transaction))
          await second(transaction)
        })
        pending.catch(error => started.reject(error))
        // The second attach must wait for the first's locks: reading past them, it would not see the uncommitted edge.
        await waitForLockWait(fixture.knex, await started.promise, pending)
      } catch (error) {
        await held.rollback().catch(() => {})
        await pending?.catch(() => {})
        throw error
      }
      await held.commit()
      await pending
      assert.equal((await edges()).length, 1)
      const members = await fixture.api.resources.groups.getRelationship({ id: '1', relationshipName: 'members' })
      assert.deepEqual(members.data.map(({ type, id }) => ({ type, id })), [{ type: 'items', id: '1' }])
      const groups = await fixture.api.resources.items.getRelationship({ id: '1', relationshipName: 'groups' })
      assert.deepEqual(groups.data.map(({ type, id }) => ({ type, id })), [{ type: 'groups', id: '1' }])
    })
  }
})
