import { createStorageAdapterUtilities } from './lib/querying/storage-adapter-utils.js'
import { assertGenuineSystemFlag, isSystemContext } from '../../lib/system-context.js'
import { checkFunctionMap, registeredNames } from '../../lib/plugin-options.js'
import { pivotRelationships } from './lib/querying-writing/schema-helpers.js'

const INLINE_POLICY_NAME = '<inline>'

function createRowPolicyError (message, code = 'REST_API_ROW_POLICY_CONTRACT') {
  const error = new Error(message)
  error.code = code
  return error
}

function compileRowPolicy ({ scopeName, scopeOptions = {}, policies }) {
  const definition = scopeOptions.rowPolicy

  if (definition === undefined || definition === null || definition === false) {
    return null
  }

  if (typeof definition === 'function') {
    return {
      name: INLINE_POLICY_NAME,
      source: 'inline',
      applyQuery: definition
    }
  }

  if (typeof definition === 'string') {
    const name = definition.trim()
    const applyQuery = Object.hasOwn(policies, name) ? policies[name] : undefined

    if (!name || !applyQuery) {
      throw createRowPolicyError(
        `Unknown row policy '${definition}' on resource '${scopeName}'. ${registeredNames('policies', Object.keys(policies), 'RowPolicyPlugin', 'policies')}`
      )
    }

    return {
      name,
      source: 'registry',
      applyQuery
    }
  }

  throw createRowPolicyError(
    `Row policy for resource '${scopeName}' must be a registered policy name, a function, or false.`
  )
}

const declaresRowPolicy = scopeOptions => ![undefined, null, false].includes(scopeOptions?.rowPolicy)

// AnyAPI links are canonical rows, not pivot rows: a pivot's policy would limit no membership.
function refuseCanonicalPolicyPivots ({ scopeName, scopeOptions, schemaInfo, scopes }) {
  for (const { owner, relName, relDef, pivot } of pivotRelationships({ scopeName, schemaInfo, scopeOptions, scopes })) {
    if (!declaresRowPolicy(pivot.scopeOptions)) continue
    throw createRowPolicyError(`Many-to-many relationship '${relName}' of '${owner}' goes through '${relDef.through}', which declares a row policy: AnyAPI keeps links in its canonical link table, not as '${relDef.through}' rows, so that policy would not limit membership. Leave the pivot without a row policy and scope '${owner}' and '${relDef.target || relName}' instead, or use table storage`)
  }
}

export const RowPolicyPlugin = {
  name: 'row-policy',
  dependencies: ['rest-api', ['rest-api-knex', 'rest-api-anyapi-knex']],

  install ({ api, addHook, vars, helpers, log, scopes, pluginOptions = {} }) {
    if (!api.knex?.instance) {
      throw new Error('RowPolicyPlugin requires a storage plugin with knex support (rest-api-knex or rest-api-anyapi-knex).')
    }

    // Resources added earlier never compile their policy: it would not apply.
    const declared = Object.keys(scopes).filter(name => declaresRowPolicy(scopes[name].scopeOptions))
    if (declared.length) {
      throw createRowPolicyError(`RowPolicyPlugin must be installed before resources that declare rowPolicy: ${declared.join(', ')}`)
    }

    checkFunctionMap('RowPolicyPlugin', 'policies', pluginOptions.policies, 'policy')
    const policies = { ...(pluginOptions.policies || {}) }

    // Not vars.rowPolicy: resources inherit API vars, and that name is each resource's compiled policy.
    vars.rowPolicies = {
      policies: Object.keys(policies)
    }

    // Before AnyAPI stores the resource's definition.
    if (api.anyapi) {
      addHook('schema:compiled', 'refuse-canonical-policy-pivots', {}, ({ context }) => {
        refuseCanonicalPolicyPivots({ ...context, scopes })
      })
    }

    addHook('resource:added', 'compile-row-policy', {}, ({ context }) => {
      const { scopeName, scopeOptions = {} } = context
      const scope = scopes[scopeName]

      scope.vars.rowPolicy = compileRowPolicy({
        scopeName,
        scopeOptions,
        policies
      })
    })

    addHook('knexQueryFiltering', 'apply-row-policy', {}, async (hookParams) => {
      const { context } = hookParams
      const {
        query,
        scopeName,
        tableName,
        db,
        queryPurpose = 'unspecified',
        isAnyApi = false,
        storageAdapter: hookStorageAdapter
      } = context.knexQuery || {}

      if (!query || !scopeName) return

      const compiledPolicy = scopes[scopeName]?.vars?.rowPolicy
      if (!compiledPolicy) return
      assertGenuineSystemFlag(context)

      const adapterUtils = createStorageAdapterUtilities(hookParams, {
        getStorageAdapter: helpers.getStorageAdapter
      })
      const storageAdapter = hookStorageAdapter || adapterUtils.fetchStorageAdapter(scopeName)

      const column = (field, options = {}) => {
        const targetScopeName = options.scopeName || scopeName
        const alias = Object.prototype.hasOwnProperty.call(options, 'alias')
          ? options.alias
          : adapterUtils.defaultAliasForScope(targetScopeName)
        return adapterUtils.translateColumn(targetScopeName, field, alias)
      }

      const value = (field, rawValue, options = {}) => {
        const targetScopeName = options.scopeName || scopeName
        return adapterUtils.translateFilterValue(targetScopeName, field, rawValue)
      }

      const result = await compiledPolicy.applyQuery({
        query,
        context,
        scopeName,
        tableName,
        queryPurpose,
        // True only for a context from createSystemContext; policies decide what it may see.
        system: isSystemContext(context),
        db,
        isAnyApi,
        storageAdapter,
        column,
        value,
        api
      })

      if (result === false) {
        query.whereRaw('1 = 0')
      } else if (result !== true) {
        throw createRowPolicyError(
          `Row policy '${compiledPolicy.name}' on resource '${scopeName}' must return true after applying its predicate, or false to deny all rows.`
        )
      }
    })

    api.rowPolicies = {
      getConfig: () => ({
        policies: Object.keys(policies)
      }),

      getScopeConfig: (scopeName) => {
        const compiledPolicy = scopes[scopeName]?.vars?.rowPolicy
        if (!compiledPolicy) return null

        return {
          policy: compiledPolicy.name,
          source: compiledPolicy.source
        }
      }
    }

    log.info('Row policy plugin installed', {
      policies: Object.keys(policies)
    })
  }
}
