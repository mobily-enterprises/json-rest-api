import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fastify from 'fastify'
import { createFastifySchemaApi } from './fixtures/api-configs.js'
import { getRequestContracts } from '../plugins/core/lib/querying-writing/request-contracts.js'
import { createTestDatabase } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { countRecords } from './helpers/test-utils.js'
import { RestApiResourceError } from '../lib/rest-api-errors.js'

function resolveSchemaNode (rootSchema, schemaNode) {
  if (!schemaNode || !Array.isArray(schemaNode.allOf) || schemaNode.allOf.length !== 1) {
    return schemaNode
  }

  const ref = schemaNode.allOf[0]?.$ref || ''
  if (!ref.startsWith('#/definitions/')) {
    return schemaNode
  }

  const definitionName = ref.slice('#/definitions/'.length)
  return rootSchema?.definitions?.[definitionName] || schemaNode
}

describe('Fastify Plugin', () => {
  let api
  let app
  const routes = []
  const findFastifyRoute = (method, url) => routes.find(route => route.method === method && route.url === url)

  before(async () => {
    app = fastify()
    app.addHook('onRoute', route => { routes.push(route) })
    api = await createFastifySchemaApi(app)
    await app.ready()
  })
  after(async () => { await app?.close() })

  it('registers Fastify write routes with the JSON:API body schema', () => {
    const postRoute = findFastifyRoute('POST', '/api/articles')
    const putRoute = findFastifyRoute('PUT', '/api/articles/:id')
    const patchRoute = findFastifyRoute('PATCH', '/api/articles/:id')
    const getRoute = findFastifyRoute('GET', '/api/articles/:id')
    const postRelationshipRoute = findFastifyRoute('POST', '/api/articles/:id/relationships/:relationshipName')
    const patchRelationshipRoute = findFastifyRoute('PATCH', '/api/articles/:id/relationships/:relationshipName')
    const deleteRelationshipRoute = findFastifyRoute('DELETE', '/api/articles/:id/relationships/:relationshipName')
    const relationshipContracts = getRequestContracts({
      scopeName: 'articles',
      schemaInfo: api.resources.articles.vars.schemaInfo,
      includeDepthLimit: api.resources.articles.vars.includeDepthLimit,
      sortableFields: api.resources.articles.vars.sortableFields
    })

    assert.ok(postRoute?.schema?.body, 'POST route should have a body schema')
    assert.ok(putRoute?.schema?.body, 'PUT route should have a body schema')
    assert.ok(patchRoute?.schema?.body, 'PATCH route should have a body schema')
    assert.equal(getRoute?.schema, undefined, 'GET route should not have a body schema')
    assert.ok(postRelationshipRoute?.schema?.body, 'POST relationship route should have a body schema')
    assert.ok(patchRelationshipRoute?.schema?.body, 'PATCH relationship route should have a body schema')
    assert.ok(deleteRelationshipRoute?.schema?.body, 'DELETE relationship route should have a body schema')

    const postDataSchema = resolveSchemaNode(postRoute.schema.body, postRoute.schema.body.properties.data)
    const postAttributes = postDataSchema.properties.attributes

    assert.deepEqual(postDataSchema.required, ['type'])
    assert.equal(postAttributes.properties.title.type, 'string')
    assert.equal(postAttributes.properties.author_id, undefined, 'belongsTo foreign key should not be accepted in attributes')
    assert.equal(postAttributes.properties.internal_summary, undefined, 'computed fields should not be accepted in attributes')
    assert.equal(postAttributes.properties.id, undefined, 'resource ids should not appear in attributes')
    const postRelationships = resolveSchemaNode(postRoute.schema.body, postDataSchema.properties.relationships)
    assert.ok(postRelationships.properties.author, 'declared belongsTo relationships should be represented in the transport schema')

    const putDataSchema = resolveSchemaNode(putRoute.schema.body, putRoute.schema.body.properties.data)
    assert.ok(putDataSchema.required.includes('id'), 'PUT body schema should require data.id')

    const patchDataSchemaNode = patchRoute.schema.body.properties.data
    assert.ok(Array.isArray(patchDataSchemaNode.anyOf), 'PATCH body schema should require at least one writable section')
    assert.deepEqual(patchDataSchemaNode.anyOf, [
      { required: ['attributes'] },
      { required: ['relationships'] }
    ])

    assert.equal(postRelationshipRoute.schema.body.properties.data.type, 'array')
    assert.ok(Array.isArray(patchRelationshipRoute.schema.body.properties.data.anyOf))
    assert.equal(deleteRelationshipRoute.schema.body.properties.data.type, 'array')
    assert.deepEqual(
      postRelationshipRoute.schema.body,
      relationshipContracts.postRelationship.schema.toJsonSchema({
        mode: relationshipContracts.postRelationship.mode,
        additionalProperties: false
      })
    )
    assert.deepEqual(
      patchRelationshipRoute.schema.body,
      relationshipContracts.patchRelationship.schema.toJsonSchema({
        mode: relationshipContracts.patchRelationship.mode,
        additionalProperties: false
      })
    )
    assert.deepEqual(
      deleteRelationshipRoute.schema.body,
      relationshipContracts.deleteRelationship.schema.toJsonSchema({
        mode: relationshipContracts.deleteRelationship.mode,
        additionalProperties: false
      })
    )
  })

  it('parses both JSON media types and rejects unsupported write content types', async () => {
    for (const contentType of ['application/json', 'application/vnd.api+json']) {
      const response = await app.inject({ method: 'POST', url: '/api/custom-endpoint', payload: { ok: true }, headers: { 'content-type': contentType } })
      assert.equal(response.statusCode, 201)
      assert.deepEqual(response.json(), { echo: { ok: true } })
    }
    for (const contentType of ['text/plain', 'multipart/form-data; boundary=test']) {
      const response = await app.inject({ method: 'POST', url: '/api/articles', payload: 'unsupported', headers: { 'content-type': contentType } })
      assert.equal(response.statusCode, 415)
      assert.equal(response.headers['content-type'], 'application/vnd.api+json')
      assert.equal(response.json().errors[0].title, 'Unsupported Media Type')
    }
  })

  it('leaves custom routes unschematized when they do not provide route metadata', async () => {
    const customRoute = findFastifyRoute('POST', '/api/custom-endpoint')
    assert.ok(customRoute)
    assert.equal(customRoute.schema, undefined)
  })
})

// The transport schema above leaves these attributes out; the check that refuses them runs in the write itself.
describe(`Fastify write refusals with storage (${storageMode.mode})`, () => {
  let database, app
  before(async () => {
    database = await createTestDatabase()
    app = fastify()
    const api = await createFastifySchemaApi(app, { knex: database.knex })
    await api.customize({
      hooks: {
        // Stands for a permission decision the resource method takes before it validates the document.
        beforeProcessing: {
          functionName: 'refuse-marked-writes',
          handler: ({ context }) => {
            if (context.request?.headers?.['x-refuse-write'] === 'yes') {
              throw new RestApiResourceError('Write refused', { subtype: 'forbidden', resourceType: 'articles' })
            }
          }
        }
      }
    })
    await app.ready()
  })
  after(async () => {
    try { await app?.close() } finally {
      try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
    }
  })

  it('refuses a foreign key, a computed field and an id sent in attributes, writing nothing', async () => {
    const answers = []
    for (const [field, value] of [['author_id', '1'], ['internal_summary', 'x'], ['id', '9']]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/articles',
        payload: { data: { type: 'articles', attributes: { title: 't', [field]: value } } },
        headers: { 'content-type': 'application/vnd.api+json' }
      })
      answers.push([field, response.statusCode, response.json().errors?.map(error => error.source?.pointer)])
    }
    assert.deepEqual(answers, [
      ['author_id', 422, ['/data/attributes/author_id']],
      ['internal_summary', 422, ['/data/attributes/internal_summary']],
      ['id', 422, ['/data/attributes/id']]
    ])
    assert.equal(await countRecords(database.knex, 'fastify_articles'), 0)
  })

  it('answers the resource method\'s refusal, not field errors, for a write it refuses', async () => {
    const answers = []
    for (const [method, url, payload] of [
      ['POST', '/api/articles', { data: { type: 'articles', attributes: { nope: 1, author_id: '1' } } }],
      ['PATCH', '/api/articles/1', { data: { type: 'articles', id: '1', attributes: { title: 7 } } }],
      ['PUT', '/api/articles/1', { data: { type: 'articles' } }]
    ]) {
      const response = await app.inject({ method, url, payload, headers: { 'content-type': 'application/vnd.api+json', 'x-refuse-write': 'yes' } })
      answers.push([method, response.statusCode, response.json().errors.map(error => error.source?.pointer ?? null)])
    }
    assert.deepEqual(answers, [['POST', 403, [null]], ['PATCH', 403, [null]], ['PUT', 403, [null]]])
    assert.equal(await countRecords(database.knex, 'fastify_articles'), 0)
  })
})
