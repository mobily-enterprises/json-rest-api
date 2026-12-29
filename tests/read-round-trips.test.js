import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { measureInFlight } from './helpers/measure-statements.js'
import { storageMode } from './helpers/storage-mode.js'

// Reads of one request that do not depend on each other go out together, so
// their round trips overlap: on a pool, the statements are in flight at once.
describe(`Independent reads in flight together (${storageMode.mode})`, () => {
  // items, mentions and firstItem: one linkage read each.
  const LINKAGE_READS = 3
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      databaseOptions: { concurrent: true, maxConnections: 4 },
      apiOptions: {
        enablePaginationCounts: true,
        groupOptions: {
          relationships: {
            items: { type: 'hasMany', target: 'items', foreignKey: 'groupId' },
            mentions: { type: 'hasMany', target: 'items', via: 'subject' },
            firstItem: { type: 'hasOne', target: 'items', foreignKey: 'singleGroupId' }
          }
        },
        itemOptions: {
          schema: {
            id: { type: 'id' },
            name: { type: 'string', required: true, search: true },
            groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true, search: true },
            singleGroupId: { type: 'id', belongsTo: 'groups', as: 'singleGroup', nullable: true },
            subjectType: { type: 'string', nullable: true },
            subjectId: { type: 'id', nullable: true }
          },
          relationships: { subject: { belongsToPolymorphic: { types: ['groups'], typeField: 'subjectType', idField: 'subjectId' } } }
        }
      }
    })
  })
  after(async () => { await fixture?.close() })

  const seed = async (parents, children) => {
    await fixture.reset()
    await seedStorageAdapterRecords(fixture.knex, fixture.api.resources.groups.vars.schemaInfo, Array.from({ length: parents }, (_, index) => ({ id: String(index + 1), name: `Group ${index + 1}` })))
    const owner = index => String(index % parents + 1)
    const items = Array.from({ length: children }, (_, index) => ({
      id: String(index + 1), name: `Item ${index + 1}`, groupId: owner(index), singleGroupId: index < parents ? owner(index) : null, subjectType: 'groups', subjectId: owner(index)
    }))
    for (let offset = 0; offset < children; offset += 100) await seedStorageAdapterRecords(fixture.knex, fixture.api.resources.items.vars.schemaInfo, items.slice(offset, offset + 100))
    return items
  }

  it('reads the linkage of every to-many relationship together, for 2 parents as for 50', async () => {
    const page = async (parents, children) => {
      const items = await seed(parents, children)
      const { result, peak } = await measureInFlight(fixture.knex, LINKAGE_READS, () => fixture.api.resources.groups.query({ format: 'jsonapi', queryParams: { sort: ['id'], page: { size: 50 } } }))
      assert.equal(result.data.length, parents)
      for (const group of result.data) {
        const own = items.filter(item => item.groupId === group.id).map(item => item.id).sort()
        for (const name of ['items', 'mentions']) assert.deepEqual(group.relationships[name].data.map(row => row.id).sort(), own, `${group.id} ${name}`)
        assert.equal(group.relationships.firstItem.data.id, group.id)
      }
      return peak
    }
    const few = await page(2, 20)
    const many = await page(50, 205)
    assert.deepEqual({ few, many }, { few: LINKAGE_READS, many: LINKAGE_READS })
  })

  it('reads the linkage of a single record together', async () => {
    await seed(2, 20)
    const { result, peak } = await measureInFlight(fixture.knex, LINKAGE_READS, () => fixture.api.resources.groups.get({ id: '1', format: 'jsonapi' }))
    assert.equal(result.data.relationships.items.data.length, 10)
    assert.equal(result.data.relationships.mentions.data.length, 10)
    assert.equal(result.data.relationships.firstItem.data.id, '1')
    assert.equal(peak, LINKAGE_READS)
  })

  // A transaction's one connection sends one statement at a time: interleaved, a
  // read of several statements could report PostgreSQL's aborted transaction in
  // place of another read's failure.
  it('reads the linkage and the count one after another inside a transaction', async () => {
    const items = await seed(2, 20)
    const { result, peak } = await measureInFlight(fixture.knex, 2, () => fixture.api.transaction(transaction => fixture.api.resources.groups.query({
      format: 'jsonapi', transaction, queryParams: { sort: ['id'], page: { number: 1, size: 50 } }
    })), { holdMs: 50 })
    assert.equal(result.meta.pagination.total, 2)
    for (const group of result.data) {
      const own = items.filter(item => item.groupId === group.id).map(item => item.id).sort()
      for (const name of ['items', 'mentions']) assert.deepEqual(group.relationships[name].data.map(row => row.id).sort(), own, `${group.id} ${name}`)
      assert.equal(group.relationships.firstItem.data.id, group.id)
    }
    assert.equal(peak, 1)
  })

  it('sends the pagination count beside the page, for 20 rows as for 300', async () => {
    const counted = async children => {
      // Two groups: the filter keeps half the rows, and the count says so.
      await seed(2, children)
      const { result, peak } = await measureInFlight(fixture.knex, 2, () => fixture.api.resources.items.query({
        format: 'jsonapi', queryParams: { filters: { groupId: '1' }, sort: ['id'], page: { number: 2, size: 5 } }
      }))
      assert.equal(result.meta.pagination.total, children / 2)
      assert.equal(result.data.length, 5)
      assert.ok(result.data.every(row => row.relationships.group.data.id === '1'))
      return peak
    }
    const few = await counted(20)
    const many = await counted(300)
    assert.deepEqual({ few, many }, { few: 2, many: 2 })
  })
})
