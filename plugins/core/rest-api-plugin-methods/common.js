// @ts-check
/** @import {
 * CompletedWriteContext, Field, Identifier, IdentityContext, InputDocument, LifecycleApi,
 * LifecycleArguments, LifecycleContext, LifecycleHelpers, LifecycleResource, LifecycleSchema,
 * LifecycleVars, ProcessingContext, ReadContext, RelationshipContext, Resource, ResourceContext, RunHooks,
 * Schema, WriteContext
 * } from './lifecycle-types.js' */
/** @import { StorageRow } from '../lib/storage/storage-types.js' */
/** @import { RuntimeLogger } from '../../../types/runtime.js' */
import { relationshipOption, requireRelatedResource, unregisteredResource } from '../lib/querying-writing/relationship-declarations.js'
import { initializeResourceVersion, inverseVersionTypes } from '../lib/writing/resource-version.js'
import {
  RestApiIncludeError,
  RestApiResourceError,
  RestApiValidationError
} from '../../../lib/rest-api-errors.js'
import { transformSimplifiedToJsonApi } from '../lib/querying-writing/simplified-helpers.js'
import { normalizeRelationshipIdentifiers } from '../lib/querying-writing/resource-id-normalization.js'
import { rejectRemovedOptions, resolveFormat, resolveReturning } from '../lib/querying-writing/response-options.js'
import {
  getRequestContracts,
  selectWriteInput,
  validateRequestContractOrThrow
} from '../lib/querying-writing/request-contracts.js'
import { normalizeRecordAttributes } from '../lib/querying-writing/database-value-normalizers.js'
import { beginWriteTransaction, commitTransaction, getOperationDiagnosticContext, isTransactionOwner, rollbackAfterError, wrapUnexpectedError } from '../../../lib/error-context.js'
import { filterVisibleIdentifiers, resolveScopeStorageAdapter } from '../lib/querying/include-query-helpers.js'
import { databaseFamily } from '../lib/querying-writing/database-capabilities.js'
import { isSystemContext } from '../../../lib/system-context.js'
import { findRelationshipDefinition } from '../lib/querying-writing/relationship-contracts.js'
import { belongsToFieldsByAlias, polymorphicLinkFields } from '../lib/querying-writing/schema-link-facts.js'
import { getResourceFieldset, parseFieldset } from '../lib/querying-writing/field-utils.js'
import { lockRelationshipTargets, sharedTargetChecks, storedTargetIds, targetKey } from '../lib/writing/relationship-processor.js'
import { queryConstraint } from '../lib/querying/query-constraint.js'
import { failureLogLevel } from '../connectors/lib/transport-http-helpers.js'

// A trusted connector callback, evaluated after normal write validation and authorization.
export const writePrecondition = Symbol('writePrecondition')

/**
 * Clears the operation state a context can carry into a write: the previous
 * call's on a reused context, or the enclosing write's on the copy a nested
 * write (a relationship's child PATCH) receives. A PUT's `isCreate` left over
 * would make a PATCH a create to the hooks that branch on it.
 * @param {LifecycleContext<any, any>} context
 */
export function clearOperationState (context) {
  context.id = undefined
  context.inputRecord = undefined
  context.originalInputAttributes = undefined
  context.minimalRecord = undefined
  context.originalMinimalRecord = undefined
  context.exists = undefined
  context.isCreate = undefined
  context.isUpdate = undefined
}

/**
 * Resolves write input, response options and the managed transaction, and
 * makes the method-level permission check before the input is read.
 * @param {Pick<LifecycleArguments, 'params' | 'vars' | 'scope' | 'scopes' | 'scopeName' | 'api' | 'helpers' | 'runHooks'> & { context: LifecycleContext<Resource | Resource[] | null, unknown> }} options
 */
export async function setupCommonRequest ({ params, context, vars, scope, scopes, scopeName, api, helpers, runHooks }) {
  clearOperationState(context)
  context.schemaInfo = /** @type {LifecycleResource} */ (scopes[scopeName]).vars.schemaInfo
  rejectRemovedOptions(params)
  context.format = resolveFormat(params.format, vars.format)
  context.simplified = context.format === 'plain'
  context.returning = resolveReturning(params.returning, vars.returning)
  context.params = params
  const inputKey = selectWriteInput(params)
  const input = params[inputKey]
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new RestApiValidationError(`${inputKey} must be a record object`, { fields: [inputKey] })
  }

  // A copy: the defaults below must not land on an object the caller may reuse.
  context.queryParams = { ...params.queryParams }
  context.queryParams.fields = context.queryParams.fields ?? {}
  if (context.queryParams.include == null) delete context.queryParams.include

  context.scopeName = scopeName

  await beginWriteTransaction(context, params.transaction, helpers.newTransaction, runHooks)
  context.db = context.transaction || api.knex.instance

  // The method-level decision precedes everything the input or the stored data
  // could answer: normalization, processing hooks (uploads, position locks),
  // validation and relationship-target reads. Only option checks that are the
  // same for every resource come first.
  await scope.checkPermissions({
    method: /** @type {string} */ (context.method),
    originalContext: /** @type {WriteContext} */ (/** @type {unknown} */ (context)),
    stage: 'request'
  })
  context.inputRecord = input

  const schema = context.schemaInfo.schemaInstance
  const schemaStructure = context.schemaInfo.schemaInstance.structure
  const schemaRelationships = context.schemaInfo.schemaRelationships

  // Both input forms enter the same validation and hook pipeline.
  if (inputKey === 'data') {
    context.inputRecord = transformSimplifiedToJsonApi(
      { inputRecord: input },
      { context: { scopeName, schemaStructure, schemaRelationships } }
    )
  }

  const versionState = initializeResourceVersion({ context, expectedVersion: params.expectedVersion, scopeName })
  const preparedContext = /** @type {ProcessingContext} */ (context)
  return { context: preparedContext, schema, schemaStructure, schemaRelationships, versionState }
}

// How each resource's storage words a write failure as the refusal a client receives (a driver's
// duplicate key as a unique violation), keyed by the resource.
const writeFailureRefusals = new WeakMap()

/**
 * Registers how `scope`'s storage words a failed write: `refusal` returns the
 * error the write fails with instead, or the error it was given; `method` names
 * the write as handleWriteMethodError's callers do (POST, DELETE_MANY, ...).
 * @param {object} scope
 * @param {(error: unknown, params: any, method: string) => unknown} refusal
 */
export const setWriteFailureRefusal = (scope, refusal) => { writeFailureRefusals.set(scope, refusal) }

/**
 * Handles error cleanup and logging for write methods (POST, PUT, PATCH)
 *
 * @param {unknown} error - The value that was thrown
 * @param {LifecycleContext} context - The request context
 * @param {string} method - The HTTP method name (POST, PUT, PATCH)
 * @param {string} scopeName - The name of the resource scope
 * @param {RuntimeLogger} log - The logger instance
 * @param {{ scope?: object, params?: unknown }} [write] - The resource and the params of the write
 * @throws {unknown} The failure as the storage words it, after cleanup
 */
export const handleWriteMethodError = async (error, context, method, scopeName, log, { scope, params } = {}) => {
  await rollbackAfterError(error, context, context.transaction)
  const refusal = scope && writeFailureRefusals.get(scope)
  const failure = refusal ? await refusal(error, params, method) : error
  const cleanupErrors = context.cleanupErrors || (context.cleanupErrors = [])

  // The resource, the operation and error codes only: input, error messages and
  // SQL can carry the values being written (payment state, ciphertext).
  /** @param {unknown} value */
  const codeOf = value => {
    const { code, name } = /** @type {{ code?: unknown, name?: unknown }} */ (Object(value))
    return typeof code === 'string' || typeof code === 'number' ? code : typeof name === 'string' ? name : null
  }
  try {
    // A client's refusal is the client's to correct; only what the server failed at is an error.
    await log[failureLogLevel(failure)](`Error in ${method} method`, {
      ...getOperationDiagnosticContext(context, { phase: 'writeFailure', scopeName, method: context.method ?? method.toLowerCase() }),
      code: codeOf(failure),
      cleanupErrors: cleanupErrors.map(({ phase, error }) => ({ phase, code: codeOf(error) }))
    })
  } catch (error) {
    cleanupErrors.push({ phase: 'logging', error })
  }

  throw failure
}

/** @param {LifecycleContext} context */
export const commitOwnedTransaction = async (context) => {
  if (!isTransactionOwner(context)) {
    return
  }

  await commitTransaction(/** @type {import('../../../lib/transaction-types.js').OwnedTransaction} */ (context.transaction), context)
}

/** @param {{ context: RelationshipContext, vars: LifecycleVars, scopeName: string, operation: 'postRelationship' | 'patchRelationship' | 'deleteRelationship', relationshipData: unknown }} options */
export const validateRelationshipRoutePayload = ({
  context,
  vars,
  scopeName,
  operation,
  relationshipData
}) => {
  const contracts = getRequestContracts({
    scopeName,
    schemaInfo: context.schemaInfo,
    includeDepthLimit: vars.includeDepthLimit,
    sortableFields: vars.sortableFields
  })

  const validated = validateRequestContractOrThrow(
    contracts[operation],
    { data: relationshipData },
    `${operation} relationship request body is invalid`
  )

  const record = validateRequestContractOrThrow(
    contracts.patch,
    {
      data: {
        type: scopeName,
        id: context.id,
        relationships: { [context.relationshipName]: { data: validated.data } }
      }
    },
    `${operation} relationship data is invalid`
  )
  return record.data.relationships[context.relationshipName].data
}

/**
 * Requires the registered pivot resource of a many-to-many relationship
 *
 * @param {Record<string, LifecycleResource>} scopes - All available scopes/resources
 * @param {Field} relDef - The relationship definition
 * @param {string} relName - The relationship name
 * @param {string} owner - The resource declaring it
 * @throws {RestApiConfigurationError} If the pivot resource is not registered
 */
export const validatePivotResource = (scopes, relDef, relName, owner) => {
  requireRelatedResource(scopes, /** @type {string} */ (relDef.through), { owner, relName, option: 'through' })
}

/**
 * Gets the appropriate hook suffix based on HTTP method
 *
 * @param {string} method - The HTTP method (e.g., 'post', 'get')
 * @returns {string} The capitalized method name for hook naming
 */
export const getMethodHookSuffix = (method) => {
  return method.charAt(0).toUpperCase() + method.slice(1)
}

/** @param {{ context: WriteContext, belongsToUpdates: StorageRow }} options */
export const validateCompleteReplacePayload = ({
  context,
  belongsToUpdates
}) => {
  const schemaInfo = context.schemaInfo || {}
  const schemaStructure = schemaInfo.schemaStructure || {}
  const idProperty = schemaInfo.idProperty || 'id'
  const originalInputAttributes = context.originalInputAttributes || context.inputRecord?.data?.attributes || {}
  const missingFields = []

  for (const [fieldName, fieldDef] of Object.entries(schemaStructure)) {
    if (!fieldDef) continue
    if (fieldName === idProperty) continue
    // The library owns the lock version: every update advances it, whatever the input says.
    if (fieldName === schemaInfo.lockVersionField) continue
    if (Object.hasOwn(belongsToUpdates, fieldName)) continue
    if (fieldDef.computed === true || fieldDef.virtual === true || fieldDef.retired === true) continue
    if (fieldDef.type === undefined) continue

    if (fieldDef.belongsTo && fieldDef.as) {
      const existingRelationshipData = /** @type {Identifier | null | undefined} */ (context.minimalRecord?.relationships?.[fieldDef.as]?.data)
      if (existingRelationshipData?.id !== undefined && existingRelationshipData?.id !== null) {
        missingFields.push({
          name: fieldDef.as,
          field: `data.relationships.${fieldDef.as}.data.id`,
          message: `PUT requests must explicitly include relationship '${fieldDef.as}' when it already has a value`
        })
      }
      continue
    }

    if (Object.hasOwn(originalInputAttributes, fieldName)) continue

    const existingValue = context.minimalRecord?.attributes?.[fieldName]
    if (existingValue !== undefined && existingValue !== null) {
      missingFields.push({
        name: fieldName,
        field: `data.attributes.${fieldName}`,
        message: `PUT requests must explicitly include attribute '${fieldName}' when it already has a value`
      })
    }
  }

  // A polymorphic belongs-to stores its link in type and id fields, which the
  // stored record shows as the relationship, not as attributes. Input that
  // names those fields as attributes is refused as such later.
  for (const [name, relationship] of Object.entries(schemaInfo.schemaRelationships || {})) {
    const polymorphic = relationship?.belongsToPolymorphic
    if (!polymorphic) continue
    const fields = [polymorphic.typeField, polymorphic.idField]
    if (fields.some(field => Object.hasOwn(belongsToUpdates, field) || Object.hasOwn(originalInputAttributes, field))) continue
    if (context.minimalRecord?.relationships?.[name]?.data) {
      missingFields.push({
        name,
        field: `data.relationships.${name}.data`,
        message: `PUT requests must explicitly include relationship '${name}' when it already has a value`
      })
    }
  }

  if (missingFields.length > 0) {
    const names = missingFields.map(({ name }) => `'${name}'`)
    const listed = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]
    throw new RestApiValidationError(
      `PUT must include ${listed}, which already ${names.length > 1 ? 'have stored values; send them' : 'has a stored value; send it'} (null clears a nullable field) or use PATCH`,
      {
        fields: missingFields.map(({ field }) => field),
        violations: missingFields.map(({ field, message }) => ({
          field,
          rule: 'complete_replacement',
          message
        }))
      }
    )
  }
}

// Why an attribute the schema does not take is refused: output-only (a computed
// field or a query projection), or not the resource's.
/** @param {LifecycleContext} context @param {string} field */
const fieldNotAllowedMessage = (context, field) => {
  const resource = context.scopeName || 'This resource'
  const outputOnly = Object.hasOwn(context.schemaInfo?.computed || {}, field) || Object.hasOwn(context.schemaInfo?.queryFields || {}, field)
  return outputOnly
    ? `'${field}' is computed by ${resource} and cannot be written; leave it out`
    : `${resource} has no attribute '${field}'`
}

/**
 * Validates resource attributes before write operations
 *
 * @param {Object} params - Validation parameters
 * @param {WriteContext} params.context - The request context
 * @param {Schema} params.schema - The resource schema
 * @param {StorageRow} params.belongsToUpdates - BelongsTo relationship updates
 * @param {RunHooks} params.runHooks - Function to run hooks
 * @param {boolean} [params.isPartialValidation] - Whether this is partial validation (for PATCH)
 * @throws {RestApiValidationError} If validation fails
 */
export const validateResourceAttributesBeforeWrite = async ({
  context,
  schema,
  belongsToUpdates,
  runHooks,
  isPartialValidation = false
}) => {
  const hookSuffix = getMethodHookSuffix(context.method)

  await runHooks('beforeSchemaValidate')
  await runHooks(`beforeSchemaValidate${hookSuffix}`)

  // Store original input attributes before validation adds defaults or casts.
  if (!context.originalInputAttributes) {
    context.originalInputAttributes = { ...(context.inputRecord.data.attributes || {}) }
  }

  // The resource id is no attribute: as data.id it passes the resource's id
  // normalizer and is seen by the hooks that run before this validation.
  const inputAttributes = context.inputRecord.data.attributes || {}
  if (Object.hasOwn(inputAttributes, 'id') && inputAttributes.id !== undefined) {
    throw new RestApiValidationError('The resource id cannot be set in attributes', {
      fields: ['data.attributes.id'],
      violations: [{ field: 'data.attributes.id', rule: 'id_in_attributes', message: "The resource id is not an attribute. Use 'data.id' instead." }]
    })
  }

  const schemaStructure = context.schemaInfo.schemaStructure || {}
  const hasLogicalIdField = Object.hasOwn(schemaStructure, 'id')
  const resourceId = context.inputRecord?.data?.id

  // Merge belongsTo updates with attributes for validation
  const attributesToValidate = {
    ...context.inputRecord.data.attributes,
    ...belongsToUpdates,
    ...(hasLogicalIdField && resourceId !== undefined ? { id: resourceId } : {})
  }

  // Physical foreign keys, and the type and id fields behind a polymorphic
  // belongs-to, may enter storage only through relationship planning.
  const polymorphicFields = polymorphicLinkFields(context.schemaInfo.schemaRelationships)
  /** @type {StorageRow} */
  const attributesForValidation = { ...attributesToValidate }
  const foreignKeyViolations = []
  const retiredViolations = []
  for (const [field, value] of Object.entries(attributesToValidate)) {
    const definition = schemaStructure[field]
    if (definition?.retired === true && value !== undefined) {
      retiredViolations.push({
        field: `data.attributes.${field}`,
        rule: 'retired_field',
        message: `Field '${field}' is retired and accepts no new values`
      })
    }
    const relationshipName = definition?.belongsTo && definition.as ? definition.as : polymorphicFields.get(field)
    if (!relationshipName || Object.hasOwn(belongsToUpdates, field)) continue
    delete attributesForValidation[field]
    if (value === undefined) continue
    foreignKeyViolations.push({
      field: `data.attributes.${field}`,
      rule: 'foreign_key_in_attributes',
      message: `Foreign key field '${field}' should not be in attributes. Use 'data.relationships.${relationshipName}' instead.`
    })
  }
  const [firstRetired] = retiredViolations
  if (firstRetired) {
    throw new RestApiValidationError(firstRetired.message, {
      fields: retiredViolations.map(violation => violation.field),
      violations: retiredViolations
    })
  }
  if (foreignKeyViolations.length) {
    throw new RestApiValidationError('Foreign key fields cannot be set directly in attributes', {
      fields: foreignKeyViolations.map(violation => violation.field),
      violations: foreignKeyViolations
    })
  }

  /** @type {'create' | 'patch' | 'replace'} */
  let validationMethod = 'create'
  if (isPartialValidation) validationMethod = 'patch'
  else if (context.method === 'put') validationMethod = 'replace'

  // A placeholder a plugin put in an attribute (a file stored only in beforeDataCall) skips the
  // field's rules while it is still there; the plugin applies them to the final value.
  const skipFields = Object.entries(context.pendingAttributes || {})
    .filter(([field, placeholder]) => attributesForValidation[field] === placeholder)
    .map(([field]) => field)
  const { validatedObject, errors } = await schema[validationMethod](attributesForValidation, { skipFields })

  if (Object.keys(errors).length > 0) {
    const violations = Object.entries(errors).map(([field, error]) => {
      let fieldPath = `data.attributes.${field}`

      if (field === 'id' && hasLogicalIdField) {
        fieldPath = 'data.id'
      }

      const fieldDef = schemaStructure[field]
      if (fieldDef && fieldDef.belongsTo && fieldDef.as) {
        fieldPath = `data.relationships.${fieldDef.as}.data.id`
      }

      return {
        field: fieldPath,
        rule: error.code || 'invalid_value',
        message: error.code === 'FIELD_NOT_ALLOWED' ? fieldNotAllowedMessage(context, field) : error.message
      }
    })

    throw new RestApiValidationError(
      'Schema validation failed for resource attributes',
      {
        fields: violations.map(v => v.field),
        violations
      }
    )
  }

  if (Object.hasOwn(validatedObject, 'id')) {
    context.inputRecord.data.id = validatedObject.id
  }
  const { id: _validatedId, ...validatedAttributes } = validatedObject

  context.inputRecord.data.attributes = validatedAttributes

  await runHooks(`afterSchemaValidate${hookSuffix}`)
  await runHooks('afterSchemaValidate')
}

/**
 * A target a write links to, with the names of the relationships that link it,
 * and where the write first links it (`at`): the relationship, the entry of a
 * to-many linkage and the row of a many-row write.
 * @typedef {Identifier & { relationships?: Set<string>, at?: { relationship: string, entry?: number, row?: number } }} LinkTarget
 */
/**
 * @typedef {object} LinkCheckOptions
 * @property {LifecycleArguments['hasHooks']} [hasHooks] - Without it, each target is read whole and
 *   authorized, as for a target with a permission hook.
 * @property {LifecycleArguments['hookNames']} [hookNames]
 * @property {{ exclusive?: Set<string> }} [lock] - The write stores its to-one links: lock their
 *   targets, FOR UPDATE for the `exclusive` types (parents whose revision the write advances).
 */

/**
 * Validates that the user has access to all resources referenced in relationships
 *
 * @param {ResourceContext} context - The context object containing authentication info
 * @param {InputDocument} inputRecord - The input record containing relationships to validate
 * @param {LifecycleHelpers} helpers - Data helpers including dataGetMinimal
 * @param {LifecycleApi} api - API instance to access resources
 * @param {LinkCheckOptions} [options]
 * @throws {Error} If user doesn't have access to any related resource
 */
export const validateRelationshipAccess = async (context, inputRecord, helpers, api, options) => {
  if (!inputRecord?.data?.relationships) return
  /** @type {Map<string, LinkTarget>} */
  const unique = new Map()
  collectRelationshipTargets(inputRecord, api, unique)
  await validateRelationshipTargets(context, [...unique.values()], helpers, api, options)
}

/**
 * Normalizes a document's relationship identifiers and adds each target to
 * `unique`, with the relationships that link it, so a batch of documents reads
 * every related type once. `row` is the document's row in a many-row write.
 * @param {InputDocument} inputRecord
 * @param {LifecycleApi} api
 * @param {Map<string, LinkTarget>} unique
 * @param {number} [row]
 */
export const collectRelationshipTargets = (inputRecord, api, unique, row) => {
  const relationships = /** @type {NonNullable<InputDocument['data']['relationships']>} */ (inputRecord?.data?.relationships || {})
  for (const [relName, relData] of Object.entries(relationships)) {
    if (!relData?.data) continue

    const normalizedRelationshipData = /** @type {Identifier | Identifier[]} */ (normalizeRelationshipIdentifiers(relData.data, { api, path: `data.relationships.${relName}.data` }))
    relationships[relName] = { ...relData, data: normalizedRelationshipData }

    // Handle both single and array relationships
    const relatedItems = Array.isArray(normalizedRelationshipData)
      ? normalizedRelationshipData
      : [normalizedRelationshipData]

    relatedItems.forEach(({ type, id }, entry) => {
      const key = JSON.stringify([type, id])
      const target = unique.get(key) || {
        type, id, relationships: new Set(), at: { relationship: relName, ...(Array.isArray(normalizedRelationshipData) ? { entry } : {}), ...(row === undefined ? {} : { row }) }
      }
      target.relationships?.add(relName)
      unique.set(key, target)
    })
  }
}

/**
 * A relationship route's body is the linkage itself: a refusal located in the
 * relationship's linkage of the document the route writes points at the body's `data`.
 * @param {unknown} error
 * @param {string} relationshipName
 */
export const atRelationshipRoute = (error, relationshipName) => {
  const details = /** @type {{ path?: unknown } | undefined} */ (/** @type {any} */ (error)?.details)
  const linkage = `data.relationships.${relationshipName}.data`
  if (typeof details?.path === 'string' && (details.path === linkage || details.path.startsWith(`${linkage}.`))) {
    details.path = `data${details.path.slice(linkage.length)}`
  }
  return error
}

/**
 * The refusal of a link to a target that does not exist or the caller cannot
 * see (a hidden target is refused as missing): its details name the
 * relationship that links it and, in a many-row write, the row, and it points
 * at that linkage.
 * @param {LinkTarget} item
 */
const missingLinkTarget = ({ type, id, at }) => new RestApiResourceError(
  `Cannot create relationship to non-existent ${type} with id ${id}`,
  {
    subtype: 'not_found',
    resourceType: type,
    resourceId: id,
    ...(at
      ? {
          relationship: at.relationship,
          index: at.row,
          path: `data${at.row === undefined ? '' : `.${at.row}`}.relationships.${at.relationship}.data${at.entry === undefined ? '' : `.${at.entry}`}`
        }
      : {})
  }
)

/**
 * Checks that every target exists and is visible to the caller, with one
 * scoped read per related type, however many targets there are. The read
 * selects the targets' ids, or their minimal records for a target resource with
 * a `checkPermissions` hook, which then runs for each of its targets.
 *
 * With `lock`, the targets the write links as to-one parents (belongs-to and
 * polymorphic) are locked by that same read. A type that the write also names
 * through another relationship is read without a lock, and its to-one targets
 * are then locked by a second statement, so that the other relationship's own
 * lock is never an upgrade of this one. In a system context, a belongs-to that
 * a declared foreign key protects (linkNeedsNoRead) is not read at all when its
 * type has no permission hook and is not locked for update: the database's
 * foreign key checks its target, and locks it, when the write stores the link.
 * @param {ResourceContext} context
 * @param {LinkTarget[]} targets
 * @param {LifecycleHelpers} helpers
 * @param {LifecycleApi} api
 * @param {LinkCheckOptions} [options]
 */
export const validateRelationshipTargets = async (context, targets, helpers, api, { hasHooks, hookNames, lock } = {}) => {
  const scopes = /** @type {Record<string, LifecycleResource>} */ (api.resources)
  const locks = context.transaction ? lock : undefined
  const exclusive = (/** @type {string} */ type) => Boolean(locks?.exclusive?.has(type))
  const linksToOne = (/** @type {LinkTarget} */ item) => Boolean(context.schemaInfo && item.relationships?.size) &&
    [...(item.relationships || [])].every(name => {
      const definition = findRelationshipDefinition(context.schemaInfo, name)
      return Boolean(definition?.belongsTo || definition?.belongsToPolymorphic)
    })
  const readsRecords = (/** @type {LifecycleResource} */ scope) => !hasHooks || hasHooks('checkPermissions', scope)
  const needsNoRead = (/** @type {LinkTarget} */ item) => {
    const scope = scopes[item.type]
    const names = hookNames
    // Only a system context: another caller's missing target answers not_found, not a foreign key error.
    if (!isSystemContext(context) || !locks || !names || !scope || exclusive(item.type) || readsRecords(scope) || !linksToOne(item)) return false
    return [...(item.relationships || [])].every(relationshipName => linkNeedsNoRead({
      context, scopes, hookNames: names, sourceType: context.scopeName, relationshipName, targetType: item.type
    }))
  }
  // The child writes of one reverse relationship write share one parent: the
  // first checks and locks it, the others reuse that check.
  const checks = sharedTargetChecks(context)
  targets = targets.filter(item => !checks?.visible.has(targetKey(item.type, item.id)) && !needsNoRead(item))
  /** @type {Map<string, [LinkTarget, ...LinkTarget[]]>} */
  const byType = new Map()
  for (const item of targets) {
    const items = byType.get(item.type)
    if (items) items.push(item)
    else byType.set(item.type, [item])
  }
  const lookups = new Map()
  // Types in name order, as lockRelationshipTargets takes their locks.
  for (const [type, items] of [...byType].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) {
    const relatedScope = scopes[type]
    // A relationship whose target type was never registered: named as getRelated names it.
    if (!relatedScope) {
      const relName = [...(items[0].relationships || [])][0]
      const relDef = relName === undefined || !context.schemaInfo ? null : findRelationshipDefinition(context.schemaInfo, relName)
      throw unregisteredResource(type, relDef ? { owner: context.scopeName, relName, option: relationshipOption(relDef) } : {})
    }
    const getContext = {
      ...context,
      id: undefined,
      minimalRecord: undefined,
      schemaInfo: relatedScope.vars.schemaInfo,
      scopeName: type,
      queryParams: {},
      method: 'get',
      isUpdate: false
    }
    const records = readsRecords(relatedScope)
    const lookup = {
      scopeName: type,
      context: getContext,
      /** @param {import('../lib/storage/storage-types.js').QueryFilteringState} filterParams */
      applyQueryFilters: filterParams => relatedScope.applyQueryFilters({
        ...filterParams, schemaInfo: getContext.schemaInfo
      }, getContext),
      filters: {},
      queryPurpose: 'relationship-validation',
      idsOnly: !records,
      lock: locks && items.every(linksToOne) ? { exclusive: exclusive(type), keyShare: true } : undefined
    }
    const found = new Map()
    for (const record of await helpers.dataGetMinimal({ ...lookup, ids: items.map(item => item.id) })) found.set(String(record.id), record)
    lookups.set(type, { relatedScope, lookup, records, found })
  }
  // A database collation can equate IDs with different spellings: a target
  // found under no record as written is another spelling of a found record, or
  // missing. The database matches them per type, one statement per 200 IDs
  // (storedSpellings).
  const respelled = new Map()
  for (const [type, items] of byType) {
    const { found } = lookups.get(type)
    const unmatched = items.filter(item => !found.has(String(item.id)))
    if (!unmatched.length || !found.size) continue
    const stored = await storedTargetIds(api, context.db || api.knex.instance, type, unmatched.map(item => item.id))
    unmatched.forEach((item, position) => respelled.set(item, stored[position] === undefined ? undefined : found.get(stored[position])))
  }
  // In the order given, so the first missing or forbidden target is the one reported.
  for (const item of targets) {
    const { relatedScope, lookup, records, found } = lookups.get(item.type)
    const record = found.get(String(item.id)) || respelled.get(item)
    if (!record) throw missingLinkTarget(item)
    if (records) {
      await relatedScope.checkPermissions({
        method: 'get',
        originalContext: { ...lookup.context, id: item.id, minimalRecord: record }
      })
    }
  }
  const unlocked = locks ? targets.filter(item => linksToOne(item) && !lookups.get(item.type).lookup.lock) : []
  if (unlocked.length) await lockRelationshipTargets(api, context.transaction, unlocked, { exclusive: locks?.exclusive, keyShare: true })
  if (checks) for (const item of targets) checks.visible.add(targetKey(item.type, item.id))
}

/** @param {Pick<LifecycleArguments, 'helpers' | 'scopeName' | 'runHooks'> & { context: IdentityContext }} options */
export const getVisibleRelationshipParent = async ({
  context,
  helpers,
  scopeName,
  runHooks
}) => {
  // Related-route filters belong to the target resource, not its parent.
  return helpers.dataGetMinimal({
    scopeName,
    context,
    runHooks,
    filters: {},
    queryPurpose: 'relationship-parent'
  })
}

/**
 * Replaces validated write attributes with setter results in dependency order.
 * Assigns results only after every setter succeeds; does not complete transactions.
 * @param {WriteContext} context - Write context with inputRecord and schemaInfo
 * @param {LifecycleApi} api - The API instance
 * @param {LifecycleHelpers} helpers - Helper functions
 * @returns {Promise<void>}
 */
export const applyFieldSetters = async (context, api, helpers) => {
  const attributes = context.inputRecord?.data?.attributes
  if (!attributes) return
  const schemaInfo = context.schemaInfo
  const fieldSetters = schemaInfo.fieldSetters || {}
  const sortedSetterFields = schemaInfo.sortedSetterFields || []

  if (sortedSetterFields.length === 0) {
    return
  }

  const transformedAttributes = { ...attributes }

  for (const fieldName of sortedSetterFields) {
    const setterInfo = /** @type {NonNullable<LifecycleSchema['fieldSetters'][string]>} */ (fieldSetters[fieldName])
    const fieldPresent = Object.hasOwn(transformedAttributes, fieldName)
    const hasDependencies = Array.isArray(setterInfo.runSetterAfter) && setterInfo.runSetterAfter.length > 0

    if (!fieldPresent && !hasDependencies) continue

    try {
      const setterContext = {
        attributes: transformedAttributes, // Current state with previous setters applied
        fieldName,
        originalValue: Object.hasOwn(attributes, fieldName) ? attributes[fieldName] : undefined,
        originalAttributes: attributes,
        scopeName: context.scopeName,
        method: context.method,
        api,
        helpers,
        auth: context.auth
      }
      transformedAttributes[fieldName] = await setterInfo.setter(
        fieldPresent ? transformedAttributes[fieldName] : undefined,
        setterContext
      )
    } catch (error) {
      throw wrapUnexpectedError(error, {
        message: `Setter for field '${fieldName}' failed`,
        context: { scopeName: context.scopeName, fieldName, phase: 'setter' }
      })
    }
  }

  context.inputRecord.data.attributes = transformedAttributes
}

// The events whose hooks can see a single patch's or delete's stored row
// (context.minimalRecord, and originalMinimalRecord after the data call).
const STORED_ROW_EVENTS = {
  patch: ['checkPermissions', 'beforeDataCall', 'beforeDataCallPatch', 'afterDataCallPatch', 'afterDataCall', 'finish', 'finishPatch', 'afterCommit', 'afterRollback', 'transport:response'],
  delete: ['checkPermissions', 'beforeDataCall', 'beforeDataCallDelete', 'afterDataCallDelete', 'afterDataCall', 'finish', 'finishDelete', 'afterCommit', 'afterRollback', 'transport:response']
}
// The library's refusal of a write to a shared row, which reads the row's owner
// on a resource with shared owners, outside a system context.
const SHARED_ROW_REFUSALS = new Set(['autofilter-shared-row-patch', 'autofilter-shared-row-delete'])
/**
 * The names of the hooks of `event` that can see a record: those not
 * registered `recordBlind` (as CORS, Socket.IO, and Positioning and file
 * handling on the resources they leave alone, are).
 * @param {(event: string, scope?: LifecycleResource, options?: { seesRecord?: boolean }) => string[]} hookNames
 * @param {string} event
 * @param {LifecycleResource} [scope]
 */
const recordHookNames = (hookNames, event, scope) => hookNames(event, scope, { seesRecord: true })

/**
 * What a single patch or delete reads before its UPDATE or DELETE:
 * - 'row', the stored row's minimal record, when anything uses it: a hook that
 *   can see it, a precondition, a revision, or what the method names in `usesRow`;
 * - otherwise 'none': nothing. The statement carries the caller's scope
 *   (recordScope) and its count tells whether the caller may write the row,
 *   which is missing otherwise, as the read would have answered;
 * - or 'id' on MySQL and MariaDB: the id alone, since their UPDATE and DELETE
 *   lock each row they examine before checking the rest of their WHERE (by id
 *   alone, a row the caller cannot see) and refuse a subquery of their own table.
 * @param {{ context: any, params: any, api: any, scopeName: string, helpers: LifecycleHelpers, hookNames: (event: string) => string[], usesRow?: boolean }} write
 * @returns {'row' | 'id' | 'none'}
 */
export function storedRowRead ({ context, params, api, scopeName, helpers, hookNames, usesRow = false }) {
  const { schemaInfo } = context
  const refusesShared = !isSystemContext(context) && (schemaInfo.autofilter?.filters || []).some((/** @type {any} */ filter) => filter.shared)
  const hooked = STORED_ROW_EVENTS[/** @type {'patch' | 'delete'} */ (context.method)]
    .some(event => recordHookNames(hookNames, event).some(name => refusesShared || !SHARED_ROW_REFUSALS.has(name)))
  if (usesRow || hooked || params[writePrecondition] || schemaInfo.versionField || inverseVersionTypes(api, scopeName, schemaInfo).size ||
    typeof /** @type {any} */ (helpers).dataScopedQuery !== 'function') return 'row'
  return databaseFamily(context.db) === 'mysql' ? 'id' : 'none'
}

/**
 * The caller's scope of the record a single write names, as `{ query }`, a
 * query of its id for the write's statement to carry when it reads nothing
 * first (storedRowRead). (A builder is thenable, so it comes wrapped.) Its
 * filtering hooks run where and as the read's would, for the same purpose, and
 * record the owner the statement repeats.
 * @param {{ context: any, helpers: LifecycleHelpers, scopeName: string, runHooks: RunHooks }} write
 */
export async function recordScope ({ context, helpers, scopeName, runHooks }) {
  const storageAdapter = /** @type {any} */ (helpers).getStorageAdapter(scopeName)
  const tableName = storageAdapter.getTableName()
  const idColumn = `${tableName}.${storageAdapter.getIdColumn()}`
  const { query } = await /** @type {any} */ (helpers).dataScopedQuery({ scopeName, context, runHooks, alias: tableName, purpose: 'single', filters: context.queryParams?.filters })
  return { query: query.where(idColumn, context.id).clearSelect().select(idColumn) }
}

/**
 * Refreshes post-write state and prepares POST/PATCH/PUT responses before commit.
 * Runs finish hooks once and normalizes their result; borrows the write transaction.
 * The refreshed minimalRecord is read only when a later hook can see it.
 * @param {Pick<LifecycleArguments, 'scopeName' | 'api' | 'scopes' | 'runHooks' | 'hookNames' | 'helpers'> & { context: CompletedWriteContext }} options
 */
export async function handleRecordReturnAfterWrite ({ context, scopeName, api, scopes, runHooks, hookNames, helpers }) {
  const hookSuffix = getMethodHookSuffix(context.method)
  if (context.minimalRecord) context.originalMinimalRecord = context.minimalRecord

  // An update holds the record's lock. On MySQL and MariaDB a plain read answers
  // the transaction's first snapshot, and an update that stored the values the row
  // already held leaves a version committed after that snapshot as it is; so after
  // an update both reads below are locking reads, which see the record as stored.
  // A created record is the transaction's own, which a plain read sees.
  const locked = context.method === 'patch' || (context.method === 'put' && !context.isCreate)
  // A full response reads the record again through get; only hooks see the refresh.
  if (['finish', `finish${hookSuffix}`, 'afterCommit', 'afterRollback', 'transport:response'].some(event => recordHookNames(hookNames, event).length)) {
    try {
      context.minimalRecord = await helpers.dataGetMinimal({ scopeName, context, runHooks, locked })
    } catch (error) {
      throw wrapUnexpectedError(error, {
        message: `Failed to refresh record after ${context.method}`,
        context: { scopeName, phase: 'postWriteRead' }
      })
    }
  }

  const returnMode = context.returning
  if (returnMode === 'none') {
    context.responseRecord = undefined
  } else if (returnMode === 'minimal') {
    const identifier = { type: scopeName, id: String(context.id) }
    context.responseRecord = context.simplified ? identifier : { data: identifier }
  } else if (returnMode === 'full') {
    const fullRecord = await /** @type {LifecycleResource} */ (api.resources[scopeName]).get({
      id: context.id,
      queryParams: context.queryParams,
      transaction: context.transaction,
      format: context.format,
      [queryConstraint]: { scopeName, locked }
    }, {
      ...context,
      inputRecord: {
        ...context.inputRecord,
        data: { ...context.inputRecord.data, id: String(context.id) }
      }
    })
    context.responseRecord = fullRecord || undefined
  } else {
    throw new Error(`Invalid returnMode: ${returnMode}`)
  }

  await runHooks('finish')
  await runHooks(`finish${hookSuffix}`)
  if (returnMode === 'none') return undefined

  context.responseRecord = normalizeRecordAttributes(context.responseRecord, scopes, {
    source: 'response',
    simplified: context.simplified,
    resourceType: scopeName,
    fields: returnMode === 'full' ? context.queryParams?.fields : undefined
  })
  // After-commit observers must not mutate the prepared response.
  return structuredClone(context.responseRecord)
}

// The hooks that run after a read's snapshot is taken and can see it: the read's
// own context, or the parentContext of an enrichAttributes wrapper.
const READ_SNAPSHOT_EVENTS = {
  get: ['enrichRecord', 'enrichAttributes', 'enrichRecordWithRelationships', 'finish', 'finishGet', 'transport:response'],
  query: ['enrichRecord', 'enrichAttributes', 'finish', 'finishQuery', 'transport:response']
}

/**
 * Copies a read's records, as stored, to context.originalRecord before
 * enrichment. A deep copy of every row is the largest CPU cost of a read
 * without hooks, so it is taken only when a hook that runs afterwards is
 * registered for the resource or globally, or an enrichAttributes hook for an
 * included resource.
 * @param {ReadContext} context
 * @param {Record<string, LifecycleResource>} scopes
 * @param {LifecycleArguments['hookNames']} hookNames
 * @param {'get' | 'query'} method
 */
export function snapshotReadRecord (context, scopes, hookNames, method) {
  if (!context.record) return
  const includedScopes = new Set((context.record.included || []).map(entry => scopes[entry.type]))
  if (READ_SNAPSHOT_EVENTS[method].some(event => recordHookNames(hookNames, event).length) ||
      [...includedScopes].some(scope => recordHookNames(hookNames, 'enrichAttributes', scope).length)) {
    try {
      context.originalRecord = structuredClone(context.record)
    } catch (error) {
      throw uncopyableReadError(error, context.record)
    }
  }
}

/**
 * Names the first record attribute a read's snapshot cannot copy (a function,
 * symbol or class instance a hook or helper left there), keeping the clone error as cause.
 * @param {unknown} error
 * @param {{ data?: unknown, included?: unknown[] }} record
 */
function uncopyableReadError (error, record) {
  const entries = [...[record.data].flat(), ...(record.included || [])]
  for (const entry of entries) {
    const { type, id, attributes } = /** @type {{ type?: string, id?: string, attributes?: Record<string, unknown> }} */ (entry || {})
    for (const [field, value] of Object.entries(attributes || {})) {
      try { structuredClone(value) } catch {
        return wrapUnexpectedError(error, {
          message: `Failed to copy attribute '${field}' of ${type} record '${id}' before enrichment`,
          context: { scopeName: type, recordId: id, fieldName: field, phase: 'readSnapshot' }
        })
      }
    }
  }
  return wrapUnexpectedError(error, { message: 'Failed to copy the read records before enrichment', context: { phase: 'readSnapshot' } })
}

// The library's own filtering hooks. Without filters, and in a system context on
// a resource without a row policy, none of them restricts a read.
const LIBRARY_FILTERING_HOOKS = new Set(['polymorphicFiltersHook', 'crossTableFiltersHook', 'basicFiltersHook', 'autofilter-scope', 'apply-row-policy'])

/**
 * Whether reading `target` outside a system context can hide one of its rows:
 * it has autofilter owners or a row policy, a filtering hook of the app's own,
 * or a `checkPermissions` hook, which a read of it runs.
 * @param {LifecycleResource | undefined} target
 * @param {{ hookNames: (event: string, scope: LifecycleResource) => string[], hasHooks: (event: string, scope: LifecycleResource) => boolean }} hooks
 */
export function targetReadsNarrow (target, { hookNames, hasHooks }) {
  if (!target) return true
  const targetVars = /** @type {LifecycleVars & { rowPolicy?: unknown, schemaInfo?: { ownershipFields?: string[] } }} */ (target.vars)
  return Boolean(targetVars?.schemaInfo?.ownershipFields?.length || targetVars?.rowPolicy) ||
    hookNames('knexQueryFiltering', target).some(name => !LIBRARY_FILTERING_HOOKS.has(name)) ||
    hasHooks('checkPermissions', target)
}

/**
 * For a write that replaces a many-to-many set: given the targets of a page of
 * stored links the replacement would remove, the ones whose links stay because
 * the caller cannot see them, as deleteRelationship and keepHiddenLinks keep
 * such a link; a link to a visible target, or to one that no longer exists,
 * goes. A page costs one visibility read, and an existence read when it holds a
 * hidden target. Undefined when the caller sees every target (a system
 * context, or reads of the target hide no row): nothing is read. `target` is
 * the relationship's compiled target, which compile-schemas always sets.
 * @param {{ context: any, scopes: Record<string, LifecycleResource>, target: string, hooks: Parameters<typeof targetReadsNarrow>[1] }} replacement
 * @returns {((ids: string[]) => Promise<string[]>) | undefined}
 */
export function hiddenLinkTargets ({ context, scopes, target, hooks }) {
  if (isSystemContext(context) || !targetReadsNarrow(scopes[target], hooks)) return undefined
  return async ids => {
    const identifiers = ids.map(id => ({ type: target, id: String(id) }))
    const visible = new Set(await filterVisibleIdentifiers({ identifiers, scopes, knex: context.db, context }))
    const hidden = identifiers.filter(identifier => !visible.has(identifier))
    if (!hidden.length) return []
    return (await filterVisibleIdentifiers({ identifiers: hidden, scopes, knex: context.db, context, scoped: false })).map((/** @type {Identifier} */ { id }) => id)
  }
}

/**
 * Whether the declarations of a table resource say a foreign key references `target`'s id from `column`.
 * @param {LifecycleSchema & { foreignKeys?: any[] }} schemaInfo
 * @param {string} field
 * @param {string} column
 * @param {{ tableName: string }} target
 * @param {string} targetIdColumn
 */
function foreignKeyProtects (schemaInfo, field, column, target, targetIdColumn) {
  const references = /** @type {{ table?: string, column?: string } | undefined} */ (schemaInfo.schemaStructure?.[field]?.references)
  if (references && references.table === target.tableName && (references.column || 'id') === targetIdColumn) return true
  const columnOf = (/** @type {string} */ name) => name === 'id' ? schemaInfo.storageInfo?.idColumn : schemaInfo.storageInfo?.fields?.[name]?.column || name
  return (schemaInfo.foreignKeys || []).some((/** @type {any} */ foreignKey) => {
    const referencedColumns = [foreignKey.referencedColumns || foreignKey.references?.columns || foreignKey.references?.column || 'id'].flat()
    return foreignKey.columns?.length === 1 && columnOf(foreignKey.columns[0]) === column &&
      (foreignKey.referencedTableName || foreignKey.table || foreignKey.references?.table) === target.tableName &&
      referencedColumns.length === 1 && referencedColumns[0] === targetIdColumn
  })
}

/**
 * Whether a to-one link needs no visibility read: to a table resource that
 * narrows nothing for this context (no row policy, no filtering hook of the
 * app's own, and no ownership predicate: a system context, or a table with no
 * autofilter owners), a declared foreign key keeps the link from pointing at a
 * missing row, and the context sees every other. The read would answer every
 * linked id, so leaving it out changes no answer (a write leaves out its link
 * checks only in a system context: see validateRelationshipTargets). SQLite
 * enforces foreign keys only on connections that turn them on, so there the
 * link is always read.
 * @param {{ context: ResourceContext, scopes: Record<string, LifecycleResource>, hookNames: (event: string, scope: LifecycleResource) => string[], sourceType: string, relationshipName: string, targetType: string }} link
 */
function linkNeedsNoRead ({ context, scopes, hookNames, sourceType, relationshipName, targetType }) {
  const target = scopes[targetType]
  const targetVars = /** @type {LifecycleVars & { rowPolicy?: unknown, schemaInfo?: { autofilter?: { filters?: unknown[] } } }} */ (target?.vars)
  const owned = (targetVars?.schemaInfo?.autofilter?.filters?.length ?? 0) > 0
  if (!target || targetVars?.rowPolicy || (owned && !isSystemContext(context)) || databaseFamily(context.db) === 'sqlite') return false
  if (hookNames('knexQueryFiltering', target).some(name => !LIBRARY_FILTERING_HOOKS.has(name))) return false
  const sourceAdapter = resolveScopeStorageAdapter(scopes, sourceType, context.db)
  const targetAdapter = resolveScopeStorageAdapter(scopes, targetType, context.db)
  if (!sourceAdapter || !targetAdapter || sourceAdapter.isCanonical() || targetAdapter.isCanonical()) return false
  const schemaInfo = scopes[sourceType]?.vars.schemaInfo
  if (!schemaInfo?.schemaStructure) return false
  const link = belongsToFieldsByAlias(schemaInfo.schemaStructure).get(relationshipName)
  const field = link?.belongsTo === targetType ? link.fieldName : undefined
  return field !== undefined && foreignKeyProtects(schemaInfo, field, sourceAdapter.translateColumn(field), { tableName: targetAdapter.getTableName() }, targetAdapter.getIdColumn())
}

/**
 * Sets to null the to-one links of the response whose target the caller cannot
 * see or that no longer exists, with one read per linked type.
 * `locked`: the records were read by a lock read, which sees the latest rows
 * whatever snapshot the transaction's plain reads keep, so their targets are
 * read with a lock too (see filterVisibleIdentifiers): a plain read on MySQL
 * and MariaDB under REPEATABLE READ would miss a target committed after the
 * transaction's first plain read and answer the locked row's link as null.
 * @param {ResourceContext} context
 * @param {Record<string, LifecycleResource>} scopes
 * @param {(event: string, scope: LifecycleResource) => string[]} hookNames
 * @param {{ locked?: boolean }} [options]
 */
export const filterToOneResponseLinkage = async (context, scopes, hookNames, { locked = false } = {}) => {
  const document = context.record
  const resources = [document?.data, document?.included].flat().filter(resource => resource != null)
  const linkages = []
  // Both answers depend on the type and link alone, never on the row: found once per response.
  /** @type {Map<string, string[] | readonly string[] | null>} */
  const fieldsets = new Map()
  /** @type {Map<string, boolean>} */
  const unreadLinks = new Map()
  for (const resource of resources) {
    const schemaInfo = scopes[resource.type]?.vars?.schemaInfo
    if (!schemaInfo) continue
    let requestedFields = fieldsets.get(resource.type)
    if (requestedFields === undefined) {
      requestedFields = parseFieldset(getResourceFieldset(context.queryParams?.fields, resource.type))
      fieldsets.set(resource.type, requestedFields)
    }
    for (const [name, relationship] of Object.entries(resource.relationships || {})) {
      if (requestedFields !== null && !requestedFields.includes(name)) continue
      const definition = findRelationshipDefinition(schemaInfo, name)
      if (!(definition?.belongsTo || definition?.belongsToPolymorphic) || !relationship.data) continue
      if (definition.belongsTo) {
        const targetType = /** @type {Identifier} */ (relationship.data).type
        const linkKey = `${resource.type}\0${name}\0${targetType}`
        let unread = unreadLinks.get(linkKey)
        if (unread === undefined) {
          unread = linkNeedsNoRead({ context, scopes, hookNames, sourceType: resource.type, relationshipName: name, targetType })
          unreadLinks.set(linkKey, unread)
        }
        if (unread) continue
      }
      linkages.push(relationship)
    }
  }
  // A target the response already includes is no secret, so it needs no read.
  const key = (/** @type {Identifier} */ { type, id }) => `${type}:${id}`
  const included = new Set((document?.included || []).map(key))
  // The links collected above are to-one links with a target.
  const unchecked = linkages.filter(relationship => !included.has(key(/** @type {Identifier} */ (relationship.data))))
  if (unchecked.length === 0) return
  const visible = new Set(await filterVisibleIdentifiers({
    identifiers: unchecked.map(relationship => relationship.data), scopes, knex: context.db, context, locked
  }))
  for (const relationship of unchecked) {
    if (!visible.has(relationship.data)) relationship.data = null
  }
}

/**
 * A read shows a link whose target its reader cannot see as null (above), so a
 * reader that writes the record back sends that null for a link it never saw.
 * The write keeps such a link: a belongs-to that `updates` sets to null, whose
 * stored target exists but is hidden from the writer, is dropped from
 * `updates` and from the input, and stays as stored. A link to
 * a visible target, or to one that no longer exists, is cleared as asked.
 * `locked`: the stored records were read as locked, so their targets are too.
 * @param {{ context: ResourceContext, scopes: Record<string, LifecycleResource>, schemaInfo: any, rows: Array<{ updates: Record<string, unknown>, stored: any, inputRecord?: any }>, locked?: boolean }} request
 */
export const keepHiddenLinks = async ({ context, scopes, schemaInfo, rows, locked = false }) => {
  const links = [
    ...Object.entries(schemaInfo.schemaStructure)
      .filter(([, field]) => field.belongsTo && field.as)
      .map(([name, field]) => ({ name: field.as, fields: [name] })),
    ...Object.entries(schemaInfo.schemaRelationships || {})
      .filter(([, relationship]) => relationship.belongsToPolymorphic)
      .map(([name, { belongsToPolymorphic: { typeField, idField } }]) => ({ name, fields: [typeField, idField] }))
  ]
  const cleared = []
  for (const row of rows) {
    for (const link of links) {
      const data = row.stored?.relationships?.[link.name]?.data
      if (data && link.fields.every(field => Object.hasOwn(row.updates, field) && row.updates[field] === null)) cleared.push({ row, link, data })
    }
  }
  if (!cleared.length) return
  const visible = new Set(await filterVisibleIdentifiers({ identifiers: cleared.map(entry => entry.data), scopes, knex: context.db, context, locked }))
  const hidden = cleared.filter(entry => !visible.has(entry.data))
  if (!hidden.length) return
  const existing = new Set(await filterVisibleIdentifiers({ identifiers: hidden.map(entry => entry.data), scopes, knex: context.db, context, scoped: false, locked }))
  for (const { row, link, data } of hidden) {
    if (!existing.has(data)) continue
    for (const field of link.fields) {
      delete row.updates[field]
      // Validation has merged the belongs-to updates into the input attributes.
      delete row.inputRecord?.data?.attributes?.[field]
    }
    delete row.inputRecord?.data?.relationships?.[link.name]
  }
}

/** @param {Record<string, LifecycleResource>} scopes @param {string} type */
const registeredType = (scopes, type) => Boolean(Object.hasOwn(scopes, type) && scopes[type]?.vars?.schemaInfo)

/**
 * The registered resource types a relationship named `name` links to.
 * @param {any} relationship @param {string} name @param {Record<string, LifecycleResource>} scopes
 * @returns {string[]}
 */
export const relationshipTargetTypes = (relationship, name, scopes) =>
  (relationship.belongsToPolymorphic?.types ||
    [relationship.belongsTo || relationship.target || (relationship.type === 'manyToMany' ? name : undefined)])
    .filter((/** @type {string | undefined} */ type) => type !== undefined && registeredType(scopes, type))

/** @param {ResourceContext} context @param {Record<string, LifecycleResource>} scopes @param {string[]} [resourceTypes] */
export const validateRequestedIncludes = (context, scopes, resourceTypes = [context.scopeName]) => {
  const paths = context.queryParams?.include || []
  if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string')) {
    const message = 'include must be a list of relationship paths'
    throw new RestApiValidationError(message, {
      fields: ['queryParams.include'], violations: [{ field: 'queryParams.include', rule: 'include_paths', message }]
    })
  }
  for (const path of paths) {
    let candidates = new Set(resourceTypes)
    for (const name of path.split('.')) {
      const targets = new Set()
      // A declared relationship whose one target was never registered: the server's declaration is at fault.
      let unregistered
      for (const resourceType of candidates) {
        if (!registeredType(scopes, resourceType)) continue
        const relationship = findRelationshipDefinition(/** @type {LifecycleResource} */ (scopes[resourceType]).vars.schemaInfo, name)
        if (!relationship) continue
        const types = relationshipTargetTypes(relationship, name, scopes)
        for (const type of types) targets.add(type)
        if (!types.length && !relationship.belongsToPolymorphic) {
          const target = relationship.belongsTo || relationship.target || name
          unregistered ??= unregisteredResource(target, { owner: resourceType, relName: name, option: relationshipOption(relationship) })
        }
      }
      if (targets.size === 0) throw unregistered ?? new RestApiIncludeError({ path, resourceType: context.scopeName })
      // A polymorphic path may apply to a subset of the declared target types.
      candidates = targets
    }
  }
}

/**
 * The types a read's named-type permission asks already covered, passed in the
 * params of the reads it makes for the same request (getRelated's target read,
 * queryAll's pages), so each type is asked once per request.
 */
export const askedNamedTypes = Symbol('askedNamedTypes')

/**
 * Asks the query permission (stage 'request') of each other resource type the
 * request's sparse fieldsets and include paths name, before their validation
 * answers, so a caller who may not query a type learns none of its field or
 * relationship names. An include path is walked a step at a time, and a type
 * is asked before a name is looked up in it; the types a path ends at are read
 * by the include, which asks them then. Each type is asked once and nothing is
 * read. Unregistered types and unknown names are left to validation.
 * @param {ResourceContext} context
 * @param {Record<string, LifecycleResource>} scopes
 * @param {{ resourceTypes?: string[], asked?: Iterable<string> }} [options] `resourceTypes`: where include paths start
 * @returns {Promise<Set<string>>} The types asked, with the read's own and those already asked
 */
export const checkNamedTypePermissions = async (context, scopes, { resourceTypes = [context.scopeName], asked = [] } = {}) => {
  const done = new Set([context.scopeName, ...asked])
  const ask = async (/** @type {string} */ type) => {
    if (done.has(type)) return
    done.add(type)
    const scope = /** @type {LifecycleResource} */ (scopes[type])
    await scope.checkPermissions({
      method: 'query',
      originalContext: { ...context, method: 'query', scopeName: type, schemaInfo: scope.vars.schemaInfo, id: undefined, queryParams: {} },
      stage: 'request'
    })
  }
  for (const type of Object.keys(context.queryParams?.fields || {})) if (registeredType(scopes, type)) await ask(type)
  const paths = context.queryParams?.include
  for (const path of Array.isArray(paths) ? paths : []) {
    if (typeof path !== 'string') continue
    let candidates = new Set(resourceTypes)
    for (const name of path.split('.')) {
      const targets = new Set()
      for (const type of candidates) {
        if (!registeredType(scopes, type)) continue
        await ask(type)
        const relationship = findRelationshipDefinition(/** @type {LifecycleResource} */ (scopes[type]).vars.schemaInfo, name)
        if (relationship) for (const target of relationshipTargetTypes(relationship, name, scopes)) targets.add(target)
      }
      candidates = targets
    }
  }
  return done
}
