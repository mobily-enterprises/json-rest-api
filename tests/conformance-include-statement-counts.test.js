import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createIdConformanceApi, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'

const CHILDREN = 3
const tables = { memberships: 'conformance_memberships', items: 'conformance_items', groups: 'conformance_groups' }

// Each include path reads one batch per related table and level, whatever the
// parents: a page of 5 groups (15 items) costs the statements a page of 200
// groups (600 items, past the 100-identifier list and the default page) does.
// The standard many-to-many include is left out: its parent map pages its
// links 101 a statement by design (tests/conformance-include-allocation.test.js).
const paths = [
  { label: 'belongsTo', resource: 'items', include: ['group'] },
  { label: 'polymorphic belongsTo', resource: 'items', include: ['subject'] },
  { label: 'hasMany', resource: 'groups', include: ['items'] },
  { label: 'reverse polymorphic hasMany', resource: 'groups', include: ['mentions'] },
  { label: 'hasOne', resource: 'groups', include: ['firstItem'] },
  { label: 'many-to-many', resource: 'groups', include: ['members'], window: true },
  { label: 'many-to-many from the other side', resource: 'items', include: ['groups'], window: true },
  { label: 'two levels through hasMany and belongsTo', resource: 'groups', include: ['items.group'] },
  { label: 'two levels through belongsTo and hasOne', resource: 'items', include: ['group.firstItem'] },
  { label: 'two levels through reverse polymorphic and polymorphic', resource: 'groups', include: ['mentions.subject'] },
  { label: 'two levels through many-to-many and hasMany', resource: 'items', include: ['groups.items'], window: true }
]

for (const { strategy, include } of [
  { strategy: 'standard', include: undefined },
  { strategy: 'window', include: { strategy: 'window', limit: 2 } }
]) {
  describe(`Include statements at 5 and 200 parents, ${strategy} to-many includes (${storageMode.mode})`, () => {
    let fixture
    before(async () => {
      fixture = await createConformanceFixture({
        createApi: createIdConformanceApi,
        apiOptions: { collectionInclude: include, manyToManyInclude: include, inverseMembership: true, queryMaxLimit: 600 },
        tables
      })
    })
    after(async () => { await fixture?.close() })

    // Group g has items 1000 + (g - 1) * 3 + 1 through + 3, each naming g as its group and subject, and a member of g.
    async function seedGroups (groups) {
      await fixture.reset()
      const { knex, api } = fixture
      await seedStorageAdapterRecords(knex, api.resources.groups.vars.schemaInfo,
        Array.from({ length: groups }, (_, index) => ({ id: String(index + 1), name: `Group ${index + 1}` })))
      const items = Array.from({ length: groups * CHILDREN }, (_, index) => {
        const group = String(Math.floor(index / CHILDREN) + 1)
        return { id: String(1001 + index), name: `Item ${1001 + index}`, groupId: group, subjectType: 'groups', subjectId: group, active: true, score: 0 }
      })
      for (let offset = 0; offset < items.length; offset += 100) {
        await seedStorageAdapterRecords(knex, api.resources.items.vars.schemaInfo, items.slice(offset, offset + 100))
      }
      for (let group = 1; group <= groups; group++) {
        await api.resources.groups.postRelationship({
          id: String(group),
          relationshipName: 'members',
          returning: 'none',
          relationshipData: items.filter(item => item.groupId === String(group)).map(({ id }) => ({ type: 'items', id }))
        })
      }
    }

    async function measurePaths (groups) {
      await seedGroups(groups)
      const counts = new Map()
      for (const path of paths) {
        if (path.window && !include) continue
        const size = path.resource === 'groups' ? groups : groups * CHILDREN
        const { result, statements } = await fixture.measure(() => fixture.api.resources[path.resource].query({
          queryParams: { include: path.include, sort: ['id'], page: { size } }
        }))
        assert.equal(result.data.length, size, path.label)
        assert.ok(result.included.length > 0, `${path.label} includes records`)
        counts.set(path.label, statements)
      }
      return counts
    }

    it('reads each include path in the same statements at 5 and 200 parents', async () => {
      const small = await measurePaths(5)
      const large = await measurePaths(200)
      assert.ok(small.size > 0)
      for (const [label, statements] of small) {
        assert.equal(large.get(label), statements, `${label}: ${statements} statements at 5 parents, ${large.get(label)} at 200`)
      }
    })
  })
}
