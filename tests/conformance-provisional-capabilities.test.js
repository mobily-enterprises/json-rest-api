import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import knexLib from 'knex'
import { ensureAnyApiSchema } from '../plugins/core/lib/anyapi/schema-utils.js'
import { inListLimit } from '../plugins/core/lib/querying/in-lists.js'
import { addProvisionalCapabilityResources, createProvisionalCapabilitiesApi, registerBlobResource } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { causesOf } from './helpers/test-utils.js'
import { RestApiDatabaseUnavailableError } from '../lib/rest-api-errors.js'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'

// A port nothing listens on: bound, read and released.
async function closedPort () {
  const server = net.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

const firstRow = result => databaseClient === 'pg' ? result.rows[0] : result[0][0]

// One database serves the file; it is made by the first describe that runs.
let database
after(async () => { await database?.close() })

// A Knex that starts at a closed port and moves to the file's live database on goLive(),
// as its connection is read again for every new connection.
async function provisionalKnex () {
  database ??= await createTestDatabase()
  const live = { ...JSON.parse(process.env.JSON_REST_API_TEST_CONNECTION), database: database.name }
  // The runner's servers listen on sockets; the closed port is reached by TCP instead.
  let target = { ...live, host: '127.0.0.1', port: await closedPort() }
  delete target.socketPath
  const knex = knexLib({ client: databaseClient, connection: () => ({ ...target, expirationChecker: () => true }), pool: { min: 0, max: 4 }, acquireConnectionTimeout: 5000 })
  return { knex, goLive () { target = live } }
}

describe(`Capabilities a start could not observe (${storageMode.mode})`, {
  skip: databaseClient.includes('sqlite') && 'SQLite opens a file: no server to start before'
}, () => {
  let knex, api, goLive
  const warnings = []
  const observations = []

  before(async () => {
    ({ knex, goLive } = await provisionalKnex())
    knex.on('query', ({ sql }) => { if (/version\(\)/i.test(sql)) observations.push(sql) })
    api = await createProvisionalCapabilitiesApi(knex, { logger: { warn: (...args) => warnings.push(args) } })
  })

  after(async () => { await knex?.destroy() })

  const addResources = () => addProvisionalCapabilityResources(api)

  it('starts unknown, observes again on each call while the database is away, then settles on the server\'s', async () => {
    const { capabilities } = api.knex
    assert.equal(capabilities.dbInfo.version, 'unknown')
    assert.match(capabilities.dbInfo.error, /ECONNREFUSED/)
    assert.equal(capabilities.windowFunctions, databaseClient === 'pg')
    assert.equal(inListLimit(knex), Infinity)
    const failures = () => warnings.filter(args => JSON.stringify(args).includes('version-observation'))
    assert.equal(failures().length, 1)

    if (!api.anyapi) {
      // Table storage adds resources without the database: calls while it is away each
      // observe again, concurrent ones through one attempt whose failure is logged.
      await addResources()
      const away = await Promise.allSettled(Array.from({ length: 4 }, () => api.resources.groups.query({})))
      assert.deepEqual(away.map(outcome => outcome.status), ['rejected', 'rejected', 'rejected', 'rejected'])
      // Each says the database is away, the driver's refusal kept as its cause.
      for (const { reason } of away) {
        assert.ok(reason instanceof RestApiDatabaseUnavailableError, reason?.stack)
        assert.deepEqual([reason.code, reason.message, reason.details], ['REST_API_DATABASE_UNAVAILABLE', 'The database is not reachable; retry shortly', { reason: 'unreachable' }])
        assert.ok(causesOf(reason).some(cause => cause.code === 'ECONNREFUSED'), reason.stack)
      }
      assert.equal(failures().length, 2)
      assert.match(JSON.stringify(failures()[1]), /ECONNREFUSED/)
      assert.equal(capabilities.dbInfo.version, 'unknown')
    }

    goLive()
    if (api.anyapi) {
      await ensureAnyApiSchema(knex)
      await addResources()
    }
    await api.resources.groups.createKnexTable()
    await api.resources.items.createKnexTable()
    observations.length = 0

    const pages = await Promise.all(Array.from({ length: 4 }, () => api.resources.groups.query({})))
    assert.deepEqual(pages.map(page => page.data), [[], [], [], []])
    assert.equal(observations.length, 1, 'Concurrent calls share one observation')

    const server = firstRow(await database.knex.raw('SELECT VERSION() AS version'))
    assert.equal(capabilities.dbInfo.version, server.version)
    assert.equal('error' in capabilities.dbInfo, false)
    assert.equal(capabilities.windowFunctions, true)
    if (databaseClient !== 'pg') {
      const settings = firstRow(await database.knex.raw('SELECT @@max_allowed_packet AS packet'))
      assert.equal(capabilities.dbInfo.maxAllowedPacket, Number(settings.packet))
    }
    if (/mariadb/i.test(server.version)) {
      const { threshold } = firstRow(await database.knex.raw('SELECT @@in_predicate_conversion_threshold AS threshold'))
      assert.equal(capabilities.dbInfo.inPredicateConversionThreshold, Number(threshold))
      if (Number(threshold) > 0) assert.equal(inListLimit(knex), Number(threshold) - 1)
    }
    assert.equal(failures().length, api.anyapi ? 1 : 2)

    // Settled: a per-parent include limit runs, and no call observes again.
    const group = await api.resources.groups.post({ format: 'plain', data: { name: 'Group' } })
    for (const name of ['Beta', 'Alpha']) await api.resources.items.post({ format: 'plain', data: { name, group: group.id } })
    const result = await api.resources.groups.query({ queryParams: { include: ['items'] } })
    assert.deepEqual(result.included.map(item => item.attributes.name), ['Alpha'])
    assert.equal(observations.length, 1)
  })
})

// Registration refuses blobs larger than max_allowed_packet holds; an API that
// started before the server answered refuses them once its capabilities settle.
describe(`Blob packet refusal after a provisional start (${storageMode.mode})`, {
  skip: (!['mysql2', 'mysql', 'mariadb'].includes(databaseClient) && 'MySQL and MariaDB only') || (storageMode.isAnyApi() && 'AnyAPI storage keeps no blobs')
}, () => {
  let knex, goLive
  before(async () => { ({ knex, goLive } = await provisionalKnex()) })
  after(async () => { await knex?.destroy() })

  it('refuses every call once the settled max_allowed_packet cannot hold the blobs', async () => {
    const packet = Number(firstRow(await database.knex.raw('SELECT @@max_allowed_packet AS packet')).packet)
    const api = await registerBlobResource(knex, { scan: { type: 'blob', maxBytes: packet } })
    assert.equal(api.knex.capabilities.dbInfo.version, 'unknown')
    goLive()
    for (let call = 0; call < 2; call++) {
      await assert.rejects(api.resources.scans.query({}), error => causesOf(error).some(reason => /max_allowed_packet/.test(reason.message)))
    }
  })
})
