import { RestApiPayloadError, RestApiValidationError } from '../../lib/rest-api-errors.js'
import { checkManyRowRequest, passManyRowRequest, refuseDuplicateIds } from './rest-api-plugin-methods/many-row-common.js'
import { isReservedQueryParameter } from './lib/querying-writing/connectors-query-parser.js'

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

    // Routes added for them now would sit behind their /:id routes, so PATCH /<type>/bulk would reach the record 'bulk'.
    const declared = Object.keys(api.resources)
    if (declared.length) {
      throw new Error(`Install BulkOperationsPlugin before declaring resources: resources declared earlier get no bulk routes (already declared: ${declared.join(', ')})`)
    }

    log.info('Installing Bulk Operations plugin', { maxBulkOperations })

    // The body's data array and the answer asked for (?returning=full|minimal), checked once the caller may write.
    const bulkRequest = (body, queryString, { deletes = false } = {}) => {
      const query = new URLSearchParams(queryString)
      // A query refusal is a 400 at its parameter, as every other query parameter refusal is. As on resource
      // routes, only JSON:API's reserved names (a-z only) are refused; utm_source or _t is the application's.
      const unknown = [...new Set(query.keys())].filter(name => name !== 'returning' && isReservedQueryParameter(name))
      if (unknown.length) {
        throw new RestApiPayloadError(`Bulk routes accept only the 'returning' query parameter; remove ${unknown.map(name => `'${name}'`).join(', ')}`, { parameter: unknown[0] })
      }
      const refuseReturning = message => {
        throw new RestApiPayloadError(message, { parameter: 'returning' })
      }
      const asked = query.getAll('returning')
      if (asked.length > 1) refuseReturning('returning takes one value')
      const returning = asked[0] ?? (deletes ? 'minimal' : 'full')
      if (deletes && returning !== 'minimal') refuseReturning("A bulk delete answers identifiers: returning must be 'minimal'")
      if (returning !== 'full' && returning !== 'minimal') refuseReturning("returning must be 'full' or 'minimal'")
      const rows = body?.data
      if (!Array.isArray(rows) || rows.length === 0) {
        const message = `A bulk request body is { data: [...] } with at least one entry${body && typeof body === 'object' && Object.hasOwn(body, 'operations') ? "; 'operations' is no longer accepted" : ''}`
        throw new RestApiValidationError(message, {
          fields: ['data'],
          violations: [{ field: 'data', rule: 'required_array', message }]
        })
      }
      if (rows.length > maxBulkOperations) {
        const message = `At most ${maxBulkOperations} entries per bulk request; send the rest in further requests`
        throw new RestApiValidationError(message, {
          fields: ['data'],
          violations: [{ field: 'data', rule: 'max_items', message }]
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
        routeMeta: { kind: 'bulk', scopeName, operation: 'postMany' },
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
        routeMeta: { kind: 'bulk', scopeName, operation: 'patchMany' },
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
        routeMeta: { kind: 'bulk', scopeName, operation: 'deleteMany' },
        handler: async ({ context, body, queryString }) => {
          await checkManyRowRequest({ scope: resource(), helpers, context, scopeName, operation: 'deleteMany', method: 'delete' })
          const ids = bulkRequest(body, queryString, { deletes: true }).rows.map((identifier, index) => {
            if (identifier?.type !== scopeName || identifier.id === undefined || identifier.id === null) {
              throw new RestApiValidationError(`data[${index}] must be a resource identifier { type: '${scopeName}', id }`, { fields: [`data.${index}`] })
            }
            return identifier.id
          })
          // Refused here, where each id is still its body entry, so the answer points at the repeated one.
          refuseDuplicateIds(ids, helpers.getStorageAdapter(scopeName), 'data', { atRow: true })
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
