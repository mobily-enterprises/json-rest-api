import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createCamelCaseBelongsToApi, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { createConformanceFixture } from './fixtures/conformance.js'
import {
  createJsonApiDocument,
  createRelationship,
  resourceIdentifier,
  assertResourceRelationship
} from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'

let fixture
let api

describe(`Full JSON:API belongsTo linkage (${storageMode.mode})`, () => {
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createCamelCaseBelongsToApi,
      tables: { countries: 'camel_fk_countries', publishers: 'camel_fk_publishers' }
    })
    api = fixture.api
  })

  after(async () => {
    await fixture?.close()
  })

  beforeEach(async () => {
    await fixture.reset()
  })

  const createCountry = async () => {
    return api.resources.countries.post({
      document: createJsonApiDocument('countries', {
        name: 'United States'
      }),
      format: 'jsonapi'
    })
  }

  const createPublisher = async (countryId = null) => {
    return api.resources.publishers.post({
      document: createJsonApiDocument(
        'publishers',
        { name: 'Mapped Publisher' },
        {
          country: createRelationship(
            countryId == null ? null : resourceIdentifier('countries', countryId)
          )
        }
      ),
      format: 'jsonapi'
    })
  }

  it('emits belongsTo linkage on primary resources without include for single and collection responses', async () => {
    const country = await createCountry()
    const publisher = await createPublisher(country.data.id)

    assertResourceRelationship(
      publisher.data,
      'country',
      resourceIdentifier('countries', country.data.id)
    )
    assert.equal(Object.hasOwn(publisher.data.attributes, 'countryId'), false)

    const single = await api.resources.publishers.get({
      id: publisher.data.id,
      format: 'jsonapi'
    })

    assertResourceRelationship(
      single.data,
      'country',
      resourceIdentifier('countries', country.data.id)
    )
    assert.equal(Object.hasOwn(single.data.attributes, 'countryId'), false)

    const collection = await api.resources.publishers.query({
      format: 'jsonapi'
    })

    assert.equal(collection.data.length, 1)
    assertResourceRelationship(
      collection.data[0],
      'country',
      resourceIdentifier('countries', country.data.id)
    )
    assert.equal(Object.hasOwn(collection.data[0].attributes, 'countryId'), false)
  })

  it('keeps primary belongsTo linkage when include is requested and adds included resources', async () => {
    const country = await createCountry()
    const publisher = await createPublisher(country.data.id)

    const result = await api.resources.publishers.get({
      id: publisher.data.id,
      queryParams: {
        include: ['country']
      },
      format: 'jsonapi',
      returning: 'full'
    })

    assertResourceRelationship(
      result.data,
      'country',
      resourceIdentifier('countries', country.data.id)
    )
    assert.equal(Object.hasOwn(result.data.attributes, 'countryId'), false)
    assert.equal(result.included?.length, 1)
    assert.equal(result.included?.[0]?.type, 'countries')
    assert.equal(result.included?.[0]?.id, country.data.id)
  })

  it('emits explicit null belongsTo linkage without exposing the foreign key attribute', async () => {
    const country = await createCountry()
    const publisher = await createPublisher(country.data.id)

    const patched = await api.resources.publishers.patch({
      id: publisher.data.id,
      document: {
        data: {
          type: 'publishers',
          id: publisher.data.id,
          relationships: {
            country: { data: null }
          }
        }
      },
      format: 'jsonapi',
      returning: 'full'
    })

    assert.equal(patched.data.relationships?.country?.data, null)
    assert.equal(Object.hasOwn(patched.data.attributes, 'countryId'), false)

    const single = await api.resources.publishers.get({
      id: publisher.data.id,
      format: 'jsonapi'
    })

    assert.equal(single.data.relationships?.country?.data, null)
    assert.equal(Object.hasOwn(single.data.attributes, 'countryId'), false)
  })

  it('lists the mapped-column linkage of 5 and of 300 publishers in the same statements', async () => {
    const page = async size => {
      await fixture.reset()
      const ids = Array.from({ length: size }, (_, index) => String(index + 1))
      // Publisher i links country i, except every tenth, which links none.
      for (let offset = 0; offset < size; offset += 100) {
        const slice = ids.slice(offset, offset + 100)
        await seedStorageAdapterRecords(fixture.knex, api.resources.countries.vars.schemaInfo, slice.map(id => ({ id, name: `Country ${id}` })))
        await seedStorageAdapterRecords(fixture.knex, api.resources.publishers.vars.schemaInfo, slice.map(id => ({ id, name: `Publisher ${id}`, countryId: Number(id) % 10 ? Number(id) : null })))
      }
      const { result, statements, sql } = await fixture.measure(() => api.resources.publishers.query({ format: 'jsonapi', queryParams: { sort: ['id'], page: { size: 100 } } }))
      assert.equal(result.data.length, Math.min(size, 100))
      for (const row of result.data) {
        assert.deepEqual(row.relationships.country.data, Number(row.id) % 10 ? resourceIdentifier('countries', row.id) : null)
        assert.equal(Object.hasOwn(row.attributes, 'countryId'), false)
      }
      return { statements, sql }
    }
    const few = await page(5)
    const many = await page(300)
    assert.equal(many.statements, few.statements, `5 publishers: ${few.sql.join(' | ')}\n300 publishers: ${many.sql.join(' | ')}`)
  })
})
