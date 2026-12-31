// Shared steps of the many-row operations: input selection, refusals, chunking,
// the in-memory per-row pipeline and the response shape.
import {
  RestApiBulkWriteUnsupportedError,
  RestApiLockOutsideTransactionError,
  RestApiRecordsNotFoundError,
  RestApiValidationError
} from '../../../lib/rest-api-errors.js'
import { atIndex } from '../../../lib/error-context.js'
import { closestOption } from '../../../lib/plugin-options.js'
import { calledMethod } from '../../../lib/runtime/json-rest-api.js'
import { transformSimplifiedToJsonApi } from '../lib/querying-writing/simplified-helpers.js'
import { inverseVersionTypes, manyToManyLinksOf } from '../lib/writing/resource-version.js'
import { isRawValue } from '../lib/storage/many-row-data-helpers.js'
import { queryConstraint } from '../lib/querying/query-constraint.js'
import { getRequestContracts, validateRequestContractOrThrow } from '../lib/querying-writing/request-contracts.js'
import { assertBlobReads } from '../lib/querying-writing/blob-fields.js'
import { askedNamedTypes, checkNamedTypePermissions } from './common.js'

export const DEFAULT_CHUNK_SIZE = 500
const READ_CHUNK_SIZE = 1000

// Per-record events whose handlers many-row operations would skip. A handler
// must be registered with { batch: true } (its work done by a batch hook or not
// applying to batches), or the operation refuses the resource.
const PER_RECORD_EVENTS = {
  post: ['beforeProcessing', 'beforeProcessingPost', 'beforeSchemaValidate', 'beforeSchemaValidatePost', 'afterSchemaValidate', 'afterSchemaValidatePost', 'beforeDataCall', 'beforeDataCallPost', 'afterDataCall', 'afterDataCallPost', 'finish', 'finishPost'],
  patch: ['beforeProcessing', 'beforeProcessingPatch', 'beforeSchemaValidate', 'beforeSchemaValidatePatch', 'afterSchemaValidate', 'afterSchemaValidatePatch', 'beforeDataCall', 'beforeDataCallPatch', 'afterDataCall', 'afterDataCallPatch', 'finish', 'finishPatch'],
  delete: ['beforeDataCall', 'beforeDataCallDelete', 'afterDataCall', 'afterDataCallDelete', 'finish', 'finishDelete']
}

export const noHooks = async () => {}

// Options of the 2.x bulk methods that many-row writes do not have.
const BULK_OPTIONS = {
  atomic: 'Many-row writes are all-or-nothing; remove atomic.',
  expectedVersion: 'Many-row writes refuse versioned resources; use a lockVersionField and onlyIf.',
  expectedVersions: 'Many-row writes refuse versioned resources; use a lockVersionField and onlyIf.',
  operations: 'Pass the rows as data: [{ id, ...attributes }] or document: { data: [...] }.'
}

// Operation contexts whose request check a bulk route has made, for the method it calls.
const decidedRequests = new WeakMap()

/**
 * The method-level permission check of a many-row write (stage 'request'),
 * then the owners the write needs (the autofilter's `requireWriteOwners`),
 * made before it validates anything or reads or locks a stored row. A bulk
 * route makes it before it checks the body; the method it then calls with the
 * same context does not ask again.
 * @param {{ scope: any, helpers: any, context: any, scopeName: string, operation: string, method: 'post' | 'patch' | 'delete' }} request
 */
export async function checkManyRowRequest ({ scope, helpers, context, scopeName, operation, method }) {
  context.method = operation
  context.scopeName = scopeName
  if (decidedRequests.get(context) === operation) {
    decidedRequests.delete(context)
    return
  }
  await scope.checkPermissions({ method, originalContext: context, stage: 'request', [calledMethod]: operation })
  await helpers.requireWriteOwners?.({ scopeName, context })
}

/** @param {any} context @param {string} operation */
export function passManyRowRequest (context, operation) {
  decidedRequests.set(context, operation)
}

/** @param {Record<string, unknown>} params */
export function rejectBulkOptions (params) {
  const fields = Object.keys(BULK_OPTIONS).filter(name => Object.hasOwn(params, name))
  if (fields.length) {
    throw new RestApiValidationError(`Unsupported options: ${fields.join(', ')}. ${[...new Set(fields.map(name => BULK_OPTIONS[name]))].join(' ')}`, { fields })
  }
}

// The options each many-row write and lock read takes; any other is refused, naming these.
const METHOD_OPTIONS = {
  postMany: ['data', 'document', 'onConflict', 'returning', 'format', 'queryParams', 'chunkSize', 'transaction'],
  patchMany: ['data', 'document', 'onlyIf', 'missing', 'returning', 'format', 'queryParams', 'chunkSize', 'transaction'],
  patchWhereIds: ['ids', 'data', 'document', 'onlyIf', 'missing', 'returning', 'format', 'queryParams', 'chunkSize', 'transaction'],
  // missing has a refusal of its own that says why a selection takes none.
  patchWhere: ['filters', 'all', 'data', 'document', 'onlyIf', 'lockMode', 'missing', 'returning', 'format', 'queryParams', 'chunkSize', 'transaction'],
  deleteMany: ['ids', 'missing', 'returning', 'format', 'chunkSize', 'transaction'],
  deleteWhere: ['filters', 'all', 'limit', 'missing', 'returning', 'format', 'chunkSize', 'transaction'],
  lockByIds: ['ids', 'missing', 'lockMode', 'queryParams', 'format', 'transaction'],
  lockWhere: ['filters', 'sort', 'limit', 'after', 'lockMode', 'queryParams', 'format', 'transaction'],
  claim: ['filters', 'sort', 'limit', 'lockMode', 'queryParams', 'format', 'transaction']
}

/**
 * Refuses an option the method does not take: a mistyped onlyIf would
 * otherwise drop the guard and write every row, and a returning sent to a
 * lock read would be ignored. An option set to undefined configures nothing
 * and passes.
 * @param {Record<string, unknown>} params @param {keyof typeof METHOD_OPTIONS} operation
 */
export function rejectUnknownMethodOptions (params, operation) {
  const known = METHOD_OPTIONS[operation]
  const unknown = Object.keys(params).filter(name => !known.includes(name) && params[name] !== undefined)
  if (!unknown.length) return
  const named = unknown.map(name => {
    const meant = closestOption(name, known)
    return meant ? `'${name}' (did you mean '${meant}'?)` : `'${name}'`
  })
  const message = `Unknown ${operation} option${unknown.length > 1 ? 's' : ''} ${named.join(', ')}. ${operation} takes: ${known.join(', ')}`
  throw new RestApiValidationError(message, { fields: unknown, violations: unknown.map(field => ({ field, rule: 'unknown_option', message })) })
}

/**
 * A list of records or ids that is not an array or is empty. A job whose list
 * came out empty has nothing to write: it skips the call.
 * @param {string} field
 */
export const emptyListRefusal = (field, what = '') => {
  const message = `${field} must be a non-empty array${what}; skip the call when there is nothing to write`
  return new RestApiValidationError(message, { fields: [field], violations: [{ field, rule: 'required_array', message }] })
}

/** @param {string} resourceType @param {string} operation @param {string} reason */
export const unsupported = (resourceType, operation, reason) => new RestApiBulkWriteUnsupportedError({ resourceType, operation, reason })

/**
 * Refuses what a many-row write cannot do in one statement per chunk.
 * @param {{ api: any, helpers: any, perRecordHooks: Function, scopeName: string, schemaInfo: any, operation: string, kind: 'post' | 'patch' | 'delete', storageHelper: string }} request
 */
export function refuseUnsupportedResource ({ api, helpers, perRecordHooks, scopeName, schemaInfo, operation, kind, storageHelper }) {
  if (typeof helpers[storageHelper] !== 'function') {
    throw unsupported(scopeName, operation, 'its storage plugin has no many-row support')
  }
  if (schemaInfo.versionField) {
    throw unsupported(scopeName, operation, `the resource is versioned by '${schemaInfo.versionField}'; write its records one at a time, each with its own version condition`)
  }
  const parents = [...inverseVersionTypes(api, scopeName, schemaInfo)]
  if (parents.length) {
    throw unsupported(scopeName, operation, `writes advance the version of '${parents.join("', '")}'`)
  }
  const [versionedOwner] = kind === 'delete' ? manyToManyLinksOf(api, scopeName).versionedOwners : []
  if (versionedOwner) {
    throw unsupported(scopeName, operation, `deletes advance the version of '${versionedOwner.ownerType}' through a many-to-many relationship`)
  }
  const hooks = perRecordHooks(PER_RECORD_EVENTS[kind])
  if (hooks.length) {
    // The hook names stay in the error details, which HTTP responses leave out.
    throw new RestApiBulkWriteUnsupportedError({
      resourceType: scopeName,
      operation,
      reason: 'per-record hooks without a batch form run for it; register them with { batch: true } and a batch hook',
      hooks: hooks.map(hook => `${hook.event}:${hook.name}`)
    })
  }
}

/** @param {unknown} value */
export function resolveChunkSize (value) {
  if (value === undefined) return DEFAULT_CHUNK_SIZE
  if (!Number.isSafeInteger(value) || /** @type {number} */ (value) < 1) {
    throw new RestApiValidationError('chunkSize must be a positive integer', { fields: ['chunkSize'] })
  }
  return /** @type {number} */ (value)
}

/**
 * deleteWhere's `limit`: the most rows its selection may hold, or undefined.
 * @param {unknown} value
 * @returns {number | undefined}
 */
export function resolveRowLimit (value) {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || /** @type {number} */ (value) < 1) {
    const message = 'limit must be a positive integer'
    throw new RestApiValidationError(message, { fields: ['limit'], violations: [{ field: 'limit', rule: 'many_row_input', message }] })
  }
  return /** @type {number} */ (value)
}

/**
 * What a many-row write returns: nothing (the default), identifiers, the
 * records (not for deletes) or `{ meta: { count } }`, the number of rows it
 * wrote.
 * @param {unknown} value
 * @param {{ deletes?: boolean }} [options]
 * @returns {'none' | 'minimal' | 'full' | 'count'}
 */
export function resolveManyRowReturning (value, { deletes = false } = {}) {
  const returning = value === undefined ? 'none' : value
  if (returning === 'none' || returning === 'minimal' || returning === 'count' || (returning === 'full' && !deletes)) return returning
  throw new RestApiValidationError(deletes ? "A delete returns 'none', 'minimal' or 'count'" : "returning must be 'none', 'minimal', 'full' or 'count'", { fields: ['returning'] })
}

/** @param {unknown} value */
export function resolveMissing (value) {
  if (value === undefined) return 'throw'
  if (value !== 'throw' && value !== 'skip') {
    throw new RestApiValidationError("missing must be 'throw' or 'skip'", { fields: ['missing'] })
  }
  return value
}

// Why claim and patchWhere take no shared lock.
const NO_SHARE = Object.freeze({
  claim: 'a shared lock would let another worker claim the same row',
  patchWhere: 'it writes the rows it selects, and two transactions that each hold a row shared and then write it deadlock'
})

/**
 * The row lock a lock read, a locking aggregate or patchWhere takes.
 * 'noKeyUpdate' takes FOR NO KEY UPDATE on PostgreSQL, which lets other
 * transactions insert or update rows whose foreign keys reference the locked
 * ones; elsewhere it is FOR UPDATE. 'share', for lockByIds, lockWhere and
 * aggregate only, takes FOR SHARE (LOCK IN SHARE
 * MODE on MySQL and MariaDB): other transactions may still read the rows and
 * share-lock them, but not change, delete or exclusively lock them until it ends.
 * @param {unknown} value
 * @param {string} operation The method: 'claim' and 'patchWhere' refuse 'share'.
 * @returns {'update' | 'noKeyUpdate' | 'share'}
 */
export function resolveLockMode (value, operation) {
  if (value === undefined) return 'update'
  const shares = !Object.hasOwn(NO_SHARE, operation)
  if (value === 'update' || value === 'noKeyUpdate' || (value === 'share' && shares)) return value
  const message = value === 'share'
    ? `${operation} takes lockMode 'update' or 'noKeyUpdate', not 'share': ${NO_SHARE[operation]}`
    : `lockMode is 'update', 'noKeyUpdate'${shares ? " or 'share'" : ''}`
  throw new RestApiValidationError(message, { fields: ['lockMode'], violations: [{ field: 'lockMode', rule: 'lock_mode', message }] })
}

/**
 * The records of a many-row write: `data: [...]` in the plain format, or
 * `document: { data: [...] }` in JSON:API.
 * @param {Record<string, any>} params
 * @returns {{ inputKey: 'data' | 'document', records: any[] }}
 */
export function selectManyInput (params) {
  const hasData = Object.hasOwn(params, 'data')
  if (hasData === Object.hasOwn(params, 'document')) {
    throw new RestApiValidationError('Supply exactly one of data or document', { fields: ['data', 'document'] })
  }
  const records = hasData ? params.data : params.document?.data
  if (!Array.isArray(records) || records.length === 0) throw emptyListRefusal(hasData ? 'data' : 'document.data', ' of records')
  records.forEach((record, index) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new RestApiValidationError(`Record ${index} must be an object`, { fields: [`data.${index}`] })
    }
  })
  return { inputKey: hasData ? 'data' : 'document', records }
}

/**
 * One record as a JSON:API document, with knex.raw values set aside for the
 * operations that accept them.
 * @param {{ record: any, inputKey: 'data' | 'document', scopeName: string, schemaInfo: any, allowRaw?: boolean }} request
 */
export function toDocument ({ record, inputKey, scopeName, schemaInfo, allowRaw = false }) {
  const raw = {}
  let attributes = inputKey === 'data' ? record : record.attributes
  if (attributes && typeof attributes === 'object') {
    for (const [field, value] of Object.entries(attributes)) {
      if (!isRawValue(value)) {
        // Knex would run any object carrying the flag as SQL; JSON input can carry the flag.
        if (value && typeof value === 'object' && Object.hasOwn(value, 'isRawInstance')) {
          throw new RestApiValidationError(`Field '${field}' holds an object that is not a Knex raw value`, { fields: [field] })
        }
        continue
      }
      if (!allowRaw) throw new RestApiValidationError(`Field '${field}' cannot take a raw SQL value here`, { fields: [field] })
      raw[field] = value
    }
    if (Object.keys(raw).length) attributes = Object.fromEntries(Object.entries(attributes).filter(([field]) => !Object.hasOwn(raw, field)))
  }
  const document = inputKey === 'data'
    ? transformSimplifiedToJsonApi({ inputRecord: attributes }, {
      context: { scopeName, schemaStructure: schemaInfo.schemaInstance.structure, schemaRelationships: schemaInfo.schemaRelationships }
    })
    : { data: { ...record, ...(record.attributes ? { attributes } : {}) } }
  return { document, raw }
}

/**
 * Throws when a requested identifier is missing or outside the caller's scope.
 * @param {{ requested: unknown[], visible: Map<string, unknown> | Set<string>, missing: 'throw' | 'skip', scopeName: string, storageAdapter: any }} request
 * @returns {unknown[]} requested identifiers that are visible
 */
export function keepVisible ({ requested, visible, missing, scopeName, storageAdapter }) {
  const kept = []
  let absent = 0
  for (const id of requested) {
    if (visible.has(String(storageAdapter.translateFilterValue('id', id)))) kept.push(id)
    else absent++
  }
  if (absent && missing === 'throw') throw new RestApiRecordsNotFoundError({ resourceType: scopeName, missing: absent })
  return kept
}

/**
 * `atRow`: the ids are the rows' own, in row order, and a row may have none
 * (postMany): the refusal names the row that repeats an id.
 * @param {unknown[]} ids
 */
export function refuseDuplicateIds (ids, storageAdapter, field = 'data', { atRow = false } = {}) {
  const seen = new Set()
  for (const [index, id] of ids.entries()) {
    if (atRow && (id === undefined || id === null)) continue
    const key = String(storageAdapter.translateFilterValue('id', id))
    if (seen.has(key)) {
      const refusal = new RestApiValidationError(`Identifier ${id} appears twice in the batch`, { fields: [field] })
      throw atRow ? atIndex(refusal, index) : refusal
    }
    seen.add(key)
  }
}

/** @param {{ transaction?: any, scopeName: string, operation: string }} request */
export function requireLockTransaction ({ transaction, scopeName, operation }) {
  if (!transaction || typeof transaction !== 'function' || !transaction.isTransaction || transaction.isCompleted?.()) {
    throw new RestApiLockOutsideTransactionError({ resourceType: scopeName, operation })
  }
}

/**
 * patchWhere and deleteWhere need filters, or `all: true` to act on every row
 * the caller can see (in a system context, the whole table).
 * @param {{ filters: Record<string, unknown> | undefined, all: unknown, missing?: unknown, operation: string }} request
 */
export function requireWhereScope ({ filters, all, missing, operation }) {
  // A selection writes the rows it finds and answers with those; no row is missing.
  if (missing !== undefined) throw new RestApiValidationError(`${operation} writes the rows its selection finds; missing applies to lists of ids`, { fields: ['missing'] })
  if (all !== undefined && all !== true) throw new RestApiValidationError('all must be true when given', { fields: ['all'] })
  const filtered = Boolean(filters && Object.keys(filters).length)
  if (all && filtered) throw new RestApiValidationError(`${operation} takes filters or all: true, not both`, { fields: ['all'] })
  if (!all && !filtered) {
    throw new RestApiValidationError(`${operation} needs filters, or all: true to act on every row the caller can see`, { fields: ['filters'] })
  }
}

/**
 * Validates filters as `query` would, so many-row operations accept the same
 * search fields and values.
 */
export function validateFilters ({ filters, scopeName, schemaInfo, vars }) {
  if (filters === undefined) return undefined
  const contracts = getRequestContracts({ scopeName, schemaInfo, includeDepthLimit: vars.includeDepthLimit, sortableFields: vars.sortableFields })
  return validateRequestContractOrThrow(contracts.query, { queryParams: { filters } }, 'Filters are invalid').queryParams?.filters
}

/**
 * Refuse a full answer of `rows` written records whose fields name blobs it
 * cannot hold (see assertBlobReads); called before the write when the rows are known.
 * First asks the query permission of the other types the fields and includes
 * name (see checkNamedTypePermissions), skipping those `asked` already holds.
 * @param {{ api: any, scopeName: string, context: any, returning: string, queryParams?: any, rows: number, asked?: Iterable<string> }} request
 * @returns {Promise<Set<string> | undefined>} The types asked, for the read-back
 */
export async function assertManyRowBlobReads ({ api, scopeName, context, returning, queryParams = {}, rows, asked }) {
  if (returning !== 'full') return undefined
  const named = await checkNamedTypePermissions({ ...context, scopeName, queryParams: { fields: queryParams?.fields, include: queryParams?.include } }, api.resources, { asked })
  assertBlobReads({ context: { ...context, queryParams: { fields: queryParams?.fields } }, scopes: api.resources, scopeName, rows, operation: context.method })
  return named
}

/**
 * The response of a many-row write: the count of written rows, identifiers,
 * full records read through `query` in the write's transaction, or nothing.
 * `locked`: the transaction holds row locks on the ids, so they are read as locked.
 * @param {{ api: any, scopeName: string, context: any, ids: unknown[], returning: string, format: string, queryParams?: any, locked?: boolean }} request
 */
export async function manyRowResponse ({ api, scopeName, context, ids, returning, format, queryParams = {}, locked = false, asked }) {
  if (returning === 'none') return undefined
  const present = ids.filter(id => id !== undefined && id !== null).map(String)
  if (returning === 'count') return { meta: { count: present.length } }
  if (returning === 'minimal') return { data: present.map(id => ({ type: scopeName, id })) }
  const named = await assertManyRowBlobReads({ api, scopeName, context, returning, queryParams, rows: present.length, asked })

  const byId = new Map()
  /** @type {Map<string, any>} */
  const included = new Map()
  for (let offset = 0; offset < present.length; offset += READ_CHUNK_SIZE) {
    const part = present.slice(offset, offset + READ_CHUNK_SIZE)
    const page = await api.resources[scopeName].query({
      format,
      transaction: context.transaction,
      pageSizeLimit: part.length,
      queryParams: { fields: queryParams.fields, include: queryParams.include, sort: ['id'], page: { size: part.length } },
      [queryConstraint]: { scopeName, idsQuery: part, locked },
      [askedNamedTypes]: named
    }, { ...context, method: undefined, knexQuery: undefined })
    for (const record of page.data) byId.set(String(record.id), record)
    for (const resource of page.included || []) included.set(`${resource.type}:${resource.id}`, resource)
  }
  // Rows the caller's read scope hides are left out.
  const data = present.filter(id => byId.has(id)).map(id => byId.get(id))
  return format === 'jsonapi' && included.size ? { data, included: [...included.values()] } : { data }
}
