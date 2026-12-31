import { mergeResponseHeaders } from './connectors/lib/transport-http-helpers.js'
import { checkOption, isBoolean, isStringArray, rejectUnknownOptions } from '../../lib/plugin-options.js'

const listsWildcard = origin => origin === '*' || (Array.isArray(origin) && origin.some(listsWildcard))
const isOrigin = origin => typeof origin === 'string' || origin instanceof RegExp || typeof origin === 'function' ||
  (Array.isArray(origin) && origin.every(isOrigin))
const CORS_OPTIONS = ['origin', 'credentials', 'methods', 'allowedHeaders', 'exposedHeaders', 'maxAge', 'optionsSuccessStatus']

// A mistyped name would fall back to origin '*'; a list given as a string would fail every preflight or response.
function checkCorsOptions (options) {
  rejectUnknownOptions('CorsPlugin', options, CORS_OPTIONS)
  checkOption('CorsPlugin', 'origin', options.origin, origin => origin === false || isOrigin(origin), "'*', an origin string, a RegExp, a function, an array of those, or false")
  checkOption('CorsPlugin', 'credentials', options.credentials, isBoolean, 'true or false')
  checkOption('CorsPlugin', 'methods', options.methods, isStringArray, "an array of strings such as ['GET', 'POST']")
  for (const name of ['allowedHeaders', 'exposedHeaders']) {
    checkOption('CorsPlugin', name, options[name], isStringArray, "an array of header names such as ['Content-Type']")
  }
  checkOption('CorsPlugin', 'maxAge', options.maxAge, value => Number.isSafeInteger(value) && value >= 0, 'a whole number of seconds, 0 or more')
  checkOption('CorsPlugin', 'optionsSuccessStatus', options.optionsSuccessStatus, value => Number.isInteger(value) && value >= 200 && value <= 299, 'a 2xx status code such as 204')
}

export const CorsPlugin = {
  name: 'rest-api-cors',
  dependencies: ['rest-api'],

  async install ({ api, addHook, vars, log, pluginOptions = {} }) {
    if (!vars.transport) throw new Error('CorsPlugin requires an HTTP connector to be installed first')
    checkCorsOptions(pluginOptions)

    const corsConfig = {
      origin: pluginOptions.origin ?? '*',
      credentials: pluginOptions.credentials ?? false,
      methods: pluginOptions.methods ?? ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: pluginOptions.allowedHeaders ?? [
        'Content-Type', 'Authorization', 'X-Requested-With', 'X-HTTP-Method-Override', 'Accept', 'Origin'
      ],
      exposedHeaders: pluginOptions.exposedHeaders ?? ['X-Total-Count', 'X-Page-Count', 'Link', 'Location'],
      maxAge: pluginOptions.maxAge ?? 86400,
      optionsSuccessStatus: pluginOptions.optionsSuccessStatus ?? 204
    }
    if (corsConfig.credentials && listsWildcard(corsConfig.origin)) {
      throw new Error("CorsPlugin cannot combine origin '*' with credentials: true; list the allowed origins, or pass a RegExp or function that matches only them")
    }
    vars.cors = corsConfig
    const originDecision = Symbol('corsOriginDecision')
    // A private copy per configured RegExp, so its lastIndex never carries over from the caller's
    // or from an earlier request. vars.cors is this same object, read per request: changing its members
    // changes the policy (replacing vars.cors does not), and a pattern changed in place by compile() gets a new copy.
    const originPatterns = new WeakMap()
    const testOrigin = (pattern, origin) => {
      let copy = originPatterns.get(pattern)
      if (copy?.source !== pattern.source || copy.flags !== pattern.flags) {
        originPatterns.set(pattern, copy = new RegExp(pattern.source, pattern.flags))
      }
      copy.lastIndex = 0
      return copy.test(origin)
    }

    async function isOriginAllowed (origin, allowedOrigin) {
      if (!origin) return allowedOrigin === '*' && !corsConfig.credentials
      // A credentialed wildcard would echo any site's Origin. Only the bare wildcard policy answers `null`
      // (sandboxed and file pages), with the same literal `*` every caller gets; an echoed `null` needs a literal entry.
      if (allowedOrigin === '*') return !corsConfig.credentials && (origin !== 'null' || corsConfig.origin === '*')
      if (typeof allowedOrigin === 'string') return allowedOrigin === origin
      if (Array.isArray(allowedOrigin)) {
        for (const candidate of allowedOrigin) if (await isOriginAllowed(origin, candidate)) return true
        return false
      }
      if (origin === 'null') return false
      if (allowedOrigin instanceof RegExp) return testOrigin(allowedOrigin, origin)
      if (typeof allowedOrigin === 'function') return !!(await allowedOrigin(origin))
      return false
    }

    async function allowRequestOrigin (context) {
      if (!(originDecision in context)) {
        // If the predicate throws, the error response must not retry or grant access.
        context[originDecision] = false
        context[originDecision] = await isOriginAllowed(context.transport.request.headers?.origin, corsConfig.origin)
      }
      return context[originDecision]
    }

    await api.addRoute({
      method: 'OPTIONS',
      path: vars.transport.matchAll,
      handler: async ({ context }) => {
        if (!await allowRequestOrigin(context)) {
          return {
            statusCode: 403,
            body: { errors: [{ status: '403', code: 'REST_API_CORS_ORIGIN', title: 'Forbidden', detail: 'CORS origin not allowed' }] }
          }
        }
        return {
          statusCode: corsConfig.optionsSuccessStatus,
          headers: {
            'Access-Control-Allow-Methods': corsConfig.methods.join(', '),
            'Access-Control-Allow-Headers': corsConfig.allowedHeaders.join(', '),
            'Access-Control-Max-Age': String(corsConfig.maxAge)
          },
          body: null
        }
      }
    })

    // Answers from the transport's request and response alone.
    addHook('transport:response', 'cors-headers', { recordBlind: true }, async ({ context }) => {
      const { request, response } = context.transport || {}
      if (!request || !response) return

      const wildcard = corsConfig.origin === '*' && !corsConfig.credentials
      // Responses without a matching Origin must also have the correct cache key.
      if (!wildcard) response.headers = mergeResponseHeaders(response.headers, { vary: 'Origin' })
      if (!await allowRequestOrigin(context)) return

      const headers = { 'Access-Control-Allow-Origin': wildcard ? '*' : request.headers.origin }
      if (corsConfig.credentials) headers['Access-Control-Allow-Credentials'] = 'true'
      if (corsConfig.exposedHeaders.length) headers['Access-Control-Expose-Headers'] = corsConfig.exposedHeaders.join(', ')
      response.headers = mergeResponseHeaders(response.headers, headers)
    })

    log.info('CORS plugin installed', { origin: corsConfig.origin, credentials: corsConfig.credentials, methods: corsConfig.methods })
  }
}
