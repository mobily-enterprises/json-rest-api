import { describe, it, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import {
  cleanTables,
  refusedAt
} from './helpers/test-utils.js'
import { createSearchSchemaMergeApi } from './fixtures/api-configs.js'
import { generateSearchSchemaFromSchema } from '../plugins/core/lib/querying-writing/schema-helpers.js'

import { createTestDatabase } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'

let database, knex

describe('SearchSchema Merge Behavior', () => {
  let api

  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    // Create API instance once - NEVER in beforeEach
    api = await createSearchSchemaMergeApi(knex)
  })

  after(async () => {
    // Clean up - destroy connection
    try { await database?.close() } finally { storageMode.clearRegistry(knex) }
  })

  beforeEach(async () => {
    // Clean tables between tests
    await cleanTables(knex, ['searchmerge_products', 'searchmerge_users', 'searchmerge_orders'])
  })

  it('should merge search:true fields with explicit searchSchema', async () => {
    // First do a query to trigger schema compilation
    await api.resources.products.query({
      queryParams: {}
    })

    // Get the compiled searchSchema for products (has both search:true and searchSchema)
    const scope = api.resources.products
    const searchSchema = scope.vars.schemaInfo.searchSchemaInstance

    // Verify searchSchema exists
    assert.ok(searchSchema, 'searchSchema should exist')
    assert.ok(searchSchema.structure, 'searchSchema should have structure')

    // Check that search:true fields were added
    // Their default = operator is proved by the filtering test below
    assert.ok(searchSchema.structure.name, 'name field should be searchable')
    assert.ok(searchSchema.structure.description, 'description field should be searchable')
    assert.ok(searchSchema.structure.sku, 'sku field should be searchable')

    // Check that explicit searchSchema fields override search:true
    assert.ok(searchSchema.structure.price, 'price field should be searchable')
    assert.equal(searchSchema.structure.price.filterOperator, 'between', 'price should use between operator from searchSchema')

    // Check that arbitrary public filter keys are allowed when defined intentionally
    assert.ok(searchSchema.structure.term, 'term alias should be searchable')
    assert.deepEqual(searchSchema.structure.term.oneOf, ['name', 'description'], 'term should map to multiple fields')

    // Check that virtual fields from searchSchema are present
    assert.ok(searchSchema.structure.category_name, 'category_name virtual field should be searchable')
    assert.equal(searchSchema.structure.category_name.filterOperator, 'like', 'category_name should use like operator')
    assert.equal(searchSchema.structure.category_name.actualField, 'category.name', 'category_name should map to category.name')

    assert.ok(searchSchema.structure.availability, 'availability custom filter should be searchable')
    assert.equal(typeof searchSchema.structure.availability.applyFilter, 'function', 'availability should use custom backend logic')

    // Check explicit searchSchema field not marked with search:true
    assert.ok(searchSchema.structure.status, 'status field should be searchable from searchSchema')
    assert.equal(searchSchema.structure.status.filterOperator, 'in', 'status should use in operator')

    // Check that non-searchable fields are not included
    assert.ok(!searchSchema.structure.category_id, 'category_id should not be searchable')
  })

  it('should work with only search:true fields (no explicit searchSchema)', async () => {
    // First do a query to trigger schema compilation
    await api.resources.users.query({
      queryParams: {}
    })

    // Get the compiled searchSchema for users (only search:true fields)
    const scope = api.resources.users
    const searchSchema = scope.vars.schemaInfo.searchSchemaInstance

    assert.ok(searchSchema, 'searchSchema should exist')
    assert.ok(searchSchema.structure.username, 'username should be searchable')
    assert.ok(searchSchema.structure.email, 'email should be searchable')
    assert.ok(searchSchema.structure.bio, 'bio should be searchable')
    assert.equal(searchSchema.structure.bio.filterOperator, 'like', 'bio should use like operator')
    assert.ok(!searchSchema.structure.age, 'age should not be searchable')
  })

  it('should work with only explicit searchSchema (no search:true)', async () => {
    // First do a query to trigger schema compilation
    await api.resources.orders.query({
      queryParams: {}
    })

    // Get the compiled searchSchema for orders (only explicit searchSchema)
    const scope = api.resources.orders
    const searchSchema = scope.vars.schemaInfo.searchSchemaInstance

    assert.ok(searchSchema, 'searchSchema should exist')
    assert.ok(searchSchema.structure.order_number, 'order_number should be searchable')
    assert.ok(searchSchema.structure.status, 'status should be searchable')
    assert.equal(searchSchema.structure.status.filterOperator, 'in', 'status should use in operator')
    assert.ok(!searchSchema.structure.total, 'total should not be searchable')
  })

  it('should reject invalid filter keys that are not part of the public searchSchema contract', async () => {
    await assert.rejects(
      async () => {
        await api.resources.products.query({
          queryParams: {
            filters: {
              invalid_field: 'nope'
            }
          }
        })
      },
      (error) => {
        assert.equal(error?.code, 'REST_API_VALIDATION')
        refusedAt('queryParams.filters.invalid_field', { rule: 'FIELD_NOT_ALLOWED' })(error)
        assert.deepEqual(error.details?.violations?.map(({ field, rule }) => ({ field, rule })), [{ field: 'queryParams.filters.invalid_field', rule: 'FIELD_NOT_ALLOWED' }])
        return true
      },
      'Should reject fields that are not defined in searchSchema'
    )
  })

  it('filters by each merged search entry as its operator says', async () => {
    const seeded = {}
    for (const [key, attributes] of Object.entries({
      widget: { name: 'Widget', description: 'Small part', price: 10, sku: 'W-1', status: 'active' },
      widgetPro: { name: 'Widget Pro', description: 'Large part', price: 50, sku: 'W-2', status: 'inactive' },
      gadget: { name: 'Gadget', description: 'Widget holder', price: 90, sku: 'G-1', status: 'archived' }
    })) {
      seeded[key] = (await api.resources.products.post({ document: { data: { type: 'products', attributes } } })).data.id
    }
    const ids = async filters => (await api.resources.products.query({ queryParams: { filters, sort: ['id'] } })).data.map(record => record.id)

    // search: true fields take the default = operator
    assert.deepEqual(await ids({ name: 'Widget' }), [seeded.widget])
    assert.deepEqual(await ids({ description: 'Large part' }), [seeded.widgetPro])
    assert.deepEqual(await ids({ sku: 'G-1' }), [seeded.gadget])
    // searchSchema overrides price with between
    assert.deepEqual(await ids({ price: [20, 90] }), [seeded.widgetPro, seeded.gadget])
    // term matches like over name or description
    assert.deepEqual(await ids({ term: 'Widget' }), [seeded.widget, seeded.widgetPro, seeded.gadget])
    assert.deepEqual(await ids({ term: 'part' }), [seeded.widget, seeded.widgetPro])
    // availability runs its own filter on status
    assert.deepEqual(await ids({ availability: true }), [seeded.widget])
    assert.deepEqual(await ids({ availability: false }), [seeded.widgetPro])
    // status, searchable only through searchSchema, takes in
    assert.deepEqual(await ids({ status: ['active', 'archived'] }), [seeded.widget, seeded.gadget])
  })

  it('should keep canonical belongsTo field keys searchable alongside relationship aliases', () => {
    const searchSchema = generateSearchSchemaFromSchema({
      petId: {
        type: 'id',
        belongsTo: 'pets',
        as: 'pet',
        search: true
      }
    }, null)

    assert.ok(searchSchema.pet, 'relationship alias should stay searchable')
    assert.equal(searchSchema.pet.actualField, 'petId')
    assert.ok(searchSchema.petId, 'canonical field key should stay searchable for parent filters')
    assert.equal(searchSchema.petId.actualField, 'petId')
  })
})
