import { describe, it, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { createBasicApi, createLimitedDepthApi, seedIncludeDepthChain } from './fixtures/api-configs.js'
import { cleanTables } from './helpers/test-utils.js'
import { createTestDatabase } from './helpers/test-database.js'

let database
let knex

// Each included resource as `type:id`, sorted.
const includedOf = document => (document.included || []).map(resource => `${resource.type}:${resource.id}`).sort()
const ids = document => [document.data].flat().map(resource => resource.id)

describe('Include Depth Validation', () => {
  let api
  // Country -> Publisher (and another publisher in the country) -> Author; a book of the publisher in the country.
  let seeded

  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    // Initialize API with custom includeDepthLimit
    api = await createBasicApi(knex, {
      'rest-api': {
        includeDepthLimit: 3 // Default is 3, but being explicit
      }
    })
  })

  beforeEach(async () => {
    await cleanTables(knex, [
      'basic_countries', 'basic_publishers', 'basic_authors', 'basic_books', 'basic_book_authors'
    ])
    seeded = await seedIncludeDepthChain(api)
  })

  after(async () => {
    await database?.close()
  })

  describe('Query endpoint validation', () => {
    it('should allow includes within depth limit', async () => {
      // Depth 1: each publisher's country.
      const depth1 = await api.resources.publishers.query({
        queryParams: { include: ['country'], sort: ['id'] }
      })
      assert.deepEqual(ids(depth1), [seeded.publisher, seeded.otherPublisher])
      assert.deepEqual(includedOf(depth1), [`countries:${seeded.country}`])

      // Depth 2: the author's publisher and that publisher's country.
      const depth2 = await api.resources.authors.query({
        queryParams: { include: ['publisher.country'] }
      })
      assert.deepEqual(ids(depth2), [seeded.author])
      assert.deepEqual(includedOf(depth2), [`countries:${seeded.country}`, `publishers:${seeded.publisher}`])

      // Depth 3 (at limit): the book's publisher, its country, and every publisher of that country.
      const depth3 = await api.resources.books.query({
        queryParams: { include: ['publisher.country.publishers'] }
      })
      assert.deepEqual(ids(depth3), [seeded.book])
      assert.deepEqual(includedOf(depth3), [`countries:${seeded.country}`, `publishers:${seeded.publisher}`, `publishers:${seeded.otherPublisher}`].sort())
    })

    it('should reject includes exceeding depth limit', async () => {
      await assert.rejects(
        async () => {
          await api.resources.books.query({
            queryParams: { include: ['publisher.country.publishers.books'] }
          })
        },
        {
          name: 'RestApiValidationError',
          message: /Include path.*exceeds maximum depth of 3/
        },
        'Should reject depth 4'
      )

      await assert.rejects(
        async () => {
          await api.resources.books.query({
            queryParams: { include: ['publisher.country.publishers.books.authors'] }
          })
        },
        {
          name: 'RestApiValidationError',
          message: /Include path.*exceeds maximum depth of 3/
        },
        'Should reject depth 5'
      )
    })

    it('should validate each include path independently', async () => {
      await assert.rejects(
        async () => {
          await api.resources.books.query({
            queryParams: {
              include: [
                'publisher',  // Valid (depth 1)
                'publisher.country',  // Valid (depth 2)
                'publisher.country.publishers.books'  // Invalid (depth 4)
              ]
            }
          })
        },
        {
          name: 'RestApiValidationError',
          message: /publisher\.country\.publishers\.books.*exceeds maximum depth of 3/
        },
        'Should reject when any path exceeds limit'
      )
    })
  })

  describe('Get endpoint validation', () => {
    it('should allow includes within depth limit', async () => {
      const bookId = seeded.book

      // Depth 1
      const depth1 = await api.resources.books.get({
        id: bookId,
        queryParams: { include: ['publisher'] }
      })
      assert(depth1.data.id === bookId, 'Should return correct book')
      assert.deepEqual(includedOf(depth1), [`publishers:${seeded.publisher}`])

      // Depth 3 (at limit)
      const depth3 = await api.resources.books.get({
        id: bookId,
        queryParams: { include: ['publisher.country.publishers'] }
      })
      assert(depth3.data.id === bookId, 'Should return correct book')
      assert.deepEqual(includedOf(depth3), [`countries:${seeded.country}`, `publishers:${seeded.publisher}`, `publishers:${seeded.otherPublisher}`].sort())
    })

    it('should reject includes exceeding depth limit', async () => {
      const bookId = seeded.book

      await assert.rejects(
        async () => {
          await api.resources.books.get({
            id: bookId,
            queryParams: { include: ['publisher.country.publishers.books'] }
          })
        },
        {
          name: 'RestApiValidationError',
          message: /Include path.*exceeds maximum depth of 3/
        },
        'Should reject depth 4 on GET'
      )
    })
  })

  describe('Custom depth limits', () => {
    let limitedApi
    let limited

    before(async () => {
      // Depth limit of 2, on tables of its own
      limitedApi = await createLimitedDepthApi(knex)
    })

    beforeEach(async () => {
      await cleanTables(knex, [
        'limited_countries', 'limited_publishers', 'limited_authors', 'limited_books', 'limited_book_authors'
      ])
      limited = await seedIncludeDepthChain(limitedApi, { code: 'LC' })
    })

    it('should respect custom includeDepthLimit configuration', async () => {
      // Depth 2 should work
      const depth2 = await limitedApi.resources.authors.query({
        queryParams: { include: ['publisher.country'] }
      })
      assert.deepEqual(ids(depth2), [limited.author])
      assert.deepEqual(includedOf(depth2), [`countries:${limited.country}`, `publishers:${limited.publisher}`])

      // Depth 3 should fail
      await assert.rejects(
        async () => {
          await limitedApi.resources.books.query({
            queryParams: { include: ['publisher.country.publishers'] }
          })
        },
        {
          name: 'RestApiValidationError',
          message: /Include path.*exceeds maximum depth of 2/
        },
        'Should reject depth 3 with custom limit of 2'
      )
    })
  })

  describe('Edge cases', () => {
    it('should handle empty include arrays', async () => {
      const result = await api.resources.books.query({
        queryParams: { include: [] }
      })
      assert.deepEqual(ids(result), [seeded.book])
      assert.deepEqual(result.included, [], 'Explicit empty includes retain the included array')
    })

    it('should handle single-level paths correctly', async () => {
      const second = await seedIncludeDepthChain(api, { code: 'SL' })

      const result = await api.resources.books.query({
        queryParams: { include: ['publisher'], sort: ['id'] }
      })
      assert.deepEqual(ids(result), [seeded.book, second.book])
      assert.deepEqual(includedOf(result), [`publishers:${seeded.publisher}`, `publishers:${second.publisher}`].sort())
    })

    it('should count depth correctly with dots in path', async () => {
      // "a.b.c" = depth 3
      await assert.rejects(
        async () => {
          await api.resources.books.query({
            queryParams: { include: ['a.b.c.d'] }
          })
        },
        {
          name: 'RestApiValidationError',
          message: /Include path 'a\.b\.c\.d' exceeds maximum depth of 3/
        },
        'Should count dots correctly'
      )
    })
  })
})
