import { describe, it, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { createJsonApiDocument } from './helpers/test-utils.js'
import { createAnyApiCountriesApi } from './fixtures/api-configs.js'

describe(`AnyAPI Knex Plugin - Basic Attributes (${databaseClient})`, () => {
  let database, knex, api

  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    api = await createAnyApiCountriesApi(knex)
  })

  after(async () => {
    try {
      await api?.release()
    } finally {
      try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
    }
  })

  beforeEach(async () => {
    await knex('any_records').delete()
  })

  const post = attributes => api.resources.countries.post({ document: createJsonApiDocument('countries', attributes), format: 'jsonapi' })

  it('creates and retrieves records', async () => {
    const result = await post({ name: 'Australia', code: 'AU' })

    assert.ok(result.data.id, 'should return new id')
    assert.equal(result.data.attributes.name, 'Australia')

    // The assertion is about persistence: the fields land in the first string slots.
    const stored = await knex('any_records').first()
    assert.equal(stored.logical_id, result.data.id)
    assert.equal(stored.string_1, 'Australia')
    assert.equal(stored.string_2, 'AU')

    const fetched = await api.resources.countries.get({ id: result.data.id, format: 'jsonapi' })
    assert.equal(fetched.data.attributes.name, 'Australia')
  })

  it('lists records', async () => {
    await post({ name: 'Canada', code: 'CA' })
    await post({ name: 'Brazil', code: 'BR' })

    const result = await api.resources.countries.query({ format: 'jsonapi' })
    assert.equal(result.data.length, 2)
    const names = result.data.map((entry) => entry.attributes.name).sort()
    assert.deepEqual(names, ['Brazil', 'Canada'])
  })

  it('release resolves to nothing and, with ownsKnex: false, leaves the Knex open', async () => {
    const borrower = await createAnyApiCountriesApi(knex, { pluginOptions: { ownsKnex: false } })
    assert.equal(await borrower.release(), undefined)
    await post({ name: 'Chile', code: 'CL' })
    assert.equal((await api.resources.countries.query({ format: 'jsonapi' })).data.length, 1)
  })
})
