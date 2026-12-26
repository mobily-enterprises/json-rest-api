import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fastify from 'fastify'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createSchemaEnrichmentApi } from './fixtures/api-configs.js'
import { refusalOf } from './helpers/test-utils.js'
import { RestApiValidationError } from '../lib/rest-api-errors.js'
import { storageMode } from './helpers/storage-mode.js'

// The field option `validator` (types/resource-schema.d.ts): a synchronous check that returns a message to refuse.
const fields = {
  code: {
    type: 'string',
    search: true,
    validator: (value, object) => /^[A-Z]{2}$/.test(value) && object.name !== value ? undefined : 'Code must be two capital letters other than the name'
  }
}
const document = (attributes, id) => ({ data: { type: 'items', ...(id ? { id } : {}), attributes } })

describe(`Field validator option (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createSchemaEnrichmentApi,
      tables: { items: 'schema_enrichment_items' },
      apiOptions: { fields }
    })
  })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })

  it('stores values the validator accepts and refuses the others with its message on post, put and patch', async () => {
    const items = fixture.api.resources.items
    const created = await items.post({ document: document({ name: 'One', code: 'AB' }), format: 'jsonapi', returning: 'full' })
    assert.equal(created.data.attributes.code, 'AB')
    const id = created.data.id
    for (const [method, params] of [
      ['post', { document: document({ name: 'Two', code: 'ab' }) }],
      ['put', { id, document: document({ name: 'One', code: 'abc' }, id) }],
      ['patch', { id, document: document({ name: 'CD', code: 'CD' }, id) }]
    ]) {
      await assert.rejects(items[method]({ ...params, format: 'jsonapi' }), error => {
        assert.deepEqual(refusalOf(error, RestApiValidationError).details.violations, [{
          field: 'data.attributes.code', rule: 'CUSTOM_VALIDATOR_FAILED', message: 'Code must be two capital letters other than the name'
        }])
        return true
      }, method)
    }
    const patched = await items.patch({ id, document: document({ code: 'XY' }, id), format: 'jsonapi', returning: 'full' })
    assert.equal(patched.data.attributes.code, 'XY')
    const found = await items.query({ queryParams: { filters: { code: 'XY' } }, format: 'jsonapi' })
    assert.deepEqual(found.data.map(record => record.id), [id])
    assert.equal(await fixture.count('items'), 1)
  })
})

describe(`Field validator option over Fastify (${storageMode.mode})`, () => {
  let fixture, app
  before(async () => {
    app = fastify()
    fixture = await createConformanceFixture({
      createApi: createSchemaEnrichmentApi,
      tables: { items: 'schema_enrichment_items' },
      apiOptions: { fields, app, connector: 'fastify' }
    })
    await app.ready()
  })
  beforeEach(async () => { await fixture.reset() })
  after(async () => {
    try { await app?.close() } finally { await fixture?.close() }
  })

  it('registers the write routes and answers the validator\'s refusal with 422', async () => {
    const send = attributes => app.inject({
      method: 'POST',
      url: '/api/items',
      payload: document(attributes),
      headers: { 'content-type': 'application/vnd.api+json' }
    })
    const refused = await send({ name: 'One', code: 'ab' })
    assert.equal(refused.statusCode, 422)
    assert.deepEqual(refused.json().errors.map(({ detail, source }) => ({ detail, source })), [
      { detail: 'Code must be two capital letters other than the name', source: { pointer: '/data/attributes/code' } }
    ])
    const created = await send({ name: 'One', code: 'AB' })
    assert.equal(created.statusCode, 201)
    assert.equal(created.json().data.attributes.code, 'AB')
    assert.equal(await fixture.count('items'), 1)
  })
})
