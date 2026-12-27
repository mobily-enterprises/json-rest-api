import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from '../fixtures/conformance.js'
import { createConformanceApi } from '../fixtures/api-configs.js'
import { createTestDatabase, databaseClient } from '../helpers/test-database.js'
import { storageMode } from '../helpers/storage-mode.js'
import { ensureAnyApiSchema } from '../../plugins/core/lib/anyapi/schema-utils.js'
import { hasKnexTableIndex } from '../../plugins/core/lib/dbIntrospection.js'

describe(`Disposable database (${databaseClient}, ${storageMode.mode})`, () => {
  let observer
  before(async () => { observer = await createTestDatabase() })
  after(async () => { await observer?.close() })

  const databaseNames = async () => {
    if (databaseClient === 'better-sqlite3') return []
    const knex = observer.knex
    const rows = databaseClient === 'pg'
      ? await knex('pg_database').select('datname as name').where('datname', 'like', `jra_test_${process.pid}_%`)
      : await knex('information_schema.schemata').select('SCHEMA_NAME as name').where('SCHEMA_NAME', 'like', `jra_test_${process.pid}_%`)
    return rows.map(row => row.name).sort()
  }

  it('uses the requested real driver and executes a server query', async () => {
    assert.equal(observer.knex.client.config.client, databaseClient)
    const sql = databaseClient === 'better-sqlite3' ? 'sqlite_version()' : 'version()'
    const row = await observer.knex.first(observer.knex.raw(`${sql} as version`))
    assert.equal(typeof row.version, 'string')
    if (databaseClient === 'pg') assert.match(row.version, /PostgreSQL/)
    // MySQL and MariaDB runs both use mysql2; the runner checks that the server is the one asked for.
  })

  it('isolates identical resource names, resets, and teardown between fixtures', async () => {
    const baseline = await databaseNames()
    const left = await createConformanceFixture()
    let right
    try {
      right = await createConformanceFixture()
      if (databaseClient !== 'better-sqlite3') assert.notEqual(left.databaseName, right.databaseName)
      await left.seed('groups', { name: 'Left' })
      await right.seed('groups', { name: 'Right' })
      assert.deepEqual((await left.api.resources.groups.query()).data.map(row => row.attributes.name), ['Left'])
      await left.reset()
      await left.close()
      assert.deepEqual((await right.api.resources.groups.query()).data.map(row => row.attributes.name), ['Right'])
      assert.equal(right.storage, storageMode.mode)
    } finally {
      try { await left.close() } finally { await right?.close() }
    }
    assert.deepEqual(await databaseNames(), baseline)
  })

  it('drops its database when API initialization fails after creating tables', async () => {
    const baseline = await databaseNames()
    const failure = new Error('Injected API initialization failure')
    await assert.rejects(createConformanceFixture({
      createApi: async (knex, options) => {
        await createConformanceApi(knex, options)
        throw failure
      }
    }), error => error === failure)
    assert.deepEqual(await databaseNames(), baseline)
  })

  it('reuses and restores the canonical unique index without aborting a borrowed transaction', async () => {
    const database = await createTestDatabase()
    const index = 'any_records_tenant_resource_logical_id_unique'
    const columns = ['tenant_id', 'resource', 'logical_id']
    try {
      await ensureAnyApiSchema(database.knex)
      assert.equal(await hasKnexTableIndex(database.knex, 'any_records', index), true)
      await database.knex.schema.table('any_records', table => table.dropUnique(columns, index))
      assert.equal(await hasKnexTableIndex(database.knex, 'any_records', index), false)
      await ensureAnyApiSchema(database.knex)
      await database.knex.transaction(async transaction => {
        await ensureAnyApiSchema(transaction)
        assert.equal(transaction.isCompleted(), false)
        assert.equal(await hasKnexTableIndex(transaction, 'any_records', index), true)
        await transaction('any_records').insert({ tenant_id: 'index-test', resource: 'groups', logical_id: '1' })
      })
      // Refused by that index, not by any other error.
      const duplicate = {
        'better-sqlite3': error => error.code === 'SQLITE_CONSTRAINT_UNIQUE' && /any_records\.tenant_id, any_records\.resource, any_records\.logical_id/.test(error.message),
        pg: error => error.code === '23505' && error.constraint === index,
        mysql2: error => error.code === 'ER_DUP_ENTRY' && error.message.includes(index)
      }[databaseClient]
      await assert.rejects(database.knex('any_records').insert({ tenant_id: 'index-test', resource: 'groups', logical_id: '1' }), duplicate)
      assert.equal((await database.knex('any_records').count('* as count').first()).count.toString(), '1')
    } finally { await database.close() }
  })

  it('restores the canonical unique index online, and refuses, naming them, records that share a logical id', async () => {
    const database = await createTestDatabase()
    const { knex } = database
    const index = 'any_records_tenant_resource_logical_id_unique'
    try {
      await ensureAnyApiSchema(knex)
      await knex.schema.table('any_records', table => table.dropUnique(['tenant_id', 'resource', 'logical_id'], index))
      const shared = { tenant_id: 'index-test', resource: 'groups', logical_id: '7' }
      await knex('any_records').insert([shared, shared, { ...shared, logical_id: '8' }])
      await assert.rejects(ensureAnyApiSchema(knex), error =>
        error.message.includes(index) && error.message.includes("tenant 'index-test', resource 'groups', logical_id '7' (2 records)"))
      assert.equal(await hasKnexTableIndex(knex, 'any_records', index), false)
      assert.equal(Number((await knex('any_records').count('* as count').first()).count), 3, 'no record is rewritten or removed')

      const [copy] = await knex('any_records').where(shared).orderBy('id', 'desc').pluck('id')
      await knex('any_records').where({ id: copy }).delete()
      const ddl = []
      const record = query => { if (new RegExp(index).test(query.sql) && !/^select/i.test(query.sql)) ddl.push(query.sql) }
      knex.on('query', record)
      try { await ensureAnyApiSchema(knex) } finally { knex.off('query', record) }
      assert.equal(await hasKnexTableIndex(knex, 'any_records', index), true)
      // Built without blocking writes: concurrently on PostgreSQL, in place on MySQL and MariaDB.
      if (databaseClient === 'pg') assert.match(ddl.join('\n'), /create unique index concurrently/i)
      if (databaseClient === 'mysql2') assert.match(ddl.join('\n'), /add unique index .*algorithm=inplace, lock=none/i)
    } finally { await database.close() }
  })

  it('reads the same database outside a held transaction whatever maxConnections asks for', async () => {
    const database = await createTestDatabase(undefined, { maxConnections: 2 })
    try {
      const { knex } = database
      await knex.schema.createTable('pool_probe', table => { table.integer('id') })
      let held, release
      const holding = new Promise(resolve => { held = resolve })
      const released = new Promise(resolve => { release = resolve })
      const writing = knex.transaction(async transaction => {
        await transaction('pool_probe').insert({ id: 1 })
        held()
        await released
      })
      const countRows = async () => Number((await knex('pool_probe').count('* as count').first()).count)
      let reading
      try {
        await holding
        reading = countRows()
        reading.catch(() => {})
        // A server's second connection reads while the transaction is open, and does not see its row.
        if (databaseClient !== 'better-sqlite3') assert.equal(await reading, 0)
      } finally { release() }
      await writing
      const count = await reading
      assert.ok(count === 0 || count === 1, `pool_probe count ${count}`)
      if (databaseClient === 'better-sqlite3') {
        // Each connection to ':memory:' opens an empty database, so there is only one, and it is never reaped.
        assert.deepEqual([knex.client.pool.min, knex.client.pool.max], [1, 1])
        // The read waited for that connection, so it sees the committed row.
        assert.equal(count, 1)
      } else assert.equal(await countRows(), 1)
    } finally { await database.close() }
  })
})
