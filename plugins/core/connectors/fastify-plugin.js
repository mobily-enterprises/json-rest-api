import { createContext } from './lib/request-helpers.js'
import { buildTransportRouteSchema } from './lib/transport-route-schemas.js'
import { checkFastifyOptions } from './lib/connector-options.js'
import {
  isWriteMethod,
  isAllowedWriteContentType,
  mergeResponseHeaders,
  acceptsJsonApi,
  getNotAcceptableErrorBody,
  getNotFoundErrorBody,
  getUnsupportedMediaTypeErrorBody,
  mapRestApiErrorToHttp
} from './lib/transport-http-helpers.js'
import {
  extractQueryString,
  buildTransportRequestData,
  createConnectorContext,
  runTransportRequestLifecycle,
  applyTransportResponseLifecycle,
  addWriteOutcomeToHttpErrors,
  buildTransportRejectionBody,
  executeConnectorRoute,
  logHttpRequestError,
  handleConnectorError
} from './lib/connector-core.js'
import { discardUnreadBody } from './lib/multipart-helpers.js'

function applyHeaders (reply, headers = {}) {
  const merged = mergeResponseHeaders({ vary: reply.getHeader('vary') }, headers, { vary: 'Accept' })
  for (const [headerName, headerValue] of Object.entries(merged)) {
    reply.header(headerName, headerValue)
  }
}

async function setJsonApiResponseType (request, reply, payload) {
  // Fastify adds a charset during serialization; normalize after that step.
  reply.header('Content-Type', 'application/vnd.api+json')
  // A refusal sent before anything read the body reads at most a bounded part of it.
  if (reply.statusCode >= 400) discardUnreadBody(request.raw, reply.raw)
  return payload
}

function registerJsonParsers (app) {
  const parse = (request, body, done) => {
    try { done(null, body === '' ? {} : JSON.parse(body)) } catch (error) {
      error.statusCode = 400
      error.type = 'entity.parse.failed'
      done(error)
    }
  }
  for (const contentType of ['application/json', 'application/vnd.api+json']) {
    if (app.hasContentTypeParser(contentType)) app.removeContentTypeParser(contentType)
    app.addContentTypeParser(contentType, { parseAs: 'string' }, parse)
  }
}

export const FastifyPlugin = {
  name: 'fastify',
  dependencies: ['rest-api'],

  async install ({ vars, helpers, pluginOptions, log, api, scopes, runHooks, addHook }) {
    const fastifyOptions = pluginOptions || {}
    const httpValidators = fastifyOptions.httpValidators ?? false
    const app = fastifyOptions.app

    if (!app || typeof app.route !== 'function') {
      throw new Error('FastifyPlugin requires a Fastify instance in pluginOptions.app.')
    }
    checkFastifyOptions(fastifyOptions)

    if (!api.http) {
      api.http = {}
    }
    api.http.fastify = { app }

    const mountPath = (fastifyOptions.mountPath ?? '').replace(/\/+$/, '')
    const publicBaseUrl = fastifyOptions.publicBaseUrl ?? ''
    const strictContentType = fastifyOptions.strictContentType !== false

    vars.transport = {
      type: 'fastify',
      matchAll: '*',
      mountPath,
      publicBaseUrl
    }

    const ensureContext = (request, reply) => {
      if (!request.jsonRestContext) {
        const requestData = buildTransportRequestData({
          method: request.method,
          url: request.url,
          path: request.url.split('?')[0],
          headers: request.headers,
          body: request.body,
          params: request.params,
          query: request.query
        })
        const { context } = createConnectorContext({
          request, reply, source: 'fastify', mountPath, publicBaseUrl, requestData, createContext
        })
        request.jsonRestContext = context
      }
      return request.jsonRestContext
    }
    const sendResponse = async (request, reply, status, body) => {
      const context = ensureContext(request, reply)
      body = addWriteOutcomeToHttpErrors(body, context)
      const headers = await applyTransportResponseLifecycle({ context, transportData: context.transport, status, body, runHooks })
      applyHeaders(reply, headers)
      return reply.code(status).type('application/vnd.api+json').send(body)
    }

    const buildFastifyHandler = ({ method, path, handler, routeMeta }) => {
      const routeSchema = buildTransportRouteSchema({ routeMeta, api })

      const fastifyErrorHandler = async (error, request, reply) => {
        const context = ensureContext(request, reply)
        await logHttpRequestError({
          error,
          context,
          log,
          scopes,
          routeMeta,
          api,
          method: request.method,
          path,
          message: 'Fastify request error'
        })

        const transportData = context.transport
        const { status, body, headers } = await handleConnectorError({
          error,
          context,
          transportData,
          runHooks,
          bodyLimit: request.routeOptions?.bodyLimit
        })

        applyHeaders(reply, headers)
        reply.type('application/vnd.api+json')
        // Serialized here: a body a response hook made unserializable would otherwise fail inside
        // Fastify, which answers it in its own format under the refusal's status.
        let payload
        try {
          payload = JSON.stringify(body)
        } catch (serializationError) {
          await logHttpRequestError({ error: serializationError, context, log, scopes, routeMeta, api, method: request.method, path, message: 'Fastify error response failed' })
          const failure = mapRestApiErrorToHttp(serializationError)
          reply.code(failure.status)
          return reply.send(JSON.stringify(addWriteOutcomeToHttpErrors(failure.body, context)))
        }
        reply.code(status)
        return reply.send(payload)
      }

      // The application's request hooks (where it authenticates) answer before anything about the body:
      // onRequest runs before the media-type check, the parser and the body limit.
      const onRequest = async (request, reply) => {
        const context = ensureContext(request, reply)
        const { rejected, handled } = await runTransportRequestLifecycle({ context, runHooks })
        if (rejected) {
          return sendResponse(request, reply, context.rejection.status || 500, buildTransportRejectionBody(context))
        }
        if (handled) return

        applyHeaders(reply)
        if (!acceptsJsonApi(request.headers?.accept)) {
          return sendResponse(request, reply, 406, getNotAcceptableErrorBody())
        }
      }

      const preParsing = async (request, reply, payload) => {
        if (request.jsonRestContext?.handled) return payload
        if (strictContentType && isWriteMethod(request.method) && !isAllowedWriteContentType(request.headers?.['content-type'])) {
          await sendResponse(request, reply, 415, getUnsupportedMediaTypeErrorBody({ contentType: request.headers['content-type'] }))
          return
        }
        return payload
      }

      // The request hooks ran before parsing; later stages see the parsed body.
      const preValidation = async (request) => {
        const context = request.jsonRestContext
        if (context) context.transport.request.body = request.body
      }

      return {
        method,
        url: path,
        ...(routeSchema
          ? {
              // The schema describes the body; the resource method validates it, after the application's
              // request hooks and its own permission decision, so no field error reaches a refused caller.
              schema: routeSchema,
              validatorCompiler: () => (payload) => ({ value: payload })
            }
          : {}),
        errorHandler: fastifyErrorHandler,
        onSend: setJsonApiResponseType,
        onRequest,
        preParsing,
        preValidation,
        handler: async (request, reply) => {
          const context = request.jsonRestContext
          if (context.handled) return
          const transportData = context.transport

          const outcome = await executeConnectorRoute({
            api,
            httpValidators,
            method,
            handler,
            queryString: extractQueryString(request?.raw?.url || request?.url || ''),
            headers: request.headers,
            params: request.params,
            body: request.body,
            context,
            transportData,
            routeMeta,
            helpers,
            mountPath,
            publicBaseUrl,
            runHooks
          })

          applyHeaders(reply, outcome.headers)
          reply.type('application/vnd.api+json')

          if (outcome.location) {
            reply.header('Location', outcome.location)
          }

          if (outcome.status === 204) {
            reply.code(204)
            return reply.send()
          }

          reply.code(outcome.status)
          return reply.send(outcome.body)
        }
      }
    }

    const pendingRoutes = []
    let registerRoute = route => pendingRoutes.push(route)
    app.register(async (instance) => {
      registerJsonParsers(instance)
      registerRoute = route => instance.route(route)
      for (const route of pendingRoutes.splice(0)) registerRoute(route)

      if (fastifyOptions.handle404 !== false) {
        instance.register(async (fallback) => {
          const route = buildFastifyHandler({
            method: 'GET',
            handler: async ({ context }) => ({
              statusCode: 404,
              body: getNotFoundErrorBody(context.transport.request.method, context.transport.request.path)
            })
          })
          fallback.setErrorHandler(route.errorHandler)
          fallback.addHook('onSend', setJsonApiResponseType)
          fallback.addHook('onRequest', route.onRequest)
          fallback.addHook('preParsing', route.preParsing)
          fallback.setNotFoundHandler({ preValidation: route.preValidation }, route.handler)
        }, { prefix: mountPath })
      }
    })

    addHook('addRoute', 'fastifyRouteCreator', {}, async ({ context }) => {
      // Fastify's '*' matches every path of the host; keep the wildcard under mountPath.
      const paths = context.path === vars.transport.matchAll && mountPath ? [mountPath, `${mountPath}/*`] : [context.path]
      for (const path of paths) registerRoute(buildFastifyHandler({ ...context, path }))
      log.trace(`Fastify route created: ${context.method} ${paths.join(', ')}`)
    })

    log.info('Fastify plugin initialized successfully')
  }
}
