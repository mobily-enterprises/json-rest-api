import { serializeJsonApiQuery } from '../querying-writing/connectors-query-parser.js'

export const buildJsonApiLink = (baseUrl, queryParams, page) => {
  const queryString = serializeJsonApiQuery(queryParams, { page })
  return queryString ? `${baseUrl}?${queryString}` : baseUrl
}

/**
 * The prefix links start with: context.urlPrefixOverride, then context.urlPrefix, then the transport's
 * publicBaseUrl, then its mountPath, else ''.
 */
export function getUrlPrefix (context, scope) {
  // Links append '/<type>/<id>', so every prefix drops its trailing slashes.
  if (context?.urlPrefixOverride) {
    return String(context.urlPrefixOverride).replace(/\/+$/, '')
  }

  if (context?.urlPrefix) {
    return String(context.urlPrefix).replace(/\/+$/, '')
  }

  const publicBaseUrl = scope?.vars?.transport?.publicBaseUrl
  if (publicBaseUrl) {
    return String(publicBaseUrl).replace(/\/+$/, '')
  }

  return scope?.vars?.transport?.mountPath || ''
}

export function buildResourceUrl (context, scope, scopeName, id) {
  const urlPrefix = getUrlPrefix(context, scope)
  return `${urlPrefix}/${scopeName}/${encodeURIComponent(id)}`
}

export function buildRelationshipUrl (context, scope, scopeName, id, relationshipName, isRelationshipEndpoint = false) {
  const resourceUrl = buildResourceUrl(context, scope, scopeName, id)
  if (isRelationshipEndpoint) {
    return `${resourceUrl}/relationships/${relationshipName}`
  }
  return `${resourceUrl}/${relationshipName}`
}

export function buildCollectionUrl (context, scope, scopeName, queryString = '') {
  const urlPrefix = getUrlPrefix(context, scope)
  return `${urlPrefix}/${scopeName}${queryString}`
}
