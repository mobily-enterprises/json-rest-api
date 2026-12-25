import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  cleanTables,
  countRecords,
  createJsonApiDocument,
  createRelationship,
  resourceIdentifier
} from './helpers/test-utils.js'
import { createBasicApi } from './fixtures/api-configs.js'
import { createTestDatabase } from './helpers/test-database.js'

let database
let knex

let api
let afterCommitFailureMethod = null
const rollbackEvents = []

describe('Post-commit hook failure semantics', () => {
  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    api = await createBasicApi(knex, {
      apiName: 'post-commit-hook-test',
      tablePrefix: 'post_commit'
    })

    await api.customize({
      hooks: {
        afterCommit: {
          functionName: 'post-commit-failure-test',
          handler: async ({ context }) => {
            if (context.method === afterCommitFailureMethod) {
              throw new Error(`afterCommit failed for ${context.method}`)
            }
          }
        },
        afterRollback: {
          functionName: 'post-commit-rollback-tracker',
          handler: async ({ context }) => {
            rollbackEvents.push(context.method)
          }
        }
      }
    })
  })

  after(async () => {
    await database?.close()
  })

  beforeEach(async () => {
    afterCommitFailureMethod = null
    rollbackEvents.length = 0

    await cleanTables(knex, [
      'post_commit_countries',
      'post_commit_publishers',
      'post_commit_authors',
      'post_commit_books',
      'post_commit_book_authors'
    ])
  })

  it('surfaces afterCommit errors without rolling back committed resource writes', async () => {
    afterCommitFailureMethod = 'post'

    await assert.rejects(
      api.resources.countries.post({
        document: createJsonApiDocument('countries', {
          name: 'Committed Country',
          code: 'CC'
        }),
        format: 'jsonapi'
      }),
      /afterCommit failed for post/
    )

    assert.equal(await countRecords(knex, 'post_commit_countries'), 1)
    assert.deepEqual(rollbackEvents, [])
  })

  it('surfaces afterCommit errors without rolling back committed relationship writes', async () => {
    const country = await api.resources.countries.post({
      document: createJsonApiDocument('countries', { name: 'USA', code: 'US' }),
      format: 'jsonapi'
    })
    const book = await api.resources.books.post({
      document: createJsonApiDocument(
        'books',
        { title: 'Committed Book' },
        { country: createRelationship(resourceIdentifier('countries', country.data.id)) }
      ),
      format: 'jsonapi'
    })
    const author = await api.resources.authors.post({
      document: createJsonApiDocument('authors', { name: 'Committed Author' }),
      format: 'jsonapi'
    })

    rollbackEvents.length = 0
    afterCommitFailureMethod = 'postRelationship'

    await assert.rejects(
      api.resources.books.postRelationship({
        id: book.data.id,
        relationshipName: 'authors',
        relationshipData: [resourceIdentifier('authors', author.data.id)]
      }),
      /afterCommit failed for postRelationship/
    )

    assert.equal(await countRecords(knex, 'post_commit_book_authors'), 1)
    assert.deepEqual(rollbackEvents, [])
  })
})
