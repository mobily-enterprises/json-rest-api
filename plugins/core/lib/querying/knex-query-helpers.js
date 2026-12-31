import { unregisteredResource } from '../querying-writing/relationship-declarations.js'
import { assertScalarQueryField } from '../querying-writing/field-utils.js'
import { buildJoinChain } from './knex-cross-table-search.js'
import { createStorageAdapterUtilities } from './storage-adapter-utils.js'
import { unwrapQueryBuilderState } from './query-builder-utils.js'
import { RestApiConfigurationError, RestApiValidationError } from '../../../../lib/rest-api-errors.js'
import { resolveSortField } from './query-field-sort-helpers.js'
import { databaseIdentityExpression } from '../querying-writing/database-value-normalizers.js'
import { databaseFamily } from '../querying-writing/database-capabilities.js'
import { belongsToFieldsByAlias } from '../querying-writing/schema-link-facts.js'
import { atParameter } from '../../../../lib/error-context.js'

/**
 * What a field's column holds: `'text'` (on AnyAPI the id, belongsTo, id and string slots; in a table, a string
 * field), `'integer'` (a table's `id` or `integer` field) or `'other'`, which a table's id no field declares is:
 * its column may hold anything.
 * @param {Record<string, any>} scopes @param {any} adapterUtils @param {string} scopeName @param {string} field
 */
const storedKind = (scopes, adapterUtils, scopeName, field) => {
  const schemaInfo = scopes[scopeName]?.vars?.schemaInfo
  const idProperty = schemaInfo?.idProperty || 'id'
  const isId = field === 'id' || field === idProperty
  // The id is declared as `id` (stored in the idProperty column) or under the idProperty itself.
  const definition = isId
    ? schemaInfo?.schemaStructure?.id ?? schemaInfo?.schemaStructure?.[idProperty]
    : schemaInfo?.schemaStructure?.[field]
  if (adapterUtils.fetchStorageAdapter(scopeName)?.isCanonical()) {
    return isId || Boolean(definition?.belongsTo) || ['id', 'string'].includes(definition?.type) ? 'text' : 'other'
  }
  if (definition?.type === 'string') return 'text'
  return ['id', 'integer'].includes(definition?.type) ? 'integer' : 'other'
}

// The bigint a column of text holds when it is a bigint's own decimal text (no sign but '-', no leading zero),
// else NULL: CASE tests the text before it casts, so no stored text is refused.
const BIGINT_OF_TEXT = "case when ?? ~ '^(0|-{0,1}[1-9][0-9]{0,18})$' and cast(?? as numeric) between -9223372036854775808 and 9223372036854775807 then cast(?? as bigint) end"

/**
 * An id comparison of two columns, `{ sql, bindings }` for a raw condition. PostgreSQL compares no text with a
 * number: there a text side met by a numeric one is compared with the number's text, and, when the number is an
 * integer, also as a number, so the planner can seek either column's index; the two agree on every value.
 * @param {any} db @param {{ column: string, kind: string }} left @param {{ column: string, kind: string }} right
 */
const idComparison = (db, left, right) => {
  const leftText = left.kind === 'text'
  if (databaseFamily(db) !== 'pg' || leftText === (right.kind === 'text')) return { sql: '?? = ??', bindings: [left.column, right.column] }
  const [text, number] = leftText ? [left, right] : [right, left]
  const asText = { sql: '?? = cast(?? as text)', bindings: [text.column, number.column] }
  if (number.kind !== 'integer') return asText
  return { sql: `${asText.sql} and ?? = ${BIGINT_OF_TEXT}`, bindings: [...asText.bindings, number.column, text.column, text.column, text.column] }
}

const referenceVisibility = Symbol('referenceVisibility')

// Marks the semi-join a one-to-many cross-table filter adds: it reads other tables, as a join does.
const oneToManyFilter = Symbol('oneToManyFilter')

/**
 * Whether a query filters through the semi-join of a one-to-many cross-table filter, which joins derived
 * tables as a to-one filter's join does.
 * @param {any} query
 */
export const hasOneToManyFilter = query => query._statements.some(statement => statement.value?.[oneToManyFilter])

// Lookups that depend only on one resource's compiled schema, built at its first filtered query and kept
// while its schemaInfo is the same object: compiling the resource again replaces that object.
const schemaLookups = new WeakMap()
const lookupOf = (schemaInfo, name, build) => {
  if (!schemaInfo || typeof schemaInfo !== 'object') return build(schemaInfo)
  let lookups = schemaLookups.get(schemaInfo)
  if (!lookups) schemaLookups.set(schemaInfo, (lookups = new Map()))
  if (!lookups.has(name)) lookups.set(name, build(schemaInfo))
  return lookups.get(name)
}

// Each polymorphic id and type field, with the first polymorphic relationship that names it.
const polymorphicReferences = schemaInfo => lookupOf(schemaInfo, 'polymorphicReferences', () => {
  const references = new Map()
  for (const [name, definition] of Object.entries({ ...schemaInfo?.schemaStructure, ...schemaInfo?.schemaRelationships })) {
    const polymorphic = definition?.belongsToPolymorphic
    if (!polymorphic) continue
    const reference = {
      idField: polymorphic.idField || `${name}_id`,
      typeField: polymorphic.typeField || `${name}_type`,
      targets: polymorphic.types
    }
    for (const field of [reference.idField, reference.typeField]) if (!references.has(field)) references.set(field, reference)
  }
  return references
})

// The names a result row of the resource already holds: its query fields, its fields and their columns.
const resultColumnNames = (schemaInfo, storageAdapter) => {
  const byAdapter = lookupOf(schemaInfo, 'resultColumnNames', () => new WeakMap())
  if (!byAdapter.has(storageAdapter)) {
    byAdapter.set(storageAdapter, new Set([
      ...Object.keys(schemaInfo.queryFields || {}),
      ...Object.keys(schemaInfo.schemaStructure).flatMap(field => [field, storageAdapter.translateColumn(field)])
    ]))
  }
  return byAdapter.get(storageAdapter)
}

// The search fields, in declaration order, less those no dotted path can make join (polymorphic ones, and
// plain text fields), which the cross-table filter hook would pass over anyway.
const withoutPath = field => field == null || (typeof field === 'string' && !field.includes('.'))
const crossTableSearchFields = schemaInfo => lookupOf(schemaInfo, 'crossTableSearchFields', () =>
  Object.entries(schemaInfo.searchSchemaStructure).filter(([, fieldDef]) => !(fieldDef && typeof fieldDef === 'object' &&
    (fieldDef.polymorphicField || (withoutPath(fieldDef.actualField) &&
      (!Array.isArray(fieldDef.oneOf) || fieldDef.oneOf.every(field => typeof field === 'string' && !field.includes('.'))))))))
// Text operators match the value as written. LIKE gives %, _ and its escape
// character a meaning of their own, so each is escaped with a backslash that the
// statement names as its escape character: SQLite has no default one, and
// MySQL's and PostgreSQL's default backslash would otherwise read `a\b` as `ab`.
const LIKE_ESCAPE = '\\'
const escapeLikeText = text => text.replace(/[\\%_]/g, character => `${LIKE_ESCAPE}${character}`)
// SQL never matches null against a non-null operand with these.
const NULL_REJECTING_OPERATORS = new Set(['=', '==', '!=', '<>', '<', '<=', '>', '>=', 'in', 'between', 'like', 'contains', 'startswith', 'endswith'])

// A filter's value normalized for storage; a refusal names the filter the caller sent, which may search another field.
const atFilter = (filterKey, normalize) => (field, value) => {
  try { return normalize(field, value) } catch (error) { throw atParameter(error, `filters.${filterKey}`) }
}

// `scopeName`'s rows the caller sees, as a source to join. `queryPurpose`: a read's own resource in its own
// semi-join is scoped as that read is.
async function buildSearchJoinQuery ({ scopeName, scopes, context, adapterUtils, db, queryPurpose = 'search-join' }) {
  const scope = scopes[scopeName]
  const storageAdapter = adapterUtils.fetchStorageAdapter(scopeName)
  if (!scope || !storageAdapter) throw unregisteredResource(scopeName)
  const tableName = storageAdapter.getTableName()
  const query = storageAdapter.buildBaseQuery({ transaction: db }).select(`${tableName}.*`)
  const state = await scope.applyQueryFilters({
    query,
    scopeName,
    tableName,
    db,
    storageAdapter,
    schemaInfo: scope.vars.schemaInfo,
    queryPurpose,
    isAnyApi: storageAdapter.isCanonical()
  }, { ...context, queryParams: {}, scopeName, schemaInfo: scope.vars.schemaInfo, storageAdapter })
  return { query: unwrapQueryBuilderState(state, query) }
}

async function resolveSearchColumns (references, { scopes, context, adapterUtils, db, operation = 'filter' }) {
  const columns = new Map()
  for (const [key, { scopeName, field, alias }] of references) {
    const column = adapterUtils.translateColumn(scopeName, field, alias)
    const schemaInfo = scopes[scopeName]?.vars?.schemaInfo
    const fieldDef = schemaInfo?.schemaStructure?.[field]
    assertScalarQueryField(fieldDef, field, operation)
    let idField, typeField, targets
    if (fieldDef?.belongsTo) {
      idField = field
      targets = [fieldDef.belongsTo]
    } else {
      const reference = polymorphicReferences(schemaInfo).get(field)
      if (reference) ({ idField, typeField, targets } = reference)
    }
    if (!targets) {
      columns.set(key, column)
      continue
    }

    const selections = []
    const targetAlias = alias === '__jra_reference' ? '__jra_reference_target' : '__jra_reference'
    for (const target of targets) {
      const state = await buildSearchJoinQuery({ scopeName: target, scopes, context, adapterUtils, db })
      const targetId = adapterUtils.translateColumn(target, 'id', targetAlias)
      const referenceId = adapterUtils.translateColumn(scopeName, idField, alias)
      const match = idComparison(db, { column: targetId, kind: storedKind(scopes, adapterUtils, target, 'id') },
        { column: referenceId, kind: storedKind(scopes, adapterUtils, scopeName, idField) })
      const selection = db.queryBuilder().from(state.query.as(targetAlias)).select(db.raw('1'))
        .whereRaw(match.sql, match.bindings)
      if (typeField) selection.where(adapterUtils.translateColumn(scopeName, typeField, alias), adapterUtils.translateFilterValue(scopeName, typeField, target))
      selections.push(selection)
    }
    columns.set(key, { column, [referenceVisibility]: selections })
  }
  return columns
}

// The reference columns of `fields`, read in `scopeName`'s rows as `alias`, each
// with its visibility selections when the field links a record.
async function resolveReferenceColumns ({ fields, scopeName, alias, context, operation }, dependencies) {
  const { scopes, knex, getStorageAdapter } = dependencies
  const storageAdapter = getStorageAdapter(scopeName)
  const adapterUtils = createStorageAdapterUtilities({
    context: {
      ...context, knexQuery: { scopeName, tableName: storageAdapter.getTableName(), storageAdapter }
    }
  }, dependencies)
  const references = new Map(fields.map(field => [field, { scopeName, alias, field }]))
  return resolveSearchColumns(references, { scopes, context, adapterUtils, db: context.db || context.transaction || knex, operation })
}

/**
 * For each of `fields` that links a record (a belongs-to, or a polymorphic type
 * or id), the EXISTS selections of which one holds when the caller sees the
 * record its stored value names in a row of `scopeName` read as `alias`: none
 * holds for a hidden or missing record. Fields that link nothing are left out.
 * @param {{ fields: string[], scopeName: string, alias: string, context: any, operation?: string }} request
 * @param {{ scopes: Record<string, any>, knex: any, getStorageAdapter: Function }} dependencies
 * @returns {Promise<Map<string, any[]>>}
 */
export async function referenceVisibilitySelections ({ fields, scopeName, alias, context, operation = 'filter' }, dependencies) {
  const selections = new Map()
  if (!fields.length) return selections
  for (const [field, reference] of await resolveReferenceColumns({ fields, scopeName, alias, context, operation }, dependencies)) {
    if (reference?.[referenceVisibility]) selections.set(field, reference[referenceVisibility])
  }
  return selections
}

/**
 * Left-joins to `query`, for each of `fields` that links a record, its value
 * where the caller sees that record and NULL elsewhere, as reads show the link:
 * `${joinAlias}.__jra_value`, a plain column a statement can group and order by.
 * @returns {Promise<Map<string, { column: string, referenceField: string }>>}
 */
export async function joinVisibleReferenceValues ({ query, fields, scopeName, tableAlias, context, aliasPrefix, operation = 'filter' }, dependencies) {
  const { scopes, knex, getStorageAdapter } = dependencies
  const storageAdapter = getStorageAdapter(scopeName)
  const tableName = storageAdapter.getTableName()
  const db = context.db || context.transaction || knex
  const schemaInfo = scopes[scopeName].vars.schemaInfo
  const referenceFields = new Map(fields.map(field => [field, resolveSortField(field, schemaInfo)]))
  const resolved = await resolveReferenceColumns({ fields: [...new Set(referenceFields.values())], scopeName, alias: tableName, context, operation }, dependencies)
  const columns = new Map()
  for (const [field, referenceField] of referenceFields) {
    const reference = resolved.get(referenceField)
    const selections = reference?.[referenceVisibility]
    if (!selections) continue
    const joinAlias = `${aliasPrefix}${columns.size}${tableAlias === `${aliasPrefix}${columns.size}` ? '_target' : ''}`
    // A filtered copy preserves the source column's affinity and collation.
    const visibleSource = storageAdapter.buildBaseQuery({ transaction: db })
      .select({ __jra_id: `${tableName}.${storageAdapter.getIdColumn()}`, __jra_value: reference.column })
      .where(function () {
        if (selections.length === 0) this.whereRaw('1 = 0')
        for (const selection of selections) this.orWhereExists(selection)
      })
    query.leftJoin(visibleSource.as(joinAlias), `${tableAlias}.${storageAdapter.getIdColumn()}`, `${joinAlias}.__jra_id`)
    columns.set(field, { column: `${joinAlias}.__jra_value`, referenceField })
  }
  return columns
}

export async function prepareReferenceSortColumns ({ query, fields, scopeName, tableAlias, context }, dependencies) {
  const { scopes, knex, getStorageAdapter } = dependencies
  const storageAdapter = getStorageAdapter(scopeName)
  const db = context.db || context.transaction || knex
  const schemaInfo = scopes[scopeName].vars.schemaInfo
  const columns = await joinVisibleReferenceValues({ query, fields, scopeName, tableAlias, context, aliasPrefix: '__jra_sort_', operation: 'sort' }, dependencies)
  if (!columns.size) return columns
  const schemaNames = resultColumnNames(schemaInfo, storageAdapter)
  const taken = name => fields.includes(name) || schemaNames.has(name)
  let resultIndex = 0
  for (const entry of columns.values()) {
    while (taken(`__jra_sort_value_${resultIndex}`)) resultIndex++
    const resultColumn = `__jra_sort_value_${resultIndex++}`
    query.select({ [resultColumn]: databaseIdentityExpression(db, entry.column) })
    Object.assign(entry, { resultColumn })
  }
  return columns
}

// Resolve operator with sensible defaults for fields declared in searchSchema.
// - If filterOperator is provided, use it as-is
// - If no operator is provided, default to '='
export function resolveSearchOperator (fieldDef) {
  if (fieldDef && fieldDef.filterOperator) return String(fieldDef.filterOperator)
  return '='
}

// Apply a comparison for a single field/operator/value onto a query builder.
// Handles text matching, IN, BETWEEN, and explicit null comparisons.
export function applyWhereForOperator ({ builder, columnRef, operator, value, knex, or = false }) {
  const method = or ? 'orWhere' : 'where'
  const methodNull = or ? 'orWhereNull' : 'whereNull'
  const methodIn = or ? 'orWhereIn' : 'whereIn'

  const selections = columnRef?.[referenceVisibility]
  if (selections) {
    const visible = function () {
      if (selections.length === 0) this.whereRaw('1 = 0')
      for (const selection of selections) this.orWhereExists(selection)
    }
    const visibleMatch = function () {
      this.where(visible)
      applyWhereForOperator({ builder: this, columnRef: columnRef.column, operator, value, knex })
    }
    // A hidden reference reads as null. When null cannot match, leave that branch
    // out: an OR with it keeps planners from using an index on the column.
    const values = Array.isArray(value) ? value : [value]
    if (NULL_REJECTING_OPERATORS.has(String(operator || '=').toLowerCase()) && values.length && values.every(item => item != null)) {
      builder[method](visibleMatch)
      return
    }
    // Compare the column itself to preserve driver affinity and collation.
    builder[method](function () {
      this.where(visibleMatch).orWhere(function () {
        this.whereNot(visible)
        applyWhereForOperator({ builder: this, columnRef: knex.raw('null'), operator, value, knex })
      })
    })
    return
  }
  const op = typeof operator === 'string' ? operator.toLowerCase() : operator
  const textSearch = ['like', 'contains', 'startswith', 'endswith'].includes(op)

  // Normalize scalar from possibly array input
  const firstVal = Array.isArray(value) ? value[0] : value

  // Null handling for equality and string ops
  if (firstVal === null || firstVal === undefined) {
    if (textSearch) {
      builder[methodNull](columnRef)
      return
    }
    if (op === '=' || op === '==') {
      builder[methodNull](columnRef)
      return
    }
    if (op === '!=' || op === '<>' || op === 'is not') {
      builder[or ? 'orWhereNotNull' : 'whereNotNull'](columnRef)
      return
    }
  }

  // Text search operators
  if (textSearch) {
    const textColumn = databaseFamily(knex) === 'pg' ? knex.raw('cast(?? as text)', [columnRef]) : columnRef
    const prefix = op === 'startswith' ? '' : '%'
    const suffix = op === 'endswith' ? '' : '%'
    builder[or ? 'orWhereRaw' : 'whereRaw']('?? like ? escape ?', [textColumn, `${prefix}${escapeLikeText(String(firstVal))}${suffix}`, LIKE_ESCAPE])
    return
  }

  // Array-based operators
  if (op === 'in') {
    const values = Array.isArray(value) ? value : [value]
    builder[methodIn](columnRef, values)
    return
  }
  if (op === 'between') {
    if (!Array.isArray(value) || value.length !== 2 || value.some(bound => bound == null)) {
      throw new RestApiValidationError('A between filter requires exactly two non-null bounds')
    }
    builder[or ? 'orWhereBetween' : 'whereBetween'](columnRef, value)
    return
  }

  // Default
  builder[method](columnRef, operator || '=', firstVal)
}

/**
 * Processes filters that target polymorphic relationships where a single relationship can point to different types of resources
 *
 * @param {Object} hookParams - Hook parameters containing context
 * @param {Object} dependencies - Dependencies injected by the plugin
 */
export const polymorphicFiltersHook = async (hookParams, dependencies) => {
  const { log, scopes, knex } = dependencies
  const adapterUtils = createStorageAdapterUtilities(hookParams, dependencies)

  // Extract context
  const scopeName = hookParams.context?.knexQuery?.scopeName
  const filters = hookParams.context?.knexQuery?.filters
  const query = hookParams.context?.knexQuery?.query
  const db = hookParams.context?.knexQuery?.db || knex

  if (!scopeName || !filters || !scopes[scopeName]) {
    return
  }

  const schemaInfo = scopes[scopeName].vars.schemaInfo
  const tableAlias = adapterUtils.defaultAliasForScope(scopeName)

  // Step 1: Identify polymorphic searches
  const polymorphicSearches = new Map()
  const polymorphicJoins = new Map()

  for (const [filterKey, filterValue] of Object.entries(filters)) {
    const fieldDef = schemaInfo.searchSchemaStructure[filterKey]

    if (fieldDef?.polymorphicField && fieldDef?.targetFields && filterValue !== undefined) {
      log.trace('[POLYMORPHIC-SEARCH] Found polymorphic search:', {
        filterKey,
        polymorphicField: fieldDef.polymorphicField
      })

      polymorphicSearches.set(filterKey, {
        fieldDef,
        filterValue,
        polymorphicField: fieldDef.polymorphicField
      })
    }
  }

  if (polymorphicSearches.size === 0) {
    return
  }

  // Step 2: Build polymorphic JOINs
  log.trace('[POLYMORPHIC-SEARCH] Building JOINs for polymorphic searches')

  for (const [, searchInfo] of polymorphicSearches) {
    const { fieldDef, polymorphicField } = searchInfo

    // Get the relationship definition
    const relationships = scopes[scopeName].vars.schemaInfo.schemaRelationships
    const polyRel = relationships[polymorphicField]

    if (!polyRel?.belongsToPolymorphic) {
      throw new RestApiConfigurationError(
        `Polymorphic field '${polymorphicField}' not found in relationships for scope '${scopeName}'`, { subtype: 'invalid_search_path', resourceType: scopeName }
      )
    }

    const { typeField, idField } = polyRel.belongsToPolymorphic

    // Build JOINs for each target type
    for (const [targetType, targetFieldPath] of Object.entries(fieldDef.targetFields)) {
      const baseAlias = `${tableAlias}_${polymorphicField}_${targetType}`

      // Skip if we already added this JOIN
      if (!polymorphicJoins.has(baseAlias)) {
        const targetSchema = scopes[targetType].vars.schemaInfo.schemaInstance
        const targetTable = targetSchema?.tableName || targetType
        const targetIdField = scopes[targetType].vars.schemaInfo.idProperty || 'id'

        log.trace('[POLYMORPHIC-SEARCH] Adding conditional JOIN:', {
          targetType,
          alias: baseAlias
        })

        // Conditional JOIN - only matches when type is correct
        const targetState = await buildSearchJoinQuery({ scopeName: targetType, scopes, context: hookParams.context, adapterUtils, db })
        query.leftJoin(targetState.query.as(baseAlias), function () {
          const typeColumn = adapterUtils.translateColumn(scopeName, typeField, tableAlias)
          const idColumn = adapterUtils.translateColumn(scopeName, idField, tableAlias)
          const targetIdColumn = adapterUtils.translateColumn(targetType, targetIdField, baseAlias)
          // A polymorphic id may be text where the id it names is a number, or the reverse.
          const match = idComparison(db, { column: idColumn, kind: storedKind(scopes, adapterUtils, scopeName, idField) },
            { column: targetIdColumn, kind: storedKind(scopes, adapterUtils, targetType, 'id') })

          this.on(typeColumn, db.raw('?', [adapterUtils.translateFilterValue(scopeName, typeField, targetType)]))
            .andOn(db.raw(match.sql, match.bindings))
        })

        polymorphicJoins.set(baseAlias, {
          targetType,
          targetTable,
          targetFieldPath
        })
        polymorphicJoins.get(baseAlias).baseAlias = baseAlias
        polymorphicJoins.get(baseAlias).targetIdField = targetIdField

        if (!polymorphicJoins.get(baseAlias).aliasScopeMap) {
          polymorphicJoins.get(baseAlias).aliasScopeMap = new Map()
        }
        polymorphicJoins.get(baseAlias).aliasScopeMap.set(baseAlias, targetType)
      }

      // Handle cross-table paths
      if (targetFieldPath.includes('.')) {
        log.trace('[POLYMORPHIC-SEARCH] Building cross-table JOINs for path:', targetFieldPath)

        const pathParts = targetFieldPath.split('.')
        let currentAlias = baseAlias
        let currentScope = targetType

        // Build JOIN for each segment except the last
        for (let i = 0; i < pathParts.length - 1; i++) {
          const relationshipName = pathParts[i]

          // Find the foreign key for this relationship
          let foreignKeyField = null
          let nextScope = null

          const reference = belongsToFieldsByAlias(scopes[currentScope].vars.schemaInfo.schemaInstance.structure).get(relationshipName)
          if (reference) {
            foreignKeyField = reference.fieldName
            nextScope = reference.belongsTo
          }

          if (!foreignKeyField) {
            throw new RestApiConfigurationError(
              `Cannot resolve relationship '${relationshipName}' in path '${targetFieldPath}' for scope '${currentScope}'`, { subtype: 'invalid_search_path', resourceType: scopeName }
            )
          }

          // Build next JOIN
          const nextAlias = `${currentAlias}_${relationshipName}`
          const nextSchema = scopes[nextScope].vars.schemaInfo.schemaInstance
          const nextTable = nextSchema?.tableName || nextScope

          log.trace('[POLYMORPHIC-SEARCH] Adding cross-table JOIN:', {
            from: currentAlias,
            to: nextAlias,
            table: nextTable
          })

          const nextIdField = scopes[nextScope].vars.schemaInfo.idProperty || 'id'
          const sourceColumn = adapterUtils.translateColumn(currentScope, foreignKeyField, currentAlias)
          const targetColumn = adapterUtils.translateColumn(nextScope, nextIdField, nextAlias)

          if (!polymorphicJoins.get(baseAlias).aliasScopeMap.has(nextAlias)) {
            const nextState = await buildSearchJoinQuery({ scopeName: nextScope, scopes, context: hookParams.context, adapterUtils, db })
            query.leftJoin(nextState.query.as(nextAlias), sourceColumn, targetColumn)
          }

          currentAlias = nextAlias
          currentScope = nextScope

          polymorphicJoins.get(baseAlias).aliasScopeMap.set(currentAlias, currentScope)
        }
      }
    }
  }

  // Pre-fetch relationships for WHERE clause processing
  const polymorphicRelationships = new Map()
  const relationships = scopes[scopeName].vars.schemaInfo.schemaRelationships
  for (const [filterKey, searchInfo] of polymorphicSearches) {
    const { polymorphicField } = searchInfo
    const polyRel = relationships[polymorphicField]
    if (polyRel?.belongsToPolymorphic) {
      polymorphicRelationships.set(filterKey, polyRel)
    }
  }

  // Mark that we have JOINs for other hooks
  hookParams.context.knexQuery.hasJoins = true

  const references = new Map()
  for (const { fieldDef, polymorphicField } of polymorphicSearches.values()) {
    for (const [target, path] of Object.entries(fieldDef.targetFields)) {
      const baseAlias = `${tableAlias}_${polymorphicField}_${target}`
      const parts = path.split('.')
      const field = parts.pop()
      const alias = [baseAlias, ...parts].join('_')
      const targetScope = polymorphicJoins.get(baseAlias).aliasScopeMap.get(alias)
      references.set(adapterUtils.translateColumn(targetScope, field, alias), { scopeName: targetScope, field, alias })
    }
  }
  const columns = await resolveSearchColumns(references, { scopes, context: hookParams.context, adapterUtils, db })

  // Step 3: Apply WHERE conditions
  query.where(function applyPolymorphicWhere () {
    const applyComparison = (builder, scope, alias, field, operator, rawValue) => {
      const qualified = adapterUtils.translateColumn(scope, field, alias)
      const columnRef = columns.get(qualified) || qualified
      const normalizedValue = adapterUtils.translateFilterValue(scope, field, rawValue)
      applyWhereForOperator({ builder, columnRef, operator, value: normalizedValue, knex })
    }

    for (const [filterKey] of Object.entries(filters)) {
      if (!polymorphicSearches.has(filterKey)) continue

      const searchInfo = polymorphicSearches.get(filterKey)
      const polyRel = polymorphicRelationships.get(filterKey)
      if (!polyRel) continue

      const { typeField } = polyRel.belongsToPolymorphic

      this.where(function applyTypeOrBranch () {
        for (const [targetType, targetFieldPath] of Object.entries(searchInfo.fieldDef.targetFields)) {
          this.orWhere(function applyTargetBranch () {
            const typeColumnAlias = tableAlias
            applyComparison(this, scopeName, typeColumnAlias, typeField, '=', targetType)

            const baseAlias = `${tableAlias}_${searchInfo.polymorphicField}_${targetType}`
            this.whereNotNull(adapterUtils.translateColumn(targetType, 'id', baseAlias))
            const joinMeta = polymorphicJoins.get(baseAlias)
            const aliasScopeMap = joinMeta?.aliasScopeMap || new Map([[baseAlias, targetType]])

            if (targetFieldPath.includes('.')) {
              const pathParts = targetFieldPath.split('.')
              const fieldName = pathParts[pathParts.length - 1]

              let finalAlias = baseAlias
              for (let i = 0; i < pathParts.length - 1; i++) {
                finalAlias = `${finalAlias}_${pathParts[i]}`
              }

              const finalScope = aliasScopeMap.get(finalAlias) || targetType
              const operator = resolveSearchOperator(searchInfo.fieldDef)
              applyComparison(this, finalScope, finalAlias, fieldName, operator, searchInfo.filterValue)
            } else {
              const operator = resolveSearchOperator(searchInfo.fieldDef)
              const finalScope = aliasScopeMap.get(baseAlias) || targetType
              applyComparison(this, finalScope, baseAlias, targetFieldPath, operator, searchInfo.filterValue)
            }
          })
        }
      })
    }
  })
}

/**
 * Processes filters that require JOINs to access fields in related tables using dot notation
 *
 * @param {Object} hookParams - Hook parameters containing context
 * @param {Object} dependencies - Dependencies injected by the plugin
 */
export const crossTableFiltersHook = async (hookParams, dependencies) => {
  const { log, scopes, knex } = dependencies
  const adapterUtils = createStorageAdapterUtilities(hookParams, dependencies)

  // Extract context
  const scopeName = hookParams.context?.knexQuery?.scopeName
  const filters = hookParams.context?.knexQuery?.filters
  const query = hookParams.context?.knexQuery?.query
  const db = hookParams.context?.knexQuery?.db || knex

  if (!scopeName || !filters || !scopes[scopeName]) {
    return
  }

  const schemaInfo = scopes[scopeName].vars.schemaInfo
  const tableAlias = adapterUtils.defaultAliasForScope(scopeName)
  const aliasScopeMap = new Map()
  aliasScopeMap.set(tableAlias, scopeName)

  // Build JOIN maps.
  const joinMap = new Map()
  const fieldPathMap = new Map()
  let hasCrossTableFilters = false

  for (const [filterKey, fieldDef] of crossTableSearchFields(schemaInfo)) {
    if (filters[filterKey] === undefined) continue

    // Skip polymorphic filters
    if (fieldDef.polymorphicField) continue

    // Check actualField for cross-table references
    if (fieldDef.actualField?.includes('.')) {
      hasCrossTableFilters = true
      log.trace('[JOIN-DETECTION] Cross-table actualField found', { filterKey, actualField: fieldDef.actualField, scopeName })
      const joinInfo = await buildJoinChain(scopes, log, scopeName, fieldDef.actualField)
      if (!joinMap.has(joinInfo.joinAlias)) {
        joinMap.set(joinInfo.joinAlias, joinInfo)
      }
      fieldPathMap.set(fieldDef.actualField, `${joinInfo.joinAlias}.${joinInfo.targetField}`)
    }

    // Check oneOf for cross-table references
    if (fieldDef.oneOf && Array.isArray(fieldDef.oneOf)) {
      for (const field of fieldDef.oneOf) {
        if (field.includes('.')) {
          hasCrossTableFilters = true
          log.trace('[JOIN-DETECTION] Cross-table oneOf field found', { filterKey, field, scopeName })
          const joinInfo = await buildJoinChain(scopes, log, scopeName, field)
          if (!joinMap.has(joinInfo.joinAlias)) {
            joinMap.set(joinInfo.joinAlias, joinInfo)
          }
          fieldPathMap.set(field, `${joinInfo.joinAlias}.${joinInfo.targetField}`)
        }
      }
    }
  }

  if (!hasCrossTableFilters) {
    return
  }

  joinMap.forEach((joinInfo) => {
    if (joinInfo.joinAlias) {
      aliasScopeMap.set(joinInfo.joinAlias, joinInfo.targetScopeName || joinInfo.targetTableName)
    }
    if (joinInfo.isMultiLevel && Array.isArray(joinInfo.joinChain)) {
      joinInfo.joinChain.forEach((join) => {
        if (join.joinAlias) {
          aliasScopeMap.set(join.joinAlias, join.targetScopeName || join.targetTableName)
        }
      })
    }
  })

  const translateQualifiedColumn = (qualified) => {
    const trimmed = qualified.trim()
    if (!trimmed.includes('.')) {
      return adapterUtils.translateColumn(scopeName, trimmed, tableAlias)
    }

    const [alias, ...fieldParts] = trimmed.split('.')
    const field = fieldParts.join('.')
    const scopeForAlias = aliasScopeMap.get(alias) || scopeName
    return adapterUtils.translateColumn(scopeForAlias, field, alias)
  }

  const resolveFieldColumn = field => columns.get(field)

  /** What an `alias.field` token's column holds (see storedKind). @param {string} token */
  const tokenStoredKind = token => {
    const [alias, ...fieldParts] = token.trim().split('.')
    const scope = fieldParts.length ? aliasScopeMap.get(alias) || scopeName : scopeName
    return storedKind(scopes, adapterUtils, scope, fieldParts.length ? fieldParts.join('.') : alias)
  }

  const normalizeFieldValue = (field, value) => {
    if (field.includes('.')) {
      const qualified = fieldPathMap.get(field) || field
      const [alias, ...rest] = qualified.split('.')
      const fieldName = rest.join('.')
      const valueScope = aliasScopeMap.get(alias) || scopeName
      if (Array.isArray(value)) {
        return value.map((entry) => adapterUtils.translateFilterValue(valueScope, fieldName, entry))
      }
      return adapterUtils.translateFilterValue(valueScope, fieldName, value)
    }
    if (Array.isArray(value)) {
      return value.map((entry) => adapterUtils.translateFilterValue(scopeName, field, entry))
    }
    return adapterUtils.translateFilterValue(scopeName, field, value)
  }

  // Apply JOINs.
  const appliedJoins = new Set()

  const applyPolymorphicJoin = (target, join, source) => {
    target.leftJoin(source.as(join.joinAlias), function () {
      const parts = join.joinCondition.split(' AND ')
      const [typeCondition, idCondition] = parts

      const typeMatch = typeCondition.match(/(.+?)\s*=\s*'(.+?)'/)
      if (typeMatch) {
        const typeColumnToken = typeMatch[1].trim()
        const typeAlias = typeColumnToken.split('.')[0]
        const typeField = typeColumnToken.split('.').slice(1).join('.')
        const typeScope = aliasScopeMap.get(typeAlias) || scopeName
        const translatedColumn = translateQualifiedColumn(typeColumnToken)
        const translatedValue = adapterUtils.translateFilterValue(typeScope, typeField, typeMatch[2])
        this.on(translatedColumn, db.raw('?', [translatedValue]))
      }

      const idMatch = idCondition.match(/(.+?)\s*=\s*(.+)/)
      if (idMatch) {
        const leftToken = idMatch[1].trim()
        const rightToken = idMatch[2].trim()
        const leftColumn = translateQualifiedColumn(leftToken)
        const rightColumn = translateQualifiedColumn(rightToken)
        // A polymorphic id may be text where the id it names is a number, or the reverse.
        const match = idComparison(db, { column: leftColumn, kind: tokenStoredKind(leftToken) }, { column: rightColumn, kind: tokenStoredKind(rightToken) })
        this.andOn(db.raw(match.sql, match.bindings))
      }
    })
  }

  const applyStandardJoin = (target, join, source) => {
    const [leftSide, rightSide] = join.joinCondition.split(' = ')
    const translatedLeft = translateQualifiedColumn(leftSide.trim())
    const translatedRight = translateQualifiedColumn(rightSide.trim())
    target.leftJoin(source.as(join.joinAlias), function () {
      this.on(translatedLeft, translatedRight)
    })
  }

  // A join that can match several rows per parent (a hasMany, a pivot) would repeat the parent: the joins and
  // their conditions then go into one semi-join, `id IN (SELECT id FROM <the resource> LEFT JOIN ...)`, which
  // keeps the LEFT JOIN's matches (a parent with no children still meets a oneOf on its own field) and leaves
  // the read's own rows, page and count as they are, with no DISTINCT over the whole row. Its resource is the
  // caller's rows, scoped (autofilter, row policy) as the read itself is, so it costs what the caller's rows do,
  // not what the whole table does.
  const hasOneToManyJoins = [...joinMap.values()].some(joinInfo => joinInfo.isOneToMany)
  const idColumn = adapterUtils.translateColumn(scopeName, 'id', tableAlias)
  let target = query
  if (hasOneToManyJoins) {
    const parent = await buildSearchJoinQuery({
      scopeName, scopes, context: hookParams.context, adapterUtils, db, queryPurpose: hookParams.context.knexQuery.queryPurpose
    })
    target = db.queryBuilder().from(parent.query.as(tableAlias)).select(idColumn)
    target[oneToManyFilter] = true
  }

  const processJoin = async (join) => {
    const joinKey = `${join.joinAlias}:${join.joinCondition}`
    if (appliedJoins.has(joinKey)) return

    const state = join.relationshipType === 'manyToMany_pivot' && dependencies.buildSearchMembershipQuery
      ? await dependencies.buildSearchMembershipQuery({ ...join, db, context: hookParams.context })
      : await buildSearchJoinQuery({ scopeName: join.targetScopeName, scopes, context: hookParams.context, adapterUtils, db })
    if (join.isPolymorphic && join.joinCondition.includes(' AND ')) {
      applyPolymorphicJoin(target, join, state.query)
    } else {
      applyStandardJoin(target, join, state.query)
    }

    appliedJoins.add(joinKey)
  }

  for (const joinInfo of joinMap.values()) {
    if (joinInfo.isMultiLevel && Array.isArray(joinInfo.joinChain)) {
      for (const join of joinInfo.joinChain) await processJoin(join)
    } else {
      await processJoin(joinInfo)
    }
  }

  // Store state for basic filters hook
  hookParams.context.knexQuery.hasJoins = true

  const references = new Map()
  for (const filterKey of Object.keys(filters)) {
    const fieldDef = schemaInfo.searchSchemaStructure[filterKey]
    if (!fieldDef || fieldDef.polymorphicField ||
      (!fieldDef.actualField?.includes('.') && !fieldDef.oneOf?.some(field => field.includes('.')))) continue
    for (const field of fieldDef.oneOf || [fieldDef.actualField || filterKey]) {
      if (field.includes('.')) {
        const [alias, ...parts] = (fieldPathMap.get(field) || field).split('.')
        references.set(field, { scopeName: aliasScopeMap.get(alias) || scopeName, field: parts.join('.'), alias })
      } else {
        references.set(field, { scopeName, field, alias: tableAlias })
      }
    }
  }
  const columns = await resolveSearchColumns(references, { scopes, context: hookParams.context, adapterUtils, db })

  // Step 5: Apply WHERE conditions for cross-table filters
  target.where(function () {
    for (const [filterKey, filterValue] of Object.entries(filters)) {
      const fieldDef = schemaInfo.searchSchemaStructure[filterKey]
      if (!fieldDef) continue

      // Skip non-cross-table and polymorphic filters
      if (fieldDef.polymorphicField) continue
      if (!fieldDef.actualField?.includes('.') &&
          !fieldDef.oneOf?.some(f => f.includes('.'))) {
        continue
      }
      const normalizeFilter = atFilter(filterKey, normalizeFieldValue)

      // Process cross-table filters
      switch (true) {
        case fieldDef.oneOf && Array.isArray(fieldDef.oneOf): {
          const operator = resolveSearchOperator(fieldDef)

          let searchTerms = [filterValue]
          if (fieldDef.splitBy && typeof filterValue === 'string') {
            searchTerms = filterValue.split(fieldDef.splitBy).map(term => term.trim()).filter(Boolean)
          }

          const applyTermComparison = (builder, method, field, raw) => {
            const columnRef = resolveFieldColumn(field)
            const normalized = normalizeFilter(field, raw)
            applyWhereForOperator({
              builder,
              columnRef,
              operator,
              value: normalized,
              knex,
              or: method === 'or',
            })
          }

          this.where(function () {
            searchTerms.forEach((term, termIndex) => {
              const join = fieldDef.matchAll || termIndex === 0 ? 'where' : 'orWhere'
              this[join](function () {
                fieldDef.oneOf.forEach((field, index) => {
                  applyTermComparison(this, index === 0 ? 'and' : 'or', field, term)
                })
              })
            })
          })
          break
        }

        case fieldDef.applyFilter && typeof fieldDef.applyFilter === 'function':
          fieldDef.applyFilter.call(this, this, filterValue, {
            column: field => translateQualifiedColumn(fieldPathMap.get(field) || field),
            value: normalizeFilter,
            context: hookParams.context,
            scopeName
          })
          break

        default: {
          const targetField = fieldDef.actualField || filterKey
          const columnRef = resolveFieldColumn(targetField)
          const operator = resolveSearchOperator(fieldDef)
          const normalized = normalizeFilter(targetField, filterValue)
          applyWhereForOperator({ builder: this, columnRef, operator, value: normalized, knex })
          break
        }
      }
    }
  })
  if (hasOneToManyJoins) query.whereIn(idColumn, target)
}

/**
 * Processes filters that apply directly to fields on the main table
 *
 * @param {Object} hookParams - Hook parameters containing context
 * @param {Object} dependencies - Dependencies injected by the plugin
 */
export const basicFiltersHook = async (hookParams, dependencies) => {
  const { log, scopes, knex } = dependencies
  const adapterUtils = createStorageAdapterUtilities(hookParams, dependencies)

  // Extract context
  const scopeName = hookParams.context?.knexQuery?.scopeName
  const filters = hookParams.context?.knexQuery?.filters
  const query = hookParams.context?.knexQuery?.query
  const db = hookParams.context?.knexQuery?.db || knex
  if (!scopeName || !filters || !scopes[scopeName]) {
    return
  }

  const schemaInfo = scopes[scopeName].vars.schemaInfo
  const tableName = schemaInfo.tableName
  const tableAlias = adapterUtils.defaultAliasForScope(scopeName)

  log.trace('basicFiltersHook: Called with:', {
    scopeName,
    hasFilters: !!filters,
    tableName
  })

  const references = new Map()
  for (const filterKey of Object.keys(filters)) {
    const fieldDef = schemaInfo.searchSchemaStructure[filterKey]
    if (!fieldDef || fieldDef.polymorphicField || fieldDef.actualField?.includes('.') ||
      fieldDef.oneOf?.some(field => field.includes('.')) || (fieldDef.applyFilter && !fieldDef.oneOf)) continue
    for (const field of fieldDef.oneOf || [fieldDef.actualField || filterKey]) references.set(field, { scopeName, field, alias: tableAlias })
  }
  const columns = await resolveSearchColumns(references, { scopes, context: hookParams.context, adapterUtils, db })
  const qualifyField = field => columns.get(field)
  const normalizeValue = (field, value) => {
    if (Array.isArray(value)) {
      return value.map((entry) => adapterUtils.translateFilterValue(scopeName, field, entry))
    }
    return adapterUtils.translateFilterValue(scopeName, field, value)
  }

  // Main WHERE group
  query.where(function () {
    for (const [filterKey, filterValue] of Object.entries(filters)) {
      const fieldDef = schemaInfo.searchSchemaStructure[filterKey]
      if (!fieldDef) {
        log.trace(`basicFiltersHook: No field definition for filter key: ${filterKey}`)
        continue
      }
      log.trace(`basicFiltersHook: Processing filter: ${filterKey}`)

      // Skip if this is a cross-table filter
      if (fieldDef.actualField?.includes('.') ||
          fieldDef.oneOf?.some(f => f.includes('.')) ||
          fieldDef.polymorphicField) {
        log.trace(`basicFiltersHook: Skipping filter ${filterKey} - is cross-table or polymorphic`)
        continue
      }
      const normalizeFilter = atFilter(filterKey, normalizeValue)

      // Process basic filters
      switch (true) {
        case fieldDef.oneOf && Array.isArray(fieldDef.oneOf): {
          // Multi-field OR search
          const operator = resolveSearchOperator(fieldDef)

          // Handle split search terms
          let searchTerms = [filterValue]
          if (fieldDef.splitBy && typeof filterValue === 'string') {
            searchTerms = filterValue.split(fieldDef.splitBy).map(term => term.trim()).filter(Boolean)
          }

          this.where(function () {
            searchTerms.forEach((term, termIndex) => {
              const join = fieldDef.matchAll || termIndex === 0 ? 'where' : 'orWhere'
              this[join](function () {
                fieldDef.oneOf.forEach((field, index) => {
                  applyWhereForOperator({
                    builder: this,
                    columnRef: qualifyField(field),
                    operator,
                    value: normalizeFilter(field, term),
                    knex,
                    or: index !== 0,
                  })
                })
              })
            })
          })
          break
        }

        case fieldDef.applyFilter && typeof fieldDef.applyFilter === 'function':
          // Custom filter
          fieldDef.applyFilter.call(this, this, filterValue, {
            column: field => adapterUtils.translateColumn(scopeName, field, tableAlias),
            value: normalizeFilter,
            context: hookParams.context,
            scopeName
          })
          break

        default: {
          // Standard filtering
          const actualField = fieldDef.actualField || filterKey
          // Always qualify field names
          const dbField = qualifyField(actualField)

          const operator = resolveSearchOperator(fieldDef)
          const normalized = normalizeFilter(actualField, filterValue)
          log.trace(`basicFiltersHook: Applying filter: ${dbField} ${operator}`)
          applyWhereForOperator({ builder: this, columnRef: dbField, operator, value: normalized, knex })
          break
        }
      }
    }
  })
}
