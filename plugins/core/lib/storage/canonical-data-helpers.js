// @ts-check
/** @import { CanonicalDataDependencies, CanonicalDataReadHelpers, CanonicalDataSortRequest, CanonicalDataWriteHelpers, CanonicalDescriptor, DataDocument, DataMinimalRequest, DataReadContext, DataResource, DataSortDescriptor, StorageRow } from './storage-types.js' */
import { prepareReferenceSortColumns } from '../querying/knex-query-helpers.js'
import { applySortDescriptorOrder, buildEffectiveSortList, parseSortEntry, resolveSortField } from '../querying/query-field-sort-helpers.js'
import { normalizeId, resolveFieldInfo } from '../anyapi/utils/descriptor-helpers.js'
import { decorateResourceLinks, getAllowedQueryFieldNames } from '../anyapi/canonical-relationship-reader.js'
import { applyQueryConstraint, linkageOf, readsLockedRows } from '../querying/query-constraint.js'
import { runAggregateQuery } from '../querying/aggregate-query.js'
import { calculatePaginationMeta, generatePaginationLinks, generateCursorPaginationLinks, buildCursorMeta, applyPaginationToQuery } from '../querying/knex-pagination-helpers.js'
import { getUrlPrefix, buildJsonApiLink, buildCollectionUrl } from '../querying/url-helpers.js'
import { applyFieldSelectionToQuery, buildFieldSelection } from '../querying-writing/knex-field-helpers.js'
import { applyDatabaseReadOptions } from '../querying-writing/database-value-normalizers.js'
import { CANONICAL_ROW_ID, copyRowIds, translateCanonicalAttributesForStorage, getCanonicalReadColumns, getCanonicalResourceId, getCanonicalResourceIdColumn, translateCanonicalRecordFromStorage } from '../storage/canonical-storage-mapping.js'
import { unwrapQueryBuilderState, withQueryFilteringContext } from '../querying/query-builder-utils.js'
import { applyInsertReturning, databaseFamily } from '../querying-writing/database-capabilities.js'
import { serializeJsonApiQuery } from '../querying-writing/connectors-query-parser.js'
import { deleteFoundRow, foundRow, lockFoundRow, updateFoundRow } from './single-row-writes.js'
import { whereInIdentifiers } from '../querying/identifier-query.js'
import { readTogether } from '../querying/concurrent-reads.js'
import { lockTargetRows } from '../writing/relationship-processor.js'
import { lockStrength, transactionChecks } from '../querying-writing/transaction-checks.js'

/** @param {StorageRow} row @param {CanonicalDescriptor} descriptor */
function requireCanonicalResourceId (row, descriptor) {
  const id = getCanonicalResourceId(row, descriptor)
  if (id === null) throw new Error(`Storage row for '${descriptor.resource}' has no resource ID`)
  return id
}

/**
 * The value one slot holds for a record of a canonical resource, or null.
 * @param {import('knex').Knex | import('knex').Knex.Transaction} db
 * @param {Record<string, any>} descriptor
 * @param {{ id: string, slot: string }} read
 */
export async function readCanonicalSlotValue (db, descriptor, { id, slot }) {
  const { canonical } = descriptor
  const row = await applyDatabaseReadOptions(db(canonical.tableName)
    .where({ [canonical.tenantColumn]: descriptor.tenant, [canonical.resourceColumn]: descriptor.resource, [canonical.logicalIdColumn]: id })
    .first(slot))
  return row?.[slot] ?? null
}

/** @param {CanonicalDataDependencies} dependencies */
export function createCanonicalDataHelpers ({
  api, knex, getScopeStorageAdapter, getDescriptor, linkStore,
  buildIncludes, attachLinkage,
  applyBuiltInAnyApiQueryFilters
}) {
  /** @param {CanonicalDataSortRequest} request @returns {Promise<DataSortDescriptor[]>} */
  const applySortingToQuery = async ({ query, sort, descriptor, scope, tableAlias, context, before = false, queryFieldRuntimeByField = new Map() }) => {
    const effectiveSort = buildEffectiveSortList(sort, {
      defaultSort: scope.vars.defaultSort,
      schemaInfo: scope.vars.schemaInfo,
      idField: 'id'
    })
    /** @type {DataSortDescriptor[]} */
    const descriptors = []
    const referenceColumns = await prepareReferenceSortColumns({
      query,
      fields: effectiveSort.map(entry => parseSortEntry(entry).field).filter(field => !queryFieldRuntimeByField.has(field)),
      scopeName: descriptor.resource,
      tableAlias,
      context
    }, { scopes: api.resources, knex, getStorageAdapter: getScopeStorageAdapter })

    for (const entry of effectiveSort) {
      const { field, direction } = parseSortEntry(entry)
      const queryFieldRuntime = queryFieldRuntimeByField.get(field)
      if (queryFieldRuntime) {
        applySortDescriptorOrder(query, { queryFieldRuntime, direction }, { before })
        descriptors.push({
          field,
          direction,
          definition: queryFieldRuntime.definition,
          isRelationship: false,
          queryFieldRuntime,
        })
        continue
      }

      const reference = referenceColumns.get(field)
      const actualField = resolveSortField(field, scope.vars.schemaInfo)
      const fieldInfo = resolveFieldInfo(descriptor, actualField)
      if (!fieldInfo?.column) continue
      const column = reference?.column || `${tableAlias}.${fieldInfo.column}`
      // Only the logical ID holds no NULL: a field added to existing records
      // leaves their slots empty, whatever its declaration.
      const nullable = Boolean(reference) || field !== 'id'
      applySortDescriptorOrder(query, { column, direction, nullable }, { before })
      descriptors.push({
        field,
        column,
        resultColumn: fieldInfo.column,
        actualField,
        ...(reference || {}),
        direction,
        definition: scope.vars.schemaInfo.schemaStructure[actualField] || fieldInfo.definition || null,
        isRelationship: false,
        nullable,
      })
    }

    if (descriptors.length === 0) {
      descriptors.push({
        field: 'id',
        column: 'id',
        direction: 'asc',
        definition: { type: 'id' },
        isRelationship: false,
      })
    }

    return descriptors
  }

  // The canonical row of the record a single write found with its scoped read,
  // or, with `scope`, finds in the caller's scope itself.
  /** @param {string} scopeName @param {{ db: import('./storage-types.js').StorageDatabase, id: string | number }} context @param {any} [scope] */
  const foundRecord = (scopeName, context, scope) => {
    const storageAdapter = getScopeStorageAdapter(scopeName)
    if (!storageAdapter) throw new Error(`Storage adapter for resource '${scopeName}' not found`)
    const descriptor = getDescriptor(scopeName)
    const { canonical } = descriptor
    return foundRow({
      byId: () => context.db(canonical.tableName)
        .where(getCanonicalResourceIdColumn(descriptor), context.id)
        .where(canonical.resourceColumn, descriptor.resource)
        .where(canonical.tenantColumn, descriptor.tenant),
      context,
      scopeName,
      storageAdapter,
      tableName: canonical.tableName,
      scope
    })
  }

  /** @type {CanonicalDataWriteHelpers['dataExists']} */
  const dataExists = async ({ scopeName, context }) => {
    const storageAdapter = getScopeStorageAdapter(scopeName)
    if (storageAdapter) {
      context.storageAdapter = storageAdapter
    }
    const descriptor = getDescriptor(scopeName)
    const { canonical } = descriptor
    const id = context.id
    const logicalIdColumn = getCanonicalResourceIdColumn(descriptor)

    const row = await context.db(canonical.tableName)
      .select('id')
      .where(canonical.tenantColumn, descriptor.tenant)
      .where(canonical.resourceColumn, descriptor.resource)
      .where(logicalIdColumn, id)
      .first()

    return !!row
  }

  /** @type {CanonicalDataWriteHelpers['dataPost']} */
  const dataPost = async ({ scopeName, context }) => {
    const storageAdapter = getScopeStorageAdapter(scopeName)
    if (storageAdapter) {
      context.storageAdapter = storageAdapter
    }
    const descriptor = getDescriptor(scopeName)
    const { canonical } = descriptor
    const logicalIdColumn = getCanonicalResourceIdColumn(descriptor)
    const explicitId = normalizeId(context.inputRecord?.data?.id)
    const attributes = context.inputRecord?.data?.attributes || {}
    const row = storageAdapter
      ? storageAdapter.toStorageRow(attributes, { context, operation: 'post' })
      : translateCanonicalAttributesForStorage(attributes, descriptor)

    if (explicitId !== undefined && explicitId !== null) {
      row[logicalIdColumn] = explicitId
    }

    row[canonical.tenantColumn] = descriptor.tenant
    row[canonical.resourceColumn] = descriptor.resource

    // PostgreSQL draws the row number before the INSERT, which then writes it
    // as the logical id too: no UPDATE after it and no savepoint around one.
    // When a client already chose that number as an id, the INSERT does
    // nothing, and the row keeps the number and takes its id as on the other
    // databases, below.
    if ((explicitId === undefined || explicitId === null) && databaseFamily(context.db) === 'pg') {
      const drawn = /** @type {{ id: string }} */ (await context.db.first(context.db.raw('nextval(pg_get_serial_sequence(?, ?)) as id', [canonical.tableName, CANONICAL_ROW_ID])))
      const rowId = drawn.id
      const written = await context.db(canonical.tableName)
        .insert({ ...row, [CANONICAL_ROW_ID]: rowId, [logicalIdColumn]: String(rowId) })
        .onConflict([canonical.tenantColumn, canonical.resourceColumn, logicalIdColumn]).ignore()
        .returning(CANONICAL_ROW_ID)
      if (written.length) return String(rowId)
      row[CANONICAL_ROW_ID] = rowId
    }

    const insert = async () => {
      const result = await applyInsertReturning(context.db(canonical.tableName).insert(row), 'id')
      const inserted = Array.isArray(result) ? result[0] : result
      return inserted && typeof inserted === 'object' && 'id' in inserted ? inserted.id : inserted
    }
    const insertedRowId = await insert()

    if (explicitId !== undefined && explicitId !== null) {
      return explicitId
    }
    if (insertedRowId === undefined || insertedRowId === null) {
      return insertedRowId
    }

    // The row number is the generated ID, unless a client already chose it as
    // an ID: then the ID is one past the largest integer ID of the resource,
    // found in one read, so a run of chosen IDs costs no more than one. The
    // copy finds the row number free in the UPDATE that writes it (copyRowIds,
    // as postMany's rows), so a create reads nothing first. The unique index
    // refuses an ID another writer takes in between, and the write then takes
    // the next one. The resource and tenant, which the row has, tell the
    // transaction's checks of other resources that it is not theirs.
    const assigned = await copyRowIds(context.db, {
      rows: () => context.db(canonical.tableName)
        .where({ [canonical.tenantColumn]: descriptor.tenant, [canonical.resourceColumn]: descriptor.resource }),
      tableName: canonical.tableName,
      idColumn: logicalIdColumn,
      canonical,
      rowIds: [insertedRowId]
    })
    return assigned.get(String(insertedRowId)) ?? String(insertedRowId)
  }

  /** @type {CanonicalDataWriteHelpers['dataPut']} */
  const dataPut = async ({ scopeName, context }) => {
    const storageAdapter = getScopeStorageAdapter(scopeName)
    if (storageAdapter) {
      context.storageAdapter = storageAdapter
    }
    const descriptor = getDescriptor(scopeName)
    const { canonical } = descriptor
    const id = context.id
    const logicalIdColumn = getCanonicalResourceIdColumn(descriptor)
    const attributes = context.inputRecord?.data?.attributes || {}
    const row = storageAdapter
      ? storageAdapter.toStorageRow(attributes, { context, operation: 'put' })
      : translateCanonicalAttributesForStorage(attributes, descriptor)

    row[canonical.resourceColumn] = descriptor.resource
    row[canonical.tenantColumn] = descriptor.tenant

    const writeRow = Object.fromEntries(
      Object.entries(row).filter(([, value]) => value !== undefined)
    )

    if (context.isCreate) {
      await context.db(canonical.tableName).insert({
        ...writeRow,
        [logicalIdColumn]: id,
      })
      return 1
    }

    return updateFoundRow(foundRecord(scopeName, context), { db: context.db, scopeName, id, idColumn: logicalIdColumn, values: writeRow })
  }

  /** @type {CanonicalDataWriteHelpers['dataPatch']} */
  const dataPatch = async ({ scopeName, context, scope, notFound }) => {
    const storageAdapter = getScopeStorageAdapter(scopeName)
    if (storageAdapter) {
      context.storageAdapter = storageAdapter
    }
    const descriptor = getDescriptor(scopeName)
    const id = context.id
    const logicalIdColumn = getCanonicalResourceIdColumn(descriptor)
    const attributes = context.inputRecord?.data?.attributes || {}
    const row = storageAdapter
      ? storageAdapter.toStorageRow(attributes, { context, operation: 'patch' })
      : translateCanonicalAttributesForStorage(attributes, descriptor)

    const updateRow = Object.fromEntries(
      Object.entries(row).filter(([, value]) => value !== undefined)
    )

    return updateFoundRow(foundRecord(scopeName, context, scope), { db: context.db, scopeName, id, idColumn: logicalIdColumn, values: updateRow, notFound })
  }

  /** @type {CanonicalDataWriteHelpers['dataDelete']} */
  const dataDelete = async ({ scopeName, context, scope }) => {
    const storageAdapter = getScopeStorageAdapter(scopeName)
    if (storageAdapter) {
      context.storageAdapter = storageAdapter
    }
    const descriptor = getDescriptor(scopeName)
    const id = context.id
    const row = foundRecord(scopeName, context, scope)

    const idColumn = getCanonicalResourceIdColumn(descriptor)
    await linkStore.invalidateDeletedLinkTargets(scopeName, context, () => lockFoundRow(row, { scopeName, id, idColumn }))
    const deleted = await deleteFoundRow(row, { scopeName, id })
    await linkStore.deleteResourceLinks({ descriptor, scopeName, ids: [id], db: context.db })

    return deleted
  }

  // Supplying ids returns minimal records for all of them, in one statement.
  /** @overload @param {DataMinimalRequest & { ids: Array<string | number> }} request @returns {Promise<DataResource[]>} */
  /** @overload @param {DataMinimalRequest & { ids?: undefined, context: DataReadContext & {id: string | number} }} request @returns {Promise<DataResource | null>} */
  /** @param {DataMinimalRequest & { ids?: Array<string | number> }} request */
  async function dataGetMinimal ({
    scopeName,
    context,
    ids,
    runHooks,
    applyQueryFilters,
    filters = context.queryParams?.filters,
    queryPurpose = 'single',
    locked = false,
    lock,
    idsOnly = false
  }) {
    const storageAdapter = getScopeStorageAdapter(scopeName)
    if (!storageAdapter) throw new Error(`Storage adapter for resource '${scopeName}' not found`)
    context.storageAdapter = storageAdapter
    const descriptor = getDescriptor(scopeName)
    const { canonical } = descriptor
    const id = context.id
    const logicalIdColumn = getCanonicalResourceIdColumn(descriptor)
    const scope = api.resources?.[scopeName]

    let query = context.db(canonical.tableName)
      .where(canonical.resourceColumn, descriptor.resource)
      .where(canonical.tenantColumn, descriptor.tenant)
    const values = ids?.map(value => storageAdapter.translateFilterValue('id', value))
    if (values === undefined) query.where(logicalIdColumn, id)
    else query.modify(whereInIdentifiers, logicalIdColumn, values)
    // The id list's predicate: a check's scope is the rest of its query (see transaction-checks.js).
    const idPredicate = /** @type {any} */ (query)._statements.at(-1)
    if (values !== undefined) query.distinct(`${canonical.tableName}.${logicalIdColumn}`)

    if (typeof applyQueryFilters === 'function') {
      const scopedQueryState = await applyQueryFilters({
        query,
        filters,
        tableName: canonical.tableName,
        db: context.db,
        scopeName,
        queryPurpose,
        storageAdapter,
        isAnyApi: true
      })
      query = unwrapQueryBuilderState(scopedQueryState, query)
    } else if (runHooks) {
      const filteredState = await withQueryFilteringContext(context, {
        query,
        filters,
        schemaInfo: context.schemaInfo,
        scopeName,
        tableName: canonical.tableName,
        db: context.db,
        queryPurpose,
        isAnyApi: true,
        adapter: storageAdapter,
        storageAdapter,
      }, async () => {
        await applyBuiltInAnyApiQueryFilters(context)
        await runHooks('knexQueryFiltering')
      })
      query = filteredState.query
    }

    // A minimal record reads the descriptor's own columns, never every slot of the canonical table.
    const minimalColumns = getCanonicalReadColumns(descriptor).map(column => `${canonical.tableName}.${column}`)
    /** @param {StorageRow} row @returns {DataResource} */
    const toMinimal = row => {
      const translated = translateCanonicalRecordFromStorage(
        row,
        descriptor,
        { allowedExtraFields: getAllowedQueryFieldNames(api, scopeName) }
      )
      const minimal = {
        type: descriptor.resource,
        id: requireCanonicalResourceId(row, descriptor),
        attributes: translated.attributes,
        relationships: translated.relationships,
      }
      if (scope) decorateResourceLinks({ resource: minimal, scope, scopeName, context })
      return minimal
    }
    if (values !== undefined && !lock && locked && databaseFamily(context.db) === 'mysql') {
      // Rows this transaction has locked are read with a locking read, as the
      // ordinary dataGetMinimal explains: InnoDB's plain reads keep the
      // transaction's snapshot.
      /** @type {StorageRow[]} */
      const rows = await applyDatabaseReadOptions(query.clearSelect().select(...minimalColumns).forShare())
      // A policy join can repeat a row.
      return [...new Map(rows.map(toMinimal).map(record => [String(record.id), record])).values()]
    }
    if (values !== undefined) {
      // Filtering owns predicates; the id list owns its identity projection.
      query.clearSelect().distinct(`${canonical.tableName}.${logicalIdColumn}`)
      // A check of ids alone, in a transaction, is answered as the ordinary dataGetMinimal answers it.
      const checks = idsOnly ? transactionChecks(context.db) : undefined
      const checkScope = checks?.scopeOf(query, idPredicate, logicalIdColumn, storageAdapter.getPartition?.())
      const strength = lockStrength(lock, context.db)
      if (checks && checkScope) {
        const requested = [...new Set((ids || []).map(String))]
        const known = checks.known(checkScope, requested, strength)
        if (requested.every(requestedId => known.has(requestedId))) return requested.map(knownId => ({ type: descriptor.resource, id: knownId }))
      }
      const started = checks?.started() ?? 0
      let rows = storageAdapter.buildBaseQuery({ transaction: context.db })
      // A locking read names the ids itself, as the ordinary dataGetMinimal explains.
      if (lock) rows = lockTargetRows(rows.modify(whereInIdentifiers, logicalIdColumn, values).orderBy(`${canonical.tableName}.${logicalIdColumn}`), lock, context.db)
      rows.whereIn(logicalIdColumn, query)
      rows.select(...(idsOnly ? [`${canonical.tableName}.${logicalIdColumn}`] : minimalColumns))
      /** @type {StorageRow[]} */
      const records = await applyDatabaseReadOptions(rows)
      if (checks && checkScope) checks.remember(checkScope, records.map(row => requireCanonicalResourceId(row, descriptor)), strength, started)
      return records.map(row => idsOnly ? { type: descriptor.resource, id: requireCanonicalResourceId(row, descriptor) } : toMinimal(row))
    }
    if (locked && databaseFamily(context.db) === 'mysql') query.forShare()
    if (idsOnly) {
      const found = await applyDatabaseReadOptions(query.select(`${canonical.tableName}.${logicalIdColumn}`)).first()
      return found ? { type: descriptor.resource, id: requireCanonicalResourceId(found, descriptor) } : null
    }
    const row = await applyDatabaseReadOptions(query.select(...minimalColumns)).first()
    return row ? toMinimal(row) : null
  }

  /** @type {CanonicalDataReadHelpers['dataGet']} */
  const dataGet = async ({ scopeName, context, runHooks, scoped = false }) => {
    const storageAdapter = getScopeStorageAdapter(scopeName)
    if (!storageAdapter) throw new Error(`Storage adapter for resource '${scopeName}' not found`)
    context.storageAdapter = storageAdapter
    const descriptor = getDescriptor(scopeName)
    const { canonical } = descriptor
    const id = context.id
    const logicalIdColumn = getCanonicalResourceIdColumn(descriptor)
    const scope = api.resources[scopeName]
    if (!scope) throw new Error(`Scope '${scopeName}' not found in api.resources`)

    const fieldSelectionInfo = await buildFieldSelection(scope, { context })
    context.computedDependencies = fieldSelectionInfo.computedDependencies

    // The preceding minimal read has already applied permission and row filters,
    // unless the read is `scoped`: then it applies them itself, as the only read,
    // and names its columns' table, since a row policy may join tables.
    const column = (/** @type {string} */ name) => scoped ? `${canonical.tableName}.${name}` : name
    let query = context.db(canonical.tableName)
      .where(column(logicalIdColumn), id)
      .where(column(canonical.resourceColumn), descriptor.resource)
      .where(column(canonical.tenantColumn), descriptor.tenant)
    if (scoped) {
      const filterHooks = runHooks
      if (!filterHooks) throw new Error('A scoped read needs runHooks')
      query = (await withQueryFilteringContext(context, {
        query,
        filters: context.queryParams?.filters,
        schemaInfo: context.schemaInfo,
        scopeName,
        tableName: canonical.tableName,
        db: context.db,
        queryPurpose: 'single',
        isAnyApi: true,
        adapter: storageAdapter,
        storageAdapter
      }, async () => {
        await applyBuiltInAnyApiQueryFilters(context)
        await filterHooks('knexQueryFiltering')
      })).query
    }

    const selectionState = await applyFieldSelectionToQuery({
      query,
      scope,
      fieldSelectionInfo,
      tableName: canonical.tableName,
      useTablePrefix: scoped,
      storageAdapter,
      db: context.db,
      context,
      scopeName
    })
    query = selectionState.query

    // A write's read-back of the record it has locked (see the ordinary dataGetMinimal).
    if (readsLockedRows(context, scopeName, context.db)) query.forShare()
    const row = await applyDatabaseReadOptions(query).first()

    if (!row) return null

    const record = translateCanonicalRecordFromStorage(
      row,
      descriptor,
      { allowedExtraFields: getAllowedQueryFieldNames(api, scopeName) }
    )
    const resourceId = requireCanonicalResourceId(row, descriptor)
    /** @type {DataResource} */
    const data = {
      type: descriptor.resource,
      id: resourceId,
      attributes: record.attributes,
    }

    if (record.relationships && Object.keys(record.relationships).length > 0) {
      data.relationships = record.relationships
    }

    await attachLinkage({
      resources: [data],
      descriptor,
      context,
      only: context[linkageOf],
    })

    const included = await buildIncludes({
      parentResources: [data],
      descriptor,
      context,
    })

    /** @type {DataDocument<typeof data>} */
    const response = { data }
    if (included.length > 0 || context.queryParams?.include !== undefined) {
      response.included = included
    }

    decorateResourceLinks({ resource: data, scope, scopeName, context })
    response.links = { self: buildJsonApiLink(data.links?.self, context.queryParams) }

    for (const includeResource of included) {
      const targetScope = api.resources?.[includeResource.type]
      if (!targetScope) continue
      decorateResourceLinks({
        resource: includeResource,
        scope: targetScope,
        scopeName: includeResource.type,
        context,
      })
    }

    return response
  }

  /** @type {CanonicalDataReadHelpers['dataQuery']} */
  const dataQuery = async ({ scopeName, context, runHooks }) => {
    const storageAdapter = getScopeStorageAdapter(scopeName)
    if (!storageAdapter) throw new Error(`Storage adapter for resource '${scopeName}' not found`)
    context.storageAdapter = storageAdapter
    const descriptor = getDescriptor(scopeName)
    const db = context.db || context.transaction || api.knex.instance
    const scope = api.resources?.[scopeName]
    const queryParams = context.queryParams || {}
    if (!scope) throw new Error(`Scope '${scopeName}' not found in api.resources`)

    const fieldSelectionInfo = await buildFieldSelection(scope, { context })
    context.computedDependencies = fieldSelectionInfo.computedDependencies
    const tableAlias = scope.vars.schemaInfo.tableName || descriptor.resource
    let queryBuilder = storageAdapter.buildBaseQuery({ transaction: db, tableAlias })
    applyQueryConstraint({ query: queryBuilder, context, scopeName, storageAdapter, tableName: tableAlias })

    const schemaInfo = scope.vars.schemaInfo

    const filteredState = await withQueryFilteringContext(context, {
      query: queryBuilder,
      filters: queryParams.filters,
      schemaInfo,
      scopeName,
      tableName: tableAlias,
      db,
      queryPurpose: 'collection',
      isAnyApi: true,
      adapter: storageAdapter,
      storageAdapter,
    }, async () => {
      await applyBuiltInAnyApiQueryFilters(context)
      if (runHooks) await runHooks('knexQueryFiltering')
    })
    queryBuilder = filteredState.query

    const countQuery = queryBuilder.clone()

    const selectionState = await applyFieldSelectionToQuery({
      query: queryBuilder,
      scope,
      fieldSelectionInfo,
      tableName: tableAlias,
      useTablePrefix: true,
      storageAdapter,
      db,
      context,
      scopeName
    })
    queryBuilder = selectionState.query

    const sortDescriptors = await applySortingToQuery({
      query: queryBuilder,
      sort: queryParams.sort,
      descriptor,
      scope,
      tableAlias,
      context,
      before: Boolean(queryParams.page?.before),
      queryFieldRuntimeByField: selectionState.queryFieldRuntimeByField
    })

    const paginationInfo = applyPaginationToQuery({
      query: queryBuilder,
      page: queryParams.page,
      vars: scope.vars,
      pageSizeLimit: context.pageSizeLimit,
      sortDescriptors,
      storageAdapter,
    })

    if (readsLockedRows(context, scopeName, db)) queryBuilder.forShare()
    // An offset page's count goes out with the page (readTogether).
    const counted = paginationInfo.mode === 'offset' && scope.vars.enablePaginationCounts
    const reads = await readTogether([
      () => applyDatabaseReadOptions(queryBuilder),
      ...(counted
        ? [() => countQuery.clearSelect().clearOrder()
            .countDistinct({ count: `${tableAlias}.${getCanonicalResourceIdColumn(descriptor)}` }).first()]
        : [])
    ], db)
    /** @type {StorageRow[]} */
    let rows = reads[0]
    /** @type {StorageRow | undefined} */
    const countResult = reads[1]
    let cursorRecords = null
    let hasMore = false
    // Without a count, a numbered page's one extra row answers hasMore.
    if (paginationInfo.mode === 'offset' && !scope.vars.enablePaginationCounts) {
      hasMore = rows.length > paginationInfo.pageSize
      if (hasMore) rows = rows.slice(0, paginationInfo.pageSize)
    }

    if (paginationInfo.mode === 'cursor') {
      const { pageSize } = paginationInfo
      hasMore = rows.length > pageSize
      if (hasMore) rows = rows.slice(0, pageSize)
      if (paginationInfo.before) rows.reverse()

      cursorRecords = rows.map((row) => {
        /** @type {StorageRow} */
        const record = {}
        for (const descriptorEntry of sortDescriptors) {
          if (descriptorEntry.field === 'id') {
            record.id = getCanonicalResourceId(row, descriptor)
          } else if (descriptorEntry.queryFieldRuntime) {
            record[descriptorEntry.field] = row[descriptorEntry.field]
          } else if (descriptorEntry.column) {
            record[descriptorEntry.field] = row[descriptorEntry.resultColumn || descriptorEntry.column]
          }
        }
        return record
      })
    }

    for (const row of rows) {
      for (const { referenceField, resultColumn } of sortDescriptors) {
        if (referenceField && resultColumn) delete row[resultColumn]
      }
    }
    const data = rows.map((row) => {
      const translated = translateCanonicalRecordFromStorage(
        row,
        descriptor,
        { allowedExtraFields: getAllowedQueryFieldNames(api, scopeName) }
      )
      const resourceId = requireCanonicalResourceId(row, descriptor)
      /** @type {DataResource} */
      const resource = {
        type: descriptor.resource,
        id: resourceId,
        attributes: translated.attributes,
      }
      if (translated.relationships && Object.keys(translated.relationships).length > 0) {
        resource.relationships = translated.relationships
      }
      decorateResourceLinks({ resource, scope, scopeName, context })
      if (fieldSelectionInfo.computedDependencies.length) {
        resource.__$jsonrestapi_computed_deps$__ = fieldSelectionInfo.computedDependencies
      }
      return resource
    })

    await attachLinkage({
      resources: data,
      descriptor,
      context,
    })

    const included = await buildIncludes({
      parentResources: data,
      descriptor,
      context,
    })

    /** @type {DataDocument<typeof data>} */
    const response = { data }
    if (included.length > 0 || context.queryParams?.include !== undefined) {
      response.included = included
    }

    for (const includeResource of included) {
      const targetScope = api.resources?.[includeResource.type]
      if (!targetScope) continue
      decorateResourceLinks({
        resource: includeResource,
        scope: targetScope,
        scopeName: includeResource.type,
        context,
      })
    }

    context.returnMeta = context.returnMeta || {}
    const queryString = serializeJsonApiQuery(queryParams)
    context.returnMeta.queryString = queryString ? `?${queryString}` : ''
    delete context.returnMeta.paginationMeta
    delete context.returnMeta.paginationLinks

    if (paginationInfo.mode === 'offset') {
      const { page, pageSize } = paginationInfo
      let paginationMeta

      if (counted) {
        const total = Number(countResult?.count ?? countResult?.total ?? 0)
        paginationMeta = calculatePaginationMeta(total, page, pageSize)
      } else {
        paginationMeta = { page, pageSize, hasMore }
      }

      context.returnMeta.paginationMeta = paginationMeta
      const urlPrefix = getUrlPrefix(context, scope)
      context.returnMeta.paginationLinks = generatePaginationLinks(
        urlPrefix,
        scopeName,
        queryParams,
        paginationMeta
      )
    } else if (paginationInfo.mode === 'cursor' && cursorRecords) {
      const cursorFields = sortDescriptors.map((descriptorEntry) => descriptorEntry.field)
      const cursorOptions = {
        schemaInfo,
        definitions: Object.fromEntries(sortDescriptors.map(({ field, definition }) => [field, definition])),
        before: paginationInfo.before
      }
      const paginationMeta = buildCursorMeta(
        cursorRecords,
        paginationInfo.pageSize,
        hasMore,
        cursorFields,
        cursorOptions
      )
      context.returnMeta.paginationMeta = paginationMeta
      const urlPrefix = getUrlPrefix(context, scope)
      context.returnMeta.paginationLinks = generateCursorPaginationLinks(
        urlPrefix,
        scopeName,
        queryParams,
        cursorRecords,
        paginationInfo.pageSize,
        hasMore,
        cursorFields,
        cursorOptions
      )
    }

    if (context.returnMeta.paginationMeta) {
      response.meta = {
        pagination: context.returnMeta.paginationMeta,
      }
    }

    if (context.returnMeta.paginationLinks) {
      response.links = context.returnMeta.paginationLinks
    } else {
      response.links = {
        self: buildCollectionUrl(context, scope, scopeName, context.returnMeta.queryString || ''),
      }
    }

    return response
  }

  /** @type {CanonicalDataReadHelpers['dataAggregate']} */
  const dataAggregate = async ({ scopeName, context, runHooks, plan }) => {
    const storageAdapter = getScopeStorageAdapter(scopeName)
    if (!storageAdapter) throw new Error(`Storage adapter for resource '${scopeName}' not found`)
    context.storageAdapter = storageAdapter
    const descriptor = getDescriptor(scopeName)
    const db = context.db || context.transaction || api.knex.instance
    const tableAlias = context.schemaInfo.tableName || descriptor.resource

    const filteredState = await withQueryFilteringContext(context, {
      query: storageAdapter.buildBaseQuery({ transaction: db, tableAlias }),
      filters: context.queryParams.filters,
      schemaInfo: context.schemaInfo,
      scopeName,
      tableName: tableAlias,
      db,
      queryPurpose: 'aggregate',
      isAnyApi: true,
      adapter: storageAdapter,
      storageAdapter,
    }, async () => {
      await applyBuiltInAnyApiQueryFilters(context)
      await runHooks('knexQueryFiltering')
    })
    return runAggregateQuery({ source: filteredState.query, sourceTable: tableAlias, storageAdapter, db, plan, context, dependencies: { scopes: api.resources, knex, getStorageAdapter: getScopeStorageAdapter } })
  }

  /**
   * The canonical rows of one resource with ownership and row policy applied:
   * the read-only builder, and the scope of many-row writes. Row locks are a
   * table-storage feature. Resolves to `{ query, alias }`.
   * @param {{ scopeName: string, context: DataReadContext, runHooks: (name: 'knexQueryFiltering') => unknown, alias?: string, purpose: string, filters?: Record<string, unknown> }} request
   */
  const dataScopedQuery = async ({ scopeName, context, runHooks, alias, purpose, filters }) => {
    const storageAdapter = getScopeStorageAdapter(scopeName)
    if (!storageAdapter) throw new Error(`Storage adapter for resource '${scopeName}' not found`)
    context.storageAdapter = storageAdapter
    const descriptor = getDescriptor(scopeName)
    const db = context.db || context.transaction || api.knex.instance
    const tableAlias = alias || context.schemaInfo.tableName || descriptor.resource
    const filteredState = await withQueryFilteringContext(context, {
      query: storageAdapter.buildBaseQuery({ transaction: db, tableAlias }),
      filters,
      schemaInfo: context.schemaInfo,
      scopeName,
      tableName: tableAlias,
      db,
      queryPurpose: purpose,
      isAnyApi: true,
      adapter: storageAdapter,
      storageAdapter,
    }, async () => {
      await applyBuiltInAnyApiQueryFilters(context)
      await runHooks('knexQueryFiltering')
    })
    // Wrapped: a builder is thenable, so an async function cannot return it bare.
    return { query: filteredState.query, alias: tableAlias }
  }

  // A get with no reader of the minimal record reads once, scoped.
  /** @type {NonNullable<CanonicalDataReadHelpers['dataGetScoped']>} */
  const dataGetScoped = ({ scopeName, context, runHooks }) => dataGet({ scopeName, context, runHooks, scoped: true })

  return {
    dataScopedQuery,
    dataExists,
    dataPost,
    dataPut,
    dataPatch,
    dataDelete,
    dataGet,
    dataGetScoped,
    dataQuery,
    dataAggregate,
    dataGetMinimal
  }
}
