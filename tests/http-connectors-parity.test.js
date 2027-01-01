import { describe, it, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import request from 'supertest'
import knexLib from 'knex'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createConnectorParityApi, createIdConformanceApi, createRouteDispatchApi } from './fixtures/api-configs.js'
import { causesOf, cleanTables, createJsonApiDocument, validateJsonApiStructure } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { CorsPlugin } from '../plugins/core/rest-api-cors-plugin.js'
import { FileHandlingPlugin } from '../plugins/core/file-handling-plugin.js'
import { connectorClient, createConnectorApp } from './helpers/http.js'
import {
  RestApiBulkInsertIdsError, RestApiConfigurationError, RestApiDatabaseUnavailableError, RestApiPayloadError, RestApiPreconditionFailedError, RestApiReferencedError, RestApiRecordsNotFoundError,
  RestApiResourceError, RestApiUniqueViolationError, RestApiVersionConflictError
} from '../lib/rest-api-errors.js'

// The subject is the HTTP transport, so each connector runs on its own in-memory SQLite on purpose (X7.22).
const jsonapi = 'application/vnd.api+json'

for (const connector of ['express', 'fastify']) {
  for (const returning of ['none', 'minimal', 'full']) {
    describe(`Real ${connector}, programmatic returning=${returning} (${storageMode.mode})`, () => {
      const http = returning === 'none'
      let api
      let app
      let connectorApp
      let knex
      let lastWriteMetadata
      const publicBaseUrl = returning === 'minimal' ? 'https://public.example/api/' : ''
      const prefix = publicBaseUrl ? publicBaseUrl.slice(0, -1) : '/api'
      const send = async (method, url, body, headers = {}) => {
        headers = { accept: jsonapi, ...(body === undefined ? {} : { 'content-type': jsonapi }), ...headers }
        const response = await connectorClient(app, connector).send(method, url, { body, headers })
        return { status: response.status, headers: response.headers, body: response.body }
      }
      const seed = async (type, attributes, relationships) => (await api.resources[type].post({
        document: createJsonApiDocument(type, attributes, relationships), format: 'jsonapi', returning: 'full'
      })).data
      const assertDocument = (response, status = 200) => {
        assert.equal(response.status, status, JSON.stringify(response.body))
        assert.equal(response.headers['content-type'], jsonapi)
        assert.deepEqual(response.headers.vary.split(',').map(value => value.trim().toLowerCase()).sort(), ['accept', 'origin'])
        validateJsonApiStructure(response.body, Array.isArray(response.body.data))
      }

      before(async () => {
        knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
        connectorApp = await createConnectorApp(connector, { bodyLimit: 1024 })
        app = connectorApp.app
        if (connector === 'fastify') {
          app.removeContentTypeParser('application/json')
          app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
            try { done(null, { hostParsed: JSON.parse(body) }) } catch (error) { done(error) }
          })
          app.get('/health', async () => ({ host: true }))
          app.post('/host-parser', async req => req.body)
          app.setNotFoundHandler(async (req, reply) => reply.code(404).send({ host: 'missing' }))
        } else {
          app.get('/health', (req, res) => res.json({ host: true }))
          app.post('/host-parser', express.json(), (req, res) => res.json({ hostParsed: req.body }))
        }
        api = await createConnectorParityApi(knex, { app, connector, returning, publicBaseUrl })
        await api.customize({
          hooks: {
            // Stands for a permission decision the resource method takes before it validates the document.
            beforeProcessing: {
              functionName: 'refuse-marked-writes',
              handler: ({ context }) => {
                if (context.request?.headers?.['x-refuse-write'] === 'yes') {
                  throw new RestApiResourceError('Write refused', { subtype: 'forbidden', resourceType: 'countries' })
                }
                if (context.request?.headers?.['x-refuse-encoding'] === 'yes') {
                  throw new RestApiPayloadError('Unsupported encoding', { statusCode: 415 })
                }
                // A resource refusal with a code of its own.
                const subclass = {
                  unique: () => new RestApiUniqueViolationError({ resourceType: 'countries', field: 'name' }),
                  version: () => new RestApiVersionConflictError({ resourceType: 'countries' }),
                  referenced: () => new RestApiReferencedError({ resourceType: 'countries' }),
                  configuration: () => new RestApiConfigurationError('Countries are misdeclared', { resourceType: 'countries' }),
                  precondition: () => new RestApiPreconditionFailedError({ resourceType: 'countries' }),
                  missing: () => new RestApiRecordsNotFoundError({ resourceType: 'countries', missing: 2 }),
                  // A many-row insert whose new ids MySQL could not confirm; it was rolled back.
                  'bulk-ids': () => new RestApiBulkInsertIdsError({ resourceType: 'countries', expected: 3, verified: 2 })
                }[context.request?.headers?.['x-refuse-with']]
                if (subclass) throw subclass()
              }
            },
            // Stands for a database the read cannot reach.
            beforeDataQuery: {
              functionName: 'refuse-marked-reads',
              handler: ({ context }) => {
                if (context.request?.headers?.['x-refuse-with'] === 'unavailable') throw new RestApiDatabaseUnavailableError({ reason: 'unreachable' })
              }
            },
            beforeDataCall: {
              functionName: 'capture-write-document-metadata',
              handler: ({ context }) => {
                if (context.inputRecord) {
                  const { meta, links, jsonapi } = context.inputRecord
                  lastWriteMetadata = { meta, links, jsonapi }
                }
              }
            }
          }
        })
        if (connector === 'express') app.use((req, res) => res.status(404).json({ host: 'missing' }))
        assert.equal(api.anyapi ? 'anyapi' : 'knex', storageMode.mode)
        if (connector === 'fastify') {
          await connectorApp.ready()
          assert.equal(app.hasContentTypeParser(jsonapi), false, 'Connector parser must stay in its own Fastify scope')
        }
      })
      beforeEach(async () => { await cleanTables(knex, ['connector_cities', 'connector_countries']) })
      after(async () => {
        try { await connectorApp?.close() } finally {
          try { await knex?.destroy() } finally { storageMode.clearRegistry(knex) }
        }
      })

      it('selects full JSON:API HTTP responses independently from programmatic defaults', async () => {
        const direct = await api.resources.countries.post({ data: { name: 'Direct' } })
        if (returning === 'none') assert.equal(direct, undefined)
        else if (returning === 'minimal') assert.deepEqual(Object.keys(direct).sort(), ['id', 'type'])
        else assert.equal(direct.name, 'Direct')
        const created = await send('POST', '/api/countries', createJsonApiDocument('countries', { name: 'HTTP', active: false, rank: 0 }))
        assertDocument(created, 201)
        const id = created.body.data.id
        assert.equal(created.body.data.attributes.name, 'HTTP')
        assert.equal(created.body.data.attributes.active, false)
        assert.equal(created.body.data.attributes.rank, 0)
        assert.equal(created.headers.location, `${prefix}/countries/${id}`)
        assert.equal(created.headers['x-connector-test'], 'enabled')
        const city = await send('POST', '/api/cities', createJsonApiDocument('cities', { name: 'City override' }))
        assertDocument(city, 201)
        assert.equal(city.body.data.attributes.name, 'City override')
        assertDocument(await send('GET', `/api/countries/${id}`))
        assertDocument(await send('GET', '/api/countries'))
        const updated = await send('PATCH', `/api/countries/${id}`, createJsonApiDocument('countries', { name: 'Updated' }))
        assertDocument(updated)
        assert.equal(updated.body.data.attributes.name, 'Updated')
        const deleted = await send('DELETE', `/api/countries/${id}`)
        assert.equal(deleted.status, 204)
        assert.equal(deleted.body, undefined)
        assert.equal((await send('GET', `/api/countries/${id}`)).status, 404)
      })

      it('builds the links of included relationships under the API prefix', async () => {
        const country = await seed('countries', { name: 'Linked' })
        const city = await seed('cities', { name: 'Linked city' }, { country: { data: { type: 'countries', id: country.id } } })
        const links = (type, id, name) => ({
          self: `${prefix}/${type}/${id}/relationships/${name}`,
          related: `${prefix}/${type}/${id}/${name}`
        })
        const toOne = await send('GET', `/api/cities/${city.id}?include=country`)
        assertDocument(toOne)
        assert.deepEqual(toOne.body.data.relationships.country.links, links('cities', city.id, 'country'))
        const toMany = await send('GET', `/api/countries/${country.id}?include=cities`)
        assertDocument(toMany)
        assert.deepEqual(toMany.body.data.relationships.cities.links, links('countries', country.id, 'cities'))
        const nested = await send('GET', '/api/cities?include=country.cities')
        assertDocument(nested)
        assert.deepEqual(nested.body.data[0].relationships.country.links, links('cities', city.id, 'country'))
        assert.deepEqual(nested.body.included.find(record => record.type === 'countries').relationships.cities.links,
          links('countries', country.id, 'cities'))
      })

      // Only the programmatic default and the public base URL vary with the variant; the HTTP behavior is the
      // same, so it runs once per connector, in the returning=none variant.
      if (http) {
        it('creates and replaces through PUT with the same explicit identity', async () => {
          for (const name of ['Created', 'Replaced']) {
            const body = createJsonApiDocument('countries', { name, active: false })
            body.data.id = '701'
            const response = await send('PUT', '/api/countries/701', body)
            assertDocument(response)
            assert.equal(response.body.data.id, '701')
            assert.equal(response.body.data.attributes.name, name)
          }
          assert.equal((await api.resources.countries.query()).data.length, 1)
        })

        it('retains document metadata for write hooks without treating it as stored fields', async () => {
          const metadata = { meta: { reason: 'Catalog correction' }, links: { self: '/source/country' }, jsonapi: { version: '1.1' } }
          const document = { ...createJsonApiDocument('countries', { name: 'Original' }), ...metadata }
          const created = await send('POST', '/api/countries', document)
          assertDocument(created, 201)
          assert.deepEqual(lastWriteMetadata, metadata)
          const id = created.body.data.id
          for (const method of ['PATCH', 'PUT']) {
            const body = { ...createJsonApiDocument('countries', { name: method, active: true }), ...metadata }
            body.data.id = id
            const updated = await send(method, `/api/countries/${id}`, body)
            assertDocument(updated)
            assert.deepEqual(lastWriteMetadata, metadata)
            assert.equal(updated.body.data.attributes.name, method)
            assert.equal(updated.body.data.attributes.meta, undefined)
            assert.equal(updated.body.data.attributes.links, undefined)
            assert.equal(updated.body.data.attributes.jsonapi, undefined)
          }
        })

        it('accepts only JSON:API write documents over HTTP and rejects unsupported document members', async () => {
          const document = createJsonApiDocument('countries', { name: 'Rejected' })
          const refusals = []
          for (const body of [
            { name: 'Plain application data' },
            { document },
            { ...document, included: [] },
            { ...document, errors: [] }
          ]) {
            const response = await send('POST', '/api/countries', body)
            assert.equal(response.status, 422, JSON.stringify(response.body))
            assert.ok(response.body.errors.length)
            refusals.push(response.body.errors.map(({ detail }) => detail))
          }
          // Each shape is refused for its own reason: members outside a document, or a member writes do not take.
          // Both connectors leave included and errors to the shared write-document check.
          const notADocument = member => `A write body must be a JSON:API document, { "data": { "type": "countries", "attributes": { ... } } }; '${member}' is not a member of one: attributes go in data.attributes`
          assert.deepEqual(refusals, [
            [notADocument('name')],
            [notADocument('document')],
            ["Write documents do not support 'included'"],
            ["Write documents do not support 'errors'"]
          ])
          // A programmatic call with the same document gets the same refusal.
          await assert.rejects(api.resources.countries.post({ document: { name: 'Plain application data' } }), error => {
            const failure = causesOf(error).find(reason => reason.code === 'REST_API_VALIDATION')
            assert.equal(failure.message, notADocument('name'))
            assert.deepEqual(failure.details.violations, [{ field: 'data', rule: 'not_a_document', message: notADocument('name') }])
            return true
          })
          assert.deepEqual((await api.resources.countries.query()).data, [])
        })

        // A linkage of the wrong type is refused as the linkage: /data/relationships/<name>/data in a resource
        // document, /data in a relationship route's body.
        it('points each write-document refusal at the member it refuses', async () => {
          const country = await seed('countries', { name: 'Kept' })
          const city = (await send('POST', '/api/cities', createJsonApiDocument('cities', { name: 'Kept city' }))).body.data
          const document = createJsonApiDocument('countries', { name: 'Rejected' })
          const cityDocument = (attributes, relationships) => createJsonApiDocument('cities', { name: 'Rejected city', ...attributes }, relationships)
          const refusals = [
            ['POST', '/api/countries', [], ['']],
            ['POST', '/api/countries', { name: 'Plain application data' }, ['/data']],
            ['POST', '/api/countries', { document }, ['/data']],
            ['POST', '/api/countries', { ...document, included: [] }, ['/included']],
            ['POST', '/api/countries', { ...document, errors: [] }, ['/errors']],
            ['POST', '/api/countries', { ...document, errors: [], included: [] }, ['/errors', '/included']],
            ['POST', '/api/countries', { ...document, meta: 'text' }, ['/meta']],
            ['POST', '/api/countries', { data: null }, ['/data']],
            ['POST', '/api/countries', createJsonApiDocument('wrong', { name: 'Wrong type' }), ['/data/type']],
            ['POST', '/api/countries', createJsonApiDocument('countries', { code: 'IV' }), ['/data/attributes/name']],
            ['POST', '/api/countries', createJsonApiDocument('countries', { name: 'Valid', unknown: 'x' }), ['/data/attributes/unknown']],
            ['POST', '/api/countries', createJsonApiDocument('countries', { name: 'x'.repeat(61) }), ['/data/attributes/name']],
            ['POST', '/api/cities', cityDocument({}, { country: { data: { type: 'cities', id: city.id } } }), ['/data/relationships/country/data']],
            ['POST', '/api/cities', cityDocument({}, { nowhere: { data: null } }), ['/data/relationships/nowhere']],
            ['POST', '/api/cities', cityDocument({ country_id: country.id }), ['/data/attributes/country_id']],
            ['PATCH', `/api/countries/${country.id}`, { data: { type: 'countries', id: country.id } }, ['/data']],
            ['PATCH', `/api/countries/${country.id}`, { name: 'Plain application data' }, ['/data']],
            ['PUT', `/api/countries/${country.id}`, { name: 'Plain application data' }, ['/data']],
            ['POST', `/api/countries/${country.id}/relationships/cities`, { data: 'text' }, ['/data']],
            ['POST', `/api/countries/${country.id}/relationships/cities`, { data: [{ type: 'countries', id: country.id }] }, ['/data']],
            ['PATCH', `/api/cities/${city.id}/relationships/country`, { data: { type: 'cities', id: city.id } }, ['/data']]
          ]
          const actual = []
          for (const [method, url, body] of refusals) {
            const response = await send(method, url, body)
            actual.push([method, url, response.status, response.body.errors?.map(({ status, code, title, source }) => ({ status, code, title, source }))])
          }
          assert.deepEqual(actual, refusals.map(([method, url, , pointers]) => [method, url, 422, pointers.map(pointer => ({
            status: '422', code: 'REST_API_VALIDATION', title: 'Validation Error', source: { pointer }
          }))]))
          assert.deepEqual((await api.resources.countries.query()).data.map(({ name }) => name), ['Kept'])
          assert.deepEqual((await api.resources.cities.query({ format: 'plain' })).data.map(({ name }) => name), ['Kept city'])
          const stored = await api.resources.cities.get({ id: city.id, format: 'jsonapi' })
          assert.equal(stored.data.relationships?.country?.data ?? null, null)
        })

        it('gives every library refusal its code, and each violation its rule and each resource refusal its subtype', async () => {
          const answers = []
          for (const [method, url, body, headers] of [
            ['POST', '/api/countries', createJsonApiDocument('countries', { name: 'x'.repeat(61) })],
            ['GET', '/api/countries/999'],
            ['POST', '/api/countries', createJsonApiDocument('countries', { name: 'Refused' }), { 'x-refuse-write': 'yes' }],
            ['GET', '/api/countries?filter[name][json]=%5B1%2C'],
            ...['unique', 'version', 'referenced', 'configuration', 'precondition', 'missing'].map(kind =>
              ['POST', '/api/countries', createJsonApiDocument('countries', { name: 'Refused' }), { 'x-refuse-with': kind }])
          ]) {
            const response = await send(method, url, body, headers)
            answers.push([response.status, response.body.errors.map(({ code, meta }) => ({ code, rule: meta?.rule, subtype: meta?.subtype }))])
          }
          assert.deepEqual(answers, [
            [422, [{ code: 'REST_API_VALIDATION', rule: 'MAX_LENGTH', subtype: undefined }]],
            [404, [{ code: 'REST_API_RESOURCE', rule: undefined, subtype: 'not_found' }]],
            [403, [{ code: 'REST_API_RESOURCE', rule: undefined, subtype: 'forbidden' }]],
            [400, [{ code: 'REST_API_PAYLOAD', rule: undefined, subtype: undefined }]],
            [409, [{ code: 'REST_API_UNIQUE_VIOLATION', rule: undefined, subtype: 'conflict' }]],
            [409, [{ code: 'REST_API_VERSION_CONFLICT', rule: undefined, subtype: 'conflict' }]],
            [409, [{ code: 'REST_API_REFERENCED', rule: undefined, subtype: 'conflict' }]],
            [500, [{ code: 'REST_API_CONFIGURATION', rule: undefined, subtype: 'invalid_configuration' }]],
            [412, [{ code: 'REST_API_PRECONDITION_FAILED', rule: undefined, subtype: 'precondition_failed' }]],
            [404, [{ code: 'REST_API_RESOURCE', rule: undefined, subtype: 'not_found' }]]
          ])
          assert.deepEqual((await api.resources.countries.query()).data, [])
        })

        it('tells a client to retry a 503 (an unreachable database, unconfirmed insert ids) after one second, and no other refusal', async () => {
          const answers = []
          for (const [method, kind] of [['GET', 'unavailable'], ['POST', 'bulk-ids'], ['POST', 'version'], ['POST', 'unique']]) {
            const body = method === 'POST' ? createJsonApiDocument('countries', { name: 'Refused' }) : undefined
            const response = await send(method, '/api/countries', body, { 'x-refuse-with': kind })
            answers.push([method, response.status, response.body.errors[0].code, response.headers['retry-after']])
          }
          assert.deepEqual(answers, [
            ['GET', 503, 'REST_API_DATABASE_UNAVAILABLE', '1'],
            ['POST', 503, 'REST_API_BULK_INSERT_IDS', '1'],
            ['POST', 409, 'REST_API_VERSION_CONFLICT', undefined],
            ['POST', 409, 'REST_API_UNIQUE_VIOLATION', undefined]
          ])
        })

        it('answers a payload refusal with the 4xx status the library error names', async () => {
          const response = await send('POST', '/api/countries', createJsonApiDocument('countries', { name: 'Refused' }), { 'x-refuse-encoding': 'yes' })
          assert.equal(response.status, 415, JSON.stringify(response.body))
          assert.deepEqual(response.body.errors.map(({ meta: _, ...error }) => error), [{
            status: '415', code: 'REST_API_PAYLOAD', title: 'Unsupported Media Type', detail: 'Unsupported encoding'
          }])
          assert.deepEqual((await api.resources.countries.query()).data, [])
        })

        it('accepts bodyless resource deletion with either supported JSON content type', async () => {
          for (const contentType of [jsonapi, 'application/json']) {
            const country = await seed('countries', { name: 'Delete' })
            const response = await send('DELETE', `/api/countries/${country.id}`, undefined, { 'content-type': contentType })
            assert.equal(response.status, 204, JSON.stringify(response.body))
            assert.equal(response.body, undefined)
          }
          assert.deepEqual((await api.resources.countries.query()).data, [])
        })

        it('rejects mismatching zero and invalid body IDs without changing the path record', async () => {
          const country = await seed('countries', { name: 'Unchanged' })
          const refusals = []
          for (const method of ['PUT', 'PATCH']) {
            for (const id of [0, null, false, '']) {
              const body = createJsonApiDocument('countries', { name: 'Wrong', active: true })
              body.data.id = id
              const response = await send(method, `/api/countries/${country.id}`, body)
              assert.equal(response.status, 422, JSON.stringify(response.body))
              assert.ok(response.body.errors.length > 0)
              refusals.push([method, id, response.body.errors.map(({ detail, source }) => [detail, source?.pointer])])
              const stored = await api.resources.countries.get({ id: country.id, format: 'jsonapi' })
              assert.equal(stored.data.attributes.name, 'Unchanged')
            }
          }
          const mismatch = 'Request body ID must match URL path ID when both are provided'
          const uncastable = 'Value could not be cast to the required type.'
          assert.deepEqual(refusals, ['PUT', 'PATCH'].flatMap(method => [
            [method, 0, [[mismatch, '/data/id']]],
            [method, null, [['Field cannot be null', '/data/id']]],
            [method, false, [[uncastable, '/data/id']]],
            [method, '', [[uncastable, '/data/id']]]
          ]))
        })
      }

      if (http || publicBaseUrl) {
        it('does not derive links from untrusted proxy headers and honors trusted overrides', async () => {
          for (const override of [false, true]) {
            const response = await send('POST', '/api/countries', createJsonApiDocument('countries', { name: 'Country' }), {
              host: 'attacker.example',
              'x-forwarded-host': 'proxy-attacker.example',
              'x-forwarded-proto': 'https',
              ...(override ? { 'x-use-public-url-override': 'yes' } : {})
            })
            assertDocument(response, 201)
            const expected = `${override ? 'https://trusted.example/api' : prefix}/countries/${response.body.data.id}`
            assert.equal(response.headers.location, expected)
            assert.equal(response.body.links.self, expected)
            assert.equal(response.body.data.links.self, expected)
          }
        })
      }

      if (http) {
        it('runs response hooks after explicit request rejection', async () => {
          const response = await send('GET', '/api/countries', undefined, { 'x-block-request': 'yes' })
          assert.equal(response.status, 401)
          assert.deepEqual(response.body, { errors: [{ status: '401', title: 'Unauthorized', detail: 'Blocked by connector parity hook' }] })
          assert.equal(response.headers['x-connector-test'], 'enabled')
        })

        it('awaits rejected request hooks and sends a JSON:API error without writing', async () => {
          const response = await send('POST', '/api/countries', createJsonApiDocument('countries', { name: 'Rejected' }), { 'x-throw-request': 'yes' })
          assert.equal(response.status, 500)
          // A plain Error's message is not meant for clients.
          assert.equal(response.body.errors[0].detail, 'An unexpected error occurred')
          assert.equal(response.headers['content-type'], jsonapi)
          assert.equal(response.headers['x-connector-test'], 'enabled')
          assert.deepEqual((await api.resources.countries.query()).data, [])
        })

        it('answers another library\'s 4xx error with its status and the generic detail, not its message', async () => {
          for (const statusField of ['status', 'statusCode']) {
            for (const [method, body] of [['GET', undefined], ['POST', createJsonApiDocument('countries', { name: 'Rejected' })]]) {
              const response = await send(method, '/api/countries', body, { 'x-throw-status': statusField })
              assert.equal(response.status, 404, `${statusField} ${method}`)
              assert.deepEqual(response.body.errors.map(({ status, title, detail }) => ({ status, title, detail })), [
                { status: '404', title: 'Not Found', detail: 'Not Found' }
              ], `${statusField} ${method}`)
              assert.equal(JSON.stringify(response.body).includes('10.0.0.5'), false)
            }
          }
          assert.deepEqual((await api.resources.countries.query()).data, [])
        })

        for (const contentType of [jsonapi, 'application/json']) {
          it(`preserves accepted scalar coercion and nulls from the resource contract (${contentType})`, async () => {
            const body = createJsonApiDocument('countries', { name: 'Coerced', active: 'false', rank: '0' })
            const direct = (await api.resources.countries.post({ document: structuredClone(body), format: 'jsonapi', returning: 'full' })).data
            const created = await send('POST', '/api/countries', body, { 'content-type': contentType })
            assertDocument(created, 201)
            assert.deepEqual(created.body.data.attributes, direct.attributes)
            const patch = createJsonApiDocument('countries', { rank: null })
            const updated = await send('PATCH', `/api/countries/${created.body.data.id}`, patch, { 'content-type': contentType })
            assertDocument(updated)
            assert.equal(updated.body.data.attributes.rank, null)
            assert.equal(updated.body.data.attributes.active, false)
          })

          it(`validates malformed bodies consistently with programmatic calls (${contentType})`, async () => {
            for (const body of [
              [], 'null', 'false', '3', '"text"',
              {},
              { data: null },
              createJsonApiDocument('wrong', { name: 'Wrong type' }),
              createJsonApiDocument('countries', { code: 'IV' }),
              createJsonApiDocument('countries', { name: { bad: true } }),
              createJsonApiDocument('countries', { name: 'Valid', unknown: 'reject me' })
            ]) {
              let expected
              try { await api.resources.countries.post({ document: typeof body === 'string' ? JSON.parse(body) : structuredClone(body), format: 'jsonapi' }) } catch (error) { expected = error }
              assert.equal(expected?.code, 'REST_API_VALIDATION')
              const response = await send('POST', '/api/countries', body, { 'content-type': contentType })
              assert.equal(response.status, 422, JSON.stringify(response.body))
              assert.equal(response.body.errors[0].detail, expected.details.violations?.[0]?.message || expected.message)
              assert.equal(response.headers['x-connector-test'], 'enabled')
            }
            assert.deepEqual((await api.resources.countries.query()).data, [])
          })

          it(`maps malformed JSON to an HTTP error (${contentType})`, async () => {
            const response = await send('POST', '/api/countries', '{"data":', { 'content-type': contentType })
            assert.equal(response.status, 400)
            assert.equal(response.headers['content-type'], jsonapi)
            assert.equal(response.body.errors[0].status, '400')
            assert.deepEqual((await api.resources.countries.query()).data, [])
          })
        }

        it('rejects unsupported write content types without writing', async () => {
          const response = await send('POST', '/api/countries', 'unsupported', { 'content-type': 'text/plain' })
          assert.equal(response.status, 415)
          assert.equal(response.body.errors[0].code, 'REST_API_UNSUPPORTED_MEDIA_TYPE')
          assert.match(response.body.errors[0].detail, /Content-Type must be/)
          assert.deepEqual((await api.resources.countries.query()).data, [])
        })

        it('matches complete media types and validates JSON:API parameters', async () => {
          for (const contentType of [
            'application/json-invalid', 'text/plain; note="application/json"',
            `${jsonapi}; charset=utf-8`, `${jsonapi}; ext="https://unsupported.example/extension"`
          ]) {
            const response = await send('POST', '/api/countries', JSON.stringify(createJsonApiDocument('countries', { name: 'Rejected' })), { 'content-type': contentType })
            assert.equal(response.status, 415, `${contentType}: ${JSON.stringify(response.body)}`)
            assert.deepEqual([response.body.errors[0].status, response.body.errors[0].code], ['415', 'REST_API_UNSUPPORTED_MEDIA_TYPE'])
            assert.equal((await send('POST', '/api/countries', '{', { 'content-type': contentType })).status, 415)
          }
          const parameterRefusals = []
          for (const contentType of [`${jsonapi}; charset=utf-8`, `${jsonapi}; ext="https://unsupported.example/extension"`]) {
            parameterRefusals.push((await send('POST', '/api/countries', JSON.stringify(createJsonApiDocument('countries', { name: 'Rejected' })), { 'content-type': contentType })).body.errors[0].detail)
          }
          assert.deepEqual(parameterRefusals, [
            `Content-Type ${jsonapi} takes no media type parameter other than profile (got charset); remove it, or send application/json`,
            `Content-Type ${jsonapi} takes no media type parameter other than profile (got ext); remove it, or send application/json`
          ])
          assert.deepEqual((await api.resources.countries.query()).data, [])
          for (const contentType of ['Application/JSON; charset=utf-8', `${jsonapi}; profile="https://unknown.example/profile"`]) {
            assertDocument(await send('POST', '/api/countries', JSON.stringify(createJsonApiDocument('countries', { name: 'Accepted' })), { 'content-type': contentType }), 201)
          }
        })

        it('says a multipart body is refused because this API takes no file uploads', async () => {
          const boundary = 'connector-parity'
          const response = await send('POST', '/api/countries', `--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\nUpload\r\n--${boundary}--\r\n`,
            { 'content-type': `multipart/form-data; boundary=${boundary}` })
          assert.equal(response.status, 415, JSON.stringify(response.body))
          assert.equal(response.body.errors[0].detail, `multipart/form-data is not accepted: this API takes no file uploads; send ${jsonapi} or application/json`)
          assert.equal(response.body.errors[0].code, 'REST_API_UNSUPPORTED_MEDIA_TYPE')
          assert.deepEqual((await api.resources.countries.query()).data, [])
        })

        it('rejects unacceptable response media types before writing', async () => {
          for (const accept of [
            'text/html', `${jsonapi}; q=0`, `${jsonapi}; charset=utf-8`,
            `${jsonapi}; ext="https://unsupported.example/extension"`, `${jsonapi};q=0, */*;q=1`
          ]) {
            const response = await send('POST', '/api/countries', createJsonApiDocument('countries', { name: 'Rejected' }), { accept })
            assert.equal(response.status, 406, `${accept}: ${JSON.stringify(response.body)}`)
            assert.deepEqual([response.body.errors[0].status, response.body.errors[0].code], ['406', 'REST_API_NOT_ACCEPTABLE'])
          }
          assert.deepEqual((await api.resources.countries.query()).data, [])
          for (const accept of ['*/*', 'application/*', `${jsonapi}; profile="https://unknown.example/profile"`, `${jsonapi}; ext="https://unsupported.example/extension", ${jsonapi};q=0.5`]) {
            assertDocument(await send('POST', '/api/countries', createJsonApiDocument('countries', { name: 'Accepted' }), { accept }), 201)
          }
        })

        it('rejects oversized bodies before validation or storage', async () => {
          for (const contentType of [jsonapi, 'application/json']) {
            const response = await send('POST', '/api/countries', createJsonApiDocument('countries', { name: 'x'.repeat(2048) }), { 'content-type': contentType })
            assert.equal(response.status, 413, JSON.stringify(response.body))
            assert.equal(response.body.errors[0].status, '413')
            assert.equal(response.body.errors[0].title, 'Content Too Large')
            assert.equal(response.body.errors[0].detail, 'The request body is larger than this API accepts (1024 bytes); send a smaller body')
            assert.equal(response.headers['content-type'], jsonapi)
          }
          assert.deepEqual((await api.resources.countries.query()).data, [])
        })

        it('lets the request hook refuse a caller before anything about the body is answered', async () => {
          const oversized = createJsonApiDocument('countries', { name: 'x'.repeat(2048) })
          const fieldErrors = createJsonApiDocument('countries', { code: 'TOO LONG', unknown: 1 })
          const answers = []
          for (const [name, body, contentType] of [
            ['malformed JSON', '{"data":', jsonapi], ['unsupported type', '{', 'text/plain'],
            ['oversized', oversized, jsonapi], ['field errors', fieldErrors, jsonapi], ['not a document', '3', 'application/json']
          ]) {
            const response = await send('POST', '/api/countries', body, { 'content-type': contentType, 'x-block-request': 'yes' })
            answers.push([name, response.status, response.body.errors.map(error => error.status), response.body.errors.some(error => error.source)])
          }
          const patched = await send('PATCH', '/api/countries/1', '{', { 'x-block-request': 'yes' })
          answers.push(['PATCH malformed', patched.status, patched.body.errors.map(error => error.status), false])
          const unknown = await send('POST', '/api/missing', '{', { 'content-type': 'text/plain', 'x-block-request': 'yes' })
          answers.push(['unknown route', unknown.status, unknown.body.errors.map(error => error.status), false])
          assert.deepEqual(answers, [
            ['malformed JSON', 401, ['401'], false], ['unsupported type', 401, ['401'], false],
            ['oversized', 401, ['401'], false], ['field errors', 401, ['401'], false], ['not a document', 401, ['401'], false],
            ['PATCH malformed', 401, ['401'], false], ['unknown route', 401, ['401'], false]
          ])
          assert.deepEqual((await api.resources.countries.query()).data, [])
        })

        it('lets the resource method refuse a write before the document is validated', async () => {
          const existing = await seed('countries', { name: 'Existing' })
          const fieldErrors = createJsonApiDocument('countries', { code: 'TOO LONG', unknown: 1 })
          const answers = []
          for (const [method, url, body] of [
            ['POST', '/api/countries', fieldErrors],
            ['PATCH', `/api/countries/${existing.id}`, { data: { type: 'countries', id: existing.id, attributes: { unknown: 1 } } }],
            ['PUT', `/api/countries/${existing.id}`, { data: { type: 'countries', id: existing.id, attributes: { code: 'TOO LONG' } } }]
          ]) {
            const response = await send(method, url, body, { 'x-refuse-write': 'yes' })
            answers.push([method, response.status, response.body.errors.map(error => error.source?.pointer ?? null)])
          }
          assert.deepEqual(answers, [['POST', 403, [null]], ['PATCH', 403, [null]], ['PUT', 403, [null]]])
          const stored = (await api.resources.countries.query()).data
          assert.deepEqual(stored.map(row => row.name), ['Existing'])
        })

        it('rejects fractional pagination and removed control options', async () => {
          const removed = ['simplified', 'simplifiedApi', 'simplifiedTransport', 'returnFullRecord', 'returnRecordApi', 'returnRecordTransport', 'isTransport']
          // A fractional page value is a 422 of the page contract; a removed parameter, a query parameter the
          // API no longer reads, is a 400 as every other unread query parameter is.
          for (const [query, status] of [
            ['page[size]=1.5', 422], ['page[number]=1.5', 422],
            ...removed.flatMap(name => [`${name}=true`, `${name}=false`, `${name}=`].map(query => [query, 400]))
          ]) {
            const response = await send('GET', `/api/countries?${query}`)
            assert.equal(response.status, status, `${query}: ${JSON.stringify(response.body)}`)
            assert.equal(response.body.errors[0].status, String(status))
          }
          const answers = []
          for (const name of ['simplified', 'inputRecord']) {
            const { body } = await send('GET', `/api/countries?${name}=true`)
            answers.push(body.errors.map(({ detail, source }) => ({ detail, source })))
          }
          assert.deepEqual(answers, [
            [{ detail: "Query parameter 'simplified' was removed: HTTP responses are always JSON:API documents; remove it", source: { parameter: 'simplified' } }],
            [{ detail: "Query parameter 'inputRecord' was removed: send the record as the request body's JSON:API document; remove it", source: { parameter: 'inputRecord' } }]
          ])
        })

        for (const fields of ['', 'country', 'name']) {
          it(`preserves the HTTP fieldset '${fields}' for primary and included resources`, async () => {
            const country = await seed('countries', { name: 'Country' })
            const city = await seed('cities', { name: 'City' }, { country: { data: { type: 'countries', id: country.id } } })
            for (const path of ['/api/cities', `/api/cities/${city.id}`]) {
              const response = await send('GET', `${path}?include=country&fields[cities]=${fields}&fields[countries]=`)
              assertDocument(response)
              for (const row of [response.body.data].flat()) {
                assert.deepEqual(row.attributes || {}, fields === 'name' ? { name: 'City' } : {})
                assert.deepEqual(Object.keys(row.relationships || {}), fields === 'country' ? ['country'] : [])
                if (fields === 'country') assert.deepEqual(row.relationships.country.data, { type: 'countries', id: country.id })
              }
              assert.equal(response.body.included[0].id, country.id)
              assert.deepEqual(response.body.included[0].attributes || {}, {})
              assert.deepEqual(response.body.included[0].relationships || {}, {})
            }
          })
        }

        it('keeps prototype-like fieldset names visible to validation', async () => {
          for (const type of ['__proto__', 'constructor', 'toString', 'unknown']) {
            await assert.rejects(api.resources.countries.query({ queryParams: { fields: { [type]: 'name' } } }), { code: 'REST_API_FIELDSET_INVALID' })
            const response = await send('GET', `/api/countries?fields[${type}]=name`)
            assert.equal(response.status, 400, JSON.stringify(response.body))
            assert.equal(response.body.errors[0].code, 'REST_API_FIELDSET_INVALID')
          }
        })

        it('rejects unsupported include paths in empty collections with a parameter error', async () => {
          for (const path of ['unknown', 'name', '__proto__', 'constructor', 'toString']) {
            const response = await send('GET', `/api/countries?include=${path}`)
            assert.equal(response.status, 400, JSON.stringify(response.body))
            assert.equal(response.body.errors[0].code, 'REST_API_INCLUDE_INVALID')
            assert.deepEqual(response.body.errors[0].source, { parameter: 'include' })
          }
        })

        it('locates each query-parameter refusal at the parameter it refuses and says what to send', async () => {
          await seed('countries', { name: 'Only', rank: 1 })
          const unknownFamily = key => `Unknown query parameter '${key}'; this API reads include, sort, filter[...], fields[...] and page[...]`
          const pageHint = 'use page[size] with page[number], page[after] or page[before]'
          const answers = []
          for (const query of [
            'fields[countries]=nmae',
            'page[size]=0',
            'page[number]=3&page[size]=two',
            'page[offset]=40&page[limit]=20',
            'filters[active]=true',
            'includes=cities',
            'page[after]=abc',
            'sort=name&page[after]=id:3',
            'filter[rankBetween][json]=[1]',
            'include=cities.country.cities.country'
          ]) {
            const response = await send('GET', `/api/countries?${query}`)
            answers.push([query, response.status, response.body.errors?.map(error => [error.detail, error.source])])
          }
          assert.deepEqual(answers, [
            ['fields[countries]=nmae', 400, [["Unknown sparse field 'nmae' requested for 'countries'", { parameter: 'fields[countries]' }]]],
            ['page[size]=0', 422, [['page[size] must be a whole number of at least 1.', { parameter: 'page[size]' }]]],
            ['page[number]=3&page[size]=two', 422, [['page[size] must be a whole number of at least 1.', { parameter: 'page[size]' }]]],
            ['page[offset]=40&page[limit]=20', 400, [[`Unknown page parameter page[offset]; ${pageHint}.`, { parameter: 'page[offset]' }]]],
            ['filters[active]=true', 400, [[unknownFamily('filters[active]'), { parameter: 'filters[active]' }]]],
            ['includes=cities', 400, [[unknownFamily('includes'), { parameter: 'includes' }]]],
            ['page[after]=abc', 422, [["page[after] is not a cursor this API issued (missing ':' between field and value); use meta.pagination.cursor.next or links.next from the previous page", { parameter: 'page[after]' }]]],
            ['sort=name&page[after]=id:3', 422, [["page[after] has no value for sort field 'name': this cursor was made for another sort; request the first page again with this sort.", { parameter: 'page[after]' }]]],
            ['filter[rankBetween][json]=[1]', 422, [['filter[rankBetween] needs two values, a lower and an upper bound.', { parameter: 'filter[rankBetween]' }]]],
            ['include=cities.country.cities.country', 400, [["Include path 'cities.country.cities.country' exceeds maximum depth of 3; request paths of at most 3 relationships.", { parameter: 'include' }]]]
          ])
          // A path too deep is refused as an unknown path is: same status and code.
          for (const include of ['cities.country.cities.country', 'unknown']) {
            const refused = await send('GET', `/api/countries?include=${include}`)
            assert.deepEqual([refused.status, refused.body.errors[0].code], [400, 'REST_API_INCLUDE_INVALID'], include)
          }
          // A name outside JSON:API's reserved a-z families is the application's, and is not refused.
          const tracked = await send('GET', '/api/countries?utm_source=mail&_t=1')
          assertDocument(tracked)
          assert.deepEqual(tracked.body.data.map(row => row.attributes.name), ['Only'])
        })

        it('leaves host routes and host 404 handling outside the API prefix', async () => {
          assert.deepEqual((await send('GET', '/health', undefined, { accept: 'text/html', 'x-block-request': 'yes' })).body, { host: true })
          assert.deepEqual((await send('POST', '/host-parser', { value: 1 }, { 'content-type': 'application/json' })).body, { hostParsed: { value: 1 } })
          for (const url of ['/apix/unknown', '/outside']) {
            const response = await send('POST', url, 'host body', { accept: 'text/html', 'content-type': 'text/plain' })
            assert.equal(response.status, 404)
            assert.deepEqual(response.body, { host: 'missing' })
          }
        })

        it('rejects invalid encoded route parameters at the framework boundary', async () => {
          const response = await send('GET', '/api/countries/%E0%A4%A')
          assert.equal(response.status, 400)
          if (connector === 'express') {
            assert.equal(response.headers['content-type'], jsonapi)
            assert.equal(response.body.errors[0].status, '400')
          } else {
            // Fastify routes malformed URLs to its host-owned onBadUrl before plugin hooks.
            assert.equal(response.body.code, 'FST_ERR_BAD_URL')
            assert.equal(response.body.statusCode, 400)
          }
        })

        it('returns JSON:API errors for unknown API routes', async () => {
          const response = await send('GET', '/api/unknown/deep')
          assert.equal(response.status, 404)
          assert.equal(response.headers['content-type'], jsonapi)
          assert.deepEqual(response.body.errors, [{
            status: '404', code: 'REST_API_ROUTE_NOT_FOUND', title: 'Not Found', detail: 'The requested endpoint GET /api/unknown/deep does not exist'
          }])
          assert.equal(response.headers['x-connector-test'], 'enabled')
        })

        it('coerces allowed query values and follows pagination links with sparse fields', async () => {
          // Seeded out of rank order, so a link that loses the sort pages in a different order
          for (const [name, rank] of [['Gamma', 2], ['Alpha', 0], ['Beta', 1]]) await seed('countries', { name, active: true, rank })
          await seed('countries', { name: 'Excluded', active: false, rank: 0 })
          const ids = []
          const pages = []
          let url = '/api/countries?filter[active]=true&page[size]=2&sort=rank&fields[countries]=name'
          while (url) {
            const response = await send('GET', url)
            assertDocument(response)
            assert.ok(response.body.data.length <= 2)
            pages.push(response.body.data.map(record => record.attributes.name))
            for (const record of response.body.data) {
              assert.deepEqual(Object.keys(record.attributes), ['name'])
              assert.notEqual(record.attributes.name, 'Excluded')
              ids.push(record.id)
            }
            const next = response.body.links?.next
            url = next ? new URL(next, 'http://localhost').pathname + new URL(next, 'http://localhost').search : null
            assert.ok(ids.length <= 3, 'Pagination must terminate without repeating records')
          }
          assert.equal(new Set(ids).size, 3)
          assert.deepEqual(pages, [['Alpha', 'Beta'], ['Gamma']], 'Each link keeps the sort and the page size')
        })

        it('answers offset pages, dotted include paths and a missing record over HTTP', async () => {
          for (const [name, rank] of [['Third', 2], ['First', 0], ['Second', 1]]) await seed('countries', { name, rank })
          const page = await send('GET', '/api/countries?page[size]=2&page[number]=2&sort=rank')
          assertDocument(page)
          assert.deepEqual(page.body.data.map(record => record.attributes.name), ['Third'])
          const country = await seed('countries', { name: 'Parent' })
          const first = await seed('cities', { name: 'A' }, { country: { data: { type: 'countries', id: country.id } } })
          const second = await seed('cities', { name: 'B' }, { country: { data: { type: 'countries', id: country.id } } })
          const nested = await send('GET', `/api/cities/${first.id}?include=country.cities`)
          assertDocument(nested)
          assert.deepEqual(nested.body.included.map(record => `${record.type}:${record.id}`).sort(),
            [`cities:${second.id}`, `countries:${country.id}`].sort())
          const missing = await send('GET', '/api/countries/987654')
          assert.equal(missing.status, 404)
          assert.equal(missing.headers['content-type'], jsonapi)
          assert.deepEqual([missing.body.errors[0].status, missing.body.errors[0].title], ['404', 'Not Found'])
          // Every single-record method and relationship route answers a missing id with one refusal.
          const document = createJsonApiDocument('countries', { name: 'Absent' })
          document.data.id = '987654'
          const linkage = { data: [{ type: 'cities', id: String(first.id) }] }
          const answers = []
          for (const [method, url, body] of [
            ['GET', '/api/countries/987654'],
            ['PATCH', '/api/countries/987654', document],
            ['DELETE', '/api/countries/987654'],
            ['GET', '/api/countries/987654/cities'],
            ['GET', '/api/countries/987654/relationships/cities'],
            ['POST', '/api/countries/987654/relationships/cities', linkage],
            ['PATCH', '/api/countries/987654/relationships/cities', linkage],
            ['DELETE', '/api/countries/987654/relationships/cities', linkage]
          ]) {
            const { status, body: answer } = await send(method, url, body)
            answers.push([method, url, status, answer.errors?.[0]?.detail, answer.errors?.[0]?.meta?.subtype])
          }
          assert.deepEqual(answers, answers.map(([method, url]) => [method, url, 404, "countries '987654' not found", 'not_found']))
        })

        it('preserves literal question marks inside query values', async () => {
          const expected = await seed('countries', { name: 'Who? Why' })
          await seed('countries', { name: 'Who' })
          const response = await send('GET', '/api/countries?filter[name]=Who?%20Why')
          assertDocument(response)
          assert.deepEqual(response.body.data.map(record => record.id), [expected.id])
        })

        it('executes all relationship routes with includes and persistent membership', async () => {
          const country = await seed('countries', { name: 'Country' })
          const city = await seed('cities', { name: 'City' })
          const relationshipUrl = `/api/countries/${country.id}/relationships/cities`
          const relatedUrl = `/api/countries/${country.id}/cities`
          const body = { data: [{ type: 'cities', id: city.id }] }
          assert.deepEqual((await send('GET', relationshipUrl)).body.data, [])
          for (const method of ['POST', 'PATCH']) {
            const response = await send(method, relationshipUrl, body)
            assert.equal(response.status, 204, JSON.stringify(response.body))
            assert.equal(response.body, undefined)
            assert.deepEqual((await send('GET', relationshipUrl)).body.data, body.data)
          }
          const related = await send('GET', `${relatedUrl}?include=country`)
          assertDocument(related)
          assert.equal(related.body.data[0].attributes.name, 'City')
          assert.equal(related.body.included[0].id, country.id)
          assert.equal((await send('DELETE', relationshipUrl, body)).status, 204)
          assert.deepEqual((await send('GET', relationshipUrl)).body.data, [])
          assert.equal((await api.resources.cities.get({ id: city.id, format: 'jsonapi' })).data.relationships.country.data, null)
        })
      }
    })
  }
}

for (const connector of ['express', 'fastify']) {
  describe(`Real ${connector} opaque ID links (${storageMode.mode})`, () => {
    let api
    let app
    let server
    let knex
    let baseUrl
    before(async () => {
      knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
      app = (await createConnectorApp(connector)).app
      api = await createIdConformanceApi(knex, { idType: 'string', connector, app })
      assert.equal(api.anyapi ? 'anyapi' : 'knex', storageMode.mode)
      if (connector === 'fastify') {
        baseUrl = await app.listen({ port: 0, host: '127.0.0.1' })
      } else {
        server = createServer(app).listen(0, '127.0.0.1')
        await once(server, 'listening')
        baseUrl = `http://127.0.0.1:${server.address().port}`
      }
    })
    beforeEach(async () => { await cleanTables(knex, ['conformance_memberships', 'conformance_items', 'conformance_groups']) })
    after(async () => {
      try {
        if (connector === 'fastify') await app?.close()
        else if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      } finally {
        try { await knex?.destroy() } finally { storageMode.clearRegistry(knex) }
      }
    })
    const send = async (url, method = 'GET', body) => {
      const response = await fetch(`${baseUrl}${url}`, {
        method,
        headers: { accept: jsonapi, 'content-type': jsonapi },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(5000)
      })
      const text = await response.text()
      assert.equal(response.status, method === 'POST' ? 201 : 200, text)
      return { body: JSON.parse(text), location: response.headers.get('location') }
    }
    for (const id of ['0', 'part/one?x#% β', '__proto__', 'constructor']) {
      it(`follows resource and relationship links for ${JSON.stringify(id)}`, async () => {
        const expected = `/api/groups/${encodeURIComponent(id)}`
        const created = await send('/api/groups', 'POST', { data: { type: 'groups', id, attributes: { name: 'Parent' } } })
        assert.equal(created.location, expected)
        assert.equal(created.body.links.self, expected)
        assert.equal(created.body.data.links.self, expected)
        const child = await send('/api/items', 'POST', {
          data: { type: 'items', id, attributes: { name: 'Child' }, relationships: { group: { data: { type: 'groups', id } } } }
        })
        const fetched = await send(child.location)
        assert.equal(fetched.body.data.id, id)
        const relationship = fetched.body.data.relationships.group
        assert.equal(relationship.links.self, `/api/items/${encodeURIComponent(id)}/relationships/group`)
        assert.equal(relationship.links.related, `/api/items/${encodeURIComponent(id)}/group`)
        assert.deepEqual((await send(relationship.links.self)).body.data, { type: 'groups', id })
        assert.equal((await send(relationship.links.related)).body.data.id, id)
        const linkage = await send(`${created.location}/relationships/items`)
        assert.equal(linkage.body.links.related, `${expected}/items`)
        const reverse = await send(linkage.body.links.related)
        assert.deepEqual(reverse.body.data.map(record => record.id), [id])
      })
    }
  })
}

for (const connector of ['express', 'fastify']) {
  describe(`Real ${connector} connector options and request context (${storageMode.mode})`, () => {
    const opened = []
    const sendTo = async (app, method, url, body, headers = {}) => {
      headers = { accept: jsonapi, ...(body === undefined ? {} : { 'content-type': jsonapi }), ...headers }
      const response = await connectorClient(app, connector).send(method, url, { body, headers })
      return { status: response.status, headers: response.headers, body: response.text ? JSON.parse(response.text) : undefined }
    }
    const hostNotFound = (req, res) => res.status(404).json({ host: 'missing' })
    const build = async (connectorOptions = {}, { mount = true, trustProxy = false } = {}) => {
      const knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
      const connectorApp = await createConnectorApp(connector, { bodyLimit: 1024, trustProxy })
      const { app } = connectorApp
      opened.push({ knex, connectorApp })
      if (connector === 'express' && trustProxy) app.set('trust proxy', true)
      const api = await createConnectorParityApi(knex, { app, connector, transportHooks: false, connectorOptions, mount })
      assert.equal(api.anyapi ? 'anyapi' : 'knex', storageMode.mode)
      if (connector === 'express' && mount) app.use(hostNotFound)
      const seen = []
      await api.customize({
        hooks: {
          'transport:request': {
            functionName: 'record-request-context',
            handler: ({ context }) => { seen.push({ request: context.request, path: context.transport.request.path }) }
          }
        }
      })
      const send = (...args) => sendTo(app, ...args)
      const seed = async name => (await api.resources.countries.post({
        document: createJsonApiDocument('countries', { name }), format: 'jsonapi', returning: 'full'
      })).data
      return { api, app, send, seed, seen }
    }
    // Most tests need only the default options, so they share one build; seen is reset per test.
    let shared
    before(async () => { shared = await build() })
    beforeEach(() => { shared.seen.length = 0 })
    after(async () => {
      for (const { knex, connectorApp } of opened) {
        try { await connectorApp.close() } finally {
          try { await knex.destroy() } finally { storageMode.clearRegistry(knex) }
        }
      }
    })

    it('serves routes and links under a mount path given with a trailing slash', async () => {
      const { send } = await build({ mountPath: '/api/' })
      const created = await send('POST', '/api/countries', createJsonApiDocument('countries', { name: 'Slash' }))
      assert.equal(created.status, 201, JSON.stringify(created.body))
      assert.equal(created.headers.location, `/api/countries/${created.body.data.id}`)
      assert.equal((await send('GET', created.headers.location)).status, 200)
      assert.equal((await send('GET', '/api/countries')).status, 200)
    })

    it('gives transport hooks the request path without its query string', async () => {
      const { send, seen } = shared
      assert.equal((await send('GET', '/api/countries?page[size]=1')).status, 200)
      assert.deepEqual(seen.map(entry => entry.path), ['/api/countries'])
    })

    it('takes the client address and protocol from the framework, not from forwarding headers', async () => {
      const forwarded = {
        'x-forwarded-for': '203.0.113.9, 198.51.100.1',
        'x-real-ip': '203.0.113.10',
        'cf-connecting-ip': '203.0.113.11',
        'x-forwarded-proto': 'https'
      }
      const direct = shared
      assert.equal((await direct.send('GET', '/api/countries', undefined, forwarded)).status, 200)
      assert.match(direct.seen[0].request.ip, /^(::ffff:)?127\.0\.0\.1$|^::1$/)
      assert.equal(direct.seen[0].request.protocol, 'http')
      // A host that trusts its proxy gets the forwarded values through the framework.
      const proxied = await build({}, { trustProxy: true })
      assert.equal((await proxied.send('GET', '/api/countries', undefined, forwarded)).status, 200)
      assert.equal(proxied.seen[0].request.ip, '203.0.113.9')
      assert.equal(proxied.seen[0].request.protocol, 'https')
    })

    it('builds the same token, its source and cookies from the request on every connector', async () => {
      const { send, seen } = shared
      const cases = [
        [{ authorization: 'Bearer abc', cookie: 'authjs.session-token=s; a="b"' }, 'abc', 'header', { 'authjs.session-token': 's', a: 'b' }],
        [{ cookie: 'authjs.session-token=s' }, 's', 'cookie', { 'authjs.session-token': 's' }],
        [{ cookie: '__Secure-authjs.session-token=t; authjs.session-token=s' }, 't', 'cookie', { '__Secure-authjs.session-token': 't', 'authjs.session-token': 's' }],
        [{ authorization: 'Basic abc' }, null, undefined, {}]
      ]
      for (const [headers] of cases) assert.equal((await send('GET', '/api/countries', undefined, { 'user-agent': 'parity-agent', ...headers })).status, 200)
      assert.deepEqual(seen.map(({ request }) => ({ token: request.token, tokenSource: request.tokenSource, cookies: request.cookies, method: request.method, userAgent: request.userAgent })),
        cases.map(([, token, tokenSource, cookies]) => ({ token, tokenSource, cookies, method: 'GET', userAgent: 'parity-agent' })))
    })

    it('sends only the validator ETag and leaves If-None-Match unanswered', async () => {
      const { send } = await build({ httpValidators: true })
      const created = await send('POST', '/api/countries', createJsonApiDocument('countries', { name: 'Tagged' }))
      assert.equal(created.status, 201)
      assert.equal(created.headers.etag, undefined)
      const url = `/api/countries/${created.body.data.id}`
      const read = await send('GET', url)
      assert.match(read.headers.etag, /^"jra1-/)
      const again = await send('GET', url, undefined, { 'if-none-match': read.headers.etag })
      assert.equal(again.status, 200)
      assert.equal(again.body.data.id, created.body.data.id)
      const patched = await send('PATCH', url, createJsonApiDocument('countries', { name: 'Retagged' }))
      assert.equal(patched.status, 200)
      assert.equal(patched.headers.etag, undefined)
      const missing = await send('GET', '/api/countries/987654')
      assert.equal(missing.status, 404)
      assert.equal(missing.headers.etag, undefined)
      const plain = shared
      const unvalidated = await plain.send('GET', '/api/countries')
      assert.equal(unvalidated.status, 200)
      assert.equal(unvalidated.headers.etag, undefined)
    })

    it('refuses connector options it cannot honour', async () => {
      const install = async (connectorOptions, { fileHandling = false } = {}) => {
        const knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
        const connectorApp = await createConnectorApp(connector)
        const { app } = connectorApp
        opened.push({ knex, connectorApp })
        return createConnectorParityApi(knex, { app, connector, transportHooks: false, connectorOptions, mount: false, fileHandling })
      }
      if (connector === 'fastify') {
        for (const app of [undefined, {}]) {
          await assert.rejects(install({ app }), { message: 'FastifyPlugin requires a Fastify instance in pluginOptions.app.' })
        }
        return
      }
      await assert.rejects(install({ fileParser: 'nope' }, { fileHandling: true }), { message: 'fileParser must be busboy, formidable, or a detector factory' })
      await assert.rejects(install({ fileParser: () => ({ name: 'partial', detect () { return false } }) }, { fileHandling: true }), { message: 'File detector must have name, detect() and parse()' })
      const calls = []
      const factory = options => { calls.push(options); return { name: 'custom', detect: () => false, parse: async () => ({}) } }
      await install({ fileParser: factory, fileParserOptions: { maxFiles: 1 } }, { fileHandling: true })
      assert.deepEqual(calls, [{ maxFiles: 1 }])
    })

    it('refuses at install an option it does not take and a value it cannot use, naming the option', async () => {
      const install = async connectorOptions => {
        const knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
        const connectorApp = await createConnectorApp(connector)
        opened.push({ knex, connectorApp })
        return createConnectorParityApi(knex, { app: connectorApp.app, connector, transportHooks: false, connectorOptions, mount: false })
      }
      const plugin = connector === 'express' ? 'ExpressPlugin' : 'FastifyPlugin'
      const known = connector === 'express'
        ? 'mountPath, publicBaseUrl, strictContentType, handle404, httpValidators, requestSizeLimit, enableFileUploads, fileParser, fileParserOptions, router, middleware'
        : 'app, mountPath, publicBaseUrl, strictContentType, handle404, httpValidators'
      const refusal = (fields, message) => error => {
        assert.equal(error.code, 'REST_API_VALIDATION', `${error?.name}: ${error?.message}`)
        assert.deepEqual(error.details.fields, fields)
        assert.equal(error.message, message)
        return true
      }
      await assert.rejects(install({ mountpath: '/v1' }),
        refusal(['mountpath'], `${plugin}: unknown option 'mountpath' (did you mean 'mountPath'?). It takes: ${known}`))
      for (const [options, field, message] of [
        [{ mountPath: 'api' }, 'mountPath', `${plugin}: mountPath must be a path starting with '/', such as '/api' (got 'api')`],
        [{ mountPath: 42 }, 'mountPath', `${plugin}: mountPath must be a path starting with '/', such as '/api' (got 42)`],
        [{ publicBaseUrl: 7 }, 'publicBaseUrl', `${plugin}: publicBaseUrl must be a string such as 'https://api.example.com/api' (got 7)`],
        [{ strictContentType: 'false' }, 'strictContentType', `${plugin}: strictContentType must be true or false (got 'false')`],
        [{ handle404: 0 }, 'handle404', `${plugin}: handle404 must be true or false (got 0)`],
        [{ httpValidators: 'yes' }, 'httpValidators', `${plugin}: httpValidators must be true or false (got 'yes')`]
      ]) await assert.rejects(install(options), refusal([field], message))
      if (connector === 'fastify') {
        await assert.rejects(install({ requestSizeLimit: '10mb' }), refusal(['requestSizeLimit'],
          `FastifyPlugin: unknown option 'requestSizeLimit' (set the body limit on the Fastify instance: fastify({ bodyLimit })). It takes: ${known}`))
        return
      }
      for (const requestSizeLimit of ['5 MB max', '10 megabytes', 0, -1, true]) {
        const shown = typeof requestSizeLimit === 'string' ? `'${requestSizeLimit}'` : String(requestSizeLimit)
        await assert.rejects(install({ requestSizeLimit }), refusal(['requestSizeLimit'],
          `ExpressPlugin: requestSizeLimit must be a positive byte count or a size such as '1mb' or '500kb' (got ${shown})`))
      }
      await assert.rejects(install({ enableFileUploads: 'yes' }), refusal(['enableFileUploads'], "ExpressPlugin: enableFileUploads must be true or false (got 'yes')"))
      await assert.rejects(install({ middleware: { beforeAll: () => {} } }), refusal(['middleware'],
        'ExpressPlugin: middleware must be { beforeAll: [middleware functions] } (got an object)'))
      await assert.rejects(install({ router: {} }), refusal(['router'], 'ExpressPlugin: router must be an Express router (got an object)'))
      await install({ requestSizeLimit: '2mb', mountPath: '/v2/' })
    })

    it('refuses an install order that would leave multipart uploads off', async () => {
      const install = async (connectorOptions, { fileHandling = false } = {}) => {
        const knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
        const connectorApp = await createConnectorApp(connector)
        opened.push({ knex, connectorApp })
        return createConnectorParityApi(knex, { app: connectorApp.app, connector, transportHooks: false, connectorOptions, mount: false, fileHandling })
      }
      if (connector === 'fastify') {
        // Fastify takes no multipart uploads, so file handling may come after it.
        await (await install({})).use(FileHandlingPlugin)
        return
      }
      await assert.rejects((await install({})).use(FileHandlingPlugin), {
        message: 'Install FileHandlingPlugin before ExpressPlugin: the connector sets up multipart parsing when it is installed, so in this order uploads stay off'
      })
      await assert.rejects(install({ enableFileUploads: true }), {
        message: 'ExpressPlugin: enableFileUploads: true needs FileHandlingPlugin, installed before ExpressPlugin'
      })
      await (await install({ enableFileUploads: false })).use(FileHandlingPlugin)
      await install({ enableFileUploads: true }, { fileHandling: true })
    })

    it('leaves unknown paths under the mount path to the host when handle404 is false', async () => {
      const { app, send } = await build({ handle404: false })
      const unknown = await send('GET', '/api/unknown')
      assert.equal(unknown.status, 404)
      assert.equal(unknown.body?.errors, undefined, JSON.stringify(unknown.body))
      if (connector === 'express') assert.deepEqual(unknown.body, { host: 'missing' })
      else assert.equal((await app.inject({ method: 'GET', url: '/api/unknown' })).json().statusCode, 404)
      const handled = shared
      assert.equal((await handled.send('GET', '/api/unknown')).body.errors[0].status, '404')
    })

    it('reports the request host and port from the Host header', async () => {
      const { send, seen } = shared
      assert.equal((await send('GET', '/api/countries', undefined, { host: 'example.test:8443' })).status, 200)
      assert.equal((await send('GET', '/api/countries', undefined, { host: 'example.test' })).status, 200)
      assert.deepEqual([seen[0].request.hostname, seen[0].request.port], ['example.test', 8443])
      assert.equal(seen[1].request.hostname, 'example.test')
      assert.ok(Number.isInteger(seen[1].request.port), String(seen[1].request.port))
    })

    it('answers 404 for an unknown relationship', async () => {
      const { send, seed } = shared
      const country = await seed('Country')
      for (const url of [`/api/countries/${country.id}/nonexistent`, `/api/countries/${country.id}/relationships/nonexistent`]) {
        const response = await send('GET', url)
        assert.equal(response.status, 404, JSON.stringify(response.body))
        assert.equal(response.body.errors[0].status, '404')
      }
    })

    it('points validation errors at the failing document member', async () => {
      const { send } = shared
      const response = await send('POST', '/api/countries', createJsonApiDocument('countries', { name: 'x'.repeat(61) }))
      assert.equal(response.status, 422, JSON.stringify(response.body))
      assert.deepEqual(response.body.errors.map(error => error.source), [{ pointer: '/data/attributes/name' }])
    })

    if (connector === 'express') {
      it('runs middleware.beforeAll once per API request and never outside the mount path', async () => {
        const calls = []
        const { api, send } = await build({ middleware: { beforeAll: [(req, res, next) => { calls.push(`${req.method} ${req.path}`); next() }] } })
        await api.use(CorsPlugin, { origin: '*' })
        assert.equal((await send('GET', '/api/countries')).status, 200)
        assert.deepEqual(calls, ['GET /api/countries'])
        assert.equal((await send('GET', '/outside')).status, 404)
        assert.deepEqual(calls, ['GET /api/countries'])
      })

      it('keeps a JSON body a host parser already read, whatever its declared length', async () => {
        // The host's own parser, before the connector's, takes bodies up to 5mb; the connector's limit is 1024 bytes.
        const hostParser = express.json({ limit: '5mb', type: [jsonapi, 'application/json'] })
        const { api, send } = await build({ middleware: { beforeAll: [hostParser] } })
        const padded = JSON.stringify(createJsonApiDocument('countries', { name: 'Hosted' })) + ' '.repeat(4096)
        const response = await send('POST', '/api/countries', padded)
        assert.equal(response.status, 201, JSON.stringify(response.body))
        assert.deepEqual((await api.resources.countries.query({ format: 'jsonapi' })).data.map(record => record.attributes.name), ['Hosted'])
      })

      it('answers a JSON body of a charset it does not read with 415, at any declared length', async () => {
        const { api, send } = await build()
        const answers = []
        for (const size of [16, 4096]) {
          const body = JSON.stringify(createJsonApiDocument('countries', { name: 'Latin' })) + ' '.repeat(size)
          const response = await send('POST', '/api/countries', body, { 'content-type': 'application/json; charset=latin1' })
          answers.push([size, response.status, response.body.errors[0].detail])
        }
        assert.deepEqual(answers, [[16, 415, 'unsupported charset "LATIN1"'], [4096, 415, 'unsupported charset "LATIN1"']])
        assert.deepEqual((await api.resources.countries.query()).data, [])
      })

      it('names in its 413 the limit body-parser applies, however the limit is spelled', async () => {
        // body-parser reads a size it cannot match with its unit as the leading digits in bytes: '2kb ' is 2 bytes.
        for (const [requestSizeLimit, limit] of [['2kb', 2048], ['2 kb', 2048], ['2kb ', 2], [' 2kb', 2]]) {
          const { send } = await build({ requestSizeLimit })
          const details = []
          for (const size of [limit + 1, 4096]) {
            const body = '"' + 'x'.repeat(size) + '"'
            const response = await send('POST', '/api/countries', body)
            details.push([size, response.status, response.body.errors[0].detail])
          }
          const refusal = `The request body is larger than this API accepts (${limit} bytes); send a smaller body`
          assert.deepEqual(details, [[limit + 1, 413, refusal], [4096, 413, refusal]], `requestSizeLimit '${requestSizeLimit}'`)
        }
      })

      it('does not turn an unparsed multipart body into an empty write when uploads are off', async () => {
        const { api, app, seed } = await build({ strictContentType: false, enableFileUploads: false })
        const country = await seed('Original')
        const response = await request(app).patch(`/api/countries/${country.id}`).set('accept', jsonapi).field('name', 'Multipart')
        assert.equal(response.status, 422, response.text)
        assert.equal((await api.resources.countries.get({ id: country.id, format: 'jsonapi' })).data.attributes.name, 'Original')
      })

      it('looks a request up among its own resource\'s routes, however many resources there are', async () => {
        const measure = async count => {
          const knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
          const connectorApp = await createConnectorApp(connector)
          opened.push({ knex, connectorApp })
          const { app } = connectorApp
          const api = await createRouteDispatchApi(knex, { app, count })
          const last = `dispatch_${count - 1}`
          const { id } = (await api.resources[last].post({ document: createJsonApiDocument(last, { name: 'Last' }), format: 'jsonapi', returning: 'full' })).data
          // Every router layer, nested ones included, is an instance of one Layer class.
          const layer = Object.getPrototypeOf(api.http.express.router.stack[0])
          const match = layer.match
          let matches = 0
          layer.match = function (...args) { matches++; return match.apply(this, args) }
          const counted = async (method, url) => {
            matches = 0
            const response = await connectorClient(app, connector).send(method, url, { headers: { accept: jsonapi } })
            return { status: response.status, matches, allow: response.headers.allow?.split(/,\s*/).sort() }
          }
          try {
            const result = {
              read: await counted('GET', `/api/${last}/${id}`),
              otherCase: await counted('GET', `/api/${last.toUpperCase()}/${id}`),
              bulk: await counted('DELETE', `/api/${last}/bulk`),
              unknown: await counted('GET', '/api/unknown'),
              options: await counted('OPTIONS', `/api/${last}/${id}`)
            }
            // OPTIONS tries every route in turn, so Express's own Allow answer names them all.
            delete result.options.matches
            // A later route with another path stays between the routes before and after it.
            const answer = route => async () => ({ statusCode: 200, body: { meta: { route } } })
            await api.addRoute({ method: 'GET', path: '/api/dispatch_0/a/b/c', handler: answer('literal before') })
            await api.addRoute({ method: 'GET', path: '/api/:scope/a/b/c', handler: answer('generic') })
            await api.addRoute({ method: 'GET', path: '/api/dispatch_1/a/b/c', handler: answer('literal after') })
            result.order = []
            for (const scope of ['dispatch_0', 'dispatch_1']) result.order.push((await sendTo(app, 'GET', `/api/${scope}/a/b/c`)).body?.meta?.route)
            return result
          } finally { layer.match = match }
        }
        const small = await measure(2)
        const large = await measure(60)
        assert.deepEqual([small.read.status, small.otherCase.status, small.bulk.status, small.unknown.status, small.options.status], [200, 200, 422, 404, 200])
        assert.deepEqual(small.options.allow, ['DELETE', 'GET', 'HEAD', 'PATCH', 'PUT'])
        assert.deepEqual(small.order, ['literal before', 'generic'])
        // The layers a request tests are the same at both sizes.
        assert.deepEqual(large, small, JSON.stringify({ small, large }))
      })

      it('mounts a caller router under an Express prefix with middleware before the JSON:API 404', async () => {
        const router = express.Router()
        const { api, app, send, seed } = await build({ router }, { mount: false })
        api.http.express.beforeNotFound((req, res, next) => req.path === '/api/custom' ? res.json({ custom: true }) : next())
        api.http.express.mount(app, '/v1')
        app.use(hostNotFound)
        await seed('Mounted')
        const list = await send('GET', '/v1/api/countries')
        assert.equal(list.status, 200, JSON.stringify(list.body))
        assert.deepEqual(list.body.data.map(record => record.attributes.name), ['Mounted'])
        assert.deepEqual((await send('GET', '/v1/api/custom')).body, { custom: true })
        const unknown = await send('GET', '/v1/api/unknown')
        assert.equal(unknown.status, 404)
        assert.equal(unknown.headers['content-type'], jsonapi)
        assert.equal(unknown.body.errors[0].status, '404')
        assert.deepEqual((await send('GET', '/api/countries')).body, { host: 'missing' })
      })
    }
  })
}
