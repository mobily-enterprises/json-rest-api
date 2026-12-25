import { describe, it, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { createQueryLimitsApi } from './fixtures/api-configs.js'
import {
  cleanTables,
  createJsonApiDocument,
  createRelationship
} from './helpers/test-utils.js'

let database, knex

describe('Query Limits and Include Limits', () => {
  let api

  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    api = await createQueryLimitsApi(knex)
  })

  after(async () => {
    try { await database?.close() } finally { storageMode.clearRegistry(knex) }
  })

  beforeEach(async () => {
    await cleanTables(knex, [
      'limits_countries', 'limits_publishers', 'limits_authors', 'limits_books', 'limits_book_authors', 'limits_reviews'
    ])
  })

  describe('Include Limits - HasMany Relationships', () => {
    beforeEach(async () => {
      // Create test data
      const country = (await api.resources.countries.post({
        document: createJsonApiDocument('countries', {
          name: 'USA',
          code: 'US'
        })
      })).data

      const publisher = (await api.resources.publishers.post({
        document: createJsonApiDocument('publishers', {
          name: 'Test Publisher'
        }, {
          country: createRelationship({ type: 'countries', id: String(country.id) })
        })
      })).data

      // Create 25 books for the publisher
      await api.resources.books.postMany({ data: Array.from({ length: 25 }, (_, i) => ({ title: `Book ${i + 1}`, publisher: publisher.id })) })
    })

    it('should apply default limit to hasMany includes when not specified', async () => {
      // Query publishers with books (no explicit limit in include config)
      const result = await api.resources.publishers.query({
        queryParams: {
          include: ['books']
        },
        format: 'jsonapi'
      })

      assert(result.data, 'Result should have data array')
      assert(result.data.length > 0, 'Should have at least one publisher')

      const publisherBooks = (result.included || []).filter(r => r.type === 'books')

      // Should apply queryDefaultLimit of 10
      assert.equal(publisherBooks.length, 10, 'Should include only 10 books by default')
    })
  })

  describe('Include Limits - Explicit Relationship Limit', () => {
    it('should respect explicit limit in relationship config', async () => {
      // Create a country first
      const country = (await api.resources.countries.post({
        document: createJsonApiDocument('countries', {
          name: 'Test Country',
          code: 'TC'
        })
      })).data

      // Create a publisher
      const publisher = (await api.resources.publishers.post({
        document: createJsonApiDocument('publishers', {
          name: 'Test Publisher'
        }, {
          country: createRelationship({ type: 'countries', id: String(country.id) })
        })
      })).data

      // Create authors with many books
      const author = (await api.resources.authors.post({
        document: createJsonApiDocument('authors', {
          name: 'Test Author'
        }, {
          country: createRelationship({ type: 'countries', id: String(country.id) })
        })
      })).data

      // Create 10 books and associate with author
      for (let i = 1; i <= 10; i++) {
        const book = (await api.resources.books.post({
          document: createJsonApiDocument('books', {
            title: `Book ${i}`
          }, {
            publisher: createRelationship({ type: 'publishers', id: String(publisher.id) })
          })
        })).data

        await api.resources.books.postRelationship({ id: String(book.id), relationshipName: 'authors', relationshipData: [{ type: 'authors', id: String(author.id) }] })
      }

      // Query authors with books (has explicit limit of 3)
      const result = await api.resources.authors.query({
        queryParams: {
          include: ['books']
        },
        format: 'jsonapi'
      })

      const authorBooks = result.included.filter(r => r.type === 'books')
      assert.equal(authorBooks.length, 3, 'Should respect explicit limit of 3')
    })
  })

  describe('Include Limits - Polymorphic Relationships', () => {
    beforeEach(async () => {
      // Create a country first
      const country = (await api.resources.countries.post({
        document: createJsonApiDocument('countries', {
          name: 'Test Country',
          code: 'TC'
        })
      })).data

      // Create a publisher with country
      const publisher = (await api.resources.publishers.post({
        document: createJsonApiDocument('publishers', {
          name: 'Test Publisher'
        }, {
          country: createRelationship({ type: 'countries', id: String(country.id) })
        })
      })).data

      // Create books with reviews
      for (let bookNum = 1; bookNum <= 3; bookNum++) {
        const book = (await api.resources.books.post({
          document: {
            data: {
              type: 'books',
              attributes: {
                title: `Book ${bookNum}`
              },
              relationships: {
                publisher: { data: { type: 'publishers', id: publisher.id } }
              }
            }
          }
        })).data

        // Create 15 reviews for each book
        await api.resources.reviews.postMany({
          document: {
            data: Array.from({ length: 15 }, (_, index) => {
              const i = index + 1
              return {
                type: 'reviews',
                attributes: { content: `Review ${i} for Book ${bookNum}`, rating: (i % 5) + 1, reviewer_name: `Reviewer ${i}` },
                relationships: { reviewable: { data: { type: 'books', id: book.id } } }
              }
            })
          },
          format: 'jsonapi'
        })
      }
    })

    it('should apply default limit to polymorphic hasMany includes', async () => {
      // Query books with reviews
      const result = await api.resources.books.query({
        queryParams: {
          include: ['reviews']
        },
        format: 'jsonapi'
      })

      // Without window strategy, the default strategy will limit total reviews
      const totalReviews = result.included.filter(r => r.type === 'reviews')

      // Should apply queryDefaultLimit of 10 to total reviews
      assert.equal(totalReviews.length, 10, 'Should limit total reviews to default of 10')
    })
  })

  describe('Window Strategy with Defaults', () => {
    beforeEach(async () => {
      // Create a country first
      const country = (await api.resources.countries.post({
        document: createJsonApiDocument('countries', {
          name: 'USA',
          code: 'US'
        })
      })).data

      // Create multiple publishers with different numbers of books
      for (let pubNum = 1; pubNum <= 3; pubNum++) {
        const publisher = (await api.resources.publishers.post({
          document: {
            data: createJsonApiDocument('publishers', {
              name: `Publisher ${pubNum}`
            }, {
              country: createRelationship({ type: 'countries', id: String(country.id) })
            }).data
          }
        })).data

        // Create different number of books for each publisher
        const bookCount = pubNum * 8 // 8, 16, 24 books
        await api.resources.books.postMany({
          data: Array.from({ length: bookCount }, (_, i) => ({ title: `Publisher ${pubNum} Book ${i + 1}`, publisher: publisher.id }))
        })
      }
    })

    it('should apply per-parent limits with window strategy', async () => {
      // Query all publishers with books (window strategy configured)
      const result = await api.resources.publishers.query({
        queryParams: {
          include: ['books']
        },
        format: 'jsonapi'
      })

      // Each publisher should have its own limit applied: 8, then 10 of 16, then 10 of 24
      const perPublisher = result.data.map(publisher => [publisher.attributes.name,
        result.included.filter(r => r.type === 'books' && r.relationships.publisher.data.id === publisher.id).length])
      assert.deepEqual(perPublisher.sort(), [['Publisher 1', 8], ['Publisher 2', 10], ['Publisher 3', 10]])
      for (const publisher of result.data) {
        const publisherBooks = result.included.filter(r =>
          r.type === 'books' &&
          r.relationships.publisher.data.id === publisher.id
        )

        // Each publisher gets up to queryDefaultLimit (10) books
        assert(publisherBooks.length <= 10,
          `Publisher ${publisher.id} should have at most 10 books with window strategy`)
      }

      // Total books can exceed queryDefaultLimit since each parent gets its own limit
      const totalBooks = result.included.filter(r => r.type === 'books').length
      assert(totalBooks > 10, 'Total books should exceed 10 with window strategy')
      // Publisher 1 has 8 books, Publishers 2 and 3 are limited to 10 each
      assert.equal(totalBooks, 28, 'Should have 28 total books (8 + 10 + 10)')
    })
  })

  describe('Many-to-Many with Window Strategy', () => {
    it('should apply window limits to many-to-many relationships', async () => {
      // Create test data
      const country = (await api.resources.countries.post({
        document: createJsonApiDocument('countries', {
          name: 'USA',
          code: 'US'
        })
      })).data

      const publisher = (await api.resources.publishers.post({
        document: createJsonApiDocument('publishers', {
          name: 'Test Publisher'
        }, {
          country: createRelationship({ type: 'countries', id: String(country.id) })
        })
      })).data

      // Create 2 authors
      const authors = []
      for (let i = 1; i <= 2; i++) {
        const author = (await api.resources.authors.post({
          document: createJsonApiDocument('authors', {
            name: `Author ${i}`
          }, {
            country: createRelationship({ type: 'countries', id: String(country.id) })
          })
        })).data
        authors.push(author)
      }

      // Create 10 books and associate ALL with BOTH authors
      for (let i = 1; i <= 10; i++) {
        const book = (await api.resources.books.post({
          document: createJsonApiDocument('books', {
            title: `Book ${i}`
          }, {
            publisher: createRelationship({ type: 'publishers', id: String(publisher.id) })
          })
        })).data

        // Associate with both authors
        for (const author of authors) {
          await api.resources.books.postRelationship({ id: String(book.id), relationshipName: 'authors', relationshipData: [{ type: 'authors', id: String(author.id) }] })
        }
      }

      // Query authors with books (configured with limit: 3, strategy: window)
      const result = await api.resources.authors.query({
        queryParams: {
          include: ['books']
        },
        format: 'jsonapi'
      })

      assert.equal(result.data.length, 2, 'Both authors should be returned')
      // Each author should get exactly 3 books (configured limit)
      for (const author of result.data) {
        // Check the author's relationships to see which books they have
        const authorBookIds = author.relationships?.books?.data?.map(b => b.id) || []

        // Verify the books exist in the included array
        const authorBooks = result.included.filter(r =>
          r.type === 'books' && authorBookIds.includes(r.id)
        )

        assert.equal(authorBookIds.length, 3,
          `Author ${author.id} should have exactly 3 book relationships (configured limit)`)
        assert.equal(authorBooks.length, 3,
          `Author ${author.id} should have exactly 3 books in included array`)
      }
    })
  })
})
