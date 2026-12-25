import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  validateJsonApiStructure,
  cleanTables,
  createJsonApiDocument
} from './helpers/test-utils.js'
import { createCursorPaginationApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { createTestDatabase } from './helpers/test-database.js'

let database, knex, api

async function countAnyRecords (resource) {
  const result = await knex('any_records')
    .where({
      tenant_id: api.anyapi.tenantId,
      resource
    })
    .count('* as count')
    .first()

  return Number(result?.count ?? 0)
}

describe('Multi-field Cursor Pagination', () => {
  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    api = await createCursorPaginationApi(knex)
  })

  after(async () => {
    try { await database?.close() } finally { storageMode.clearRegistry(knex) }
  })

  it('cleans cursor fixture records from AnyAPI canonical storage', {
    skip: !storageMode.isAnyApi() && 'AnyAPI storage only; covered by npm run test:anyapi'
  }, async () => {
    await cleanTables(knex, ['cursor_products', 'cursor_items'])

    await api.resources.products.post({
      document: createJsonApiDocument('products', {
        name: 'Cleanup Product',
        category: 'Cleanup',
        brand: 'Fixture',
        price: 10,
        sku: 'CLEAN-001'
      }),
      format: 'jsonapi'
    })

    await api.resources.items.post({
      document: createJsonApiDocument('items', {
        code: 'CLEAN',
        name: 'Cleanup Item',
        category: 'Cleanup',
        type: 'fixture'
      }),
      format: 'jsonapi'
    })

    assert.equal(await countAnyRecords('products'), 1)
    assert.equal(await countAnyRecords('items'), 1)

    await cleanTables(knex, ['cursor_products'])

    assert.equal(await countAnyRecords('products'), 0)
    assert.equal(await countAnyRecords('items'), 1)

    await cleanTables(knex, ['cursor_items'])

    assert.equal(await countAnyRecords('items'), 0)
  })

  describe('Basic Multi-field Cursor Pagination', () => {
    beforeEach(async () => {
      await cleanTables(knex, ['cursor_products'])

      // Create test data with some duplicate categories and brands
      const products = [
        { name: 'Apple', category: 'Fruit', brand: 'Fresh Farm', price: 2.50, sku: 'FF-001' },
        { name: 'Banana', category: 'Fruit', brand: 'Fresh Farm', price: 1.50, sku: 'FF-002' },
        { name: 'Cherry', category: 'Fruit', brand: 'Fresh Farm', price: 3.00, sku: 'FF-003' },
        { name: 'Date', category: 'Fruit', brand: 'Desert Delights', price: 4.00, sku: 'DD-001' },
        { name: 'Elderberry', category: 'Fruit', brand: 'Wild Harvest', price: 5.00, sku: 'WH-001' },
        { name: 'Asparagus', category: 'Vegetable', brand: 'Green Gardens', price: 3.50, sku: 'GG-001' },
        { name: 'Broccoli', category: 'Vegetable', brand: 'Green Gardens', price: 2.00, sku: 'GG-002' },
        { name: 'Carrot', category: 'Vegetable', brand: 'Root Ranch', price: 1.00, sku: 'RR-001' }
      ]

      for (const product of products) {
        await api.resources.products.post({
          document: createJsonApiDocument('products', product),
          format: 'jsonapi'
        })
      }
    })

    it('should handle cursor pagination with multi-field sorting without skipping records', async () => {
      // Sort by category first (which has duplicates), then by name
      const pageSize = 3
      const allProducts = []
      let cursor = null
      let pageCount = 0

      // Collect all products through cursor pagination
      while (pageCount < 10) { // Safety limit
        const result = await api.resources.products.query({
          queryParams: {
            page: {
              size: pageSize,
              ...(cursor && { after: cursor })
            },
            sort: ['category', 'name']
          },
          format: 'jsonapi'
        })

        validateJsonApiStructure(result, true)
        allProducts.push(...result.data)
        pageCount++

        if (!result.meta.pagination.hasMore) {
          break
        }
        cursor = result.meta.pagination.cursor.next
      }

      // Verify we got all 8 products
      assert.equal(allProducts.length, 8, 'Should retrieve all 8 products')

      // Verify the order is correct
      const productNames = allProducts.map(p => p.attributes.name)
      const expectedOrder = [
        'Apple', 'Banana', 'Cherry', 'Date', 'Elderberry', // All Fruits in alphabetical order
        'Asparagus', 'Broccoli', 'Carrot' // All Vegetables in alphabetical order
      ]
      assert.deepEqual(productNames, expectedOrder, 'Products should be in correct order')

      // Verify no duplicates
      const ids = allProducts.map(p => p.id)
      const uniqueIds = [...new Set(ids)]
      assert.equal(ids.length, uniqueIds.length, 'Should have no duplicate products')
    })

    it('should handle DESC sorting with duplicates correctly', async () => {
      // Sort by category DESC, then name ASC
      const firstPage = await api.resources.products.query({
        queryParams: {
          page: { size: 3 },
          sort: ['-category', 'name']
        },
        format: 'jsonapi'
      })

      const secondPage = await api.resources.products.query({
        queryParams: {
          page: {
            size: 3,
            after: firstPage.meta.pagination.cursor.next
          },
          sort: ['-category', 'name']
        },
        format: 'jsonapi'
      })

      // Vegetables first (category DESC), each category by name ascending
      assert.deepEqual(firstPage.data.map(p => p.attributes.name), ['Asparagus', 'Broccoli', 'Carrot'])
      assert.deepEqual(secondPage.data.map(p => p.attributes.name), ['Apple', 'Banana', 'Cherry'])
    })

    it('should handle three-field sorting with multiple duplicate values', async () => {
      // Add more products with duplicate category AND brand
      await api.resources.products.post({
        document: createJsonApiDocument('products', {
          name: 'Zucchini',
          category: 'Vegetable',
          brand: 'Green Gardens',
          price: 2.50,
          sku: 'GG-003'
        }),
        format: 'jsonapi'
      })

      const pageSize = 2
      const allProducts = []
      let cursor = null
      let iterations = 0

      // Sort by category, brand, then name
      while (iterations < 20) {
        const result = await api.resources.products.query({
          queryParams: {
            page: {
              size: pageSize,
              ...(cursor && { after: cursor })
            },
            sort: ['category', 'brand', 'name']
          },
          format: 'jsonapi'
        })

        allProducts.push(...result.data)

        if (!result.meta.pagination.hasMore) {
          break
        }
        cursor = result.meta.pagination.cursor.next
        iterations += 1
      }

      assert(iterations < 20, 'Cursor pagination should converge within expected page count')

      // Find all Green Gardens vegetables
      const greenGardensVeggies = allProducts.filter(p =>
        p.attributes.category === 'Vegetable' &&
        p.attributes.brand === 'Green Gardens'
      )

      assert.equal(greenGardensVeggies.length, 3, 'Should have all 3 Green Gardens vegetables')

      // Verify they're in name order
      const ggNames = greenGardensVeggies.map(p => p.attributes.name)
      assert.deepEqual(ggNames, ['Asparagus', 'Broccoli', 'Zucchini'],
        'Green Gardens vegetables should be in alphabetical order by name')
    })

    it('should handle cursor pagination with numeric and text fields', async () => {
      // Sort by price (numeric), then category (text), then name (text)
      const firstPage = await api.resources.products.query({
        queryParams: {
          page: { size: 3 },
          sort: ['price', 'category', 'name']
        },
        format: 'jsonapi'
      })

      // The cheapest item is Carrot at 1.00
      assert.equal(firstPage.data[0].attributes.name, 'Carrot')
      assert.equal(firstPage.data[0].attributes.price, 1.00)

      // Get second page
      const secondPage = await api.resources.products.query({
        queryParams: {
          page: {
            size: 3,
            after: firstPage.meta.pagination.cursor.next
          },
          sort: ['price', 'category', 'name']
        },
        format: 'jsonapi'
      })

      assert.deepEqual(firstPage.data.map(p => p.attributes.name), ['Carrot', 'Banana', 'Broccoli'])
      assert.deepEqual(secondPage.data.map(p => [p.attributes.name, p.attributes.price]),
        [['Apple', 2.5], ['Cherry', 3], ['Asparagus', 3.5]])
    })

    it('should generate correct cursor values for multi-field sorting', async () => {
      const result = await api.resources.products.query({
        queryParams: {
          page: { size: 3 },
          sort: ['category', 'name']
        },
        format: 'jsonapi'
      })

      // Check that cursor is present
      assert(result.meta.pagination.cursor?.next, 'Should have next cursor')

      // The cursor should be parseable (not throwing an error)
      const cursor = result.meta.pagination.cursor.next
      assert(typeof cursor === 'string', 'Cursor should be a string')

      // Cursor should encode multiple field values
      // Since we're using the simplified format, it should contain field:value pairs
      assert(cursor.includes('category:'), 'Cursor should include category field')
      assert(cursor.includes('name:'), 'Cursor should include name field')
    })

    it('should handle page[before] with multi-field sorting', async () => {
      // First, get to the middle of the dataset
      const firstPage = await api.resources.products.query({
        queryParams: {
          page: { size: 4 },
          sort: ['category', 'name']
        },
        format: 'jsonapi'
      })

      const secondPage = await api.resources.products.query({
        queryParams: {
          page: {
            size: 4,
            after: firstPage.meta.pagination.cursor.next
          },
          sort: ['category', 'name']
        },
        format: 'jsonapi'
      })

      // Now go backwards from the second page
      const previousPage = await api.resources.products.query({
        queryParams: {
          page: {
            size: 4,
            before: `category:${encodeURIComponent(secondPage.data[0].attributes.category)},name:${encodeURIComponent(secondPage.data[0].attributes.name)},id:${encodeURIComponent(secondPage.data[0].id)}`
          },
          sort: ['category', 'name']
        },
        format: 'jsonapi'
      })

      assert.deepEqual(secondPage.data.map(p => p.attributes.name), ['Elderberry', 'Asparagus', 'Broccoli', 'Carrot'])
      // The four records before Elderberry, in sort order
      assert.deepEqual(previousPage.data.map(p => p.attributes.name), ['Apple', 'Banana', 'Cherry', 'Date'])
    })
  })

  describe('Edge Cases and Special Scenarios', () => {
    beforeEach(async () => {
      await cleanTables(knex, ['cursor_products', 'cursor_items'])
    })

    it('should handle all records having the same value in first sort field', async () => {
      // Create products all in the same category
      const products = [
        { name: 'Alpha', category: 'Electronics', brand: 'TechCo', price: 100, sku: 'TC-001' },
        { name: 'Beta', category: 'Electronics', brand: 'TechCo', price: 200, sku: 'TC-002' },
        { name: 'Gamma', category: 'Electronics', brand: 'GadgetInc', price: 150, sku: 'GI-001' },
        { name: 'Delta', category: 'Electronics', brand: 'GadgetInc', price: 250, sku: 'GI-002' },
        { name: 'Epsilon', category: 'Electronics', brand: 'TechCo', price: 300, sku: 'TC-003' }
      ]

      for (const product of products) {
        await api.resources.products.post({
          document: createJsonApiDocument('products', product),
          format: 'jsonapi'
        })
      }

      // Sort by category (all same), then brand, then name
      const pageSize = 2
      const allProducts = []
      let cursor = null
      let ended = false

      for (let page = 0; page < 10 && !ended; page++) {
        const result = await api.resources.products.query({
          queryParams: {
            page: {
              size: pageSize,
              ...(cursor && { after: cursor })
            },
            sort: ['category', 'brand', 'name']
          },
          format: 'jsonapi'
        })

        allProducts.push(...result.data)

        ended = !result.meta.pagination.hasMore
        cursor = result.meta.pagination.cursor?.next
      }

      assert.ok(ended, 'Five records in pages of two should end within 10 pages')
      assert.equal(allProducts.length, 5, 'Should get all 5 products')

      // Check order: should be grouped by brand, then by name
      const productInfo = allProducts.map(p => ({
        brand: p.attributes.brand,
        name: p.attributes.name
      }))

      // GadgetInc should come before TechCo
      const gadgetIncIndex = productInfo.findIndex(p => p.brand === 'GadgetInc')
      const firstTechCoIndex = productInfo.findIndex(p => p.brand === 'TechCo')
      assert(gadgetIncIndex < firstTechCoIndex, 'GadgetInc products should come before TechCo')
      assert.deepEqual(productInfo.map(p => p.name), ['Delta', 'Gamma', 'Alpha', 'Beta', 'Epsilon'],
        'Each brand should list its products by name')
    })

    it('should handle empty results with multi-field cursor', async () => {
      // Create one product
      await api.resources.products.post({
        document: createJsonApiDocument('products', {
          name: 'Single Product',
          category: 'Misc',
          brand: 'Generic',
          price: 10,
          sku: 'GEN-001'
        }),
        format: 'jsonapi'
      })

      // Get the first (and only) page
      const firstPage = await api.resources.products.query({
        queryParams: {
          page: { size: 5 },
          sort: ['category', 'name']
        },
        format: 'jsonapi'
      })

      assert.equal(firstPage.data.length, 1)
      assert.equal(firstPage.meta.pagination.hasMore, false)
      assert(!firstPage.meta.pagination.cursor?.next, 'Should not have next cursor on last page')
    })

    it('should handle special characters in multi-field cursors', async () => {
      // Create products with special characters
      const products = [
        { name: 'Product: Special', category: 'Cat:1', brand: 'Brand,A', price: 10, sku: 'SP-001' },
        { name: 'Product: Extra', category: 'Cat:1', brand: 'Brand,B', price: 20, sku: 'SP-002' },
        { name: 'Product: Normal', category: 'Cat:2', brand: 'Brand,A', price: 15, sku: 'SP-003' }
      ]

      for (const product of products) {
        await api.resources.products.post({
          document: createJsonApiDocument('products', product),
          format: 'jsonapi'
        })
      }

      // Navigate through pages
      const firstPage = await api.resources.products.query({
        queryParams: {
          page: { size: 1 },
          sort: ['category', 'brand', 'name']
        },
        format: 'jsonapi'
      })

      assert(firstPage.meta.pagination.cursor?.next, 'Should have cursor')

      // Use the cursor to get next page - should not throw
      const secondPage = await api.resources.products.query({
        queryParams: {
          page: {
            size: 1,
            after: firstPage.meta.pagination.cursor.next
          },
          sort: ['category', 'brand', 'name']
        },
        format: 'jsonapi'
      })

      assert.equal(secondPage.data.length, 1)
      assert.notEqual(secondPage.data[0].id, firstPage.data[0].id,
        'Should get different record on second page')

      const thirdPage = await api.resources.products.query({
        queryParams: {
          page: { size: 1, after: secondPage.meta.pagination.cursor.next },
          sort: ['category', 'brand', 'name']
        },
        format: 'jsonapi'
      })
      assert.deepEqual(
        [firstPage, secondPage, thirdPage].map(page => page.data.map(p => p.attributes.name)),
        [['Product: Special'], ['Product: Extra'], ['Product: Normal']],
        'Cursors holding : and , should resume after the exact record'
      )
      assert.equal(thirdPage.meta.pagination.hasMore, false)
    })

    it('should maintain stable sorting with custom id property', async () => {
      // Create items using the resource with custom ID property
      const items = [
        { code: 'A001', name: 'Apple', category: 'Fruit', type: 'Fresh' },
        { code: 'A002', name: 'Apricot', category: 'Fruit', type: 'Fresh' },
        { code: 'B001', name: 'Banana', category: 'Fruit', type: 'Fresh' },
        { code: 'C001', name: 'Carrot', category: 'Vegetable', type: 'Root' }
      ]

      for (const item of items) {
        await api.resources.items.post({
          document: createJsonApiDocument('items', item),
          format: 'jsonapi'
        })
      }

      // Query with multi-field sort
      const result = await api.resources.items.query({
        queryParams: {
          page: { size: 2 },
          sort: ['category', 'name']
        },
        format: 'jsonapi'
      })

      // Should use 'item_id' as the ID field in responses
      assert(result.data[0].id, 'Should have id field')
      assert(typeof result.data[0].id === 'string', 'ID should be a string')
      assert.deepEqual(result.data.map(i => i.attributes.name), ['Apple', 'Apricot'])

      // Cursor should work with custom ID
      assert.ok(result.meta.pagination.cursor?.next, 'Four items in pages of two should give a next cursor')
      const secondPage = await api.resources.items.query({
        queryParams: {
          page: {
            size: 2,
            after: result.meta.pagination.cursor.next
          },
          sort: ['category', 'name']
        },
        format: 'jsonapi'
      })

      assert.deepEqual(secondPage.data.map(i => i.attributes.name), ['Banana', 'Carrot'])
    })

    it('should advance when sorting by logical camelCase fields backed by snake_case storage columns', async () => {
      const products = [
        {
          name: 'Newest Product',
          category: 'Catalog',
          brand: 'Acme',
          price: 10,
          sku: 'CAMEL-001',
          createdAt: '2026-05-03T10:00:00.000Z'
        },
        {
          name: 'Recent Product',
          category: 'Catalog',
          brand: 'Acme',
          price: 20,
          sku: 'CAMEL-002',
          createdAt: '2026-05-03T09:00:00.000Z'
        },
        {
          name: 'Older Product',
          category: 'Catalog',
          brand: 'Acme',
          price: 30,
          sku: 'CAMEL-003',
          createdAt: '2026-05-03T08:00:00.000Z'
        }
      ]

      for (const product of products) {
        await api.resources.products.post({
          document: createJsonApiDocument('products', product),
          format: 'jsonapi'
        })
      }

      const firstPage = await api.resources.products.query({
        queryParams: {
          page: { size: 2 },
          sort: ['-createdAt']
        },
        format: 'jsonapi'
      })

      assert.equal(firstPage.data.length, 2)
      assert.equal(firstPage.meta.pagination.cursor?.next.includes('createdAt:'), true,
        'Cursor should include the logical createdAt field')

      const secondPage = await api.resources.products.query({
        queryParams: {
          page: {
            size: 2,
            after: firstPage.meta.pagination.cursor.next
          },
          sort: ['-createdAt']
        },
        format: 'jsonapi'
      })

      assert.deepEqual(
        firstPage.data.map((record) => record.attributes.name),
        ['Newest Product', 'Recent Product']
      )
      assert.deepEqual(
        firstPage.data.map((record) => record.attributes.createdAt),
        ['2026-05-03T10:00:00.000Z', '2026-05-03T09:00:00.000Z']
      )
      assert.deepEqual(
        secondPage.data.map((record) => record.attributes.name),
        ['Older Product']
      )
    })

    it('should handle the exact bug scenario - multiple fruits with same category', async () => {
      // This is the exact scenario from the bug report
      const products = [
        { name: 'Apple', category: 'Fruit', brand: 'Farm Fresh', price: 2.00, sku: 'FRUIT-001' },
        { name: 'Banana', category: 'Fruit', brand: 'Farm Fresh', price: 1.50, sku: 'FRUIT-002' },
        { name: 'Cherry', category: 'Fruit', brand: 'Farm Fresh', price: 3.00, sku: 'FRUIT-003' },
        { name: 'Date', category: 'Fruit', brand: 'Desert Farm', price: 4.00, sku: 'FRUIT-004' },
        { name: 'Asparagus', category: 'Vegetable', brand: 'Green Farm', price: 2.50, sku: 'VEG-001' }
      ]

      for (const product of products) {
        await api.resources.products.post({
          document: createJsonApiDocument('products', product),
          format: 'jsonapi'
        })
      }

      // Get first page with size 3 (should get Apple, Banana, Cherry)
      const firstPage = await api.resources.products.query({
        queryParams: {
          page: { size: 3 },
          sort: ['category', 'name']
        },
        format: 'jsonapi'
      })

      assert.equal(firstPage.data.length, 3)
      const firstPageNames = firstPage.data.map(p => p.attributes.name)
      assert.deepEqual(firstPageNames, ['Apple', 'Banana', 'Cherry'])

      // Get second page - MUST include Date (the bug would skip it)
      const secondPage = await api.resources.products.query({
        queryParams: {
          page: {
            size: 3,
            after: firstPage.meta.pagination.cursor.next
          },
          sort: ['category', 'name']
        },
        format: 'jsonapi'
      })

      const secondPageNames = secondPage.data.map(p => p.attributes.name)
      assert(secondPageNames.includes('Date'),
        'Second page MUST include Date - this was the bug where it would be skipped')
      assert.deepEqual(secondPageNames, ['Date', 'Asparagus'],
        'Second page should have Date and Asparagus in that order')
    })
  })
})
