// @ts-check
/** @import {
 * RelationshipWriteArguments, WriteRelationshipContext
 * } from './lifecycle-types.js' */
import { beginWriteTransaction } from '../../../lib/error-context.js'
import { rejectRemovedOptions, rejectReturning, resolveFormat } from '../lib/querying-writing/response-options.js'
import {
  atRelationshipRoute,
  clearOperationState,
  commitOwnedTransaction,
  getVisibleRelationshipParent,
  handleWriteMethodError,
  validateRelationshipRoutePayload
} from './common.js'
import { requireExistingResourceId, resourceNotFound } from '../lib/querying-writing/resource-id-normalization.js'
import { requireRelationshipDefinition } from '../lib/querying-writing/relationship-contracts.js'

/**
 * Replace the selected relationship with params.relationshipData.
 * Authorize, validate the relationship and its linkage and find the parent in
 * the caller's visible dataset, then delegate the data mutation
 * and version handling to PATCH using the same transaction. This outer method
 * runs its own finish hooks and completes the transaction only when it owns it.
 * @param {RelationshipWriteArguments} args
 */
export async function patchRelationshipMethod ({ params, context: callerContext, vars, helpers, scope, scopes, runHooks, scopeOptions, scopeName, api, log }) {
  rejectRemovedOptions(params)
  rejectReturning(params, 'patchRelationship')
  if (params.format !== undefined) resolveFormat(params.format)
  callerContext.method = 'patchRelationship'
  clearOperationState(callerContext)
  callerContext.scopeName = scopeName
  callerContext.id = requireExistingResourceId(params.id, {
    scopeOptions,
    vars,
    scopeName
  })
  callerContext.relationshipName = params.relationshipName
  callerContext.schemaInfo = scope.vars.schemaInfo

  await beginWriteTransaction(callerContext, params.transaction, helpers.newTransaction, runHooks)
  callerContext.db = callerContext.transaction || api.knex.instance
  const context = /** @type {WriteRelationshipContext} */ (callerContext)

  try {
    // Authorize before the relationship name, the linkage or any stored row
    // answers anything.
    await runHooks('checkPermissions')
    await runHooks('checkPermissionsPatchRelationship')

    requireRelationshipDefinition(context.schemaInfo, context.relationshipName, scopeName)

    const relationshipData = validateRelationshipRoutePayload({
      context,
      vars,
      scopeName,
      operation: 'patchRelationship',
      relationshipData: params.relationshipData
    })

    // PATCH checks and locks the targets before it reads the stored row: a
    // parent the caller cannot see answers not found before any target does.
    if (!await getVisibleRelationshipParent({ context, helpers, scopeName, runHooks })) {
      throw resourceNotFound(scopeName, context.id)
    }

    // Reuse existing patch with relationship data
    await scope.patch({
      id: context.id,
      document: {
        data: {
          type: scopeName,
          id: context.id,
          relationships: {
            [params.relationshipName]: { data: relationshipData }
          }
        }
      },
      transaction: context.transaction,
      expectedVersion: params.expectedVersion,
      format: 'jsonapi',
      returning: 'none',
    }, { ...context })

    await runHooks('finish')
    await runHooks('finishPatchRelationship')

    await commitOwnedTransaction(context)
  } catch (error) {
    await handleWriteMethodError(atRelationshipRoute(error, params.relationshipName), context, 'PATCH_RELATIONSHIP', scopeName, log, { scope, params })
  }
}
