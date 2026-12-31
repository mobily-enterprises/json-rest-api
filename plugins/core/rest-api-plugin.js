import { validateRelationships } from './lib/querying-writing/scope-validations.js'
import { transactionMethod, withAvailableContext, withWriteOutcome } from '../../lib/error-context.js'
import { RestApiConfigurationError, RestApiValidationError } from '../../lib/rest-api-errors.js'

// Import hook functions
import { compileResourceSchemas } from './rest-api-plugin-hooks/compile-resource-schemas.js'
import { checkIncludeOrder, validateIncludeConfigurations } from './rest-api-plugin-hooks/validate-include-configurations.js'
import { validateRelationshipReferences } from './lib/querying-writing/relationship-declarations.js'
import { validateSearchPaths } from './lib/querying/knex-cross-table-search.js'
import { turnScopeInitIntoVars } from './rest-api-plugin-hooks/turn-scope-init-into-vars.js'
import { registerScopeRoutes } from './rest-api-plugin-hooks/register-scope-routes.js'
import { registerRelationshipRoutes } from './rest-api-plugin-hooks/register-relationship-routes.js'

// Import method functions
import { queryMethod } from './rest-api-plugin-methods/query.js'
import { aggregateMethod } from './rest-api-plugin-methods/aggregate.js'
import { getMethod } from './rest-api-plugin-methods/get.js'
import { postMethod } from './rest-api-plugin-methods/post.js'
import { putMethod } from './rest-api-plugin-methods/put.js'
import { patchMethod } from './rest-api-plugin-methods/patch.js'
import { deleteMethod } from './rest-api-plugin-methods/delete.js'
import { postManyMethod } from './rest-api-plugin-methods/post-many.js'
import { patchManyMethod, patchWhereIdsMethod, patchWhereMethod } from './rest-api-plugin-methods/patch-many.js'
import { deleteManyMethod, deleteWhereMethod } from './rest-api-plugin-methods/delete-many.js'
import { claimMethod, distinctValuesMethod, lockByIdsMethod, lockWhereMethod, queryAllMethod, scopedQueryMethod } from './rest-api-plugin-methods/scoped-reads.js'
import { enrichAttributesMethod } from './rest-api-plugin-methods/enrich-attributes.js'
import { checkPermissionsMethod } from './rest-api-plugin-methods/check-permissions.js'
import { applyQueryFiltersMethod } from './rest-api-plugin-methods/apply-query-filters.js'
import { addRouteMethod } from './rest-api-plugin-methods/add-route.js'
import { releaseMethod } from './rest-api-plugin-methods/release.js'
import { defaultDataHelpers } from './lib/querying-writing/default-data-helpers.js'
import { DEFAULT_QUERY_LIMIT, DEFAULT_MAX_QUERY_LIMIT, DEFAULT_INCLUDE_DEPTH_LIMIT } from './lib/querying-writing/knex-constants.js'
import { rejectRemovedOptions, resolveFormat, resolveReturning } from './lib/querying-writing/response-options.js'
import { assertIncludeDepthLimit, checkQueryOptions } from './lib/querying-writing/request-contracts.js'
import { checkOption, isFunction, isNonEmptyString, rejectUnknownOptions } from '../../lib/plugin-options.js'

import { getRelatedMethod } from './rest-api-plugin-methods/get-related.js'
import { postRelationshipMethod } from './rest-api-plugin-methods/post-relationship.js'
import { getRelationshipMethod } from './rest-api-plugin-methods/get-relationship.js'
import { patchRelationshipMethod } from './rest-api-plugin-methods/patch-relationship.js'
import { deleteRelationshipMethod } from './rest-api-plugin-methods/delete-relationship.js'
import { defaultNormalizeResourceId } from './lib/querying-writing/resource-id-normalization.js'
import { buildResourceUrl } from './lib/querying/url-helpers.js'

const REST_API_PLUGIN_OPTIONS = ['format', 'returning', 'queryDefaultLimit', 'queryMaxLimit', 'includeDepthLimit', 'enablePaginationCounts', 'idProperty', 'normalizeId']

export const RestApiPlugin = {
  name: 'rest-api',

  install ({ helpers, addResourceMethod, addApiMethod, vars, addHook, pluginOptions, api }) {
    // Resources added earlier never compile their schema or get their routes.
    const added = Object.keys(api.resources)
    if (added.length) {
      throw new Error(`RestApiPlugin must be installed before resources: ${added.join(', ')}; install RestApiPlugin and a storage plugin, then call addResource`)
    }

    // **************
    // Initial setup
    // **************

    // Initialize the rest namespace for REST API functionality
    api.rest = {}

    // **********
    // Variables
    // **********

    // Initialize default vars for the plugin from pluginOptions
    const restApiOptions = pluginOptions || {}
    rejectRemovedOptions(restApiOptions)
    rejectUnknownOptions('RestApiPlugin', restApiOptions, REST_API_PLUGIN_OPTIONS)
    checkQueryOptions('RestApiPlugin', restApiOptions)
    checkOption('RestApiPlugin', 'idProperty', restApiOptions.idProperty, isNonEmptyString, 'a non-empty string')
    checkOption('RestApiPlugin', 'normalizeId', restApiOptions.normalizeId, isFunction, 'a function')

    // These will be used as default fallbacks by resource vars if
    // they are not set in the scope options
    vars.queryDefaultLimit = restApiOptions.queryDefaultLimit ?? DEFAULT_QUERY_LIMIT
    vars.queryMaxLimit = restApiOptions.queryMaxLimit ?? DEFAULT_MAX_QUERY_LIMIT
    // Checked here, against the default when one side is not given, so it does not wait for the first addResource.
    if (vars.queryDefaultLimit > vars.queryMaxLimit) {
      throw new RestApiValidationError(
        `RestApiPlugin: queryDefaultLimit (${vars.queryDefaultLimit}) cannot exceed queryMaxLimit (${vars.queryMaxLimit}); ` +
        `raise queryMaxLimit or set queryDefaultLimit to ${vars.queryMaxLimit} or less`,
        { fields: ['queryDefaultLimit', 'queryMaxLimit'] }
      )
    }
    vars.includeDepthLimit = restApiOptions.includeDepthLimit === undefined
      ? DEFAULT_INCLUDE_DEPTH_LIMIT
      : assertIncludeDepthLimit(restApiOptions.includeDepthLimit)
    vars.enablePaginationCounts = restApiOptions.enablePaginationCounts ?? true

    vars.format = resolveFormat(restApiOptions.format)
    vars.returning = resolveReturning(restApiOptions.returning)

    vars.idProperty = restApiOptions.idProperty ?? 'id'
    vars.normalizeId = restApiOptions.normalizeId ?? defaultNormalizeResourceId

    // ******************************
    // Scope (resources) added hooks
    // ******************************

    addHook('resource:added', 'validateRelationships', {}, validateRelationships)
    addHook('resource:added', 'compileResourceSchemas', {}, compileResourceSchemas)
    // Resources register in any order: a relationship or search path is checked against the resources it names once
    // they are. AnyAPI checks them itself, against the schema it publishes, which holds the fields other servers added.
    addHook('resource:added', 'validateRelationshipReferences', {}, ({ api, context, scopes }) =>
      api.anyapi ? undefined : validateRelationshipReferences(scopes, context.scopeName, checkIncludeOrder))
    addHook('resource:added', 'validateSearchPaths', {}, ({ api, context, scopes }) => api.anyapi ? undefined : validateSearchPaths(scopes, context.scopeName))
    addHook('schema:compiled', 'validateIncludeConfigurations', {}, validateIncludeConfigurations)
    addHook('resource:added', 'turnScopeInitIntoVars', {}, turnScopeInitIntoVars)

    // *********
    // Methods
    // *********

    // A resource may be registered without storage for its own methods (guide 14); its built-in methods then say what to install.
    const needsStorage = (name, method) => request => {
      if (!api.knex) {
        throw new RestApiConfigurationError(
          `Resource '${request.scopeName}' has no storage: install RestApiKnexPlugin or RestApiAnyapiKnexPlugin before adding resources; ${name}() needs one`,
          { subtype: 'missing_storage', resourceType: request.scopeName }
        )
      }
      return method(request)
    }

    addApiMethod('addRoute', addRouteMethod)

    addApiMethod('release', releaseMethod)
    addApiMethod('transaction', withWriteOutcome(transactionMethod))

    // Main REST methods
    addResourceMethod('query', withAvailableContext(needsStorage('query', queryMethod)))
    addResourceMethod('aggregate', withAvailableContext(needsStorage('aggregate', aggregateMethod)))
    addResourceMethod('get', withAvailableContext(needsStorage('get', getMethod)))
    addResourceMethod('post', withWriteOutcome(needsStorage('post', postMethod)))
    addResourceMethod('put', withWriteOutcome(needsStorage('put', putMethod)))
    addResourceMethod('patch', withWriteOutcome(needsStorage('patch', patchMethod)))
    addResourceMethod('delete', withWriteOutcome(needsStorage('delete', deleteMethod)))

    // Many-row writes, every-row reads, the scoped builder and row locks
    addResourceMethod('postMany', withWriteOutcome(needsStorage('postMany', postManyMethod)))
    addResourceMethod('patchMany', withWriteOutcome(needsStorage('patchMany', patchManyMethod)))
    addResourceMethod('patchWhereIds', withWriteOutcome(needsStorage('patchWhereIds', patchWhereIdsMethod)))
    addResourceMethod('patchWhere', withWriteOutcome(needsStorage('patchWhere', patchWhereMethod)))
    addResourceMethod('deleteMany', withWriteOutcome(needsStorage('deleteMany', deleteManyMethod)))
    addResourceMethod('deleteWhere', withWriteOutcome(needsStorage('deleteWhere', deleteWhereMethod)))
    addResourceMethod('queryAll', withAvailableContext(needsStorage('queryAll', queryAllMethod)))
    addResourceMethod('scopedQuery', withAvailableContext(needsStorage('scopedQuery', scopedQueryMethod)))
    addResourceMethod('distinctValues', withAvailableContext(needsStorage('distinctValues', distinctValuesMethod)))
    addResourceMethod('lockByIds', withAvailableContext(needsStorage('lockByIds', lockByIdsMethod)))
    addResourceMethod('lockWhere', withAvailableContext(needsStorage('lockWhere', lockWhereMethod)))
    addResourceMethod('claim', withAvailableContext(needsStorage('claim', claimMethod)))

    // Relationship methods
    addResourceMethod('getRelationship', withAvailableContext(needsStorage('getRelationship', getRelationshipMethod)))
    addResourceMethod('getRelated', withAvailableContext(needsStorage('getRelated', getRelatedMethod)))
    addResourceMethod('postRelationship', withWriteOutcome(needsStorage('postRelationship', postRelationshipMethod)))
    addResourceMethod('patchRelationship', withWriteOutcome(needsStorage('patchRelationship', patchRelationshipMethod)))
    addResourceMethod('deleteRelationship', withWriteOutcome(needsStorage('deleteRelationship', deleteRelationshipMethod)))

    addHook('resource:added', 'registerRelationshipRoutes', {}, registerRelationshipRoutes)
    addHook('resource:added', 'registerScopeRoutes', {}, registerScopeRoutes)

    // Non-URL methods
    addResourceMethod('enrichAttributes', enrichAttributesMethod)
    addResourceMethod('checkPermissions', checkPermissionsMethod)
    addResourceMethod('applyQueryFilters', applyQueryFiltersMethod)

    // *********
    // Helpers
    // *********

    // Initialize default data helpers that throw errors until a storage plugin is installed
    // These placeholders show storage plugin developers what methods to implement
    // Example: helpers.dataGet, helpers.dataPost, etc. will throw "No storage implementation" errors
    Object.assign(helpers, defaultDataHelpers)

    // Add default getLocation helper for generating resource URLs
    // This can be overridden by storage plugins if needed
    helpers.getLocation = ({ scopeName, id }) => buildResourceUrl(null, null, scopeName, id)
  }
}
