// @ts-check
/** @import {
 * IdentityContext, LifecycleArguments, ReadContext, Resource
 * } from './lifecycle-types.js' */
import { enrichIncludedAttributes } from './enrich-attributes.js'
import { rejectRemovedOptions, resolveFormat } from '../lib/querying-writing/response-options.js'
import { RestApiResourceError } from '../../../lib/rest-api-errors.js'
import { normalizeRecordAttributes } from '../lib/querying-writing/database-value-normalizers.js'
import { filterResponseFields, getResourceFieldset } from '../lib/querying-writing/field-utils.js'
import { getRequestedComputedFields, validateRequestedFieldsets } from '../lib/querying-writing/knex-field-helpers.js'
import { transformJsonApiToSimplified } from '../lib/querying-writing/simplified-helpers.js'
import { getRequestContracts, validateRequestContractOrThrow } from '../lib/querying-writing/request-contracts.js'
import { requireExistingResourceId } from '../lib/querying-writing/resource-id-normalization.js'
import { askedNamedTypes, checkNamedTypePermissions, validateRequestedIncludes, filterToOneResponseLinkage, snapshotReadRecord } from './common.js'
import { assertBlobReads } from '../lib/querying-writing/blob-fields.js'
import { linkageOf, queryConstraint, readsLockedRows } from '../lib/querying/query-constraint.js'

/**
 * Read one resource using params.id and params.queryParams. Missing resources
 * reject; the final resource uses the selected plain or JSON:API representation.
 * @param {LifecycleArguments<Resource>} args
 */
export default async function getMethod ({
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
  api
}) {
  callerContext.method = 'get'

  rejectRemovedOptions(params)
  callerContext.format = resolveFormat(params.format, vars.format)
  callerContext.simplified = callerContext.format === 'plain'

  callerContext.schemaInfo = scope.vars.schemaInfo
  const rawQueryParams = params.queryParams || {}
  callerContext.queryParams = {
    fields: rawQueryParams?.fields ?? {},
    ...(rawQueryParams.include == null ? {} : { include: rawQueryParams.include })
  }

  callerContext.transaction = params.transaction
  callerContext.db = callerContext.transaction || api.knex.instance
  // A write's read-back names the record its transaction has locked (`locked`),
  // so the record is read as the transaction's locking reads see it.
  callerContext[queryConstraint] = params[queryConstraint]
  callerContext[linkageOf] = params[linkageOf]

  callerContext.scopeName = scopeName
  const context = /** @type {ReadContext<Resource>} */ (callerContext)
  // Before the id is checked or read, so a refused caller cannot tell a hidden
  // or missing id from a visible one.
  await scope.checkPermissions({ method: 'get', originalContext: context, stage: 'request' })

  const schemaStructure = context.schemaInfo.schemaInstance.structure
  const schemaRelationships = context.schemaInfo.schemaRelationships

  const requestContracts = getRequestContracts({
    scopeName,
    schemaInfo: context.schemaInfo,
    includeDepthLimit: vars.includeDepthLimit,
    sortableFields: vars.sortableFields
  })
  const normalizedId = requireExistingResourceId(params.id, {
    scopeOptions,
    vars,
    scopeName
  })
  const validatedRequest = validateRequestContractOrThrow(
    requestContracts.get,
    {
      id: normalizedId,
      queryParams: context.queryParams
    },
    'GET request parameters are invalid'
  )

  context.id = validatedRequest.id
  context.queryParams = validatedRequest.queryParams || {}
  // Before any read, so a type the caller may not query is refused whether or not the row exists.
  await checkNamedTypePermissions(context, scopes, { asked: params[askedNamedTypes] })

  const identityContext = /** @type {IdentityContext} */ (context)
  const locked = readsLockedRows(context, scopeName, context.db)

  const notFound = () => new RestApiResourceError('Resource not found', {
    subtype: 'not_found',
    resourceType: scopeName,
    resourceId: context.id
  })

  // The minimal record serves the permission checks and the hooks before the
  // data call. A resource without them reads once: the scoped full read also
  // answers whether the row exists. Any permission hook keeps both reads.
  const readOnce = ['checkPermissions', 'checkDataPermissions', 'checkDataPermissionsGet', 'beforeData', 'beforeDataGet'].some(event => hasHooks(event))
    ? undefined
    : helpers.dataGetScoped

  if (readOnce) {
    try {
      await validateRequestedFieldsets(context, scopes)
      validateRequestedIncludes(context, scopes)
      assertBlobReads({ context, scopes, scopeName, rows: 1, operation: 'get' })
    } catch (error) {
      // A missing row answers 404 before a bad fieldset, as with two reads.
      if (!(await helpers.dataGetMinimal({ scopeName, context: identityContext, runHooks, locked }))) throw notFound()
      throw error
    }
    context.record = await readOnce({ scopeName, context: identityContext, runHooks })
  } else {
    // Fetch minimal record for authorization checks
    const minimalRecord = await helpers.dataGetMinimal({
      scopeName,
      context: identityContext,
      runHooks,
      locked
    })
    if (!minimalRecord) throw notFound()

    context.minimalRecord = minimalRecord

    await scope.checkPermissions({
      method: 'get',
      originalContext: context,
    })

    await validateRequestedFieldsets(context, scopes)
    validateRequestedIncludes(context, scopes)
    assertBlobReads({ context, scopes, scopeName, rows: 1, operation: 'get' })
    await runHooks('beforeData')
    await runHooks('beforeDataGet')

    context.record = await helpers.dataGet({
      scopeName,
      context: identityContext,
      runHooks
    })
  }

  if (!context.record || !context.record.data) throw notFound()

  context.record = normalizeRecordAttributes(context.record, scopes)

  await runHooks('checkDataPermissions')
  await runHooks('checkDataPermissionsGet')

  snapshotReadRecord(context, scopes, hookNames, 'get')

  await runHooks('enrichRecord')

  const computedFields = scope.vars.schemaInfo?.computed || {}
  const requestedFields = getResourceFieldset(context.queryParams.fields, scopeName)
  const requestedComputedFields = getRequestedComputedFields(scopeName, requestedFields, computedFields)

  context.record.data.attributes = await scope.enrichAttributes({
    id: context.record.data.id,
    attributes: context.record.data.attributes,
    parentContext: context,
    requestedComputedFields,
    isMainResource: true,
    computedDependencies: context.computedDependencies
  })

  await enrichIncludedAttributes(context, scopes)

  await runHooks('enrichRecordWithRelationships')

  await runHooks('finish')
  await runHooks('finishGet')
  // A record read as locked has its links checked as locked too.
  await filterToOneResponseLinkage(context, scopes, hookNames, { locked })

  // Enrichers and finish hooks run after the database pass and may introduce
  // native values. Reassert the public temporal contract at the return boundary.
  context.record = normalizeRecordAttributes(context.record, scopes, {
    source: 'response'
  })
  filterResponseFields(context.record, context.queryParams.fields)

  context.schemaInfo = scope.vars.schemaInfo

  if (context.simplified) {
    return transformJsonApiToSimplified(
      { record: context.record },
      { context: { schemaStructure, schemaRelationships, scopes, include: context.queryParams.include } }
    )
  }

  return context.record
}
