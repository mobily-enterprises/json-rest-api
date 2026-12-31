import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createConnectorParityApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { databaseClient } from './helpers/test-database.js'
import { connectorClient, createConnectorApp } from './helpers/http.js'
import { writeConflict } from './helpers/test-utils.js'
import { RestApiDatabaseUnavailableError } from '../lib/rest-api-errors.js'

const tables = { countries: 'connector_countries', cities: 'connector_cities' }
const headers = { accept: 'application/vnd.api+json', 'content-type': 'application/vnd.api+json' }
const country = name => JSON.stringify({ data: { type: 'countries', attributes: { name } } })
const CONFLICT = 'Another transaction changed or locked the same records at the same moment, so the database refused this one; retry it'

// What each database's driver raises, as the driver shapes it: the database is the edge here.
const driverErrors = {
  'a PostgreSQL deadlock': () => Object.assign(new Error('deadlock detected PRIVATE_ROW_TEXT'), { code: '40P01', severity: 'ERROR' }),
  'a PostgreSQL serialization failure': () => Object.assign(new Error('could not serialize access PRIVATE_ROW_TEXT'), { code: '40001', severity: 'ERROR' }),
  'a PostgreSQL lock timeout': () => Object.assign(new Error('canceling statement due to lock timeout PRIVATE_ROW_TEXT'), { code: '55P03', severity: 'ERROR' }),
  'a MySQL deadlock': () => Object.assign(new Error('Deadlock found PRIVATE_ROW_TEXT'), { code: 'ER_LOCK_DEADLOCK', errno: 1213, sqlState: '40001' }),
  'a MySQL lock wait timeout': () => Object.assign(new Error('Lock wait timeout exceeded PRIVATE_ROW_TEXT'), { code: 'ER_LOCK_WAIT_TIMEOUT', errno: 1205, sqlState: 'HY000' }),
  'a busy SQLite database': () => Object.assign(new Error('database is locked PRIVATE_ROW_TEXT'), { code: 'SQLITE_BUSY' })
}
const unavailableErrors = {
  'a refused connection': [() => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED', errno: -111 }), 'The database is not reachable; retry shortly'],
  'a dropped PostgreSQL connection': [() => new Error('Connection terminated unexpectedly'), 'The database is not reachable; retry shortly'],
  'a PostgreSQL shutdown': [() => Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01', severity: 'FATAL' }), 'The database is not reachable; retry shortly'],
  'a statement timeout': [() => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014', severity: 'ERROR' }), 'The database did not answer in time; retry shortly']
}
// Errors the same request meets again however often it is retried: no conflict, no outage.
const lastingErrors = {
  'a PostgreSQL protocol violation': () => Object.assign(new Error('bind message has 4464 parameter formats but 0 parameters PRIVATE_ROW_TEXT'), { code: '08P01', severity: 'ERROR' })
}

for (const connector of ['express', 'fastify']) {
  describe(`Database refusals over HTTP, ${connector} (${storageMode.mode})`, () => {
    let fixture, app, connectorApp, failure
    const send = (method, url, body) => connectorClient(app, connector).send(method, url, { body, headers })

    before(async () => {
      connectorApp = await createConnectorApp(connector)
      app = connectorApp.app
      fixture = await createConformanceFixture({ createApi: createConnectorParityApi, tables, apiOptions: { app, connector } })
      const fail = () => { if (failure) throw failure() }
      await fixture.api.customize({
        hooks: {
          beforeDataCallPost: { functionName: 'database-refusal-post', handler: fail },
          beforeDataQuery: { functionName: 'database-refusal-query', handler: fail }
        }
      })
      await connectorApp.ready()
    })
    beforeEach(async () => { failure = undefined; await fixture.reset() })
    after(async () => { await connectorApp?.close(); await fixture?.close() })

    for (const [name, error] of Object.entries(driverErrors)) {
      it(`answers a write that meets ${name} with 409 and a retry, saving nothing`, async () => {
        failure = error
        const response = await send('POST', '/api/countries', country('Lost race'))
        assert.equal(response.status, 409, response.text)
        assert.equal(response.headers['retry-after'], undefined)
        assert.ok(!response.text.includes('PRIVATE_ROW_TEXT'), response.text)
        const [answer] = response.body.errors
        assert.deepEqual([answer.code, answer.title, answer.detail, answer.meta], ['REST_API_WRITE_CONFLICT', 'Write Conflict', CONFLICT, { transactionOutcome: 'rolledBack' }])
        await assert.rejects(fixture.api.resources.countries.post({ data: { name: 'Lost race' } }), writeConflict([error().code]))
        failure = undefined
        assert.equal(await fixture.count('countries'), 0)
      })
    }

    for (const [name, [error, detail]] of Object.entries(unavailableErrors)) {
      it(`answers a read and a write that meet ${name} with 503 and no driver text`, async () => {
        failure = error
        for (const [method, body] of [['GET'], ['POST', country('Away')]]) {
          const response = await send(method, '/api/countries', body)
          assert.equal(response.status, 503, `${method}: ${response.text}`)
          assert.equal(response.headers['retry-after'], '1', method)
          const [answer] = response.body.errors
          assert.deepEqual([answer.code, answer.title, answer.detail], ['REST_API_DATABASE_UNAVAILABLE', 'Service Unavailable', detail], method)
        }
        // A JS caller gets the typed error, the driver's as its cause.
        await assert.rejects(fixture.api.resources.countries.query({}), refusal => {
          assert.ok(refusal instanceof RestApiDatabaseUnavailableError, refusal.stack)
          assert.equal(refusal.cause.message, error().message)
          return true
        })
        failure = undefined
        assert.equal(await fixture.count('countries'), 0)
      })
    }

    for (const [name, error] of Object.entries(lastingErrors)) {
      it(`answers a read and a write that meet ${name} with 500, never a retry`, async () => {
        failure = error
        for (const [method, body] of [['GET'], ['POST', country('Again')]]) {
          const response = await send(method, '/api/countries', body)
          assert.equal(response.status, 500, `${method}: ${response.text}`)
          assert.deepEqual(response.body.errors.map(answer => answer.detail), ['An unexpected error occurred'], method)
        }
        await assert.rejects(fixture.api.resources.countries.query({}), refusal => {
          assert.equal(refusal.code, error().code, refusal.stack)
          return true
        })
        failure = undefined
        assert.equal(await fixture.count('countries'), 0)
      })
    }
  })
}

describe(`A connection pool with none free (${storageMode.mode})`, () => {
  let fixture, app, connectorApp
  before(async () => {
    connectorApp = await createConnectorApp('express')
    app = connectorApp.app
    fixture = await createConformanceFixture({
      createApi: createConnectorParityApi,
      tables,
      apiOptions: { app, connector: 'express' },
      databaseOptions: { maxConnections: 1, acquireConnectionTimeout: 300 }
    })
  })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await connectorApp?.close(); await fixture?.close() })

  it('answers 503 while every connection is taken, and serves again once one is free', async () => {
    const held = await fixture.knex.client.acquireConnection()
    try {
      for (const [method, body] of [['GET'], ['POST', country('Waiting')]]) {
        const response = await connectorClient(app, 'express').send(method, '/api/countries', { body, headers })
        assert.equal(response.status, 503, `${method}: ${response.text}`)
        assert.equal(response.headers['retry-after'], '1', method)
        const [answer] = response.body.errors
        assert.deepEqual([answer.code, answer.detail], ['REST_API_DATABASE_UNAVAILABLE', 'The database did not answer in time; retry shortly'], method)
      }
      await assert.rejects(fixture.api.resources.countries.query({}), error => {
        assert.ok(error instanceof RestApiDatabaseUnavailableError, error.stack)
        assert.equal(error.details.reason, 'timeout')
        assert.equal(error.cause.name, 'KnexTimeoutError')
        return true
      })
    } finally {
      await fixture.knex.client.releaseConnection(held)
    }
    const response = await connectorClient(app, 'express').send('POST', '/api/countries', { body: country('Served'), headers })
    assert.equal(response.status, 201, response.text)
    assert.equal(await fixture.count('countries'), 1)
  })
})

// SQLite has one writer, and busy_timeout 0 refuses a second at once: a real lost race.
describe(`A write while another SQLite connection writes (${storageMode.mode})`, { skip: databaseClient !== 'better-sqlite3' && 'SQLite only: native lost races are proven in conformance-transactions' }, () => {
  let fixture, app, connectorApp
  before(async () => {
    connectorApp = await createConnectorApp('express')
    app = connectorApp.app
    fixture = await createConformanceFixture({ createApi: createConnectorParityApi, tables, apiOptions: { app, connector: 'express' }, databaseOptions: { concurrent: true, maxConnections: 4 } })
  })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await connectorApp?.close(); await fixture?.close() })

  it('answers the loser 409 with a retry, and the retry succeeds once the writer commits', async () => {
    const send = () => connectorClient(app, 'express').send('POST', '/api/countries', { body: country('Second'), headers })
    await fixture.api.transaction(async transaction => {
      await fixture.api.resources.countries.post({ data: { name: 'First' }, transaction })
      const response = await send()
      assert.equal(response.status, 409, response.text)
      assert.deepEqual([response.body.errors[0].code, response.body.errors[0].detail], ['REST_API_WRITE_CONFLICT', CONFLICT])
    })
    assert.equal(await fixture.count('countries'), 1)
    assert.equal((await send()).status, 201)
    assert.equal(await fixture.count('countries'), 2)
  })
})
