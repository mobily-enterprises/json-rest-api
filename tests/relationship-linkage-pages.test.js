import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createIdConformanceApi, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { LINKAGE_READ_PAGE_SIZE } from '../plugins/core/lib/querying-writing/knex-constants.js'

const LARGE = 2500
const SMALL = 5

// getRelationship lists every identifier of a to-many relationship (see the
// changelog); it reads them in pages, so no statement returns more than a page
// and the statements grow only with the pages.
describe(`Relationship endpoint linkage pages (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createIdConformanceApi,
      apiOptions: { inverseMembership: true },
      tables: { memberships: 'conformance_memberships', items: 'conformance_items', groups: 'conformance_groups' }
    })
    const { knex, api } = fixture
    await seedStorageAdapterRecords(knex, api.resources.groups.vars.schemaInfo, [{ id: '1', name: 'Large' }, { id: '2', name: 'Small' }])
    // Items 1-2500 belong to, mention and are members of group 1; the next five of group 2.
    const items = Array.from({ length: LARGE + SMALL }, (_, index) => {
      const group = index < LARGE ? '1' : '2'
      return { id: String(index + 1), name: `Item ${index + 1}`, groupId: group, subjectType: 'groups', subjectId: group, active: true, score: 0 }
    })
    for (let offset = 0; offset < items.length; offset += 100) {
      await seedStorageAdapterRecords(knex, api.resources.items.vars.schemaInfo, items.slice(offset, offset + 100))
    }
    for (const group of ['1', '2']) {
      await api.resources.groups.postRelationship({ id: group, relationshipName: 'members', relationshipData: items.filter(item => item.groupId === group).map(({ id }) => ({ type: 'items', id })) })
    }
  })
  after(async () => { await fixture?.close() })

  const read = async (id, relationshipName) => {
    let largest = 0
    const response = rows => { if (Array.isArray(rows)) largest = Math.max(largest, rows.length) }
    fixture.knex.on('query-response', response)
    try {
      const { result, statements } = await fixture.measure(() => fixture.api.resources.groups.getRelationship({ id, relationshipName }))
      return { ids: result.data.map(identifier => identifier.id), statements, largest }
    } finally { fixture.knex.off('query-response', response) }
  }

  for (const relationshipName of ['items', 'mentions', 'members']) {
    it(`lists all ${LARGE} ${relationshipName} in statements of at most a page each`, async () => {
      const small = await read('2', relationshipName)
      const large = await read('1', relationshipName)
      assert.deepEqual(small.ids.sort(), Array.from({ length: SMALL }, (_, index) => String(LARGE + index + 1)).sort())
      assert.equal(new Set(large.ids).size, LARGE)
      assert.ok(large.ids.every(id => Number(id) >= 1 && Number(id) <= LARGE))
      assert.ok(large.largest <= LINKAGE_READ_PAGE_SIZE + 1, `a statement returned ${large.largest} rows`)
      // The small list is one page; the large one takes its further pages, and nothing else.
      assert.equal(large.statements - small.statements, Math.ceil(LARGE / LINKAGE_READ_PAGE_SIZE) - 1, `${small.statements} statements for ${SMALL}, ${large.statements} for ${LARGE}`)
    })
  }
})
