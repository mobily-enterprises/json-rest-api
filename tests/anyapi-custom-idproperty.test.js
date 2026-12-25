import { describe, it, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { createAnyApiCustomIdApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import {
  createJsonApiDocument,
  createRelationship,
  resourceIdentifier,
} from './helpers/test-utils.js'

// The fixture always uses canonical storage, so the file runs once, in the AnyAPI invocation.

describe(`AnyAPI custom idProperty (${databaseClient})`, storageMode.only('anyapi', 'canonical-storage fixture'), () => {
  let database, knex, api

  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    api = await createAnyApiCustomIdApi(knex)
  })

  after(async () => {
    try {
      await api?.release()
    } finally {
      try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
    }
  })

  beforeEach(async () => {
    await knex('any_links').delete()
    await knex('any_records').delete()
  })

  it('uses logical ids for post, get, query, sparse fields, cursors, and includes', async () => {
    const owner = await api.resources.owners.post({
      document: createJsonApiDocument('owners', { name: 'Owner One' }),
      format: 'jsonapi',
    })

    const itemInputs = [
      { code: 'A001', name: 'Apple', category: 'Fruit' },
      { code: 'A002', name: 'Apricot', category: 'Fruit' },
      { code: 'B001', name: 'Broccoli', category: 'Vegetable' },
      { code: 'C001', name: 'Carrot', category: 'Vegetable' },
    ]

    const createdItems = []
    for (const item of itemInputs) {
      const created = await api.resources.items.post({
        document: createJsonApiDocument(
          'items',
          item,
          { owner: createRelationship(resourceIdentifier('owners', owner.data.id)) }
        ),
        format: 'jsonapi',
      })
      createdItems.push(created)
    }

    const fetched = await api.resources.items.get({
      id: createdItems[0].data.id,
      queryParams: {
        include: ['owner'],
        fields: {
          items: 'item_id,code,name,category',
          owners: 'owner_id,name',
        },
      },
      format: 'jsonapi',
    })

    assert.equal(fetched.data.id, createdItems[0].data.id)
    assert.equal(fetched.data.attributes.code, 'A001')
    assert.equal(fetched.data.attributes.name, 'Apple')
    assert.equal(fetched.data.attributes.item_id, undefined)
    assert.equal(fetched.included?.[0]?.type, 'owners')
    assert.equal(fetched.included?.[0]?.id, owner.data.id)
    assert.equal(fetched.included?.[0]?.attributes.owner_id, undefined)

    const firstPage = await api.resources.items.query({
      queryParams: {
        include: ['owner'],
        fields: {
          items: 'item_id,code,name,category',
          owners: 'owner_id,name',
        },
        sort: ['category', 'name'],
        page: { size: 2 },
      },
      format: 'jsonapi',
    })

    assert.deepEqual(firstPage.data.map((item) => item.attributes.name), ['Apple', 'Apricot'])
    assert(firstPage.meta.pagination.cursor.next, 'first page should include a next cursor')
    assert(firstPage.data.every((item) => item.attributes.item_id === undefined))
    assert(firstPage.included?.some((entry) => entry.type === 'owners' && entry.id === owner.data.id))

    const secondPage = await api.resources.items.query({
      queryParams: {
        include: ['owner'],
        fields: {
          items: 'item_id,code,name,category',
          owners: 'owner_id,name',
        },
        sort: ['category', 'name'],
        page: {
          size: 2,
          after: firstPage.meta.pagination.cursor.next,
        },
      },
      format: 'jsonapi',
    })

    assert.deepEqual(secondPage.data.map((item) => item.id), [createdItems[2].data.id, createdItems[3].data.id])
    assert.deepEqual(secondPage.data.map((item) => item.attributes.name), ['Broccoli', 'Carrot'])
  })
})
