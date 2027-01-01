import { RestApiResourceError, RestApiValidationError } from '../../lib/rest-api-errors.js'
import { assertGenuineSystemFlag, isSystemContext } from '../../lib/system-context.js'
import { checkFunctionMap, registeredNames } from '../../lib/plugin-options.js'
import { pivotRelationships, snapshotResourceConfiguration } from './lib/querying-writing/schema-helpers.js'
import { createStorageAdapterUtilities } from './lib/querying/storage-adapter-utils.js'
import { ANY_OWNER, recordWriteCondition } from './lib/querying/query-constraint.js'

const PUBLIC_PRESET_NAME = 'public'
// Queries that write or lock the rows they select: shared rows are never theirs.
const WRITE_PURPOSES = new Set(['bulk-write', 'lock', 'claim'])
// Methods that write the resource they run on; their reads of it are writes too.
const WRITE_METHODS = new Set([
  'post', 'put', 'patch', 'delete', 'postMany', 'patchMany', 'patchWhereIds', 'patchWhere', 'deleteMany', 'deleteWhere',
  'postRelationship', 'patchRelationship', 'deleteRelationship'
])

function valuesEqual (left, right) {
  if (left === right) return true
  if (left === null || right === null) return left === right
  if (left === undefined || right === undefined) return left === right
  return String(left) === String(right)
}

// A caller without an owner is refused, not failed: its own code, and the
// status that HTTP answers it with, since HTTP maps only REST_API_RESOURCE by subtype.
function buildAutofilterContextError ({ scopeName, filter }) {
  const resolverName = filter.resolverName || '<inline>'
  const error = new RestApiResourceError(
    `'${scopeName}' records belong to an owner, and none was found for this caller (autofilter resolver '${resolverName}')`,
    { subtype: 'forbidden', resourceType: scopeName }
  )
  error.code = 'REST_API_AUTOFILTER_CONTEXT'
  error.statusCode = 403
  return error
}

// In the caller's words: the relationship or attribute it sent, what it must
// hold, and that leaving it out is the fix (a create then sets it, an update keeps it).
function buildAutofilterConsistencyError ({ filter, resolvedValue, injectMissing, sentType }) {
  const fieldPath = filter.inputPath
  const expectedValue = resolvedValue === null ? 'null' : String(resolvedValue)
  const remedy = injectMissing ? 'leave it out and it is set for you' : 'leave it out to keep it'
  let message
  if (!filter.relationshipName) {
    message = `'${filter.field}' must be '${expectedValue}', the value this request is scoped to; ${remedy}`
  } else if (sentType !== undefined) {
    message = `Relationship '${filter.relationshipName}' must point to type '${filter.relationshipType}', not '${sentType}'; ${remedy}`
  } else if (resolvedValue === null) {
    message = `Relationship '${filter.relationshipName}' must be null: this request is scoped to no owner; ${remedy}`
  } else if (filter.linkageMember === 'type') {
    message = `Relationship '${filter.relationshipName}' must point to a '${expectedValue}' record, the type this request is scoped to; ${remedy}`
  } else {
    const record = `the ${filter.relationshipType ? `${filter.relationshipType} ` : ''}record '${expectedValue}'`
    message = `Relationship '${filter.relationshipName}' must point to ${record} this request is scoped to; ${remedy}`
  }

  return new RestApiValidationError(message, {
    fields: [fieldPath],
    violations: [{ field: fieldPath, rule: 'autofilter_consistency', message }]
  })
}

function ensureResolverMap (resolverMap = {}) {
  checkFunctionMap('AutoFilterPlugin', 'resolvers', resolverMap, 'resolver')
  const normalized = Object.create(null)
  for (const [name, resolver] of Object.entries(resolverMap)) normalized[name] = resolver
  return normalized
}

function getPresetFilters (presetName, presets, scopeName) {
  const preset = Object.hasOwn(presets, presetName) ? presets[presetName] : undefined

  if (!preset) {
    throw new Error(`Unknown autofilter preset '${presetName}' on resource '${scopeName}'. ${registeredNames('presets', Object.keys(presets), 'AutoFilterPlugin', 'presets')}`)
  }

  if (Array.isArray(preset)) {
    return preset
  }

  if (typeof preset === 'object' && preset !== null && Array.isArray(preset.filters)) {
    return preset.filters
  }

  throw new Error(`Autofilter preset '${presetName}' must be an array or an object with a filters array.`)
}

// The polymorphic belongs-to (declared in relationships, both fields named)
// whose type or id column `field` is: relationship planning writes it from that linkage.
function polymorphicLinkOf (field, schemaRelationships) {
  for (const [name, definition] of Object.entries(schemaRelationships)) {
    const polymorphic = definition?.belongsToPolymorphic
    if (!polymorphic) continue
    if (field === polymorphic.idField) return { name, member: 'id' }
    if (field === polymorphic.typeField) return { name, member: 'type' }
  }
  return null
}

function normalizeFilterDefinition ({ filterDef, resolvers, schemaStructure, schemaRelationships = {}, scopeName }) {
  if (!filterDef || typeof filterDef !== 'object' || Array.isArray(filterDef)) {
    throw new Error(`Invalid autofilter definition on resource '${scopeName}'.`)
  }

  const field = String(filterDef.field || '').trim()
  if (!field) {
    throw new Error(`Autofilter definitions on resource '${scopeName}' must include a field.`)
  }

  const fieldDef = Object.hasOwn(schemaStructure, field) ? schemaStructure[field] : undefined
  if (!fieldDef) {
    throw new Error(`Autofilter field '${field}' does not exist on resource '${scopeName}'.`)
  }

  if (fieldDef.virtual === true || fieldDef.computed === true) {
    throw new Error(`Autofilter field '${field}' on resource '${scopeName}' must be a persisted field.`)
  }

  const resolverDef = filterDef.resolve ?? filterDef.resolver
  let resolve
  let resolverName

  if (typeof resolverDef === 'string') {
    resolve = Object.hasOwn(resolvers, resolverDef) ? resolvers[resolverDef] : undefined
    resolverName = resolverDef
    if (!resolve) {
      throw new Error(`Unknown autofilter resolver '${resolverDef}' on resource '${scopeName}'. ${registeredNames('resolvers', Object.keys(resolvers), 'AutoFilterPlugin', 'resolvers')}`)
    }
  } else if (typeof resolverDef === 'function') {
    resolve = resolverDef
    resolverName = '<inline>'
  } else {
    throw new Error(`Autofilter field '${field}' on resource '${scopeName}' must define a resolver.`)
  }

  const belongsTo = Boolean(fieldDef.belongsTo && fieldDef.as)
  const polymorphic = belongsTo ? null : polymorphicLinkOf(field, schemaRelationships)
  const relationshipName = belongsTo ? fieldDef.as : polymorphic?.name ?? null
  const linkageMember = polymorphic?.member ?? 'id'

  if (filterDef.shared !== undefined && typeof filterDef.shared !== 'boolean') {
    throw new Error(`Autofilter field '${field}' on resource '${scopeName}' must set shared to true or false.`)
  }
  if (filterDef.shared === true && fieldDef.nullable !== true) {
    throw new Error(`Autofilter field '${field}' on resource '${scopeName}' is shared, so it must be nullable: NULL marks a shared row.`)
  }

  return {
    field,
    fieldDef,
    resolve,
    resolverName,
    required: filterDef.required !== false,
    shared: filterDef.shared === true,
    relationshipName,
    // A polymorphic link names its type in the linkage: it has no single type.
    relationshipType: belongsTo ? fieldDef.belongsTo : null,
    linkageMember,
    inputPath: relationshipName
      ? `data.relationships.${relationshipName}.data.${linkageMember}`
      : `data.attributes.${field}`
  }
}

function compileAutoFilterDefinition ({ scopeName, scopeOptions = {}, schemaStructure = {}, schemaRelationships = {}, resolvers, presets }) {
  const definition = scopeOptions.autofilter

  if (definition === undefined || definition === null || definition === false) {
    return null
  }

  let presetName = null
  const rawFilters = []

  if (typeof definition === 'string') {
    presetName = definition
    rawFilters.push(...getPresetFilters(presetName, presets, scopeName))
  } else if (Array.isArray(definition)) {
    rawFilters.push(...definition)
  } else if (typeof definition === 'object') {
    if (definition.preset) {
      presetName = definition.preset
      rawFilters.push(...getPresetFilters(presetName, presets, scopeName))
    }

    if (Array.isArray(definition.filters)) {
      rawFilters.push(...definition.filters)
    } else if (!definition.preset) {
      throw new Error(`Autofilter definition for resource '${scopeName}' must include a filters array or preset.`)
    }
  } else {
    throw new Error(`Invalid autofilter definition for resource '${scopeName}'.`)
  }

  return {
    preset: presetName,
    filters: rawFilters.map((filterDef) => normalizeFilterDefinition({
      filterDef,
      resolvers,
      schemaStructure,
      schemaRelationships,
      scopeName
    }))
  }
}

async function resolveFilterValue ({ filter, context, scopeName, api, helpers, scopes, vars, log }) {
  const value = await filter.resolve({
    context,
    scopeName,
    filter,
    api,
    helpers,
    scopes,
    vars,
    log
  })

  // A null owner is no owner: it would match and stamp ownerless rows.
  if ((value === undefined || value === null) && filter.required) {
    throw buildAutofilterContextError({ scopeName, filter })
  }

  return value
}

// An optional owner that did not resolve leaves reads open; a write needs one.
async function resolveWriteOwner (request) {
  const value = await resolveFilterValue(request)
  if (value === undefined) throw buildAutofilterContextError(request)
  return value
}

function ensureInputContainers (context) {
  const data = context.inputRecord.data
  data.attributes = data.attributes || {}
  data.relationships = data.relationships || {}
  return data
}

function applyResolvedInputValue ({ context, filter, resolvedValue, injectMissing }) {
  const data = ensureInputContainers(context)
  const { attributes, relationships } = data

  if (filter.relationshipName) {
    const relationship = relationships[filter.relationshipName]
    const relationshipData = relationship?.data

    if (relationshipData !== undefined) {
      if (relationshipData === null) {
        if (resolvedValue !== null) {
          throw buildAutofilterConsistencyError({ filter, resolvedValue, injectMissing })
        }
        return
      }

      if (Array.isArray(relationshipData) || !valuesEqual(relationshipData?.[filter.linkageMember], resolvedValue)) {
        throw buildAutofilterConsistencyError({ filter, resolvedValue, injectMissing })
      }

      if (relationshipData?.type && filter.relationshipType && relationshipData.type !== filter.relationshipType) {
        throw buildAutofilterConsistencyError({ filter, resolvedValue, injectMissing, sentType: relationshipData.type })
      }

      return
    }

    if (attributes[filter.field] !== undefined && !valuesEqual(attributes[filter.field], resolvedValue)) {
      throw buildAutofilterConsistencyError({ filter, resolvedValue, injectMissing })
    }

    // A polymorphic link's type is unknown here: the owner value goes in as the attribute it is.
    if (injectMissing && !filter.relationshipType) attributes[filter.field] = resolvedValue
    else if (injectMissing) {
      relationships[filter.relationshipName] = resolvedValue === null
        ? { data: null }
        : {
            data: {
              type: filter.relationshipType,
              id: String(resolvedValue)
            }
          }
    }

    return
  }

  const existingValue = attributes[filter.field]
  if (existingValue !== undefined) {
    if (!valuesEqual(existingValue, resolvedValue)) {
      throw buildAutofilterConsistencyError({ filter, resolvedValue, injectMissing })
    }
    return
  }

  if (injectMissing) {
    attributes[filter.field] = resolvedValue
  }
}

// A system context owns no workspace or user, so a create must say whose row it is.
function requireExplicitOwnership ({ compiledConfig, inputRecord, scopeName, index }) {
  const data = inputRecord?.data || {}
  const missing = compiledConfig.filters.filter(filter => {
    if (filter.relationshipName && data.relationships?.[filter.relationshipName]?.data !== undefined) return false
    return data.attributes?.[filter.field] === undefined
  })
  if (!missing.length) return
  const prefix = index === undefined ? '' : `data.${index}.`
  const violations = missing.map(filter => ({
    field: `${prefix}${filter.inputPath}`,
    rule: 'system_ownership_required',
    message: `A create in a system context must set '${filter.field}' explicitly${filter.shared ? ' (null for a shared row)' : ''}`
  }))
  throw new RestApiValidationError(`Creating '${scopeName}' records in a system context needs explicit ownership values`, {
    fields: violations.map(violation => violation.field),
    violations
  })
}

// Without an owner value a shared filter would stamp NULL, creating a row every owner sees.
function refuseSharedCreate ({ filter, resolvedValue, scopeName }) {
  if (!filter.shared || resolvedValue !== null) return
  throw new RestApiResourceError(`Shared ${scopeName} records can only be created in a system context`, {
    subtype: 'forbidden', resourceType: scopeName
  })
}

function sharedFieldValue (record, filter) {
  if (filter.relationshipName) {
    const linkage = record?.relationships?.[filter.relationshipName]?.data
    if (linkage !== undefined) return linkage === null ? null : linkage[filter.linkageMember]
  }
  return record?.attributes?.[filter.field]
}

async function enforceScopedInput ({ compiledConfig, context, scopeName, injectMissing, api, helpers, scopes, vars, log }) {
  if (!compiledConfig || compiledConfig.filters.length === 0) return
  assertGenuineSystemFlag(context)
  if (isSystemContext(context)) {
    if (injectMissing) requireExplicitOwnership({ compiledConfig, inputRecord: context.inputRecord, scopeName })
    return
  }

  for (const filter of compiledConfig.filters) {
    const resolvedValue = await resolveWriteOwner({ filter, context, scopeName, api, helpers, scopes, vars, log })
    if (injectMissing) refuseSharedCreate({ filter, resolvedValue, scopeName })

    applyResolvedInputValue({
      context,
      filter,
      resolvedValue,
      injectMissing
    })
  }
}

// Table storage writes a link as a pivot row holding the two keys only, while
// membership reads apply the pivot's own filters: an owned pivot would hide its links.
// AnyAPI keeps links outside the pivot: its owner would limit no membership.
function refuseOwnedPivots ({ scopeName, schemaInfo, scopes, canonical }) {
  for (const { owner, relName, relDef, pivot } of pivotRelationships({ scopeName, schemaInfo, scopes })) {
    const fields = pivot.schemaInfo?.ownershipFields || []
    if (fields.length === 0) continue
    const declared = `Many-to-many relationship '${relName}' of '${owner}' goes through '${relDef.through}', which has autofilter ownership fields (${fields.join(', ')})`
    const instead = `Leave the pivot unfiltered and scope '${owner}' and '${relDef.target || relName}' instead`
    throw new Error(canonical
      ? `${declared}: AnyAPI keeps links in its canonical link table, not as '${relDef.through}' rows, so those fields would not limit membership. ${instead}, or use table storage`
      : `${declared}: link writes do not fill them, so the pivot's own filter would hide the links they write. ${instead}`)
  }
}

export const AutoFilterPlugin = {
  name: 'autofilter',
  dependencies: ['rest-api', ['rest-api-knex', 'rest-api-anyapi-knex']],

  install ({ api, addHook, vars, helpers, log, scopes, pluginOptions = {} }) {
    if (!api.knex?.instance) {
      throw new Error('AutoFilterPlugin requires a storage plugin with knex support (rest-api-knex or rest-api-anyapi-knex).')
    }

    // Resources added earlier never compile their autofilter: it would not apply.
    const declared = Object.keys(scopes).filter(name => ![undefined, null, false].includes(scopes[name].scopeOptions?.autofilter))
    if (declared.length) {
      throw new Error(`AutoFilterPlugin must be installed before resources that declare autofilter: ${declared.join(', ')}`)
    }

    const state = {
      resolvers: ensureResolverMap(pluginOptions.resolvers || {}),
      presets: snapshotResourceConfiguration({
        [PUBLIC_PRESET_NAME]: { filters: [] },
        ...(pluginOptions.presets || {})
      })
    }

    vars.autofilter = {
      presets: Object.keys(state.presets),
      resolvers: Object.keys(state.resolvers)
    }

    addHook('schema:compiled', 'compile-autofilter', {}, ({ context }) => {
      const { scopeName, scopeOptions, schemaInfo } = context
      schemaInfo.autofilter = compileAutoFilterDefinition({
        scopeName,
        scopeOptions,
        schemaStructure: schemaInfo.schemaStructure,
        schemaRelationships: schemaInfo.schemaRelationships,
        resolvers: state.resolvers,
        presets: state.presets
      })
      // Many-row writes refuse these fields and require them in upsert conflict keys.
      schemaInfo.ownershipFields = (schemaInfo.autofilter?.filters || []).map(filter => filter.field)
      refuseOwnedPivots({ scopeName, schemaInfo, scopes, canonical: Boolean(api.anyapi) })
      warnUnscopedUniqueFields({ scopeName, schemaInfo })
    })

    // A bare unique: true compares every owner's rows, which an owned resource rarely means; warned once per field,
    // as a schema may be compiled again.
    const warnedUnique = new Set()
    const warnUnscopedUniqueFields = ({ scopeName, schemaInfo }) => {
      const owners = schemaInfo.ownershipFields
      if (!owners.length) return
      for (const [field, definition] of Object.entries(schemaInfo.schemaStructure || {})) {
        if (definition?.unique !== true || field === 'id' || owners.includes(field) || warnedUnique.has(`${scopeName}.${field}`)) continue
        warnedUnique.add(`${scopeName}.${field}`)
        const list = names => names.map(name => `'${name}'`).join(', ')
        const message = `'${scopeName}.${field}' declares unique: true on a resource autofiltered by ${owners.join(', ')}: ` +
          "the value is unique across every owner's rows, so one owner is refused a value another holds. For a value unique within each owner, " +
          `declare indexes: [{ columns: [${list([...owners, field])}], unique: true }] (table storage) or unique: { scope: [${list(owners)}] } (AnyAPI)`
        try {
          Promise.resolve(log.warn(message, { scopeName, field, ownershipFields: owners })).catch(() => {})
        } catch { /* A failed log writer must not refuse the registration. */ }
      }
    }

    addHook('knexQueryFiltering', 'autofilter-scope', {}, async ({ context }) => {
      const { query, tableName, scopeName, queryPurpose } = context.knexQuery || {}
      if (!query || !scopeName) return

      const compiledConfig = scopes[scopeName]?.vars?.schemaInfo?.autofilter
      if (!compiledConfig || compiledConfig.filters.length === 0) return
      assertGenuineSystemFlag(context)
      if (isSystemContext(context)) return
      const writes = WRITE_PURPOSES.has(queryPurpose)
      const writesThisResource = writes || (WRITE_METHODS.has(context.method) && context.scopeName === scopeName)
      const adapterUtils = createStorageAdapterUtilities({ context }, {
        getStorageAdapter: helpers.getStorageAdapter
      })

      for (const filter of compiledConfig.filters) {
        const resolvedValue = await resolveFilterValue({
          filter,
          context,
          scopeName,
          api,
          helpers,
          scopes,
          vars,
          log
        })

        const columnRef = adapterUtils.translateColumn(scopeName, filter.field, tableName)
        // Every scoped read records the owner a later write of its rows must
        // still match, so a single write that reads first carries it too.
        if (resolvedValue === undefined) {
          // An optional owner that did not resolve: reads are not narrowed;
          // writes, locks and claims are refused.
          if (writesThisResource) throw buildAutofilterContextError({ scopeName, filter })
          if (filter.shared) recordWriteCondition(context, scopeName, filter.field, ANY_OWNER)
          continue
        }
        const translatedValue = adapterUtils.translateFilterValue(scopeName, filter.field, resolvedValue)

        if (filter.shared) {
          // Reads see the owner's rows and the shared (NULL) ones; writes and locks only the owner's.
          if (translatedValue === null) {
            if (writes) query.whereRaw('1 = 0')
            else query.whereNull(columnRef)
          } else {
            if (writes) query.where(columnRef, translatedValue)
            else query.where(builder => builder.where(columnRef, translatedValue).orWhereNull(columnRef))
            recordWriteCondition(context, scopeName, filter.field, translatedValue)
          }
        } else {
          if (translatedValue === null) query.whereNull(columnRef)
          else query.where(columnRef, translatedValue)
          recordWriteCondition(context, scopeName, filter.field, translatedValue)
        }
      }
    })

    addHook('beforeProcessingPost', 'autofilter-stamp-post', { batch: true, guard: true }, async ({ context, scopeName }) => {
      await enforceScopedInput({
        compiledConfig: scopes[scopeName]?.vars?.schemaInfo?.autofilter,
        context,
        scopeName,
        injectMissing: true,
        api,
        helpers,
        scopes,
        vars,
        log
      })
    })

    addHook('beforeProcessingPut', 'autofilter-stamp-put', { guard: true }, async ({ context, scopeName }) => {
      await enforceScopedInput({
        compiledConfig: scopes[scopeName]?.vars?.schemaInfo?.autofilter,
        context,
        scopeName,
        injectMissing: true,
        api,
        helpers,
        scopes,
        vars,
        log
      })
    })

    addHook('beforeProcessingPatch', 'autofilter-validate-patch', { batch: true, guard: true }, async ({ context, scopeName }) => {
      await enforceScopedInput({
        compiledConfig: scopes[scopeName]?.vars?.schemaInfo?.autofilter,
        context,
        scopeName,
        injectMissing: false,
        api,
        helpers,
        scopes,
        vars,
        log
      })
    })

    // Batch form of autofilter-stamp-post: resolve each owner value once, stamp every row.
    addHook('beforeProcessingPostMany', 'autofilter-stamp-post-many', { guard: true }, async ({ context, scopeName }) => {
      const compiledConfig = scopes[scopeName]?.vars?.schemaInfo?.autofilter
      if (!compiledConfig || compiledConfig.filters.length === 0) return
      assertGenuineSystemFlag(context)
      if (isSystemContext(context)) {
        context.inputRecords.forEach((inputRecord, index) => requireExplicitOwnership({ compiledConfig, inputRecord, scopeName, index }))
        return
      }
      for (const filter of compiledConfig.filters) {
        const resolvedValue = await resolveWriteOwner({ filter, context, scopeName, api, helpers, scopes, vars, log })
        refuseSharedCreate({ filter, resolvedValue, scopeName })
        for (const inputRecord of context.inputRecords) {
          applyResolvedInputValue({ context: { inputRecord }, filter, resolvedValue, injectMissing: true })
        }
      }
    })

    // A many-row write asks right after its request permission check, before it
    // validates its input or reads a row (see checkManyRowRequest), as single
    // writes resolve their owners in their first processing hooks.
    helpers.requireWriteOwners = async ({ scopeName, context }) => {
      const compiledConfig = scopes[scopeName]?.vars?.schemaInfo?.autofilter
      if (!compiledConfig || compiledConfig.filters.length === 0) return
      assertGenuineSystemFlag(context)
      if (isSystemContext(context)) return
      for (const filter of compiledConfig.filters) await resolveWriteOwner({ filter, context, scopeName, api, helpers, scopes, vars, log })
    }

    // Shared rows are readable by every owner but writable only in a system context.
    const refuseSharedRowWrite = ({ context, scopeName }) => {
      const compiledConfig = scopes[scopeName]?.vars?.schemaInfo?.autofilter
      const sharedFilters = compiledConfig?.filters.filter(filter => filter.shared) || []
      if (!sharedFilters.length || !context.minimalRecord || isSystemContext(context)) return
      for (const filter of sharedFilters) {
        if (sharedFieldValue(context.minimalRecord, filter) === null) {
          throw new RestApiResourceError(`Shared ${scopeName} records can only be changed in a system context`, {
            subtype: 'forbidden', resourceType: scopeName, resourceId: context.id
          })
        }
      }
    }
    addHook('beforeDataCallPatch', 'autofilter-shared-row-patch', { batch: true, guard: true }, refuseSharedRowWrite)
    addHook('beforeDataCallPut', 'autofilter-shared-row-put', { batch: true, guard: true }, refuseSharedRowWrite)
    addHook('beforeDataCallDelete', 'autofilter-shared-row-delete', { batch: true, guard: true }, refuseSharedRowWrite)
    // Links of a shared row belong to every owner that sees it.
    addHook('beforeDataCallPostRelationship', 'autofilter-shared-row-post-relationship', { guard: true }, refuseSharedRowWrite)
    addHook('beforeDataCallDeleteRelationship', 'autofilter-shared-row-delete-relationship', { guard: true }, refuseSharedRowWrite)

    api.autofilter = {
      getConfig: () => ({
        presets: Object.keys(state.presets),
        resolvers: Object.keys(state.resolvers)
      }),

      getScopeConfig: (scopeName) => {
        const compiledConfig = scopes[scopeName]?.vars?.schemaInfo?.autofilter
        if (!compiledConfig) return null

        return {
          preset: compiledConfig.preset,
          filters: compiledConfig.filters.map((filter) => ({
            field: filter.field,
            resolver: filter.resolverName,
            required: filter.required,
            shared: filter.shared
          }))
        }
      }
    }

    log.info('AutoFilter plugin installed', {
      presets: Object.keys(state.presets),
      resolvers: Object.keys(state.resolvers)
    })
  }
}
