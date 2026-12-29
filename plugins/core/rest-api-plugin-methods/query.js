// @ts-check
/** @import {
 * LifecycleArguments, QueryContext, Resource
 * } from './lifecycle-types.js' */
import { enrichIncludedAttributes } from './enrich-attributes.js'
import { rejectRemovedOptions, rejectReturning, resolveFormat } from '../lib/querying-writing/response-options.js'
import { normalizeRecordAttributes } from '../lib/querying-writing/database-value-normalizers.js'
import { filterResponseFields, getResourceFieldset } from '../lib/querying-writing/field-utils.js'
import { getRequestedComputedFields, validateRequestedFieldsets } from '../lib/querying-writing/knex-field-helpers.js'
import { getEffectiveSortableFields } from '../lib/querying/query-field-sort-helpers.js'
import { transformJsonApiToSimplified } from '../lib/querying-writing/simplified-helpers.js'
import { getRequestContracts, validateRequestContractOrThrow } from '../lib/querying-writing/request-contracts.js'
import { askedNamedTypes, checkNamedTypePermissions, validateRequestedIncludes, filterToOneResponseLinkage, snapshotReadRecord } from './common.js'
import { queryConstraint, readsLockedRows } from '../lib/querying/query-constraint.js'
import { RestApiValidationError } from '../../../lib/rest-api-errors.js'
import { assertBlobReads } from '../lib/querying-writing/blob-fields.js'
import { effectivePageSize } from '../lib/querying/knex-pagination-helpers.js'

/** @param {unknown} value */
const validatePageSizeLimit = value => {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || /** @type {number} */ (value) <= 0) {
    throw new RestApiValidationError('pageSizeLimit must be a positive integer', {
      fields: ['pageSizeLimit'],
      violations: [{ field: 'pageSizeLimit', rule: 'min_value', message: 'pageSizeLimit must be a positive integer' }]
    })
  }
  return /** @type {number} */ (value)
}

/**
 * Read a filtered collection using params.queryParams and the selected format.
 * Preserve authorization and field selection through collection execution.
 * Pagination metadata belongs to the result; this method sends no HTTP request.
 * @param {LifecycleArguments<Resource[]>} args
 */
export default async function queryMethod ({
  params,
  context: callerContext,
  vars,
  helpers,
  scope,
  scopes,
  runHooks,
  hookNames,
  scopeName,
  api
}) {
  callerContext.method = 'query'
  // Nested queries only inherit membership when it is explicitly supplied again.
  callerContext[queryConstraint] = params[queryConstraint]
  // A server caller's page cap for this call; connectors never pass it.
  callerContext.pageSizeLimit = validatePageSizeLimit(params.pageSizeLimit)

  rejectRemovedOptions(params)
  rejectReturning(params, 'query')
  callerContext.format = resolveFormat(params.format, vars.format)
  callerContext.simplified = callerContext.format === 'plain'

  callerContext.schemaInfo = scope.vars.schemaInfo // This is the object variable created by compileSchemas
  // A copy: the defaults below must not land on an object the caller may reuse.
  callerContext.queryParams = { ...params.queryParams }

  callerContext.queryParams.fields = params.queryParams?.fields ?? {}
  if (callerContext.queryParams.include == null) delete callerContext.queryParams.include
  callerContext.queryParams.sort = params.queryParams?.sort ?? []
  callerContext.queryParams.page = params.queryParams?.page ?? {}

  callerContext.transaction = params.transaction
  callerContext.db = callerContext.transaction || api.knex.instance

  callerContext.scopeName = scopeName
  const context = /** @type {QueryContext} */ (callerContext)
  // A caller who may not query learns nothing from the request's validation.
  await scope.checkPermissions({ method: 'query', originalContext: context, stage: 'request' })

  const schemaStructure = context.schemaInfo.schemaInstance.structure
  const schemaRelationships = context.schemaInfo.schemaRelationships

  context.sortableFields = getEffectiveSortableFields(vars)
  if (context.queryParams.sort.length === 0 && vars.defaultSort) {
    context.queryParams.sort = Array.isArray(vars.defaultSort) ? [...vars.defaultSort] : [vars.defaultSort]
  }

  const requestContracts = getRequestContracts({
    scopeName,
    schemaInfo: context.schemaInfo,
    includeDepthLimit: vars.includeDepthLimit,
    sortableFields: context.sortableFields
  })
  const validatedRequest = validateRequestContractOrThrow(
    requestContracts.query,
    { queryParams: context.queryParams },
    'Query parameters are invalid'
  )
  context.queryParams = validatedRequest.queryParams || {}

  await scope.checkPermissions({
    method: 'query',
    originalContext: context,
  })

  await checkNamedTypePermissions(context, scopes, { asked: params[askedNamedTypes] })
  await validateRequestedFieldsets(context, scopes)
  assertBlobReads({ context, scopes, scopeName, rows: effectivePageSize({ page: context.queryParams.page, vars, pageSizeLimit: context.pageSizeLimit }), operation: 'query' })
  validateRequestedIncludes(context, scopes)
  await runHooks('beforeData')
  await runHooks('beforeDataQuery')
  context.record = await helpers.dataQuery({
    scopeName,
    context,
    runHooks
  })

  context.record = normalizeRecordAttributes(context.record, scopes)

  snapshotReadRecord(context, scopes, hookNames, 'query')

  await runHooks('enrichRecord')

  const computedFields = scope.vars.schemaInfo?.computed || {}
  const requestedFields = getResourceFieldset(context.queryParams.fields, scopeName)
  const requestedComputedFields = getRequestedComputedFields(scopeName, requestedFields, computedFields)

  for (const entry of context.record.data) {
    entry.attributes = await scope.enrichAttributes({
      id: entry.id,
      attributes: entry.attributes,
      parentContext: context,
      requestedComputedFields,
      isMainResource: true,
      computedDependencies: context.computedDependencies
    })
  }
  await enrichIncludedAttributes(context, scopes)

  await runHooks('finish')
  await runHooks('finishQuery')
  // Rows read as locked (a many-row write's read-back) have their links checked as locked too.
  await filterToOneResponseLinkage(context, scopes, hookNames, { locked: readsLockedRows(context, scopeName, context.db) })

  // Enrichers and finish hooks run after the database pass and may introduce
  // native values. Reassert the public temporal contract at the return boundary.
  context.record = normalizeRecordAttributes(context.record, scopes, {
    source: 'response'
  })
  filterResponseFields(context.record, context.queryParams.fields)

  if (context.simplified) {
    return transformJsonApiToSimplified(
      { record: context.record },
      { context: { schemaStructure, schemaRelationships, scopes, include: context.queryParams.include } }
    )
  }

  return context.record
}
