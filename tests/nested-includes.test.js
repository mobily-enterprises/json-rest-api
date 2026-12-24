import { describe, it, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import knexLib from 'knex'
import { JsonRestApi } from '../lib/runtime/json-rest-api.js'
import { RestApiPlugin } from '../plugins/core/rest-api-plugin.js'
import { RestApiKnexPlugin } from '../plugins/core/rest-api-knex-plugin.js'
import {
  cleanTables,
  createJsonApiDocument,
  createRelationship,
  validateJsonApiStructure
} from './helpers/test-utils.js'

// A fixed-backend fixture: these resources are declared here on ordinary SQLite table storage, so the AnyAPI and
// native runs repeat the same SQLite run. Driver-aware include-limit coverage is in conformance-include-limits.test.js.
const knex = knexLib({
  client: 'better-sqlite3',
  connection: {
    filename: ':memory:'
  },
  useNullAsDefault: true
})

describe('Nested Include Operations', () => {
  let api

  before(async () => {
    // Create API instance
    api = new JsonRestApi({
      name: 'test-nested-includes'
    })

    await api.use(RestApiPlugin, {
      queryDefaultLimit: 10,
      queryMaxLimit: 50,
      format: 'jsonapi'
    })

    await api.use(RestApiKnexPlugin, {
      knex
    })

    // Countries
    await api.addResource('countries', {
      schema: {
        id: { type: 'id' },
        name: { type: 'string', required: true },
        code: { type: 'string', max: 2 }
      }
    })
    await api.resources.countries.createKnexTable()

    // Publishers
    await api.addResource('publishers', {
      schema: {
        id: { type: 'id' },
        name: { type: 'string', required: true },
        country_id: { type: 'number', belongsTo: 'countries', as: 'country' }
      },
      relationships: {
        books: {
          type: 'hasMany',
          target: 'books',
          foreignKey: 'publisher_id'
          // Relationships are always includable via ?include=
        }
      }
    })
    await api.resources.publishers.createKnexTable()

    // Authors
    await api.addResource('authors', {
      schema: {
        id: { type: 'id' },
        name: { type: 'string', required: true, search: true },
        country_id: { type: 'number', belongsTo: 'countries', as: 'country' }
      },
      relationships: {
        books: {
          type: 'manyToMany',
          through: 'book_authors',
          foreignKey: 'author_id',
          otherKey: 'book_id',
          // Relationships are always includable via ?include=
          include: {
            limit: 5,
            strategy: 'window'
          }
        }
      }
    })
    await api.resources.authors.createKnexTable()

    // Books
    await api.addResource('books', {
      schema: {
        id: { type: 'id' },
        title: { type: 'string', required: true },
        isbn: { type: 'string', nullable: true },
        publisher_id: { type: 'number', belongsTo: 'publishers', as: 'publisher' }
      },
      relationships: {
        authors: {
          type: 'manyToMany',
          through: 'book_authors',
          foreignKey: 'book_id',
          otherKey: 'author_id'
          // Relationships are always includable via ?include=
        },
        reviews: {
          type: 'hasMany',
          target: 'reviews',
          foreignKey: 'book_id'
          // Relationships are always includable via ?include=
        }
      }
    })
    await api.resources.books.createKnexTable()

    // Book-Authors pivot table
    await api.addResource('book_authors', {
      schema: {
        id: { type: 'id' },
        book_id: { type: 'number', belongsTo: 'books', as: 'book' },
        author_id: { type: 'number', belongsTo: 'authors', as: 'author' }
      }
    })
    await api.resources.book_authors.createKnexTable()

    // Reviews
    await api.addResource('reviews', {
      schema: {
        id: { type: 'id' },
        content: { type: 'string', required: true },
        rating: { type: 'number', required: true },
        book_id: { type: 'number', belongsTo: 'books', as: 'book' }
      }
    })
    await api.resources.reviews.createKnexTable()
  })

  after(async () => {
    await knex.destroy()
  })

  beforeEach(async () => {
    await cleanTables(knex, [
      'countries', 'publishers', 'authors', 'books', 'book_authors', 'reviews'
    ])
  })

  describe('Bidirectional Many-to-Many Relationships', () => {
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

      // Create authors
      const author1 = (await api.resources.authors.post({
        document: createJsonApiDocument('authors', {
          name: 'Author 1'
        }, {
          country: createRelationship({ type: 'countries', id: String(country.id) })
        })
      })).data

      const author2 = (await api.resources.authors.post({
        document: createJsonApiDocument('authors', {
          name: 'Author 2'
        }, {
          country: createRelationship({ type: 'countries', id: String(country.id) })
        })
      })).data

      // Create books
      const book1 = (await api.resources.books.post({
        document: createJsonApiDocument('books', {
          title: 'Book 1'
        }, {
          publisher: createRelationship({ type: 'publishers', id: String(publisher.id) })
        })
      })).data

      const book2 = (await api.resources.books.post({
        document: createJsonApiDocument('books', {
          title: 'Book 2'
        }, {
          publisher: createRelationship({ type: 'publishers', id: String(publisher.id) })
        })
      })).data

      const book3 = (await api.resources.books.post({
        document: createJsonApiDocument('books', {
          title: 'Book 3'
        }, {
          publisher: createRelationship({ type: 'publishers', id: String(publisher.id) })
        })
      })).data

      // Create relationships
      // Book 1 - Author 1 only
      await api.resources.book_authors.post({
        document: createJsonApiDocument('book_authors', {}, {
          book: createRelationship({ type: 'books', id: String(book1.id) }),
          author: createRelationship({ type: 'authors', id: String(author1.id) })
        })
      })

      // Book 2 - Both authors
      await api.resources.book_authors.post({
        document: createJsonApiDocument('book_authors', {}, {
          book: createRelationship({ type: 'books', id: String(book2.id) }),
          author: createRelationship({ type: 'authors', id: String(author1.id) })
        })
      })
      await api.resources.book_authors.post({
        document: createJsonApiDocument('book_authors', {}, {
          book: createRelationship({ type: 'books', id: String(book2.id) }),
          author: createRelationship({ type: 'authors', id: String(author2.id) })
        })
      })

      // Book 3 - Author 2 only
      await api.resources.book_authors.post({
        document: createJsonApiDocument('book_authors', {}, {
          book: createRelationship({ type: 'books', id: String(book3.id) }),
          author: createRelationship({ type: 'authors', id: String(author2.id) })
        })
      })
    })

    it('should populate reverse relationships when using nested includes', async () => {
      const result = await api.resources.authors.query({
        queryParams: {
          include: ['books', 'books.authors']
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, { isCollection: true })
      assert.equal(result.data.length, 2, 'Should have 2 authors')

      // Check that books are included
      const books = result.included.filter(r => r.type === 'books')
      assert.equal(books.length, 3, 'Should include 3 books')

      // Reverse linkage resolves to the authors already in primary data.
      const includedAuthors = result.included.filter(r => r.type === 'authors')
      assert.equal(includedAuthors.length, 0, 'Primary authors must not be repeated in included')

      // Verify each book has its authors relationship populated
      books.forEach(book => {
        assert(book.relationships?.authors?.data, `Book ${book.id} should have authors relationship`)

        if (book.attributes.title === 'Book 1') {
          assert.equal(book.relationships.authors.data.length, 1, 'Book 1 should have 1 author')
          assert.equal(book.relationships.authors.data[0].id, '1', 'Book 1 should have Author 1')
        } else if (book.attributes.title === 'Book 2') {
          assert.equal(book.relationships.authors.data.length, 2, 'Book 2 should have 2 authors')
          const authorIds = book.relationships.authors.data.map(a => a.id).sort()
          assert.deepEqual(authorIds, ['1', '2'], 'Book 2 should have both authors')
        } else if (book.attributes.title === 'Book 3') {
          assert.equal(book.relationships.authors.data.length, 1, 'Book 3 should have 1 author')
          assert.equal(book.relationships.authors.data[0].id, '2', 'Book 3 should have Author 2')
        }
      })
    })

    it('should work with window strategy limits', async () => {
      // Create more books to test window limits
      const publisher = await api.resources.publishers.query({ format: 'jsonapi' })
      const publisherId = publisher.data[0].id

      // Get the first author
      const authorsResult = await api.resources.authors.query({ format: 'jsonapi' })
      const authorId = authorsResult.data[0].id

      for (let i = 4; i <= 10; i++) {
        const book = (await api.resources.books.post({
          document: createJsonApiDocument('books', {
            title: `Book ${i}`
          }, {
            publisher: createRelationship({ type: 'publishers', id: publisherId })
          })
        })).data

        // Associate all new books with Author 1
        await api.resources.book_authors.post({
          document: createJsonApiDocument('book_authors', {}, {
            book: createRelationship({ type: 'books', id: String(book.id) }),
            author: createRelationship({ type: 'authors', id: String(authorId) })
          })
        })
      }

      const result = await api.resources.authors.query({
        queryParams: {
          include: ['books', 'books.authors'],
          filters: { name: 'Author 1' }
        },
        format: 'jsonapi'
      })

      const author1 = result.data[0]
      // Author 1 has books 1,2 from setup + books 4-10 from test = 9 total books
      // But window limit is 5, so should only get 5
      // Verify we got the right author and they have books
      assert(author1, 'Should have found Author 1')
      assert(author1.relationships?.books?.data, 'Author 1 should have books relationship')

      // The window limit of 5 applies to the author's 9 books
      assert.equal(author1.relationships.books.data.length, 5, 'Author 1 should have exactly 5 books (window limit)')

      const books = result.included.filter(r => r.type === 'books')
      assert.deepEqual(books.map(book => book.id).sort(), author1.relationships.books.data.map(book => book.id).sort(),
        'Included books should be exactly the 5 linked from Author 1')

      // Every included book links back to Author 1
      for (const book of books) {
        assert.ok(book.relationships?.authors?.data?.some(author => author.id === author1.id),
          `Book ${book.id} should link back to Author 1`)
      }
    })
  })

  describe('Deep Nested Includes', () => {
    beforeEach(async () => {
      // Create hierarchical test data
      const usa = (await api.resources.countries.post({
        document: createJsonApiDocument('countries', { name: 'USA', code: 'US' })
      })).data

      const uk = (await api.resources.countries.post({
        document: createJsonApiDocument('countries', { name: 'UK', code: 'GB' })
      })).data

      const publisher1 = (await api.resources.publishers.post({
        document: createJsonApiDocument('publishers', {
          name: 'US Publisher'
        }, {
          country: createRelationship({ type: 'countries', id: String(usa.id) })
        })
      })).data

      const publisher2 = (await api.resources.publishers.post({
        document: createJsonApiDocument('publishers', {
          name: 'UK Publisher'
        }, {
          country: createRelationship({ type: 'countries', id: String(uk.id) })
        })
      })).data

      const author = (await api.resources.authors.post({
        document: createJsonApiDocument('authors', {
          name: 'International Author'
        }, {
          country: createRelationship({ type: 'countries', id: String(usa.id) })
        })
      })).data

      const book1 = (await api.resources.books.post({
        document: createJsonApiDocument('books', {
          title: 'US Book'
        }, {
          publisher: createRelationship({ type: 'publishers', id: String(publisher1.id) })
        })
      })).data

      const book2 = (await api.resources.books.post({
        document: createJsonApiDocument('books', {
          title: 'UK Book'
        }, {
          publisher: createRelationship({ type: 'publishers', id: String(publisher2.id) })
        })
      })).data

      // Associate both books with the author
      await api.resources.book_authors.post({
        document: createJsonApiDocument('book_authors', {}, {
          book: createRelationship({ type: 'books', id: String(book1.id) }),
          author: createRelationship({ type: 'authors', id: String(author.id) })
        })
      })

      await api.resources.book_authors.post({
        document: createJsonApiDocument('book_authors', {}, {
          book: createRelationship({ type: 'books', id: String(book2.id) }),
          author: createRelationship({ type: 'authors', id: String(author.id) })
        })
      })
    })

    it('should handle 3+ levels of nested includes', async () => {
      const result = await api.resources.authors.query({
        queryParams: {
          include: ['books', 'books.publisher', 'books.publisher.country']
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, { isCollection: true })

      // Check all resource types are included
      const books = result.included.filter(r => r.type === 'books')
      const publishers = result.included.filter(r => r.type === 'publishers')
      const countries = result.included.filter(r => r.type === 'countries')

      assert.equal(books.length, 2, 'Should include 2 books')
      assert.equal(publishers.length, 2, 'Should include 2 publishers')
      assert.equal(countries.length, 2, 'Should include 2 countries')
      // All defined relationships will be included when requested via ?include=

      // Verify nested relationships are populated
      books.forEach(book => {
        assert(book.relationships?.publisher?.data, 'Book should have publisher relationship')
      })

      publishers.forEach(publisher => {
        assert(publisher.relationships?.country?.data, 'Publisher should have country relationship')
      })
    })

    it('should handle multiple paths to the same resource', async () => {
      const result = await api.resources.publishers.query({
        queryParams: {
          include: ['books', 'books.authors', 'books.authors.country', 'country']
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, { isCollection: true })

      // USA is reached through a publisher and through the author; UK through a publisher. Each appears once.
      const countries = result.included.filter(r => r.type === 'countries')
      assert.deepEqual(countries.map(c => c.attributes.name).sort(), ['UK', 'USA'], 'Countries should be included once each')

      // Authors should have their relationships populated
      const authors = result.included.filter(r => r.type === 'authors')
      assert.equal(authors.length, 1, 'The one author should be included once')
      authors.forEach(author => {
        assert(author.relationships?.country?.data, 'Author should have country relationship')
        // authors.books is not on any include path, so no linkage claims the author has no books.
        assert.equal(author.relationships?.books, undefined, 'Author books linkage should be absent, not empty')
      })
    })
  })

  describe('Nested Includes with Sparse Fieldsets', () => {
    beforeEach(async () => {
      // Create test data with reviews
      const country = (await api.resources.countries.post({
        document: createJsonApiDocument('countries', { name: 'USA', code: 'US' })
      })).data

      const publisher = (await api.resources.publishers.post({
        document: createJsonApiDocument('publishers', {
          name: 'Publisher'
        }, {
          country: createRelationship({ type: 'countries', id: String(country.id) })
        })
      })).data

      const author = (await api.resources.authors.post({
        document: createJsonApiDocument('authors', {
          name: 'Author'
        }, {
          country: createRelationship({ type: 'countries', id: String(country.id) })
        })
      })).data

      const book = (await api.resources.books.post({
        document: createJsonApiDocument('books', {
          title: 'Book with Reviews',
          isbn: '978-0000000000'
        }, {
          publisher: createRelationship({ type: 'publishers', id: String(publisher.id) })
        })
      })).data

      await api.resources.book_authors.post({
        document: createJsonApiDocument('book_authors', {}, {
          book: createRelationship({ type: 'books', id: String(book.id) }),
          author: createRelationship({ type: 'authors', id: String(author.id) })
        })
      })

      // Create reviews
      await api.resources.reviews.post({
        document: createJsonApiDocument('reviews', {
          content: 'Great book!',
          rating: 5
        }, {
          book: createRelationship({ type: 'books', id: String(book.id) })
        })
      })

      await api.resources.reviews.post({
        document: createJsonApiDocument('reviews', {
          content: 'Good read',
          rating: 4
        }, {
          book: createRelationship({ type: 'books', id: String(book.id) })
        })
      })
    })

    it('should respect sparse fieldsets with nested includes', async () => {
      const result = await api.resources.authors.query({
        queryParams: {
          include: ['books', 'books.reviews'],
          fields: {
            authors: 'name,books',
            books: 'title,reviews',
            reviews: 'rating'
          }
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, { isCollection: true })

      // Check sparse fieldsets are applied
      const author = result.data[0]
      assert.deepEqual(Object.keys(author.attributes), ['name'], 'Author should only have name field')

      const book = result.included.find(r => r.type === 'books')
      assert(book, 'Should include book')
      assert.deepEqual(Object.keys(book.attributes), ['title'], 'Book should only have title field')
      assert.deepEqual(Object.keys(book.relationships), ['reviews'], 'Book should only have the reviews relationship')

      const review = result.included.find(r => r.type === 'reviews')
      assert(review, 'Should include review')
      assert(review.attributes.rating !== undefined, 'Review should have rating field')
      assert(review.attributes.content === undefined, 'Review should not have content field')

      // Relationships should still be populated
      assert(book.relationships?.reviews?.data, 'Book should have reviews relationship')
    })
  })

  describe('Circular Include Handling', () => {
    beforeEach(async () => {
      // Create simple circular relationship data
      const country = (await api.resources.countries.post({
        document: createJsonApiDocument('countries', { name: 'USA', code: 'US' })
      })).data

      const publisher = (await api.resources.publishers.post({
        document: createJsonApiDocument('publishers', {
          name: 'Publisher'
        }, {
          country: createRelationship({ type: 'countries', id: String(country.id) })
        })
      })).data

      const author = (await api.resources.authors.post({
        document: createJsonApiDocument('authors', {
          name: 'Author'
        }, {
          country: createRelationship({ type: 'countries', id: String(country.id) })
        })
      })).data

      const book = (await api.resources.books.post({
        document: createJsonApiDocument('books', {
          title: 'Book'
        }, {
          publisher: createRelationship({ type: 'publishers', id: String(publisher.id) })
        })
      })).data

      await api.resources.book_authors.post({
        document: createJsonApiDocument('book_authors', {}, {
          book: createRelationship({ type: 'books', id: String(book.id) }),
          author: createRelationship({ type: 'authors', id: String(author.id) })
        })
      })
    })

    it('should handle circular includes gracefully', async () => {
      const result = await api.resources.books.query({
        queryParams: {
          include: ['authors', 'authors.books', 'authors.books.authors']
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, { isCollection: true })

      // Should not cause infinite loops or errors
      const books = result.data.concat(result.included.filter(r => r.type === 'books'))
      const authors = result.included.filter(r => r.type === 'authors')

      assert(books.length > 0, 'Should have books')
      assert(authors.length > 0, 'Should have authors')

      // All relationships should be properly populated
      books.forEach(book => {
        assert(book.relationships?.authors?.data, 'Book should have authors relationship')
      })

      authors.forEach(author => {
        assert(author.relationships?.books?.data, 'Author should have books relationship')
      })
    })
  })
})
