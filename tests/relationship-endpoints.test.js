import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import request from 'supertest'
import {
  validateJsonApiStructure,
  cleanTables,
  createJsonApiDocument,
  createRelationship,
  resourceIdentifier,
  countRecords,
  causesOf
} from './helpers/test-utils.js'
import { createBasicApi } from './fixtures/api-configs.js'
import { holdManagedTransaction } from './helpers/transaction-completion.js'
import { RestApiResourceError, RestApiValidationError } from '../lib/rest-api-errors.js'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'

// One database for the file, from the run's selected driver.
let database, knex

// API instance that persists across tests
let api
let app
const relationshipCommitEvents = []
const relationshipRollbackEvents = []
const relationshipContexts = []

describe(`Relationship Endpoints Plugin (${databaseClient})`, () => {
  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    // Initialize API with the relationships plugin
    app = express()
    api = await createBasicApi(knex, {
      mappedPivot: true,
      express: {
        mountPath: ''  // No mount path for this test
      },
      includeExpress: true
    })
    api.http.express.mount(app)

    await api.customize({
      hooks: {
        'transport:request': {
          functionName: 'relationship-context-source',
          handler: ({ context }) => {
            if (context.transport?.request?.headers?.['x-relationship-context'] === 'yes') context.relationshipMarker = 'forwarded'
          }
        },
        checkPermissions: {
          functionName: 'relationship-context-observer',
          handler: ({ context }) => {
            if (context.method?.endsWith('Relationship') || context.method === 'getRelated') {
              relationshipContexts.push({ method: context.method, marker: context.relationshipMarker })
            }
          }
        },
        // Fails a relationship replacement after its links are written, when the caller asks.
        finishPatchRelationship: {
          functionName: 'relationship-fail-after-write',
          handler: ({ context }) => {
            if (context.failAfterWrite) throw new Error('failed after the links were written')
          }
        },
        afterCommit: {
          functionName: 'relationship-after-commit-test-tracker',
          handler: async ({ context }) => {
            if (context.method?.endsWith('Relationship')) {
              relationshipCommitEvents.push({
                method: context.method,
                shouldCommit: context.shouldCommit,
                hasTransaction: !!context.transaction
              })
            }
          }
        },
        afterRollback: {
          functionName: 'relationship-after-rollback-test-tracker',
          handler: async ({ context }) => {
            if (context.method?.endsWith('Relationship')) {
              relationshipRollbackEvents.push({
                method: context.method,
                shouldCommit: context.shouldCommit,
                hasTransaction: !!context.transaction
              })
            }
          }
        }
      }
    })
  })

  after(async () => {
    try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
  })

  describe('Many-to-Many Relationship Endpoints', () => {
    let countryId
    let book1Id
    let author1Id
    let author2Id
    let author3Id

    beforeEach(async () => {
      await cleanTables(knex, [
        'basic_countries', 'basic_publishers', 'basic_authors', 'basic_books', 'basic_book_authors'
      ])

      // Create test data
      const countryDoc = createJsonApiDocument('countries', { name: 'USA', code: 'US' })
      const countryResult = await api.resources.countries.post({
        document: countryDoc,
        format: 'jsonapi'
      })
      countryId = countryResult.data.id

      // Create a book
      const bookDoc = createJsonApiDocument('books',
        { title: 'Test Book' },
        { country: createRelationship(resourceIdentifier('countries', countryId)) }
      )
      const bookResult = await api.resources.books.post({
        document: bookDoc,
        format: 'jsonapi'
      })
      book1Id = bookResult.data.id

      // Create authors
      const author1Doc = createJsonApiDocument('authors', { name: 'Author One' })
      const author1Result = await api.resources.authors.post({
        document: author1Doc,
        format: 'jsonapi'
      })
      author1Id = author1Result.data.id

      const author2Doc = createJsonApiDocument('authors', { name: 'Author Two' })
      const author2Result = await api.resources.authors.post({
        document: author2Doc,
        format: 'jsonapi'
      })
      author2Id = author2Result.data.id

      const author3Doc = createJsonApiDocument('authors', { name: 'Author Three' })
      const author3Result = await api.resources.authors.post({
        document: author3Doc,
        format: 'jsonapi'
      })
      author3Id = author3Result.data.id
    })

    it('forwards HTTP request context through all relationship routes', async () => {
      relationshipContexts.length = 0
      const linkage = { data: [{ type: 'authors', id: author1Id }] }
      for (const [method, path, body] of [
        ['get', `/books/${book1Id}/relationships/authors`],
        ['get', `/books/${book1Id}/authors`],
        ['post', `/books/${book1Id}/relationships/authors`, linkage],
        ['patch', `/books/${book1Id}/relationships/authors`, linkage],
        ['delete', `/books/${book1Id}/relationships/authors`, linkage]
      ]) {
        const req = request(app)[method](path).set('x-relationship-context', 'yes')
        if (body) req.set('Content-Type', 'application/vnd.api+json').send(body)
        const response = await req
        assert.equal(response.status, method === 'get' ? 200 : 204)
      }
      assert.deepEqual(relationshipContexts.map(entry => entry.method), ['getRelationship', 'getRelated', 'postRelationship', 'patchRelationship', 'deleteRelationship'])
      assert.ok(relationshipContexts.every(entry => entry.marker === 'forwarded'))
    })

    it('reads uncommitted linkage using the caller transaction without completing it', async () => {
      const unit = await holdManagedTransaction(api)
      const transaction = unit.transaction
      try {
        await api.resources.books.postRelationship({
          id: book1Id, relationshipName: 'authors', relationshipData: [{ type: 'authors', id: author1Id }], transaction
        })
        const result = await api.resources.books.getRelationship({ id: book1Id, relationshipName: 'authors', transaction })
        assert.deepEqual(result.data, [{ type: 'authors', id: author1Id }])
        assert.equal(transaction.isCompleted(), false)
      } finally {
        await unit.rollback()
      }
      const result = await api.resources.books.getRelationship({ id: book1Id, relationshipName: 'authors' })
      assert.deepEqual(result.data, [])
    })

    it('adds many-to-many members once across duplicates and repeated calls', async () => {
      const options = { id: book1Id, relationshipName: 'authors' }
      const first = resourceIdentifier('authors', author1Id)
      const second = resourceIdentifier('authors', author2Id)
      await api.resources.books.postRelationship({ ...options, relationshipData: [first, first, second] })
      await api.resources.books.postRelationship({ ...options, relationshipData: [first] })
      assert.equal(await countRecords(knex, 'basic_book_authors'), 2)
      const linked = await api.resources.books.getRelationship(options)
      assert.deepEqual(linked.data.map(record => record.id).sort(), [author1Id, author2Id].sort())
      await api.resources.books.deleteRelationship({ ...options, relationshipData: [first, first] })
      await api.resources.books.deleteRelationship({ ...options, relationshipData: [first] })
      assert.deepEqual((await api.resources.books.getRelationship(options)).data, [second])
      const path = `/books/${book1Id}/relationships/authors`
      for (const data of [[first, first], []]) {
        await request(app).patch(path).set('content-type', 'application/vnd.api+json').send({ data }).expect(204)
        const expected = data.length ? [first] : []
        assert.deepEqual((await request(app).get(path).expect(200)).body.data, expected)
        assert.equal(await countRecords(knex, 'basic_book_authors'), expected.length)
      }
    })

    it('should get empty relationship data for new book', async () => {
      const result = await api.resources.books.getRelationship({
        id: book1Id,
        relationshipName: 'authors'
      })

      assert(result.links, 'Should have links')
      assert.equal(result.links.self, `/books/${book1Id}/relationships/authors`)
      assert.equal(result.links.related, `/books/${book1Id}/authors`)
      assert(Array.isArray(result.data), 'Data should be an array')
      assert.equal(result.data.length, 0, 'Should have no authors')
    })

    it('should add authors to book via POST relationship endpoint', async () => {
      // Add authors via relationship endpoint
      await api.resources.books.postRelationship({
        id: book1Id,
        relationshipName: 'authors',
        relationshipData: [
          resourceIdentifier('authors', author1Id),
          resourceIdentifier('authors', author2Id)
        ]
      })

      // Verify authors were added via getRelationship
      const relResult = await api.resources.books.getRelationship({
        id: book1Id,
        relationshipName: 'authors'
      })

      assert.equal(relResult.data.length, 2, 'Should have 2 authors')
      assert.deepEqual(relResult.data[0], resourceIdentifier('authors', author1Id))
      assert.deepEqual(relResult.data[1], resourceIdentifier('authors', author2Id))

      // Verify pivot table records
      const pivotCount = await countRecords(knex, 'basic_book_authors')
      assert.equal(pivotCount, 2, 'Should have 2 pivot records')

      // Verify through GET with include
      const getResult = await api.resources.books.get({
        id: book1Id,
        queryParams: {
          include: ['authors']
        },
        format: 'jsonapi'
      })

      assert(getResult.included, 'Should have included data')
      assert.equal(getResult.included.length, 2, 'Should include 2 authors')
      assert(getResult.data.relationships.authors, 'Should have authors relationship')
      assert.equal(getResult.data.relationships.authors.data.length, 2)
    })

    it('should get related resources via GET related endpoint', async () => {
      // Add authors first
      await api.resources.books.postRelationship({
        id: book1Id,
        relationshipName: 'authors',
        relationshipData: [
          resourceIdentifier('authors', author1Id),
          resourceIdentifier('authors', author2Id)
        ]
      })

      // Get related resources
      const result = await api.resources.books.getRelated({
        id: book1Id,
        relationshipName: 'authors'
      })

      // Verify response
      validateJsonApiStructure(result, true) // true for collection
      assert.equal(result.data.length, 2, 'Should have 2 authors')
      assert.equal(result.data[0].type, 'authors')
      assert.equal(result.data[1].type, 'authors')

      const authorNames = result.data.map(a => a.attributes.name).sort()
      assert.deepEqual(authorNames, ['Author One', 'Author Two'])
    })

    it('should remove specific authors via DELETE relationship endpoint', async () => {
      // Add all authors first
      await api.resources.books.postRelationship({
        id: book1Id,
        relationshipName: 'authors',
        relationshipData: [
          resourceIdentifier('authors', author1Id),
          resourceIdentifier('authors', author2Id),
          resourceIdentifier('authors', author3Id)
        ]
      })

      // Verify all were added
      let pivotCount = await countRecords(knex, 'basic_book_authors')
      assert.equal(pivotCount, 3, 'Should have 3 pivot records')

      // Remove one author
      await api.resources.books.deleteRelationship({
        id: book1Id,
        relationshipName: 'authors',
        relationshipData: [
          resourceIdentifier('authors', author2Id)
        ]
      })

      // Verify only two authors remain
      const relResult = await api.resources.books.getRelationship({
        id: book1Id,
        relationshipName: 'authors'
      })

      assert.equal(relResult.data.length, 2, 'Should have 2 authors remaining')
      assert.deepEqual(relResult.data[0], resourceIdentifier('authors', author1Id))
      assert.deepEqual(relResult.data[1], resourceIdentifier('authors', author3Id))

      // Verify pivot table
      pivotCount = await countRecords(knex, 'basic_book_authors')
      assert.equal(pivotCount, 2, 'Should have 2 pivot records')
    })

    it('answers an unknown relationship as relationship_not_found in every relationship operation, after its permission hooks', async () => {
      const books = api.resources.books
      const params = { id: book1Id, relationshipName: 'nonexistent', relationshipData: [] }
      relationshipContexts.length = 0
      for (const operation of ['getRelationship', 'getRelated', 'postRelationship', 'patchRelationship', 'deleteRelationship']) {
        await assert.rejects(books[operation]({ ...params }), { subtype: 'relationship_not_found' }, operation)
      }
      // Every relationship operation asks permission first, so a refused caller learns no relationship name.
      assert.deepEqual(relationshipContexts.map(entry => entry.method), ['getRelationship', 'getRelated', 'postRelationship', 'patchRelationship', 'deleteRelationship'])
    })

    it('refuses an unknown relationship name as relationship_not_found before reading or writing anything', async () => {
      const relationshipData = [resourceIdentifier('authors', author1Id)]
      const links = await countRecords(knex, 'basic_book_authors')
      for (const method of ['getRelated', 'getRelationship', 'postRelationship', 'deleteRelationship']) {
        const writes = method === 'postRelationship' || method === 'deleteRelationship'
        const statements = []
        const record = ({ sql }) => { if (!/^(begin|commit|rollback)\b/i.test(sql)) statements.push(sql) }
        knex.on('query', record)
        try {
          await assert.rejects(api.resources.books[method]({
            id: book1Id,
            relationshipName: 'nonexistent',
            ...(writes ? { relationshipData } : {})
          }), error => {
            // Write methods wrap the refusal in a RestApiWriteError whose cause it is.
            const refusal = writes ? error.cause : error
            assert.ok(refusal instanceof RestApiResourceError, `${method}: ${error.name}: ${error.message}`)
            assert.equal(refusal.subtype, 'relationship_not_found', method)
            assert.equal(refusal.message, "Relationship 'nonexistent' not found on resource 'books'")
            return true
          })
        } finally { knex.off('query', record) }
        assert.deepEqual(statements, [], method)
      }
      assert.equal(await countRecords(knex, 'basic_book_authors'), links)
    })

    it('should handle errors when posting to belongsTo relationship', async () => {
      await assert.rejects(
        api.resources.books.postRelationship({
          id: book1Id,
          relationshipName: 'country',
          relationshipData: [
            resourceIdentifier('countries', countryId)
          ]
        }),
        error => {
          const refusal = error.cause ?? error
          assert.deepEqual([refusal.code, refusal.message, refusal.details.fields], ['REST_API_VALIDATION', "Cannot POST to to-one relationship 'country'. Use PATCH instead.", ['data']])
          return true
        }
      )
    })

    it('refuses DELETE on a to-one relationship and keeps its linkage', async () => {
      await assert.rejects(
        api.resources.books.deleteRelationship({
          id: book1Id,
          relationshipName: 'country',
          relationshipData: resourceIdentifier('countries', countryId)
        }),
        error => {
          const refusal = error.cause ?? error
          assert.ok(refusal instanceof RestApiValidationError, `${error.name}: ${error.message}`)
          assert.equal(refusal.message, "Cannot DELETE from to-one relationship 'country'. PATCH it with data: null to clear it.")
          assert.deepEqual(refusal.details.fields, ['data'])
          return true
        }
      )
      const book = await api.resources.books.get({ id: book1Id, format: 'jsonapi' })
      assert.deepEqual(book.data.relationships.country.data, resourceIdentifier('countries', countryId))
    })

    it('refuses POST and DELETE on a to-one relationship over HTTP with 422 at /data, naming PATCH', async () => {
      const path = `/books/${book1Id}/relationships/country`
      for (const [method, detail] of [
        ['post', "Cannot POST to to-one relationship 'country'. Use PATCH instead."],
        ['delete', "Cannot DELETE from to-one relationship 'country'. PATCH it with data: null to clear it."]
      ]) {
        const response = await request(app)[method](path).set('content-type', 'application/vnd.api+json')
          .send({ data: [resourceIdentifier('countries', countryId)] })
        assert.equal(response.status, 422, method)
        assert.deepEqual(response.body.errors.map(({ code, detail, source }) => ({ code, detail, source })),
          [{ code: 'REST_API_VALIDATION', detail, source: { pointer: '/data' } }], method)
      }
      const book = await api.resources.books.get({ id: book1Id, format: 'jsonapi' })
      assert.deepEqual(book.data.relationships.country.data, resourceIdentifier('countries', countryId))
    })

    it('should work with inverse relationship (authors to books)', async () => {
      // First add the relationship from book side
      await api.resources.books.postRelationship({
        id: book1Id,
        relationshipName: 'authors',
        relationshipData: [
          resourceIdentifier('authors', author1Id)
        ]
      })

      // Now check from author side
      const relResult = await api.resources.authors.getRelationship({
        id: author1Id,
        relationshipName: 'books'
      })

      assert.equal(relResult.data.length, 1, 'Author should have 1 book')
      assert.deepEqual(relResult.data[0], resourceIdentifier('books', book1Id))

      // Get related books
      const booksResult = await api.resources.authors.getRelated({
        id: author1Id,
        relationshipName: 'books'
      })

      validateJsonApiStructure(booksResult, true)
      assert.equal(booksResult.data.length, 1)
      assert.equal(booksResult.data[0].attributes.title, 'Test Book')
    })
  })

  describe('One-to-Many Relationship Endpoints', () => {
    let countryId
    let publisherId

    beforeEach(async () => {
      await cleanTables(knex, [
        'basic_countries', 'basic_publishers', 'basic_authors', 'basic_books', 'basic_book_authors'
      ])

      // Create test data
      const countryDoc = createJsonApiDocument('countries', { name: 'USA', code: 'US' })
      const countryResult = await api.resources.countries.post({
        document: countryDoc,
        format: 'jsonapi'
      })
      countryId = countryResult.data.id

      // Create a publisher
      const publisherDoc = createJsonApiDocument('publishers',
        { name: 'Test Publisher' },
        { country: createRelationship(resourceIdentifier('countries', countryId)) }
      )
      const publisherResult = await api.resources.publishers.post({
        document: publisherDoc,
        format: 'jsonapi'
      })
      publisherId = publisherResult.data.id

      // Create books
      const book1Doc = createJsonApiDocument('books',
        { title: 'Book One' },
        {
          country: createRelationship(resourceIdentifier('countries', countryId)),
          publisher: createRelationship(resourceIdentifier('publishers', publisherId))
        }
      )
      await api.resources.books.post({
        document: book1Doc,
        format: 'jsonapi'
      })

      const book2Doc = createJsonApiDocument('books',
        { title: 'Book Two' },
        {
          country: createRelationship(resourceIdentifier('countries', countryId)),
          publisher: createRelationship(resourceIdentifier('publishers', publisherId))
        }
      )
      await api.resources.books.post({
        document: book2Doc,
        format: 'jsonapi'
      })
    })

    it('should get one-to-many relationship data', async () => {
      const result = await api.resources.publishers.getRelationship({
        id: publisherId,
        relationshipName: 'books'
      })

      assert(result.links, 'Should have links')
      assert.equal(result.links.self, `/publishers/${publisherId}/relationships/books`)
      assert.equal(result.links.related, `/publishers/${publisherId}/books`)
      assert(Array.isArray(result.data), 'Data should be an array')
      assert.equal(result.data.length, 2, 'Should have 2 books')
    })

    it('should get related resources for one-to-many', async () => {
      const result = await api.resources.publishers.getRelated({
        id: publisherId,
        relationshipName: 'books'
      })

      validateJsonApiStructure(result, true)
      assert.equal(result.data.length, 2)
      const titles = result.data.map(b => b.attributes.title).sort()
      assert.deepEqual(titles, ['Book One', 'Book Two'])
    })

    it('persists hasMany changes through real HTTP relationship routes', async () => {
      const created = await api.resources.books.post({
        document: createJsonApiDocument('books', { title: 'New member' }, {
          country: createRelationship(resourceIdentifier('countries', countryId))
        }),
        format: 'jsonapi'
      })
      const path = `/publishers/${publisherId}/relationships/books`
      const payload = { data: [resourceIdentifier('books', created.data.id)] }
      await request(app).post(path).set('content-type', 'application/vnd.api+json').send(payload).expect(204)
      assert.equal((await request(app).get(path).expect(200)).body.data.length, 3)
      await request(app).patch(path).set('content-type', 'application/vnd.api+json').send(payload).expect(204)
      assert.deepEqual((await request(app).get(path).expect(200)).body.data, payload.data)
      for (let repeat = 0; repeat < 2; repeat++) {
        await request(app).delete(path).set('content-type', 'application/vnd.api+json').send(payload).expect(204)
      }
      assert.deepEqual((await request(app).get(path).expect(200)).body.data, [])
      assert.equal((await api.resources.books.get({ id: created.data.id })).data.relationships.publisher.data, null)
    })

    it('follows real HTTP pagination links within the same parent relationship', async () => {
      await api.resources.books.post({
        document: createJsonApiDocument('books', { title: 'Unrelated' }, {
          country: createRelationship(resourceIdentifier('countries', countryId))
        }),
        format: 'jsonapi'
      })
      const path = `/publishers/${publisherId}/books`
      const first = await request(app).get(path).query({ 'page[number]': 1, 'page[size]': 1, sort: 'id' }).expect(200)
      assert.equal(first.body.meta.pagination.total, 2)
      assert.equal(first.body.data.length, 1)
      assert.equal(new URL(first.body.links.next, 'http://localhost').pathname, path)
      const second = await request(app).get(first.body.links.next).expect(200)
      assert.equal(second.body.meta.pagination.total, 2)
      assert.deepEqual([first.body.data[0].attributes.title, second.body.data[0].attributes.title], ['Book One', 'Book Two'])
      assert.equal(second.body.links.next, undefined)
    })
  })

  describe('Relationship Cardinality Validation', () => {
    let countryId
    let bookId
    let authorId

    // A missing identifier id, refused naming the identifier's field.
    const assertRelationshipIdValidationError = expected => (error) => {
      assert.equal(error.code, 'REST_API_VALIDATION')
      assert.match(error.message, /id/i)
      assert.deepEqual({ message: error.message, fields: error.details?.fields }, expected)
      return true
    }

    beforeEach(async () => {
      await cleanTables(knex, [
        'basic_countries', 'basic_publishers', 'basic_authors', 'basic_books', 'basic_book_authors'
      ])

      const country = await api.resources.countries.post({
        document: createJsonApiDocument('countries', { name: 'USA', code: 'US' }),
        format: 'jsonapi'
      })
      countryId = country.data.id

      const book = await api.resources.books.post({
        document: createJsonApiDocument(
          'books',
          { title: 'Cardinality Book' },
          { country: createRelationship(resourceIdentifier('countries', countryId)) }
        ),
        format: 'jsonapi'
      })
      bookId = book.data.id

      const author = await api.resources.authors.post({
        document: createJsonApiDocument('authors', { name: 'Author One' }),
        format: 'jsonapi'
      })
      authorId = author.data.id
    })

    it('rejects arrays for to-one relationship PATCH calls', async () => {
      await assert.rejects(
        api.resources.books.patchRelationship({
          id: bookId,
          relationshipName: 'country',
          relationshipData: [resourceIdentifier('countries', countryId)]
        }),
        (error) => {
          assert.equal(error.code, 'REST_API_VALIDATION')
          assert.match(error.message, /single resource identifier or null/)
          assert(error.details.fields.includes('data.relationships.country.data'))
          assert.deepEqual(error.details.violations.map(violation => [violation.field, violation.rule]), [['data.relationships.country.data', 'INVALID_RELATIONSHIP_CARDINALITY']])
          return true
        }
      )
    })

    it('rejects scalars for to-many relationship PATCH calls', async () => {
      await assert.rejects(
        api.resources.books.patchRelationship({
          id: bookId,
          relationshipName: 'authors',
          relationshipData: resourceIdentifier('authors', authorId)
        }),
        (error) => {
          assert.equal(error.code, 'REST_API_VALIDATION')
          assert.match(error.message, /array of resource identifiers/)
          assert(error.details.fields.includes('data.relationships.authors.data'))
          assert.deepEqual(error.details.violations.map(violation => [violation.field, violation.rule]), [['data.relationships.authors.data', 'INVALID_RELATIONSHIP_CARDINALITY']])
          return true
        }
      )
    })

    it('rejects invalid relationship cardinality through Express transport', async () => {
      const toOneResponse = await request(app)
        .patch(`/books/${bookId}/relationships/country`)
        .set('Content-Type', 'application/vnd.api+json')
        .set('Accept', 'application/vnd.api+json')
        .send({
          data: [resourceIdentifier('countries', countryId)]
        })

      assert.equal(toOneResponse.status, 422)
      assert.match(toOneResponse.body.errors?.[0]?.detail || '', /single resource identifier or null/)

      const toManyResponse = await request(app)
        .patch(`/books/${bookId}/relationships/authors`)
        .set('Content-Type', 'application/vnd.api+json')
        .set('Accept', 'application/vnd.api+json')
        .send({
          data: resourceIdentifier('authors', authorId)
        })

      assert.equal(toManyResponse.status, 422)
      assert.match(toManyResponse.body.errors?.[0]?.detail || '', /array of resource identifiers/)
    })

    it('rejects malformed relationship identifiers through direct relationship methods', async () => {
      await assert.rejects(
        api.resources.books.postRelationship({
          id: bookId,
          relationshipName: 'authors',
          relationshipData: [{ type: 'authors' }]
        }),
        assertRelationshipIdValidationError({ message: 'Relationship resource identifiers must have an id.', fields: ['data'] })
      )

      await assert.rejects(
        api.resources.books.patchRelationship({
          id: bookId,
          relationshipName: 'country',
          relationshipData: { type: 'countries' }
        }),
        assertRelationshipIdValidationError({ message: 'Relationship resource identifiers must have an id.', fields: ['data'] })
      )
    })

    it('rejects malformed relationship identifiers through Express transport', async () => {
      const response = await request(app)
        .delete(`/books/${bookId}/relationships/authors`)
        .set('Content-Type', 'application/vnd.api+json')
        .set('Accept', 'application/vnd.api+json')
        .send({
          data: [{ type: 'authors' }]
        })

      assert.equal(response.status, 422)
      assert.match(response.body.errors?.[0]?.detail || '', /id/i)
      assert.deepEqual([response.body.errors?.[0]?.detail, response.body.errors?.[0]?.source], ['Relationship resource identifiers must have an id.', { pointer: '/data' }])
    })
  })

  describe('Relationship Transaction Hooks', () => {
    let countryId
    let secondCountryId
    let bookId
    let authorId

    beforeEach(async () => {
      relationshipCommitEvents.length = 0
      relationshipRollbackEvents.length = 0

      await cleanTables(knex, [
        'basic_countries', 'basic_publishers', 'basic_authors', 'basic_books', 'basic_book_authors'
      ])

      const country = await api.resources.countries.post({
        document: createJsonApiDocument('countries', { name: 'USA', code: 'US' }),
        format: 'jsonapi'
      })
      countryId = country.data.id

      const secondCountry = await api.resources.countries.post({
        document: createJsonApiDocument('countries', { name: 'Canada', code: 'CA' }),
        format: 'jsonapi'
      })
      secondCountryId = secondCountry.data.id

      const book = await api.resources.books.post({
        document: createJsonApiDocument(
          'books',
          { title: 'Hook Book' },
          { country: createRelationship(resourceIdentifier('countries', countryId)) }
        ),
        format: 'jsonapi'
      })
      bookId = book.data.id

      const author = await api.resources.authors.post({
        document: createJsonApiDocument('authors', { name: 'Hook Author' }),
        format: 'jsonapi'
      })
      authorId = author.data.id

      relationshipCommitEvents.length = 0
      relationshipRollbackEvents.length = 0
    })

    it('runs afterCommit for relationship methods that own their transaction', async () => {
      await api.resources.books.postRelationship({
        id: bookId,
        relationshipName: 'authors',
        relationshipData: [resourceIdentifier('authors', authorId)]
      })

      await api.resources.books.patchRelationship({
        id: bookId,
        relationshipName: 'country',
        relationshipData: resourceIdentifier('countries', secondCountryId)
      })

      await api.resources.books.deleteRelationship({
        id: bookId,
        relationshipName: 'authors',
        relationshipData: [resourceIdentifier('authors', authorId)]
      })

      assert.deepEqual(
        relationshipCommitEvents.map((event) => event.method),
        ['postRelationship', 'patchRelationship', 'deleteRelationship']
      )
      assert(relationshipCommitEvents.every((event) => event.shouldCommit))
      assert(relationshipCommitEvents.every((event) => event.hasTransaction))
      assert.equal(relationshipRollbackEvents.length, 0)
    })

    it('rolls back a relationship replacement that fails after writing its links, keeping the links it had', async () => {
      await api.resources.books.postRelationship({
        id: bookId,
        relationshipName: 'authors',
        relationshipData: [resourceIdentifier('authors', authorId)]
      })
      const other = await api.resources.authors.post({
        document: createJsonApiDocument('authors', { name: 'Other Author' }),
        format: 'jsonapi'
      })
      relationshipCommitEvents.length = 0
      const links = async () => ({
        authors: (await api.resources.books.getRelationship({ id: bookId, relationshipName: 'authors' })).data.map(author => author.id),
        rows: await countRecords(knex, 'basic_book_authors')
      })
      const before = await links()
      assert.deepEqual(before, { authors: [authorId], rows: 1 })

      await assert.rejects(api.resources.books.patchRelationship({
        id: bookId,
        relationshipName: 'authors',
        relationshipData: [resourceIdentifier('authors', other.data.id)]
      }, { failAfterWrite: true }), error => causesOf(error).some(current => current.message === 'failed after the links were written'))

      assert.deepEqual(relationshipRollbackEvents.map(event => event.method), ['patchRelationship'])
      assert.equal(relationshipCommitEvents.length, 0)
      assert.deepEqual(await links(), before, 'the replacement left the existing link in place')
    })

    it('preserves afterRollback for failed relationship methods that own their transaction', async () => {
      await assert.rejects(
        api.resources.books.postRelationship({
          id: bookId,
          relationshipName: 'missing',
          relationshipData: []
        }),
        /Relationship 'missing' not found/
      )

      assert.deepEqual(
        relationshipRollbackEvents.map((event) => event.method),
        ['postRelationship']
      )
      assert(relationshipRollbackEvents[0].shouldCommit)
      assert(relationshipRollbackEvents[0].hasTransaction)
      assert.equal(relationshipCommitEvents.length, 0)
    })
  })
})
