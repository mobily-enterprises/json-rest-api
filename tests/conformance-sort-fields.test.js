import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createSchemaEnrichmentApi, registerResourceDeclarations } from './fixtures/api-configs.js'
import { RestApiValidationError } from '../lib/rest-api-errors.js'
import { storageMode } from './helpers/storage-mode.js'
import { useRefusalDatabase } from './helpers/test-database.js'
import { parseJsonApiQuery } from '../plugins/core/lib/querying-writing/connectors-query-parser.js'

const tables = { items: 'schema_enrichment_items' }
const fromLink = link => parseJsonApiQuery(new URL(link, 'http://test.invalid').search.slice(1))

describe(`Logical sort fields (${storageMode.mode})`, () => {
  let fixture, items
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createSchemaEnrichmentApi,
      tables,
      apiOptions: {
        fields: {
          name: { type: 'string', storage: { column: 'display "name' } },
          amount: { type: 'string' },
          score: { type: 'integer', nullable: true },
          occurredAt: { type: 'dateTime', nullable: true }
        },
        searchSchema: {
          id: { type: 'string', actualField: 'amount' },
          name: { type: 'string', actualField: 'amount' },
          displayName: { type: 'string', actualField: 'name' },
          score: { type: 'boolean', actualField: 'amount' },
          occurredAt: { type: 'boolean', actualField: 'amount' }
        },
        resourceOptions: { sortableFields: ['id', 'name', 'displayName', 'score', 'occurredAt'], enablePaginationCounts: true }
      }
    })
    items = fixture.api.resources.items
  })
  beforeEach(async () => {
    await fixture.reset()
    for (const [name, amount, score] of [['Bravo', 'Zulu', 2], ['Alpha', 'Alpha', null], ['Charlie', 'Mike', 1], ['Bravo', 'Delta', 2]]) {
      const occurredAt = score === null ? null : `2026-09-0${score}T01:02:03.000Z`
      await fixture.seed('items', { name, amount, score, occurredAt, obsolete: 'selected' })
    }
  })
  after(async () => fixture?.close())

  for (const filter of ['id', 'name']) {
    it(`keeps the explicit ${filter} filter alias`, async () => {
      const result = await items.query({ queryParams: { filters: { [filter]: 'Zulu' } } })
      assert.deepEqual(result.data.map(row => row.id), ['1'])
    })
  }

  for (const [sort, expected] of [
    [['id'], ['1', '2', '3', '4']],
    [['-id'], ['4', '3', '2', '1']],
    [['name'], ['2', '1', '4', '3']],
    // The ID follows a descending key: the Bravo and score-2 ties come 4, 1.
    [['-name'], ['3', '4', '1', '2']],
    [['displayName'], ['2', '1', '4', '3']],
    [['-displayName'], ['3', '4', '1', '2']],
    [['score'], ['3', '1', '4', '2']],
    [['-score'], ['4', '1', '3', '2']],
    [['occurredAt'], ['3', '1', '4', '2']],
    [['-occurredAt'], ['4', '1', '3', '2']]
  ]) {
    for (const format of ['jsonapi', 'plain']) {
      it(`uses logical ${sort} for sparse offset and cursor pages (${format})`, async () => {
        const params = { sort, fields: { items: 'obsolete' } }
        for (const mode of ['offset', 'cursor']) {
          const seen = []; const cursors = []
          let queryParams = { ...params, page: { size: 1, ...(mode === 'offset' ? { number: 1 } : {}) } }
          for (let index = 0; index < 5; index++) {
            const result = await items.query({ format, queryParams })
            seen.push(...result.data.map(row => row.id))
            for (const row of result.data) {
              assert.deepEqual(format === 'plain' ? Object.keys(row).sort() : Object.keys(row.attributes), format === 'plain' ? ['id', 'obsolete'] : ['obsolete'])
            }
            if (mode === 'offset') assert.equal(result.meta.pagination.total, 4)
            if (!result.links.next) break
            if (mode === 'cursor') {
              assert.ok(result.meta.pagination.cursor.next.startsWith(`${sort[0].replace(/^-/, '')}:`))
              cursors.push(result.meta.pagination.cursor.next)
            }
            queryParams = fromLink(result.links.next)
            assert.ok(index < 4, 'Traversal must terminate')
          }
          assert.deepEqual(seen, expected)
          if (mode === 'cursor') {
            const backwards = []
            queryParams = { ...params, page: { size: 1, before: cursors.at(-1) } }
            for (let index = 0; index < 4; index++) {
              const result = await items.query({ format, queryParams })
              backwards.unshift(...result.data.map(row => row.id))
              if (!result.links.next) break
              queryParams = fromLink(result.links.next)
              assert.ok(queryParams.page.before)
              assert.ok(index < 3, 'Backward traversal must terminate')
            }
            assert.deepEqual(backwards, expected.slice(0, -2))
          }
        }
      })
    }
  }
})

for (const strategy of ['standard', 'window']) {
  for (const field of ['name', 'displayName']) {
    describe(`Include ${strategy} ordering by ${field} (${storageMode.mode})`, () => {
      let fixture
      before(async () => {
        fixture = await createConformanceFixture({
          apiOptions: {
            groupOptions: { relationships: { items: { type: 'hasMany', target: 'items', foreignKey: 'groupId', include: { strategy, orderBy: [field], limit: 2 } } } },
            itemOptions: {
              sortableFields: ['id', 'name', 'displayName'],
              searchSchema: {
                id: { type: 'number', actualField: 'rank' },
                name: { type: 'number', actualField: 'rank' },
                displayName: { type: 'string', actualField: 'name' }
              }
            }
          }
        })
        for (const name of ['First', 'Second']) await fixture.seed('groups', { name })
        for (const [name, rank, group] of [['Bravo', 1, '1'], ['Alpha', 2, '1'], ['Bravo', 0, '1'], ['Bravo', 1, '2'], ['Alpha', 2, '2']]) {
          await fixture.seed('items', { name, rank }, { group: { data: { type: 'groups', id: group } } })
        }
      })
      after(async () => fixture?.close())
      it('uses logical fields and the resource ID tie-breaker with sparse child output', async () => {
        const result = await fixture.api.resources.groups.query({ queryParams: { include: ['items'], fields: { items: 'note' } } })
        // Both strategies cut each group's list on its own: the first group's three children to two, which it says.
        assert.deepEqual(result.data.map(row => row.relationships.items.data.map(item => item.id)), [['2', '1'], ['5', '4']])
        assert.deepEqual(result.data.map(row => row.relationships.items.meta), [{ hasMore: true, limit: 2 }, undefined])
        for (const row of result.included) assert.deepEqual(Object.keys(row.attributes), ['note'])
      })
    })
  }
}

for (const defaultSort of ['-name', ['-name'], [], null]) {
  describe(`Default sort ${JSON.stringify(defaultSort)} (${storageMode.mode})`, () => {
    let fixture
    before(async () => {
      fixture = await createConformanceFixture({ createApi: createSchemaEnrichmentApi, tables, apiOptions: { resourceOptions: { defaultSort } } })
      await fixture.seed('items', { name: 'Alpha' })
      await fixture.seed('items', { name: 'Bravo' })
    })
    after(async () => fixture?.close())
    it('applies the default while allowing explicit query ordering', async () => {
      const query = sort => fixture.api.resources.items.query({ queryParams: { ...(sort ? { sort } : {}), fields: { items: 'amount' }, page: { size: 1 } } })
      const first = await query()
      const descending = defaultSort && defaultSort.length > 0
      assert.equal(first.data[0].id, descending ? '2' : '1')
      const next = await fixture.api.resources.items.query({ queryParams: fromLink(first.links.next) })
      assert.equal(next.data[0].id, descending ? '1' : '2')
      assert.equal((await query(['id'])).data[0].id, '1')
    })
  })
}

describe(`Invalid default sorts (${storageMode.mode})`, () => {
  // Each declaration fails while its resource registers, before its table is
  // created, so one database serves every case.
  const database = useRefusalDatabase()
  for (const defaultSort of [{ field: 'name', direction: 'desc' }, { column: 'name' }, true, 1, ['name', {}]]) {
    it(`rejects ${JSON.stringify(defaultSort)} during initialization`, async () => {
      await assert.rejects(createSchemaEnrichmentApi(database.knex, { resourceOptions: { defaultSort } }), /defaultSort.*string/i)
    })
  }
})

// AnyAPI storage checks once the stored descriptor's fields are merged: anyapi-schema-sync sorts by stored-only fields and aliases.
describe(`Sort declarations naming no field (${storageMode.mode})`, () => {
  // Each declaration fails while its resource registers, so one database serves every case.
  const database = useRefusalDatabase()
  const refusedAt = (option, rule, message) => error => {
    assert.ok(error instanceof RestApiValidationError, `${error?.name}: ${error?.message}`)
    assert.equal(error.message, message)
    assert.deepEqual(error.details.violations.map(({ field, rule }) => [field, rule]), [[option, rule]])
    return true
  }
  const fields = 'id, name, amount, obsolete'
  // The AnyAPI tables appear with the first registration that reaches the registry.
  const storedDeclarations = async () => storageMode.isAnyApi() && await database.knex.schema.hasTable('any_resource_configs')
    ? database.knex('any_resource_configs').orderBy('id').select('tenant_id', 'resource', 'schema_version', 'definition_json')
    : []
  for (const [label, resourceOptions, option, rule, message] of [
    ['a sortable field that is not a field', { sortableFields: ['id', 'titel'] }, 'sortableFields', 'unknown_sort_field',
      `sortableFields in 'items' names 'titel', which is not a field of 'items'. Name a stored field, query field or search alias, such as: ${fields}.`],
    ['a sortable related attribute', { sortableFields: ['id', 'author.name'] }, 'sortableFields', 'unknown_sort_field',
      "sortableFields in 'items' names 'author.name', which is not a field of 'items'. A related attribute is sorted through a query field (queryFields) that selects it. " +
      `Name a stored field, query field or search alias, such as: ${fields}.`],
    ['a default sort that is not a field', { defaultSort: ['-missing'] }, 'defaultSort', 'unknown_sort_field',
      `defaultSort in 'items' names 'missing', which is not a field of 'items'. Name a stored field, query field or search alias, such as: ${fields}.`],
    ['a default sort outside sortableFields', { sortableFields: ['name'], defaultSort: ['-amount'] }, 'defaultSort', 'unsortable_default_sort',
      "defaultSort in 'items' names 'amount', which is not a sortable field of 'items' (sortable: id, name). Add it to sortableFields or change defaultSort."]
  ]) {
    it(`refuses ${label} at registration`, async () => {
      const before = await storedDeclarations()
      await assert.rejects(createSchemaEnrichmentApi(database.knex, { resourceOptions, createTable: false }), refusedAt(option, rule, message))
      // A refused start stores nothing: AnyAPI checks before the registry writes the declaration.
      assert.deepEqual(await storedDeclarations(), before)
    })
  }

  it('refuses an include orderBy naming no field of the target, in either order', async () => {
    const groups = ['groups', { relationships: { items: { type: 'hasMany', target: 'items', foreignKey: 'groupId', include: { orderBy: ['-nope'] } } } }]
    const items = ['items', { schema: { groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true } } }]
    for (const order of [[groups, items], [items, groups]]) {
      await assert.rejects(registerResourceDeclarations(database.knex, order), refusedAt('relationships.items.include.orderBy', 'unknown_sort_field',
        "The include orderBy of groups.items names 'nope', which is not a field of 'items'. Name a stored field, query field or search alias, such as: id, name, groupId."))
    }
  })

  it('registers sorts by stored fields, aliases and relationship names', async () => {
    const api = await createSchemaEnrichmentApi(database.knex, { resourceOptions: { sortableFields: ['id', 'name', 'amount'], defaultSort: ['-amount', 'name'] }, createTable: false })
    assert.deepEqual(api.resources.items.vars.defaultSort, ['-amount', 'name'])
    const related = await registerResourceDeclarations(database.knex, [
      ['groups', { relationships: { items: { type: 'hasMany', target: 'items', foreignKey: 'groupId', include: { orderBy: ['group', '-name'] } } } }],
      ['items', { schema: { groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true } }, sortableFields: ['name', 'group'], defaultSort: ['group'] }]
    ])
    assert.deepEqual(Object.keys(related.resources), ['groups', 'items'])
  })

  it('accepts sorts and include orders by a field only the stored descriptor has', storageMode.only('anyapi', 'only AnyAPI storage keeps fields another server added'), async () => {
    const first = await createSchemaEnrichmentApi(database.knex, { createTable: false })
    await first.resources.items.addKnexFields({ fields: { extra: { type: 'string', nullable: true } } })
    const second = await createSchemaEnrichmentApi(database.knex, { resourceOptions: { sortableFields: ['name', 'extra'], defaultSort: ['extra'] }, createTable: false })
    assert.deepEqual(second.resources.items.vars.defaultSort, ['extra'])
    const groups = await registerResourceDeclarations(database.knex, [
      ['items', { schema: { groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true } } }],
      ['groups', { relationships: { items: { type: 'hasMany', target: 'items', foreignKey: 'groupId', include: { orderBy: ['-name'] } } } }]
    ])
    await groups.resources.items.addKnexFields({ fields: { rank: { type: 'integer', nullable: true } } })
    const restarted = await registerResourceDeclarations(database.knex, [
      ['items', { schema: { groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true } } }],
      ['groups', { relationships: { items: { type: 'hasMany', target: 'items', foreignKey: 'groupId', include: { orderBy: ['-rank'] } } } }]
    ])
    assert.deepEqual(Object.keys(restarted.resources), ['items', 'groups'])
  })
})
