// Reads that keep the resource's scope: the read-only scoped builder, every-row
// reads in cursor pages, and row locks inside a transaction.
import { RestApiBulkWriteUnsupportedError, RestApiRecordsNotFoundError, RestApiRowLimitError, RestApiValidationError } from '../../../lib/rest-api-errors.js'
import { readOnlyQueryBuilder } from '../lib/querying/read-only-query.js'
import { filterResponseFields, getResourceFieldset } from '../lib/querying-writing/field-utils.js'
import { getRequestedComputedFields, validateRequestedFieldsets } from '../lib/querying-writing/knex-field-helpers.js'
import { resolveFormat } from '../lib/querying-writing/response-options.js'
import { transformJsonApiToSimplified } from '../lib/querying-writing/simplified-helpers.js'
import { normalizeResourceId, requireExistingResourceId } from '../lib/querying-writing/resource-id-normalization.js'
import { chunk } from '../lib/storage/many-row-data-helpers.js'
import { SCALAR_TYPES } from '../lib/querying/aggregate-query.js'
import { databaseFamily } from '../lib/querying-writing/database-capabilities.js'
import { ANY_OWNER, writeConditions } from '../lib/querying/query-constraint.js'
import { applyDatabaseReadOptions, normalizeRecordAttributes, normalizeStoredFieldValue } from '../lib/querying-writing/database-value-normalizers.js'
import { assertBlobReads, columnsWithoutBlobs } from '../lib/querying-writing/blob-fields.js'
import { isSystemContext } from '../../../lib/system-context.js'
import { askedNamedTypes, checkNamedTypePermissions, filterToOneResponseLinkage, snapshotReadRecord } from './common.js'
import { refuseDuplicateIds, rejectUnknownMethodOptions, requireLockTransaction, resolveLockMode, resolveMissing, validateFilters } from './many-row-common.js'

export const SCOPED_QUERY_PURPOSES = new Set(['report', 'bulk-write', 'lock', 'claim'])
const DEFAULT_QUERY_ALL_PAGE = 1000
const MAX_CLAIM = 1000
const MAX_LOCK_WHERE = 1000

// A scoped read asks permission as a query of its resource, with its own flag:
// at the 'request' stage before it validates its options or reads anything, so
// a caller who may not query learns no field or option from them, then at the
// 'record' stage with the validated request.
const checkQueryPermission = (scope, context, flags, stage) =>
  scope.checkPermissions({ method: 'query', originalContext: { ...context, method: 'query', ...flags }, stage })

const invalid = (field, message) => new RestApiValidationError(message, { fields: [field], violations: [{ field, rule: 'scoped_read', message }] })

/**
 * The fields a scopedQuery's `columns` names, checked against the resource's
 * schema: `id` and stored fields, each once, never a blob, and a hidden
 * field only in a system context.
 * @param {unknown} columns
 * @param {any} schemaInfo
 * @param {string} scopeName
 * @param {boolean} system
 * @returns {string[]}
 */
function scopedColumnFields (columns, schemaInfo, scopeName, system) {
  if (!Array.isArray(columns) || !columns.length) throw invalid('columns', 'columns must name at least one field')
  const schema = schemaInfo.schemaStructure || {}
  const named = new Set()
  return columns.map((field, index) => {
    const definition = typeof field === 'string' && Object.hasOwn(schema, field) ? schema[field] : undefined
    if (field !== 'id' && !definition) throw invalid(`columns.${index}`, `'${String(field)}' is not a field of ${scopeName}`)
    if (definition?.type === 'blob') throw invalid(`columns.${index}`, `'${field}' is a blob: a scoped read reads no blob`)
    if (definition && (definition.virtual || definition.computed || definition.belongsToPolymorphic)) {
      throw invalid(`columns.${index}`, `'${field}' is not a stored field of ${scopeName}`)
    }
    if (definition?.hidden === true && !system) throw invalid(`columns.${index}`, `'${field}' is hidden: only a system context reads it`)
    if (named.has(field)) throw invalid(`columns.${index}`, `'${field}' is named twice`)
    named.add(field)
    return /** @type {string} */ (field)
  })
}

/**
 * The resource's table with ownership and row policy applied, as a read-only
 * Knex builder over a derived table named after the alias (or the table), so
 * nothing a caller adds, `orWhere` included, can widen the scope. The derived
 * table selects the fields `columns` names, or every column but the blobs.
 * Resolves to `{ query }`: a builder is thenable, so returning it from an async
 * method would run it.
 * @param {any} args
 */
export async function scopedQueryMethod ({ params, context, vars, helpers, scope, scopes, runHooks, scopeName, api }) {
  const { transaction, alias, purpose = 'report', filters, columns, ...unknown } = params
  context.method = 'scopedQuery'
  context.scopeName = scopeName
  context.schemaInfo = scopes[scopeName].vars.schemaInfo
  context.transaction = transaction
  context.db = transaction
  await checkQueryPermission(scope, context, { scopedQuery: true }, 'request')
  if (Object.keys(unknown).length) throw invalid(Object.keys(unknown)[0], `Unknown scopedQuery options: ${Object.keys(unknown).join(', ')}`)
  if (!SCOPED_QUERY_PURPOSES.has(purpose)) throw invalid('purpose', `purpose must be one of ${[...SCOPED_QUERY_PURPOSES].join(', ')}`)
  if (alias !== undefined && (typeof alias !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias))) {
    throw invalid('alias', 'alias must be an identifier')
  }
  if (typeof helpers.dataScopedQuery !== 'function') {
    throw new RestApiBulkWriteUnsupportedError({ resourceType: scopeName, operation: 'scopedQuery', reason: 'its storage plugin provides no scoped builder' })
  }
  const system = isSystemContext(context)
  const fields = columns === undefined ? undefined : scopedColumnFields(columns, context.schemaInfo, scopeName, system)
  context.queryParams = { filters: validateFilters({ filters, scopeName, schemaInfo: context.schemaInfo, vars }) || {} }
  // A caller who may not query the resource may not build reports on it either.
  await checkQueryPermission(scope, context, { scopedQuery: true }, 'record')
  const { query, alias: name } = await helpers.dataScopedQuery({ scopeName, context, runHooks, alias, purpose, filters: context.queryParams.filters })
  // A report reads no blob: the derived table carries the named fields, or every column but the blobs
  // (and, outside a system context, the hidden fields).
  const storageAdapter = helpers.getStorageAdapter(scopeName)
  const selected = fields
    ? fields.map(field => `${name}.${field === 'id' ? storageAdapter.getIdColumn() : storageAdapter.translateColumn(field)}`)
    : columnsWithoutBlobs(context.schemaInfo, storageAdapter, name, { hidden: system })
  const derived = (transaction || api.knex.instance).from(query.select(selected).as(name))
  return { query: readOnlyQueryBuilder(derived, { resourceType: scopeName }) }
}

/**
 * The field a distinctValues read lists: a stored scalar field whose stored
 * values are its public values, so the database orders what clients see.
 * @param {unknown} field
 * @param {any} schemaInfo
 * @param {string} scopeName
 */
function distinctField (field, schemaInfo, scopeName) {
  const schema = schemaInfo.schemaStructure || {}
  const definition = typeof field === 'string' && Object.hasOwn(schema, field) ? schema[field] : undefined
  if (!definition) throw invalid('field', `'${String(field)}' is not a field of ${scopeName}`)
  if (definition.type === 'blob') throw invalid('field', `'${field}' is a blob: a scoped read reads no blob`)
  if (definition.virtual || definition.computed || definition.belongsToPolymorphic || definition.hidden === true) {
    throw invalid('field', `'${field}' is not a stored field of ${scopeName}`)
  }
  if (!SCALAR_TYPES.has(definition.type)) throw invalid('field', `'${field}' has type '${definition.type}', which has no distinct values to list`)
  if (typeof definition.getter === 'function' || definition.storage?.serialize) {
    throw invalid('field', `'${field}' transforms its stored values, so its distinct values cannot be listed`)
  }
  return definition
}

/**
 * The distinct non-null values of one stored field among the visible rows the
 * filters select, ascending, after `after`, at most `limit` of them, and whether
 * there are more. One statement whose every step is one jump along the field's
 * index, so its cost follows the values returned, not the rows stored: on
 * PostgreSQL and SQLite a recursive query, each step the first value after the
 * last one; on MySQL and MariaDB a GROUP BY the field (a loose index scan). Each
 * step reads the resource through the scoped builder (ownership, row policy
 * and filters), so no step sees a row the caller may not query. The jump needs
 * an index whose columns are the equality filters' fields, then this field.
 * @param {any} args
 */
export async function distinctValuesMethod ({ params, context, vars, helpers, scope, scopes, runHooks, scopeName, api }) {
  const { field, after, limit = vars.queryDefaultLimit, filters, transaction, ...unknown } = params
  context.method = 'distinctValues'
  context.scopeName = scopeName
  context.schemaInfo = scopes[scopeName].vars.schemaInfo
  context.transaction = transaction
  context.db = transaction
  await checkQueryPermission(scope, context, { distinctValues: true }, 'request')
  if (Object.keys(unknown).length) throw invalid(Object.keys(unknown)[0], `Unknown distinctValues options: ${Object.keys(unknown).join(', ')}`)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > vars.queryMaxLimit) {
    throw invalid('limit', `limit must be an integer from 1 to ${vars.queryMaxLimit}`)
  }
  if (after !== undefined && !['string', 'number', 'boolean'].includes(typeof after)) {
    throw invalid('after', 'after must be the last value of the previous page')
  }
  if (typeof helpers.dataScopedQuery !== 'function') {
    throw new RestApiBulkWriteUnsupportedError({ resourceType: scopeName, operation: 'distinctValues', reason: 'its storage plugin provides no scoped builder' })
  }
  const definition = distinctField(field, context.schemaInfo, scopeName)
  context.queryParams = { filters: validateFilters({ filters, scopeName, schemaInfo: context.schemaInfo, vars }) || {} }
  await checkQueryPermission(scope, context, { distinctValues: true }, 'record')
  const { query, alias } = await helpers.dataScopedQuery({ scopeName, context, runHooks, purpose: 'report', filters: context.queryParams.filters })

  const db = transaction || api.knex.instance
  const storageAdapter = helpers.getStorageAdapter(scopeName)
  // The ownership columns the scope pins to one owner: grouping by them too
  // keeps the groups and lets MySQL and MariaDB read the index they lead as a
  // loose index scan. Shared rows (NULL owner) would add a second value.
  const shared = new Set((context.schemaInfo.autofilter?.filters || []).filter(filter => filter.shared).map(filter => filter.field))
  const pinned = Object.entries(context[writeConditions]?.[scopeName] || {})
    .filter(([owner, value]) => value !== null && value !== ANY_OWNER && !shared.has(owner) && owner !== field)
    .map(([owner], index) => ({ name: `o${index}`, column: `${alias}.${storageAdapter.translateColumn(owner)}` }))
  // The scoped rows as a derived table, so a step's condition cannot widen the
  // scope; the database merges it into each step, which then reads the index.
  const source = query.clearSelect().clearOrder().select({
    v: `${alias}.${storageAdapter.translateColumn(field)}`,
    ...Object.fromEntries(pinned.map(({ name, column }) => [name, column]))
  })
  const scoped = () => db.from(source.clone().as('__jra_scoped'))
  const start = after === undefined
    ? scoped().whereNotNull('__jra_scoped.v')
    : scoped().where('__jra_scoped.v', '>', storageAdapter.translateFilterValue(field, after))
  let rows
  if (databaseFamily(db) === 'mysql') {
    const groups = [...pinned.map(({ name }) => `__jra_scoped.${name}`), '__jra_scoped.v']
    rows = await applyDatabaseReadOptions(start.select('__jra_scoped.v').groupBy(groups).orderBy(groups).limit(limit + 1))
  } else {
    const step = from => from.select('__jra_scoped.v').orderBy('__jra_scoped.v').limit(1)
    const next = step(scoped().where('__jra_scoped.v', '>', db.ref('__jra_distinct.v')))
    // n counts the steps, so the recursion stops after limit + 1 values.
    const recursive = db.raw('select ?, 1 union all select ?, ?? + 1 from ?? where ?? is not null and ?? <= ?',
      [step(start), next, '__jra_distinct.n', '__jra_distinct', '__jra_distinct.v', '__jra_distinct.n', limit])
    rows = await applyDatabaseReadOptions(db.withRecursive('__jra_distinct', ['v', 'n'], recursive)
      .select('v').from('__jra_distinct').whereNotNull('v').orderBy('n'))
  }
  const values = rows.map(row => normalizeStoredFieldValue(row.v, definition, { fieldName: field, resourceType: scopeName }))
  const more = values.length > limit
  if (more) values.pop()
  return { values, more }
}

/**
 * Every row the filters select, read in cursor pages of `pageSize` rows.
 * @param {any} args
 */
export async function queryAllMethod ({ params, context, vars, scopes, scopeName, api }) {
  const { queryParams: givenQueryParams, transaction, pageSize = DEFAULT_QUERY_ALL_PAGE, rowLimit, format, ...unknown } = params
  // null reads as no parameters, as query() takes it.
  const queryParams = givenQueryParams ?? {}
  const requestContext = { ...context, scopeName, schemaInfo: scopes[scopeName].vars.schemaInfo, transaction, db: transaction }
  await checkQueryPermission(api.resources[scopeName], requestContext, {}, 'request')
  if (Object.keys(unknown).length) throw invalid(Object.keys(unknown)[0], `Unknown queryAll options: ${Object.keys(unknown).join(', ')}`)
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw invalid('pageSize', 'pageSize must be a positive integer')
  if (rowLimit !== undefined && (!Number.isSafeInteger(rowLimit) || rowLimit < 1)) throw invalid('rowLimit', 'rowLimit must be a positive integer')
  if (queryParams.page !== undefined) throw invalid('queryParams.page', 'queryAll pages by itself; leave out queryParams.page')
  // Its pages take these, so each named type is asked once.
  const asked = await checkNamedTypePermissions({ ...requestContext, queryParams }, scopes)
  // It keeps every page, so it holds no blob.
  assertBlobReads({ context: { ...context, queryParams }, scopes, scopeName, rows: Infinity, operation: 'queryAll' })
  const resolvedFormat = resolveFormat(format, vars.format)
  const sort = queryParams.sort?.length ? queryParams.sort : ['id']

  const data = []
  const included = new Map()
  let cursor
  do {
    const page = await api.resources[scopeName].query({
      format: resolvedFormat,
      transaction,
      pageSizeLimit: pageSize,
      queryParams: { ...queryParams, sort, page: cursor ? { size: pageSize, after: cursor } : { size: pageSize } },
      [askedNamedTypes]: asked
    }, { ...context })
    data.push(...page.data)
    for (const resource of page.included || []) included.set(`${resource.type}:${resource.id}`, resource)
    if (rowLimit !== undefined && data.length > rowLimit) throw new RestApiRowLimitError({ resourceType: scopeName, rowLimit })
    cursor = page.meta?.pagination?.hasMore ? page.meta.pagination.cursor?.next : undefined
  } while (cursor)
  return resolvedFormat === 'jsonapi' && included.size ? { data, included: [...included.values()] } : { data }
}

// The rows a lock read leave through the read pipeline `query` runs after its
// data call, so masking and denials apply to them too: checkDataPermissions for
// each row as `get` runs it, enrichRecord, computed fields, the finish hooks,
// sparse fieldsets and the plain format. Hooks see method 'query' and lock: true.
// `lockedLinks` (lockByIds and lockWhere): the rows' to-one links are checked
// with a locking read too, as the rows were read, so a target committed after
// the transaction's first plain read is seen (see filterToOneResponseLinkage).
// A claim never waits for a lock, so its link check stays a plain read.
async function finishLockedRead ({ document, context, scope, scopes, scopeName, runHooks, hasHooks, hookNames, lockedLinks = false }) {
  context.method = 'query'
  context.lock = true
  context.record = normalizeRecordAttributes(document, scopes)
  if (hasHooks('checkDataPermissions') || hasHooks('checkDataPermissionsGet')) {
    for (const entry of context.record.data) {
      const recordContext = { ...context, method: 'get', id: entry.id, record: { data: entry } }
      await runHooks('checkDataPermissions', recordContext)
      await runHooks('checkDataPermissionsGet', recordContext)
    }
  }
  snapshotReadRecord(context, scopes, hookNames, 'query')
  await runHooks('enrichRecord')
  const computedFields = scope.vars.schemaInfo?.computed || {}
  const requestedComputedFields = getRequestedComputedFields(scopeName, getResourceFieldset(context.queryParams.fields, scopeName), computedFields)
  for (const entry of context.record.data) {
    entry.attributes = await scope.enrichAttributes({
      id: entry.id,
      attributes: entry.attributes,
      parentContext: context,
      requestedComputedFields,
      isMainResource: true,
      computedDependencies: context.computedDependencies
    })
  }
  await runHooks('finish')
  await runHooks('finishQuery')
  await filterToOneResponseLinkage(context, scopes, hookNames, { locked: lockedLinks })
  const record = normalizeRecordAttributes(context.record, scopes, { source: 'response' })
  filterResponseFields(record, context.queryParams.fields)
  if (context.format !== 'plain') return { data: record.data }
  const schemaInfo = scope.vars.schemaInfo
  return transformJsonApiToSimplified({ record }, {
    context: { schemaStructure: schemaInfo.schemaInstance.structure, schemaRelationships: schemaInfo.schemaRelationships, scopes, include: context.queryParams.include }
  })
}

// Returns the lock mode, validated with the rest before any statement and after
// the method-level permission check.
async function setupLockRead ({ params, context, vars, helpers, scope, scopes, scopeName }, operation, storageHelper) {
  context.method = operation
  context.scopeName = scopeName
  context.schemaInfo = scopes[scopeName].vars.schemaInfo
  context.transaction = params.transaction
  context.db = params.transaction
  await checkQueryPermission(scope, context, { lock: true }, 'request')
  rejectUnknownMethodOptions(params, operation)
  requireLockTransaction({ transaction: params.transaction, scopeName, operation })
  const lockMode = resolveLockMode(params.lockMode, operation)
  if (typeof helpers[storageHelper] !== 'function') {
    throw new RestApiBulkWriteUnsupportedError({ resourceType: scopeName, operation, reason: 'its storage plugin has no row locks (AnyAPI storage has none)' })
  }
  context.format = resolveFormat(params.format, vars.format)
  context.simplified = context.format === 'plain'
  const fields = params.queryParams?.fields
  if (params.queryParams != null && Object.keys(params.queryParams).some(key => key !== 'fields')) {
    throw invalid('queryParams', `${operation} takes only queryParams.fields`)
  }
  context.queryParams = { fields: fields ?? {} }
  await checkNamedTypePermissions(context, scopes)
  await validateRequestedFieldsets(context, scopes)
  return lockMode
}

/**
 * Locks the visible rows among `ids` until the transaction ends, in id order,
 * and returns them as the locking read saw them. That read is the first
 * statement on the rows and decides visibility itself, so the transaction's
 * snapshot starts after any lock wait. On MySQL it locks every listed row,
 * hidden ones too, before it checks the scope (see guide 34).
 * @param {any} args
 */
export async function lockByIdsMethod (args) {
  const { params, context, helpers, scope, scopes, runHooks, hasHooks, hookNames, scopeName, scopeOptions, vars } = args
  const lockMode = await setupLockRead(args, 'lockByIds', 'dataLockByIds')
  if (!Array.isArray(params.ids) || !params.ids.length) throw invalid('ids', 'ids must be a non-empty array')
  const ids = params.ids.map(id => requireExistingResourceId(id, { scopeOptions, vars, scopeName }))
  const storageAdapter = helpers.getStorageAdapter(scopeName)
  refuseDuplicateIds(ids, storageAdapter, 'ids')
  const missing = resolveMissing(params.missing)
  assertBlobReads({ context, scopes, scopeName, rows: ids.length, operation: 'lockByIds' })
  await checkQueryPermission(scope, context, { lock: true }, 'record')
  // Sorted before chunking, so lists longer than a chunk still lock in one
  // order across transactions: a list of integers numerically, any other list
  // by code unit (the database's order for a binary collation).
  const keys = ids.map(id => String(storageAdapter.translateFilterValue('id', id)))
  const numeric = keys.every(key => /^-?\d+$/.test(key))
  const sorted = ids
    .map((id, index) => ({ id, key: numeric ? BigInt(keys[index]) : keys[index] }))
    .sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
    .map(entry => entry.id)
  const document = { data: [] }
  for (const part of chunk(sorted, 1000)) {
    document.data.push(...(await helpers.dataLockByIds({ scopeName, context, runHooks, ids: part, lockMode })).data)
  }
  if (document.data.length < ids.length && missing === 'throw') {
    throw new RestApiRecordsNotFoundError({ resourceType: scopeName, missing: ids.length - document.data.length })
  }
  if (!document.data.length) return { data: [] }
  return finishLockedRead({ document, context, scope, scopes, scopeName, runHooks, hasHooks, hookNames, lockedLinks: true })
}

/**
 * The order of a lock read: `sort`'s stored fields ('-' for descending), each
 * `{ field, direction }`, refused before any statement when one is no stored
 * field that sorts.
 * @param {unknown} sortParam
 * @param {Record<string, any>} schema The resource's schema structure.
 */
function lockSort (sortParam, schema) {
  if (!Array.isArray(sortParam)) throw invalid('sort', 'sort must be an array of fields')
  return sortParam.map((entry, index) => {
    const field = typeof entry === 'string' ? entry.replace(/^-/, '') : null
    if (!field || (field !== 'id' && (!schema[field] || schema[field].virtual || schema[field].computed || schema[field].type === 'blob'))) {
      throw invalid(`sort.${index}`, `'${entry}' is not a stored field that sorts`)
    }
    return { field, direction: entry.startsWith('-') ? 'desc' : 'asc' }
  })
}

/**
 * Locks the visible rows the filters select until the transaction ends,
 * waiting for transactions that hold them, so a row that starts to match while
 * the lock waits is locked and returned too. At most 1,000 rows (more throw
 * RestApiRowLimitError), or with `limit` the first `limit` of them. With `sort`
 * or `limit` it locks and answers the rows in `sort` order (stored fields, then
 * id; by id with `limit` alone); without either, in id order, and on MySQL and
 * MariaDB in the order of the index the read is forced onto (see dataLockWhere).
 * `after` (an id) pages in id order: it locks only the rows after that id, so
 * a caller locks more than 1,000 rows as pages of `limit`, each starting after
 * the last id of the one before, until a page comes back short.
 * @param {any} args
 */
export async function lockWhereMethod (args) {
  const { params, context, vars, helpers, scope, scopes, runHooks, hasHooks, hookNames, scopeName, scopeOptions } = args
  const lockMode = await setupLockRead(args, 'lockWhere', 'dataLockWhere')
  const filters = validateFilters({ filters: params.filters, scopeName, schemaInfo: context.schemaInfo, vars })
  const { limit } = params
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LOCK_WHERE)) {
    throw invalid('limit', `limit must be an integer from 1 to ${MAX_LOCK_WHERE}`)
  }
  const after = params.after === undefined ? undefined : normalizeResourceId(params.after, { scopeOptions, vars })
  if (after === null) throw invalid('after', 'after must be the id of the last row the previous page locked')
  if (after !== undefined && params.sort !== undefined) throw invalid('after', 'after pages in id order, so it takes no sort')
  const sort = params.sort === undefined ? undefined : lockSort(params.sort, context.schemaInfo.schemaStructure)
  assertBlobReads({ context, scopes, scopeName, rows: MAX_LOCK_WHERE + 1, operation: 'lockWhere' })
  await checkQueryPermission(scope, context, { lock: true }, 'record')
  const order = sort ?? (limit === undefined && after === undefined ? undefined : [])
  const document = await helpers.dataLockWhere({ scopeName, context, runHooks, filters, limit: limit ?? MAX_LOCK_WHERE + 1, order, after, lockMode })
  if (limit === undefined && document.data.length > MAX_LOCK_WHERE) {
    throw new RestApiRowLimitError({ resourceType: scopeName, rowLimit: MAX_LOCK_WHERE, operation: 'lockWhere' })
  }
  return finishLockedRead({ document, context, scope, scopes, scopeName, runHooks, hasHooks, hookNames, lockedLinks: true })
}

/**
 * Takes up to `limit` rows the filters select that no other transaction holds
 * (SELECT … FOR UPDATE SKIP LOCKED), for job queues.
 * @param {any} args
 */
export async function claimMethod (args) {
  const { params, context, vars, helpers, scope, scopes, runHooks, hasHooks, hookNames, scopeName } = args
  const lockMode = await setupLockRead(args, 'claim', 'dataClaim')
  const limit = params.limit ?? 1
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CLAIM) throw invalid('limit', `limit must be an integer from 1 to ${MAX_CLAIM}`)
  const filters = validateFilters({ filters: params.filters, scopeName, schemaInfo: context.schemaInfo, vars })
  const sort = lockSort(params.sort ?? ['id'], context.schemaInfo.schemaStructure)
  assertBlobReads({ context, scopes, scopeName, rows: limit, operation: 'claim' })
  await checkQueryPermission(scope, context, { lock: true }, 'record')
  const document = await helpers.dataClaim({ scopeName, context, runHooks, filters, sort, limit, lockMode })
  return finishLockedRead({ document, context, scope, scopes, scopeName, runHooks, hasHooks, hookNames })
}
