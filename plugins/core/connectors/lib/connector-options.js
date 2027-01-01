import { checkOption, isBoolean, isFunction, isPositiveSafeInteger, rejectUnknownOptions } from '../../../../lib/plugin-options.js'

const SHARED = ['mountPath', 'publicBaseUrl', 'strictContentType', 'handle404', 'httpValidators']
const EXPRESS = [...SHARED, 'requestSizeLimit', 'enableFileUploads', 'fileParser', 'fileParserOptions', 'router', 'middleware']
const FASTIFY = ['app', ...SHARED]
// Express options a Fastify host sets on its own instance instead.
const FASTIFY_HINTS = {
  requestSizeLimit: 'set the body limit on the Fastify instance: fastify({ bodyLimit })',
  enableFileUploads: 'the Fastify connector takes no multipart uploads',
  fileParser: 'the Fastify connector takes no multipart uploads',
  fileParserOptions: 'the Fastify connector takes no multipart uploads',
  router: 'register routes and hooks on the Fastify instance',
  middleware: 'register routes and hooks on the Fastify instance'
}
const EXPRESS_HINTS = { app: 'mount the routes on the app with api.http.express.mount(app) after installing' }
// What body-parser's limit reads (bytes.parse): a byte count, or digits and a unit; anything else it reads as no limit or as bytes.
const SIZE = /^\d+(\.\d+)?\s*(b|kb|mb|gb|tb|pb)?$/i
const isSize = value => isPositiveSafeInteger(value) || (typeof value === 'string' && SIZE.test(value.trim()) && parseFloat(value) > 0)
const UNITS = { kb: 2 ** 10, mb: 2 ** 20, gb: 2 ** 30, tb: 2 ** 40, pb: 2 ** 50 }
/**
 * A checked `requestSizeLimit` in bytes, exactly as body-parser reads it (bytes.parse): digits, spaces and a unit
 * other than b, or else the leading digits as bytes, so '1mb ' is 1 byte.
 */
export function sizeInBytes (value) {
  if (typeof value === 'number') return value
  const sized = value.match(/^(\d+(?:\.\d+)?) *(kb|mb|gb|tb|pb)$/i)
  return sized ? Math.floor(UNITS[sized[2].toLowerCase()] * parseFloat(sized[1])) : parseInt(value, 10)
}
const isMiddleware = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(name => name === 'beforeAll') && (value.beforeAll === undefined || (Array.isArray(value.beforeAll) && value.beforeAll.every(isFunction)))

/** The options both connectors take, checked when the connector installs. */
function checkShared (plugin, options) {
  checkOption(plugin, 'mountPath', options.mountPath, value => typeof value === 'string' && (value === '' || value.startsWith('/')), "a path starting with '/', such as '/api'")
  checkOption(plugin, 'publicBaseUrl', options.publicBaseUrl, value => typeof value === 'string', "a string such as 'https://api.example.com/api'")
  checkOption(plugin, 'strictContentType', options.strictContentType, isBoolean, 'true or false')
  checkOption(plugin, 'handle404', options.handle404, isBoolean, 'true or false')
  checkOption(plugin, 'httpValidators', options.httpValidators, isBoolean, 'true or false')
}

export function checkExpressOptions (options) {
  rejectUnknownOptions('ExpressPlugin', options, EXPRESS, EXPRESS_HINTS)
  checkShared('ExpressPlugin', options)
  checkOption('ExpressPlugin', 'requestSizeLimit', options.requestSizeLimit, isSize, "a positive byte count or a size such as '1mb' or '500kb'")
  checkOption('ExpressPlugin', 'enableFileUploads', options.enableFileUploads, isBoolean, 'true or false')
  checkOption('ExpressPlugin', 'fileParserOptions', options.fileParserOptions, value => value !== null && typeof value === 'object' && !Array.isArray(value), 'an object of parser options')
  checkOption('ExpressPlugin', 'router', options.router, value => isFunction(value) && isFunction(value.use), 'an Express router')
  checkOption('ExpressPlugin', 'middleware', options.middleware, isMiddleware, '{ beforeAll: [middleware functions] }')
}

export function checkFastifyOptions (options) {
  rejectUnknownOptions('FastifyPlugin', options, FASTIFY, FASTIFY_HINTS)
  checkShared('FastifyPlugin', options)
}
