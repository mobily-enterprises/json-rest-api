import { describe, it, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { createNestedIncludesApi, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { measureStatements } from './helpers/measure-statements.js'
import {
  cleanTables,
  createJsonApiDocument,
  createRelationship,
  validateJsonApiStructure
} from './helpers/test-utils.js'

let database, knex

describe('Nested Include Operations', () => {
  let api

  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    api = await createNestedIncludesApi(knex)
  })

  after(async () => {
    try { await database?.close() } finally { storageMode.clearRegistry(knex) }
  })

  beforeEach(async () => {
    await cleanTables(knex, [
      'nested_countries', 'nested_publishers', 'nested_authors', 'nested_books', 'nested_book_authors', 'nested_reviews'
    ])
  })

  describe('Bidirectional Many-to-Many Relationships', () => {
    let author1, author2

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
      author1 = (await api.resources.authors.post({
        document: createJsonApiDocument('authors', {
          name: 'Author 1'
        }, {
          country: createRelationship({ type: 'countries', id: String(country.id) })
        })
      })).data

      author2 = (await api.resources.authors.post({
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
      await api.resources.books.postRelationship({ id: String(book1.id), relationshipName: 'authors', relationshipData: [{ type: 'authors', id: String(author1.id) }] })

      // Book 2 - Both authors
      await api.resources.books.postRelationship({ id: String(book2.id), relationshipName: 'authors', relationshipData: [{ type: 'authors', id: String(author1.id) }] })
      await api.resources.books.postRelationship({ id: String(book2.id), relationshipName: 'authors', relationshipData: [{ type: 'authors', id: String(author2.id) }] })

      // Book 3 - Author 2 only
      await api.resources.books.postRelationship({ id: String(book3.id), relationshipName: 'authors', relationshipData: [{ type: 'authors', id: String(author2.id) }] })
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
          assert.equal(book.relationships.authors.data[0].id, String(author1.id), 'Book 1 should have Author 1')
        } else if (book.attributes.title === 'Book 2') {
          assert.equal(book.relationships.authors.data.length, 2, 'Book 2 should have 2 authors')
          const authorIds = book.relationships.authors.data.map(a => a.id).sort()
          assert.deepEqual(authorIds, [String(author1.id), String(author2.id)].sort(), 'Book 2 should have both authors')
        } else if (book.attributes.title === 'Book 3') {
          assert.equal(book.relationships.authors.data.length, 1, 'Book 3 should have 1 author')
          assert.equal(book.relationships.authors.data[0].id, String(author2.id), 'Book 3 should have Author 2')
        }
      })
    })

    it('should work with window strategy limits', async () => {
      // Create more books to test window limits
      const publisher = await api.resources.publishers.query({ format: 'jsonapi' })
      const publisherId = publisher.data[0].id

      // Get the first author
      const authorId = author1.id

      for (let i = 4; i <= 10; i++) {
        const book = (await api.resources.books.post({
          document: createJsonApiDocument('books', {
            title: `Book ${i}`
          }, {
            publisher: createRelationship({ type: 'publishers', id: publisherId })
          })
        })).data

        // Associate all new books with Author 1
        await api.resources.books.postRelationship({ id: String(book.id), relationshipName: 'authors', relationshipData: [{ type: 'authors', id: String(authorId) }] })
      }

      const result = await api.resources.authors.query({
        queryParams: {
          include: ['books', 'books.authors'],
          filters: { name: 'Author 1' }
        },
        format: 'jsonapi'
      })

      const author1Result = result.data[0]
      // Author 1 has books 1,2 from setup + books 4-10 from test = 9 total books
      // But window limit is 5, so should only get 5
      // Verify we got the right author and they have books
      assert(author1Result, 'Should have found Author 1')
      assert(author1Result.relationships?.books?.data, 'Author 1 should have books relationship')

      // The window limit of 5 applies to the author's 9 books
      assert.equal(author1Result.relationships.books.data.length, 5, 'Author 1 should have exactly 5 books (window limit)')
      // The cut list says so, in both formats
      assert.deepEqual(author1Result.relationships.books.meta, { hasMore: true, limit: 5 })
      const plain = await api.resources.authors.query({
        queryParams: { include: ['books', 'books.authors'], filters: { name: 'Author 1' } },
        format: 'plain'
      })
      assert.equal(plain.data[0].books.length, 5)
      assert.deepEqual(plain.data[0]._relationshipMeta, { books: { hasMore: true, limit: 5 } })

      const books = result.included.filter(r => r.type === 'books')
      assert.deepEqual(books.map(book => book.id).sort(), author1Result.relationships.books.data.map(book => book.id).sort(),
        'Included books should be exactly the 5 linked from Author 1')

      // Every included book links back to Author 1
      for (const book of books) {
        assert.ok(book.relationships?.authors?.data?.some(author => author.id === author1Result.id),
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
      await api.resources.books.postRelationship({ id: String(book1.id), relationshipName: 'authors', relationshipData: [{ type: 'authors', id: String(author.id) }] })

      await api.resources.books.postRelationship({ id: String(book2.id), relationshipName: 'authors', relationshipData: [{ type: 'authors', id: String(author.id) }] })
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

      // Each book links its own publisher, and each publisher its own country
      const nameOf = (type, id) => result.included.find(r => r.type === type && r.id === id)?.attributes[type === 'books' ? 'title' : 'name']
      const chains = books.map(book => {
        const publisherId = book.relationships?.publisher?.data?.id
        const publisher = publishers.find(p => p.id === publisherId)
        return [book.attributes.title, nameOf('publishers', publisherId), nameOf('countries', publisher?.relationships?.country?.data?.id)]
      }).sort()
      assert.deepEqual(chains, [['UK Book', 'UK Publisher', 'UK'], ['US Book', 'US Publisher', 'USA']])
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
        // authors.books is on no include path: its linkage is absent on both storages, neither empty nor a guess.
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

      await api.resources.books.postRelationship({ id: String(book.id), relationshipName: 'authors', relationshipData: [{ type: 'authors', id: String(author.id) }] })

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

  // A page of 5 parents and one of 50 (queryMaxLimit), whose 150 books pass the
  // 100-identifier list, cost the same statements: one batch per table and level.
  describe('Nested include statements at two sizes', () => {
    const tables = ['nested_countries', 'nested_publishers', 'nested_authors', 'nested_books', 'nested_book_authors', 'nested_reviews']
    // Author a writes books 3a-2..3a; the first has author a + 1 (wrapping) as co-author, so each author has 4 books.
    async function seedAuthors (count) {
      await cleanTables(knex, tables)
      const rows = (type, records) => seedStorageAdapterRecords(knex, api.resources[type].vars.schemaInfo, records)
      await rows('countries', [1, 2, 3].map(id => ({ id: String(id), name: `Country ${id}`, code: `C${id}` })))
      await rows('publishers', [1, 2, 3].map(id => ({ id: String(id), name: `Publisher ${id}`, country_id: id })))
      await rows('authors', Array.from({ length: count }, (_, index) => ({ id: String(index + 1), name: `Author ${index + 1}`, country_id: index % 3 + 1 })))
      const books = Array.from({ length: count * 3 }, (_, index) => ({ id: String(index + 1), title: `Book ${index + 1}`, publisher_id: index % 3 + 1 }))
      await rows('books', books)
      for (const book of books) {
        const author = Math.floor((Number(book.id) - 1) / 3) + 1
        const authors = Number(book.id) % 3 === 1 ? [author, author % count + 1] : [author]
        await api.resources.books.postRelationship({
          id: book.id,
          relationshipName: 'authors',
          returning: 'none',
          relationshipData: authors.map(id => ({ type: 'authors', id: String(id) }))
        })
      }
    }

    const statementsAt = async (count, read) => {
      await seedAuthors(count)
      return (await measureStatements(knex, () => read(count))).statements
    }

    it('reads authors, their books and the books\' authors in the same statements at 5 and 50 authors', async () => {
      const read = async count => {
        const result = await api.resources.authors.query({ format: 'jsonapi', queryParams: { include: ['books', 'books.authors'], sort: ['id'], page: { size: count } } })
        assert.equal(result.data.length, count)
        assert.equal(result.included.filter(record => record.type === 'books').length, count * 3)
        for (const author of result.data) assert.equal(author.relationships.books.data.length, 4)
      }
      const small = await statementsAt(5, read)
      const large = await statementsAt(50, read)
      assert.equal(large, small, `${small} statements at 5 authors, ${large} at 50`)
    })

    it('reads books, their publishers and the publishers\' countries in the same statements at 5 and 50 books', async () => {
      const read = async count => {
        const result = await api.resources.books.query({ format: 'jsonapi', queryParams: { include: ['publisher.country'], sort: ['id'], page: { size: count } } })
        assert.equal(result.data.length, count)
        assert.equal(result.included.filter(record => record.type === 'countries').length, 3)
      }
      const small = await statementsAt(5, read)
      const large = await statementsAt(50, read)
      assert.equal(large, small, `${small} statements at 5 books, ${large} at 50`)
    })
  })
})
