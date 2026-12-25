import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import {
  validateJsonApiStructure,
  cleanTables,
  createJsonApiDocument,
  createRelationship,
  resourceIdentifier
} from './helpers/test-utils.js'
import { createPaginationApi } from './fixtures/api-configs.js'
import { parseJsonApiQuery } from '../plugins/core/lib/querying-writing/connectors-query-parser.js'

import { createTestDatabase } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'

let database, knex

// API instance that persists across tests
let api

// Each block's tests only read, so its rows are seeded once, in one many-row write.
const seedBooks = (countryId, count, title) => api.resources.books.postMany({
  document: {
    data: Array.from({ length: count }, (_, index) => ({
      type: 'books',
      attributes: { title: title(index + 1) },
      relationships: { country: createRelationship(resourceIdentifier('countries', countryId)) }
    }))
  },
  format: 'jsonapi'
})

const parseLinkQuery = (link) => {
  const url = new URL(link, 'https://example.test')
  return parseJsonApiQuery(url.search.slice(1))
}

describe('Enhanced Pagination Features', () => {
  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    // Initialize API once with pagination features
    api = await createPaginationApi(knex)
  })

  after(async () => {
    // Close database connection
    try { await database?.close() } finally { storageMode.clearRegistry(knex) }
  })

  describe('Self Links', () => {
    let countryId

    before(async () => {
      await cleanTables(knex, [
        'pagination_countries', 'pagination_publishers', 'pagination_books'
      ])

      // Create test data
      const countryDoc = createJsonApiDocument('countries', { name: 'Test Country', code: 'TC' })
      const countryResult = await api.resources.countries.post({
        document: countryDoc,
        format: 'jsonapi'
      })
      countryId = countryResult.data.id

      // Create some books
      await seedBooks(countryResult.data.id, 3, i => `Book ${i}`)
    })

    it('should add self links to individual resources', async () => {
      const list = await api.resources.books.query({ format: 'jsonapi' })
      const firstId = list.data[0]?.id

      const result = await api.resources.books.get({
        id: firstId,
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, false)
      assert(result.data.links, 'Resource should have links')
      assert.equal(result.data.links.self, `/books/${firstId}`)
      assert(result.links, 'Response should have top-level links')
      assert.equal(result.links.self, `/books/${firstId}`)
    })

    it('should add self links to collection resources', async () => {
      const result = await api.resources.books.query({
        queryParams: {},
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, true)

      // Check individual resource links
      result.data.forEach(book => {
        assert(book.links, 'Each resource should have links')
        assert.equal(book.links.self, `/books/${book.id}`, 'Each resource should have a relative self link')
      })

      // Check top-level links
      assert(result.links, 'Response should have top-level links')
      assert.equal(result.links.self, '/books')
    })

    it('should add self links to included resources', async () => {
      const result = await api.resources.books.query({
        queryParams: {
          include: ['country']
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, true)
      assert(result.included, 'Should have included resources')

      assert.deepEqual(result.included.map(resource => resource.links?.self), [`/countries/${countryId}`],
        'The one included country should have its self link')
    })

    it('should serialize collection self-link query parameters in JSON:API form', async () => {
      const result = await api.resources.books.query({
        queryParams: {
          filters: {
            country: countryId
          },
          fields: {
            books: 'title,country',
            countries: 'name,code'
          },
          include: ['country'],
          sort: ['title']
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, true)

      const selfUrl = new URL(result.links.self, 'https://example.test')
      const selfQuery = parseLinkQuery(result.links.self)

      assert.equal(selfUrl.searchParams.get('filter[country]'), countryId)
      assert.equal(selfUrl.searchParams.has('filters[country]'), false)
      assert.deepEqual(selfQuery.filters, { country: countryId })
      assert.deepEqual(selfQuery.include, ['country'])
      assert.deepEqual(selfQuery.sort, ['title'])
      assert.deepEqual(selfQuery.fields, {
        books: 'title,country',
        countries: 'name,code'
      })
    })
  })

  describe('Pagination Metadata', () => {
    before(async () => {
      await cleanTables(knex, [
        'pagination_countries', 'pagination_publishers', 'pagination_books'
      ])

      // Create test data
      const countryDoc = createJsonApiDocument('countries', { name: 'Test Country', code: 'TC' })
      const countryResult = await api.resources.countries.post({
        document: countryDoc,
        format: 'jsonapi'
      })

      // Create 10 books for pagination testing
      await seedBooks(countryResult.data.id, 10, i => `Book ${String(i).padStart(2, '0')}`)
    })

    it('should include pagination metadata in response', async () => {
      const result = await api.resources.books.query({
        queryParams: {
          page: { number: 2, size: 3 }
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, true)
      assert(result.meta, 'Response should have meta')
      assert(result.meta.pagination, 'Meta should have pagination')

      const pagination = result.meta.pagination
      assert.equal(pagination.page, 2)
      assert.equal(pagination.pageSize, 3)
      assert.equal(pagination.total, 10)
      assert.equal(pagination.pageCount, 4)
      assert.equal(pagination.hasMore, true)
    })

    it('should calculate hasMore correctly for last page', async () => {
      const result = await api.resources.books.query({
        queryParams: {
          page: { number: 4, size: 3 }
        },
        format: 'jsonapi'
      })

      assert.equal(result.meta.pagination.hasMore, false)
      assert.equal(result.meta.pagination.page, 4)
      assert.equal(result.meta.pagination.pageCount, 4)
    })

    it('should include pagination links', async () => {
      const result = await api.resources.books.query({
        queryParams: {
          page: { number: 2, size: 3 }
        },
        format: 'jsonapi'
      })

      assert(result.links, 'Response should have links')
      assert(result.links.self, 'Should have self link')
      assert(result.links.first, 'Should have first link')
      assert(result.links.last, 'Should have last link')
      assert(result.links.prev, 'Should have prev link')
      assert(result.links.next, 'Should have next link')

      assert.deepEqual(parseLinkQuery(result.links.self).page, { number: 2, size: 3 })
      assert.deepEqual(parseLinkQuery(result.links.first).page, { number: 1, size: 3 })
      assert.deepEqual(parseLinkQuery(result.links.last).page, { number: 4, size: 3 })
      assert.deepEqual(parseLinkQuery(result.links.prev).page, { number: 1, size: 3 })
      assert.deepEqual(parseLinkQuery(result.links.next).page, { number: 3, size: 3 })
    })

    it('should not include prev link on first page', async () => {
      const result = await api.resources.books.query({
        queryParams: {
          page: { number: 1, size: 3 }
        },
        format: 'jsonapi'
      })

      assert.deepEqual(parseLinkQuery(result.links.first).page, { number: 1, size: 3 })
      assert.deepEqual(parseLinkQuery(result.links.next).page, { number: 2, size: 3 })
      assert(!result.links.prev, 'First page should not have prev link')
    })

    it('should not include next link on last page', async () => {
      const result = await api.resources.books.query({
        queryParams: {
          page: { number: 4, size: 3 }
        },
        format: 'jsonapi'
      })

      assert.deepEqual(parseLinkQuery(result.links.first).page, { number: 1, size: 3 })
      assert.deepEqual(parseLinkQuery(result.links.prev).page, { number: 3, size: 3 })
      assert(!result.links.next, 'Last page should not have next link')
    })

    it('should preserve other query parameters in pagination links', async () => {
      const result = await api.resources.books.query({
        queryParams: {
          page: { number: 2, size: 3 },
          sort: ['-title']
        },
        format: 'jsonapi'
      })

      assert(result.links, 'Should have links')
      assert(result.links.next, 'Should have next link since page 2 of 4')
      const nextQuery = parseLinkQuery(result.links.next)
      assert.deepEqual(nextQuery.sort, ['-title'])
      assert.deepEqual(nextQuery.page, { number: 3, size: 3 })
    })
  })

  describe('Cursor-based Pagination', () => {
    before(async () => {
      await cleanTables(knex, [
        'pagination_countries', 'pagination_publishers', 'pagination_books'
      ])

      // Create test data
      const countryDoc = createJsonApiDocument('countries', { name: 'Test Country', code: 'TC' })
      const countryResult = await api.resources.countries.post({
        document: countryDoc,
        format: 'jsonapi'
      })

      // Create books
      await seedBooks(countryResult.data.id, 15, i => `Book ${String(i).padStart(2, '0')}`)
    })

    it('should support cursor-based pagination with after parameter', async () => {
      // Get first page
      const firstPage = await api.resources.books.query({
        queryParams: {
          page: { size: 5 },
          sort: ['-id']
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(firstPage, true)
      assert.equal(firstPage.data.length, 5)
      assert(firstPage.meta.pagination.hasMore)
      assert(firstPage.meta.pagination.cursor?.next)

      // Get next page using cursor
      const secondPage = await api.resources.books.query({
        queryParams: {
          page: {
            size: 5,
            after: firstPage.meta.pagination.cursor.next
          },
          sort: ['-id']
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(secondPage, true)
      assert.equal(secondPage.data.length, 5)

      // Verify different records
      const firstPageIds = firstPage.data.map(b => b.id)
      const secondPageIds = secondPage.data.map(b => b.id)
      assert(!firstPageIds.some(id => secondPageIds.includes(id)), 'Pages should have different records')
    })

    it('should include cursor pagination links', async () => {
      const result = await api.resources.books.query({
        queryParams: {
          page: { size: 5 }
        },
        format: 'jsonapi'
      })

      assert(result.links)
      assert.deepEqual(parseLinkQuery(result.links.self).page, { size: 5 })
      assert.deepEqual(parseLinkQuery(result.links.first).page, { size: 5 })
      assert.equal(parseLinkQuery(result.links.next).page.after, result.meta.pagination.cursor.next, 'Next link should include cursor parameter')
    })

    it('should handle last page with cursor pagination', async () => {
      // Get to last page
      let currentCursor = null
      let result

      // Navigate through pages
      for (let i = 0; i < 3; i++) {
        result = await api.resources.books.query({
          queryParams: {
            page: {
              size: 5,
              ...(currentCursor && { after: currentCursor })
            }
          },
          format: 'jsonapi'
        })

        if (result.meta.pagination.cursor?.next) {
          currentCursor = result.meta.pagination.cursor.next
        }
      }

      // Last page should have no next cursor
      assert.equal(result.meta.pagination.hasMore, false)
      assert(!result.meta.pagination.cursor?.next)
      assert(!result.links.next)
    })
  })

  describe('Count Query Configuration', () => {
    before(async () => {
      await cleanTables(knex, [
        'pagination_countries', 'pagination_publishers', 'pagination_books'
      ])

      // Create test data
      const countryDoc = createJsonApiDocument('countries', { name: 'Test Country', code: 'TC' })
      const countryResult = await api.resources.countries.post({
        document: countryDoc,
        format: 'jsonapi'
      })

      // Create books
      await seedBooks(countryResult.data.id, 20, i => `Book ${i}`)
    })

    it('should include count by default', async () => {
      const result = await api.resources.books.query({
        queryParams: {
          page: { number: 1, size: 5 }
        },
        format: 'jsonapi'
      })

      assert.equal(result.meta.pagination.total, 20)
      assert.equal(result.meta.pagination.pageCount, 4)
    })

    it('should respect enablePaginationCounts when set to false', async () => {
      // Override the enablePaginationCounts setting for this scope
      const booksScope = api.resources.books
      const originalSetting = booksScope.vars.enablePaginationCounts
      booksScope.vars.enablePaginationCounts = false

      const statements = []
      const record = query => statements.push(query.sql)
      const page = async number => {
        statements.length = 0
        knex.on('query', record)
        try {
          const result = await api.resources.books.query({ queryParams: { page: { number, size: 5 } }, format: 'jsonapi' })
          return { result, statements: statements.length }
        } finally {
          knex.removeListener('query', record)
        }
      }
      try {
        const { result, statements: withoutCount } = await page(1)
        assert(result.meta.pagination)
        assert.equal(result.meta.pagination.page, 1)
        assert.equal(result.meta.pagination.pageSize, 5)
        assert.equal(result.data.length, 5)
        assert(result.meta.pagination.total === undefined, 'Should not include total when counts disabled')
        assert(result.meta.pagination.pageCount === undefined, 'Should not include pageCount when counts disabled')
        // One extra row answers hasMore and the next link, without a count query.
        assert.equal(result.meta.pagination.hasMore, true)
        assert.ok(result.links.next)
        assert.equal(result.links.last, undefined)

        const last = await page(4)
        assert.equal(last.result.data.length, 5)
        assert.equal(last.result.meta.pagination.hasMore, false)
        assert.equal(last.result.links.next, undefined)
        assert.ok(last.result.links.prev)

        booksScope.vars.enablePaginationCounts = true
        const counted = await page(1)
        assert.equal(counted.result.meta.pagination.hasMore, true)
        assert.equal(withoutCount, counted.statements - 1, 'counts off saves exactly the count query')
      } finally {
        booksScope.vars.enablePaginationCounts = originalSetting
      }
    })
  })

  describe('Combined Features', () => {
    let usCountryId

    before(async () => {
      await cleanTables(knex, [
        'pagination_countries', 'pagination_publishers', 'pagination_books'
      ])

      // Create multiple countries
      const countries = []
      for (const code of ['US', 'UK', 'FR']) {
        const doc = createJsonApiDocument('countries', { name: `Country ${code}`, code })
        const result = await api.resources.countries.post({
          document: doc,
          format: 'jsonapi'
        })
        countries.push(result.data)
        if (code === 'US') {
          usCountryId = result.data.id
        }
      }

      // Create books distributed across countries
      for (const [index, country] of countries.entries()) {
        await seedBooks(country.id, 8, i => `Book ${String(index * 8 + i).padStart(2, '0')}`)
      }
    })

    it('should combine pagination with filtering and includes', async () => {
      const result = await api.resources.books.query({
        queryParams: {
          page: { number: 1, size: 5 },
          filters: {
            country: parseInt(usCountryId)
          },
          fields: {
            books: 'title,country',
            countries: 'name,code'
          },
          include: ['country'],
          sort: ['title']
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, true)

      // Check pagination worked
      assert.equal(result.data.length, 5)
      assert.equal(result.meta.pagination.total, 8)
      assert.equal(result.meta.pagination.pageCount, 2)

      // Check filtering worked
      const countryIds = result.data.map(b => b.relationships.country.data.id)
      assert.deepEqual(countryIds, Array(5).fill(usCountryId), 'All books should be from the US')

      // Check includes worked
      assert(result.included)
      const usCountry = result.included.find(r => r.type === 'countries' && r.attributes.code === 'US')
      assert(usCountry)

      // Check self links present
      result.data.forEach(book => {
        assert.equal(book.links.self, `/books/${book.id}`)
      })

      const nextUrl = new URL(result.links.next, 'https://example.test')
      const nextQuery = parseJsonApiQuery(nextUrl.search.slice(1))
      assert.equal(nextUrl.searchParams.get('filter[country]'), usCountryId)
      assert.equal(nextUrl.searchParams.has('filters[country]'), false)
      assert.deepEqual(nextQuery.filters, { country: usCountryId })
      assert.deepEqual(nextQuery.include, ['country'])
      assert.deepEqual(nextQuery.sort, ['title'])
      assert.deepEqual(nextQuery.fields, {
        books: 'title,country',
        countries: 'name,code'
      })
      assert.deepEqual(nextQuery.page, { number: 2, size: 5 })
    })
  })
})
