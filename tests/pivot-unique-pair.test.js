import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createIdConformanceApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { databaseClient } from './helpers/test-database.js'

const DUPLICATE_KEY_CODES = new Set(['23505', 'ER_DUP_ENTRY', 'SQLITE_CONSTRAINT_UNIQUE'])

// A pivot that declares its (item, group) pair unique: the store refuses a second
// copy of an edge whoever writes it, and two link writes of one edge at once store
// it once, the second finding the first under the parent's lock.
describe('A many-to-many pivot with a unique pair', storageMode.only('knex', 'AnyAPI keeps links in any_links, not in a pivot table'), () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      storage: 'knex',
      createApi: createIdConformanceApi,
      apiOptions: { uniqueMembership: true, inverseMembership: true },
      databaseOptions: { maxConnections: 4 },
      tables: { memberships: 'conformance_memberships', items: 'conformance_items', groups: 'conformance_groups' }
    })
  })
  beforeEach(async () => {
    await fixture.reset()
    await fixture.seed('groups', { name: 'Group' })
    await fixture.seed('items', { name: 'Item' })
  })
  after(async () => { await fixture?.close() })

  it('refuses a duplicate edge written to the table directly', async () => {
    const edge = { item_key: 1, group_key: 1 }
    await fixture.knex('conformance_memberships').insert(edge)
    await assert.rejects(fixture.knex('conformance_memberships').insert(edge), error => DUPLICATE_KEY_CODES.has(error.code))
    assert.equal(await fixture.count('memberships'), 1)
  })

  // SQLite runs one writer at a time, and a second writer that waits too long is refused as busy.
  it('stores one edge when two link writes of it run at once', { skip: databaseClient === 'better-sqlite3' && 'SQLite runs one writer at a time' }, async () => {
    const add = () => fixture.api.resources.groups.postRelationship({ id: '1', relationshipName: 'members', relationshipData: [{ type: 'items', id: '1' }] })
    const results = await Promise.allSettled([add(), add()])
    assert.deepEqual(results.map(result => result.status === 'rejected' ? String(result.reason?.cause ?? result.reason) : result.status), ['fulfilled', 'fulfilled'])
    assert.equal(await fixture.count('memberships'), 1)
  })
})
