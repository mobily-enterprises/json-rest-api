// @ts-check
/** @import {
 * EnrichmentArguments, Field, LifecycleContext, LifecycleResource, LifecycleSchema
 * } from './lifecycle-types.js' */
import { filterHiddenFields, getResourceFieldset, parseFieldset } from '../lib/querying-writing/field-utils.js'
import { wrapUnexpectedError } from '../../../lib/error-context.js'
import { getFieldDependencyClosure } from '../lib/querying-writing/schema-helpers.js'
import { getRequestedComputedFields } from '../lib/querying-writing/knex-field-helpers.js'

/**
 * What a read's enrichment of one resource type needs that its rows share: the
 * requested fieldset, the computed and virtual fields it selects, and the
 * computed fields to run for a row's attribute names. Built once per request
 * (parent context) and type, so a page of rows walks the schema once.
 * @typedef {{
 *   schemaInfo: Partial<LifecycleSchema>,
 *   fieldset: unknown,
 *   requestedComputedNames: string[] | null,
 *   requestedFields: string[] | readonly string[] | null,
 *   allowed: Set<string> | null,
 *   selectedComputedFields: string[],
 *   selectedVirtualFields: string[],
 *   virtualFields: string[],
 *   rowKeys: string[] | null,
 *   neededFields: Set<string> | null,
 *   fieldsToCompute: string[]
 * }} EnrichmentPlan
 */
/** @type {WeakMap<object, Map<string, EnrichmentPlan>>} */
const enrichmentPlans = new WeakMap()

/** A copy of a list of names, so a later change to the list is seen. @param {unknown} list */
const namesOf = list => Array.isArray(list) ? [...list] : list

/** Whether `list` holds what `known` held when the plan was built. @param {unknown} known @param {unknown} list */
function sameNames (known, list) {
  if (!Array.isArray(list) || !Array.isArray(known)) return known === list
  return known.length === list.length && known.every((name, index) => name === list[index])
}

/**
 * @param {unknown} parentContext
 * @param {string} scopeName
 * @param {Partial<LifecycleSchema>} schemaInfo
 * @param {string[] | undefined} requestedComputedFields
 * @returns {EnrichmentPlan}
 */
function enrichmentPlan (parentContext, scopeName, schemaInfo, requestedComputedFields) {
  const resourceFieldset = getResourceFieldset(/** @type {any} */ (parentContext)?.queryParams?.fields, scopeName)
  const byScope = parentContext && typeof parentContext === 'object' ? enrichmentPlans.get(parentContext) : undefined
  const known = byScope?.get(scopeName)
  // A hook may change the request's fieldsets, the lists it was handed or the published schema between rows:
  // the plan follows them.
  if (known && known.schemaInfo === schemaInfo && sameNames(known.fieldset, resourceFieldset) &&
      sameNames(known.requestedComputedNames ?? undefined, requestedComputedFields)) return known

  const schemaStructure = schemaInfo.schemaStructure || {}
  const fieldset = namesOf(resourceFieldset)
  const requestedFields = parseFieldset(/** @type {any} */ (fieldset))
  const requestedComputedNames = requestedComputedFields === undefined ? null : [...requestedComputedFields]
  const virtualFields = Object.keys(schemaStructure).filter(name => /** @type {Field} */ (schemaStructure[name]).virtual === true)
  /** @type {EnrichmentPlan} */
  const plan = {
    schemaInfo,
    fieldset,
    requestedComputedNames,
    requestedFields,
    allowed: requestedFields === null ? null : new Set(requestedFields),
    selectedComputedFields: requestedComputedNames ?? getRequestedComputedFields(
      scopeName, /** @type {any} */ (fieldset), schemaInfo.computed || {}
    ),
    selectedVirtualFields: virtualFields.filter(name => {
      const definition = /** @type {Field} */ (schemaStructure[name])
      return definition.hidden !== true &&
        (requestedFields === null ? definition.normallyHidden !== true : requestedFields.includes(name))
    }),
    virtualFields,
    rowKeys: null,
    neededFields: null,
    fieldsToCompute: []
  }
  if (parentContext && typeof parentContext === 'object') {
    if (byScope) byScope.set(scopeName, plan)
    else enrichmentPlans.set(parentContext, new Map([[scopeName, plan]]))
  }
  return plan
}

/**
 * The fields a row needs and the computed fields to run, for its attribute names:
 * the rows of one read share their names, so the closure is found again only when they change.
 * @param {EnrichmentPlan} plan
 * @param {string[]} keys
 */
function rowNeeds (plan, keys) {
  if (sameNames(plan.rowKeys, keys)) return plan
  plan.rowKeys = keys
  const neededFields = getFieldDependencyClosure(plan.schemaInfo, [
    ...keys, ...plan.selectedComputedFields, ...plan.selectedVirtualFields
  ])
  plan.neededFields = neededFields
  plan.fieldsToCompute = (plan.schemaInfo.sortedComputedFields || []).filter(field => neededFields.has(field))
  return plan
}

// Resolve field dependencies before filtering and running resource enrichment hooks.
/** @param {EnrichmentArguments} args */
export default async function enrichAttributesMethod ({ context, params, runHooks, scopeName, scopes, api, helpers }) {
  const { id, attributes, parentContext, requestedComputedFields, isMainResource } = params || {}

  if (!attributes) {
    return {}
  }

  const schemaInfo = scopes[scopeName]?.vars?.schemaInfo || /** @type {Partial<LifecycleSchema>} */ ({})
  const computedFields = schemaInfo.computed || {}
  const fieldGetters = schemaInfo.fieldGetters || {}
  const sortedGetterFields = schemaInfo.sortedGetterFields || []

  const transformedAttributes = { ...attributes }
  const plan = enrichmentPlan(parentContext, scopeName, schemaInfo, requestedComputedFields)
  const { requestedFields } = plan
  // Each call hands its hooks a list of its own, as it always has.
  const selectedComputedFields = requestedComputedFields ?? [...plan.selectedComputedFields]
  const { neededFields, fieldsToCompute } = rowNeeds(plan, Object.keys(attributes))

  // Virtual input belongs only to the resource that was written.
  const inputData = parentContext?.inputRecord?.data
  if (isMainResource !== false && inputData?.type === scopeName &&
      inputData.id !== undefined && String(inputData.id) === String(id) && inputData.attributes) {
    const inputAttrs = inputData.attributes
    for (const fieldName of plan.virtualFields) {
      if (neededFields?.has(fieldName) && Object.hasOwn(inputAttrs, fieldName) && inputAttrs[fieldName] !== undefined && inputAttrs[fieldName] !== null) {
        if (!Object.hasOwn(transformedAttributes, fieldName)) {
          transformedAttributes[fieldName] = inputAttrs[fieldName]
        }
      }
    }
  }

  // The values before any getter ran, taken only when a getter will see them.
  /** @type {Record<string, unknown> | undefined} */
  let originalAttributes
  // Getters run in dependency order while hidden dependencies are still available.
  for (const fieldName of sortedGetterFields) {
    if (Object.hasOwn(transformedAttributes, fieldName)) {
      originalAttributes ??= { ...transformedAttributes }
      const getterInfo = /** @type {NonNullable<LifecycleSchema['fieldGetters'][string]>} */ (fieldGetters[fieldName])
      try {
        const getterContext = {
          id,
          attributes: transformedAttributes,
          fieldName,
          originalValue: originalAttributes[fieldName],
          originalAttributes,
          record: transformedAttributes,
          parentContext,
          scopeName,
          api,
          helpers,
          isMainResource: isMainResource !== false
        }

        transformedAttributes[fieldName] = await getterInfo.getter(
          transformedAttributes[fieldName],
          getterContext
        )
      } catch (error) {
        throw wrapUnexpectedError(error, {
          message: `Getter for field '${fieldName}' failed`,
          context: { scopeName, fieldName, phase: 'getter' }
        })
      }
    }
  }

  // Computations receive getter-transformed values and earlier computed results.
  const computeContext = fieldsToCompute.length === 0
    ? null
    : {
        id,
        attributes: transformedAttributes,
        record: { ...transformedAttributes },
        context: parentContext,
        helpers,
        api,
      }

  for (const fieldName of fieldsToCompute) {
    const fieldDef = computedFields[fieldName]
    if (fieldDef && fieldDef.compute && computeContext) {
      try {
        const value = await fieldDef.compute(computeContext)
        transformedAttributes[fieldName] = value
        computeContext.record[fieldName] = value
      } catch (error) {
        throw wrapUnexpectedError(error, {
          message: `Computation for field '${fieldName}' failed`,
          context: { scopeName, fieldName, phase: 'computed' }
        })
      }
    }
  }

  // Remove private fields and values fetched only for computation.
  const finalAttributes = filterHiddenFields(
    transformedAttributes,
    { structure: schemaInfo.outputFields },
    requestedFields
  )
  const { allowed } = plan
  if (allowed !== null) {
    Object.keys(finalAttributes).forEach((key) => {
      if (!allowed.has(key)) {
        delete finalAttributes[key]
      }
    })
  }

  Object.assign(context, {
    parentContext,
    attributes: finalAttributes,
    computedFields,
    requestedComputedFields: selectedComputedFields,
    scopeName,
    helpers,
    api
  })

  await runHooks('enrichAttributes')

  return /** @type {import('../lib/storage/storage-types.js').StorageRow} */ (context.attributes)
}

// Preserve include order and each resource's enrichment hooks and fieldset.
/** @param {LifecycleContext} context @param {Record<string, LifecycleResource>} scopes */
export async function enrichIncludedAttributes (context, scopes) {
  for (const entry of (context.record?.included || [])) {
    const entryScope = /** @type {LifecycleResource} */ (scopes[entry.type])
    // No computed list is handed: the request's plan for the type selects it from the type's fieldset.
    entry.attributes = await entryScope.enrichAttributes({
      id: entry.id,
      attributes: entry.attributes,
      parentContext: context,
      isMainResource: false,
      computedDependencies: entry.__$jsonrestapi_computed_deps$__
    })
  }
}
