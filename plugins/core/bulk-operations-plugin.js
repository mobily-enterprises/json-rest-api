import { RestApiValidationError } from '../../lib/rest-api-errors.js'
import { checkManyRowRequest, passManyRowRequest } from './rest-api-plugin-methods/many-row-common.js'

const DEFAULT_MAX_BULK_OPERATIONS = 1000

/**
 * HTTP routes for many-row writes: POST, PATCH and DELETE /<type>/bulk run
 * postMany, patchMany and deleteMany, one statement per chunk and all or
 * nothing. Programs call those methods directly; this plugin only exposes them
 * over HTTP with a request size limit.
 */
export const BulkOperationsPlugin = {
  name: 'bulk-operations',
  dependencies: ['rest-api'],

  async install ({ api, log, addHook, helpers, pluginOptions }) {
    const bulkOptions = pluginOptions || {}
    const { maxBulkOperations = DEFAULT_MAX_BULK_OPERATIONS } = bulkOptions
    const unknown = Object.keys(bulkOptions).filter(name => name !== 'maxBulkOperations')
    if (unknown.length) {
      throw new RestApiValidationError(`Unsupported bulk options: ${unknown.join(', ')}. Bulk routes are all-or-nothing and take only maxBulkOperations.`, { fields: unknown })
    }
    if (!Number.isSafeInteger(maxBulkOperations) || maxBulkOperations < 1) {
      throw new RestApiValidationError('maxBulkOperations must be a positive safe integer', { fields: ['maxBulkOperations'] })
    }

    log.info('Installing Bulk Operations plugin', { maxBulkOperations })

    // The body's data array and the answer asked for (?returning=full|minimal), checked once the caller may write.
    const bulkRequest = (body, queryString, { deletes = false } = {}) => {
      const query = new URLSearchParams(queryString)
      const unknown = [...new Set(query.keys())].filter(name => name !== 'returning')
      if (unknown.length) {
        throw new RestApiValidationError(`Bulk routes take no query parameter but returning: ${unknown.join(', ')}`, { fields: unknown })
      }
      const asked = query.getAll('returning')
      if (asked.length > 1) throw new RestApiValidationError('returning takes one value', { fields: ['returning'] })
      const returning = asked[0] ?? (deletes ? 'minimal' : 'full')
      if (deletes && returning !== 'minimal') {
        throw new RestApiValidationError("A bulk delete answers identifiers: returning must be 'minimal'", { fields: ['returning'] })
      }
      if (returning !== 'full' && returning !== 'minimal') {
        throw new RestApiValidationError("returning must be 'full' or 'minimal'", { fields: ['returning'] })
      }
      const rows = body?.data
      if (!Array.isArray(rows) || rows.length === 0) {
        throw new RestApiValidationError('A bulk request body is { data: [...] } with at least one entry', {
          fields: ['data'],
          violations: [{ field: 'data', rule: 'required_array', message: 'Must be a non-empty array' }]
        })
      }
      if (rows.length > maxBulkOperations) {
        throw new RestApiValidationError(`Bulk requests are limited to ${maxBulkOperations} entries`, {
          fields: ['data'],
          violations: [{ field: 'data', rule: 'max_items', message: `Cannot process more than ${maxBulkOperations} entries at once` }]
        })
      }
      return { rows, returning }
    }

    addHook('resource:added', 'bulkOperationsRoutes', { beforeFunction: 'registerScopeRoutes' }, async ({ context: { scopeName } }) => {
      const urlPrefix = api.vars.transport?.mountPath || ''
      const path = `${urlPrefix}/${scopeName}/bulk`
      const resource = () => api.resources[scopeName]

      // Body: { data: [resource objects] }; responds 201 { data: [records] }, or identifiers with ?returning=minimal.
      await api.addRoute({
        method: 'POST',
        path,
        handler: async ({ context, body, queryString }) => {
          await checkManyRowRequest({ scope: resource(), helpers, context, scopeName, operation: 'postMany', method: 'post' })
          const { returning } = bulkRequest(body, queryString)
          passManyRowRequest(context, 'postMany')
          const result = await resource().postMany({ document: body, format: 'jsonapi', returning }, context)
          return { statusCode: 201, body: result }
        }
      })

      // Body: { data: [resource objects with id] }; responds 200 { data: [records] }, or identifiers with ?returning=minimal.
      await api.addRoute({
        method: 'PATCH',
        path,
        handler: async ({ context, body, queryString }) => {
          await checkManyRowRequest({ scope: resource(), helpers, context, scopeName, operation: 'patchMany', method: 'patch' })
          const { returning } = bulkRequest(body, queryString)
          passManyRowRequest(context, 'patchMany')
          const result = await resource().patchMany({ document: body, format: 'jsonapi', returning }, context)
          return { statusCode: 200, body: result }
        }
      })

      // Body: { data: [{ type, id }] }; responds 200 { data: [the deleted identifiers] } (?returning=minimal, its only answer).
      await api.addRoute({
        method: 'DELETE',
        path,
        handler: async ({ context, body, queryString }) => {
          await checkManyRowRequest({ scope: resource(), helpers, context, scopeName, operation: 'deleteMany', method: 'delete' })
          const ids = bulkRequest(body, queryString, { deletes: true }).rows.map((identifier, index) => {
            if (identifier?.type !== scopeName || identifier.id === undefined || identifier.id === null) {
              throw new RestApiValidationError(`data[${index}] must be a resource identifier { type: '${scopeName}', id }`, { fields: [`data.${index}`] })
            }
            return identifier.id
          })
          passManyRowRequest(context, 'deleteMany')
          const result = await resource().deleteMany({ ids, returning: 'minimal' }, context)
          return { statusCode: 200, body: result }
        }
      })

      log.debug(`Added bulk operation routes for scope: ${scopeName}`)
    })

    log.info('Bulk Operations plugin installed successfully')
  }
}
