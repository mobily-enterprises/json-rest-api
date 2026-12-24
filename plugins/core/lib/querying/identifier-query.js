import { RELATIONSHIP_READ_BATCH_SIZE } from '../querying-writing/knex-constants.js'
import { applyDatabaseReadOptions, databaseIdentityExpression } from '../querying-writing/database-value-normalizers.js'
import { databaseFamily } from '../querying-writing/database-capabilities.js'

// Keep collection sorting and limits in one query even for large parent sets.
export function whereInIdentifiers (query, column, identifiers) {
  const ids = [...new Set(identifiers)]
  if (ids.length <= RELATIONSHIP_READ_BATCH_SIZE) return query.whereIn(column, ids)

  const client = query.client.config.client
  if (client === 'pg' || client === 'postgresql') {
    return query.whereRaw('?? = ANY(?)', [column, ids])
  }
  if (client === 'sqlite3' || client === 'better-sqlite3') {
    const values = JSON.stringify(ids, (_key, value) => typeof value === 'bigint' ? String(value) : value)
    return query.whereIn(column, query.client.raw('select value from json_each(?)', [values]))
  }

  // Knex's MySQL text protocol does not impose a prepared-parameter count limit.
  return query.whereIn(column, ids)
}

// SQLite takes at most 500 SELECTs in one compound statement.
const SPELLING_BATCH_SIZE = 200

/**
 * The stored value each of `values` equals under the database's own comparison
 * (the column's collation), or undefined where none does: a value written in
 * another spelling (another case under a case-insensitive collation) finds the
 * row it names. One statement per 200 values, whatever their spellings.
 * @param {any} db - Knex instance or transaction
 * @param {() => any} rows - A new query of the rows to search, with no select and no lock
 * @param {string} column - The column each value is compared with
 * @param {unknown[]} values
 * @param {{ lock?: (query: any) => any }} [options] - lock: adds the lock of the
 *   locking read these values complement. On MySQL and MariaDB each comparison
 *   takes it: a plain read there answers from the transaction's first snapshot,
 *   so it would miss a row that read found because it was committed since.
 *   PostgreSQL's and SQLite's plain reads see what that read saw.
 * @returns {Promise<Array<string | undefined>>} The column's stored value, in the order of `values`
 */
export async function storedSpellings (db, rows, column, values, { lock } = {}) {
  const locked = lock !== undefined && databaseFamily(db) === 'mysql'
  const stored = []
  for (let offset = 0; offset < values.length; offset += SPELLING_BATCH_SIZE) {
    const batch = values.slice(offset, offset + SPELLING_BATCH_SIZE)
    // One row per value, its position a literal: the subquery compares the
    // column with the value as the database compares them.
    // Knex reads a union of queries without a table as the union alone, so the
    // parts are all given to unionAll.
    const parts = batch.map((value, position) => {
      const match = rows().where(column, value).limit(1).select(databaseIdentityExpression(db, column))
      return db.select(db.raw(`${position} as ??`, ['position']), (locked ? lock(match) : match).as('stored'))
    })
    const found = new Map()
    for (const row of await applyDatabaseReadOptions(db.unionAll(parts))) {
      if (row.stored !== null && row.stored !== undefined) found.set(Number(row.position), String(row.stored))
    }
    batch.forEach((_value, position) => stored.push(found.get(position)))
  }
  return stored
}
