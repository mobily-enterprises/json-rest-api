import { RestApiConfigurationError } from '../../../../lib/rest-api-errors.js'
import { ROW_NUMBER_KEY, ROW_COUNT_KEY, DEFAULT_QUERY_LIMIT, DEFAULT_MAX_QUERY_LIMIT, DEFAULT_MAX_INCLUDE_LIMIT } from '../querying-writing/knex-constants.js'
import { prepareReferenceSortColumns } from './knex-query-helpers.js'
import { buildEffectiveSortList, parseSortEntry, resolveSortField } from './query-field-sort-helpers.js'
import { applyDatabaseReadOptions, databaseIdentityExpression } from '../querying-writing/database-value-normalizers.js'

/**
 * The rows an include of a relationship reads (per parent with the window
 * strategy), and the identifiers its default linkage lists per parent: the
 * configured `include.limit`, or the target's query default capped by its
 * queryMaxLimit and 1,000; null when `limit` is null or false (unbounded).
 * @param {string} scopeName - The relationship's target resource
 * @param {Record<string, any>} scopes
 * @param {{ limit?: number | null | false }} [includeConfig]
 * @returns {number | null}
 */
export function includeLimitFor (scopeName, scopes, includeConfig = {}) {
  const vars = scopes[scopeName].vars
  const requested = includeConfig?.limit
  // A configured limit was validated against the declaring resource's queryMaxLimit when it
  // was compiled; capping it again here would return fewer rows than configured, silently.
  const limit = requested === null || requested === false
    ? null
    : requested ?? Math.min(vars.queryDefaultLimit ?? DEFAULT_QUERY_LIMIT,
      vars.queryMaxLimit ?? DEFAULT_MAX_QUERY_LIMIT, DEFAULT_MAX_INCLUDE_LIMIT)
  if (limit !== null && (!Number.isInteger(limit) || limit < 0)) throw new Error(`Invalid include limit for ${scopeName}: expected a non-negative integer or null`)
  return limit
}

/**
 * Up to `limit` rows per parent, first by `orderColumn`, in one statement: a
 * ROW_NUMBER window over each parent. Without window functions it is every row
 * in that order, and the caller keeps the first `limit` of each parent.
 * @param {any} query - A filtered SELECT whose rows name their parent
 * @param {{ db: any, columns: string[], parentColumn: string, orderColumn: string, limit: number, windowFunctions?: boolean }} options
 *   columns: the result columns `query` selects, which the limited rows keep
 */
export function limitRowsPerParent (query, { db, columns, parentColumn, orderColumn, limit, windowFunctions }) {
  if (windowFunctions === false) return query.orderBy(orderColumn)
  query.select(db.raw('ROW_NUMBER() OVER (PARTITION BY ?? ORDER BY ?? ASC) as ??', [parentColumn, orderColumn, ROW_NUMBER_KEY]))
  // The outer SELECT is the one that runs, so it takes the read options (bigint and date handling) itself.
  return applyDatabaseReadOptions(db.select(columns.map(column => `_limited_per_parent.${column}`)).from(query.as('_limited_per_parent'))
    .where(`_limited_per_parent.${ROW_NUMBER_KEY}`, '<=', limit).orderBy(`_limited_per_parent.${ROW_NUMBER_KEY}`))
}

/**
 * Whether an include of the relationship is cut per parent, so its read must name
 * each row's parent: the window strategy always (it refuses a database without
 * window functions), and any limited include on a database with them. Otherwise
 * one limit applies to the whole included set.
 * @param {string} scopeName - The relationship's target resource
 * @param {Record<string, any>} scopes
 * @param {{ strategy?: string, limit?: number | null | false }} [includeConfig]
 * @param {{ windowFunctions?: boolean }} [capabilities]
 * @returns {boolean}
 */
export function includeCutsPerParent (scopeName, scopes, includeConfig = {}, capabilities) {
  return includeConfig?.strategy === 'window' ||
    (capabilities?.windowFunctions !== false && includeLimitFor(scopeName, scopes, includeConfig) !== null)
}

/**
 * Keeps the rows an include read by applyIncludeQueryConfig lists and tells
 * which parents' lists were cut. A per-parent read carries each row's place and
 * its parent's visible count; a read over every parent reads one row past the
 * limit, and when it was cut, any parent's list may be incomplete.
 * @param {Array<Record<string, any>>} rows - The include read's rows, temporary columns still on them
 * @param {{ parentColumn: string, cut: { limit: number | null, perParent: boolean, rowNumberColumn: string, countColumn: string } }} limited
 * @returns {{ rows: Array<Record<string, any>>, metaFor: (parentId: any) => ({ hasMore: true, limit: number } | undefined) }}
 */
export function cutIncludedRows (rows, { parentColumn, cut }) {
  const { limit, perParent, rowNumberColumn, countColumn } = cut
  const complete = { rows, metaFor: () => undefined }
  if (limit === null) return complete
  if (!perParent) return rows.length > limit ? { rows: rows.slice(0, limit), metaFor: () => ({ hasMore: true, limit }) } : complete
  const cutParents = new Set()
  const kept = []
  for (const row of rows) {
    if (Number(row[countColumn]) > limit) cutParents.add(String(row[parentColumn]))
    // A limit of 0 still reads each parent's first row, to count its list.
    if (Number(row[rowNumberColumn]) <= limit) kept.push(row)
  }
  return { rows: kept, metaFor: parentId => cutParents.has(String(parentId)) ? { hasMore: true, limit } : undefined }
}

/**
 * Narrows `query` to each parent's row with the highest `orderColumn`, in one
 * statement: how a hasOne with several children per parent lists the highest.
 * With window functions it is ranked by ROW_NUMBER; without, it is the MAX per
 * parent. With `withCount` each row also carries `ROW_COUNT_KEY`, how many of
 * the parent's rows `query` finds, which callers drop. `query` keeps its own
 * selection and order.
 * @param {any} query - A filtered SELECT whose rows name their parent
 * @param {{ db: any, parentColumn: string, orderColumn: string, windowFunctions?: boolean, withCount?: boolean }} options
 */
export function highestRowPerParent (query, { db, parentColumn, orderColumn, windowFunctions, withCount = false }) {
  const alias = '_highest_per_parent'
  const parent = '__$jsonrestapi_parent$__'
  const highest = '__$jsonrestapi_highest$__'
  const rows = query.clone().clearSelect().clearOrder()
  const perParent = windowFunctions === false
    ? rows.select({ [parent]: parentColumn }).max({ [highest]: orderColumn }).count({ [ROW_COUNT_KEY]: '*' }).groupBy(parentColumn)
    : db.select(parent, highest, ROW_COUNT_KEY).from(rows.select(
      { [parent]: parentColumn, [highest]: orderColumn },
      db.raw('COUNT(*) OVER (PARTITION BY ??) as ??', [parentColumn, ROW_COUNT_KEY]),
      db.raw('ROW_NUMBER() OVER (PARTITION BY ?? ORDER BY ?? DESC) as ??', [parentColumn, orderColumn, ROW_NUMBER_KEY])
    ).as('_ranked_per_parent')).where(ROW_NUMBER_KEY, 1)
  query.join(perParent.as(alias), join => join.on(orderColumn, `${alias}.${highest}`).andOn(parentColumn, `${alias}.${parent}`))
  return withCount ? query.select({ [ROW_COUNT_KEY]: `${alias}.${ROW_COUNT_KEY}` }) : query
}

/** The refusal of a per-parent include on a database without window functions, at startup and on a call. */
export function windowIncludeUnsupported (capabilities, relationship) {
  const { client, version } = capabilities?.dbInfo || {}
  const database = client ? `this database (${client}${version ? ` ${version}` : ''})` : 'this database'
  return new RestApiConfigurationError(
    `Per-parent include limits require window function support: ${relationship ? `relationship ${relationship}` : 'this include'} cuts each parent's list (include strategy 'window'), and ${database} has no window functions. ` +
    "Use include strategy 'standard', or SQLite 3.25+, MySQL 8 or MariaDB 10.2+.",
    { subtype: 'unsupported_operation' })
}

// Apply ordering and limits after target/pivot visibility has constrained the query.
export async function applyIncludeQueryConfig ({ query, scopeName, tableName, parentColumn, includeConfig = {}, context = {}, capabilities, queryFieldRuntimeByField = new Map() }, dependencies) {
  const { scopes, knex, getStorageAdapter } = dependencies
  const db = context.db || context.transaction || knex
  const vars = scopes[scopeName].vars
  const storageAdapter = getStorageAdapter(scopeName)
  const fields = buildEffectiveSortList(includeConfig.orderBy, { defaultSort: vars.defaultSort, schemaInfo: vars.schemaInfo }).map(parseSortEntry)
  const references = await prepareReferenceSortColumns({
    query,
    fields: fields.map(({ field }) => field).filter(field => !queryFieldRuntimeByField.has(field)),
    scopeName,
    tableAlias: tableName,
    context
  }, dependencies)
  const names = new Set([
    ...Object.keys(vars.schemaInfo?.queryFields || {}),
    ...Object.keys(vars.schemaInfo.schemaStructure).flatMap(field => [field, storageAdapter.translateColumn(field)]),
    ...[...references.values()].map(reference => reference.resultColumn)
  ])
  const uniqueName = base => {
    let name = base
    while (names.has(name)) name += '_'
    names.add(name)
    return name
  }
  const parentResultColumn = uniqueName('__jra_include_parent')
  const rowNumberColumn = uniqueName(ROW_NUMBER_KEY)
  const countColumn = uniqueName('__jra_include_count')
  query.select({ [parentResultColumn]: typeof parentColumn === 'string' ? databaseIdentityExpression(db, parentColumn) : parentColumn })
  const ordering = fields.map(({ field, sqlDirection }) => {
    const runtime = queryFieldRuntimeByField.get(field)
    if (runtime) {
      return {
        sql: `(${runtime.sql}) IS NULL ASC, (${runtime.sql}) ${sqlDirection}`,
        bindings: [...runtime.bindings, ...runtime.bindings]
      }
    }
    const actualField = resolveSortField(field, vars.schemaInfo)
    const column = references.get(field)?.column || `${tableName}.${storageAdapter.translateColumn(actualField)}`
    return { sql: `?? IS NULL ASC, ?? ${sqlDirection}`, bindings: [column, column] }
  })
  const orderSql = ordering.map(order => order.sql).join(', ')
  const orderBindings = ordering.flatMap(order => order.bindings)
  const limit = includeLimitFor(scopeName, scopes, includeConfig)

  // Each parent's list is cut on its own, and its visible count, from the same window, tells whether it was.
  const perParent = limit !== null && includeCutsPerParent(scopeName, scopes, includeConfig, capabilities)

  if (perParent) {
    if (capabilities?.windowFunctions === false) throw windowIncludeUnsupported(capabilities)
    query.select(db.raw(`ROW_NUMBER() OVER (PARTITION BY ?? ORDER BY ${orderSql}) as ??`, [parentColumn, ...orderBindings, rowNumberColumn]))
    query.select(db.raw('COUNT(*) OVER (PARTITION BY ??) as ??', [parentColumn, countColumn]))
    query = db.select('*').from(query.as('_windowed')).where(rowNumberColumn, '<=', Math.max(limit, 1))
      .orderBy(parentResultColumn).orderBy(rowNumberColumn)
  } else {
    query.orderByRaw(orderSql, orderBindings)
    // One row past the limit tells a cut set.
    if (limit !== null) query.limit(limit + 1)
  }
  return {
    query: applyDatabaseReadOptions(query),
    parentColumn: parentResultColumn,
    cut: { limit, perParent, rowNumberColumn, countColumn },
    temporaryFields: [parentResultColumn, rowNumberColumn, countColumn, ...[...references.values()].map(reference => reference.resultColumn)]
  }
}
