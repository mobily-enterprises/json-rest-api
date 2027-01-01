import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import express from 'express'
import { Server } from 'socket.io'
import { RestApiValidationError, RestApiWriteError, RestApiResourceError } from '../lib/rest-api-errors.js'
import { storageMode } from './helpers/storage-mode.js'

// Loaded whole, so each test below fails on its own when its helper is missing.
const testUtils = await import('./helpers/test-utils.js')
const testDatabase = await import('./helpers/test-database.js')
const conformance = await import('./fixtures/conformance.js')
const http = await import('./helpers/http.js')
const socketio = await import('./helpers/socketio.js')
const generatedCases = await import('./helpers/generated-cases.js')

describe('Refusal matchers', () => {
  const validation = new RestApiValidationError('Name is too long', {
    fields: ['data.name'], violations: [{ field: 'data.name', rule: 'max' }]
  })
  const wrapped = new RestApiWriteError('Write failed', { cause: new Error('outer', { cause: validation }), transactionOutcome: 'rolledBack' })

  it('refusalOf finds the refusal of a type anywhere in the cause chain, or nothing', () => {
    assert.equal(testUtils.refusalOf(wrapped, RestApiValidationError), validation)
    assert.equal(testUtils.refusalOf(wrapped, RestApiResourceError), undefined)
  })

  it('refusedAt accepts the named field and rule, and refuses another field, rule or message', () => {
    assert.equal(testUtils.refusedAt('data.name', { rule: 'max', message: /too long/ })(wrapped), true)
    assert.throws(() => testUtils.refusedAt('data.title')(wrapped), /data\.title/)
    assert.throws(() => testUtils.refusedAt('data.name', { rule: 'required' })(wrapped), /required/)
    assert.throws(() => testUtils.refusedAt('data.name', { message: /missing/ })(wrapped))
    assert.throws(() => testUtils.refusedAt('data.name')(new Error('plain')), /RestApiValidationError/)
  })
})

describe('One database for refused registrations', () => {
  const database = testDatabase.useRefusalDatabase?.()

  let first
  it('opens one database for the describe and gives its knex to each test', async () => {
    assert.ok(database, 'useRefusalDatabase returns the database holder')
    first = database.knex
    assert.equal(await first.schema.hasTable('no_such_table'), false)
  })

  it('gives the next test the same database', () => {
    assert.equal(database.knex, first)
  })
})

describe('Seed once while tests only read', () => {
  let fixture
  after(async () => { await fixture?.close() })

  it('reseeds only after a write through the fixture, and then back to the seed alone', async () => {
    fixture = await conformance.createConformanceFixture()
    let seeds = 0
    const seeding = fixture.seedOnce(async () => {
      seeds++
      await fixture.seed('groups', { name: 'Seeded' })
    })
    await seeding.ensure()
    await seeding.ensure()
    assert.equal(seeds, 1, 'a read-only test reuses the seed')
    assert.equal(await fixture.count('groups'), 1)
    await fixture.seed('groups', { name: 'Written by a test' })
    await seeding.ensure()
    assert.equal(seeds, 2, 'a write through the fixture marks the seed changed')
    assert.equal(await fixture.count('groups'), 1)
    await fixture.api.resources.groups.post({ format: 'jsonapi', returning: 'minimal', document: { data: { type: 'groups', attributes: { name: 'Written through the API' } } } })
    await seeding.ensure()
    assert.equal(seeds, 3, 'a write outside the fixture\'s helpers marks the seed changed too')
  })
})

describe('Connector app and client', () => {
  for (const connector of ['express', 'fastify']) {
    it(`sends requests to a ${connector} app and reads status, headers and body`, async () => {
      const connectorApp = await http.createConnectorApp(connector)
      try {
        const { app } = connectorApp
        if (connector === 'express') {
          app.use(express.json({ type: ['application/json', 'application/vnd.api+json'] }))
          app.post('/echo', (req, res) => res.status(201).set('x-seen', 'yes').json({ got: req.body }))
        } else app.post('/echo', async (req, reply) => reply.code(201).header('x-seen', 'yes').send({ got: req.body }))
        await connectorApp.ready()
        const client = http.connectorClient(app, connector)
        const response = await client.send('POST', '/echo', { body: { a: 1 }, headers: { 'content-type': 'application/json' } })
        assert.equal(response.status, 201)
        assert.equal(response.headers['x-seen'], 'yes')
        assert.deepEqual(response.body, { got: { a: 1 } })
        assert.equal(JSON.parse(response.text).got.a, 1)
      } finally { await connectorApp.close() }
    })

    it(`fails a ${connector} request that gets no answer within the deadline, naming it`, async () => {
      const connectorApp = await http.createConnectorApp(connector)
      let release
      const held = new Promise(resolve => { release = resolve })
      try {
        const { app } = connectorApp
        if (connector === 'express') app.get('/held', async (req, res) => { await held; res.json({}) })
        else app.get('/held', async () => { await held; return {} })
        await connectorApp.ready()
        const started = Date.now()
        const client = http.connectorClient(app, connector, { timeout: { response: 200, deadline: 200 } })
        const name = connector === 'express' ? 'Express' : 'Fastify'
        await assert.rejects(client.send('GET', '/held?page=1'), { message: `${name} GET /held?page=1 did not answer within 200 ms` })
        assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`)
      } finally {
        release()
        await connectorApp.close()
      }
    })
  }
})

describe('Generated-case settings', () => {
  const { generatedCaseOptions } = generatedCases
  const withSettings = (settings, work) => {
    const saved = { FC_SEED: process.env.FC_SEED, FC_RUNS: process.env.FC_RUNS }
    try {
      for (const [name, value] of Object.entries({ ...saved, ...settings })) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      return work()
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  }
  it('uses the test\'s own seed and runs when unset, and a set seed as given', () => {
    assert.deepEqual(withSettings({ FC_SEED: undefined, FC_RUNS: undefined }, () => generatedCaseOptions(7, 40)), { seed: 7, numRuns: 40, verbose: true, includeErrorInReport: true, ...(process.env.FC_PATH ? { path: process.env.FC_PATH } : {}) })
    assert.equal(withSettings({ FC_SEED: '-12', FC_RUNS: '3' }, () => generatedCaseOptions(7)).seed, -12)
    assert.equal(withSettings({ FC_SEED: '-12', FC_RUNS: '3' }, () => generatedCaseOptions(7)).numRuns, 3)
  })
  it('refuses an empty or non-decimal FC_SEED or FC_RUNS, never reading it as 0', () => {
    for (const value of ['', ' ', '1e3', '0x10', '1.5']) {
      assert.throws(() => withSettings({ FC_SEED: value, FC_RUNS: undefined }, () => generatedCaseOptions(7)), { message: `FC_SEED must be a signed 32-bit integer (got '${value}'); unset it to use the test's own seed` }, JSON.stringify(value))
    }
    for (const value of ['', '0', '2e1']) {
      assert.throws(() => withSettings({ FC_SEED: undefined, FC_RUNS: value }, () => generatedCaseOptions(7)), { message: `FC_RUNS must be a positive integer (got '${value}'); unset it to use the test's own run count` }, JSON.stringify(value))
    }
  })
})

describe('Socket.IO connect helper', () => {
  it('connects with the given auth and transport, reports a refused connection, and closes every socket', async () => {
    const server = createServer()
    const io = new Server(server, { path: '/api/socket.io' })
    io.use((socket, next) => next(socket.handshake.auth.token === 'valid' ? undefined : new Error('Refused token')))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const socket = await socketio.connectSocket(server, { token: 'valid', transport: 'polling' })
      assert.equal(socket.connected, true)
      assert.equal(socket.io.engine.transport.name, 'polling')
      const error = await socketio.connectSocket(server, { token: 'wrong', expectError: true })
      assert.match(error.message, /Refused token/)
      socketio.closeSockets()
      assert.equal(socket.connected, false)
    } finally {
      io.close()
      if (server.listening) server.close()
    }
  })
})

describe('Storage-mode gates', () => {
  it('only(mode, reason) runs a describe in that storage mode and skips it, with its reason, in the other', () => {
    const other = storageMode.mode === 'knex' ? 'anyapi' : 'knex'
    assert.deepEqual(storageMode.only?.(storageMode.mode, 'pins its storage'), {})
    assert.deepEqual(storageMode.only?.(other, 'pins its storage'), { skip: `pins its storage; runs in the ${other} invocation` })
  })
})

describe('AnyAPI link table helpers', () => {
  it('count and clean the links a link table stands for, stored under its key or its inverse\'s', async () => {
    const { ensureAnyApiSchema } = await import('../plugins/core/lib/anyapi/schema-utils.js')
    const database = await testDatabase.createTestDatabase()
    const { knex } = database
    try {
      await ensureAnyApiSchema(knex)
      storageMode.registerLink(knex, 'helper_owner_targets', 'owners', 'targets', 'helpers:owners:targets', 'helpers:targets:owners', 'helpers')
      const link = (relationship, inverse, tenant = 'helpers') => ({
        tenant_id: tenant, relationship, inverse_relationship: inverse, left_resource: 'owners', left_id: '1', right_resource: 'targets', right_id: '1'
      })
      await knex('any_links').insert([
        link('helpers:owners:targets', 'helpers:targets:owners'),
        // Stored under the inverse key, as an edge the inverse side wrote, and with no marker.
        link('helpers:targets:owners', 'helpers:owners:targets'),
        link('helpers:targets:owners', null),
        link('helpers:other', null),
        link('helpers:owners:targets', null, 'other_tenant')
      ])
      assert.equal(await testUtils.countRecords(knex, 'helper_owner_targets', { storage: 'anyapi' }), 3)
      await testUtils.cleanTables(knex, ['helper_owner_targets'], { storage: 'anyapi' })
      assert.equal(await testUtils.countRecords(knex, 'helper_owner_targets', { storage: 'anyapi' }), 0)
      assert.equal(Number((await knex('any_links').count({ count: '*' }).first()).count), 2)
    } finally {
      try { await database.close() } finally { storageMode.clearRegistry(knex) }
    }
  })
})
