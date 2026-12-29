/** Plain-record and JSON:API conversions at the resource boundary. */

import { RestApiValidationError } from '../../../../lib/rest-api-errors.js'
import { parseIncludeTree } from '../querying/include-query-helpers.js'
import { belongsToFields, polymorphicLinkFields, relationshipEntries } from './schema-link-facts.js'

const indexIncludedResources = (included, data) => {
  const byType = new Map()
  let primaryRecords = []
  if (Array.isArray(data)) {
    primaryRecords = data
  } else if (data) {
    primaryRecords = [data]
  }
  // Index primary records first so they win when included repeats an identity.
  for (const record of [...primaryRecords, ...(included || [])]) {
    const { type, id } = record
    if (!byType.has(type)) byType.set(type, new Map())
    const byId = byType.get(type)
    if (!byId.has(id)) byId.set(id, record)
  }
  return byType
}

/**
 * Convert plain input to a JSON:API document without mutating the input.
 * Relationship aliases become linkage; remaining keys become attributes.
 * A plain field named data is ordinary input, not automatic format detection.
 * Physical belongsTo keys are rejected in favor of relationship aliases.
 *
 * @param {Object} scope
 * @param {Object} scope.inputRecord - Plain input record
 * @param {Object} deps
 * @param {Object} deps.context
 * @param {string} deps.context.scopeName - Resource type
 * @param {Object} deps.context.schemaStructure - Compiled writable fields
 * @param {Object} [deps.context.schemaRelationships] - Relationship definitions
 * @returns {Object} JSON:API document for subsequent validation
 * @example
 * transformSimplifiedToJsonApi({ inputRecord: { id: '7', title: 'Book' } }, {
 *   context: { scopeName: 'books', schemaStructure: {}, schemaRelationships: {} }
 * }) // { data: { type: 'books', id: '7', attributes: { title: 'Book' } } }
 */
export const transformSimplifiedToJsonApi = (scope, deps) => {
  const input = scope.inputRecord
  const scopeName = deps.context.scopeName
  const schema = deps.context.schemaStructure
  const relationships = deps.context.schemaRelationships

  const relationshipsData = {}
  const tempInput = { ...input }

  const id = tempInput.id
  delete tempInput.id

  // Relationship input uses aliases; physical foreign keys, and the type and id
  // fields of a polymorphic link, are refused as a document's attributes are
  // (rule foreign_key_in_attributes), naming the plain member to send instead.
  const foreignKeyViolations = []
  const refuseForeignKey = (/** @type {string} */ fieldName, /** @type {string} */ relName, /** @type {string} */ shape) => {
    if (tempInput[fieldName] === undefined) return
    foreignKeyViolations.push({
      field: `data.attributes.${fieldName}`,
      rule: 'foreign_key_in_attributes',
      message: `Foreign key field '${fieldName}' cannot be set directly. Use the relationship name '${relName}' instead: { ${relName}: ${shape} }`
    })
  }
  for (const [fieldName, fieldDef] of belongsToFields(schema)) refuseForeignKey(fieldName, fieldDef.as || fieldName, '<id>')
  for (const [fieldName, relName] of polymorphicLinkFields(relationships)) refuseForeignKey(fieldName, relName, '{ _type, id }')
  if (foreignKeyViolations.length) {
    throw new RestApiValidationError(foreignKeyViolations[0].message, {
      fields: foreignKeyViolations.map(violation => violation.field),
      violations: foreignKeyViolations
    })
  }

  for (const [fieldName, fieldDef] of belongsToFields(schema)) {
    const relName = fieldDef.as || fieldName
    const value = tempInput[relName]
    if (value !== undefined) {
      delete tempInput[relName]
      relationshipsData[relName] = {
        data: value === null ? null : { type: fieldDef.belongsTo, id: value }
      }
    }
  }

  // 2. Process hasMany/manyToMany relationships (from relationships object)
  // Iterate through the relationships config to find hasMany/manyToMany
  for (const [relName, relConfig] of relationshipEntries(relationships)) {
    // Check if the user provided data for this relationship name
    if (tempInput[relName] !== undefined) {
      const value = tempInput[relName]
      delete tempInput[relName] // Remove from tempInput once processed

      if (relConfig.type === 'hasMany' || relConfig.type === 'manyToMany') {
        // A value that is not a list stays as given, for the contract to refuse.
        const targetType = relConfig.target || relName
        relationshipsData[relName] = {
          data: Array.isArray(value) ? value.map(relId => ({ type: targetType, id: relId })) : value
        }
      } else if (relConfig.type === 'hasOne' && value !== undefined) {
        relationshipsData[relName] = {
          data: value === null ? null : { type: relConfig.target, id: value }
        }
      } else if (relConfig.belongsTo && value !== undefined) {
        relationshipsData[relName] = {
          data: value === null ? null : { type: relConfig.belongsTo, id: value }
        }
      } else if (relConfig.belongsToPolymorphic && value !== undefined) {
        if (value === null) {
          relationshipsData[relName] = { data: null }
        } else if (typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'id') && value._type) {
          relationshipsData[relName] = {
            data: { type: value._type, id: value.id }
          }
        } else {
          throw new RestApiValidationError(
            `Invalid format for polymorphic relationship '${relName}'. Expected { id: 'value', _type: 'type' } or null`,
            {
              fields: [relName],
              violations: [{
                field: relName,
                rule: 'polymorphic_format',
                message: 'Must be an object with id and _type properties, or null'
              }]
            }
          )
        }
      }
    }
  }

  // 3. Any remaining fields in tempInput are attributes
  const attributes = tempInput

  return {
    data: {
      type: scopeName,
      ...(id !== undefined && { id }),
      ...(Object.keys(attributes).length > 0 && { attributes }),
      ...(Object.keys(relationshipsData).length > 0 && { relationships: relationshipsData })
    }
  }
}

/**
 * Flatten a JSON:API response using one resource index for the whole document.
 * Collections retain their data wrapper, meta and links; single resources
 * return the plain record directly. Missing/null data passes through unchanged.
 * Relationship output uses alias-named objects, not physical foreign-key fields.
 * Linked records are expanded only along the requested include paths, so the
 * output follows the include tree; every other link keeps its identifier.
 *
 * @param {Object} scope
 * @param {Object} scope.record - JSON:API response document
 * @param {Object} deps
 * @param {Object} deps.context
 * @param {Object} [deps.context.schemaStructure] - Compiled resource fields
 * @param {Object} [deps.context.schemaRelationships] - Relationship definitions
 * @param {Object} deps.context.scopes - Resource registry for included records
 * @param {string|Array<string>} [deps.context.include] - The request's include parameter
 * @returns {Object} Plain record or collection envelope
 * @example
 * transformJsonApiToSimplified({ record: {
 *   data: { type: 'books', id: '7', attributes: { title: 'Book' },
 *     relationships: { author: { data: { type: 'authors', id: '2' } } } },
 *   included: [{ type: 'authors', id: '2', attributes: { name: 'Ann' } }]
 * } }, { context: { include: 'author' } }) // { id: '7', title: 'Book', author: { id: '2', name: 'Ann' } }
 */
export const transformJsonApiToSimplified = (scope, deps) => {
  const jsonApi = scope.record
  const schema = deps.context.schemaStructure
  const relationships = deps.context.schemaRelationships
  const scopes = deps.context.scopes

  if (!jsonApi?.data) return jsonApi
  const includedByType = indexIncludedResources(jsonApi.included, jsonApi.data)
  const includeTree = parseIncludeTree(deps.context.include)

  // Handle array response (QUERY)
  if (Array.isArray(jsonApi.data)) {
    const simplifiedData = jsonApi.data.map(item =>
      transformSingleJsonApiToSimplified(
        { data: item, includedByType, includeTree },
        { context: { schemaStructure: schema, schemaRelationships: relationships, scopes } }
      )
    )

    // For query results, return object with data, meta, and links
    const result = { data: simplifiedData }

    // Add meta if present
    if (jsonApi.meta) {
      result.meta = jsonApi.meta
    }

    // Add links if present
    if (jsonApi.links) {
      result.links = jsonApi.links
    }

    return result
  }

  // Handle single response (no change for single resources)
  return transformSingleJsonApiToSimplified(
    { data: jsonApi.data, includedByType, includeTree },
    { context: { schemaStructure: schema, schemaRelationships: relationships, scopes } }
  )
}

/**
 * Flatten one resource and expand the linkage its include tree names, from the
 * shared document index. Absent to-one linkage is omitted. Unexpanded references
 * retain their ID; polymorphic references also retain _type. Each include path
 * expands once per linkage entry, and a back-reference on the path stays minimal.
 *
 * @param {Object} scope
 * @param {Object} scope.data - JSON:API resource
 * @param {Array<Object>} [scope.included] - Used when no shared index is supplied
 * @param {Map} [scope.includedByType] - Shared type/ID lookup
 * @param {Object} [scope.includeTree] - Parsed include paths below this resource; none expands nothing
 * @param {Object} deps
 * @param {Object} deps.context
 * @param {Object} [deps.context.schemaRelationships] - Relationship definitions
 * @param {Object} deps.context.scopes - Registry for nested resource metadata
 * @param {Set<string>} [ancestors] - Resource identities on the current path
 * @returns {Object} Plain record with minimal or expanded relationship objects
 */
export const transformSingleJsonApiToSimplified = (scope, deps, ancestors = new Set()) => {
  const { data, includedByType = indexIncludedResources(scope.included, scope.data), includeTree = {} } = scope
  const relationships = deps.context.schemaRelationships || {}
  const scopes = deps.context.scopes
  const identity = JSON.stringify([data.type, data.id])
  const path = new Set(ancestors)
  path.add(identity)

  const simplified = { ...(data.id != null ? { id: data.id } : {}), ...data.attributes }
  for (const [name, relationship] of Object.entries(data.relationships || {})) {
    if (relationship?.data == null) continue
    const polymorphic = relationships[name]?.belongsToPolymorphic
    const subtree = Object.hasOwn(includeTree, name) ? includeTree[name] : null
    const convert = reference => {
      const minimal = { id: reference.id, ...(polymorphic ? { _type: reference.type } : {}) }
      // Off the include tree a link is its id, so the output grows with the include tree, not with every path.
      if (subtree === null || path.has(JSON.stringify([reference.type, reference.id]))) return minimal
      const target = includedByType.get(reference.type)?.get(reference.id)
      if (!target) return minimal
      const schemaInfo = scopes?.[target.type]?.vars?.schemaInfo
      const nested = transformSingleJsonApiToSimplified({ data: target, includedByType, includeTree: subtree }, {
        context: { schemaStructure: schemaInfo?.schemaStructure, schemaRelationships: schemaInfo?.schemaRelationships, scopes }
      }, path)
      if (polymorphic) nested._type = reference.type
      return nested
    }
    simplified[name] = Array.isArray(relationship.data) ? relationship.data.map(convert) : convert(relationship.data)
    // A list the response cut (default to-many linkage past its limit) says so.
    if (relationship.meta?.hasMore) (simplified._relationshipMeta ||= {})[name] = relationship.meta
  }
  return simplified
}
