// Change many records by id: validate every row in memory, read which of the
// ids the caller may change (one scoped read per chunk), then run one UPDATE per
// chunk with CASE expressions. patchWhereIds and patchWhere reuse the same path.
import { isDeepStrictEqual } from 'node:util'
import { processRelationships } from '../lib/writing/relationship-processor.js'
import { rejectRemovedOptions, resolveFormat } from '../lib/querying-writing/response-options.js'
import { requireDocumentResourceId, requireExistingResourceId } from '../lib/querying-writing/resource-id-normalization.js'
import { validateUpdateRequest } from '../lib/querying-writing/request-contracts.js'
import { atIndex, beginWriteTransaction, isRestApiError } from '../../../lib/error-context.js'
import { calledMethod } from '../../../lib/runtime/json-rest-api.js'
import { RestApiRecordsNotFoundError, RestApiValidationError } from '../../../lib/rest-api-errors.js'
import { chunk } from '../lib/storage/many-row-data-helpers.js'
import { databaseFamily } from '../lib/querying-writing/database-capabilities.js'
import {
  applyFieldSetters,
  collectRelationshipTargets,
  commitOwnedTransaction,
  handleWriteMethodError,
  keepHiddenLinks,
  validateRelationshipTargets,
  validateResourceAttributesBeforeWrite
} from './common.js'
import {
  checkManyRowRequest,
  emptyListRefusal,
  keepVisible,
  manyRowResponse,
  assertManyRowBlobReads,
  noHooks,
  refuseDuplicateIds,
  refuseUnsupportedResource,
  rejectBulkOptions,
  rejectUnknownMethodOptions,
  requireWhereScope,
  resolveChunkSize,
  resolveLockMode,
  resolveManyRowReturning,
  resolveMissing,
  selectManyInput,
  toDocument,
  unsupported,
  validateFilters
} from './many-row-common.js'

// Ids read per visibility statement; the write chunks are sized separately.
export const VISIBLE_READ_CHUNK = 1000
export const VISIBLE_PAGE_SIZE = 10000

/**
 * The listed rows the caller may write, by id, one scoped read per chunk: each
 * row's minimal record when `readsRows` (a permission check or a cleared link
 * reads it), otherwise its id alone, as a selection's page reads them.
 * @param {any} args
 * @param {{ ids: unknown[], readsRows: boolean, storageAdapter: any }} request
 * @returns {Promise<Map<string, any>>}
 */
export async function visibleRows ({ helpers, scopeName, context, runHooks }, { ids, readsRows, storageAdapter }) {
  const visible = new Map()
  const idsAlone = !readsRows && typeof helpers.dataVisibleIds === 'function'
  for (const part of chunk(ids, VISIBLE_READ_CHUNK)) {
    const records = idsAlone
      ? (await helpers.dataVisibleIds({ scopeName, context, runHooks, ids: part, filters: {}, queryPurpose: 'bulk-write' })).map((/** @type {unknown} */ id) => ({ type: scopeName, id: String(id) }))
      : await helpers.dataGetMinimal({ scopeName, context, runHooks, ids: part, filters: {}, queryPurpose: 'bulk-write' })
    for (const record of records) visible.set(String(storageAdapter.translateFilterValue('id', record.id)), record)
  }
  return visible
}

// Whether a document is the other but for its data.id, which the request
// contract accepts as it accepted the other's (a non-empty string or a finite number).
function sameButId (document, other) {
  const id = document?.data?.id
  if (!(typeof id === 'string' ? id.length : Number.isFinite(id))) return false
  const withoutId = ({ data: { id: _id, ...data }, ...rest }) => ({ ...rest, data })
  return Boolean(document.data && other?.data) && isDeepStrictEqual(withoutId(document), withoutId(other))
}

// A copy of a validated row document for another id, with its own attributes and linkage objects.
function withId (document, id) {
  const { attributes, relationships } = document.data
  const linkage = data => Array.isArray(data) ? data.map(identifier => ({ ...identifier })) : data && typeof data === 'object' ? { ...data } : data
  return {
    ...document,
    data: {
      ...document.data,
      id,
      ...(attributes ? { attributes: { ...attributes } } : {}),
      ...(relationships ? { relationships: Object.fromEntries(Object.entries(relationships).map(([name, link]) => [name, { ...link, data: linkage(link.data) }])) } : {})
    }
  }
}

const invalid = (field, message) => new RestApiValidationError(message, { fields: [field], violations: [{ field, rule: 'many_row_input', message }] })

// Fields a many-row patch may never change: identity, ownership and the lock
// version; found once per published schema.
const protectedFieldSets = new WeakMap()
function protectedFields (schemaInfo) {
  const known = protectedFieldSets.get(schemaInfo)
  if (known) return known
  const fields = new Set(['id', ...(schemaInfo.ownershipFields || [])])
  if (schemaInfo.lockVersionField) fields.add(schemaInfo.lockVersionField)
  const relationships = new Set()
  for (const field of schemaInfo.ownershipFields || []) {
    const alias = schemaInfo.schemaStructure[field]?.as
    if (alias) relationships.add(alias)
  }
  const sets = { fields, relationships }
  protectedFieldSets.set(schemaInfo, sets)
  return sets
}

function refuseProtectedFields (names, schemaInfo, index) {
  const { fields } = protectedFields(schemaInfo)
  for (const field of names) {
    if (fields.has(field)) throw atIndex(invalid(`data.attributes.${field}`, `'${field}' cannot be changed by a many-row patch`), index)
  }
}

function refuseProtectedInput ({ document, raw, schemaInfo, index }) {
  const { relationships } = protectedFields(schemaInfo)
  refuseProtectedFields([...Object.keys(document.data.attributes || {}), ...Object.keys(raw)], schemaInfo, index)
  for (const name of Object.keys(document.data.relationships || {})) {
    if (relationships.has(name)) throw atIndex(invalid(`data.relationships.${name}`, `'${name}' sets ownership and cannot be changed by a many-row patch`), index)
  }
  for (const field of Object.keys(raw)) {
    const definition = schemaInfo.schemaStructure[field]
    if (!definition || definition.virtual || definition.computed || definition.belongsTo || definition.belongsToPolymorphic) {
      throw atIndex(invalid(`data.attributes.${field}`, `'${field}' cannot take a raw SQL value: it must be a stored, non-relationship field`), index)
    }
  }
}

function resolveOnlyIf (onlyIf, { schemaInfo, storageAdapter }) {
  if (onlyIf === undefined) return undefined
  if (!onlyIf || typeof onlyIf !== 'object' || Array.isArray(onlyIf) || !Object.keys(onlyIf).length) {
    throw invalid('onlyIf', 'onlyIf must be an object of field values')
  }
  const conditions = {}
  for (const [field, value] of Object.entries(onlyIf)) {
    const definition = schemaInfo.schemaStructure[field]
    if (!definition || definition.virtual || definition.computed || field === 'id') throw invalid(`onlyIf.${field}`, `'${field}' is not a stored field`)
    if (value !== null && (typeof value === 'object' && !(value instanceof Date))) throw invalid(`onlyIf.${field}`, 'onlyIf values must be scalars or null')
    conditions[storageAdapter.translateColumn(field)] = value === null ? null : storageAdapter.translateFilterValue(field, value)
  }
  return conditions
}

// The checks of a write's options and resource that depend on no row.
function patchOptions ({ params, context, helpers, perRecordHooks, scopeName, api }, operation) {
  const schemaInfo = context.schemaInfo
  const storageAdapter = helpers.getStorageAdapter(scopeName)
  const chunkSize = resolveChunkSize(params.chunkSize)
  refuseUnsupportedResource({ api, helpers, perRecordHooks, scopeName, schemaInfo, operation, kind: 'patch', storageHelper: 'dataUpdateByIds' })
  return { chunkSize, storageAdapter }
}

// A row's request check, before its targets are read; checkRowAttributes runs after.
function checkRowRequest ({ vars, scopeOptions, scopeName, context }, { rowContext, entry, index }) {
  // A row of raw values alone, or one that only advances a lock version,
  // still carries an (empty) attributes object.
  if (Object.keys(entry.raw).length || context.schemaInfo.lockVersionField) entry.document.data.attributes ||= {}
  try {
    validateUpdateRequest({ method: 'patch', params: {}, context: rowContext, vars, scopeOptions, scopeName })
  } catch (error) { throw atIndex(error, index) }
}

async function checkRowAttributes ({ scope, scopeName, context }, row, operation) {
  const { rowContext, index } = row
  const schemaInfo = context.schemaInfo
  try {
    const { belongsToUpdates, manyToManyRelationships, reverseRelationships } = processRelationships(scope, { context: rowContext })
    if (manyToManyRelationships.length || reverseRelationships.length) {
      throw unsupported(scopeName, operation, 'rows set many-to-many or reverse relationships; change those links with single writes')
    }
    await validateResourceAttributesBeforeWrite({ context: rowContext, schema: schemaInfo.schemaInstance, belongsToUpdates, runHooks: noHooks, isPartialValidation: true })
    rowContext.inputRecord.data.attributes = { ...rowContext.inputRecord.data.attributes, ...belongsToUpdates }
    row.clearsLink = Object.values(belongsToUpdates).includes(null)
    // A polymorphic relationship writes its own type and id columns, which may be ownership fields.
    refuseProtectedFields(Object.keys(rowContext.inputRecord.data.attributes), schemaInfo, index)
    // A row with no fields still advances a lock version.
    if (!Object.keys(rowContext.inputRecord.data.attributes).length && !Object.keys(row.raw).length && !schemaInfo.lockVersionField) {
      throw invalid('data', 'A patch row must change at least one field')
    }
  } catch (error) { throw atIndex(error, index) }
}

/**
 * The shared path: `entries` are { id, document, raw } in input order. A
 * `selection` (patchWhere) gives the filters that found the ids: its rows are
 * never missing, and the write answers with the rows it changed.
 * @param {any} args
 * @param {{ operation: string, entries: Array<{ id: unknown, document: any, raw: Record<string, unknown> }>, started?: boolean, selection?: { filters?: Record<string, unknown>, lockMode?: 'update' | 'noKeyUpdate' } }} batch
 */
async function runPatchMany (args, { operation, entries, started = false, selection, shared = false }) {
  const { params, context, vars, helpers, scope, runHooks, hasHooks, hookNames, scopeOptions, scopeName, api } = args
  const schemaInfo = context.schemaInfo
  const { chunkSize, storageAdapter } = patchOptions(args, operation)
  const missing = selection ? 'skip' : resolveMissing(params.missing)
  const asked = await assertManyRowBlobReads({ api, scopeName, context, returning: context.returning, queryParams: params.queryParams, rows: entries.length })
  const onlyIf = resolveOnlyIf(params.onlyIf, { schemaInfo, storageAdapter })
  entries.forEach((entry, index) => refuseProtectedInput({ ...entry, schemaInfo, index }))

  if (!started) await beginWriteTransaction(context, params.transaction, helpers.newTransaction, runHooks)
  context.db = context.transaction
  context.inputRecords = entries.map(entry => entry.document)
  // Fields set by raw SQL values, which plugins that refuse fields check too.
  context.rawFields = [...new Set(entries.flatMap(entry => Object.keys(entry.raw)))]
  await runHooks('beforeProcessingPatchMany')

  // patchWhereIds and patchWhere give every id the same record. A row the hooks
  // left equal to the first but for its id takes the first row's checked
  // request. A declared id field puts the id in the record every field's rules
  // see, so each such row's record is validated with its own id; without one,
  // the row takes the first row's validated record.
  const likeFirst = entries.map((entry, index) => shared && index > 0 && (sameButId(entry.document, entries[0].document)))
  const copiesValidation = !Object.hasOwn(schemaInfo.schemaStructure || {}, 'id')

  const targets = new Map()
  /** @type {Array<{ rowContext: any, raw: Record<string, unknown>, index: number, clearsLink: boolean }>} */
  const rows = []
  for (const [index, entry] of entries.entries()) {
    const rowContext = { ...context, method: 'patch', inputRecord: entry.document, originalInputAttributes: undefined, bulkIndex: index }
    if (likeFirst[index]) {
      try {
        rowContext.id = requireDocumentResourceId(entry.document.data.id, { scopeOptions, vars })
      } catch (error) { throw atIndex(error, index) }
      rowContext.inputRecord = withId(rows[0].rowContext.inputRecord, rowContext.id)
      rows.push({ rowContext, raw: entry.raw, index, clearsLink: false })
      continue
    }
    checkRowRequest(args, { rowContext, entry, index })
    collectRelationshipTargets(rowContext.inputRecord, api, targets, index)
    rows.push({ rowContext, raw: entry.raw, index, clearsLink: false })
  }
  refuseDuplicateIds(rows.map(row => row.rowContext.id), storageAdapter)
  // One scoped read per related type for the whole batch, which also locks the targets.
  await validateRelationshipTargets(context, [...targets.values()], helpers, api, { hasHooks, hookNames, lock: {} })

  for (const row of rows) {
    const { rowContext, index } = row
    if (likeFirst[index] && copiesValidation) {
      const first = rows[0].rowContext
      rowContext.originalInputAttributes = { ...first.originalInputAttributes }
      rowContext.inputRecord.data.attributes = { ...first.inputRecord.data.attributes }
      row.clearsLink = rows[0].clearsLink
      continue
    }
    await checkRowAttributes(args, row, operation)
  }

  // Which of the requested rows the caller may change. With missing: 'skip' and
  // no hook that needs the rows first, the UPDATE decides it, carrying the
  // scope, and its changed rows answer. Otherwise one scoped read per chunk
  // gives each row's minimal record to the permission check. On MySQL a
  // locking read locks every listed row before it checks the scope, so ids
  // from the caller always get that read first; a selection's ids come from
  // its own scoped read. A selection's UPDATE carries the scope and its filters
  // either way, so it changes only rows that still match.
  // A row that clears a link reads first too, to keep a link to a hidden target.
  const readFirst = rows.some(row => row.clearsLink) || !(missing === 'skip' && !hasHooks('checkPermissions') && !hasHooks('beforeDataCallPatchMany') &&
    (selection || databaseFamily(context.db) !== 'mysql'))
  const scoped = Boolean(selection) || !readFirst
  let keptRows = rows
  if (readFirst) {
    const visible = await visibleRows(args, {
      ids: rows.map(row => row.rowContext.id), readsRows: hasHooks('checkPermissions') || rows.some(row => row.clearsLink), storageAdapter
    })
    const kept = new Set(keepVisible({ requested: rows.map(row => row.rowContext.id), visible, missing, scopeName, storageAdapter }))
    keptRows = rows.filter(row => kept.has(row.rowContext.id))
    for (const { rowContext } of keptRows) {
      rowContext.minimalRecord = visible.get(String(storageAdapter.translateFilterValue('id', rowContext.id)))
    }
    await keepHiddenLinks({
      context,
      scopes: api.resources,
      schemaInfo,
      rows: keptRows.filter(row => row.clearsLink).map(({ rowContext }) => ({ updates: rowContext.inputRecord.data.attributes, stored: rowContext.minimalRecord, inputRecord: rowContext.inputRecord }))
    })
    for (const { rowContext, index } of keptRows) {
      try {
        await scope.checkPermissions({ method: 'patch', originalContext: rowContext, [calledMethod]: operation })
      } catch (error) { throw atIndex(error, index) }
    }
  }

  context.ids = keptRows.map(row => String(row.rowContext.id))
  context.inputRecords = keptRows.map(row => row.rowContext.inputRecord)
  await runHooks('beforeDataCallPatchMany')

  const updates = []
  for (const { rowContext, raw, index } of keptRows) {
    let row
    try {
      await applyFieldSetters(rowContext, api, helpers)
      row = storageAdapter.toStorageRow(rowContext.inputRecord.data.attributes || {}, { context: rowContext, operation: 'patch' })
    } catch (error) { throw atIndex(error, index) }
    delete row[storageAdapter.getIdColumn()]
    for (const [field, value] of Object.entries(raw)) row[storageAdapter.translateColumn(field)] = value
    updates.push({ id: rowContext.id, row })
  }

  const changed = new Set((updates.length
    ? await helpers.dataUpdateByIds({ scopeName, context, runHooks, updates, onlyIf, chunkSize, scoped, filters: selection?.filters, lockMode: selection?.lockMode })
    : []).map(String))
  // A row that left the caller's scope after the visibility read is not written.
  const unchanged = updates.length - changed.size
  if (unchanged && !onlyIf && missing === 'throw') throw new RestApiRecordsNotFoundError({ resourceType: scopeName, missing: unchanged })
  // After-hooks see the changed rows' ids and inputs, paired by position.
  const written = keptRows.filter(row => changed.has(String(storageAdapter.translateFilterValue('id', row.rowContext.id))))
  context.ids = written.map(row => String(storageAdapter.translateFilterValue('id', row.rowContext.id)))
  context.inputRecords = written.map(row => row.rowContext.inputRecord)
  await runHooks('afterDataCallPatchMany')

  const response = await manyRowResponse({
    api,
    scopeName,
    context,
    ids: context.ids,
    returning: context.returning,
    format: context.format,
    queryParams: params.queryParams,
    asked,
    // The rows are locked by their UPDATE, which leaves a row whose stored values
    // it repeats as it is, so a plain read could answer an older snapshot.
    locked: true
  })
  await commitOwnedTransaction(context)
  return response
}

async function setupManyWrite ({ params, context, vars, helpers, scope, scopes, scopeName }, method) {
  await checkManyRowRequest({ scope, helpers, context, scopeName, operation: method, method: 'patch' })
  rejectRemovedOptions(params)
  rejectBulkOptions(params)
  context.schemaInfo = scopes[scopeName].vars.schemaInfo
  context.format = resolveFormat(params.format, vars.format)
  context.simplified = context.format === 'plain'
  context.returning = resolveManyRowReturning(params.returning)
  rejectUnknownMethodOptions(params, method)
  context.params = params
}

// One record of attributes for every id: `data: {…}` or `document: { data: {…} }`.
function selectSharedRecord (params, { scopeName, schemaInfo }) {
  const hasData = Object.hasOwn(params, 'data')
  if (hasData === Object.hasOwn(params, 'document')) throw invalid('data', 'Supply exactly one of data or document')
  const record = hasData ? params.data : params.document?.data
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw invalid(hasData ? 'data' : 'document.data', 'The patch must be one record object')
  if (record.id !== undefined) throw invalid(hasData ? 'data.id' : 'document.data.id', 'The patch applies to the listed ids; it cannot carry an id')
  return { inputKey: hasData ? 'data' : 'document', record }
}

function entriesFor (ids, shared, { scopeName, schemaInfo }) {
  return ids.map(id => {
    const record = shared.inputKey === 'data'
      ? { ...shared.record, id }
      : { ...shared.record, type: shared.record.type ?? scopeName, id: String(id) }
    const { document, raw } = toDocument({ record, inputKey: shared.inputKey, scopeName, schemaInfo, allowRaw: true })
    return { id, document, raw }
  })
}

/**
 * A selection that matches no row still refuses the record it would write, as
 * one that matches refuses it at its first row: a caller tried on an empty
 * table meets the refusal it would meet on a full one. The record is checked
 * as given, without the hooks (they see no rows) or its targets' reads. The
 * document contract needs an id, so it gets a placeholder that the field
 * checks then do not see: a declared id field's rules need a row's own id.
 */
async function refuseSharedRecord (args, shared) {
  const { context, scopeName } = args
  const schemaInfo = context.schemaInfo
  const [entry] = entriesFor(['0'], shared, { scopeName, schemaInfo })
  refuseProtectedInput({ ...entry, schemaInfo, index: 0 })
  const rowContext = { ...context, method: 'patch', inputRecord: entry.document, originalInputAttributes: undefined, bulkIndex: 0 }
  try {
    checkRowRequest(args, { rowContext, entry, index: 0 })
  } catch (error) {
    // A resource's id normalizer may refuse the placeholder; no row id is the caller's here.
    // A refusal that names no field is not known to be about the id.
    const fields = isRestApiError(error) && error instanceof RestApiValidationError ? error.details.fields : []
    if (!fields.length || !fields.every(field => field === 'data.0.id')) throw error
    rowContext.inputRecord = entry.document
  }
  delete rowContext.inputRecord.data.id
  rowContext.id = undefined
  await checkRowAttributes(args, { rowContext, raw: entry.raw, index: 0, clearsLink: false }, 'patchWhere')
}

function requireIds (ids, { scopeOptions, vars, scopeName }) {
  if (!Array.isArray(ids) || !ids.length) throw emptyListRefusal('ids')
  return ids.map(id => requireExistingResourceId(id, { scopeOptions, vars, scopeName }))
}

/**
 * Reads every visible identifier the filters select, in keyset pages, with
 * the row lock the write takes (on MySQL and MariaDB; see dataVisibleIds).
 * With `atMost`, stops after that many.
 * @param {any} args
 * @param {Record<string, unknown> | undefined} filters
 * @param {'update' | 'noKeyUpdate'} lockMode
 * @param {{ atMost?: number }} [options]
 */
export async function visibleIdsByFilters ({ helpers, context, runHooks, scopeName }, filters, lockMode, { atMost = Infinity } = {}) {
  const ids = []
  let after
  for (;;) {
    const limit = Math.min(VISIBLE_PAGE_SIZE, atMost - ids.length)
    const page = await helpers.dataVisibleIds({ scopeName, context, runHooks, filters, queryPurpose: 'bulk-write', after, limit, lockMode })
    ids.push(...page)
    if (page.length < limit || ids.length >= atMost) return ids
    after = page[page.length - 1]
  }
}

/** @param {any} args */
export async function patchManyMethod (args) {
  const { params, context, scopeName, log } = args
  try {
    await setupManyWrite(args, 'patchMany')
    const { inputKey, records } = selectManyInput(params)
    const entries = records.map((record, index) => {
      if (record.id === undefined || record.id === null) throw atIndex(invalid('data.id', 'Every patch row needs an id'), index)
      try {
        return { id: record.id, ...toDocument({ record, inputKey, scopeName, schemaInfo: context.schemaInfo, allowRaw: true }) }
      } catch (error) { throw atIndex(error, index) }
    })
    return await runPatchMany(args, { operation: 'patchMany', entries })
  } catch (error) {
    await handleWriteMethodError(error, context, 'PATCH_MANY', scopeName, log, { scope: args.scope, params })
  }
}

/** @param {any} args */
export async function patchWhereIdsMethod (args) {
  const { params, context, scopeName, log } = args
  try {
    await setupManyWrite(args, 'patchWhereIds')
    const shared = selectSharedRecord(params, { scopeName, schemaInfo: context.schemaInfo })
    const ids = requireIds(params.ids, args)
    return await runPatchMany(args, { operation: 'patchWhereIds', entries: entriesFor(ids, shared, { scopeName, schemaInfo: context.schemaInfo }), shared: true })
  } catch (error) {
    await handleWriteMethodError(error, context, 'PATCH_WHERE_IDS', scopeName, log, { scope: args.scope, params })
  }
}

/** @param {any} args */
export async function patchWhereMethod (args) {
  const { params, context, scopeName, vars, helpers, log } = args
  try {
    await setupManyWrite(args, 'patchWhere')
    const shared = selectSharedRecord(params, { scopeName, schemaInfo: context.schemaInfo })
    if (typeof helpers.dataVisibleIds !== 'function') {
      throw unsupported(scopeName, 'patchWhere', 'its storage plugin has no many-row support')
    }
    const filters = validateFilters({ filters: params.filters, scopeName, schemaInfo: context.schemaInfo, vars })
    requireWhereScope({ filters, all: params.all, missing: params.missing, operation: 'patchWhere' })
    const lockMode = resolveLockMode(params.lockMode, 'patchWhere')
    // What does not depend on the rows is refused before the selection is read.
    patchOptions(args, 'patchWhere')
    resolveOnlyIf(params.onlyIf, { schemaInfo: context.schemaInfo, storageAdapter: helpers.getStorageAdapter(scopeName) })
    // The visible ids are read in the write's transaction, so open it first.
    await beginWriteTransaction(context, params.transaction, helpers.newTransaction, args.runHooks)
    context.db = context.transaction
    const ids = await visibleIdsByFilters(args, filters, lockMode)
    if (!ids.length) {
      await refuseSharedRecord(args, shared)
      await commitOwnedTransaction(context)
      return context.returning === 'count' ? { meta: { count: 0 } } : context.returning === 'none' ? undefined : { data: [] }
    }
    return await runPatchMany(args, {
      operation: 'patchWhere', entries: entriesFor(ids, shared, { scopeName, schemaInfo: context.schemaInfo }), started: true, selection: { filters, lockMode }, shared: true
    })
  } catch (error) {
    await handleWriteMethodError(error, context, 'PATCH_WHERE', scopeName, log, { scope: args.scope, params })
  }
}
