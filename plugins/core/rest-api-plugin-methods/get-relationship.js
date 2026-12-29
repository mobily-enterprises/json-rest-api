// @ts-check
/** @import {
 * RelationshipArguments, RelationshipContext
 * } from './lifecycle-types.js' */
import { rejectRemovedOptions, resolveFormat } from '../lib/querying-writing/response-options.js'
import { RestApiResourceError } from '../../../lib/rest-api-errors.js'
import { requireRelationshipDefinition } from '../lib/querying-writing/relationship-contracts.js'
import { buildRelationshipUrl } from '../lib/querying/url-helpers.js'
import { normalizeResourceId, requireExistingResourceId } from '../lib/querying-writing/resource-id-normalization.js'
import { linkageOf } from '../lib/querying/query-constraint.js'
import { askedNamedTypes, relationshipTargetTypes } from './common.js'

/**
 * Read authorized relationship linkage for params.id/relationshipName.
 * This returns a JSON:API linkage document regardless of resource format;
 * to-many linkage must not be truncated by ordinary include limits.
 * @param {RelationshipArguments} args
 */
export default async function getRelationshipMethod ({ params, context: callerContext, vars, scope, scopes, runHooks, scopeOptions, scopeName, api }) {
  rejectRemovedOptions(params)
  if (params.format !== undefined) resolveFormat(params.format)
  callerContext.method = 'getRelationship'
  callerContext.scopeName = scopeName
  // The id as the hooks see it; a malformed one (undefined) is refused after them.
  callerContext.id = normalizeResourceId(params.id, { scopeOptions, vars }) ?? undefined
  callerContext.relationshipName = params.relationshipName
  callerContext.schemaInfo = scope.vars.schemaInfo
  callerContext.transaction = params.transaction
  callerContext.db = callerContext.transaction || api.knex.instance
  const context = /** @type {RelationshipContext} */ (callerContext)

  // Before the id and the relationship name are checked, so a refused caller
  // learns neither which relationships exist nor which ids are well formed.
  await runHooks('checkPermissions')
  await runHooks('checkPermissionsGetRelationship')
  if (context.id === undefined) context.id = requireExistingResourceId(params.id, { scopeOptions, vars, scopeName })
  const relDef = requireRelationshipDefinition(context.schemaInfo, context.relationshipName, scopeName)

  const toMany = relDef.type === 'hasMany' || relDef.type === 'manyToMany'
  // A to-one target is included for its identifier only: its other columns, getters and computed
  // fields would be dropped. The parent's own type keeps its full fieldset.
  const targetTypes = toMany ? [] : relationshipTargetTypes(relDef, context.relationshipName, scopes).filter(type => type !== scopeName)

  // Keep parent attributes available to its GET permission hooks.
  const fullRecord = await scope.get({
    id: context.id,
    queryParams: {
      // To-many linkage is loaded independently; include limits must not truncate it.
      include: toMany ? [] : [context.relationshipName],
      ...(targetTypes.length ? { fields: Object.fromEntries(targetTypes.map(type => [type, 'id'])) } : {})
    },
    transaction: context.transaction,
    format: 'jsonapi',
    // The other relationships' linkage is neither read nor permission-checked.
    [linkageOf]: context.relationshipName,
    // The include reads the targets as before; naming them in a fieldset asks no permission of its own.
    [askedNamedTypes]: targetTypes
  }, { ...context })

  if (!fullRecord || !fullRecord.data) {
    throw new RestApiResourceError('Resource not found', { subtype: 'not_found' })
  }

  // Extract just the relationship data
  const relationshipData = fullRecord.data.relationships?.[context.relationshipName]

  // Build response with links
  return {
    links: {
      self: buildRelationshipUrl(context, scope, scopeName, context.id, context.relationshipName, true),
      related: buildRelationshipUrl(context, scope, scopeName, context.id, context.relationshipName, false)
    },
    data: relationshipData?.data || (toMany ? [] : null)
  }
};
