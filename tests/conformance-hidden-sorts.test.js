import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createSchemaEnrichmentApi, registerResourceDeclarations } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { useRefusalDatabase } from './helpers/test-database.js'
import { RestApiValidationError } from '../lib/rest-api-errors.js'
import { parseJsonApiQuery } from '../plugins/core/lib/querying-writing/connectors-query-parser.js'

const tables = { items: 'schema_enrichment_items' }
const projectSecret = { type: 'string', hidden: true, select: ({ knex, column }) => knex.raw('??', [column('secret')]) }
const fields = { secret: { type: 'string', hidden: true } }
const searchSchema = {
  secretAlias: { type: 'string', actualField: 'secret' },
  projectedAlias: { type: 'string', actualField: 'projected' }
}
const invalidHiddenSort = error => {
  assert.ok(error instanceof RestApiValidationError)
  assert.equal(error.details.violations[0].rule, 'hidden_sort')
  assert.match(error.message, /hidden.*sort|sort.*hidden/i)
  // Located at the sort parameter, and the violation itself names the field and why.
  assert.equal(error.details.violations[0].field, 'sort')
  assert.match(error.details.violations[0].message, /^Hidden field '\w+' cannot be used for sorting: sort values appear in pagination cursors\.$/)
  return true
}

describe(`Hidden sort declarations (${storageMode.mode})`, () => {
  // Each declaration fails while its schema compiles, before its table is
  // created, so one database serves every case.
  const database = useRefusalDatabase()
  const cases = [
    ['stored allowlist', { sortableFields: ['secret'] }],
    ['stored default', { defaultSort: ['secret'] }],
    ['alias allowlist', { sortableFields: ['secretAlias'] }],
    ['alias default', { defaultSort: ['-secretAlias'] }],
    ['projection flag', { queryFields: { projected: { ...projectSecret, sortable: true } } }],
    ['projection allowlist', { queryFields: { projected: projectSecret }, sortableFields: ['projected'] }],
    ['projection default', { queryFields: { projected: projectSecret }, defaultSort: '-projected' }],
    ['projection alias allowlist', { queryFields: { projected: projectSecret }, sortableFields: ['projectedAlias'] }],
    ['projection alias default', { queryFields: { projected: projectSecret }, defaultSort: '-projectedAlias' }]
  ]
  for (const [name, resourceOptions] of cases) {
    it(`rejects ${name} during compilation`, async () => {
      await assert.rejects(createSchemaEnrichmentApi(database.knex, { projections: true, fields, searchSchema, resourceOptions }), invalidHiddenSort)
    })
  }

  it('respects hidden relationship backing fields through their public alias', async () => {
    await assert.rejects(createSchemaEnrichmentApi(database.knex, {
      fields: { ownerId: { type: 'id', hidden: true, nullable: true, belongsTo: 'items', as: 'owner', search: true } },
      resourceOptions: { sortableFields: ['owner'] }
    }), invalidHiddenSort)
  })
})

describe(`Hidden sort runtime boundaries (${storageMode.mode})`, () => {
  let fixture, items, originalSortableFields
  const statements = []
  const capture = event => statements.push(event.sql)
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createSchemaEnrichmentApi,
      tables,
      apiOptions: {
        projections: true,
        fields: {
          ...fields,
          internal: { type: 'string', normallyHidden: true },
          secretLength: { type: 'integer', computed: true, dependencies: ['projected'], compute: ({ attributes }) => attributes.projected.length }
        },
        searchSchema: { ...searchSchema, internalAlias: { type: 'string', actualField: 'internal' } },
        resourceOptions: {
          sortableFields: ['id', 'name', 'internal', 'internalAlias'],
          queryFields: {
            projected: projectSecret,
            internalProjected: { type: 'string', normallyHidden: true, sortable: true, select: ({ knex, column }) => knex.raw('??', [column('internal')]) }
          }
        },
        hooks: {
          beforeDataQuery: {
            functionName: 'hidden-sort-hook-probe',
            handler: ({ context }) => { if (context.forcedSort) context.queryParams.sort = [context.forcedSort] }
          }
        }
      }
    })
    items = fixture.api.resources.items
    originalSortableFields = items.vars.sortableFields
    fixture.knex.on('query', capture)
  })
  beforeEach(async () => {
    items.vars.sortableFields = originalSortableFields
    items.vars.schemaInfo.queryFields.projected.sortable = false
    await fixture.reset()
    for (const [secret, internal] of [['sensitive-b', 'B'], ['sensitive-a', 'A'], ['sensitive-c', 'C']]) {
      await fixture.seed('items', { name: 'Visible', secret, internal })
    }
    statements.length = 0
  })
  after(async () => { fixture?.knex.off('query', capture); await fixture?.close() })

  for (const field of ['secret', 'secretAlias', 'projected', 'projectedAlias']) {
    it(`rejects a late ${field} allowlist/projection flag before SQL`, async () => {
      items.vars.sortableFields = ['id', field]
      items.vars.schemaInfo.queryFields.projected.sortable = true
      await assert.rejects(items.query({ queryParams: { sort: [field], page: { size: 1 } } }), RestApiValidationError)
      assert.deepEqual(statements, [])
    })

    it(`rejects a ${field} sort introduced by a query hook`, async () => {
      await assert.rejects(items.query({ queryParams: { page: { size: 1 } } }, { forcedSort: field }), error => {
        assert.equal(error.details?.violations?.[0]?.message, `Hidden field '${field}' cannot be used for sorting: sort values appear in pagination cursors.`)
        return invalidHiddenSort(error)
      })
      assert.deepEqual(statements, [])
    })
  }

  for (const format of ['jsonapi', 'plain']) {
    it(`keeps hidden dependencies available without exposing their values (${format})`, async () => {
      const result = await items.query({ format, queryParams: { fields: { items: 'name,secretLength' } } })
      for (const row of result.data) {
        assert.equal((format === 'plain' ? row : row.attributes).secretLength, 11)
      }
      assert.equal(JSON.stringify(result).includes('sensitive-'), false)
      for (const field of ['secret', 'projected']) {
        const selected = await items.query({ format, queryParams: { fields: { items: `name,${field}` } } })
        assert.equal(JSON.stringify(selected).includes('sensitive-'), false)
      }
    })

    for (const field of ['internal', 'internalAlias', 'internalProjected']) {
      it(`retains normallyHidden ${field} cursor values with sparse output (${format})`, async () => {
        let queryParams = { sort: [field], fields: { items: 'name' }, page: { size: 1 } }
        const ids = []
        for (let index = 0; index < 3; index++) {
          const result = await items.query({ format, queryParams })
          ids.push(...result.data.map(row => row.id))
          assert.equal(JSON.stringify(result.data).includes('internal'), false)
          if (!result.links.next) break
          assert.match(result.meta.pagination.cursor.next, new RegExp(`^${field}:[AB],id:`))
          queryParams = parseJsonApiQuery(new URL(result.links.next, 'http://test.invalid').search.slice(1))
        }
        assert.deepEqual(ids, ['2', '1', '3'])
      })
    }
  }
})

describe(`Hidden include sort declarations (${storageMode.mode})`, () => {
  // Registration refuses each, so one database serves them all.
  const database = useRefusalDatabase()
  for (const strategy of ['standard', 'window']) {
    const groups = ['groups', { relationships: { items: { type: 'hasMany', target: 'items', foreignKey: 'groupId', include: { strategy, orderBy: ['secret'], limit: 1 } } } }]
    const items = ['items', { schema: { secret: { type: 'string', hidden: true }, groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true } } }]
    for (const order of [[groups, items], [items, groups]]) {
      it(`rejects a hidden ${strategy} include orderBy when ${order[1][0]} registers after ${order[0][0]}`, async () => {
        // A declaration's refusal names the relationship option, not the request's sort parameter.
        await assert.rejects(registerResourceDeclarations(database.knex, order), error => {
          const message = "Invalid include orderBy for groups.items: Hidden field 'secret' cannot be used for sorting: sort values appear in pagination cursors. Sort the included 'items' by a public, scalar field."
          assert.ok(error instanceof RestApiValidationError)
          assert.equal(error.message, message)
          assert.deepEqual(error.details.fields, ['relationships.items.include.orderBy'])
          assert.deepEqual(error.details.violations, [{ field: 'relationships.items.include.orderBy', rule: 'hidden_sort', message }])
          return true
        })
      })
    }
  }
})
