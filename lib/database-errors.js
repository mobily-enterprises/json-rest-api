// @ts-check
import { RestApiDatabaseUnavailableError, RestApiWriteConflictError } from './rest-api-errors.js'
import { isRestApiError } from './error-context.js'
import { types } from 'node:util'

// How each database refuses the second of two transactions that read or wrote
// the same rows: a serialization failure or a deadlock.
const SERIALIZATION_FAILURE_CODES = new Set(['40001', '40P01', 'ER_LOCK_DEADLOCK', 'ER_CHECKREAD'])
const SERIALIZATION_FAILURE_ERRNOS = new Set([1020, 1213])
// A lock another transaction holds: waited for past the lock timeout, or refused at once (NOWAIT).
const LOCK_UNAVAILABLE_CODES = new Set(['55P03', 'ER_LOCK_WAIT_TIMEOUT', 'ER_LOCK_NOWAIT'])
const LOCK_UNAVAILABLE_ERRNOS = new Set([1205, 3572])

// What the any_records trigger says, on every database, when a write names a
// resource schema version other than the stored one: the write was planned
// against a schema that changed since (see ensureAnyApiSchema).
export const ANYAPI_SCHEMA_CHANGED_MESSAGE = 'json-rest-api: the AnyAPI resource schema changed since this write was planned'

// The connection failed: refused, reset, dropped or never made.
const CONNECTION_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE',
  // mysql2
  'PROTOCOL_CONNECTION_LOST', 'ER_CON_COUNT_ERROR', 'ER_SERVER_SHUTDOWN', 'ER_CONNECTION_KILLED',
  // PostgreSQL: too many connections, the server shutting down or starting.
  '53300', '57P01', '57P02', '57P03'
])
// Waited too long: for a connection (Knex's pool, a socket) or for a statement.
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'PROTOCOL_SEQUENCE_TIMEOUT', 'ER_QUERY_TIMEOUT', 'ER_STATEMENT_TIMEOUT', '57014'])
// pg reports a dropped connection without a code.
const PG_CONNECTION_LOST = /^Connection terminated(?: unexpectedly| due to connection timeout)$/

/**
 * A data property of a thrown value, own or inherited; never a getter's
 * result, which could throw or change what it reports.
 * @param {unknown} value @param {string} name
 */
function dataField (value, name) {
  /** @type {any} */
  let owner = value
  try {
    while (owner !== null && (typeof owner === 'object' || typeof owner === 'function')) {
      const descriptor = Object.getOwnPropertyDescriptor(owner, name)
      if (descriptor) return Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined
      // Proxy prototype links may cycle or invent an unlimited chain.
      if (types.isProxy(owner)) return undefined
      owner = Object.getPrototypeOf(owner)
    }
  } catch { /* Unreadable metadata classifies nothing. */ }
  return undefined
}

/** `error`, then each error it was caused by, ten links at most, read as data. @param {unknown} error */
function * causes (error) {
  for (let current = error, depth = 0; current && depth < 10; current = dataField(current, 'cause'), depth++) yield current
}

/** @param {unknown} current @returns {string | undefined} */
function conflictReason (current) {
  if (String(dataField(current, 'message') ?? '').includes(ANYAPI_SCHEMA_CHANGED_MESSAGE)) return 'schema_changed'
  const code = String(dataField(current, 'code') ?? '')
  const errno = dataField(current, 'errno')
  if (SERIALIZATION_FAILURE_CODES.has(code) || SERIALIZATION_FAILURE_ERRNOS.has(errno)) {
    return code === '40P01' || code === 'ER_LOCK_DEADLOCK' || errno === 1213 ? 'deadlock' : 'serialization'
  }
  if (LOCK_UNAVAILABLE_CODES.has(code) || LOCK_UNAVAILABLE_ERRNOS.has(errno)) return 'lock_timeout'
  if (code.startsWith('SQLITE_BUSY')) return 'busy'
}

/** @param {unknown} current @returns {string | undefined} */
function unavailableReason (current) {
  const code = String(dataField(current, 'code') ?? '')
  if (dataField(current, 'name') === 'KnexTimeoutError' || TIMEOUT_CODES.has(code)) return 'timeout'
  // A PostgreSQL connection exception (SQLSTATE class 08), except a protocol
  // violation (08P01), which the same statement meets again on any connection.
  if (CONNECTION_CODES.has(code) || (/^08[0-9A-Z]{3}$/.test(code) && code !== '08P01') || PG_CONNECTION_LOST.test(String(dataField(current, 'message') ?? ''))) return 'unreachable'
}

/**
 * Whether `error` was caused by a serialization failure or a deadlock: the
 * database refused the second of two transactions that read the same rows.
 * @param {unknown} error
 */
export function isSerializationFailure (error) {
  for (const current of causes(error)) {
    const reason = conflictReason(current)
    if (reason === 'serialization' || reason === 'deadlock' || reason === 'busy') return true
  }
  return false
}

/**
 * The library's refusal for a database error that is not the caller's input:
 * another transaction holding or changing the same rows (RestApiWriteConflictError),
 * or a database that cannot be reached or did not answer in time
 * (RestApiDatabaseUnavailableError), the driver's error as its cause. Undefined
 * for any other error, and for one the library already explained.
 * @param {unknown} error
 * @returns {RestApiWriteConflictError | RestApiDatabaseUnavailableError | undefined}
 */
export function asDatabaseRefusal (error) {
  for (const current of causes(error)) {
    if (typeof current !== 'object' || isRestApiError(current)) return undefined
    const conflict = conflictReason(current)
    if (conflict) return new RestApiWriteConflictError({ reason: conflict, cause: error })
    const unavailable = unavailableReason(current)
    if (unavailable) return new RestApiDatabaseUnavailableError({ reason: unavailable, cause: error })
  }
  return undefined
}
