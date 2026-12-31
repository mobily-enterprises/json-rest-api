import { describe, it, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import knexLib from 'knex'
import express from 'express'
import request from 'supertest'
import {
  cleanTables,
  createJsonApiDocument,
  createRelationship,
  resourceIdentifier,
  validateJsonApiStructure,
} from './helpers/test-utils.js'
import { createProjectedFieldsApi, createProjectionDeclarationApi } from './fixtures/api-configs.js'

// SQLite on purpose: the projections concatenate with ||, which MySQL and MariaDB read as OR.
const knex = knexLib({
  client: 'better-sqlite3',
  connection: {
    filename: ':memory:'
  },
  useNullAsDefault: true
})

describe('Query Projections', () => {
  let api
  const testData = {}
  const warnings = []

  before(async () => {
    api = await createProjectedFieldsApi(knex, { includeExpress: true, logger: { warn: (...args) => warnings.push(args) } })
  })

  after(async () => {
    await knex.destroy()
  })

  beforeEach(async () => {
    await cleanTables(knex, ['projected_books', 'projected_authors'])

    const authorPayloads = [
      { first_name: 'Alex', last_name: 'Carter' },
      { first_name: 'Alex', last_name: 'Carter' },
      { first_name: 'Bella', last_name: 'Stone' },
      { first_name: 'Aaron', last_name: 'Zephyr' }
    ]

    testData.authors = []
    for (const payload of authorPayloads) {
      const result = await api.resources.authors.post({
        document: createJsonApiDocument('authors', payload),
        format: 'jsonapi'
      })
      testData.authors.push(result.data)
    }

    testData.expectedAuthorOrder = [
      testData.authors[3].id,
      testData.authors[0].id,
      testData.authors[1].id,
      testData.authors[2].id
    ]

    const bookOne = await api.resources.books.post({
      document: createJsonApiDocument(
        'books',
        { title: 'Derived Fields Handbook' },
        { author: createRelationship(resourceIdentifier('authors', testData.authors[0].id)) }
      ),
      format: 'jsonapi'
    })

    const bookTwo = await api.resources.books.post({
      document: createJsonApiDocument(
        'books',
        { title: 'Cursor Patterns' },
        { author: createRelationship(resourceIdentifier('authors', testData.authors[2].id)) }
      ),
      format: 'jsonapi'
    })

    testData.books = [bookOne.data, bookTwo.data]
  })

  const computedMessage = field => `'${field}' is computed by authors and cannot be written; leave it out`
  const storedAuthors = async () => (await api.resources.authors.query({ format: 'plain', queryParams: { page: { size: 50 } } })).data

  it('returns query projection fields by default', async () => {
    const created = await api.resources.authors.post({
      document: createJsonApiDocument('authors', { first_name: 'Nina', last_name: 'Simone' }),
      format: 'jsonapi'
    })
    validateJsonApiStructure(created)
    assert.equal(created.data.attributes.full_name, 'Nina Simone')
    const fetched = await api.resources.authors.get({ id: created.data.id, format: 'jsonapi' })
    validateJsonApiStructure(fetched)
    assert.equal(fetched.data.attributes.full_name, 'Nina Simone')
  })

  // Query projections are output-only, as computed fields are: input naming one is refused, not dropped.
  for (const method of ['post', 'put', 'patch']) {
    it(`refuses query projection ${method} input as computed-field input is, storing nothing`, async () => {
      const before = await storedAuthors()
      warnings.length = 0
      await assert.rejects(api.resources.authors[method]({
        ...(method === 'post' ? {} : { id: testData.authors[0].id }),
        document: createJsonApiDocument('authors', { first_name: 'Nina', last_name: 'Simone', full_name: 'Injected Value' }),
        format: 'jsonapi'
      }), error => {
        assert.equal(error.code, 'REST_API_VALIDATION')
        assert.deepEqual(error.details.violations.map(({ field, rule, message }) => [field, rule, message]),
          [['data.attributes.full_name', 'FIELD_NOT_ALLOWED', computedMessage('full_name')]])
        return true
      })
      assert.deepEqual(await storedAuthors(), before)
      assert.deepEqual(warnings, [])
    })
  }

  it('refuses query projection input in any row of postMany and patchMany, at that row', async () => {
    const authors = api.resources.authors
    const before = await storedAuthors()
    warnings.length = 0
    await assert.rejects(authors.postMany({
      data: [
        { first_name: 'Ada', last_name: 'Lovelace' },
        { first_name: 'Alan', last_name: 'Turing', sort_name: 'Injected' }
      ],
      returning: 'minimal'
    }), error => {
      assert.equal(error.code, 'REST_API_VALIDATION')
      assert.equal(error.details.index, 1)
      assert.deepEqual(error.details.violations.map(({ field, rule, message }) => [field, rule, message]),
        [['data.1.attributes.sort_name', 'FIELD_NOT_ALLOWED', computedMessage('sort_name')]])
      return true
    })
    assert.deepEqual(await storedAuthors(), before)

    const [first, second] = testData.authors
    await assert.rejects(authors.patchMany({
      data: [{ id: first.id, last_name: 'Byron', full_name: 'Injected' }, { id: second.id, first_name: 'Alan M.' }]
    }), error => {
      assert.equal(error.code, 'REST_API_VALIDATION')
      assert.equal(error.details.index, 0)
      assert.deepEqual(error.details.violations.map(({ field, rule }) => [field, rule]), [['data.0.attributes.full_name', 'FIELD_NOT_ALLOWED']])
      return true
    })
    for (const [name, write] of [
      ['patchWhereIds', () => authors.patchWhereIds({ ids: [first.id], data: { full_name: 'Injected' } })],
      ['patchWhere', () => authors.patchWhere({ all: true, data: { last_name: 'Other', full_name: 'Injected' } })]
    ]) {
      await assert.rejects(write(), error => {
        assert.equal(error.code, 'REST_API_VALIDATION', name)
        assert.deepEqual(error.details.violations.map(({ rule, message }) => [rule, message]), [['FIELD_NOT_ALLOWED', computedMessage('full_name')]], name)
        return true
      })
    }
    assert.deepEqual(await storedAuthors(), before)
    assert.deepEqual(warnings, [])
  })

  it('answers query projection input over HTTP with 422 at its JSON pointer', async () => {
    const app = express()
    api.http.express.mount(app)
    const response = await request(app).post('/api/authors')
      .set('Content-Type', 'application/vnd.api+json')
      .send({ data: { type: 'authors', attributes: { first_name: 'Nina', last_name: 'Simone', full_name: 'Injected Value' } } })
    assert.equal(response.status, 422, response.text)
    assert.deepEqual(response.body.errors.map(({ source, detail }) => [source?.pointer, detail]),
      [['/data/attributes/full_name', computedMessage('full_name')]])
    assert.ok(!response.text.includes('Injected Value'), 'the refusal does not echo the submitted value')
    assert.equal((await storedAuthors()).some(({ first_name: name }) => name === 'Nina'), false)
  })

  it('should allow query projection fields in sparse fieldsets', async () => {
    const result = await api.resources.authors.get({
      id: testData.authors[0].id,
      queryParams: {
        fields: {
          authors: 'first_name,full_name'
        }
      },
      format: 'jsonapi'
    })

    validateJsonApiStructure(result)
    assert.equal(result.data.attributes.first_name, 'Alex')
    assert.equal(result.data.attributes.full_name, 'Alex Carter')
    assert.equal(result.data.attributes.last_name, undefined)
  })

  it('should expose query projection fields on included resources', async () => {
    const result = await api.resources.books.get({
      id: testData.books[0].id,
      queryParams: {
        include: ['author'],
        fields: {
          books: 'title',
          authors: 'full_name'
        }
      },
      format: 'jsonapi'
    })

    validateJsonApiStructure(result)
    assert.ok(Array.isArray(result.included))

    const includedAuthor = result.included.find((resource) => resource.type === 'authors')
    assert.ok(includedAuthor, 'expected included author resource')
    assert.equal(includedAuthor.attributes.full_name, 'Alex Carter')
    assert.equal(includedAuthor.attributes.first_name, undefined)
    assert.equal(includedAuthor.attributes.last_name, undefined)
  })

  it('should support stable cursor pagination when sorting by a query projection field', async () => {
    const seenIds = []
    const seenFirstNames = []
    let nextCursor = null
    let iterations = 0
    let firstCursor = null

    while (iterations < 10) {
      const result = await api.resources.authors.query({
        queryParams: {
          sort: ['full_name'],
          fields: {
            authors: 'first_name'
          },
          page: {
            size: 1,
            ...(nextCursor ? { after: nextCursor } : {})
          }
        },
        format: 'jsonapi'
      })

      validateJsonApiStructure(result, true)
      assert.equal(result.data.length, 1)

      const resource = result.data[0]
      seenIds.push(resource.id)
      seenFirstNames.push(resource.attributes.first_name)
      assert.equal(resource.attributes.full_name, undefined)

      if (!firstCursor && result.meta?.pagination?.cursor?.next) {
        firstCursor = result.meta.pagination.cursor.next
      }

      if (!result.meta?.pagination?.hasMore) {
        break
      }

      nextCursor = result.meta.pagination.cursor.next
      iterations += 1
    }

    assert.deepEqual(seenIds, testData.expectedAuthorOrder)
    assert.equal(new Set(seenIds).size, seenIds.length, 'cursor pagination should not duplicate records')
    assert.ok(firstCursor, 'the first page links the next')
    assert.deepEqual(seenFirstNames, ['Aaron', 'Alex', 'Alex', 'Bella'])

    // The cursor carries the projection sort value and the id tie-breaker: one without either is refused.
    for (const cursor of [`id:${testData.authors[0].id}`, 'full_name:Alex%20Carter']) {
      await assert.rejects(api.resources.authors.query({
        queryParams: { sort: ['full_name'], page: { size: 1, after: cursor } },
        format: 'jsonapi'
      }), error => {
        assert.equal(error.code, 'REST_API_VALIDATION')
        assert.match(error.message, /Cursor.*missing.*sort field/i)
        return true
      }, cursor)
    }
  })

  it('should allow sorting by a normallyHidden query projection field without returning it by default', async () => {
    const result = await api.resources.authors.query({
      queryParams: {
        sort: ['sort_name']
      },
      format: 'jsonapi'
    })

    validateJsonApiStructure(result, true)
    assert.deepEqual(
      result.data.map((resource) => resource.id),
      testData.expectedAuthorOrder
    )
    result.data.forEach((resource) => {
      assert.equal(resource.attributes.sort_name, undefined)
    })
  })

  it('should reject query projection expressions that return plain SQL strings', async () => {
    const stringApi = await createProjectionDeclarationApi(knex, { declaration: 'plainString' })
    await stringApi.resources.string_projection_authors.post({ format: 'plain', returning: 'none', data: { first_name: 'Nina', last_name: 'Simone' } })

    await assert.rejects(
      () => stringApi.resources.string_projection_authors.query({
        queryParams: {},
        format: 'jsonapi'
      }),
      /Query field expressions must return knex raw, knex ref, or a knex query builder/
    )
  })

  it('should reject query projection names that conflict with relationship names', async () => {
    await assert.rejects(
      () => createProjectionDeclarationApi(knex, { declaration: 'relationshipConflict' }),
      /conflicts with an existing schema/
    )
  })

  it('should reject query projection names that conflict with computed fields injected by plugins', async () => {
    await assert.rejects(
      () => createProjectionDeclarationApi(knex, { declaration: 'labelConflict' }),
      /conflicts with an existing schema, computed, or relationship name/
    )
  })
})
