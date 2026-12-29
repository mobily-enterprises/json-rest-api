import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import knexLib from 'knex'
import { before, after } from 'node:test'

export const databaseClient = process.env.JSON_REST_API_DATABASE || 'better-sqlite3'
if (!['better-sqlite3', 'pg', 'mysql2'].includes(databaseClient)) {
  throw new Error(`Unknown JSON_REST_API_DATABASE '${databaseClient}': use better-sqlite3, pg or mysql2 (MySQL and MariaDB both run as mysql2); the database runner sets it, as in npm run test:databases:pg, :mariadb or :proven`)
}

export async function createTestDatabase (knexConfig, { concurrent = false, maxConnections, acquireConnectionTimeout, connectionOptions, mysqlCollation = 'utf8mb4_bin' } = {}) {
  if (process.env.JSON_REST_API_DATABASE && knexConfig && knexConfig.client !== databaseClient) {
    throw new Error(`Requested ${databaseClient} verification cannot use a ${knexConfig.client} fixture`)
  }
  if (knexConfig || databaseClient === 'better-sqlite3') {
    const directory = !knexConfig && concurrent ? await mkdtemp(path.join(tmpdir(), 'jra-sqlite-')) : null
    let knex, closing
    const close = () => {
      closing ||= (async () => {
        try { await knex?.destroy() } finally { if (directory) await rm(directory, { recursive: true, force: true }) }
      })()
      return closing
    }
    try {
      const filename = directory ? path.join(directory, 'test.sqlite') : ':memory:'
      knex = knexLib(knexConfig || {
        client: 'better-sqlite3',
        connection: { filename },
        useNullAsDefault: true,
        ...(directory
          ? {
              acquireConnectionTimeout: acquireConnectionTimeout ?? 5000,
              pool: {
                min: 0,
                max: maxConnections ?? 4,
                afterCreate (connection, done) {
                  try {
                    connection.pragma('foreign_keys = ON')
                    connection.pragma('busy_timeout = 0')
                    done(null, connection)
                  } catch (error) { done(error) }
                }
              }
            }
          // Each connection to ':memory:' opens an empty database of its own, so this
          // keeps Knex's one connection that is never reaped, whatever maxConnections says.
          : (acquireConnectionTimeout === undefined ? {} : { acquireConnectionTimeout }))
      })
      if (directory) await knex.raw('PRAGMA journal_mode = WAL')
      return { knex, name: knexConfig?.connection?.filename || filename, close }
    } catch (error) {
      await close()
      throw error
    }
  }

  if (!process.env.JSON_REST_API_TEST_CONNECTION) {
    throw new Error('Real database tests require JSON_REST_API_TEST_CONNECTION, which the database runner sets: run them as npm run test:databases:pg -- <files> (or :mariadb, or :proven for both)')
  }
  let connection
  try {
    connection = JSON.parse(process.env.JSON_REST_API_TEST_CONNECTION)
  } catch (error) {
    throw new Error(`JSON_REST_API_TEST_CONNECTION is not valid JSON: ${error.message}`, { cause: error })
  }
  const config = { client: databaseClient, connection, acquireConnectionTimeout: acquireConnectionTimeout ?? 5000, pool: { min: 0, max: 1 } }
  const admin = knexLib(config)
  const name = `jra_test_${process.pid}_${randomUUID().replaceAll('-', '')}`
  let knex, closing
  let created = false
  const close = () => {
    closing ||= (async () => {
      try {
        try { await knex?.destroy() } finally {
          if (created) await admin.raw('DROP DATABASE ??', [name])
        }
      } finally { await admin.destroy() }
    })()
    return closing
  }

  try {
    await admin.raw(databaseClient === 'pg' ? 'CREATE DATABASE ??' : 'CREATE DATABASE ?? CHARACTER SET utf8mb4 COLLATE ??', databaseClient === 'pg' ? [name] : [name, mysqlCollation])
    created = true
    knex = knexLib({ ...config, connection: { ...connection, ...connectionOptions, database: name }, pool: { min: 0, max: maxConnections ?? 4 } })
    return { knex, name, close }
  } catch (error) {
    await close()
    throw error
  }
}

/**
 * One database for a describe whose tests each build an API that is refused at registration: call it at the
 * describe's top level and read `.knex` in the tests. The database is opened once, in `before`, and closed in `after`.
 */
export function useRefusalDatabase (knexConfig, options) {
  let database
  before(async () => { database = await createTestDatabase(knexConfig, options) })
  // The storage-mode registry is keyed weakly by knex, so the closed database's entries go with it.
  after(async () => { await database?.close() })
  return { get knex () { return database.knex } }
}

// PostgreSQL's serial sequences do not see explicit ids, so a generated id after a seed with ids of its own
// would collide with a seeded row: this moves each serial column's sequence past the table's largest value.
// SQLite, MySQL and MariaDB move theirs themselves. Each table's serial columns are looked up once per database.
const serialColumns = new WeakMap()
export async function movePastExplicitIds (knex, table) {
  if (knex.client.config.client !== 'pg') return
  let tables = serialColumns.get(knex)
  if (!tables) serialColumns.set(knex, tables = new Map())
  if (!tables.has(table)) {
    const { rows } = await knex.raw(
      'select attname as "column", pg_get_serial_sequence(?, attname) as sequence from pg_attribute where attrelid = ?::regclass and attnum > 0 and not attisdropped',
      [table, table]
    )
    tables.set(table, rows.filter(row => row.sequence))
  }
  for (const { column, sequence } of tables.get(table)) {
    await knex.raw('select setval(?::regclass, coalesce((select max(??) from ??), 0) + 1, false)', [sequence, column, table])
  }
}
