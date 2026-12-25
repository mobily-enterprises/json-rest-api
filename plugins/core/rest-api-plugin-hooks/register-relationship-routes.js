import { parseJsonApiQuery } from '../lib/querying-writing/connectors-query-parser.js'

// The method checks the linkage inside a resource document, naming it
// data.relationships.<name>.data; the route body has it at data.
function atRouteBody (error, relationshipName) {
  const details = error?.code === 'REST_API_VALIDATION' ? error.details : undefined
  if (!details || typeof details !== 'object') return error
  const linkage = `data.relationships.${relationshipName}.data`
  const move = field => typeof field === 'string' && (field === linkage || field.startsWith(`${linkage}.`))
    ? `data${field.slice(linkage.length)}`
    : field
  error.details = {
    ...details,
    ...(Array.isArray(details.fields) ? { fields: details.fields.map(move) } : {}),
    ...(Array.isArray(details.violations) ? { violations: details.violations.map(violation => ({ ...violation, field: move(violation?.field) })) } : {})
  }
  return error
}

export default async function registerRelationshipRoutes ({ context, api, log }) {
  const { scopeName } = context
  const basePath = api.resources[scopeName].vars.transport?.mountPath || ''
  const scopePath = `${basePath}/${scopeName}`

  // Helper to create route handlers
  const createRouteHandler = (methodName) => {
    return async ({ params, body, queryString, context }) => {
      const scope = api.resources[scopeName]

      const methodParams = {
        id: params.id,
        relationshipName: params.relationshipName,
        format: 'jsonapi'
      }

      // Add query params for getRelated
      if (methodName === 'getRelated' && queryString) {
        methodParams.queryParams = parseJsonApiQuery(queryString)
      }

      // Add body data for write operations
      if (body && body.data !== undefined) {
        methodParams.relationshipData = body.data
      }

      try {
        return await scope[methodName](methodParams, context)
      } catch (error) {
        throw atRouteBody(error, params.relationshipName)
      }
    }
  }

  // Register relationship routes

  // GET /api/{scope}/{id}/relationships/{relationshipName}
  await api.addRoute({
    method: 'GET',
    path: `${scopePath}/:id/relationships/:relationshipName`,
    handler: createRouteHandler('getRelationship'),
    routeMeta: { kind: 'relationship', scopeName, operation: 'getRelationship' }
  })

  // GET /api/{scope}/{id}/{relationshipName}
  await api.addRoute({
    method: 'GET',
    path: `${scopePath}/:id/:relationshipName`,
    handler: createRouteHandler('getRelated'),
    routeMeta: { kind: 'relationship', scopeName, operation: 'getRelated' }
  })

  // POST /api/{scope}/{id}/relationships/{relationshipName}
  await api.addRoute({
    method: 'POST',
    path: `${scopePath}/:id/relationships/:relationshipName`,
    handler: createRouteHandler('postRelationship'),
    routeMeta: { kind: 'relationship', scopeName, operation: 'postRelationship' }
  })

  // PATCH /api/{scope}/{id}/relationships/{relationshipName}
  await api.addRoute({
    method: 'PATCH',
    path: `${scopePath}/:id/relationships/:relationshipName`,
    handler: createRouteHandler('patchRelationship'),
    routeMeta: { kind: 'relationship', scopeName, operation: 'patchRelationship' }
  })

  // DELETE /api/{scope}/{id}/relationships/{relationshipName}
  await api.addRoute({
    method: 'DELETE',
    path: `${scopePath}/:id/relationships/:relationshipName`,
    handler: createRouteHandler('deleteRelationship'),
    routeMeta: { kind: 'relationship', scopeName, operation: 'deleteRelationship' }
  })

  log.trace(`Registered relationship routes for scope: ${scopeName}`)
}
