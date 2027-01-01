import { throwMissingPackage } from '../../../lib/missing-package.js'
import onHeaders from 'on-headers'
import { parse as parseContentType } from 'content-type'
import { getOperationDiagnosticContext } from '../../../lib/error-context.js'
import { createContext } from './lib/request-helpers.js'
import { createEnhancedLogger } from '../../../lib/enhanced-logger.js'
import { checkExpressOptions, sizeInBytes } from './lib/connector-options.js'
import {
  isWriteMethod,
  isAllowedWriteContentType,
  isMultipartContentType,
  mergeResponseHeaders,
  acceptsJsonApi,
  getNotAcceptableErrorBody,
  getNotFoundErrorBody,
  getUnsupportedMediaTypeErrorBody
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
import { discardRefusedBody, discardUnreadBody, refusedBodyReadLimit, takesFileUploads } from './lib/multipart-helpers.js'

export const ExpressPlugin = {
  name: 'express',
  dependencies: ['rest-api'],

  async install ({ vars, helpers, pluginOptions, log, scopes, api, runHooks, addHook }) {
    // Dynamic import for Express
    let express
    try {
      express = (await import('express')).default
    } catch (error) {
      throwMissingPackage('express', 'express',
        'Express.js is required for HTTP server functionality. This is a peer dependency.', error)
    }
    const expressOptions = pluginOptions || {}
    const httpValidators = expressOptions.httpValidators ?? false
    checkExpressOptions(expressOptions)

    // Initialize express namespace
    if (!api.http) {
      api.http = {}
    }
    api.http.express = {}

    const mountPath = (expressOptions.mountPath ?? '').replace(/\/+$/, '')
    const publicBaseUrl = expressOptions.publicBaseUrl ?? ''
    const strictContentType = expressOptions.strictContentType !== false
    const requestSizeLimit = expressOptions.requestSizeLimit ?? '1mb'

    if (expressOptions.enableFileUploads === true && !api.rest?.registerFileDetector) {
      throw new Error('ExpressPlugin: enableFileUploads: true needs FileHandlingPlugin, installed before ExpressPlugin')
    }

    // Set transport information for other plugins
    vars.transport = {
      type: 'express',
      matchAll: '*', // Express wildcard pattern for matching all routes
      mountPath, // Resource routes start with it
      publicBaseUrl,
      // FileHandlingPlugin refuses to install after a connector that would have parsed uploads.
      fileUploads: expressOptions.enableFileUploads !== false
    }

    // Register file detector if enabled
    if (expressOptions.enableFileUploads !== false && api.rest?.registerFileDetector) {
      const parserLib = expressOptions.fileParser || 'busboy'
      const parserOptions = expressOptions.fileParserOptions || {}

      let detector

      if (parserLib === 'busboy') {
        const { createBusboyDetector } = await import('./lib/busboy-detector.js')
        detector = createBusboyDetector(parserOptions)
      } else if (parserLib === 'formidable') {
        const { createFormidableDetector } = await import('./lib/formidable-detector.js')
        detector = createFormidableDetector(parserOptions)
      } else if (typeof parserLib === 'function') detector = await parserLib(parserOptions)
      else throw new Error('fileParser must be busboy, formidable, or a detector factory')

      if (!detector?.name || typeof detector.detect !== 'function' || typeof detector.parse !== 'function') {
        throw new Error('File detector must have name, detect() and parse()')
      }

      if (detector) {
        api.rest.registerFileDetector({
          name: `express-${detector.name}`,
          detect: (params, context) => {
            if (!context || !context.raw || !context.raw.req) return false
            const detectParams = { ...params, _expressReq: context.raw.req }
            return detector.detect(detectParams)
          },
          parse: (params, context) => {
            const parseParams = { ...params, _expressReq: context.raw.req, _expressRes: context.raw.res }
            return detector.parse(parseParams)
          }
        })
        log.info(`Express plugin registered file detector: ${detector.name}`)
      }
    }

    // Create Express routers
    const router = expressOptions.router || express.Router()
    const notFoundRouter = express.Router()

    const isApiPath = path => !mountPath || path === mountPath || path.startsWith(`${mountPath}/`)
    const allowsMultipart = () => expressOptions.enableFileUploads !== false && !!api.rest?.fileDetectors?.length
    const ensureContext = (req, res) => {
      if (!req.context || !req.transportData) {
        const requestData = buildTransportRequestData({
          method: req.method,
          url: req.url,
          path: req.path,
          headers: req.headers,
          body: req.body,
          params: req.params,
          query: req.query
        })
        const { context, transportData } = createConnectorContext({
          request: req,
          reply: res,
          source: 'express',
          mountPath,
          publicBaseUrl,
          requestData,
          createContext,
          urlPrefixOverride: req.urlPrefixOverride
        })
        req.context = context
        req.transportData = transportData
      }
      return { context: req.context, transportData: req.transportData }
    }
    const connectorEtag = Symbol('connectorEtag')
    const applyHeaders = (res, headers) => {
      const merged = mergeResponseHeaders({ vary: res.getHeader('Vary') }, headers, { vary: 'Accept' })
      if (merged.etag !== undefined) res[connectorEtag] = merged.etag
      return res.set(merged)
    }
    const sendResponse = async (req, res, status, body) => {
      const { context, transportData } = ensureContext(req, res)
      body = addWriteOutcomeToHttpErrors(body, context)
      const headers = await applyTransportResponseLifecycle({ context, transportData, status, body, runHooks })
      applyHeaders(res, headers)
      return res.status(status).type('application/vnd.api+json').json(body)
    }
    router.use((req, res, next) => next(isApiPath(req.path) ? undefined : 'router'))
    if (expressOptions.middleware?.beforeAll) router.use(...expressOptions.middleware.beforeAll)
    router.use((req, res, next) => {
      // If-None-Match is not implemented: Express must not answer 304 from its own check.
      Object.defineProperty(req, 'fresh', { value: false, configurable: true })
      onHeaders(res, function () {
        // Only the connector's validator is sent, never Express's generated weak tag.
        if ((httpValidators && req.method === 'PUT') || this.getHeader('ETag') !== res[connectorEtag]) this.removeHeader('ETag')
        // A refusal sent before anything read the body reads at most a bounded part of it.
        if (this.statusCode >= 400) discardUnreadBody(req, this)
        if (String(this.getHeader('Content-Type')).split(';')[0] === 'application/vnd.api+json') {
          // Express adds a charset during JSON serialization; JSON:API forbids it.
          this.setHeader('Content-Type', 'application/vnd.api+json')
        }
      })
      next()
    })

    // The application's request hooks (where it authenticates) answer before anything about the body:
    // they read only headers, so the media type, parser and size limit run after them.
    const handleTransportRequest = async (req, res, next) => {
      const { context } = ensureContext(req, res)
      const { rejected, handled } = await runTransportRequestLifecycle({
        context,
        runHooks
      })

      if (rejected) {
        return sendResponse(req, res, context.rejection.status || 500, buildTransportRejectionBody(context))
      }

      if (handled) {
        return
      }

      res.vary('Accept')
      if (!acceptsJsonApi(req.get('Accept'))) {
        return sendResponse(req, res, 406, getNotAcceptableErrorBody())
      }

      next()
    }
    router.use((req, res, next) => {
      handleTransportRequest(req, res, next).catch(next)
    })

    // Reject unsupported media types before a body parser can report a syntax error.
    if (strictContentType) {
      router.use((req, res, next) => {
        if (isWriteMethod(req.method) && !isAllowedWriteContentType(req.get('Content-Type'), { allowMultipart: allowsMultipart() })) {
          sendResponse(req, res, 415, getUnsupportedMediaTypeErrorBody({ allowMultipart: allowsMultipart(), contentType: req.get('Content-Type') })).catch(next)
          return
        }
        next()
      })
    }

    // body-parser reads all of a body it refuses as too large before it answers. A declared length over the
    // limit is refused here, unread, as body-parser words it; a body found too large while reading is answered
    // once a bounded amount more has been read, and the connection then closes.
    const jsonTypes = ['application/json', 'application/vnd.api+json']
    const parseJson = express.json({ limit: requestSizeLimit, strict: false, type: jsonTypes })
    const sizeLimit = sizeInBytes(requestSizeLimit)
    const tooLarge = length => Object.assign(new Error('request entity too large'), {
      status: 413, statusCode: 413, expose: true, type: 'entity.too.large', expected: length, length, limit: sizeLimit
    })
    // What body-parser answers before it reads (RFC 7159: a JSON body is UTF-8, UTF-16 or UTF-32).
    const readsCharset = req => {
      let charset
      try { charset = parseContentType(req).parameters.charset } catch {}
      return (charset || 'utf-8').toLowerCase().startsWith('utf-')
    }
    router.use((req, res, next) => {
      // A body already read (by a host's own parser: body-parser 1 marks it, 2 checks the stream), of another type,
      // or of a charset body-parser refuses unread is left to body-parser, which answers it as before.
      if (req._body || (req.complete && !req.readable) || !req.is(jsonTypes) || !readsCharset(req)) return parseJson(req, res, next)
      const identity = (req.headers['content-encoding'] || 'identity').toLowerCase() === 'identity'
      const declared = req.headers['content-length'] === undefined ? undefined : Number(req.headers['content-length'])
      if (identity && declared > sizeLimit) return next(tooLarge(declared))
      let settled = false
      const done = error => { if (!settled) { settled = true; next(error) } }
      parseJson(req, res, done)
      // Raw bytes past the limit and the bound: the parser refused (a compressed body inflates to at least as much).
      if (!settled && req.readableFlowing) discardRefusedBody(req, res, { limit: sizeLimit + refusedBodyReadLimit, onOver: () => done(tooLarge(declared)) })
    })
    router.use((req, res, next) => {
      // The request hooks ran before parsing; later stages see the parsed body.
      if (req.transportData) req.transportData.request.body = req.body
      next()
    })

    // Express tries a router's layers one by one, so with every route on one router each request would test
    // every resource's routes. On a router of its own, each run of routes whose path starts with a literal
    // segment after the mount path is split by that segment, and a request tries only its segment's routes;
    // a route with any other path keeps its place between the runs. OPTIONS still tries every route in turn,
    // so Express's own answer (its Allow header) is unchanged. A caller's router keeps every route on it.
    const ownsRouter = !expressOptions.router
    const literalSegment = /^[A-Za-z0-9_-]+$/
    const splitsRoutes = ownsRouter && mountPath.split('/').slice(1).every(segment => literalSegment.test(segment))
    const routerOptions = { caseSensitive: router.caseSensitive, strict: router.strict }
    const segmentKey = segment => router.caseSensitive ? segment : segment.toLowerCase()
    const firstSegment = path => path.startsWith(`${mountPath}/`) ? path.slice(mountPath.length + 1).split('/', 1)[0] : undefined
    const optionsRoutes = splitsRoutes ? express.Router(routerOptions) : router
    const routes = splitsRoutes ? express.Router(routerOptions) : router
    let segmentRun
    if (splitsRoutes) router.use((req, res, next) => (req.method === 'OPTIONS' ? optionsRoutes : routes)(req, res, next))
    // A handle with no path is middleware for every path.
    const addLayer = (target, method, path, handle) => path === undefined ? target.use(handle) : target[method](path, handle)
    const addRouteLayer = (method, path, handle) => {
      addLayer(optionsRoutes, method, path, handle)
      if (!splitsRoutes) return
      const segment = typeof path === 'string' ? firstSegment(path) : undefined
      if (segment === undefined || !literalSegment.test(segment)) {
        segmentRun = undefined
        addLayer(routes, method, path, handle)
        return
      }
      if (!segmentRun) {
        const run = segmentRun = new Map()
        routes.use((req, res, next) => {
          const requested = firstSegment(req.path)
          const requestedRoutes = requested === undefined ? undefined : run.get(segmentKey(requested))
          if (requestedRoutes) requestedRoutes(req, res, next)
          else next()
        })
      }
      let segmentRoutes = segmentRun.get(segmentKey(segment))
      if (!segmentRoutes) segmentRun.set(segmentKey(segment), segmentRoutes = express.Router(routerOptions))
      segmentRoutes[method](path, handle)
    }

    /**
     * Error handler - maps REST API errors to HTTP responses
     */
    const handleError = async (error, req, res, routeMeta) => {
      const { context, transportData } = ensureContext(req, res)
      await logHttpRequestError({
        error,
        context,
        log,
        scopes,
        routeMeta,
        api,
        method: req.method,
        path: req.route?.path,
        message: 'HTTP request error'
      })

      const { status, body: errorResponse, headers } = await handleConnectorError({
        error,
        context,
        transportData,
        runHooks
      })

      applyHeaders(res, headers)
      res.status(status).type('application/vnd.api+json').json(errorResponse)
    }

    /**
     * Listen to addRoute hook to create Express routes
     */
    addHook('addRoute', 'expressRouteCreator', {}, async ({ context }) => {
      const { method, path, handler, routeMeta } = context

      try {
        // Never rejects: Express 4 ignores a handler's promise, and the match-all middleware does not await it.
        const expressHandler = async (req, res, next) => {
          try {
            const { context, transportData } = ensureContext(req, res)
            const multipart = allowsMultipart() && isMultipartContentType(req.get('Content-Type'))
            const hasFileFields = multipart && api.rest[takesFileUploads]?.(routeMeta?.scopeName) === true
            const uploadRoute = hasFileFields && routeMeta.kind === 'resource' && ['post', 'put', 'patch'].includes(routeMeta.operation)
            // Only a write to a resource with file fields parses a multipart body; any other route of the API would
            // drop the form unread, so it refuses multipart as Fastify does. A custom route may read the body itself.
            if (multipart && !uploadRoute && strictContentType && routeMeta && isWriteMethod(req.method)) {
              // The refusal names a resource without file fields; one with them takes uploads on its own writes only.
              await sendResponse(req, res, 415, getUnsupportedMediaTypeErrorBody({
                contentType: req.get('Content-Type'),
                ...(hasFileFields ? { uploadPath: `${mountPath}/${routeMeta.scopeName}` } : { resourceType: routeMeta.scopeName })
              }))
              return
            }

            const outcome = await executeConnectorRoute({
              api,
              httpValidators,
              method: req.method,
              handler,
              queryString: extractQueryString(req.url),
              headers: req.headers,
              params: req.params,
              body: uploadRoute ? { data: { type: routeMeta.scopeName, attributes: {} } } : req.body,
              context,
              transportData,
              routeMeta,
              helpers,
              mountPath,
              publicBaseUrl,
              runHooks
            })
            applyHeaders(res, outcome.headers)

            res.set('Content-Type', 'application/vnd.api+json')

            if (outcome.location) {
              res.set('Location', outcome.location)
            }

            if (outcome.status === 204) {
              res.sendStatus(204)
            } else if (outcome.serialized) {
              res.status(outcome.status).send(outcome.body)
            } else {
              res.status(outcome.status).json(outcome.body)
            }
          } catch (error) {
            // A failure of the error response itself (a hook's unserializable body) goes to the final handler.
            await handleError(error, req, res, routeMeta).catch(next)
          }
        }

        if (path === vars.transport.matchAll) {
          // CORS must also match unknown paths; router.use needs an explicit method check.
          const methodSpecificMiddleware = (req, res, next) => {
            if (req.method.toLowerCase() === method.toLowerCase()) {
              expressHandler(req, res, next)
            } else {
              next()
            }
          }
          addRouteLayer(method.toLowerCase(), undefined, methodSpecificMiddleware)
        } else {
          // Resource routes already contain the mount path.
          addRouteLayer(method.toLowerCase(), path, expressHandler)
        }
      } catch (routeError) {
        try {
          await createEnhancedLogger(log).logError('Express route registration failed', routeError, {
            ...getOperationDiagnosticContext(context, {
              phase: 'routeRegistration',
              method,
              scopeName: routeMeta?.scopeName,
              backend: api.knex?.instance?.client?.config?.client
            }),
            path
          })
        } catch { /* Diagnostic failure must not replace the registration failure. */ }
        throw routeError
      }

      const logPath = path === vars.transport.matchAll
        ? '(all paths)'  // router.use() with no path matches everything
        : path
      log.trace(`Express route created: ${method} ${logPath}`)
    })

    const finalRouter = express.Router()
    finalRouter.use(router)
    // Catch parser, request-hook and route-matching errors on Express 4 and 5.
    finalRouter.use((error, req, res, next) => {
      if (res.headersSent) return next(error)
      handleError(error, req, res).catch(next)
    })

    // Set up 404 handler in separate router (unless disabled)
    if (expressOptions.handle404 !== false) {
      const handleNotFound = async (req, res, next) => {
        if (isApiPath(req.path)) {
          await sendResponse(req, res, 404, getNotFoundErrorBody(req.method, req.path))
        } else {
          next()
        }
      }
      notFoundRouter.use((req, res, next) => {
        handleNotFound(req, res, next).catch(error => handleError(error, req, res).catch(next))
      })
    }

    // Store routers in api.http.express namespace
    api.http.express.router = finalRouter
    api.http.express.notFoundRouter = notFoundRouter

    // Allow other plugins to add middleware before 404 handler
    const beforeNotFoundMiddleware = []
    api.http.express.beforeNotFound = (middleware) => {
      beforeNotFoundMiddleware.push(middleware)
    }

    // Add convenient mounting method
    api.http.express.mount = (app, path = '') => {
      // Mount main router with all routes
      app.use(path, finalRouter)

      // Mount any middleware that should come before 404
      beforeNotFoundMiddleware.forEach(middleware => {
        app.use(path, middleware)
      })

      // Mount 404 handler router after all other routes (if enabled)
      if (expressOptions.handle404 !== false) {
        app.use(path, notFoundRouter)
      }

      log.info(`Express routes mounted at ${path || '/'}`)
    }

    log.info('Express plugin initialized successfully')
  }
}
