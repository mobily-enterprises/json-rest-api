// @ts-check
/** @import {
 * Identifier, LifecycleResource, RelationshipWriteArguments, WriteRelationshipContext
 * } from './lifecycle-types.js' */
import { lockRelationshipParent } from '../lib/writing/relationship-processor.js'
import { advanceResourceVersion } from '../lib/writing/resource-version.js'
import { beginWriteTransaction } from '../../../lib/error-context.js'
import { rejectRemovedOptions, rejectReturning, resolveFormat } from '../lib/querying-writing/response-options.js'
import { requireRelationshipDefinition } from '../lib/querying-writing/relationship-contracts.js'
import { requireRelatedResource } from '../lib/querying-writing/relationship-declarations.js'
import { RestApiValidationError } from '../../../lib/rest-api-errors.js'
import {
  clearOperationState,
  commitOwnedTransaction,
  getVisibleRelationshipParent,
  handleWriteMethodError,
  targetReadsNarrow,
  validatePivotResource,
  validateRelationshipRoutePayload
} from './common.js'
import {
  normalizeRelationshipIdentifiers,
  requireExistingResourceId,
  resourceNotFound
} from '../lib/querying-writing/resource-id-normalization.js'
import { updateReverseRelationship } from '../lib/writing/reverse-relationship-manipulations.js'
import { invalidateRemovedPivotVersions } from '../lib/writing/many-to-many-manipulations.js'
import { getStorageColumn } from '../lib/storage/storage-mapping.js'
import { RELATIONSHIP_WRITE_BATCH_SIZE } from '../lib/querying-writing/knex-constants.js'
import { filterVisibleIdentifiers } from '../lib/querying/include-query-helpers.js'
import { isSystemContext } from '../../../lib/system-context.js'

/**
 * The identifiers a many-to-many removal may unlink. Targets whose reads can
 * hide rows (targetReadsNarrow: ownership filters, a row policy, the app's own
 * filtering or permission hooks) are read for visibility as the caller (one
 * read per type and 1,000 ids), and links to targets the caller cannot see
 * stay, as links to missing ones always did; a target whose permission hook
 * refuses the caller's query refuses the removal. Other targets, and every
 * target in a system context, cost no read. (Reverse hasMany removals check
 * each child's visibility themselves.)
 * @param {WriteRelationshipContext} context
 * @param {Identifier[]} identifiers
 * @param {any} api
 * @param {Parameters<typeof targetReadsNarrow>[1]} hooks
 */
async function removableTargets (context, identifiers, api, hooks) {
  if (isSystemContext(context)) return identifiers
  const scoped = (/** @type {Identifier} */ { type }) => targetReadsNarrow(api.resources[type], hooks)
  const checked = identifiers.filter(scoped)
  if (!checked.length) return identifiers
  const visible = new Set(await filterVisibleIdentifiers({ identifiers: checked, scopes: api.resources, knex: context.db, context }))
  return identifiers.filter(identifier => !scoped(identifier) || visible.has(identifier))
}

/**
 * Remove the identifiers in params.relationshipData from a to-many relationship.
 * Authorization and parent/version locking precede mutation. The method
 * returns no resource and completes only an owned transaction.
 * @param {RelationshipWriteArguments<Identifier[]>} args
 */
export async function deleteRelationshipMethod ({ params, context: callerContext, vars, helpers, scope, scopes, runHooks, hasHooks, hookNames, scopeOptions, scopeName, api, log }) {
  rejectRemovedOptions(params)
  rejectReturning(params, 'deleteRelationship')
  if (params.format !== undefined) resolveFormat(params.format)
  callerContext.method = 'deleteRelationship'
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
    await runHooks('checkPermissionsDeleteRelationship')

    const relDef = requireRelationshipDefinition(context.schemaInfo, context.relationshipName, scopeName)

    if (relDef.type !== 'hasMany' && relDef.type !== 'manyToMany') {
      throw new RestApiValidationError(
        `Cannot DELETE from to-one relationship '${context.relationshipName}'. PATCH it with data: null to clear it.`,
        { fields: ['data'] }
      )
    }

    params.relationshipData = validateRelationshipRoutePayload({
      context,
      vars,
      scopeName,
      operation: 'deleteRelationship',
      relationshipData: params.relationshipData
    })
    params.relationshipData = /** @type {Identifier[]} */ (normalizeRelationshipIdentifiers(params.relationshipData, { api }))

    // Verify the parent exists in the caller's visible dataset.
    const parentRecord = await getVisibleRelationshipParent({
      context,
      helpers,
      scopeName,
      runHooks
    })

    if (!parentRecord) {
      throw resourceNotFound(scopeName, context.id)
    }
    context.minimalRecord = parentRecord
    context.originalMinimalRecord = parentRecord

    await runHooks('beforeDataCall')
    await runHooks('beforeDataCallDeleteRelationship')

    const revision = await advanceResourceVersion({ scopeName, context, helpers, expectedVersion: params.expectedVersion })
    if (revision === undefined) await lockRelationshipParent({ context, helpers, scopeName })

    // Remove relationships
    if (relDef?.through) {
      if (!api.anyapi?.links?.removeMany) validatePivotResource(api.resources, relDef, context.relationshipName, scopeName)
      requireRelatedResource(api.resources, relDef.target, { owner: scopeName, relName: context.relationshipName })
      params.relationshipData = await removableTargets(context, params.relationshipData, api, { hookNames, hasHooks })
      if (api.anyapi?.links?.removeMany) {
        await api.anyapi.links.removeMany({
          context,
          scopeName,
          relName: context.relationshipName,
          relDef,
          relData: params.relationshipData,
        })
      } else {
        const knex = api.knex?.instance || helpers.db
        const pivotResource = relDef.through
        const pivotScope = /** @type {LifecycleResource} */ (api.resources[pivotResource])
        const pivotTable = pivotScope?.vars?.schemaInfo?.tableName || pivotResource
        const localKey = getStorageColumn(pivotScope.vars.schemaInfo, /** @type {string} */ (relDef.foreignKey))
        const foreignKey = getStorageColumn(pivotScope.vars.schemaInfo, /** @type {string} */ (relDef.otherKey))

        const ids = [...new Set(params.relationshipData.map(identifier => identifier.id))]
        for (let offset = 0; offset < ids.length; offset += RELATIONSHIP_WRITE_BATCH_SIZE) {
          const removals = knex(pivotTable)
            .where(localKey, context.id)
            .whereIn(foreignKey, ids.slice(offset, offset + RELATIONSHIP_WRITE_BATCH_SIZE))
            .transacting(context.transaction)
          await invalidateRemovedPivotVersions(api, relDef, removals, context.transaction)
          await removals.delete()
        }
      }
    } else {
      await updateReverseRelationship({ api, helpers, context, scopeName, relName: context.relationshipName, relDef, relData: params.relationshipData, operation: 'remove' })
    }

    await runHooks('finish')
    await runHooks('finishDeleteRelationship')

    await commitOwnedTransaction(context)
  } catch (error) {
    await handleWriteMethodError(error, context, 'DELETE_RELATIONSHIP', scopeName, log, { scope, params })
  }
}
