import { describe, it, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import knexLib from 'knex'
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
    api = await createProjectedFieldsApi(knex, { logger: { warn: (...args) => warnings.push(args) } })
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

  it('should return query projection fields by default and ignore query projection input on writes', async () => {
    const created = await api.resources.authors.post({
      document: createJsonApiDocument('authors', {
        first_name: 'Nina',
        last_name: 'Simone',
        full_name: 'Injected Value'
      }),
      format: 'jsonapi'
    })

    validateJsonApiStructure(created)
    assert.equal(created.data.attributes.first_name, 'Nina')
    assert.equal(created.data.attributes.last_name, 'Simone')
    assert.equal(created.data.attributes.full_name, 'Nina Simone')

    const fetched = await api.resources.authors.get({
      id: created.data.id,
      format: 'jsonapi'
    })

    validateJsonApiStructure(fetched)
    assert.equal(fetched.data.attributes.full_name, 'Nina Simone')
  })

  it('drops query-field input from every row of postMany and patchMany', async () => {
    const authors = api.resources.authors
    const projectionWarnings = () => warnings.filter(([message]) => message === 'Query projection input fields ignored')
    warnings.length = 0
    const created = await authors.postMany({
      data: [
        { first_name: 'Ada', last_name: 'Lovelace', full_name: 'Injected One' },
        { first_name: 'Alan', last_name: 'Turing', full_name: 'Injected Two', sort_name: 'Injected' }
      ],
      format: 'plain',
      returning: 'full'
    })
    assert.deepEqual(created.data.map(row => row.full_name), ['Ada Lovelace', 'Alan Turing'])
    // One warning per write, naming every field stripped and how many rows carried one.
    assert.deepEqual(projectionWarnings().map(([, details]) => [details.operation, details.rows, details.fields]), [['postMany', 2, ['full_name', 'sort_name']]])

    warnings.length = 0
    const [ada, alan] = created.data
    await authors.patchMany({
      data: [{ id: ada.id, last_name: 'Byron', full_name: 'Injected Three' }, { id: alan.id, first_name: 'Alan M.', full_name: 'Injected Four' }],
      returning: 'minimal'
    })
    assert.deepEqual(projectionWarnings().map(([, details]) => [details.operation, details.rows, details.fields]), [['patchMany', 2, ['full_name']]])
    assert.equal((await authors.get({ id: ada.id, format: 'plain' })).full_name, 'Ada Byron')
    assert.equal((await authors.get({ id: alan.id, format: 'plain' })).full_name, 'Alan M. Turing')
  })

  it('warns once per many-row write, at 3 and 300 rows that carry a query field', async () => {
    const authors = api.resources.authors
    const projectionWarnings = () => warnings.filter(([message]) => message === 'Query projection input fields ignored')
    const counts = {}
    for (const size of [3, 300]) {
      warnings.length = 0
      // One more row that carries none: `rows` counts only the rows that carried one.
      const created = await authors.postMany({
        data: [...Array.from({ length: size }, (_, index) => ({ first_name: `First ${index}`, last_name: 'Last', full_name: 'Injected' })), { first_name: 'Plain', last_name: 'Last' }],
        returning: 'minimal'
      })
      await authors.patchMany({ data: created.data.map(({ id }, index) => ({ id, last_name: 'Other', ...(index < size ? { full_name: 'Injected' } : {}) })) })
      counts[size] = projectionWarnings().map(([, details]) => [details.operation, details.rows])
    }
    assert.deepEqual(counts, { 3: [['postMany', 3], ['patchMany', 3]], 300: [['postMany', 300], ['patchMany', 300]] })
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
