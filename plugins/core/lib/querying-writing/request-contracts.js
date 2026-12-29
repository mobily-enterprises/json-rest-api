import { addType, addValidator, createSchema } from 'json-rest-schema'
import { RestApiIncludeError, RestApiValidationError } from '../../../../lib/rest-api-errors.js'
import { checkOption, isBoolean, isPositiveSafeInteger } from '../../../../lib/plugin-options.js'
import { requireDocumentResourceId, requireExistingResourceId } from './resource-id-normalization.js'
import { getRelationshipCardinality } from './relationship-contracts.js'

function isPlainObject (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function buildJsonApiIdTransportSchema () {
  return {
    anyOf: [
      { type: 'string', minLength: 1 },
      { type: 'number' }
    ]
  }
}

function buildResourceIdentifierTransportSchema (allowedTypes = null) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['type', 'id'],
    properties: {
      type: Array.isArray(allowedTypes) && allowedTypes.length > 0
        ? { enum: allowedTypes }
        : { type: 'string', minLength: 1 },
      id: buildJsonApiIdTransportSchema()
    }
  }
}

function buildRelationshipDataTransportSchema (allowedTypes = null, cardinality = null) {
  const identifierSchema = buildResourceIdentifierTransportSchema(allowedTypes)

  if (cardinality === 'one') {
    return identifierSchema
  }

  if (cardinality === 'many') {
    return {
      type: 'array',
      items: identifierSchema
    }
  }

  return {
    anyOf: [
      identifierSchema,
      {
        type: 'array',
        items: identifierSchema
      }
    ]
  }
}

function buildIncludeDepthPattern (maxDepth) {
  if (!Number.isInteger(maxDepth) || maxDepth < 1) {
    return '^[^.]+(?:\\.[^.]+)*$'
  }

  if (maxDepth === 1) {
    return '^[^.]+$'
  }

  return `^[^.]+(?:\\.[^.]+){0,${maxDepth - 1}}$`
}

function buildFieldMapJsonSchemaFragment () {
  return {
    additionalProperties: {
      type: 'string'
    }
  }
}

// The page parameters' schema depends on nothing, so every query checks its page with this one.
const KNOWN_PAGE_SCHEMA = createSchema({
  number: { type: 'integer', min: 1 },
  size: { type: 'integer', min: 1 },
  // pageParamsValidator refuses a blank cursor with its own message.
  after: { type: 'string' },
  before: { type: 'string' }
})
const PAGE_KEYS_HINT = 'use page[size] with page[number], page[after] or page[before]'

/** Whether `key` is a page member a query reads (size, number, after, before). @param {string} key */
export const isPageMember = key => Object.hasOwn(KNOWN_PAGE_SCHEMA.structure, key)
/** The refusal of any other page member, programmatic (422) and over HTTP (400) alike. @param {string} key */
export const unknownPageMemberMessage = key => `Unknown page parameter page[${key}]; ${PAGE_KEYS_HINT}.`

/**
 * The first between search filter in `filters` without exactly two non-null
 * bounds, or null. Queries (through the query contract) and Socket.IO
 * subscriptions refuse it before any SQL is built.
 * @param {Record<string, any> | undefined} searchFields the search schema's structure
 * @param {Record<string, unknown> | undefined} filters
 * @returns {{ key: string, message: string } | null}
 */
export function betweenBoundsRefusal (searchFields = {}, filters = {}) {
  for (const [key, value] of Object.entries(filters || {})) {
    const definition = Object.hasOwn(searchFields || {}, key) ? searchFields[key] : null
    if (String(definition?.filterOperator).toLowerCase() !== 'between' || typeof definition.applyFilter === 'function') continue
    if (!Array.isArray(value) || value.length !== 2 || value.some(bound => bound == null)) {
      return { key, message: `filter[${key}] needs two values, a lower and an upper bound.` }
    }
  }
  return null
}

function pickFirstError (errors = {}) {
  return Object.values(errors)[0] || null
}

// A validator's refusal of one member of its value (page.size), located at that
// member rather than at the whole value: json-rest-schema prefixes the field
// with the enclosing path, as it does for its own nested errors.
function throwMemberError (context, member, code, message) {
  const error = new Error(message)
  error.errorObject = { field: `${context.fieldName}.${member}`, code, message, params: {} }
  throw error
}

function buildLooseObjectTransportSchema (propertiesSchema = null) {
  const baseSchema = {
    type: 'object',
    additionalProperties: true
  }

  if (!propertiesSchema || !isPlainObject(propertiesSchema.properties)) {
    return baseSchema
  }

  return {
    ...baseSchema,
    properties: propertiesSchema.properties
  }
}

function validateJsonApiIdValue (value, context) {
  if (typeof value === 'string') {
    if (value.length === 0) {
      context.throwTypeError()
    }
    return value
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      context.throwTypeError()
    }
    return value
  }

  context.throwTypeError()
}

function validateResourceIdentifierValue (value, context, allowedTypes = null) {
  if (!isPlainObject(value)) {
    context.throwTypeError()
  }

  if (typeof value.type !== 'string' || value.type.length === 0) {
    context.throwParamError(
      'INVALID_RESOURCE_TYPE',
      'Relationship resource identifiers must have a non-empty type.'
    )
  }

  if (Array.isArray(allowedTypes) && allowedTypes.length > 0 && !allowedTypes.includes(value.type)) {
    context.throwParamError(
      'INVALID_RESOURCE_TYPE',
      `Relationship type must be one of: ${allowedTypes.join(', ')}.`
    )
  }

  if (!Object.hasOwn(value, 'id')) {
    context.throwParamError(
      'MISSING_RESOURCE_ID',
      'Relationship resource identifiers must have an id.'
    )
  }

  validateJsonApiIdValue(value.id, context)
  return value
}

let requestContractSupportInstalled = false

function installRequestContractSupport () {
  if (requestContractSupportInstalled) return
  requestContractSupportInstalled = true

  const jsonApiIdType = (context) => validateJsonApiIdValue(context.value, context)
  jsonApiIdType.toJsonSchema = () => buildJsonApiIdTransportSchema()
  addType('jsonApiId', jsonApiIdType)

  const jsonApiRelationshipDataType = (context) => {
    const allowedTypes = Array.isArray(context.definition.allowedTypes)
      ? context.definition.allowedTypes
      : null
    const cardinality = context.definition.cardinality || null

    if (Array.isArray(context.value)) {
      if (cardinality === 'one') {
        context.throwParamError(
          'INVALID_RELATIONSHIP_CARDINALITY',
          'Relationship data must be a single resource identifier or null.'
        )
      }
      context.value.forEach((entry) => validateResourceIdentifierValue(entry, context, allowedTypes))
      return context.value
    }

    if (cardinality === 'many') {
      context.throwParamError(
        'INVALID_RELATIONSHIP_CARDINALITY',
        'Relationship data must be an array of resource identifiers.'
      )
    }

    return validateResourceIdentifierValue(context.value, context, allowedTypes)
  }
  jsonApiRelationshipDataType.toJsonSchema = ({ definition }) => buildRelationshipDataTransportSchema(
    Array.isArray(definition.allowedTypes) ? definition.allowedTypes : null,
    definition.cardinality || null
  )
  addType('jsonApiRelationshipData', jsonApiRelationshipDataType)

  const jsonApiAttributesType = (context) => {
    if (!isPlainObject(context.value)) {
      context.throwTypeError()
    }

    return context.value
  }
  jsonApiAttributesType.toJsonSchema = ({ definition }) => (
    definition?.transportSchema || buildLooseObjectTransportSchema()
  )
  addType('jsonApiAttributes', jsonApiAttributesType)

  const atLeastOneOfValidator = (context) => {
    if (!Array.isArray(context.parameterValue) || context.parameterValue.length === 0) {
      throw new Error(`Validator atLeastOneOf on '${context.fieldName}' requires a non-empty array.`)
    }

    if (!context.parameterValue.some((fieldName) => Object.hasOwn(context.value || {}, fieldName))) {
      context.throwParamError(
        'AT_LEAST_ONE_REQUIRED',
        `Must include at least one of: ${context.parameterValue.join(', ')}.`
      )
    }
  }
  atLeastOneOfValidator.toJsonSchema = ({ parameterValue }) => ({
    anyOf: parameterValue.map((fieldName) => ({ required: [fieldName] }))
  })
  addValidator('atLeastOneOf', atLeastOneOfValidator)

  const includePathsValidator = (context) => {
    const maxDepth = context.parameterValue
    if (!Number.isInteger(maxDepth) || maxDepth < 1) return

    for (const includePath of context.value || []) {
      const depth = String(includePath).split('.').length
      // The include refusals' own class, so a path too deep answers as an unknown one does (400, its code).
      if (depth > maxDepth) throw new RestApiIncludeError({ path: String(includePath), resourceType: context.definition.includeResource, maxDepth })
    }
  }
  includePathsValidator.toJsonSchema = ({ parameterValue }) => ({
    items: {
      type: 'string',
      pattern: buildIncludeDepthPattern(parameterValue)
    }
  })
  addValidator('includePaths', includePathsValidator)

  const sortableEntriesValidator = (context) => {
    const allowedFields = Array.isArray(context.parameterValue)
      ? context.parameterValue
      : []

    if (allowedFields.length === 0) return

    for (const sortEntry of context.value || []) {
      const normalizedField = String(sortEntry).startsWith('-')
        ? String(sortEntry).slice(1)
        : String(sortEntry)

      // The id is always sortable: every sort ends with it, and server reads
      // (queryAll, many-row write responses) sort by it whatever the list says.
      if (normalizedField !== 'id' && !allowedFields.includes(normalizedField)) {
        context.throwParamError(
          'UNSORTABLE_FIELD',
          `Field '${normalizedField}' is not sortable. Sortable fields are: ${allowedFields.join(', ')}.`
        )
      }
    }
  }
  sortableEntriesValidator.toJsonSchema = ({ parameterValue }) => {
    const allowedFields = Array.isArray(parameterValue) ? parameterValue : []
    if (allowedFields.length === 0) {
      return {
        items: { type: 'string' }
      }
    }

    const enumValues = [...new Set(['id', ...allowedFields])].flatMap((fieldName) => [fieldName, `-${fieldName}`])
    return {
      items: {
        type: 'string',
        enum: enumValues
      }
    }
  }
  addValidator('sortableEntries', sortableEntriesValidator)

  const stringMapValuesValidator = (context) => {
    for (const [key, value] of Object.entries(context.value || {})) {
      if (typeof value !== 'string') {
        throwMemberError(context, key, 'INVALID_MAP_VALUE', `fields[${key}] must be a comma-separated string of field names.`)
      }
    }
  }
  stringMapValuesValidator.toJsonSchema = () => buildFieldMapJsonSchemaFragment()
  addValidator('stringMapValues', stringMapValuesValidator)

  // A between search filter takes [lower, upper]; anything else is refused here, before any SQL is built.
  const betweenFiltersValidator = (context) => {
    const refused = betweenBoundsRefusal(context.parameterValue, context.value)
    if (refused) throwMemberError(context, refused.key, 'BETWEEN_BOUNDS', refused.message)
  }
  betweenFiltersValidator.toJsonSchema = () => ({})
  addValidator('betweenFilters', betweenFiltersValidator)

  const pageParamsValidator = (context) => {
    const pageSchema = KNOWN_PAGE_SCHEMA
    const knownPageParams = {}

    for (const fieldName of Object.keys(context.value || {})) {
      if (!isPageMember(fieldName)) {
        throwMemberError(context, fieldName, 'UNKNOWN_PAGE_PARAMETER', unknownPageMemberMessage(fieldName))
      }
      knownPageParams[fieldName] = context.value[fieldName]
    }

    const { validatedObject, errors } = pageSchema.patch(knownPageParams)
    if (Object.keys(errors).length > 0) {
      const firstError = pickFirstError(errors)
      const member = firstError?.field
      throwMemberError(context, member, firstError?.code || 'INVALID_PAGE',
        member === 'size' || member === 'number' ? `page[${member}] must be a whole number of at least 1.` : `page[${member}] must be a string.`)
    }
    for (const direction of ['after', 'before']) {
      if (Object.hasOwn(knownPageParams, direction) && !validatedObject[direction]?.trim()) {
        throwMemberError(context, direction, 'INVALID_PAGE', `page[${direction}] must contain a cursor.`)
      }
    }

    if ((validatedObject.after !== undefined && validatedObject.before !== undefined) ||
        (validatedObject.number !== undefined && (validatedObject.after !== undefined || validatedObject.before !== undefined))) {
      context.throwParamError('INVALID_PAGE', 'Use either page[number], page[after], or page[before].')
    }

    return {
      ...context.value,
      ...validatedObject
    }
  }
  pageParamsValidator.toJsonSchema = () => {
    const pageSchema = KNOWN_PAGE_SCHEMA.toJsonSchema({
      mode: 'patch',
      additionalProperties: false
    })

    return {
      properties: pageSchema.properties,
      additionalProperties: false
    }
  }
  addValidator('pageParams', pageParamsValidator)
}

function buildWritableAttributesStructure (schemaInfo = {}) {
  const schemaStructure = schemaInfo.schemaStructure || {}
  const idProperty = schemaInfo.idProperty || 'id'
  const attributesStructure = {}
  const excludedFieldNames = schemaInfo.foreignKeyFields

  for (const [fieldName, fieldDef] of Object.entries(schemaStructure)) {
    if (!fieldDef) continue
    if (fieldName === idProperty) continue
    if (excludedFieldNames.has(fieldName)) continue
    if (fieldDef.computed === true || fieldDef.retired === true) continue
    if (fieldDef.type === undefined) continue
    // This structure only describes the attributes; a field's `validator` callback has no JSON Schema
    // form and runs in the write's own attribute validation.
    const { validator: _validator, ...describedField } = fieldDef
    attributesStructure[fieldName] = describedField
  }

  return attributesStructure
}

function buildWritableAttributesTransportSchema (schemaInfo = {}) {
  const writableAttributesSchema = createSchema(buildWritableAttributesStructure(schemaInfo))
  const jsonSchema = writableAttributesSchema.toJsonSchema({
    mode: 'patch',
    additionalProperties: true
  })

  return buildLooseObjectTransportSchema(jsonSchema)
}

function resolveRelationshipAllowedTypes (relName, relDef) {
  if (relDef?.belongsToPolymorphic?.types?.length) {
    return relDef.belongsToPolymorphic.types
  }

  if (relDef?.belongsTo) {
    return [relDef.belongsTo]
  }

  if (relDef?.target) {
    return [relDef.target]
  }

  if (relDef?.type === 'manyToMany' || relDef?.type === 'hasMany' || relDef?.type === 'hasOne') {
    return [relDef.target || relName]
  }

  return null
}

function buildRelationshipStructure (schemaInfo = {}) {
  const relationshipStructure = {}

  for (const [relName, relDef] of Object.entries(schemaInfo.outputRelationships || {})) {
    const cardinality = getRelationshipCardinality(relDef)
    relationshipStructure[relName] = {
      type: 'object',
      schema: createSchema({
        data: {
          type: 'jsonApiRelationshipData',
          required: true,
          nullable: cardinality === 'one',
          cardinality,
          allowedTypes: resolveRelationshipAllowedTypes(relName, relDef)
        }
      })
    }
  }

  return relationshipStructure
}

function buildWriteDocumentContract (scopeName, schemaInfo, mode) {
  const relationshipStructure = buildRelationshipStructure(schemaInfo)

  const dataFieldDefinition = {
    type: 'object',
    required: true,
    schema: createSchema({
      type: {
        type: 'string',
        required: true,
        enum: [scopeName]
      },
      ...(mode === 'post'
        ? {
            id: {
              type: 'jsonApiId',
              nullable: true
            }
          }
        : {
            id: {
              type: 'jsonApiId',
              required: true
            }
          }),
      attributes: {
        type: 'jsonApiAttributes',
        transportSchema: buildWritableAttributesTransportSchema(schemaInfo)
      },
      relationships: {
        type: 'object',
        schema: createSchema(relationshipStructure)
      }
    })
  }

  if (mode === 'patch') {
    dataFieldDefinition.atLeastOneOf = ['attributes', 'relationships']
  }

  const schema = createSchema({
    data: dataFieldDefinition,
    meta: { type: 'object', additionalProperties: true },
    links: { type: 'object', additionalProperties: true },
    jsonapi: { type: 'object', additionalProperties: true }
  })

  return {
    schema,
    mode: mode === 'post' ? 'create' : mode === 'put' ? 'replace' : 'patch',
    document: true,
    resourceType: scopeName
  }
}

const DOCUMENT_MEMBERS = new Set(['data', 'meta', 'links', 'jsonapi', 'errors', 'included'])

/**
 * A write body without `data` whose other members are not a document's is
 * plain record data: refused as a whole, saying what a document looks like.
 * @param {Record<string, unknown>} payload
 * @param {string} resourceType
 */
function refuseNonDocument (payload, resourceType) {
  if (Object.hasOwn(payload, 'data')) return
  const members = Object.keys(payload).filter(key => !DOCUMENT_MEMBERS.has(key))
  if (!members.length) return
  const named = members.map(member => `'${member}'`)
  const list = named.length > 1 ? `${named.slice(0, -1).join(', ')} and ${named.at(-1)} are not members of one` : `${named[0]} is not a member of one`
  const message = `A write body must be a JSON:API document, { "data": { "type": "${resourceType}", "attributes": { ... } } }; ${list}: attributes go in data.attributes`
  throw new RestApiValidationError(message, { fields: ['data'], violations: [{ field: 'data', rule: 'not_a_document', message }] })
}

function buildGetRequestContract ({ includeDepthLimit, scopeName }) {
  const queryParamsSchema = createSchema({
    include: {
      type: 'array',
      items: { type: 'string' },
      includePaths: includeDepthLimit,
      includeResource: scopeName
    },
    fields: {
      type: 'object',
      additionalProperties: true,
      stringMapValues: true
    }
  })

  return {
    schema: createSchema({
      id: {
        type: 'jsonApiId',
        required: true
      },
      queryParams: {
        type: 'object',
        schema: queryParamsSchema
      }
    }),
    mode: 'replace'
  }
}

function buildQueryRequestContract ({ includeDepthLimit, scopeName, sortableFields, searchSchemaInstance }) {
  const queryParamsSchema = createSchema({
    include: {
      type: 'array',
      items: { type: 'string' },
      includePaths: includeDepthLimit,
      includeResource: scopeName
    },
    fields: {
      type: 'object',
      additionalProperties: true,
      stringMapValues: true
    },
    filters: {
      type: 'object',
      schema: searchSchemaInstance || createSchema({}),
      betweenFilters: searchSchemaInstance?.structure || {}
    },
    sort: {
      type: 'array',
      items: { type: 'string' },
      sortableEntries: sortableFields
    },
    page: {
      type: 'object',
      additionalProperties: true,
      pageParams: true
    }
  })

  return {
    schema: createSchema({
      queryParams: {
        type: 'object',
        schema: queryParamsSchema
      }
    }),
    mode: 'patch',
    // An unknown filter is refused naming the ones the resource takes.
    filters: { resourceType: scopeName, names: Object.keys(searchSchemaInstance?.structure || {}) }
  }
}

function buildRelationshipRouteBodyContract (operation) {
  const isPatch = operation === 'patchRelationship'

  return {
    schema: createSchema({
      data: {
        type: 'jsonApiRelationshipData',
        required: true,
        nullable: isPatch,
        cardinality: isPatch ? null : 'many'
      }
    }),
    mode: 'replace',
    document: true
  }
}

/**
 * The page limits and the count switch, on the plugin or a resource: a bad limit would otherwise refuse every
 * collection read as the caller's page[size].
 * @param {string} owner @param {Record<string, unknown>} options
 */
export function checkQueryOptions (owner, options) {
  for (const name of ['queryDefaultLimit', 'queryMaxLimit']) {
    checkOption(owner, name, options[name], isPositiveSafeInteger, 'a positive safe integer')
  }
  checkOption(owner, 'enablePaginationCounts', options.enablePaginationCounts, isBoolean, 'true or false')
}

/**
 * The include depth limit a plugin or resource declares. Requests skip the
 * depth check for a limit that is not a positive integer, so such a limit is
 * refused when declared rather than turning the check off.
 * @param {unknown} value
 * @returns {number}
 */
export function assertIncludeDepthLimit (value) {
  if (!Number.isSafeInteger(value) || /** @type {number} */ (value) < 1) {
    throw new RestApiValidationError('includeDepthLimit must be a positive safe integer', { fields: ['includeDepthLimit'] })
  }
  return /** @type {number} */ (value)
}

// Each contract is built on first use and cached on the schemaInfo by the inputs
// it depends on, so callers that pass different sortable fields or include depths
// (query beside get and the writes, say) do not rebuild each other's contracts.
/** @param {{ scopeName: string, schemaInfo: object, includeDepthLimit?: number, sortableFields?: string[] }} options */
export function getRequestContracts ({ scopeName, schemaInfo, includeDepthLimit = 3, sortableFields = [] }) {
  installRequestContractSupport()
  /** @type {Map<string, any>} */
  const cache = (schemaInfo.requestContractCache ||= new Map())
  /** @param {string} key @param {() => any} build */
  const cached = (key, build) => {
    let contract = cache.get(key)
    if (!contract) cache.set(key, contract = build())
    return contract
  }
  const write = (/** @type {'post' | 'put' | 'patch'} */ mode) => cached(`${mode}:${scopeName}`, () => buildWriteDocumentContract(scopeName, schemaInfo, mode))
  const route = (/** @type {string} */ operation) => cached(operation, () => buildRelationshipRouteBodyContract(operation))
  return {
    get post () { return write('post') },
    get put () { return write('put') },
    get patch () { return write('patch') },
    get get () { return cached(`get:${includeDepthLimit}`, () => buildGetRequestContract({ includeDepthLimit, scopeName })) },
    get query () {
      const sorted = Array.isArray(sortableFields) ? [...sortableFields].sort() : []
      return cached(`query:${includeDepthLimit}:${JSON.stringify(sorted)}`, () => buildQueryRequestContract({
        includeDepthLimit,
        scopeName,
        sortableFields,
        searchSchemaInstance: schemaInfo.searchSchemaInstance
      }))
    },
    get postRelationship () { return route('postRelationship') },
    get patchRelationship () { return route('patchRelationship') },
    get deleteRelationship () { return route('deleteRelationship') }
  }
}

export function validateRequestContractOrThrow (contract, payload, message = 'Request validation failed') {
  const mode = contract?.mode || 'replace'
  const schema = contract?.schema

  if (!schema || typeof schema[mode] !== 'function') {
    throw new Error('Invalid request contract.')
  }

  if (!isPlainObject(payload)) {
    throw new RestApiValidationError('document must be an object', { fields: ['document'] })
  }
  if (contract.resourceType) refuseNonDocument(payload, contract.resourceType)

  const { validatedObject, errors } = schema[mode](payload)
  if (Object.keys(errors).length === 0) {
    return validatedObject
  }

  // A document's members other than data are named document.<member>, so
  // `{ "include": … }` is not read as the include query parameter.
  const documentField = (/** @type {unknown} */ field) => contract.document && typeof field === 'string' && field.split('.')[0] !== 'data'
    ? `document.${field}`
    : field
  const filterPrefix = 'queryParams.filters.'
  const unknownFilter = (/** @type {any} */ error) => contract.filters && error.code === 'FIELD_NOT_ALLOWED' &&
    typeof error.field === 'string' && error.field.startsWith(filterPrefix) && !error.field.slice(filterPrefix.length).includes('.')
  const violations = Object.values(errors).map((error) => ({
    field: documentField(error.field),
    rule: error.code || 'invalid_value',
    message: unknownFilter(error)
      ? `Unknown filter '${error.field.slice(filterPrefix.length)}'; ${contract.filters.names.length
        ? `${contract.filters.resourceType} filters are: ${contract.filters.names.join(', ')}`
        : `${contract.filters.resourceType} has no filters`}`
      : error.message
  }))

  const firstViolationMessage = violations[0]?.message

  throw new RestApiValidationError(firstViolationMessage || message, {
    fields: violations.map((entry) => entry.field),
    violations
  })
}

/** Select input by argument name, independently of the response format. */
export function selectWriteInput (params) {
  const hasData = Object.hasOwn(params, 'data')
  const hasDocument = Object.hasOwn(params, 'document')
  if (hasData === hasDocument) {
    throw new RestApiValidationError('Supply exactly one of data or document', { fields: ['data', 'document'] })
  }
  if (hasDocument) {
    if (!isPlainObject(params.document)) {
      throw new RestApiValidationError('document must be an object', { fields: ['document'] })
    }
    const unsupported = ['errors', 'included'].filter(key => Object.hasOwn(params.document, key))
    if (unsupported.length) {
      const message = `Write documents do not support ${unsupported.map(key => `'${key}'`).join(' or ')}`
      throw new RestApiValidationError(message, {
        fields: unsupported.map(key => `document.${key}`),
        // One per member, so each refusal names its own.
        violations: unsupported.map(key => ({ field: `document.${key}`, rule: 'unsupported_member', message: `Write documents do not support '${key}'` }))
      })
    }
  }
  return hasDocument ? 'document' : 'data'
}

/** Validate PUT/PATCH identity and body, then store the normalized document and ID on context. */
export function validateUpdateRequest ({ method, params, context, vars, scopeOptions, scopeName }) {
  const requestContracts = getRequestContracts({
    scopeName,
    schemaInfo: context.schemaInfo,
    includeDepthLimit: vars.includeDepthLimit,
    sortableFields: vars.sortableFields
  })
  const normalizedPathId = params.id === undefined
    ? null
    : requireExistingResourceId(params.id, {
      scopeOptions,
      vars,
      scopeName
    })

  // Before the path id gives the body a data member of its own.
  if (isPlainObject(context.inputRecord)) refuseNonDocument(context.inputRecord, scopeName)
  if (normalizedPathId && context.inputRecord?.data?.id === undefined) {
    context.inputRecord = {
      ...context.inputRecord,
      data: {
        ...(context.inputRecord?.data || {}),
        id: normalizedPathId
      }
    }
  }

  context.inputRecord = validateRequestContractOrThrow(
    requestContracts[method],
    context.inputRecord,
    `${method.toUpperCase()} request body is invalid`
  )
  const normalizedBodyId = requireDocumentResourceId(context.inputRecord.data.id, {
    scopeOptions,
    vars
  })

  if (normalizedPathId && normalizedPathId !== normalizedBodyId) {
    throw new RestApiValidationError(
      `ID mismatch. URL path ID '${normalizedPathId}' does not match request body ID '${normalizedBodyId}'`,
      {
        fields: ['data.id'],
        violations: [{
          field: 'data.id',
          rule: 'id_consistency',
          message: 'Request body ID must match URL path ID when both are provided'
        }]
      }
    )
  }
  context.inputRecord.data.id = normalizedBodyId
  context.id = normalizedPathId || normalizedBodyId
}
