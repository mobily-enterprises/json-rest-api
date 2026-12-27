// @ts-check
/** @import {
 * CompletedWriteContext, LifecycleArguments, PivotField
 * } from './lifecycle-types.js' */
import { applyResourceVersion, captureInverseVersions, inverseVersionTypes, invalidateInverseVersions } from '../lib/writing/resource-version.js'
import { RestApiResourceError } from '../../../lib/rest-api-errors.js'
import { lockRelationshipParent, processRelationships } from '../lib/writing/relationship-processor.js'
import { updateReverseRelationship } from '../lib/writing/reverse-relationship-manipulations.js'
import { updateManyToManyRelationship, createPivotRecords } from '../lib/writing/many-to-many-manipulations.js'
import { ERROR_SUBTYPES } from '../lib/querying-writing/knex-constants.js'
import { validateUpdateRequest } from '../lib/querying-writing/request-contracts.js'
import {
  setupCommonRequest,
  writePrecondition,
  validateCompleteReplacePayload,
  validateResourceAttributesBeforeWrite,
  validateRelationshipAccess,
  applyFieldSetters,
  validatePivotResource,
  handleRecordReturnAfterWrite,
  handleWriteMethodError,
  commitOwnedTransaction,
  keepHiddenLinks,
  hiddenLinkTargets
} from './common.js'

/**
 * Create or replace a resource at the selected ID. Replacement requires existing
 * stored values to be explicitly represented; relationship collections follow
 * replacement semantics when a relationships object is supplied. This operation
 * links existing related resources rather than creating an included graph.
 * @param {LifecycleArguments} args
 */
export default async function putMethod ({
  params,
  context: callerContext,
  vars,
  helpers,
  scope,
  scopes,
  runHooks,
  hasHooks,
  hookNames,
  scopeOptions,
  scopeName,
  api,
  log
}) {
  callerContext.method = 'put'

  try {
    const { schema, schemaStructure, schemaRelationships, versionState, context: preparedContext } = await setupCommonRequest({
      params,
      context: callerContext,
      vars,
      scope,
      scopes,
      scopeName,
      api,
      helpers,
      runHooks
    })
    await runHooks('beforeProcessing')
    await runHooks('beforeProcessingPut')

    validateUpdateRequest({ method: 'put', params, context: preparedContext, vars, scopeOptions, scopeName })
    const context = /** @type {CompletedWriteContext} */ (preparedContext)

    // By id alone, so a row the caller cannot see is an update the scoped read
    // below refuses as not found, never a create at its id. That second read
    // comes after the targets are checked and feeds the record-stage permission.
    context.exists = await helpers.dataExists({
      scopeName,
      context
    })

    context.isCreate = !context.exists
    context.isUpdate = context.exists

    // A PUT that creates needs the create permission too, decided before the
    // targets are read and the attributes validated.
    if (context.isCreate) await scope.checkPermissions({ method: 'post', originalContext: context, stage: 'request' })

    // Checks and locks the targets; a parent whose revision this write advances
    // is updated, not just referenced.
    await validateRelationshipAccess(context, context.inputRecord, helpers, api, {
      hasHooks, hookNames, lock: { exclusive: inverseVersionTypes(api, scopeName, context.schemaInfo) }
    })

    const { belongsToUpdates, manyToManyRelationships, reverseRelationships } = processRelationships(
      scope,
      { context }
    )

    // Fetch minimal record for authorization checks (only for updates)
    if (context.isUpdate) {
      const minimalRecord = await helpers.dataGetMinimal({
        scopeName,
        context,
        runHooks
      })

      if (!minimalRecord) {
        throw new RestApiResourceError(
          `Resource not found: ${scopeName}/${context.id}`,
          { subtype: ERROR_SUBTYPES.NOT_FOUND }
        )
      }

      context.minimalRecord = minimalRecord
    }

    validateCompleteReplacePayload({
      context,
      belongsToUpdates
    })

    await validateResourceAttributesBeforeWrite({
      context,
      schema,
      belongsToUpdates,
      runHooks
    })

    // Supplying relationships makes PUT clear omitted linkage; omitting the object preserves it.
    if (context.inputRecord.data.relationships !== undefined) {
      const provided = new Set(Object.keys(context.inputRecord.data.relationships))
      for (const [relName, relDef] of Object.entries(schemaRelationships)) {
        if (provided.has(relName)) continue
        if (relDef.type === 'hasOne' || relDef.type === 'hasMany') {
          reverseRelationships.push({ relName, relDef, relData: relDef.type === 'hasOne' ? null : [] })
        } else if (relDef.type === 'manyToMany') {
          manyToManyRelationships.push({
            relName,
            relDef: /** @type {PivotField} */ ({
              target: relDef.target, through: relDef.through, foreignKey: relDef.foreignKey, otherKey: relDef.otherKey
            }),
            relData: []
          })
        }
      }
      for (const [field, definition] of Object.entries(schemaStructure)) {
        if (definition.belongsTo && definition.as && !provided.has(definition.as)) {
          belongsToUpdates[field] = null
        }
      }
    }
    if (context.isUpdate) {
      await keepHiddenLinks({ context, scopes, schemaInfo: context.schemaInfo, rows: [{ updates: belongsToUpdates, stored: context.minimalRecord, inputRecord: context.inputRecord }] })
    }

    // Merge belongsTo updates with attributes
    if (Object.keys(belongsToUpdates).length > 0) {
      context.inputRecord.data.attributes = {
        ...context.inputRecord.data.attributes,
        ...belongsToUpdates
      }
    }

    await scope.checkPermissions({
      method: 'put',
      originalContext: context,
    })
    if (context.isCreate) await scope.checkPermissions({ method: 'post', originalContext: context })

    await params[writePrecondition]?.()

    await runHooks('beforeDataCall')
    await runHooks('beforeDataCallPut')

    if (!context.isCreate && (manyToManyRelationships.length || reverseRelationships.length)) {
      await lockRelationshipParent({ context, helpers, scopeName })
    }

    await applyFieldSetters(context, api, helpers)
    const inverseVersions = await captureInverseVersions({ api, helpers, context, scopeName, isCreate: context.isCreate })
    await applyResourceVersion({ state: versionState, context, helpers, scopeName, isCreate: context.isCreate })

    const putContext = /** @type {CompletedWriteContext & { isCreate: boolean }} */ (context)

    await helpers.dataPut({
      scopeName,
      context: putContext
    })
    await invalidateInverseVersions({ state: inverseVersions, context, helpers, api })

    await runHooks('afterDataCallPut')
    await runHooks('afterDataCall')

    // Process many-to-many relationships after main record update/creation
    for (const { relName, relDef, relData } of manyToManyRelationships) {
      // A replacement leaves the links to targets the caller cannot see.
      const hiddenTargets = context.isUpdate ? hiddenLinkTargets({ context, scopes, target: /** @type {string} */ (relDef.target), hooks: { hookNames, hasHooks } }) : undefined
      if (relDef?.through && api.anyapi?.links?.syncMany) {
        await api.anyapi.links.syncMany({
          context,
          scopeName,
          relName,
          relDef,
          relData,
          isUpdate: context.isUpdate,
          hiddenTargets,
        })
        continue
      }

      await validatePivotResource(scopes, relDef, relName)

      if (context.isUpdate) {
        await updateManyToManyRelationship(null, {
          api,
          context: {
            ...context,
            resourceId: context.id,
            relDef,
            relData,
            transaction: context.transaction
          },
          hiddenTargets
        })
      } else if (relData.length > 0) {
        await createPivotRecords(api, context.id, relDef, relData, context.transaction)
      }
    }

    for (const { relDef, relData } of reverseRelationships) {
      await updateReverseRelationship({ api, helpers, context, scopeName, relDef, relData })
    }

    const response = await handleRecordReturnAfterWrite({
      context,
      scopeName,
      api,
      scopes,
      runHooks,
      hookNames,
      helpers
    })

    await commitOwnedTransaction(context)

    return response
  } catch (error) {
    await handleWriteMethodError(error, callerContext, 'PUT', scopeName, log)
  }
}
