import { createCanonicalDataHelpers, readCanonicalSlotValue } from './lib/storage/canonical-data-helpers.js'
import { createManyRowDataHelpers } from './lib/storage/many-row-data-helpers.js'
import { createCanonicalLinkStore } from './lib/anyapi/canonical-link-store.js'
import { createCanonicalRelationshipReader } from './lib/anyapi/canonical-relationship-reader.js'
import { createKnexTransaction } from '../../lib/knex-transaction.js'
import { createEnhancedLogger } from '../../lib/enhanced-logger.js'
import { AnyapiRegistry } from './lib/anyapi/anyapi-registry.js'
import { assertAnyApiNameLength } from './lib/anyapi/schema-utils.js'
import { composeResourceOptions, relatedResources } from './lib/anyapi/stored-definition.js'
import { assertAnyApiTableConstraints, validateUniqueDeclarations, withoutTableConstraints } from './lib/anyapi/unique-declaration.js'
import { validateReverseRelationshipKeys } from './lib/anyapi/reverse-relationship-keys.js'
import { describeStoredValue, readUniqueKeyMapping, violatedUniqueKey } from './lib/anyapi/unique-keys.js'
import { asUniqueViolationError, givenUniqueValue, uniqueViolationOf } from './lib/storage/unique-violation.js'
import { setWriteFailureRefusal } from './rest-api-plugin-methods/common.js'
import { RestApiBulkWriteUnsupportedError, RestApiConfigurationError, RestApiResourceError, RestApiUniqueViolationError, RestApiValidationError, RestApiWriteConflictError } from '../../lib/rest-api-errors.js'
import { compileSchemas } from './lib/querying-writing/compile-schemas.js'
import { snapshotResourceConfiguration } from './lib/querying-writing/schema-helpers.js'
import { assertFieldNameMap, requireFieldMap } from './lib/querying-writing/field-utils.js'
import { assertDeclaredSorts } from './lib/querying/query-field-sort-helpers.js'
import { validateRelationshipReferences } from './lib/querying-writing/relationship-declarations.js'
import { checkIncludeOrder } from './rest-api-plugin-hooks/validate-include-configurations.js'
import { polymorphicFiltersHook, crossTableFiltersHook, basicFiltersHook } from './lib/querying/knex-query-helpers.js'
import { validateSearchPaths } from './lib/querying/knex-cross-table-search.js'
import { createStorageAdapterLookup } from './lib/storage/storage-adapter.js'
import { isLogicalIdClash, translateCanonicalAttributesForStorage } from './lib/storage/canonical-storage-mapping.js'
import { callbackTransaction, causeChain, isRestApiError, onTransactionFinished } from '../../lib/error-context.js'
import { applyDatabaseReadOptions, normalizeStoredFieldValue } from './lib/querying-writing/database-value-normalizers.js'
import { assertSupportedKnexClient, databaseFamily, observingCapabilities } from './lib/querying-writing/database-capabilities.js'
import { inverseVersionsChanged } from './lib/writing/resource-version.js'

const DEFAULT_TENANT = 'default'
const MIGRATION_BATCH_SIZE = 500
const MIGRATION_STATEMENT_BYTES = 4 * 1024 * 1024
// Methods that read a published schema; schema checks wrap these.
const REQUEST_METHODS = [
  'query', 'aggregate', 'scopedQuery', 'distinctValues', 'get', 'post', 'put', 'patch', 'delete',
  'postMany', 'patchMany', 'patchWhereIds', 'patchWhere', 'deleteMany', 'deleteWhere',
  'getRelated', 'getRelationship', 'postRelationship', 'patchRelationship', 'deleteRelationship'
]

const optionsSignature = options => JSON.stringify([
  Object.keys(options.schema || {}).sort(),
  Object.keys(options.searchSchema || {}).sort(),
  Object.entries(options.schema || {}).filter(([, definition]) => definition?.retired === true).map(([name]) => name).sort()
])

// Writes that may have committed are never repeated: a refusal can reach a
// committed write from its afterCommit hooks.
const mayHaveCommitted = error => ['committed', 'unknown'].includes(error?.transactionOutcome)
// A validation failure may come from a schema another server already changed.
const isStaleSchemaRejection = error => error?.type === 'rest_api_validation' && !mayHaveCommitted(error)
// The any_records trigger refused a write planned against a schema version another server changed since: nothing was written.
// isRestApiError first: a thrown value's prototype trap must not replace the error.
const isSchemaChanged = error => !mayHaveCommitted(error) && causeChain(error).some(current =>
  isRestApiError(current) && current instanceof RestApiWriteConflictError && current.details?.reason === 'schema_changed')

export const RestApiAnyapiKnexPlugin = {
  name: 'rest-api-anyapi-knex',
  dependencies: ['rest-api'],

  async install ({ helpers, pluginOptions, api, log, addHook, addResourceMethod, scopes }) {
    // Resources added earlier are never registered with canonical storage.
    if (Object.keys(scopes).length) {
      throw new Error(`RestApiAnyapiKnexPlugin must be installed before resources: ${Object.keys(scopes).join(', ')}; install the storage plugin, then call addResource`)
    }
    log = createEnhancedLogger(log)
    const options = pluginOptions || {}
    const knex = options.knex
    const tenantId = options.tenantId || DEFAULT_TENANT
    const { ensureSchema = true, ownsKnex = true, onSchemaChanged, schemaCheckInterval, slots, indexedSlots } = options

    if (!knex) {
      throw new Error('AnyapiKnexPlugin requires a knex instance')
    }
    assertSupportedKnexClient(knex)
    assertAnyApiNameLength('tenant id', String(tenantId))
    if (options.registry !== undefined && (!(options.registry instanceof AnyapiRegistry) || options.registry.knex !== knex)) {
      throw new Error('AnyapiKnexPlugin registry must be an AnyapiRegistry for the same knex instance')
    }
    if (onSchemaChanged !== undefined && typeof onSchemaChanged !== 'function') {
      throw new Error('AnyapiKnexPlugin onSchemaChanged must be a function')
    }
    if (schemaCheckInterval !== undefined && !(Number.isFinite(schemaCheckInterval) && schemaCheckInterval >= 0)) {
      throw new Error('AnyapiKnexPlugin schemaCheckInterval must be a non-negative number of milliseconds')
    }

    const registry = options.registry || new AnyapiRegistry({ knex, log })
    if (ensureSchema) await registry.ensureSchema({ slots, indexedSlots })

    api.anyapi = api.anyapi || {}
    api.anyapi.registry = registry
    api.anyapi.tenantId = tenantId
    api.knex = {
      instance: knex,
      helpers: {},
      capabilities: await registry.getCapabilities(log),
    }

    const getScopeStorageAdapter = createStorageAdapterLookup({
      knex,
      getResource: scopeName => api.resources?.[scopeName] || scopes?.[scopeName]
    })

    api.knex.helpers.getStorageAdapter = getScopeStorageAdapter
    helpers.getStorageAdapter = getScopeStorageAdapter

    // Owned copies of what this server declared and added, callbacks included.
    const declarations = new Map()
    const runtimeDeclarations = new Map()
    // Resources loaded from storage, each with the filters its load hid.
    const storageLoaded = new Map()
    const compiledSignatures = new Map()
    const lastChecked = new Map()
    const reloads = new Map()
    const checks = new Map()
    const loading = new Map()

    /** @type {import('../../lib/transaction-types.js').TransactionFactory} */
    helpers.newTransaction = context => createKnexTransaction(knex, context)

    addHook('release', 'anyapi-knex-release', {}, async ({ api }) => {
      if (ownsKnex && api.knex?.instance) {
        await api.knex.instance.destroy()
      }
    })

    const getDescriptor = (scopeName) => {
      const descriptor = api.resources?.[scopeName]?.vars?.schemaInfo?.descriptor
      if (!descriptor) {
        throw new Error(`Descriptor not found for resource '${scopeName}'`)
      }
      return descriptor
    }

    const linkStore = createCanonicalLinkStore({ api, getDescriptor, getScopeStorageAdapter })
    api.anyapi.links = linkStore.methods
    // Capabilities the start could not observe are observed again by the next call.
    const observing = storageHelpers => observingCapabilities(storageHelpers, api.knex.capabilities)
    Object.assign(helpers, observing({ dataRelatedIdsQuery: linkStore.dataRelatedIdsQuery }))
    const { buildIncludes, attachLinkage } = createCanonicalRelationshipReader({
      api, knex, getDescriptor, getScopeStorageAdapter, linkStore
    })

    const publishedVersion = scopeName => api.resources[scopeName]?.vars?.schemaInfo?.descriptor?.schemaVersion ?? 0

    const composeOptions = (scopeName, descriptor) => composeResourceOptions({
      declaration: declarations.get(scopeName),
      stored: descriptor.definition,
      local: runtimeDeclarations.get(scopeName),
      fromStorage: storageLoaded.has(scopeName)
    })

    const warnDroppedBounds = (scopeName, bounds) => log.warn(`AnyAPI resource '${scopeName}' drops stored bounds its field types never check; an earlier release stored them and ignored them`, {
      tenant: tenantId, scopeName, bounds
    })

    const compileOptions = async (scopeName, scopeOptions) => {
      const compiled = { scopeOptions, vars: { idProperty: api.resources[scopeName].vars.idProperty } }
      await compileSchemas(compiled, { context: { scopeName }, runHooks: (name, context) => api.runHooks(name, context) })
      return compiled.vars.schemaInfo
    }

    // What each resource published before a caller transaction first changed it,
    // restored unless that transaction commits.
    const publishedIn = new WeakMap()
    const undoUnlessCommitted = (transaction, scopeName) => {
      if (!publishedIn.has(transaction)) {
        const before = new Map()
        publishedIn.set(transaction, before)
        onTransactionFinished(transaction, outcome => {
          publishedIn.delete(transaction)
          if (outcome === 'committed') return
          for (const [name, { scope, schemaInfo, sortableFields, signature, published }] of before) {
            if (api.resources[name] !== scope || !published.has(scope.vars.schemaInfo)) continue
            scope.vars.schemaInfo = schemaInfo
            scope.vars.sortableFields = sortableFields
            if (signature === undefined) compiledSignatures.delete(name)
            else compiledSignatures.set(name, signature)
            lastChecked.delete(name)
            registry.invalidateDescriptor(tenantId, name)
            getScopeStorageAdapter(name)
          }
          inverseVersionsChanged(api)
        })
      }
      const before = publishedIn.get(transaction)
      const scope = api.resources[scopeName]
      if (!before.has(scopeName)) {
        before.set(scopeName, {
          scope,
          schemaInfo: scope.vars.schemaInfo,
          sortableFields: scope.vars.sortableFields,
          signature: compiledSignatures.get(scopeName),
          published: new WeakSet()
        })
      }
      return before.get(scopeName).published
    }

    // Publish a descriptor with the schema it implies. Recompile only when the
    // field set changed, so schema hooks do not rerun on every refresh. A
    // descriptor read in a caller transaction is published until it rolls back.
    const publish = async (scopeName, descriptor, { compiled, transaction } = {}) => {
      const scope = api.resources[scopeName]
      if (publishedVersion(scopeName) > descriptor.schemaVersion) return
      const published = transaction && undoUnlessCommitted(transaction, scopeName)
      const { options: scopeOptions, hidden, hiddenFilters: composedFilters, droppedBounds } = composeOptions(scopeName, descriptor)
      if (droppedBounds.length) await warnDroppedBounds(scopeName, droppedBounds)
      // A load from storage already removed the filters it hid from the declaration.
      const hiddenFilters = [...new Set([...(storageLoaded.get(scopeName) || []), ...composedFilters])]
      if (hidden.length || hiddenFilters.length) {
        await log.warn(`AnyAPI resource '${scopeName}' hides stored fields whose callbacks this server does not declare`, {
          tenant: tenantId, scopeName, fields: hidden, filters: hiddenFilters
        })
      }
      // Fields never move on their own; migrateField copies one into an indexed slot.
      const unindexed = Object.entries(scopeOptions.schema || {})
        .filter(([name, definition]) => definition?.indexed === true && descriptor.fields[name]?.indexed === false)
        .map(([name]) => name)
      if (unindexed.length) {
        await log.warn(`AnyAPI resource '${scopeName}' declares indexed fields stored in unindexed slots`, {
          tenant: tenantId, scopeName, fields: unindexed
        })
      }
      const signature = optionsSignature(scopeOptions)
      let schemaInfo = scope.vars.schemaInfo
      if (compiled?.signature === signature) schemaInfo = compiled.schemaInfo
      else if (compiledSignatures.get(scopeName) !== signature) schemaInfo = await compileOptions(scopeName, scopeOptions)
      compiledSignatures.set(scopeName, signature)

      descriptor.idProperty = schemaInfo.idProperty
      scope.vars.schemaInfo = {
        ...schemaInfo,
        descriptor,
        canonicalFieldMap: descriptor.canonicalFieldMap,
      }
      published?.add(scope.vars.schemaInfo)
      // The composed sortable fields leave out the fields this server hides.
      scope.vars.sortableFields = snapshotResourceConfiguration(scopeOptions.sortableFields || [])
      inverseVersionsChanged(api)
      getScopeStorageAdapter(scopeName)
      lastChecked.set(scopeName, Date.now())
    }

    // The stored descriptors reloads ask for in one turn of the event loop, read
    // together (in their caller transaction, if any): one statement per registry
    // table however many resources reload.
    const pendingReads = new Map()
    const readStored = (scopeName, transaction) => {
      if (!pendingReads.has(transaction)) {
        const batch = { names: new Set() }
        pendingReads.set(transaction, batch)
        batch.read = new Promise(resolve => setImmediate(resolve)).then(() => {
          pendingReads.delete(transaction)
          return registry.listDescriptors(tenantId, { resources: [...batch.names], transaction })
        })
      }
      const batch = pendingReads.get(transaction)
      batch.names.add(scopeName)
      return batch.read.then(descriptors => descriptors.find(descriptor => descriptor.resource === scopeName) || null)
    }

    // Reloads of one resource run in order, so an older read never wins. A reload
    // asked for in a caller transaction reads and publishes in it; one a request
    // outside it asks for (schema checks, the schema-changed retry) reads committed metadata.
    const reload = (scopeName, { transaction } = {}) => {
      const run = (reloads.get(scopeName) || Promise.resolve()).catch(() => {}).then(async () => {
        registry.invalidateDescriptor(tenantId, scopeName)
        const descriptor = await readStored(scopeName, transaction)
        if (!descriptor) {
          throw new RestApiResourceError(`Resource '${scopeName}' is not registered in AnyAPI storage`, {
            subtype: 'not_found', resourceType: scopeName
          })
        }
        await publish(scopeName, descriptor, { transaction })
        return publishedVersion(scopeName)
      })
      reloads.set(scopeName, run)
      run.finally(() => { if (reloads.get(scopeName) === run) reloads.delete(scopeName) }).catch(() => {})
      return run
    }

    const notifySchemaChanged = async (scopeName, version) => {
      if (!onSchemaChanged) return
      try {
        await onSchemaChanged({ tenant: tenantId, resource: scopeName, version })
      } catch (error) {
        // The change is committed; other servers still catch up through schema checks.
        await log.logError('AnyAPI onSchemaChanged failed', error, { tenant: tenantId, scopeName, version })
      }
    }

    const ensureFresh = (scopeName, maxAge) => {
      if (maxAge > 0 && Date.now() - (lastChecked.get(scopeName) ?? 0) < maxAge) return false
      if (!checks.has(scopeName)) {
        const check = (async () => {
          lastChecked.set(scopeName, Date.now())
          const version = await registry.getSchemaVersion(tenantId, scopeName)
          if (version === null || version <= publishedVersion(scopeName)) return false
          await reload(scopeName)
          return true
        })()
        checks.set(scopeName, check)
        check.finally(() => checks.delete(scopeName)).catch(() => {})
      }
      return checks.get(scopeName)
    }

    // A write that broke a unique key fails with RestApiUniqueViolationError,
    // naming the field (from the published descriptor) and the value the write
    // gave it. A PostgreSQL caller transaction is aborted by then and takes no
    // read, and no other connection reads for it.
    const asUniqueViolation = async (error, scopeName, params) => {
      const schemaInfo = api.resources[scopeName]?.vars.schemaInfo
      const keyIndex = violatedUniqueKey(error)
      if (!keyIndex) {
        // An id the client chose that another record of the resource has.
        if (!causeChain(error).some(isLogicalIdClash)) return error
        return asUniqueViolationError(error, uniqueViolationOf(params, ['id'], { resourceType: scopeName, schemaInfo }))
      }
      const db = !params?.transaction ? knex : databaseFamily(knex) !== 'pg' ? params.transaction : null
      const known = schemaInfo?.descriptor?.uniqueKeys?.[keyIndex]
      const mapping = known
        ? { field_name: known.field, value_slot: known.slot }
        : db && await readUniqueKeyMapping(db, { tenant: tenantId, resource: scopeName, keyIndex }).catch(() => null)
      const field = mapping?.field_name
      const violation = uniqueViolationOf(params, field === undefined ? [] : [field], { resourceType: scopeName, schemaInfo })
      // A write that did not name the field (bringing a record back) clashes with its stored value.
      if (db && !givenUniqueValue(params, field, schemaInfo?.schemaStructure).named && mapping && params?.id !== undefined && !Array.isArray(params?.document?.data ?? params?.data)) {
        const stored = await readCanonicalSlotValue(db, getDescriptor(scopeName), { id: String(params.id), slot: mapping.value_slot }).catch(() => null)
        // As a read would return it: SQLite keeps dates as epoch milliseconds, MySQL slots as driver values.
        const definition = schemaInfo?.schemaStructure?.[field]
        violation.value = definition ? normalizeStoredFieldValue(stored, definition, { fieldName: field, resourceType: scopeName }) : stored
      }
      return asUniqueViolationError(error, violation)
    }

    // Every write method reports a broken unique key as such. A write the
    // trigger refused because the resource's schema changed since it was
    // planned is repeated once against the reloaded schema; refused again, it
    // reaches the caller. With schemaCheckInterval, requests also reread a
    // schema another server changed, and repeat a validation failure it caused.
    const wrapMethods = (scope) => {
      setWriteFailureRefusal(scope, (error, params) => asUniqueViolation(error, scope.name, params))
      for (const name of REQUEST_METHODS) {
        const method = scope[name]
        if (typeof method !== 'function') continue
        scope[name] = async function (params = {}, context = {}) {
          // MySQL's upserts act on every unique index, so one could update the record another field clashes with.
          if (name === 'postMany' && params?.onConflict !== undefined && databaseFamily(knex) === 'mysql' &&
            Object.values(scope.vars.schemaInfo?.schemaStructure || {}).some(definition => definition?.unique)) {
            throw new RestApiBulkWriteUnsupportedError({
              resourceType: scope.name,
              operation: 'postMany with onConflict',
              reason: 'on MySQL and MariaDB an upsert acts on every unique key, and this AnyAPI resource has unique fields'
            })
          }
          // A caller transaction may hold uncommitted metadata; never publish from it.
          const inTransaction = Boolean(params?.transaction)
          if (schemaCheckInterval !== undefined && !inTransaction) await ensureFresh(scope.name, schemaCheckInterval)
          try {
            return await method.call(this, params, context)
          } catch (error) {
            if (isSchemaChanged(error)) {
              // Only the caller can repeat its transaction (always an api.transaction:
              // library writes refuse raw ones). Once it ended, and before it settles,
              // the reload reads committed metadata, so a retry made at once plans
              // against the new schema.
              if (inTransaction) {
                onTransactionFinished(params.transaction, () => reload(scope.name).catch(() => {}))
                throw error
              }
              try { await reload(scope.name) } catch { throw error }
              return method.call(this, params, context)
            }
            if (schemaCheckInterval === undefined || inTransaction || !isStaleSchemaRejection(error)) throw error
            let reloaded = false
            try { reloaded = await ensureFresh(scope.name, 0) } catch { throw error }
            if (!reloaded) throw error
            return method.call(this, params, context)
          }
        }
      }
    }

    // The descriptors loadResources read for the whole tenant, used by each resource's load.
    const preloaded = new Map()
    const storedDescriptor = name => preloaded.has(name)
      ? structuredClone(preloaded.get(name))
      : registry.getDescriptor(tenantId, name, { transaction: callbackTransaction() })

    const loadResource = async (name, chain = new Set()) => {
      if (typeof name !== 'string' || !name) throw new TypeError('loadResource requires a resource name')
      if (Object.hasOwn(api.resources, name)) return api.resources[name]
      if (chain.has(name)) return null
      if (!loading.has(name)) {
        const load = (async () => {
          const descriptor = await storedDescriptor(name)
          if (!descriptor) return null
          if (!descriptor.definition?.options) {
            throw new Error(`AnyAPI resource '${name}' has no stored definition; declare it in code or register it again with this version`)
          }
          const { options: composed, hiddenFilters, droppedBounds } = composeResourceOptions({
            declaration: descriptor.definition.options,
            stored: { callbacks: descriptor.definition.callbacks },
            fromStorage: true
          })
          if (droppedBounds.length) await warnDroppedBounds(name, droppedBounds)
          const { options: declaration, dropped: constraints } = withoutTableConstraints(composed)
          if (constraints.length) {
            await log.warn(`AnyAPI resource '${name}' drops stored table constraints AnyAPI storage does not enforce; an earlier release stored them and enforced none`, {
              tenant: tenantId, scopeName: name, constraints
            })
          }
          // Fields other servers added at run time relate to resources too; publish adds them later.
          const { options: published } = composeResourceOptions({
            declaration: descriptor.definition.options,
            stored: { callbacks: descriptor.definition.callbacks, runtime: descriptor.definition.runtime },
            fromStorage: true
          })
          const { before, after } = relatedResources(published)
          const nextChain = new Set([...chain, name])
          for (const target of before) await loadResource(target, nextChain)
          if (Object.hasOwn(api.resources, name)) return api.resources[name]
          storageLoaded.set(name, hiddenFilters)
          try {
            await api.addResource(name, declaration)
          } catch (error) {
            // addResource unregisters a refused resource; its storage state goes too.
            storageLoaded.delete(name)
            declarations.delete(name)
            inverseVersionsChanged(api)
            throw error
          }
          for (const target of after) await loadResource(target, nextChain)
          return api.resources[name]
        })()
        loading.set(name, load)
        load.finally(() => loading.delete(name)).catch(() => {})
      }
      return loading.get(name)
    }

    api.anyapi.loadResource = name => loadResource(name)
    api.anyapi.loadResources = async () => {
      for (const descriptor of await registry.listDescriptors(tenantId, { transaction: callbackTransaction() })) preloaded.set(descriptor.resource, descriptor)
      try {
        for (const name of [...preloaded.keys()]) await loadResource(name)
      } finally { preloaded.clear() }
      return api.resources
    }
    api.anyapi.getSchemaVersion = (resource, { transaction } = {}) => registry.getSchemaVersion(tenantId, resource, { transaction })
    api.anyapi.handleSchemaChange = async ({ tenant, resource, version } = {}) => {
      if ((tenant !== undefined && tenant !== tenantId) || typeof resource !== 'string' || !Object.hasOwn(api.resources, resource)) return false
      if (version !== undefined && publishedVersion(resource) >= version) return false
      await reload(resource, { transaction: callbackTransaction() })
      return true
    }

    const buildSearchMembershipQuery = ({ sourceScopeName, relationshipName, targetScopeName, foreignKey, otherKey, db }) => {
      const info = linkStore.getManyToManyInfo(sourceScopeName, relationshipName)
      // The search path joins a declared many-to-many relationship: its stored links are missing, not the caller's input.
      if (!info) {
        throw new RestApiConfigurationError(`Relationship '${sourceScopeName}.${relationshipName}' is searched as a many-to-many relationship, but '${sourceScopeName}' stores no many-to-many relationship '${relationshipName}'. Declare it with type 'manyToMany' or correct the search path.`,
          { resourceType: sourceScopeName, relationship: relationshipName })
      }
      const links = linkStore.buildRelatedLinkQuery({ ...info, db, allParents: true })
      const pivotAdapter = getScopeStorageAdapter(targetScopeName)
      return {
        query: db.select({
          [pivotAdapter.translateColumn(foreignKey)]: 'parentId',
          [pivotAdapter.translateColumn(otherKey)]: 'childId'
        }).from(links.as('search_membership'))
      }
    }

    const queryHookDependencies = { log, scopes: api.resources, knex, getStorageAdapter: getScopeStorageAdapter, buildSearchMembershipQuery }

    const applyBuiltInAnyApiQueryFilters = async (context) => {
      const hookParams = { context }
      await polymorphicFiltersHook(hookParams, queryHookDependencies)
      await crossTableFiltersHook(hookParams, queryHookDependencies)
      await basicFiltersHook(hookParams, queryHookDependencies)
    }

    const canonicalHelpers = createCanonicalDataHelpers({
      api,
      knex,
      getScopeStorageAdapter,
      getDescriptor,
      linkStore,
      buildIncludes,
      attachLinkage,
      applyBuiltInAnyApiQueryFilters
    })
    Object.assign(helpers, observing(canonicalHelpers))
    // Many-row writes run table storage's statements on the resource's canonical
    // rows. Row locks and claims stay table-storage features.
    const { dataVisibleIds, dataIdsByKeys, dataInsertMany, dataUpdateByIds, dataDeleteByIds } = createManyRowDataHelpers({
      api,
      scopes,
      log,
      getScopeStorageAdapter,
      scopedQuery: canonicalHelpers.dataScopedQuery,
      deleteLinks: (scopeName, context, ids) => linkStore.deleteResourceLinks({ descriptor: getDescriptor(scopeName), scopeName, ids, db: context.transaction })
    })
    Object.assign(helpers, observing({ dataVisibleIds, dataIdsByKeys, dataInsertMany, dataUpdateByIds, dataDeleteByIds }))

    // Sort and include-order names, relationship keys and joined search paths are checked here, not by RestApiPlugin,
    // before the registry stores the declaration, so a refused start stores nothing. The declared fields usually hold
    // every name; one only the stored descriptor has (a field another server added) is looked up in the schema the
    // declaration composes with what is stored, compiled once for publish.
    const isNameRefusal = error => error instanceof RestApiValidationError || error instanceof RestApiConfigurationError
    const checkNames = async (scopeName, schemaInfo, options) => {
      assertDeclaredSorts(schemaInfo, options, scopeName)
      validateRelationshipReferences(api.resources, scopeName, checkIncludeOrder)
      await validateSearchPaths(api.resources, scopeName)
    }
    const checkNamesBeforeRegistering = async (scopeName, declaration) => {
      const scope = api.resources[scopeName]
      const declared = scope.vars.schemaInfo
      let refusal
      try {
        await checkNames(scopeName, declared, declaration)
        return undefined
      } catch (error) {
        if (!isNameRefusal(error)) throw error
        refusal = error
      }
      const previous = await registry.getDescriptor(tenantId, scopeName, { transaction: callbackTransaction() })
      if (!previous) throw refusal
      const { options } = composeResourceOptions({ declaration, stored: previous.definition, local: runtimeDeclarations.get(scopeName) })
      const schemaInfo = await compileOptions(scopeName, options)
      // Other resources' relationships and search paths read this resource's schema from its scope.
      scope.vars.schemaInfo = schemaInfo
      try {
        await checkNames(scopeName, schemaInfo, options)
      } finally {
        scope.vars.schemaInfo = declared
      }
      return { signature: optionsSignature(options), schemaInfo }
    }

    addHook('resource:added', 'anyapi-register-resource', {}, async ({ context }) => {
      const { scopeName, scopeOptions = {} } = context
      if (scopeOptions.lockVersionField !== undefined) {
        throw new Error(`lockVersionField in '${scopeName}' needs table storage; AnyAPI resources do not support it`)
      }
      assertAnyApiTableConstraints(scopeOptions, scopeName)
      validateReverseRelationshipKeys(api.resources, scopeName)
      const scope = api.resources[scopeName]
      const declaration = snapshotResourceConfiguration(scopeOptions)
      // Added or loaded in a caller transaction: stored and read in it, and forgotten unless it commits.
      const transaction = callbackTransaction()
      declarations.set(scopeName, declaration)
      compiledSignatures.set(scopeName, optionsSignature(declaration))
      let descriptor
      let changed = false
      let compiled
      if (storageLoaded.has(scopeName)) {
        descriptor = await storedDescriptor(scopeName)
        if (!descriptor) throw new Error(`Descriptor not found for resource '${scopeName}'`)
      } else {
        // A resource loaded from storage was checked by the server that declared it.
        compiled = await checkNamesBeforeRegistering(scopeName, declaration)
        const { schemaStructure, computed, schemaRelationships, idProperty } = scope.vars.schemaInfo
        ;({ descriptor, changed } = await registry.register({
          tenant: tenantId,
          resource: scopeName,
          schema: { ...schemaStructure, ...computed },
          relationships: schemaRelationships,
          canonicalFieldMap: scopeOptions.canonicalFieldsMap || null,
          canonicalFieldMapLabel: 'canonicalFieldsMap',
          idProperty,
          declaration
        }, { transaction }))
      }
      await publish(scopeName, descriptor, { compiled, transaction })
      wrapMethods(scope)
      if (!transaction) {
        if (changed) await notifySchemaChanged(scopeName, descriptor.schemaVersion)
        return
      }
      onTransactionFinished(transaction, async outcome => {
        if (outcome === 'committed') {
          if (changed) await notifySchemaChanged(scopeName, descriptor.schemaVersion)
        } else if (api.resources[scopeName] === scope) {
          delete api.resources[scopeName]
          for (const state of [declarations, runtimeDeclarations, storageLoaded, compiledSignatures, lastChecked]) state.delete(scopeName)
          registry.invalidateDescriptor(tenantId, scopeName)
          inverseVersionsChanged(api)
        }
      })
    })

    // The start's check, shared by the registry: a check per resource would repeat it.
    addResourceMethod('createKnexTable', async ({ scopeName }) => {
      if (ensureSchema) await registry.ensureSchema({ slots, indexedSlots })
      const transaction = callbackTransaction()
      const descriptor = await registry.getDescriptor(tenantId, scopeName, { transaction })
      if (!descriptor) throw new Error(`Descriptor not found for resource '${scopeName}'`)
      await publish(scopeName, descriptor, { transaction })
    })

    addResourceMethod('reloadSchema', async ({ scopeName }) => reload(scopeName, { transaction: callbackTransaction() }))

    // Compile the resource with the additions, so allocation stores enriched definitions.
    const prepareAdditions = async (scopeName, { fields, searchSchema = {}, canonicalFieldsMap }) => {
      const current = composeOptions(scopeName, api.resources[scopeName].vars.schemaInfo.descriptor).options
      const candidate = snapshotResourceConfiguration({
        ...current,
        schema: { ...current.schema, ...fields },
        searchSchema: { ...current.searchSchema, ...searchSchema }
      })
      const schemaInfo = await compileOptions(scopeName, candidate)
      // Refuse here, outside the write transaction that would wrap the refusal.
      validateUniqueDeclarations({ ...schemaInfo.schemaStructure, ...schemaInfo.computed }, scopeName)
      const allocation = {
        tenant: tenantId,
        resource: scopeName,
        fields: Object.fromEntries(Object.keys(fields).map(fieldName => [fieldName, {
          definition: schemaInfo.schemaStructure[fieldName] || schemaInfo.computed[fieldName],
          declaration: fields[fieldName],
          canonicalField: canonicalFieldsMap?.[fieldName]
        }])),
        searchSchema,
        canonicalFieldLabel: 'canonicalFieldsMap'
      }
      return { candidate, schemaInfo, allocation }
    }

    const publishChange = async (scopeName, { fields = {}, searchSchema = {}, compiled } = {}) => {
      registry.invalidateDescriptor(tenantId, scopeName)
      if (Object.keys(fields).length || Object.keys(searchSchema).length) {
        const local = runtimeDeclarations.get(scopeName) || {}
        runtimeDeclarations.set(scopeName, {
          schema: { ...local.schema, ...fields },
          searchSchema: { ...local.searchSchema, ...searchSchema }
        })
      }
      // The fresh descriptor also carries changes other servers made meanwhile.
      const descriptor = await registry.getDescriptor(tenantId, scopeName)
      await publish(scopeName, descriptor, { compiled })
      await notifySchemaChanged(scopeName, descriptor.schemaVersion)
    }

    addResourceMethod('addKnexFields', async ({ scopeName, params }) => {
      requireFieldMap(params, 'addKnexFields')
      assertFieldNameMap(params.fields, `added fields in '${scopeName}'`)
      assertFieldNameMap(params.searchSchema, `added search schema in '${scopeName}'`)
      assertFieldNameMap(params.canonicalFieldsMap, `added canonical fields in '${scopeName}'`)
      const unknown = Object.keys(params.canonicalFieldsMap || {}).filter(field => !Object.hasOwn(params.fields, field))
      if (unknown.length) {
        throw new Error(`canonicalFieldsMap contains unknown fields for addKnexFields: ${unknown}`)
      }
      const fields = snapshotResourceConfiguration(params.fields)
      const searchSchema = snapshotResourceConfiguration(params.searchSchema || {})
      const { candidate, schemaInfo, allocation } = await prepareAdditions(scopeName, { fields, searchSchema, canonicalFieldsMap: params.canonicalFieldsMap })
      await api.transaction(transaction => registry.allocateFields(allocation, { transaction }))
      await publishChange(scopeName, { fields, searchSchema, compiled: { signature: optionsSignature(candidate), schemaInfo } })
    })

    const retirable = (scopeName, fieldName) => {
      const definition = api.resources[scopeName].vars.schemaInfo.schemaStructure[fieldName]
      if (!definition || fieldName === 'id' || definition.virtual === true || definition.belongsTo) {
        throw new Error(`'${scopeName}.${fieldName}' is not a stored attribute`)
      }
      return definition
    }

    addResourceMethod('retireKnexFields', async ({ scopeName, params }) => {
      const fields = Array.isArray(params) ? params : params?.fields
      if (!Array.isArray(fields) || !fields.length) throw new Error('retireKnexFields requires an array of field names')
      fields.forEach(fieldName => retirable(scopeName, fieldName))
      await registry.retireFields({ tenant: tenantId, resource: scopeName, fields })
      await publishChange(scopeName)
    })

    // Change a field's type: copy its values into a new field, then retire it.
    addResourceMethod('migrateField', async ({ scopeName, params }) => {
      const { from, to, transform } = params || {}
      const { name, ...declaration } = to || {}
      if (typeof from !== 'string' || typeof name !== 'string' || !name) {
        throw new Error('migrateField requires from and to: { name, ...definition }')
      }
      if (transform !== undefined && typeof transform !== 'function') throw new Error('migrateField transform must be a function')
      const fromDefinition = retirable(scopeName, from)
      if (fromDefinition.retired) throw new Error(`Field '${scopeName}.${from}' is already retired`)
      if (declaration.computed || declaration.virtual || declaration.belongsTo || declaration.getter || declaration.setter || declaration.storage) {
        throw new Error(`migrateField target '${name}' must be a plain stored attribute; add other fields with addKnexFields`)
      }
      assertFieldNameMap({ [name]: declaration }, `migrated field in '${scopeName}'`)
      const fields = snapshotResourceConfiguration({ [name]: declaration })
      const { schemaInfo, allocation } = await prepareAdditions(scopeName, { fields })

      await api.transaction(async (transaction) => {
        const descriptor = await registry.allocateFields(allocation, { transaction })
        await copyFieldValues({ transaction, descriptor, schemaInfo, from, fromDefinition, to: name, transform })
        await registry.retireFields({ tenant: tenantId, resource: scopeName, fields: [from] }, { transaction })
      })
      await publishChange(scopeName, { fields })
    })

    // A page's rows split so that each UPDATE stays well inside MySQL's default
    // max_allowed_packet, whatever the values; always at least one row.
    const byStatementBytes = (page) => {
      const parts = [[]]
      let bytes = 0
      for (const entry of page) {
        const size = typeof entry.stored === 'string' ? Buffer.byteLength(entry.stored) : 16
        if (parts.at(-1).length && bytes + size > MIGRATION_STATEMENT_BYTES) {
          parts.push([])
          bytes = 0
        }
        parts.at(-1).push(entry)
        bytes += size
      }
      return parts
    }

    // Pages follow the (tenant, resource, logical id) unique index, so each one
    // seeks its rows in order. Records without a logical id (rows from before
    // the column, until the next start fills it in) come last, paged by row id:
    // no logical id can bound their page. Each page is written with one UPDATE.
    const copyFieldValues = async ({ transaction, descriptor, schemaInfo, from, fromDefinition, to, transform }) => {
      const { canonical } = descriptor
      const source = descriptor.fields[from].slot
      const target = descriptor.fields[to].slot
      const idColumn = canonical.logicalIdColumn
      const unique = Boolean(schemaInfo.schemaStructure[to]?.unique)
      const passes = [
        { key: idColumn, rows: query => query.whereNotNull(idColumn) },
        { key: 'id', rows: query => query.whereNull(idColumn) }
      ]
      for (const pass of passes) {
        for (let last = null; ;) {
          const query = pass.rows(transaction(canonical.tableName)
            .where(canonical.tenantColumn, tenantId)
            .where(canonical.resourceColumn, descriptor.resource))
            .orderBy(pass.key)
            .limit(MIGRATION_BATCH_SIZE)
            .select('id', idColumn, source)
          if (last !== null) query.where(pass.key, '>', last)
          const rows = await applyDatabaseReadOptions(query)
          if (rows.length) await copyPage(rows)
          if (rows.length < MIGRATION_BATCH_SIZE) break
          last = rows.at(-1)[pass.key]
        }
      }

      async function copyPage (rows) {
        const page = []
        for (const row of rows) {
          const value = normalizeStoredFieldValue(row[source], fromDefinition, { fieldName: from, resourceType: descriptor.resource })
          const next = transform ? await transform(value, { id: String(row[idColumn]) }) : value
          const rejected = reason => {
            const message = `Record '${row[idColumn]}' cannot migrate '${from}' to '${to}': ${reason}`
            return new RestApiValidationError(message, { fields: [to], violations: [{ field: to, rule: 'field_migration', message }] })
          }
          const { validatedObject, errors } = await schemaInfo.schemaInstance.patch({ [to]: next ?? null })
          if (Object.keys(errors).length) throw rejected(Object.values(errors)[0].message)
          let stored
          try {
            stored = translateCanonicalAttributesForStorage({ [to]: validatedObject[to] ?? null }, descriptor, {
              schemaInfo, databaseClient: knex.client.config.client
            })
          } catch (error) {
            if (error?.type === 'rest_api_validation') throw rejected(error.message)
            throw error
          }
          page.push({ row, stored: stored[target] ?? null, value: validatedObject[to] ?? null })
        }
        const writeRow = async ({ row, stored, value }) => {
          try {
            await transaction(canonical.tableName).where('id', row.id).update({ [target]: stored })
          } catch (error) {
            if (!violatedUniqueKey(error)) throw error
            throw new RestApiUniqueViolationError({
              resourceType: descriptor.resource,
              resourceId: String(row[idColumn]),
              field: to,
              value,
              message: `Cannot migrate into unique '${descriptor.resource}.${to}': record '${row[idColumn]}' would share its value ${describeStoredValue(value)} with another live record. Make those values differ, then migrate again`
            })
          }
        }
        const writePart = (db, part) => db(canonical.tableName).whereIn('id', part.map(({ row }) => row.id)).update({
          [target]: db.raw(`case ?? ${part.map(() => 'when ? then ?').join(' ')} else ?? end`, ['id', ...part.flatMap(({ row, stored }) => [row.id, stored]), target])
        })
        for (const part of byStatementBytes(page)) {
          if (!unique) {
            await writePart(transaction, part)
            continue
          }
          // A unique field's statement runs in a savepoint: on a shared value
          // its rows are written again one by one, to name the record that shares it.
          try {
            await transaction.transaction(savepoint => writePart(savepoint, part))
          } catch (error) {
            if (!violatedUniqueKey(error)) throw error
            for (const entry of part) await writeRow(entry)
            throw error
          }
        }
      }
    }

    addResourceMethod('alterKnexFields', async () => {
      throw new Error('AnyAPI storage cannot alter a stored field in place: copy it into a new field with migrateField, move it between indexed and unindexed slots with moveAnyApiFieldSlot, or retire it with retireKnexFields')
    })
  },
}
