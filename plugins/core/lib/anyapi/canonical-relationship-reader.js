import { whereInIdentifiers } from '../querying/identifier-query.js'
import { requireRelatedResource } from '../querying-writing/relationship-declarations.js'
import { loadIncludedParentMap, parseIncludeTree, requireFilterableScope } from '../querying/include-query-helpers.js'
import { getResourceFieldset, parseFieldset } from '../querying-writing/field-utils.js'
import { COMPUTED_DEPENDENCIES_KEY } from '../querying-writing/knex-constants.js'
import { buildResourceUrl, buildRelationshipUrl } from '../querying/url-helpers.js'
import { normalizeId } from './utils/descriptor-helpers.js'
import { applyFieldSelectionToQuery, buildFieldSelection } from '../querying-writing/knex-field-helpers.js'
import { applyDatabaseReadOptions } from '../querying-writing/database-value-normalizers.js'
import {
  getCanonicalResourceId,
  getCanonicalResourceIdColumn,
  translateCanonicalRecordFromStorage,
} from '../storage/canonical-storage-mapping.js'
import { buildEffectiveSortList } from '../querying/query-field-sort-helpers.js'
import { unwrapQueryBuilderState } from '../querying/query-builder-utils.js'
import { applyIncludeQueryConfig, cutIncludedRows, highestRowPerParent, includeCutsPerParent, includeLimitFor, limitRowsPerParent } from '../querying/knex-window-queries.js'
import { cappedLinkage, readLinkagePages } from '../querying/relationship-identifiers.js'
import { readTogether } from '../querying/concurrent-reads.js'

export const decorateResourceLinks = ({ resource, scope, scopeName, context }) => {
  if (!resource || !scope || !scopeName || !context) return

  resource.links = resource.links || {}
  resource.links.self = buildResourceUrl(context, scope, scopeName, resource.id)

  if (!resource.relationships || typeof resource.relationships !== 'object') {
    return
  }

  for (const [relationshipName, relationshipObject] of Object.entries(resource.relationships)) {
    if (!relationshipObject || typeof relationshipObject !== 'object') {
      continue
    }

    relationshipObject.links = {
      self: buildRelationshipUrl(context, scope, scopeName, resource.id, relationshipName, true),
      related: buildRelationshipUrl(context, scope, scopeName, resource.id, relationshipName, false),
    }
  }
}

// An included relationship's linkage, marked when the include limit cut it; a mark left by another path is replaced.
const withIncludedLinkage = (relationship, data, meta) => {
  const linkage = { ...relationship, data }
  if (meta) linkage.meta = meta
  else delete linkage.meta
  return linkage
}

// Each published schema's query field names, found once: every translated row reads them.
const queryFieldNames = new WeakMap()
const NO_QUERY_FIELDS = new Set()

/** The names of a resource's query fields, the extra columns its translated rows keep. @returns {ReadonlySet<string>} */
export const getAllowedQueryFieldNames = (api, scopeName) => {
  const queryFields = api.resources?.[scopeName]?.vars?.schemaInfo?.queryFields
  if (!queryFields) return NO_QUERY_FIELDS
  let names = queryFieldNames.get(queryFields)
  if (!names) queryFieldNames.set(queryFields, (names = new Set(Object.keys(queryFields))))
  return names
}

// Relationship reads share the installed API and link store, never request state.
export function createCanonicalRelationshipReader ({ api, knex, getDescriptor, getScopeStorageAdapter, linkStore }) {
  const { getManyToManyInfo, buildRelatedLinkQuery, buildVisibleLinkTargets, fetchLinksForParents } = linkStore
  const applyTargetScopeFilters = async ({
    query,
    resourceName,
    tableName,
    context,
    filters,
    queryPurpose = 'include'
  }) => {
    const targetScope = requireFilterableScope(api.resources, resourceName)

    const storageAdapter = getScopeStorageAdapter(resourceName)
    const queryState = await targetScope.applyQueryFilters({
      query,
      filters,
      schemaInfo: targetScope.vars?.schemaInfo,
      scopeName: resourceName,
      tableName,
      db: context.db || context.transaction || api.knex.instance,
      isAnyApi: true,
      queryPurpose,
      storageAdapter
    }, {
      ...context,
      scopeName: resourceName,
      schemaInfo: targetScope.vars?.schemaInfo,
      storageAdapter
    })

    return {
      query: unwrapQueryBuilderState(queryState, query)
    }
  }

  const applyIncludeFieldSelection = async ({ query, resourceName, tableName, context }) => {
    const targetScope = api.resources?.[resourceName]
    if (!targetScope) {
      return { query, fieldSelectionInfo: null }
    }

    const storageAdapter = getScopeStorageAdapter(resourceName)
    const fieldSelectionInfo = await buildFieldSelection(targetScope, {
      context: {
        ...context,
        scopeName: resourceName,
        schemaInfo: targetScope.vars.schemaInfo,
        storageAdapter,
      }
    })

    const selectionState = await applyFieldSelectionToQuery({
      query,
      scope: targetScope,
      fieldSelectionInfo,
      tableName,
      useTablePrefix: false,
      storageAdapter,
      db: context.db || context.transaction || api.knex.instance,
      context,
      scopeName: resourceName
    })

    return {
      ...selectionState,
      fieldSelectionInfo
    }
  }

  const buildIncludedResource = ({ row, descriptor, context, fieldSelectionInfo = null }) => {
    const translated = translateCanonicalRecordFromStorage(
      row,
      descriptor,
      { allowedExtraFields: getAllowedQueryFieldNames(api, descriptor.resource) }
    )
    const resourceId = getCanonicalResourceId(row, descriptor)
    const includeResource = {
      type: descriptor.resource,
      id: resourceId,
      attributes: translated.attributes,
    }

    if (translated.relationships && Object.keys(translated.relationships).length > 0) {
      includeResource.relationships = translated.relationships
    }

    if (fieldSelectionInfo?.computedDependencies?.length) {
      includeResource[COMPUTED_DEPENDENCIES_KEY] = fieldSelectionInfo.computedDependencies
    }

    const targetScope = api.resources?.[descriptor.resource]
    if (targetScope) {
      decorateResourceLinks({
        resource: includeResource,
        scope: targetScope,
        scopeName: descriptor.resource,
        context,
      })
    }

    return includeResource
  }

  const includeRow = (options, includes) => {
    const id = getCanonicalResourceId(options.row, options.descriptor)
    const key = `${options.descriptor.resource}:${id}`
    if (!includes.has(key)) {
      includes.set(key, buildIncludedResource(options))
    }
    return includes.get(key)
  }

  const collectIncludes = async ({ descriptor, resources, includeTree, context, includes }) => {
    const entries = Object.entries(includeTree || {})
    if (entries.length === 0 || !resources || resources.length === 0) return

    const db = context.db || context.transaction || api.knex.instance

    for (const [relName, childTree] of entries) {
      const childKeys = Object.keys(childTree || {})

      const belongsToInfo = Object.hasOwn(descriptor.belongsTo || {}, relName) ? descriptor.belongsTo[relName] : undefined
      if (belongsToInfo) {
        // Reached on a polymorphic path whose other target types resolve this step, so validation let it through.
        requireRelatedResource(api.resources, belongsToInfo.target, { owner: descriptor.resource, relName, option: 'belongsTo' })
        const ids = [...new Set(resources
          .map((resource) => resource.relationships?.[relName]?.data?.id)
          .filter((id) => id !== undefined && id !== null))]

        if (ids.length === 0) continue

        const targetDescriptor = getDescriptor(belongsToInfo.target)

        const nestedResources = []
        let query = db(targetDescriptor.canonical.tableName)
          .where(targetDescriptor.canonical.tenantColumn, targetDescriptor.tenant)
          .where(targetDescriptor.canonical.resourceColumn, targetDescriptor.resource)
          .modify(whereInIdentifiers, getCanonicalResourceIdColumn(targetDescriptor), ids)
        const selectionState = await applyIncludeFieldSelection({
          query,
          resourceName: targetDescriptor.resource,
          tableName: targetDescriptor.canonical.tableName,
          context
        })
        query = selectionState.query
        const scopedQueryState = await applyTargetScopeFilters({
          query,
          resourceName: targetDescriptor.resource,
          tableName: targetDescriptor.canonical.tableName,
          context
        })
        query = scopedQueryState.query
        const rows = await applyDatabaseReadOptions(query)

        for (const row of rows) {
          const includeResource = includeRow({
            row,
            descriptor: targetDescriptor,
            context,
            fieldSelectionInfo: selectionState.fieldSelectionInfo
          }, includes)
          nestedResources.push(includeResource)
        }

        if (childKeys.length > 0 && nestedResources.length > 0) {
          await collectIncludes({
            descriptor: targetDescriptor,
            resources: nestedResources,
            includeTree: childTree,
            context,
            includes,
          })
        }
        continue
      }

      const polymorphicInfo = Object.hasOwn(descriptor.polymorphicBelongsTo || {}, relName) ? descriptor.polymorphicBelongsTo[relName] : undefined
      if (polymorphicInfo) {
        const typeToIds = new Map()
        for (const resource of resources) {
          const relData = resource.relationships?.[relName]?.data
          if (!relData?.type || relData?.id == null) continue
          const targetType = String(relData.type)
          const targetId = normalizeId(relData.id)
          if (targetId == null) continue
          if (!typeToIds.has(targetType)) {
            typeToIds.set(targetType, new Set())
          }
          typeToIds.get(targetType).add(targetId)
        }

        const nestedResources = []
        for (const [targetType, idSet] of typeToIds.entries()) {
          if (idSet.size === 0) continue
          const targetDescriptor = getDescriptor(targetType)

          const ids = [...idSet]
          let query = db(targetDescriptor.canonical.tableName)
            .where(targetDescriptor.canonical.tenantColumn, targetDescriptor.tenant)
            .where(targetDescriptor.canonical.resourceColumn, targetDescriptor.resource)
            .modify(whereInIdentifiers, getCanonicalResourceIdColumn(targetDescriptor), ids)
          const selectionState = await applyIncludeFieldSelection({
            query,
            resourceName: targetDescriptor.resource,
            tableName: targetDescriptor.canonical.tableName,
            context
          })
          query = selectionState.query
          const scopedQueryState = await applyTargetScopeFilters({
            query,
            resourceName: targetDescriptor.resource,
            tableName: targetDescriptor.canonical.tableName,
            context
          })
          query = scopedQueryState.query
          const rows = await applyDatabaseReadOptions(query)

          for (const row of rows) {
            const includeResource = includeRow({
              row,
              descriptor: targetDescriptor,
              context,
              fieldSelectionInfo: selectionState.fieldSelectionInfo
            }, includes)
            nestedResources.push(includeResource)
          }
        }

        if (childKeys.length > 0 && nestedResources.length > 0) {
          const resourcesByType = new Map()
          for (const includeResource of nestedResources) {
            if (!resourcesByType.has(includeResource.type)) {
              resourcesByType.set(includeResource.type, [])
            }
            resourcesByType.get(includeResource.type).push(includeResource)
          }

          for (const [targetType, groupedResources] of resourcesByType.entries()) {
            const targetDescriptor = getDescriptor(targetType)

            await collectIncludes({
              descriptor: targetDescriptor,
              resources: groupedResources,
              includeTree: childTree,
              context,
              includes,
            })
          }
        }

        continue
      }

      const reverseInfo = Object.hasOwn(descriptor.relationships || {}, relName) ? descriptor.relationships[relName] : undefined
      if (['hasMany', 'hasOne'].includes(reverseInfo?.type) && reverseInfo.target && (reverseInfo.foreignKey || reverseInfo.via)) {
        const targetDescriptor = getDescriptor(reverseInfo.target)
        const parentIds = resources.map(resource => normalizeId(resource.id)).filter(id => id !== null)
        if (parentIds.length === 0) continue
        // Refused before any read, naming the include, as table storage's include errors do.
        const missingGrouping = detail => Object.assign(
          new Error(`Missing grouping column for reverse relationship '${descriptor.resource}.${relName}': ${detail}`),
          { context: { phase: 'include', scopeName: descriptor.resource, includeName: relName } }
        )
        if (reverseInfo.foreignKey && !targetDescriptor.fields?.[reverseInfo.foreignKey]?.slot) {
          throw missingGrouping(`'${reverseInfo.target}' has no stored field '${reverseInfo.foreignKey}'`)
        }
        const groupingColumn = reverseInfo.foreignKey
          ? getScopeStorageAdapter(targetDescriptor.resource).translateColumn(reverseInfo.foreignKey)
          : targetDescriptor.polymorphicBelongsTo?.[reverseInfo.via]?.idColumn
        if (!groupingColumn) throw missingGrouping(`'${reverseInfo.target}' has no polymorphic relationship '${reverseInfo.via}'`)
        const tableName = targetDescriptor.canonical.tableName
        const query = getScopeStorageAdapter(targetDescriptor.resource).buildBaseQuery({ transaction: db })
          .modify(whereInIdentifiers, groupingColumn, parentIds)
        if (reverseInfo.via) query.where(targetDescriptor.polymorphicBelongsTo[reverseInfo.via].typeColumn, descriptor.resource)
        const includeConfig = api.resources[descriptor.resource].vars.schemaInfo.schemaRelationships[relName]?.include || {}
        const includeContext = { ...context, queryParams: { fields: context.queryParams?.fields, sort: buildEffectiveSortList(includeConfig.orderBy, { defaultSort: api.resources[targetDescriptor.resource].vars.defaultSort }) } }
        const selection = await applyIncludeFieldSelection({ query, resourceName: targetDescriptor.resource, tableName, context: includeContext })
        const filtered = await applyTargetScopeFilters({ query: selection.query, resourceName: targetDescriptor.resource, tableName, context })
        // Several rows for a hasOne parent: the highest target id, read alone, as in table storage.
        const orderColumn = `${tableName}.${getScopeStorageAdapter(targetDescriptor.resource).getIdColumn()}`
        const limited = reverseInfo.type === 'hasOne'
          ? {
              query: highestRowPerParent(filtered.query.orderBy(orderColumn), { db, parentColumn: `${tableName}.${groupingColumn}`, orderColumn, windowFunctions: api.knex.capabilities?.windowFunctions }),
              parentColumn: groupingColumn,
              temporaryFields: []
            }
          : await applyIncludeQueryConfig({
            query: filtered.query,
            scopeName: targetDescriptor.resource,
            tableName,
            parentColumn: `${tableName}.${groupingColumn}`,
            includeConfig,
            context: includeContext,
            capabilities: api.knex.capabilities,
            queryFieldRuntimeByField: selection.queryFieldRuntimeByField
          }, { scopes: api.resources, knex, getStorageAdapter: getScopeStorageAdapter })
        // hasOne reads carry no cut; a to-many list the include limit cut says so, as default linkage does.
        const cut = reverseInfo.type === 'hasOne' ? { rows: await limited.query, metaFor: () => undefined } : cutIncludedRows(await limited.query, limited)
        const rows = cut.rows
        const linkage = new Map()
        const nestedResources = []
        for (const row of rows) {
          const parentId = String(row[limited.parentColumn])
          if (!linkage.has(parentId)) linkage.set(parentId, [])
          linkage.get(parentId).push({ type: targetDescriptor.resource, id: getCanonicalResourceId(row, targetDescriptor) })
          for (const field of limited.temporaryFields) delete row[field]
          nestedResources.push(includeRow({ row, descriptor: targetDescriptor, context, fieldSelectionInfo: selection.fieldSelectionInfo }, includes))
        }
        for (const resource of resources) {
          resource.relationships ||= {}
          const children = linkage.get(String(resource.id)) || []
          resource.relationships[relName] = withIncludedLinkage(resource.relationships[relName], reverseInfo.type === 'hasOne' ? (children[0] || null) : children, cut.metaFor(resource.id))
        }
        if (childKeys.length > 0 && nestedResources.length > 0) {
          await collectIncludes({ descriptor: targetDescriptor, resources: nestedResources, includeTree: childTree, context, includes })
        }
        continue
      }

      const manyInfo = Object.hasOwn(descriptor.manyToMany || {}, relName) ? descriptor.manyToMany[relName] : undefined
      if (manyInfo) {
        const info = getManyToManyInfo(descriptor.resource, relName)
        if (!info) continue
        const links = buildRelatedLinkQuery({ ...info, parentIds: resources.map(resource => resource.id), db })
        const targetDescriptor = getDescriptor(info.relInfo.target)
        const tableName = targetDescriptor.canonical.tableName
        const storageAdapter = getScopeStorageAdapter(targetDescriptor.resource)
        const includeConfig = api.resources[descriptor.resource].vars.schemaInfo.schemaRelationships[relName]?.include || {}
        const perParent = includeCutsPerParent(targetDescriptor.resource, api.resources, includeConfig, api.knex.capabilities)
        const query = storageAdapter.buildBaseQuery({ transaction: db })
        if (perParent) query.join(links.as('pivot'), `${tableName}.${storageAdapter.getIdColumn()}`, 'pivot.childId')
        else query.whereIn(`${tableName}.${storageAdapter.getIdColumn()}`, db.select('childId').from(links.clone().as('include_candidates')))
        const includeContext = { ...context, queryParams: { fields: context.queryParams?.fields, sort: buildEffectiveSortList(includeConfig.orderBy, { defaultSort: api.resources[targetDescriptor.resource].vars.defaultSort }) } }
        const selection = await applyIncludeFieldSelection({ query, resourceName: targetDescriptor.resource, tableName, context: includeContext })
        const filtered = await applyTargetScopeFilters({ query: selection.query, resourceName: targetDescriptor.resource, tableName, context })
        const limited = await applyIncludeQueryConfig({
          query: filtered.query,
          scopeName: targetDescriptor.resource,
          tableName,
          parentColumn: perParent ? 'pivot.parentId' : db.raw('NULL'),
          includeConfig,
          context: includeContext,
          capabilities: api.knex.capabilities,
          queryFieldRuntimeByField: selection.queryFieldRuntimeByField
        }, { scopes: api.resources, knex, getStorageAdapter: getScopeStorageAdapter })
        const { rows, metaFor } = cutIncludedRows(await limited.query, limited)
        const parentsByChild = perParent
          ? null
          : await loadIncludedParentMap({
            query: storageAdapter.buildBaseQuery({ transaction: db })
              .join(links.clone().as('pivot'), `${tableName}.${storageAdapter.getIdColumn()}`, 'pivot.childId')
              .select({ parentId: 'pivot.parentId', childId: `${tableName}.${storageAdapter.getIdColumn()}` }),
            parentIds: resources.map(resource => resource.id),
            childIds: rows.map(row => getCanonicalResourceId(row, targetDescriptor)),
            knex: db
          })
        const linkage = new Map()
        const nestedResources = []
        for (const row of rows) {
          const id = getCanonicalResourceId(row, targetDescriptor)
          const parents = perParent ? [String(row[limited.parentColumn])] : parentsByChild.get(String(id))
          if (!parents) continue
          for (const parentId of parents) {
            if (!linkage.has(parentId)) linkage.set(parentId, [])
            linkage.get(parentId).push({ type: targetDescriptor.resource, id })
          }
          for (const field of limited.temporaryFields) delete row[field]
          nestedResources.push(includeRow({ row, descriptor: targetDescriptor, context, fieldSelectionInfo: selection.fieldSelectionInfo }, includes))
        }
        for (const resource of resources) {
          resource.relationships ||= {}
          resource.relationships[relName] = withIncludedLinkage(resource.relationships[relName], linkage.get(String(resource.id)) || [], metaFor(resource.id))
        }

        if (childKeys.length > 0 && nestedResources.length > 0) {
          await collectIncludes({
            descriptor: targetDescriptor,
            resources: nestedResources,
            includeTree: childTree,
            context,
            includes,
          })
        }
      }
    }
  }

  // Included resources carry belongsTo linkage and the to-many linkage their include path loads, nothing more,
  // as table storage's loadRelationshipMetadata does: unrequested linkage could list fewer records than exist.
  const buildIncludes = async ({ parentResources, descriptor, context }) => {
    const includeTree = parseIncludeTree(context.queryParams?.include)
    if (Object.keys(includeTree).length === 0) return []

    // A cyclic path enriches primary linkage on the same resource object.
    const primary = new Map(parentResources.map(resource => [`${resource.type}:${resource.id}`, resource]))
    const includes = new Map(primary)

    await collectIncludes({
      descriptor,
      resources: parentResources,
      includeTree,
      context,
      includes,
    })

    return [...includes].filter(([key]) => !primary.has(key)).map(([, resource]) => resource)
  }

  // Default to-many linkage reads limit + 1 rows per parent, first by id, in
  // its one statement (a ROW_NUMBER window), as table storage does;
  // getRelationship (`only`) reads every row, a page per statement.
  const linkageLimit = ({ descriptor, relName, relType, targetDescriptor, only }) => only === undefined && relType !== 'hasOne'
    ? includeLimitFor(targetDescriptor.resource, api.resources, api.resources[descriptor.resource].vars.schemaInfo.schemaRelationships[relName]?.include)
    : null
  const capLinkageQuery = (query, { columns, parentColumn, targetDescriptor, limit, db, hasOne = false }) => {
    const orderColumn = `${targetDescriptor.canonical.tableName}.${getScopeStorageAdapter(targetDescriptor.resource).getIdColumn()}`
    // Several rows for a hasOne parent: the highest target id, read alone.
    if (hasOne) return highestRowPerParent(query, { db, parentColumn, orderColumn, windowFunctions: api.knex.capabilities?.windowFunctions })
    if (limit === null) return query
    return limitRowsPerParent(query, { db, columns, parentColumn, orderColumn, limit: limit + 1, windowFunctions: api.knex.capabilities?.windowFunctions })
  }
  const toManyLinkage = ({ descriptor, relName, context, resource, related, limit }) => cappedLinkage(related, limit, {
    context, scope: api.resources[descriptor.resource], scopeName: descriptor.resource, id: String(resource.id), relationshipName: relName
  })

  // The reverse (hasMany, hasOne) linkage reads, each with what it does with its rows.
  const reverseLinkageReads = async ({ resources, descriptor, context, includeTree, only, db }) => {
    const reads = []
    const requestedFields = parseFieldset(getResourceFieldset(context.queryParams?.fields, descriptor.resource))
    const reverseEntries = Object.entries(descriptor.relationships || {})
      .filter(([, relDef]) => ['hasMany', 'hasOne'].includes(relDef?.type) && relDef.target && (relDef.foreignKey || relDef.via))
      .filter(([name]) => requestedFields === null || requestedFields.includes(name))
      .filter(([name]) => !Object.hasOwn(includeTree, name))
      .filter(([name]) => only === undefined || name === only)

    if (reverseEntries.length === 0) return reads

    for (const [relName, relDef] of reverseEntries) {
      // Default linkage must not replace an explicitly loaded include limit.
      const pendingResources = resources.filter(resource => !Object.hasOwn(resource.relationships || {}, relName))
      const normalizedParentIds = pendingResources.map(resource => normalizeId(resource.id)).filter(id => id !== null)
      if (normalizedParentIds.length === 0) continue
      const targetDescriptor = getDescriptor(relDef.target)
      const { tableName } = targetDescriptor.canonical

      const query = db(tableName)
        .where(targetDescriptor.canonical.tenantColumn, targetDescriptor.tenant)
        .where(targetDescriptor.canonical.resourceColumn, targetDescriptor.resource)
      // The slot each child row names its parent in.
      let parentColumn
      if (relDef.foreignKey) {
        const foreignField = targetDescriptor.fields?.[relDef.foreignKey]
        if (!foreignField?.slot) throw new Error(`Reverse relationship '${descriptor.resource}.${relName}' requires field '${relDef.target}.${relDef.foreignKey}'`)
        parentColumn = foreignField.slot
        query.modify(whereInIdentifiers, parentColumn, normalizedParentIds)
      } else {
        const polyInfo = targetDescriptor.polymorphicBelongsTo?.[relDef.via]
        if (!polyInfo?.idColumn || !polyInfo?.typeColumn) {
          throw new Error(`Reverse relationship '${descriptor.resource}.${relName}' requires polymorphic relationship '${relDef.target}.${relDef.via}'`)
        }
        parentColumn = polyInfo.idColumn
        // The ids as stored, as the include compares them: a numeric copy makes MySQL
        // compare the slot as a number, which no index serves.
        query.where(polyInfo.typeColumn, descriptor.resource).modify(whereInIdentifiers, parentColumn, normalizedParentIds)
      }

      const columns = ['id', getCanonicalResourceIdColumn(targetDescriptor), parentColumn]
      const scopedQueryState = await applyTargetScopeFilters({
        query: query.select(columns.map(name => `${tableName}.${name}`)),
        resourceName: targetDescriptor.resource,
        tableName,
        context,
        queryPurpose: 'relationship-identifiers'
      })
      const limit = linkageLimit({ descriptor, relName, relType: relDef.type, targetDescriptor, only })
      const linkage = applyDatabaseReadOptions(capLinkageQuery(scopedQueryState.query, { columns, parentColumn: `${tableName}.${parentColumn}`, targetDescriptor, limit, db, hasOne: relDef.type === 'hasOne' }))
      reads.push({
        // An uncapped list is read a page per statement, by the rows' own ids.
        read: () => limit === null && relDef.type !== 'hasOne'
          ? readLinkagePages(linkage, { orderColumn: `${tableName}.id`, cursorKey: 'id' })
          : linkage,
        apply: rows => {
          const grouped = rows.reduce((acc, row) => {
            const parentId = row[parentColumn]
            if (parentId == null) return acc
            const key = String(parentId)
            acc[key] = acc[key] || []
            acc[key].push({ type: targetDescriptor.resource, id: getCanonicalResourceId(row, targetDescriptor) })
            return acc
          }, Object.create(null))

          for (const resource of pendingResources) {
            resource.relationships = resource.relationships || {}
            const related = grouped[String(resource.id)] || []
            resource.relationships[relName] = relDef.type === 'hasOne'
              ? { data: related[0] || null }
              : toManyLinkage({ descriptor, relName, context, resource, related, limit })
          }
        }
      })
    }
    return reads
  }

  // The many-to-many linkage reads, each with what it does with its rows.
  const manyToManyLinkageReads = async ({ resources, descriptor, context, includeTree, only, db }) => {
    const reads = []
    const requestedFields = parseFieldset(getResourceFieldset(context.queryParams?.fields, descriptor.resource))
    const manyEntries = Object.entries(descriptor.manyToMany || {})
      .filter(([name]) => requestedFields === null || requestedFields.includes(name))
      .filter(([name]) => !Object.hasOwn(includeTree, name))
      .filter(([name]) => only === undefined || name === only)
    if (manyEntries.length === 0) return reads

    for (const [relName] of manyEntries) {
      const pendingResources = resources.filter(resource => !Object.hasOwn(resource.relationships || {}, relName))
      if (pendingResources.length === 0) continue
      const parentIds = pendingResources.map(resource => resource.id)
      const info = getManyToManyInfo(descriptor.resource, relName)
      if (!info) continue
      const targetDescriptor = getDescriptor(info.relInfo.target)
      const limit = linkageLimit({ descriptor, relName, relType: 'manyToMany', targetDescriptor, only })
      if (limit !== null) {
        const storageAdapter = getScopeStorageAdapter(targetDescriptor.resource)
        const tableName = targetDescriptor.canonical.tableName
        // A capped list joins the visible targets to the parents' links, as a window include does.
        const linked = storageAdapter.buildBaseQuery({ transaction: db })
          .join(buildRelatedLinkQuery({ ...info, parentIds, db }).as('pivot'), `${tableName}.${storageAdapter.getIdColumn()}`, 'pivot.childId')
          .select({ __jra_link_parent: 'pivot.parentId', __jra_link_child: `${tableName}.${storageAdapter.getIdColumn()}` })
        const filtered = await applyTargetScopeFilters({ query: linked, resourceName: targetDescriptor.resource, tableName, context, queryPurpose: 'relationship-identifiers' })
        const capped = capLinkageQuery(filtered.query, { columns: ['__jra_link_parent', '__jra_link_child'], parentColumn: 'pivot.parentId', targetDescriptor, limit, db })
        reads.push({
          read: () => applyDatabaseReadOptions(capped),
          apply: rows => {
            const grouped = Object.create(null)
            for (const row of rows) {
              const key = String(row.__jra_link_parent)
              ;(grouped[key] ||= []).push({ type: targetDescriptor.resource, id: String(row.__jra_link_child) })
            }
            for (const resource of pendingResources) {
              resource.relationships = resource.relationships || {}
              resource.relationships[relName] = toManyLinkage({ descriptor, relName, context, resource, related: grouped[String(resource.id)] || [], limit })
            }
          }
        })
        continue
      }
      const visibleTargets = await buildVisibleLinkTargets({ ...info, parentIds: null, db, context })
      reads.push({
        read: () => fetchLinksForParents({
          descriptor: info.descriptor,
          relationshipKey: info.relationshipKey,
          targetResource: info.relInfo.target,
          parentIds,
          db,
          visibleTargets,
        }),
        apply: rows => {
          const grouped = rows.reduce((acc, row) => {
            const key = String(row.parentId)
            acc[key] = acc[key] || []
            acc[key].push({ type: row.childType, id: String(row.childId) })
            return acc
          }, Object.create(null))

          for (const resource of pendingResources) {
            const related = grouped[resource.id] || []
            resource.relationships = resource.relationships || {}
            resource.relationships[relName] = { data: related }
          }
        }
      })
    }
    return reads
  }

  /**
   * Default linkage of the resources' reverse and many-to-many relationships:
   * the reads are built one after another, their filter hooks in relationship
   * order, then sent together (readTogether), so their round trips overlap.
   */
  const attachLinkage = async ({ resources, descriptor, context, includeTree = parseIncludeTree(context.queryParams?.include), only }) => {
    if (!resources || resources.length === 0) return
    const db = context.db || context.transaction || api.knex.instance
    const reads = [
      ...await reverseLinkageReads({ resources, descriptor, context, includeTree, only, db }),
      ...await manyToManyLinkageReads({ resources, descriptor, context, includeTree, only, db })
    ]
    const results = await readTogether(reads.map(({ read }) => read), db)
    reads.forEach(({ apply }, index) => apply(results[index]))
  }

  return { buildIncludes, attachLinkage }
}
