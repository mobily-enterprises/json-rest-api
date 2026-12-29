import { describe, it, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { createBasicApi, createLimitedDepthApi, createRegularSchemaApi, seedIncludeDepthChain } from './fixtures/api-configs.js'
import { cleanTables } from './helpers/test-utils.js'
import { createTestDatabase, useRefusalDatabase } from './helpers/test-database.js'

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
          name: 'RestApiIncludeError',
          code: 'REST_API_INCLUDE_INVALID',
          statusCode: 400,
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
          name: 'RestApiIncludeError',
          code: 'REST_API_INCLUDE_INVALID',
          statusCode: 400,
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
          name: 'RestApiIncludeError',
          code: 'REST_API_INCLUDE_INVALID',
          statusCode: 400,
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
          name: 'RestApiIncludeError',
          code: 'REST_API_INCLUDE_INVALID',
          statusCode: 400,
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
          name: 'RestApiIncludeError',
          code: 'REST_API_INCLUDE_INVALID',
          statusCode: 400,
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
          name: 'RestApiIncludeError',
          code: 'REST_API_INCLUDE_INVALID',
          statusCode: 400,
          message: /Include path 'a\.b\.c\.d' exceeds maximum depth of 3/
        },
        'Should count dots correctly'
      )
      // The refusal says what to send instead, at the include parameter.
      await assert.rejects(api.resources.books.query({ queryParams: { include: ['a.b.c.d'] } }), error => {
        assert.equal(error.message, "Include path 'a.b.c.d' exceeds maximum depth of 3; request paths of at most 3 relationships.")
        // The unknown-path refusal's class and code, so a client branches on one include code.
        assert.equal(error.code, 'REST_API_INCLUDE_INVALID')
        assert.equal(error.statusCode, 400)
        assert.deepEqual(error.details, { path: 'a.b.c.d', resourceType: 'books', maxDepth: 3 })
        return true
      })
    })
  })
})

// A limit that is not a positive integer would turn the depth check off, so it is refused when declared.
describe('Include depth limit declarations', () => {
  const database = useRefusalDatabase()
  const schema = { id: { type: 'id', storage: { column: 'record_key' } }, name: { type: 'string' } }
  for (const includeDepthLimit of ['3', 0, -1, 2.5, null, true, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    it(`refuses includeDepthLimit=${String(includeDepthLimit)} on a resource and on the plugin`, async () => {
      const refused = error => {
        assert.equal(error.code, 'REST_API_VALIDATION')
        assert.deepEqual(error.details.fields, ['includeDepthLimit'])
        assert.match(error.message, /includeDepthLimit must be a positive safe integer/)
        return true
      }
      await assert.rejects(createRegularSchemaApi(database.knex, { schema, includeDepthLimit }), refused)
      await assert.rejects(createRegularSchemaApi(database.knex, { schema }, { includeDepthLimit }), refused)
    })
  }

  it('keeps a positive integer limit on a resource', async () => {
    const api = await createRegularSchemaApi(database.knex, { schema, includeDepthLimit: 1 })
    assert.equal(api.resources.items.vars.includeDepthLimit, 1)
  })
})
