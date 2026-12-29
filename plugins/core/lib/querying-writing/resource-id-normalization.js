// @ts-check

/** @import { RestApiPluginOptions } from '../../../../types/plugin-options.js' */
/** @typedef {Pick<RestApiPluginOptions, 'normalizeId'>} NormalizerConfig */
/** @typedef {{ scopeOptions?: NormalizerConfig | null, vars?: NormalizerConfig | null, scopeName?: string }} NormalizationOptions */
/** @typedef {{ resources?: Record<string, { scopeOptions?: NormalizerConfig | null, _scopeOptions?: NormalizerConfig | null, vars?: NormalizerConfig | null }> }} NormalizationApi */
/** @typedef {{ api?: NormalizationApi }} ReferenceOptions */

import {
  RestApiResourceError,
  RestApiValidationError
} from '../../../../lib/rest-api-errors.js'

/** @param {unknown} value @returns {string | null} */
export function defaultNormalizeResourceId (value) {
  if (value === null || value === undefined) {
    return null
  }

  if (typeof value === 'string') {
    const normalized = value.trim()
    return normalized || null
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : null
  }

  if (typeof value === 'bigint') {
    return String(value)
  }

  return null
}

/** @param {NormalizationOptions} [options] @returns {NonNullable<RestApiPluginOptions["normalizeId"]>} */
export function resolveResourceIdNormalizer ({ scopeOptions = null, vars = null } = {}) {
  if (typeof scopeOptions?.normalizeId === 'function') {
    return scopeOptions.normalizeId
  }

  if (typeof vars?.normalizeId === 'function') {
    return vars.normalizeId
  }

  return defaultNormalizeResourceId
}

/** @param {unknown} value @param {NormalizationOptions} [options] @returns {string | null} */
export function normalizeResourceId (value, options = {}) {
  const normalizer = resolveResourceIdNormalizer(options)
  return defaultNormalizeResourceId(normalizer(value))
}

/**
 * The one not-found refusal of a single record, worded and detailed alike by
 * every method: it names the type and the id the caller asked for.
 * @param {string | undefined} resourceType @param {unknown} resourceId
 */
export function resourceNotFound (resourceType, resourceId) {
  const id = resourceId === undefined || resourceId === null ? undefined : String(resourceId)
  const target = resourceType ? `${resourceType}${id === undefined ? ' record' : ` '${id}'`}` : 'The record'
  return new RestApiResourceError(`${target} not found`, { subtype: 'not_found', resourceType, resourceId })
}

/** @param {unknown} value @param {NormalizationOptions} [options] @returns {string} */
export function requireExistingResourceId (value, {
  scopeOptions = null,
  vars = null,
  scopeName = ''
} = {}) {
  const normalizedId = normalizeResourceId(value, { scopeOptions, vars })
  if (normalizedId) {
    return normalizedId
  }

  throw resourceNotFound(scopeName, typeof value === 'string' ? value : defaultNormalizeResourceId(value))
}

/** @param {unknown} value @param {NormalizationOptions} [options] @returns {string} */
export function requireDocumentResourceId (value, {
  scopeOptions = null,
  vars = null
} = {}) {
  const normalizedId = normalizeResourceId(value, { scopeOptions, vars })
  if (normalizedId) {
    return normalizedId
  }

  throw new RestApiValidationError(
    'Resource document id is invalid',
    {
      fields: ['data.id'],
      violations: [{
        field: 'data.id',
        rule: 'invalid_resource_id',
        message: 'Resource document id must normalize to a non-empty value.'
      }]
    }
  )
}

/** @param {string} resourceType @param {ReferenceOptions} [options] @returns {NormalizationOptions} */
function resolveResourceNormalizationOptions (resourceType, { api } = {}) {
  const scope = api?.resources?.[resourceType]
  return {
    scopeOptions: scope?.scopeOptions || scope?._scopeOptions || null,
    vars: scope?.vars || null,
    scopeName: resourceType
  }
}

/** @param {string} resourceType @param {unknown} value @param {ReferenceOptions} [options] @returns {string} */
export function requireReferencedResourceId (resourceType, value, { api } = {}) {
  return requireExistingResourceId(
    value,
    resolveResourceNormalizationOptions(resourceType, { api })
  )
}

/** @param {unknown} identifier @param {ReferenceOptions & { path?: string }} [options] @returns {unknown} */
function normalizeRelationshipIdentifier (identifier, { api, path = 'data' } = {}) {
  if (!identifier || typeof identifier !== 'object' || Array.isArray(identifier)) {
    return identifier
  }

  // Object shape is known here; its property values remain unvalidated.
  const record = /** @type {Record<string, unknown>} */ (identifier)
  const type = typeof record.type === 'string' ? record.type : ''
  if (!type || !Object.hasOwn(identifier, 'id')) {
    return {
      ...identifier
    }
  }

  // A malformed identifier is refused at its own member, as a blank document id
  // is; a well-formed id that names no record is answered by the target check.
  const id = normalizeResourceId(record.id, resolveResourceNormalizationOptions(type, { api }))
  if (!id) {
    const field = `${path}.id`
    throw new RestApiValidationError('Resource identifier id is invalid', {
      fields: [field],
      violations: [{ field, rule: 'invalid_resource_id', message: `A '${type}' identifier's id must normalize to a non-empty value.` }]
    })
  }
  return { ...identifier, id }
}

/**
 * `path` is where the linkage sits in the request (`data` on a relationship
 * route, `data.relationships.<name>.data` in a document), for the refusal of a
 * malformed identifier.
 * @param {unknown} relationshipData @param {ReferenceOptions & { path?: string }} [options] @returns {unknown}
 */
export function normalizeRelationshipIdentifiers (relationshipData, { api, path = 'data' } = {}) {
  if (Array.isArray(relationshipData)) {
    return relationshipData.map((identifier, index) => normalizeRelationshipIdentifier(identifier, { api, path: `${path}.${index}` }))
  }

  if (relationshipData == null) {
    return relationshipData
  }

  return normalizeRelationshipIdentifier(relationshipData, { api, path })
}
