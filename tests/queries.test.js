import { describe, it, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { createBasicApi, createExtendedApi } from './fixtures/api-configs.js'
import {
  validateJsonApiStructure,
  resourceIdentifier,
  cleanTables,
  createJsonApiDocument,
  createRelationship,
  createToManyRelationship,
  refusedAt
} from './helpers/test-utils.js'

import { createTestDatabase } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'

let database, knex

// API instances that persist across tests
let basicApi
let extendedApi

describe('Query Operations', () => {
  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    // Initialize APIs once
    basicApi = await createBasicApi(knex)
    extendedApi = await createExtendedApi(knex)
  })

  after(async () => {
    // Close database connection to allow tests to exit
    try { await database?.close() } finally { storageMode.clearRegistry(knex) }
  })

  describe('Filtering', () => {
    const testData = {}

    beforeEach(async () => {
      // Clean all tables
      await cleanTables(knex, [
        'basic_countries', 'basic_publishers', 'basic_authors', 'basic_books', 'basic_book_authors'
      ])

      // Create test data set
      // Create 3 countries
      const countries = []
      for (const [name, code] of [['United States', 'US'], ['United Kingdom', 'UK'], ['France', 'FR']]) {
        const doc = createJsonApiDocument('countries', { name, code })
        const result = await basicApi.resources.countries.post({
          document: doc,
          format: 'jsonapi'
        })
        countries.push(result.data)
      }
      testData.countries = countries

      // Create 2 publishers per country
      const publishers = []
      let pubIndex = 0
      for (const country of countries) {
        for (let i = 0; i < 2; i++) {
          const doc = createJsonApiDocument('publishers',
            { name: `Publisher ${++pubIndex}` },
            { country: createRelationship(resourceIdentifier('countries', country.id)) }
          )
          const result = await basicApi.resources.publishers.post({
            document: doc,
            format: 'jsonapi'
          })
          publishers.push({ ...result.data, countryId: country.id })
        }
      }
      testData.publishers = publishers

      // Create 3 authors
      const authors = []
      for (const name of ['Author One', 'Author Two', 'Author Three']) {
        const doc = createJsonApiDocument('authors', { name })
        const result = await basicApi.resources.authors.post({
          document: doc,
          format: 'jsonapi'
        })
        authors.push(result.data)
      }
      testData.authors = authors

      // Create 5 books with various relationships
      const books = [
        { title: 'Book A', countryId: countries[0].id, publisherId: publishers[0].id, authorIds: [authors[0].id] },
        { title: 'Book B', countryId: countries[0].id, publisherId: publishers[1].id, authorIds: [authors[0].id, authors[1].id] },
        { title: 'Book C', countryId: countries[1].id, publisherId: publishers[2].id, authorIds: [authors[1].id] },
        { title: 'Book D', countryId: countries[1].id, publisherId: publishers[3].id, authorIds: [authors[2].id] },
        { title: 'Book E', countryId: countries[2].id, publisherId: publishers[4].id, authorIds: [authors[0].id, authors[2].id] }
      ]

      testData.books = []
      for (const bookData of books) {
        const doc = createJsonApiDocument('books',
          {
            title: bookData.title
          },
          {
            country: createRelationship(resourceIdentifier('countries', bookData.countryId)),
            publisher: createRelationship(resourceIdentifier('publishers', bookData.publisherId)),
            authors: createToManyRelationship(
              bookData.authorIds.map(id => resourceIdentifier('authors', id))
            )
          }
        )
        const result = await basicApi.resources.books.post({
          document: doc,
          format: 'jsonapi'
        })
        testData.books.push(result.data)
      }
    })

    it('should filter by simple field', async () => {
      const result = await basicApi.resources.books.query({
        queryParams: {
          filters: { country: testData.countries[0].id }
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, true)
      assert.equal(result.data.length, 2, 'Should return 2 books from US')

      // Verify all returned books are from the correct country
      assert.deepEqual(result.data.map(book => book.attributes.title).sort(), ['Book A', 'Book B'])
      assert.deepEqual(result.data.map(book => book.relationships.country.data.id), [testData.countries[0].id, testData.countries[0].id])
    })

    it('should filter by multiple fields', async () => {
      const result = await basicApi.resources.books.query({
        queryParams: {
          filters: {
            country: testData.countries[0].id,
            publisher: testData.publishers[0].id
          }
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, true)
      assert.equal(result.data.length, 1, 'Should return 1 book matching both filters')
      assert.equal(result.data[0].attributes.title, 'Book A')
    })

    it('should return empty array when no matches', async () => {
      const result = await basicApi.resources.books.query({
        queryParams: {
          filters: { country: 99999 }
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, true)
      assert.equal(result.data.length, 0, 'Should return empty array')
    })

    it('should throw error when filtering on non-searchable field', async () => {
      await assert.rejects(
        async () => {
          await basicApi.resources.countries.query({
            queryParams: {
              filters: { invalid_field: 'test' }
            },
            format: 'jsonapi'
          })
        },
        (err) => {
          assert.equal(err.code, 'REST_API_VALIDATION')
          refusedAt('queryParams.filters.invalid_field', { rule: 'FIELD_NOT_ALLOWED' })(err)
          assert.deepEqual(err.details?.violations?.map(({ field, rule }) => ({ field, rule })), [{ field: 'queryParams.filters.invalid_field', rule: 'FIELD_NOT_ALLOWED' }])
          // The refusal lists the filters the resource takes.
          assert.match(err.details.violations[0].message, /^Unknown filter 'invalid_field'; countries filters are: \S/)
          assert.equal(err.message, err.details.violations[0].message)
          return true
        },
        'Should throw validation error for invalid filter field'
      )
    })
  })

  describe('Sorting', () => {
    beforeEach(async () => {
      await cleanTables(knex, [
        'basic_countries', 'basic_publishers', 'basic_authors', 'basic_books', 'basic_book_authors'
      ])

      // Create test data
      const countryDoc = createJsonApiDocument('countries', { name: 'Test Country', code: 'TC' })
      const countryResult = await basicApi.resources.countries.post({
        document: countryDoc,
        format: 'jsonapi'
      })

      // Create books with different titles
      const titles = ['Zebra Book', 'Apple Book', 'Mango Book', 'Banana Book']
      for (const title of titles) {
        const doc = createJsonApiDocument('books', {
          title
        },
        {
          country: createRelationship(resourceIdentifier('countries', countryResult.data.id))
        })
        await basicApi.resources.books.post({
          document: doc,
          format: 'jsonapi'
        })
      }
    })

    it('should sort by single field ascending', async () => {
      const result = await basicApi.resources.books.query({
        queryParams: {
          sort: ['title']
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, true)
      assert.equal(result.data.length, 4)

      const titles = result.data.map(b => b.attributes.title)
      assert.deepEqual(titles, ['Apple Book', 'Banana Book', 'Mango Book', 'Zebra Book'])
    })

    it('should sort by single field descending', async () => {
      const result = await basicApi.resources.books.query({
        queryParams: {
          sort: ['-title']
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, true)
      assert.equal(result.data.length, 4)

      const titles = result.data.map(b => b.attributes.title)
      assert.deepEqual(titles, ['Zebra Book', 'Mango Book', 'Banana Book', 'Apple Book'])
    })

    it('should sort by multiple fields', async () => {
      // Create books with same country but different titles
      const countryDoc1 = createJsonApiDocument('countries', { name: 'Country A', code: 'CA' })
      const countryDoc2 = createJsonApiDocument('countries', { name: 'Country B', code: 'CB' })

      const country1Result = await basicApi.resources.countries.post({
        document: countryDoc1,
        format: 'jsonapi'
      })

      const country2Result = await basicApi.resources.countries.post({
        document: countryDoc2,
        format: 'jsonapi'
      })

      // Create books
      const booksToCreate = [
        { title: 'Book Z', countryId: country1Result.data.id },
        { title: 'Book A', countryId: country1Result.data.id },
        { title: 'Book Z', countryId: country2Result.data.id },
        { title: 'Book A', countryId: country2Result.data.id }
      ]

      for (const bookData of booksToCreate) {
        const doc = createJsonApiDocument('books',
          { title: bookData.title },
          { country: createRelationship(resourceIdentifier('countries', bookData.countryId)) }
        )
        await basicApi.resources.books.post({
          document: doc,
          format: 'jsonapi'
        })
      }

      // Sort by country_id ascending, then title descending
      const result = await basicApi.resources.books.query({
        queryParams: {
          sort: ['country', '-title']
        },
        format: 'jsonapi'
      })

      // The server's order as sent: country ascending (the beforeEach country first), then title descending
      const testCountry = result.data.find(book => book.attributes.title === 'Apple Book').relationships.country.data.id
      const country1 = country1Result.data.id
      const country2 = country2Result.data.id
      assert.deepEqual(result.data.map(book => [book.relationships.country.data.id, book.attributes.title]), [
        [testCountry, 'Zebra Book'], [testCountry, 'Mango Book'], [testCountry, 'Banana Book'], [testCountry, 'Apple Book'],
        [country1, 'Book Z'], [country1, 'Book A'],
        [country2, 'Book Z'], [country2, 'Book A']
      ])
    })
  })

  describe('Pagination', () => {
    beforeEach(async () => {
      await cleanTables(knex, [
        'basic_countries', 'basic_publishers', 'basic_authors', 'basic_books', 'basic_book_authors'
      ])

      // Create test data
      const countryDoc = createJsonApiDocument('countries', { name: 'Test Country', code: 'TC' })
      const countryResult = await basicApi.resources.countries.post({
        document: countryDoc,
        format: 'jsonapi'
      })

      // Create 10 books
      for (let i = 1; i <= 10; i++) {
        const doc = createJsonApiDocument('books',
          { title: `Book ${String(i).padStart(2, '0')}` },
          { country: createRelationship(resourceIdentifier('countries', countryResult.data.id)) }
        )
        await basicApi.resources.books.post({
          document: doc,
          format: 'jsonapi'
        })
      }
    })

    it('should paginate results', async () => {
      // Get first page
      const page1 = await basicApi.resources.books.query({
        queryParams: {
          page: { number: 1, size: 3 },
          sort: ['title']
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(page1, true)
      assert.equal(page1.data.length, 3, 'Should return 3 results for page 1')

      const page1Titles = page1.data.map(b => b.attributes.title)
      assert.deepEqual(page1Titles, ['Book 01', 'Book 02', 'Book 03'])

      // Get second page
      const page2 = await basicApi.resources.books.query({
        queryParams: {
          page: { number: 2, size: 3 },
          sort: ['title']
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(page2, true)
      assert.equal(page2.data.length, 3, 'Should return 3 results for page 2')

      const page2Titles = page2.data.map(b => b.attributes.title)
      assert.deepEqual(page2Titles, ['Book 04', 'Book 05', 'Book 06'])

      // Verify different results
      const page1Ids = page1.data.map(b => b.id)
      const page2Ids = page2.data.map(b => b.id)
      assert.equal(page1Ids.some(id => page2Ids.includes(id)), false, 'Pages should have different results')
    })

    it('should handle last page with fewer results', async () => {
      const lastPage = await basicApi.resources.books.query({
        queryParams: {
          page: { number: 4, size: 3 },
          sort: ['title']
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(lastPage, true)
      assert.equal(lastPage.data.length, 1, 'Should return 1 result for last page')
      assert.equal(lastPage.data[0].attributes.title, 'Book 10')
    })

    it('should handle page beyond available data', async () => {
      const emptyPage = await basicApi.resources.books.query({
        queryParams: {
          page: { number: 10, size: 5 }
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(emptyPage, true)
      assert.equal(emptyPage.data.length, 0, 'Should return empty array for page beyond data')
    })

    it('should respect queryMaxLimit limit', async () => {
      // createBasicApi sets no queryMaxLimit, so the default of 100 caps the requested 200
      const result = await basicApi.resources.books.query({
        queryParams: {
          page: { number: 1, size: 200 } // Request more than max
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, true)
      assert.equal(result.data.length, 10)
      assert.equal(result.meta.pagination.pageSize, 100, 'The page size should be capped at queryMaxLimit')
    })
  })

  describe('Combined Query Features', () => {
    let countries

    beforeEach(async () => {
      await cleanTables(knex, [
        'basic_countries', 'basic_publishers', 'basic_authors', 'basic_books', 'basic_book_authors',
        'ext_countries', 'ext_publishers', 'ext_authors', 'ext_books', 'ext_book_authors'
      ])

      // Create test data for extended API with more fields
      countries = []
      for (const [name, code, pop] of [['USA', 'US', 300000000], ['UK', 'GB', 60000000], ['France', 'FR', 65000000]]) {
        const doc = createJsonApiDocument('countries', {
          name,
          code,
          population: pop,
          currency: code === 'US' ? 'USD' : code === 'GB' ? 'GBP' : 'EUR'
        })
        const result = await extendedApi.resources.countries.post({
          document: doc,
          format: 'jsonapi'
        })
        countries.push(result.data)
      }

      // Create books with prices
      const bookData = [
        { title: 'Cheap Book A', price: 9.99, countryId: countries[0].id, language: 'en' },
        { title: 'Expensive Book B', price: 29.99, countryId: countries[0].id, language: 'en' },
        { title: 'Medium Book C', price: 19.99, countryId: countries[1].id, language: 'en' },
        { title: 'Cheap Book D', price: 12.99, countryId: countries[1].id, language: 'fr' },
        { title: 'Expensive Book E', price: 39.99, countryId: countries[2].id, language: 'fr' }
      ]

      for (const data of bookData) {
        const doc = createJsonApiDocument('books',
          {
            title: data.title,
            price: data.price,
            language: data.language
          },
          { country: createRelationship(resourceIdentifier('countries', data.countryId)) }
        )
        await extendedApi.resources.books.post({
          document: doc,
          format: 'jsonapi'
        })
      }
    })

    it('should filter, sort, and paginate together', async () => {
      const result = await extendedApi.resources.books.query({
        queryParams: {
          filters: { language: 'en' },
          sort: ['-price'],
          page: { number: 1, size: 2 }
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, true)
      assert.equal(result.data.length, 2)

      // Should get the 2 most expensive English books
      assert.equal(result.data[0].attributes.title, 'Expensive Book B')
      assert.equal(result.data[1].attributes.title, 'Medium Book C')
    })

    it('should filter and include relationships', async () => {
      const result = await extendedApi.resources.books.query({
        queryParams: {
          filters: { language: 'fr' },
          include: ['country']
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, true)
      assert.equal(result.data.length, 2, 'Should return 2 French books')

      // Verify includes
      assert(result.included, 'Should have included data')
      const includedCountries = result.included.filter(r => r.type === 'countries')
      // The French-language books belong to the UK and France
      assert.deepEqual(includedCountries.map(c => c.id).sort(), [countries[1].id, countries[2].id].sort())

      // Verify included countries have the expected fields
      for (const country of includedCountries) {
        const seeded = countries.find(c => c.id === country.id)
        assert.equal(country.attributes.name, seeded.attributes.name)
        assert.equal(country.attributes.currency, seeded.attributes.currency)
      }
    })
  })
})
