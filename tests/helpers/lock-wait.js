import { databaseClient } from './test-database.js'

// Lock-wait detection for two-transaction tests on MySQL, MariaDB and PostgreSQL.
const isMysql = databaseClient === 'mysql2'
const rowsOf = result => isMysql ? result[0] : result.rows

/** The server's id for the connection a transaction holds. */
export const connectionId = async transaction =>
  rowsOf(await transaction.raw(isMysql ? 'SELECT CONNECTION_ID() AS id' : 'SELECT pg_backend_pid() AS id'))[0].id

// information_schema.innodb_trx is a server-wide cache that refreshes only after
// 100 ms in which nothing read it, so test files polling one server side by side
// can keep it seconds old, showing a pooled connection's lock wait from an
// earlier test. SHOW ENGINE INNODB STATUS lists the transactions as they are: a
// waiting one has a LOCK WAIT line under its ---TRANSACTION line, beside its
// connection's thread id. The deadlock section before the list and the sections
// after it are left out.
const innodbWaits = async (knex, id) => {
  const status = rowsOf(await knex.raw('SHOW ENGINE INNODB STATUS'))[0].Status
  const thread = new RegExp(`^(?:MySQL|MariaDB) thread id ${Number(id)},`, 'm')
  return status.split(/^---TRANSACTION /m).slice(1).some(text => {
    const transaction = text.split(/^-{4,}$/m)[0]
    return thread.test(transaction) && /^LOCK WAIT /m.test(transaction)
  })
}
const postgresWaits = async (knex, id) =>
  Number(rowsOf(await knex.raw("SELECT COUNT(*) AS waiting FROM pg_stat_activity WHERE pid = ? AND wait_event_type = 'Lock'", [id]))[0].waiting) > 0
const waits = isMysql ? innodbWaits : postgresWaits
// The InnoDB status prints every transaction, so it is read less often.
const pollDelay = isMysql ? 50 : 20

/**
 * Resolves once connection `id` waits for a row lock. Fails at once, with the
 * waiter's own outcome, if `waiter` ends before it waits.
 * @param {import('knex').Knex} knex another connection's Knex
 * @param {unknown} id
 * @param {Promise<unknown>} waiter
 */
export const waitForLockWait = async (knex, id, waiter) => {
  let outcome
  waiter.then(() => { outcome = 'finished without waiting for the lock' }, error => { outcome = `failed before it waited: ${error?.cause?.message || error?.message}` })
  for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
    if (outcome) throw new Error(`the second transaction ${outcome}`)
    if (await waits(knex, id)) return
    await new Promise(resolve => setTimeout(resolve, pollDelay))
  }
  const state = isMysql
    ? 'SELECT command, state, info FROM information_schema.processlist WHERE id = ?'
    : 'SELECT state, wait_event_type, wait_event, query FROM pg_stat_activity WHERE pid = ?'
  throw new Error(`the second transaction never waited for the lock: ${JSON.stringify(rowsOf(await knex.raw(state, [id])))}`)
}

/**
 * Resolves once another connection to this test's database waits for a row lock;
 * on MySQL and MariaDB, one running a statement that locks `table` FOR UPDATE.
 * MariaDB can wait for the row while it plans the statement, before innodb_trx
 * shows the wait, so the process list is read there. It lists this poll too, whose
 * own text matches the pattern, so the poll's connection is left out.
 * @param {import('knex').Knex} knex
 * @param {string} table
 * @param {string} message the failure when nothing waits within ten seconds
 * @param {{ like?: string }} [options] on MySQL and MariaDB, the waiting statement's text
 *   (LIKE pattern), for one that waits inside a trigger rather than in its own FOR UPDATE
 */
export const waitForLockedStatement = async (knex, table, message, { like = `%${table}%for update%` } = {}) => {
  const sql = isMysql
    ? "SELECT COUNT(*) AS waiting FROM information_schema.processlist WHERE id <> CONNECTION_ID() AND db = DATABASE() AND command = 'Query' AND info LIKE ?"
    : "SELECT COUNT(*) AS waiting FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database() AND wait_event_type = 'Lock'"
  for (const deadline = Date.now() + 10000; Date.now() < deadline;) {
    if (Number(rowsOf(await knex.raw(sql, isMysql ? [like] : []))[0].waiting) > 0) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(message)
}
