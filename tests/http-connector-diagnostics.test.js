import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createConnectorParityApi, createSchemaEnrichmentApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { databaseClient, useRefusalDatabase } from './helpers/test-database.js'
import { connectorClient, createConnectorApp } from './helpers/http.js'
import { RestApiValidationError } from '../lib/rest-api-errors.js'

for (const connector of ['express', 'fastify']) {
  describe(`HTTP diagnostic route metadata ${connector} (${storageMode.mode})`, () => {
    let fixture, app, connectorApp
    const logs = []
    before(async () => {
      connectorApp = await createConnectorApp(connector)
      app = connectorApp.app
      // Each entry keeps the level it was written at.
      const capture = level => (...args) => logs.push(Object.assign(args, { level }))
      fixture = await createConformanceFixture({
        createApi: createConnectorParityApi,
        tables: { countries: 'connector_countries', cities: 'connector_cities' },
        apiOptions: { app, connector, logging: { logger: Object.fromEntries(['log', 'info', 'warn', 'error'].map(level => [level, capture(level)])) } }
      })
    })
    beforeEach(async () => { await fixture.reset(); logs.length = 0 })
    after(async () => { await connectorApp?.close(); await fixture?.close() })

    it('logs the route template without request IDs or query strings', async () => {
      const url = '/api/countries/987654321?private_note=PRIVATE_URL_VALUE'
      const response = await connectorClient(app, connector).send('GET', url, { headers: { accept: 'application/vnd.api+json' } })
      assert.equal(response.status, 404)
      const entry = logs.find(args => /HTTP request error|Fastify request error/.test(args[0]))
      // A refusal the client can correct is logged at info.
      assert.equal(entry?.level, 'info')
      const diagnostic = entry[1]
      assert.equal(diagnostic.url, undefined)
      assert.match(diagnostic.path, /countries\/:id$/)
      assert.ok(!diagnostic.path.includes('987654321'))
      assert.ok(!diagnostic.path.includes('PRIVATE_URL_VALUE'))
      assert.equal(diagnostic.method, 'GET')
      assert.equal(diagnostic.phase, 'httpError')
      assert.equal(diagnostic.scopeName, 'countries')
      assert.equal(diagnostic.backend, fixture.knex.client.config.client)
      assert.equal(diagnostic.transactionOutcome, 'none')
    })

    it('answers and logs a duplicate key on an undeclared index as a conflict, without the stored values', { skip: storageMode.isAnyApi() && 'needs table storage' }, async () => {
      const name = 'Private Duplicate Name'
      const body = JSON.stringify({ data: { type: 'countries', attributes: { name, code: 'PD' } } })
      const headers = { accept: 'application/vnd.api+json', 'content-type': 'application/vnd.api+json' }
      const post = () => connectorClient(app, connector).send('POST', '/api/countries', { body, headers })
      await fixture.knex.schema.alterTable('connector_countries', table => table.unique(['name'], { indexName: 'connector_countries_name_once' }))
      try {
        assert.ok([201, 204].includes((await post()).status))
        const response = await post()
        const { text } = response
        assert.equal(response.status, 409, text)
        assert.equal(JSON.parse(text).errors[0].detail, 'A unique field of countries already holds this value in another record')
        const logged = JSON.stringify(logs)
        for (const output of [text, logged]) assert.ok(!output.includes(name), output)
        const entry = logs.find(args => /HTTP request error|Fastify request error/.test(args[0]))
        assert.equal(entry?.level, 'info')
        assert.match(JSON.stringify(entry[1].error), /REST_API_UNIQUE_VIOLATION/)
      } finally {
        await fixture.knex.schema.alterTable('connector_countries', table => table.dropUnique(['name'], 'connector_countries_name_once'))
      }
    })
  })
}

for (const connector of ['express', 'fastify']) {
  describe(`HTTP diagnostic sink failures ${connector} (${storageMode.mode})`, () => {
    let fixture, app, connectorApp, sinkMode, responseContext, rejectWrite, rejectRead, readFailure
    const sinkFailure = new Error('Diagnostic sink failed')
    const writeFailure = new RestApiValidationError('Original write rejection', {
      violations: [{ field: 'data.attributes.name', message: 'Original name rejection' }]
    })
    const httpDiagnostics = []
    before(async () => {
      connectorApp = await createConnectorApp(connector)
      app = connectorApp.app
      const capture = (...args) => {
        if (!/HTTP request error|Fastify request error/.test(args[0])) return
        httpDiagnostics.push(args)
        if (sinkMode === 'throw') throw sinkFailure
        if (sinkMode === 'reject') return Promise.reject(sinkFailure)
      }
      fixture = await createConformanceFixture({
        createApi: createSchemaEnrichmentApi,
        tables: { items: 'schema_enrichment_items' },
        apiOptions: {
          app,
          connector,
          logging: { logger: { info: capture, error: capture } },
          hooks: {
            beforeDataCall: { handler: () => { if (rejectWrite) throw writeFailure } },
            beforeDataGet: { handler: () => { if (rejectRead) throw readFailure } },
            'transport:response': { handler: ({ context }) => { responseContext = context } }
          }
        }
      })
    })
    beforeEach(async () => {
      await fixture.reset()
      sinkMode = undefined
      responseContext = undefined
      rejectWrite = true
      rejectRead = false
      readFailure = undefined
      httpDiagnostics.length = 0
    })
    after(async () => { await connectorApp?.close(); await fixture?.close() })

    for (const failureMode of ['throw', 'reject']) {
      for (const method of ['GET', 'POST']) {
        it(`preserves the original ${method} response when the diagnostic writer can ${failureMode}`, async () => {
          sinkMode = failureMode
          const url = method === 'GET' ? '/api/items/987654321' : '/api/items'
          const headers = { accept: 'application/vnd.api+json', 'content-type': 'application/vnd.api+json' }
          const body = { data: { type: 'items', attributes: { name: 'Attempted write' } } }
          const response = await connectorClient(app, connector, { timeout: { response: 1500, deadline: 3000 } })
            .send(method, url, { headers, ...(method === 'POST' ? { body } : {}) })
          const payload = response.body
          assert.equal(response.status, method === 'GET' ? 404 : 422, JSON.stringify(payload))
          assert.equal(response.headers['content-type'], 'application/vnd.api+json')
          assert.equal(httpDiagnostics.length, 1)
          assert.deepEqual(responseContext.cleanupErrors.filter(entry => entry.during === 'httpError'), [
            { phase: 'logging', during: 'httpError', error: sinkFailure }
          ])
          if (method === 'POST') {
            assert.equal(payload.errors[0].detail, 'Original name rejection')
            assert.equal(payload.errors[0].meta.transactionOutcome, 'rolledBack')
            assert.equal(responseContext.error, writeFailure)
            assert.equal(await fixture.count('items'), 0)
          } else {
            assert.equal(payload.errors[0].title, 'Not Found')
          }
        })
      }
    }

    for (const failure of [null, undefined]) {
      it(`returns JSON:API 500 for a ${failure} GET rejection when diagnostics also reject`, async () => {
        rejectWrite = false
        const item = await fixture.seed('items', { name: 'Existing' })
        rejectRead = true
        readFailure = failure
        sinkMode = 'reject'
        const url = `/api/items/${item.id}`
        const response = await connectorClient(app, connector, { timeout: { response: 1500, deadline: 3000 } })
          .send('GET', url, { headers: { accept: 'application/vnd.api+json' } })
        const payload = response.body
        assert.equal(response.status, 500)
        assert.equal(response.headers['content-type'], 'application/vnd.api+json')
        assert.equal(payload.errors[0].title, 'Internal Server Error')
        assert.ok(!JSON.stringify(payload).includes('Cannot read properties'))
        assert.equal(httpDiagnostics.length, 1)
        assert.deepEqual(responseContext.cleanupErrors, [{ phase: 'logging', during: 'httpError', error: sinkFailure }])
        assert.equal(await fixture.count('items'), 1)
      })
    }
  })
}

describe(`Express route registration diagnostics (${storageMode.mode})`, () => {
  // Each registration is refused, so the nine share one database.
  const database = useRefusalDatabase()
  const unreadable = new Error('Original registration failure')
  Object.defineProperty(unreadable, 'message', { get () { throw new Error('Message inspection failed') } })
  Object.defineProperty(unreadable, 'stack', { get () { throw new Error('Stack inspection failed') } })
  for (const [label, routeFailure] of [['null', null], ['undefined', undefined], ['unreadable error', unreadable]]) {
    for (const sinkMode of ['working', 'throw', 'reject']) {
      it(`retains ${label} when the route-registration diagnostic writer is ${sinkMode}`, async () => {
        const router = express.Router()
        router.get = () => { throw routeFailure }
        let writes = 0
        let diagnostic
        await assert.rejects(createSchemaEnrichmentApi(database.knex, {
          app: express(),
          connector: 'express',
          connectorOptions: { router },
          logging: {
            logger: {
              error: (message, metadata) => {
                writes++
                diagnostic = metadata
                if (sinkMode === 'throw') throw new Error('Registration diagnostic failed')
                if (sinkMode === 'reject') return Promise.reject(new Error('Registration diagnostic failed'))
              }
            }
          }
        }), failure => failure === routeFailure)
        assert.equal(writes, 1)
        assert.equal(diagnostic.phase, 'routeRegistration')
        assert.equal(diagnostic.method.toUpperCase(), 'GET')
        assert.equal(diagnostic.scopeName, 'items')
        assert.equal(diagnostic.backend, databaseClient)
        assert.equal(diagnostic.transactionOutcome, 'none')
      })
    }
  }
})

for (const connector of ['express', 'fastify']) {
  describe(`HTTP diagnostic route metadata ${connector}: field redaction (${storageMode.mode})`, () => {
    let fixture, app, connectorApp
    const logs = []
    before(async () => {
      connectorApp = await createConnectorApp(connector)
      app = connectorApp.app
      const capture = (...args) => logs.push(args)
      fixture = await createConformanceFixture({
        createApi: createSchemaEnrichmentApi,
        tables: { items: 'schema_enrichment_items' },
        apiOptions: {
          app,
          connector,
          fields: { accessKey: { type: 'string', hidden: true } },
          logging: { level: 'error', format: 'pretty', logger: { log: capture, warn: capture, error: capture } },
          hooks: {
            beforeDataCall: {
              functionName: 'reject-sensitive-write',
              handler: () => {
                const error = new Error('Deliberate write rejection')
                error.details = { accessKey: 'PRIVATE_NESTED_DIAGNOSTIC' }
                throw error
              }
            }
          }
        }
      })
    })
    beforeEach(async () => { await fixture.reset(); logs.length = 0 })
    after(async () => { await connectorApp?.close(); await fixture?.close() })
    it('redacts structured hidden error details in the connector event', async () => {
      const body = { data: { type: 'items', attributes: { name: 'Visible', accessKey: 'PRIVATE_INPUT_DIAGNOSTIC' } } }
      const response = await connectorClient(app, connector).send('POST', '/api/items', { body, headers: { 'content-type': 'application/vnd.api+json' } })
      assert.equal(response.status, 500)
      const diagnostic = logs.find(args => /HTTP request error|Fastify request error/.test(args[0]))
      assert.ok(diagnostic)
      assert.equal(diagnostic[1].scopeName, 'items')
      assert.equal(diagnostic[1].phase, 'httpError')
      assert.equal(diagnostic[1].backend, fixture.knex.client.config.client)
      assert.equal(diagnostic[1].transactionOutcome, 'rolledBack')
      assert.ok(!JSON.stringify(diagnostic).includes('PRIVATE_NESTED_DIAGNOSTIC'))
      // Neither the hidden value sent nor the one in the error reaches any log line or the answer.
      for (const output of [JSON.stringify(logs), response.text]) {
        for (const secret of ['PRIVATE_INPUT_DIAGNOSTIC', 'PRIVATE_NESTED_DIAGNOSTIC']) assert.ok(!output.includes(secret), `${secret} in ${output}`)
      }
      assert.equal(await fixture.count('items'), 0)
    })
  })
}
