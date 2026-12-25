import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import knexLib from 'knex'
import express from 'express'
import request from 'supertest'
import {

  cleanTables,
  createJsonApiDocument
} from './helpers/test-utils.js'
import { createBasicApi, createCorsBaseUrlApi } from './fixtures/api-configs.js'
import { CorsPlugin } from '../plugins/core/rest-api-cors-plugin.js'

function assertCorsVary (response) {
  assert.deepEqual(response.headers.vary.split(',').map(value => value.trim().toLowerCase()).sort(), ['accept', 'origin'])
}

// Create Knex instance for tests - always use SQLite in-memory
const knex = knexLib({
  client: 'better-sqlite3',
  connection: {
    filename: ':memory:'
  },
  useNullAsDefault: true
})

// API instance and Express app that persist across tests
let api
let app
let corsDefaults
// The policy the CORS plugin builds from its defaults and these options, set on the shared API.
const PLUGIN_DEFAULTS = {
  origin: '*',
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-HTTP-Method-Override', 'Accept', 'Origin'],
  exposedHeaders: ['X-Total-Count', 'X-Page-Count', 'Link', 'Location'],
  maxAge: 86400,
  optionsSuccessStatus: 204
}
const setCors = options => Object.assign(api.vars.cors, PLUGIN_DEFAULTS, options)

describe('CORS Plugin Tests', { timeout: 30000 }, () => {
  describe('CORS with baseUrl', () => {
    let baseUrlApi
    let baseUrlApp

    before(async () => {
      baseUrlApp = express()
      baseUrlApi = await createCorsBaseUrlApi(knex)

      await baseUrlApi.use(CorsPlugin, {
        origin: '*',
        credentials: true
      })

      baseUrlApi.http.express.mount(baseUrlApp)
    })

    it('should handle OPTIONS preflight with baseUrl', async () => {
      const response = await request(baseUrlApp)
        .options('/api/countries')
        .set('Origin', 'https://example.com')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'Content-Type')

      assert.equal(response.status, 204)
      assert.equal(response.headers['access-control-allow-origin'], 'https://example.com')
      assert.equal(response.headers['access-control-allow-credentials'], 'true')
    })

    it('should handle GET requests with baseUrl', async () => {
      const response = await request(baseUrlApp)
        .get('/api/countries')
        .set('Origin', 'https://example.com')
        .set('Accept', 'application/vnd.api+json')

      assert.equal(response.status, 200, response.text)
      assert.deepEqual(response.body.data, [])
      assert.equal(response.headers['access-control-allow-origin'], 'https://example.com')
      assert.equal(response.headers['access-control-allow-credentials'], 'true')
      assertCorsVary(response)
    })

    it('should handle wildcard OPTIONS route with baseUrl', async () => {
      // Test a non-existent endpoint to check if wildcard OPTIONS still works
      const response = await request(baseUrlApp)
        .options('/api/non-existent-endpoint')
        .set('Origin', 'https://example.com')
        .set('Access-Control-Request-Method', 'POST')

      assert.equal(response.status, 204)
      assert.equal(response.headers['access-control-allow-origin'], 'https://example.com')
    })
  })

  // IMPORTANT: before() runs ONCE for the entire test suite
  before(async () => {
    // Initialize API once with Express
    app = express()
    api = await createBasicApi(knex, {
      includeExpress: true,
      express: { app }
    })

    // Install CORS plugin
    await api.use(CorsPlugin, {

      origin: '*',
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Custom-Header'],
      exposedHeaders: ['X-Total-Count', 'X-Page-Count', 'Link'],
      maxAge: 86400
    }
    )

    // Mount the routes on the Express app
    api.http.express.mount(app)
    corsDefaults = { ...api.vars.cors }
  })

  // IMPORTANT: after() cleans up resources
  after(async () => {
    // Always destroy knex connection to allow tests to exit
    await knex.destroy()
  })

  // IMPORTANT: beforeEach() cleans data but does NOT recreate API
  beforeEach(async () => {
    // Each option test sets its policy on the one API; the plugin reads it at every request.
    Object.assign(api.vars.cors, corsDefaults)
    // Clean all tables - list ALL tables your tests use
    await cleanTables(knex, [
      'basic_countries',
      'basic_publishers',
      'basic_authors',
      'basic_books',
      'basic_book_authors'
    ])
  })

  it('builds its policy from the options it is installed with, and its defaults for the rest', () => {
    assert.deepEqual(corsDefaults, {
      origin: '*',
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Custom-Header'],
      exposedHeaders: ['X-Total-Count', 'X-Page-Count', 'Link'],
      maxAge: 86400,
      optionsSuccessStatus: 204
    })
  })

  describe('CORS Headers for Regular Requests', () => {
    it('should add CORS headers for GET requests', async () => {
      // Create test data
      const doc = createJsonApiDocument('countries', {
        name: 'Test Country',
        code: 'TC'
      })

      await api.resources.countries.post({
        document: doc,
        format: 'jsonapi'
      })

      // Make HTTP request with origin header
      const response = await request(app)
        .get('/api/countries')
        .set('Origin', 'https://example.com')
        .set('Accept', 'application/vnd.api+json')

      assert.equal(response.status, 200)
      // When credentials are true, the origin must be specific, not wildcard
      assert.equal(response.headers['access-control-allow-origin'], 'https://example.com')
      assert.equal(response.headers['access-control-allow-credentials'], 'true')
      assert.equal(response.headers['access-control-expose-headers'], 'X-Total-Count, X-Page-Count, Link')
      // Vary header should be set when specific origin is returned
      assertCorsVary(response)
    })

    it('should add CORS headers for POST requests', async () => {
      const doc = createJsonApiDocument('countries', {
        name: 'New Country',
        code: 'NC'
      })

      const response = await request(app)
        .post('/api/countries')
        .send(doc)
        .set('Origin', 'https://example.com')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Accept', 'application/vnd.api+json')

      assert.equal(response.status, 201)
      // When credentials are true, the origin must be specific, not wildcard
      assert.equal(response.headers['access-control-allow-origin'], 'https://example.com')
      assert.equal(response.headers['access-control-allow-credentials'], 'true')
      assert.equal(response.headers['access-control-expose-headers'], 'X-Total-Count, X-Page-Count, Link')
      // Vary header should be set when specific origin is returned
      assertCorsVary(response)
    })

    it('should handle requests without Origin header', async () => {
      // Same-origin request (no Origin header)
      const response = await request(app)
        .get('/api/countries')
        .set('Accept', 'application/vnd.api+json')

      assert.equal(response.status, 200)
      // Should not set CORS headers for same-origin requests
      assert.equal(response.headers['access-control-allow-origin'], undefined)
    })
  })

  describe('CORS Preflight Requests', () => {
    it('should handle OPTIONS preflight requests', async () => {
      const response = await request(app)
        .options('/api/countries')
        .set('Origin', 'https://example.com')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'Content-Type')

      assert.equal(response.status, 204)
      // When credentials are true, the origin must be specific, not wildcard
      assert.equal(response.headers['access-control-allow-origin'], 'https://example.com')
      assert.equal(response.headers['access-control-allow-credentials'], 'true')
      assert.equal(response.headers['access-control-allow-methods'], 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
      assertCorsVary(response)
      assert.equal(response.headers['access-control-allow-headers'], 'Content-Type, Authorization, X-Custom-Header')
      assert.equal(response.headers['access-control-max-age'], '86400')
      assert.equal(response.text, '') // Empty body
    })

    it('should handle preflight for custom headers', async () => {
      const response = await request(app)
        .options('/api/countries/1')
        .set('Origin', 'https://example.com')
        .set('Access-Control-Request-Method', 'PATCH')
        .set('Access-Control-Request-Headers', 'X-Custom-Header')

      assert.equal(response.status, 204)
      assert(response.headers['access-control-allow-headers'].includes('X-Custom-Header'))
      // An item route answers its preflight with the same policy as the collection.
      assert.equal(response.headers['access-control-allow-origin'], 'https://example.com')
      assert.equal(response.headers['access-control-allow-headers'], 'Content-Type, Authorization, X-Custom-Header')
      assert.equal(response.headers['access-control-allow-methods'], 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
    })
  })

  describe('CORS with Different HTTP Methods', () => {
    let testCountryId

    beforeEach(async () => {
      // Create test data for update/delete operations
      const doc = createJsonApiDocument('countries', {
        name: 'Update Test Country',
        code: 'UT'
      })

      const result = await api.resources.countries.post({
        document: doc,
        format: 'jsonapi'
      })

      testCountryId = result.data.id
    })

    it('should handle PATCH requests with CORS', async () => {
      const patchDoc = {
        data: {
          type: 'countries',
          id: String(testCountryId),
          attributes: {
            name: 'Updated Country Name'
          }
        }
      }

      const response = await request(app)
        .patch(`/api/countries/${testCountryId}`)
        .send(patchDoc)
        .set('Origin', 'https://example.com')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Accept', 'application/vnd.api+json')

      assert.equal(response.status, 200)
      // When credentials are true and origin is sent, specific origin is returned
      assert.equal(response.headers['access-control-allow-origin'], 'https://example.com')
      assertCorsVary(response)
    })

    it('should handle DELETE requests with CORS', async () => {
      const response = await request(app)
        .delete(`/api/countries/${testCountryId}`)
        .set('Origin', 'https://example.com')
        .set('Accept', 'application/vnd.api+json')

      assert.equal(response.status, 204)
      // When credentials are true and origin is sent, specific origin is returned
      assert.equal(response.headers['access-control-allow-origin'], 'https://example.com')
      assertCorsVary(response)
    })

    it('should handle PUT requests with CORS', async () => {
      const putDoc = {
        data: {
          type: 'countries',
          id: testCountryId,
          attributes: {
            name: 'Completely Replaced Country',
            code: 'RC'
          }
        }
      }

      const response = await request(app)
        .put(`/api/countries/${testCountryId}`)
        .set('Origin', 'https://example.com')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .send(putDoc)

      assert.equal(response.status, 200)
      assert.equal(response.headers['access-control-allow-origin'], 'https://example.com')
      assert.equal(response.headers['access-control-allow-credentials'], 'true')
      assertCorsVary(response)
      assert.equal(response.headers['access-control-expose-headers'], 'X-Total-Count, X-Page-Count, Link')
    })
  })

  describe('CORS Error Handling', () => {
    it('should handle lowercase HTTP methods', async () => {
      // Some clients might send lowercase methods
      const response = await request(app)
        .options('/api/countries')
        .set('Origin', 'https://example.com')
        .set('Access-Control-Request-Method', 'post') // lowercase

      assert.equal(response.status, 204)
      // When credentials are true and origin is sent, specific origin is returned
      assert.equal(response.headers['access-control-allow-origin'], 'https://example.com')
      assertCorsVary(response)
    })
  })

  describe('CORS Integration with REST API', () => {
    it('should handle CORS for error responses', async () => {
      // Try to get non-existent resource
      const response = await request(app)
        .get('/api/countries/999999')
        .set('Origin', 'https://example.com')
        .set('Accept', 'application/vnd.api+json')

      assert.equal(response.status, 404)
      // CORS headers should still be set for error responses
      assert.equal(response.headers['access-control-allow-origin'], 'https://example.com')
      assert.equal(response.headers['access-control-allow-credentials'], 'true')
      assertCorsVary(response)
    })

    it('should handle CORS for validation errors', async () => {
      // Send invalid data
      const invalidDoc = createJsonApiDocument('countries', {
        // Missing required 'name' field
        code: 'XX'
      })

      const response = await request(app)
        .post('/api/countries')
        .send(invalidDoc)
        .set('Origin', 'https://example.com')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Accept', 'application/vnd.api+json')

      assert.equal(response.status, 422)
      // CORS headers should be set for validation errors
      assert.equal(response.headers['access-control-allow-origin'], 'https://example.com')
      assertCorsVary(response)
    })
  })

  describe('CORS Configuration Options', () => {
    it('should respect custom exposed headers configuration', async () => {
      setCors({
        origin: '*',
        credentials: false,
        exposedHeaders: ['X-Custom-Header', 'X-Rate-Limit', 'X-Request-Id']
      })

      const response = await request(app)
        .get('/api/countries')
        .set('Origin', 'https://example.com')
        .set('Accept', 'application/vnd.api+json')

      assert.equal(response.status, 200)
      assert.equal(response.headers['access-control-expose-headers'], 'X-Custom-Header, X-Rate-Limit, X-Request-Id')
    })

    it('should respect custom allowed methods configuration', async () => {
      setCors({
        origin: '*',
        credentials: false,
        methods: ['GET', 'POST'] // Only allow GET and POST
      })

      const response = await request(app)
        .options('/api/countries')
        .set('Origin', 'https://example.com')
        .set('Access-Control-Request-Method', 'DELETE')

      assert.equal(response.status, 204)
      assert.equal(response.headers['access-control-allow-methods'], 'GET, POST')
    })

    it('should handle credentials false configuration', async () => {
      setCors({
        origin: '*',
        credentials: false
      })

      const response = await request(app)
        .get('/api/countries')
        .set('Origin', 'https://example.com')
        .set('Accept', 'application/vnd.api+json')

      assert.equal(response.status, 200)
      assert.equal(response.headers['access-control-allow-origin'], '*')
      assert.equal(response.headers['access-control-allow-credentials'], undefined)
      // Wildcard CORS does not vary on Origin; JSON:API still varies on Accept.
      assert.equal(response.headers['vary'], 'Accept')
    })

    it('should handle custom allowed headers configuration', async () => {
      setCors({
        origin: 'https://app.example.com',
        credentials: true,
        allowedHeaders: ['Content-Type', 'X-API-Key', 'X-Session-Token']
      })

      const response = await request(app)
        .options('/api/countries')
        .set('Origin', 'https://app.example.com')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'X-API-Key, X-Session-Token')

      assert.equal(response.status, 204)
      assert.equal(response.headers['access-control-allow-headers'], 'Content-Type, X-API-Key, X-Session-Token')
    })
  })

  describe('CORS Edge Cases', () => {
    it('should handle requests with no exposed headers configured', async () => {
      setCors({
        origin: '*',
        credentials: false,
        exposedHeaders: [] // Empty array
      })

      const response = await request(app)
        .get('/api/countries')
        .set('Origin', 'https://example.com')
        .set('Accept', 'application/vnd.api+json')

      assert.equal(response.status, 200)
      // Should not set exposed headers when array is empty
      assert.equal(response.headers['access-control-expose-headers'], undefined)
    })

    it('should handle optionsSuccessStatus configuration', async () => {
      setCors({
        origin: '*',
        credentials: false,
        optionsSuccessStatus: 200 // Use 200 instead of 204
      })

      const response = await request(app)
        .options('/api/countries')
        .set('Origin', 'https://example.com')
        .set('Access-Control-Request-Method', 'GET')

      assert.equal(response.status, 200)
      assert.equal(response.headers['access-control-allow-origin'], '*')
    })
  })
})
