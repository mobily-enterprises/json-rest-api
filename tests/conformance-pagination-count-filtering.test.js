import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createStorageAdapterUtilities } from '../plugins/core/lib/querying/storage-adapter-utils.js'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createSearchPolicyApi, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'

const tables = { notes: 'search_policy_notes', items: 'search_policy_items', groups: 'search_policy_groups', teams: 'search_policy_teams' }
const viewer = { visibility: { groups: ['group-a'] }, scopeValues: { workspaceId: 'workspace-a' } }
const PAGE_SIZE = 4

// A counted numbered page runs the query filters as an uncounted page does (the
// row policy, the autofilter and an application hook hiding archived rows): once
// for the resource, and once more through a has-many filter, whose semi-join reads
// the caller's rows of the resource too. It counts the rows of that filtered
// query, whatever its filters join.
describe(`Counted pages filter once (${storageMode.mode})`, () => {
  let fixture
  const calls = []
  before(async () => {
    fixture = await createConformanceFixture({ createApi: createSearchPolicyApi, tables })
    await fixture.api.customize({
      hooks: {
        knexQueryFiltering: {
          functionName: 'count-filtering-archive',
          handler: async ({ context }) => {
            const { scopeName, queryPurpose } = context.knexQuery
            calls.push(`${scopeName}:${queryPurpose}`)
            const column = createStorageAdapterUtilities({ context }).translateColumn(scopeName, 'note')
            context.knexQuery.query.where(builder => builder.whereNull(column).orWhereNot(column, 'archived'))
          }
        }
      }
    })
  })
  after(async () => { await fixture?.close() })

  const seed = async (groupCount, itemCount) => {
    await fixture.reset()
    const groups = Array.from({ length: groupCount }, (_, index) => ({
      id: String(index + 1),
      name: `${index % 2 ? 'Alpha' : 'Beta'} ${index + 1}`,
      note: index % 6 === 5 ? 'archived' : null,
      access_group: index % 4 === 3 ? 'group-b' : 'group-a',
      workspace_id: index % 5 === 4 ? 'workspace-b' : 'workspace-a'
    }))
    const items = Array.from({ length: itemCount }, (_, index) => ({
      id: String(index + 1),
      name: index % 3 ? 'red' : 'blue',
      note: index % 5 === 4 ? 'archived' : null,
      access_group: index % 7 === 6 ? 'group-b' : 'group-a',
      workspace_id: index % 9 === 8 ? 'workspace-b' : 'workspace-a',
      group_id: String(index % groupCount + 1)
    }))
    await seedStorageAdapterRecords(fixture.knex, fixture.api.resources.groups.vars.schemaInfo, groups)
    for (let offset = 0; offset < itemCount; offset += 100) {
      await seedStorageAdapterRecords(fixture.knex, fixture.api.resources.items.vars.schemaInfo, items.slice(offset, offset + 100))
    }
    const visible = row => row.note !== 'archived' && row.access_group === 'group-a' && row.workspace_id === 'workspace-a'
    return { groups: groups.filter(visible), items: items.filter(visible) }
  }

  // Reads every numbered page, checking each page's total and hook calls: `runs` of `type`'s filters a page.
  const readPages = async (type, filters, expected, runs = 1) => {
    const seen = []
    const filtered = filters ? { filters } : {}
    for (let number = 1; number === 1 || seen.length < expected.length; number++) {
      calls.length = 0
      const result = await fixture.api.resources[type].query({ queryParams: { ...filtered, sort: ['id'], page: { number, size: PAGE_SIZE } } }, viewer)
      const counted = [...calls]
      calls.length = 0
      await fixture.api.resources[type].query({ queryParams: { ...filtered, sort: ['id'], page: { size: PAGE_SIZE } } }, viewer)
      assert.deepEqual(counted, calls, `page ${number} filters as an uncounted page does`)
      assert.equal(counted.filter(call => call.startsWith(`${type}:`)).length, runs, `page ${number}: ${counted.join(', ')}`)
      assert.equal(result.meta.pagination.total, expected.length, `page ${number} total`)
      assert.equal(result.data.length, Math.min(PAGE_SIZE, expected.length - seen.length), `page ${number} rows`)
      seen.push(...result.data.map(row => row.id))
      if (!result.data.length) break
    }
    assert.deepEqual(seen.sort(), expected.map(row => row.id).sort())
  }

  for (const [groupCount, itemCount] of [[8, 24], [24, 150]]) {
    it(`counts the filtered, policy-restricted rows of a joined query, ${itemCount} items`, async () => {
      const visible = await seed(groupCount, itemCount)
      const visibleGroup = new Map(visible.groups.map(group => [group.id, group]))
      // A belongs-to join: items whose visible group's name contains Alpha.
      await readPages('items', { eitherName: 'Alpha' }, visible.items.filter(item => visibleGroup.get(item.group_id)?.name.includes('Alpha')))
      // A has-many join, many matching items per group: groups with a visible red item. The read and its semi-join's groups.
      await readPages('groups', { itemName: 'red' }, visible.groups.filter(group => visible.items.some(item => item.group_id === group.id && item.name === 'red')), 2)
      // No client filter: the mandatory filters alone decide the total.
      await readPages('items', undefined, visible.items)
    })
  }
})
