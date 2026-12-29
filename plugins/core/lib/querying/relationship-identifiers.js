import { requireRelatedResource, viaInverse } from '../querying-writing/relationship-declarations.js'
import { whereInIdentifiers } from './identifier-query.js'
import { LINKAGE_READ_PAGE_SIZE, RELATIONSHIPS_KEY } from '../querying-writing/knex-constants.js'
import { databaseIdentityExpression } from '../querying-writing/database-value-normalizers.js'
import { getResourceFieldset, parseFieldset } from '../querying-writing/field-utils.js'
import { linkageOf } from './query-constraint.js'
import { highestRowPerParent, includeLimitFor, limitRowsPerParent } from './knex-window-queries.js'
import { buildRelationshipUrl } from './url-helpers.js'
import { readTogether } from './concurrent-reads.js'
import {
  getIdColumnForScope,
  getFieldValueForScope,
  translateColumnForScope,
  applyScopeFiltersToIncludeQuery,
  parseIncludeTree,
} from './include-query-helpers.js'
/**
 * The relationship object of default to-many linkage read with up to `limit` + 1
 * rows per parent: a cut list keeps `limit` identifiers, says so in `meta`, and
 * links to the rest (the related collection pages it; the relationship endpoint
 * lists it all).
 * @param {Array<{ type: string, id: string }>} linkage
 * @param {number | null} limit
 * @param {{ context: any, scope: any, scopeName: string, id: string, relationshipName: string }} parent
 * @returns {{ data: Array<{ type: string, id: string }>, meta?: { hasMore: true, limit: number }, links?: { self: string, related: string } }}
 */
export const cappedLinkage = (linkage, limit, { context, scope, scopeName, id, relationshipName }) => limit !== null && linkage.length > limit
  ? {
      data: linkage.slice(0, limit),
      meta: { hasMore: true, limit },
      links: {
        self: buildRelationshipUrl(context, scope, scopeName, id, relationshipName, true),
        related: buildRelationshipUrl(context, scope, scopeName, id, relationshipName, false)
      }
    }
  : { data: linkage }

/**
 * The rows of an uncapped list (getRelationship's, or one with include limit
 * null), read in pages of LINKAGE_READ_PAGE_SIZE ordered by `orderColumn`,
 * unique per row, so no statement returns more than a page plus the one row
 * that tells another page follows. `cursorKey` names the selected value of
 * `orderColumn` in each row.
 * @param {import('knex').Knex.QueryBuilder} query
 * @param {{ orderColumn: string, cursorKey: string }} order
 * @returns {Promise<Array<Record<string, any>>>}
 */
export const readLinkagePages = async (query, { orderColumn, cursorKey }) => {
  const rows = []
  let after
  while (true) {
    const page = query.clone().orderBy(orderColumn).limit(LINKAGE_READ_PAGE_SIZE + 1)
    if (after !== undefined) page.where(orderColumn, '>', after)
    const batch = await page
    rows.push(...batch.slice(0, LINKAGE_READ_PAGE_SIZE))
    if (batch.length <= LINKAGE_READ_PAGE_SIZE) return rows
    after = batch[LINKAGE_READ_PAGE_SIZE - 1][cursorKey]
  }
}

/**
 * Loads relationship identifiers for all hasMany, hasOne and manyToMany relationships without fetching full related records.
 *
 * ## Purpose
 * This function ensures that hasMany (one-to-many and polymorphic), hasOne and manyToMany relationships
 * always return resource identifiers in the JSON:API response, even when the related resources
 * are not included via the ?include parameter.
 *
 * ## Why this is needed
 * 1. **JSON:API Consistency**: The JSON:API spec allows servers to include relationship identifiers
 *    without including the full related resources. This provides a consistent API surface where
 *    clients always know what relationships exist and their IDs.
 *
 * 2. **Simplified Mode Support**: In simplified mode, relationship IDs are transformed into
 *    minimal objects (e.g., `reviews: [{id: '1'}, {id: '2'}, {id: '3'}]`). Without this function,
 *    these objects only appear when using ?include, creating an inconsistent API where fields appear/disappear.
 *
 * 3. **Performance Balance**: Loading just IDs is much cheaper than loading full records. This gives
 *    clients the ability to know what relationships exist without the cost of fetching all data.
 *
 * ## What it does
 * - Runs ONE query per relationship type (not per record) to fetch all related IDs; the
 *   queries are built one after another (their filter hooks share the request) and then
 *   sent together (readTogether), so their round trips overlap
 * - Lists at most the relationship's include limit per parent (includeLimitFor), first by id,
 *   reading one row more to tell a cut list (meta.hasMore); getRelationship (linkageOf) reads all
 * - Populates the relationship data with resource identifiers: `{ type: 'resource', id: '123' }`
 * - Handles one-to-many, one-to-one, many-to-many and polymorphic relationships
 * - Works for both JSON:API and simplified modes (transformation happens elsewhere)
 *
 * ## When it runs
 * This runs after the main records are fetched but before includes are processed.
 * If includes ARE specified, they will overwrite these IDs with full data.
 *
 * @param {Array<Object>} records - The parent records to load relationships for
 * @param {string} scopeName - The parent scope name (e.g., 'authors')
 * @param {Object} scopes - All available scopes with their schemas
 * @param {Object} knex - Knex instance for database queries
 * @param {import('../storage/storage-types.js').DataReadContext | null} [requestContext]
 * @param {{ capabilities?: { windowFunctions?: boolean } }} [options] - The database's capabilities (api.knex.capabilities)
 * @returns {Promise<void>} Modifies records in place by adding relationship data
 */
export const loadRelationshipIdentifiers = async (records, scopeName, scopes, knex, requestContext = null, { capabilities } = {}) => {
  if (!records.length) return

  const schemaInfo = scopes[scopeName]?.vars?.schemaInfo
  if (!schemaInfo) throw new Error(`Missing relationship schema for scope '${scopeName}'`)

  const relationships = schemaInfo.schemaRelationships || {}
  const recordIds = records.map(record => String(getFieldValueForScope(scopes, scopeName, record, 'id')))
  const requestedFields = parseFieldset(getResourceFieldset(requestContext?.queryParams?.fields, scopeName))
  const includeTree = parseIncludeTree(requestContext?.queryParams?.include)
  const only = requestContext?.[linkageOf]
  // Default to-many linkage reads limit + 1 rows per parent, first by id, in
  // the same one statement (a ROW_NUMBER window); getRelationship, which
  // answers with the whole list, reads every row, a page per statement.
  const capped = ({ query, columns, relDef, targetScopeName, parentColumn, orderColumn }) => {
    const limit = only === undefined && relDef.type !== 'hasOne' ? includeLimitFor(targetScopeName, scopes, relDef.include) : null
    // Several rows for a hasOne parent: the highest target id, read alone.
    if (relDef.type === 'hasOne') return { query: highestRowPerParent(query, { db: knex, parentColumn, orderColumn, windowFunctions: capabilities?.windowFunctions }), limit }
    if (limit === null) return { query, limit, paged: true }
    return { query: limitRowsPerParent(query, { db: knex, columns, parentColumn, orderColumn, limit: limit + 1, windowFunctions: capabilities?.windowFunctions }), limit }
  }

  // Each relationship's read, built in order, then sent with the others.
  const linkageReads = []
  // Process each hasMany, hasOne and manyToMany relationship
  for (const [relName, relDef] of Object.entries(relationships)) {
    const reverse = relDef.type === 'hasMany' || relDef.type === 'hasOne'
    if (requestedFields !== null && !requestedFields.includes(relName)) continue
    if (Object.hasOwn(includeTree, relName)) continue
    if (only !== undefined && relName !== only) continue
    let limit = null

    if (reverse && !relDef.via) {
      // Regular one-to-many
      // Example: publisher hasMany authors
      const foreignKey = relDef.foreignKey

      if (!foreignKey) {
        throw new Error(`Missing foreignKey in ${relDef.type} relationship '${relName}' for scope '${scopeName}'`)
      }
      const targetScope = requireRelatedResource(scopes, relDef.target, { owner: scopeName, relName })
      const targetTable = targetScope.vars.schemaInfo.tableName || relDef.target
      const targetIdColumn = getIdColumnForScope(scopes, relDef.target)
      const foreignKeyColumn = translateColumnForScope(scopes, relDef.target, foreignKey)

      let query = knex(targetTable)
        .modify(whereInIdentifiers, foreignKeyColumn, recordIds)
        .select({ id: databaseIdentityExpression(knex, `${targetTable}.${targetIdColumn}`), [foreignKeyColumn]: databaseIdentityExpression(knex, `${targetTable}.${foreignKeyColumn}`) })

      const scopedQueryState = await applyScopeFiltersToIncludeQuery({
        query,
        scopes,
        scopeName: relDef.target,
        requestContext,
        db: knex,
        tableName: targetTable,
        queryPurpose: 'relationship-identifiers'
      })
      const orderColumn = `${targetTable}.${targetIdColumn}`
      let paged
      ;({ query, limit, paged } = capped({ query: scopedQueryState.query, columns: ['id', foreignKeyColumn], relDef, targetScopeName: relDef.target, parentColumn: `${targetTable}.${foreignKeyColumn}`, orderColumn }))

      linkageReads.push({
        relName,
        relDef,
        limit,
        read: () => paged ? readLinkagePages(query, { orderColumn, cursorKey: 'id' }) : query,
        parentOf: row => row[foreignKeyColumn]
      })
    } else if (relDef.type === 'manyToMany') {
      // Many-to-many relationship
      // Example: { type: 'manyToMany', through: 'article_tags', foreignKey: 'article_id', otherKey: 'tag_id' }
      const { through, foreignKey, otherKey } = relDef
      requireRelatedResource(scopes, through, { owner: scopeName, relName, option: 'through' })
      requireRelatedResource(scopes, relDef.target || relName, { owner: scopeName, relName })
      const fk = translateColumnForScope(scopes, through, foreignKey)
      const ok = translateColumnForScope(scopes, through, otherKey)

      if (!fk || !ok) {
        throw new Error(`Missing foreignKey or otherKey in manyToMany relationship '${relName}' for scope '${scopeName}'`)
      }

      // Get the actual table name from the pivot scope
      const pivotScope = scopes[through]
      const pivotTable = pivotScope?.vars?.schemaInfo?.tableName || through

      const targetScopeName = relDef.target || relName
      const targetTable = scopes[targetScopeName]?.vars?.schemaInfo?.tableName || targetScopeName
      const targetIdColumn = getIdColumnForScope(scopes, targetScopeName)
      let query = knex(targetTable)
        .join(`${pivotTable} as pivot`, `${targetTable}.${targetIdColumn}`, `pivot.${ok}`)
        .modify(whereInIdentifiers, `pivot.${fk}`, recordIds)
        .select({ __parent_id: databaseIdentityExpression(knex, `pivot.${fk}`), id: databaseIdentityExpression(knex, `${targetTable}.${targetIdColumn}`) })

      const scopedQueryState = await applyScopeFiltersToIncludeQuery({
        query,
        scopes,
        scopeName: targetScopeName,
        requestContext,
        db: knex,
        tableName: targetTable,
        queryPurpose: 'relationship-identifiers'
      })
      const pivotState = await applyScopeFiltersToIncludeQuery({
        query: scopedQueryState.query, scopes, scopeName: through, requestContext, db: knex, tableName: 'pivot', queryPurpose: 'relationship-identifiers'
      })
      let paged
      ;({ query, limit, paged } = capped({ query: pivotState.query, columns: ['__parent_id', 'id'], relDef, targetScopeName, parentColumn: `pivot.${fk}`, orderColumn: `${targetTable}.${targetIdColumn}` }))

      // A target can be linked to several parents, so the pages follow the pivot rows.
      const pivotRowColumn = `pivot.${getIdColumnForScope(scopes, through)}`
      linkageReads.push({
        relName,
        relDef,
        limit,
        read: () => paged
          ? readLinkagePages(query.select({ __pivot_row: databaseIdentityExpression(knex, pivotRowColumn) }), { orderColumn: pivotRowColumn, cursorKey: '__pivot_row' })
          : query,
        parentOf: row => row.__parent_id
      })
    } else if (reverse && relDef.via) {
      // Polymorphic reverse (via)
      // Example: publishers hasMany reviews via reviewable (where reviews.reviewable_type = 'publishers')
      const targetScope = relDef.target
      const targetRelationships = requireRelatedResource(scopes, targetScope, { owner: scopeName, relName }).vars.schemaInfo.schemaRelationships
      const { typeField, idField } = viaInverse({ owner: scopeName, relName, target: targetScope, via: relDef.via, targetRelationships })

      // Get the actual table name
      const targetTable = scopes[targetScope]?.vars?.schemaInfo?.tableName || targetScope
      const targetIdColumn = getIdColumnForScope(scopes, targetScope)
      const typeColumn = translateColumnForScope(scopes, targetScope, typeField)
      const idColumn = translateColumnForScope(scopes, targetScope, idField)

      let query = knex(targetTable)
        .where(typeColumn, scopeName)
        .modify(whereInIdentifiers, idColumn, recordIds)
        .select({ id: databaseIdentityExpression(knex, `${targetTable}.${targetIdColumn}`), [idColumn]: databaseIdentityExpression(knex, `${targetTable}.${idColumn}`) })

      const scopedQueryState = await applyScopeFiltersToIncludeQuery({
        query,
        scopes,
        scopeName: targetScope,
        requestContext,
        db: knex,
        tableName: targetTable,
        queryPurpose: 'relationship-identifiers'
      })
      const orderColumn = `${targetTable}.${targetIdColumn}`
      let paged
      ;({ query, limit, paged } = capped({ query: scopedQueryState.query, columns: ['id', idColumn], relDef, targetScopeName: targetScope, parentColumn: `${targetTable}.${idColumn}`, orderColumn }))

      linkageReads.push({
        relName,
        relDef,
        limit,
        read: () => paged ? readLinkagePages(query, { orderColumn, cursorKey: 'id' }) : query,
        parentOf: row => row[idColumn]
      })
    }
  }

  const results = await readTogether(linkageReads.map(({ read }) => read), knex)
  for (const [index, { relName, relDef, limit, parentOf }] of linkageReads.entries()) {
    const idsMap = Object.create(null)
    for (const row of results[index]) {
      const parentId = String(parentOf(row))
      if (!idsMap[parentId]) idsMap[parentId] = []
      idsMap[parentId].push(String(row.id))
    }

    // Apply the collected IDs to all records
    records.forEach(record => {
      if (!record[RELATIONSHIPS_KEY]) {
        record[RELATIONSHIPS_KEY] = {}
      }

      const id = String(getFieldValueForScope(scopes, scopeName, record, 'id'))
      const targetType = relDef.target || relName

      const linkage = (idsMap[id] || []).map(childId => ({ type: targetType, id: childId }))
      // Several rows for a hasOne parent: the highest target id, as in the hasOne include and AnyAPI storage.
      if (relDef.type === 'hasOne') {
        record[RELATIONSHIPS_KEY][relName] = { data: linkage[0] || null }
        return
      }
      record[RELATIONSHIPS_KEY][relName] = cappedLinkage(linkage, limit, {
        context: requestContext || {}, scope: scopes[scopeName], scopeName, id, relationshipName: relName
      })
    })
  }
}
