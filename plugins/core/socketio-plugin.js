import { throwMissingPackage } from '../../lib/missing-package.js'
import { randomUUID } from 'node:crypto'
import { createEnhancedLogger } from '../../lib/enhanced-logger.js'
import { errorMessage, getOperationDiagnosticContext, isRestApiError, writeErrorOrigin } from '../../lib/error-context.js'
import { RestApiError, RestApiValidationError } from '../../lib/rest-api-errors.js'
import { queryConstraint } from './lib/querying/query-constraint.js'
import { betweenBoundsRefusal } from './lib/querying-writing/request-contracts.js'

const pendingRoomChanges = new WeakMap()
// Answers the client may see carry the library's code and message; see clientError.
const refusal = (message, code, extra) => Object.assign(new RestApiError(message, code), extra)

// Only the library's own errors carry messages meant for clients; any other
// error (a driver's can repeat SQL and stored values) answers generically, as HTTP does.
// A library error also gives what HTTP tells by status and pointer: a resource
// refusal's subtype, and the fields and violations a validation refusal names.
function clientError (error, code, message) {
  if (!isRestApiError(writeErrorOrigin(error))) return { code, message }
  const read = name => {
    try { return error[name] } catch { return undefined /* Invalid error metadata must not prevent rejection. */ }
  }
  const errorCode = read('code')
  const answer = { code: typeof errorCode === 'string' && errorCode ? errorCode : code, message: errorMessage(error) || message }
  const subtype = read('subtype')
  if (typeof subtype === 'string' && subtype) answer.subtype = subtype
  const details = clientDetails(read('details'))
  if (details) answer.details = details
  return answer
}

// Field names and violation texts only: never an error's other details, which can hold stored values.
function clientDetails (details) {
  try {
    const fields = details?.fields
    if (!Array.isArray(fields) || !fields.length || !fields.every(field => typeof field === 'string')) return undefined
    const violations = (Array.isArray(details.violations) ? details.violations : [])
      .filter(entry => typeof entry?.field === 'string' && typeof entry.message === 'string')
      .map(({ field, rule, message }) => ({ field, ...(typeof rule === 'string' ? { rule } : {}), message }))
    return { fields: [...fields], violations }
  } catch {
    return undefined
  }
}
// Ids a many-row write matches against one subscription per query.
const MANY_ROW_MATCH_CHUNK = 1000

// Preserve room mutation order when an adapter completes joins/leaves asynchronously.
async function changeRoom (socket, method, room) {
  const previous = pendingRoomChanges.get(socket) || Promise.resolve()
  const pending = previous.catch(() => {}).then(() => socket[method](room))
  pendingRoomChanges.set(socket, pending)
  try {
    await pending
  } finally {
    if (pendingRoomChanges.get(socket) === pending) pendingRoomChanges.delete(socket)
  }
}

function normalizeAuthContext (auth) {
  if (!auth) return null
  if (typeof auth !== 'object') return null
  const normalized = { ...auth }
  if (normalized.userId !== undefined && normalized.userId !== null) {
    normalized.userId = String(normalized.userId)
  }
  if (normalized.roles && !Array.isArray(normalized.roles)) {
    normalized.roles = [normalized.roles]
  }
  return normalized
}

// A match needs only ids: the empty fieldset skips linkage reads, getters and computed fields.
const matchQueryParams = (scopeName, filters, size) =>
  ({ filters, fields: { [scopeName]: '' }, include: [], page: { size } })

async function matchesSubscription ({ subscription, scopeName, id, transaction, api, scopes, log }) {
  try {
    const result = await api.resources[scopeName].query({
      format: 'jsonapi',
      transaction,
      queryParams: matchQueryParams(scopeName, subscription.filters, 1),
      [queryConstraint]: { scopeName, values: { id } }
    }, { ...subscription.context, auth: subscription.auth })
    return result.data.some(record => record.type === scopeName && String(record.id) === String(id))
  } catch (error) {
    try {
      await createEnhancedLogger(log, { schemaInfo: scopes[scopeName]?.vars?.schemaInfo })
        .warn('Socket.IO subscription query failed', {
          ...getOperationDiagnosticContext({ transaction }, {
            phase: 'subscriptionMatch', method: 'query', scopeName, backend: api.knex?.instance?.client?.config?.client
          }),
          subscriptionId: subscription.id,
          error
        })
    } catch { /* Warning failure must preserve the existing non-match result. */ }
    return false
  }
}

// A key equal for subscriptions whose match query is the same: equal filters,
// auth and context. Undefined when a value is not plain data (a function, a
// class instance, a symbol key), which then runs its own query.
function subscriptionSignature ({ filters, auth, context }) {
  const ancestors = new Set()
  const encode = value => {
    if (value === undefined) return 'u'
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
    if (typeof value === 'number') return `n${value}`
    if (typeof value === 'bigint') return `b${value}`
    if (typeof value !== 'object' || ancestors.has(value)) return undefined
    if (value instanceof Date) return `d${value.getTime()}`
    const prototype = Object.getPrototypeOf(value)
    const array = Array.isArray(value)
    if (!array && prototype !== Object.prototype && prototype !== null) return undefined
    const keys = Object.keys(value)
    if (Reflect.ownKeys(value).length !== keys.length + (array ? 1 : 0)) return undefined
    ancestors.add(value)
    const parts = []
    for (const key of array ? keys : keys.sort()) {
      const part = encode(value[key])
      if (part === undefined) return undefined
      parts.push(`${JSON.stringify(key)}:${part}`)
    }
    ancestors.delete(value)
    return array ? `[${parts.join(',')}]` : `{${parts.join(',')}}`
  }
  try {
    return encode([filters, auth, context])
  } catch {
    return undefined
  }
}

// One match per signature for the subscriptions of one write, before or after it.
function sharedMatches () {
  const results = new Map()
  return (subscription, match) => {
    const signature = subscriptionSignature(subscription)
    if (signature === undefined) return match()
    if (!results.has(signature)) results.set(signature, match())
    return results.get(signature)
  }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const invalidOption = (field, message) => new RestApiValidationError(message, { fields: [field] })

function refuseUnknownOptions (options, supported, label, prefix) {
  const unknown = Object.keys(options).filter(name => !supported.includes(name))
  if (unknown.length) {
    throw new RestApiValidationError(`Unsupported ${label} options: ${unknown.join(', ')} (supported: ${supported.join(', ')})`,
      { fields: unknown.map(name => `${prefix}${name}`) })
  }
}

// An option that is null or absent takes its default.
function readOptionObject (value, field) {
  if (value === undefined || value === null) return {}
  if (!isObject(value)) throw invalidOption(field, `${field} must be an object`)
  return value
}

// Defaults; maxTotal is unset unless the application sets it.
const SUBSCRIPTION_LIMITS = { maxPerSocket: 100, maxPerUser: 500, maxTotal: undefined }

function readSubscriptionLimits (options) {
  refuseUnknownOptions(options, Object.keys(SUBSCRIPTION_LIMITS), 'subscriptions', 'subscriptions.')
  const limits = {}
  for (const [name, fallback] of Object.entries(SUBSCRIPTION_LIMITS)) {
    const value = options[name] === undefined ? fallback : options[name]
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
      throw new RestApiValidationError(`subscriptions.${name} must be a positive safe integer`, { fields: [`subscriptions.${name}`] })
    }
    limits[name] = value
  }
  return limits
}

const AUTH_OPTIONS = ['authenticate', 'requireAuth', 'allowClientProvidedAuth', 'anonymousContext', 'onAuthenticationFailed']

function readAuthOptions (options) {
  const auth = readOptionObject(options, 'auth')
  refuseUnknownOptions(auth, AUTH_OPTIONS, 'auth', 'auth.')
  // Anonymous sockets only when the application says so.
  const { authenticate = null, requireAuth = true, allowClientProvidedAuth = false, anonymousContext = null, onAuthenticationFailed = null } = auth
  for (const [name, value] of Object.entries({ authenticate, onAuthenticationFailed })) {
    if (value !== null && typeof value !== 'function') throw invalidOption(`auth.${name}`, `auth.${name} must be a function or null`)
  }
  for (const [name, value] of Object.entries({ requireAuth, allowClientProvidedAuth })) {
    if (typeof value !== 'boolean') throw invalidOption(`auth.${name}`, `auth.${name} must be true or false`)
  }
  if (anonymousContext !== null && !isObject(anonymousContext)) {
    throw invalidOption('auth.anonymousContext', "auth.anonymousContext must be an object, such as { userId: 'guest' }, or null")
  }
  return { authenticate, requireAuth, allowClientProvidedAuth, anonymousContext, onAuthenticationFailed }
}

// `path` and `cors`, in plugin options under `transport` and in startSocketServer options.
function readTransportOptions ({ path, cors }, prefix) {
  if (path != null && (typeof path !== 'string' || path === '')) throw invalidOption(`${prefix}path`, `${prefix}path must be a nonempty string`)
  if (cors != null && !isObject(cors)) {
    throw invalidOption(`${prefix}cors`, `${prefix}cors must be an object, such as { origin: ['https://app.example.com'] }`)
  }
}

// false, like null, starts without Redis; false in startSocketServer options also overrides the plugin's.
function readRedisOptions ({ redis, redisAdapter }) {
  if (redis != null && redis !== false && !isObject(redis)) {
    throw invalidOption('redis', "redis must be an object of Redis createClient options, such as { url: 'redis://localhost:6379' }, or null")
  }
  if (redisAdapter != null && !isObject(redisAdapter)) throw invalidOption('redisAdapter', "redisAdapter must be an object, such as { key: 'billing' }")
}

const PLUGIN_OPTIONS = ['auth', 'subscriptions', 'transport', 'redis', 'redisAdapter']
const START_OPTIONS = ['auth', 'path', 'cors', 'redis', 'redisAdapter']

function buildConfig (pluginOptions) {
  const options = readOptionObject(pluginOptions, 'SocketIOPlugin options')
  refuseUnknownOptions(options, PLUGIN_OPTIONS, 'SocketIOPlugin', '')
  const transport = readOptionObject(options.transport, 'transport')
  refuseUnknownOptions(transport, ['path', 'cors'], 'transport', 'transport.')
  readTransportOptions(transport, 'transport.')
  readRedisOptions(options)
  return {
    auth: readAuthOptions(options.auth),
    subscriptions: readSubscriptionLimits(readOptionObject(options.subscriptions, 'subscriptions')),
    transport
  }
}

// Start options override plugin options and are read by the same rules.
function readStartOptions (startOptions, pluginOptions) {
  const options = readOptionObject(startOptions, 'startSocketServer options')
  refuseUnknownOptions(options, START_OPTIONS, 'startSocketServer', '')
  readTransportOptions(options, '')
  readRedisOptions(options)
  return { options, auth: readAuthOptions({ ...pluginOptions.auth, ...readOptionObject(options.auth, 'auth') }) }
}

// The driver's error stays the cause, and its code stays on the refusal for callers that read it.
function redisConnectError (error) {
  const refusal = new Error(`Socket.IO could not connect to Redis with the redis option: ${errorMessage(error).replace(/\.$/, '')}; ` +
    'check redis.url or redis.socket and the credentials', { cause: error })
  let code
  try { code = error?.code } catch { /* Invalid error metadata must not replace the startup failure. */ }
  if (code !== undefined) refusal.code = code
  return refusal
}

const ORIGIN_REFUSED = 'Origin not allowed'

// `allowed` follows the cors package's origin option: true or '*', a string, a RegExp, or an array of strings and RegExps.
function originMatches (origin, allowed) {
  if (allowed === true || allowed === '*') return true
  return (Array.isArray(allowed) ? allowed : [allowed]).some(entry => entry instanceof RegExp ? entry.test(origin) : entry === origin)
}

// engine.io calls this for every handshake, WebSocket included, which CORS alone does not cover.
function createOriginCheck (allowed) {
  return (req, callback) => {
    let answered = false
    const answer = admit => {
      if (answered) return
      answered = true
      if (admit) callback(null, true)
      else callback(ORIGIN_REFUSED, false)
    }
    const { origin, host } = req.headers
    if (origin === undefined) return answer(true)
    try {
      const url = new URL(origin)
      if (url.origin !== origin) return answer(false)
      if (host && url.host === new URL(`${url.protocol}//${host}`).host) return answer(true)
      if (typeof allowed !== 'function') return answer(originMatches(origin, allowed))
      allowed(origin, (error, value) => answer(!error && originMatches(origin, value)))
    } catch (error) {
      if (answered) throw error
      answer(false)
    }
  }
}

async function authenticateSocket ({ socket, api, helpers, log, config }) {
  const { authenticate, allowClientProvidedAuth, anonymousContext, requireAuth, onAuthenticationFailed } = config.auth

  try {
    let authContext = null

    if (authenticate) {
      authContext = await authenticate({ socket, api, helpers, log })
    } else if (allowClientProvidedAuth && socket.handshake.auth && typeof socket.handshake.auth === 'object') {
      authContext = socket.handshake.auth
    } else if (anonymousContext) {
      authContext = anonymousContext
    }

    const normalized = normalizeAuthContext(authContext)
    if (!normalized && requireAuth) {
      throw refusal('Authentication required', 'AUTHENTICATION_REQUIRED')
    }

    return normalized
  } catch (error) {
    if (onAuthenticationFailed) {
      try {
        await onAuthenticationFailed({ socket, error, log })
      } catch (hookError) {
        try {
          await log.error('socketio auth failure handler threw error', {
            ...getOperationDiagnosticContext({}, { phase: 'authenticationFailureHook', method: 'socketAuthenticate', backend: 'socketio' }), error: hookError
          })
        } catch { /* A diagnostic failure must not replace the authentication rejection. */ }
      }
    }
    throw error
  }
}

async function validateSubscriptionFilters (filters, scope, resource) {
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) {
    throw refusal('Filters must be an object', 'INVALID_FILTERS')
  }
  if (Object.keys(filters).length === 0) return {}
  // Every compiled resource has a search schema, empty when it declares no search fields.
  const { searchSchemaStructure, searchSchemaInstance } = scope.vars.schemaInfo
  for (const key of Object.keys(filters)) {
    if (!Object.hasOwn(searchSchemaStructure, key)) {
      throw refusal(`Unknown filter '${key}'`, 'INVALID_FILTERS')
    }
  }
  const { validatedObject, errors } = await searchSchemaInstance.patch(filters)
  if (errors && Object.keys(errors).length) {
    const entries = Object.values(errors)
    const violations = entries.map(entry => ({ field: `filters.${entry.field}`, rule: entry.code || 'invalid_value', message: entry.message }))
    throw refusal(`Invalid filter '${entries[0].field}': ${entries[0].message}`, 'INVALID_FILTERS', {
      details: { fields: violations.map(entry => entry.field), violations }
    })
  }
  // The query contract's between rule, so a subscription is refused as the same query would be.
  const unbounded = betweenBoundsRefusal(searchSchemaStructure, validatedObject)
  if (unbounded) {
    const violation = { field: `filters.${unbounded.key}`, rule: 'BETWEEN_BOUNDS', message: unbounded.message }
    throw refusal(`Invalid filter '${unbounded.key}': ${unbounded.message}`, 'INVALID_FILTERS', { details: { fields: [violation.field], violations: [violation] } })
  }
  return validatedObject
}

const subscriptionLimitError = limit => refusal(`Subscription limit reached for this ${limit}`, 'SUBSCRIPTION_LIMIT')

// The subscriptions held on this server's sockets, in total and by user id. A
// socket without a user id counts toward the total and its own limit only. The
// Redis adapter does not share these counts: each server caps its own sockets.
function createSubscriptionCounts () {
  const held = new Map()
  const perUser = new Map()
  const userOf = socket => socket.data.auth?.userId ?? null
  return {
    // The limit one more subscription on `socket` would pass ('connection', 'user', 'server'), or null.
    limitFor (socket, { maxPerSocket, maxPerUser, maxTotal }) {
      if (socket.data.subscriptions.length >= maxPerSocket) return 'connection'
      const user = userOf(socket)
      if (user !== null && (perUser.get(user) || 0) >= maxPerUser) return 'user'
      if (maxTotal !== undefined && held.size >= maxTotal) return 'server'
      return null
    },
    hold (socket, subscription) {
      const user = userOf(socket)
      held.set(subscription, user)
      if (user !== null) perUser.set(user, (perUser.get(user) || 0) + 1)
    },
    // Releasing twice, as a disconnect during a room join can, releases once.
    release (subscription) {
      if (!held.has(subscription)) return
      const user = held.get(subscription)
      held.delete(subscription)
      if (user === null) return
      const count = perUser.get(user) - 1
      if (count) perUser.set(user, count)
      else perUser.delete(user)
    }
  }
}

// `admissions`, when given, counts the subscriptions that reach the hooks and permission checks.
async function registerSubscription ({ socket, data, api, scopes, runHooks, log, config, counts, admissions }) {
  let scope, scopeName
  try {
    // Checks that do not depend on the resource come first; past them, a caller
    // without query permission learns nothing about the resource's filters.
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw refusal('Subscription must be an object', 'INVALID_SUBSCRIPTION')
    }
    for (const key of Object.keys(data)) {
      if (!['resource', 'filters', 'subscriptionId'].includes(key)) {
        throw refusal(`Subscription option '${key}' is not supported`, 'UNSUPPORTED_OPTION')
      }
    }
    const { resource, filters = {}, subscriptionId = randomUUID() } = data
    if (!resource || typeof resource !== 'string') {
      throw refusal('Resource is required', 'RESOURCE_REQUIRED')
    }
    if (typeof subscriptionId !== 'string' || subscriptionId.trim() === '') {
      throw refusal('Subscription ID must be a nonempty string', 'INVALID_SUBSCRIPTION_ID')
    }
    if (!filters || typeof filters !== 'object' || Array.isArray(filters)) {
      throw refusal('Filters must be an object', 'INVALID_FILTERS')
    }
    // Checked again after the awaits below, which concurrent subscribes share.
    const limit = counts.limitFor(socket, config.subscriptions)
    if (limit) throw subscriptionLimitError(limit)
    const candidate = Object.hasOwn(scopes, resource) ? scopes[resource] : undefined
    if (!candidate?.vars?.schemaInfo) {
      throw refusal(`Resource '${resource}' not found`, 'RESOURCE_NOT_FOUND')
    }
    scope = candidate
    scopeName = resource
    if (admissions) admissions.count++
    const auth = socket.data.auth || null
    // The hook supplies the subscriber context the permission check reads, so it
    // runs first, on the filters as sent; they are validated after the check.
    const subscription = { id: subscriptionId, resource, filters, auth, context: {}, createdAt: new Date() }
    await runHooks('subscriptionFilters', { subscription, auth })
    if (subscription.id !== subscriptionId || subscription.resource !== resource) {
      throw refusal('subscriptionFilters may change filters, not subscription identity', 'INVALID_SUBSCRIPTION')
    }
    if (!subscription.context || typeof subscription.context !== 'object' || Array.isArray(subscription.context)) {
      throw refusal('Subscription context must be an object', 'INVALID_SUBSCRIPTION_CONTEXT')
    }
    // The method-level check: the filters are not validated yet. The admission
    // query below makes the record-stage check with the validated filters.
    await scope.checkPermissions({
      method: 'query',
      originalContext: { ...subscription.context, auth: subscription.auth, scopeName: resource, queryParams: { filters: subscription.filters } },
      stage: 'request'
    })
    subscription.filters = await validateSubscriptionFilters(subscription.filters, scope, resource)
    // The query each notification runs, matching no row: a subscription its
    // subscriber context cannot query (missing ownership context, a refusing
    // row policy) is refused now rather than admitted and never notified.
    await api.resources[resource].query({
      format: 'jsonapi',
      queryParams: matchQueryParams(resource, subscription.filters, 1),
      [queryConstraint]: { scopeName: resource, idsQuery: [] }
    }, { ...subscription.context, auth: subscription.auth })
    subscription.generation = randomUUID()

    if (!socket.connected) throw refusal('Socket disconnected during subscription', 'SOCKET_DISCONNECTED')
    const subscriptions = socket.data.subscriptions
    if (subscriptions.some(item => item.id === subscriptionId)) {
      throw refusal('Subscription ID is already active', 'SUBSCRIPTION_EXISTS')
    }
    const limitNow = counts.limitFor(socket, config.subscriptions)
    if (limitNow) throw subscriptionLimitError(limitNow)
    // Reserve capacity before awaiting an adapter's room join.
    subscriptions.push(subscription)
    counts.hold(socket, subscription)
    try {
      await changeRoom(socket, 'join', `${resource}:updates`)
      if (!socket.connected) {
        // A late adapter join can recreate the disconnected socket's membership entry.
        await socket.adapter.delAll(socket.id)
        throw refusal('Socket disconnected during subscription', 'SOCKET_DISCONNECTED')
      }
    } catch (error) {
      const index = subscriptions.indexOf(subscription)
      if (index !== -1) subscriptions.splice(index, 1)
      counts.release(subscription)
      throw error
    }
    try {
      await log.info(`Socket ${socket.id} subscribed to ${resource}`, {
        ...getOperationDiagnosticContext({}, { phase: 'subscriptionReady', method: 'subscribe', scopeName, backend: 'socketio' }), subscriptionId
      })
    } catch { /* Logging cannot undo a subscription already installed in its room. */ }
    return { subscriptionId, resource, filters: subscription.filters, status: 'active' }
  } catch (error) {
    // Only a successfully resolved resource supplies diagnostic field policy.
    try {
      await createEnhancedLogger(log, { schemaInfo: scope?.vars?.schemaInfo })
        .error('Socket.IO subscribe error', {
          ...getOperationDiagnosticContext({}, { phase: 'admission', method: 'subscribe', scopeName, backend: 'socketio' }), operation: 'subscribe', error
        })
    } catch { /* Logging must not replace the subscription rejection. */ }
    throw error
  }
}

const subscriptionError = error => clientError(error, 'SUBSCRIBE_ERROR', 'Subscription failed')

async function handleRestoreSubscriptions ({ socket, subscriptions, api, scopes, runHooks, log, config, counts }) {
  const restored = []
  const failed = []
  const admissions = { count: 0 }
  const { maxPerSocket } = config.subscriptions

  for (const sub of subscriptions) {
    // Past a limit, or past as many admissions as the socket allows (failed
    // ones count), an entry is refused without validation, hooks, permission
    // checks, queries or a diagnostic, so a long list costs no more than its reply.
    const limit = counts.limitFor(socket, config.subscriptions) ?? (admissions.count >= maxPerSocket ? 'connection' : null)
    if (limit) {
      failed.push({ subscriptionId: sub?.subscriptionId || null, error: subscriptionError(subscriptionLimitError(limit)) })
      continue
    }
    try {
      const response = await registerSubscription({
        socket,
        data: sub,
        api,
        scopes,
        runHooks,
        log,
        config,
        counts,
        admissions
      })
      restored.push(response.subscriptionId)
    } catch (error) {
      failed.push({
        subscriptionId: sub?.subscriptionId || null,
        error: subscriptionError(error)
      })
    }
  }

  return { restored, failed }
}

// The sockets of each resource's room, fetched at most once per delivery run: a
// commit's notices share one fetch per room. A failed fetch is not kept, so the
// room's next notice fetches again.
function roomSockets (io) {
  const rooms = new Map()
  return async scopeName => {
    if (!rooms.has(scopeName)) {
      rooms.set(scopeName, new Map((await io.in(`${scopeName}:updates`).fetchSockets()).map(socket => [socket.id, socket])))
    }
    return rooms.get(scopeName)
  }
}

async function performBroadcast ({ method, scopeName, id, isCreate, recipients, api, scopes, io, log, socketsOf = roomSockets(io) }) {
  if (!io || recipients.length === 0) return
  const scope = api.resources[scopeName]
  const sockets = await socketsOf(scopeName)

  for (const recipient of recipients) {
    const socket = sockets.get(recipient.socketId)
    const subscription = socket?.data.subscriptions?.find(item =>
      item.resource === scopeName && item.id === recipient.subscriptionId && item.generation === recipient.generation
    )
    if (!subscription) continue
    try {
      await scope.checkPermissions({
        method: 'query',
        originalContext: { ...subscription.context, auth: subscription.auth, scopeName, id, queryParams: { filters: subscription.filters } }
      })
    } catch (error) {
      try {
        await createEnhancedLogger(log, { schemaInfo: scopes[scopeName]?.vars?.schemaInfo })
          .warn('Socket.IO notification permission check failed', {
            ...getOperationDiagnosticContext({}, {
              phase: 'notificationPermission', method: 'query', scopeName, backend: api.knex?.instance?.client?.config?.client
            }),
            subscriptionId: subscription.id,
            error
          })
      } catch { /* Warning failure must not interrupt delivery to other recipients. */ }
      continue
    }

    let type = 'resource.updated'
    if (method === 'delete') type = 'resource.deleted'
    else if (method === 'post' || (method === 'put' && isCreate)) type = 'resource.created'
    const notification = {
      type,
      resource: scopeName,
      id: String(id),
      action: method,
      subscriptionId: subscription.id,
      meta: { timestamp: new Date().toISOString() }
    }
    if (method === 'delete') notification.deletedRecord = { id: String(id) }
    socket.emit('subscription.update', notification)
  }
}

export const SocketIOPlugin = {
  name: 'socketio',
  dependencies: ['rest-api'],

  async install ({ api, addHook, log, scopes, helpers, vars, runHooks, pluginOptions = {} }) {
    log = createEnhancedLogger(log)
    const config = buildConfig(pluginOptions)
    pluginOptions ??= {}
    const counts = createSubscriptionCounts()
    const pendingChanges = new WeakMap()
    const pendingBroadcasts = new WeakMap()

    let Server
    try {
      ({ Server } = await import('socket.io'))
    } catch (error) {
      throwMissingPackage('socket.io', 'socketio', 'Socket.IO is required for WebSocket support. This is a peer dependency.', error)
    }

    let io
    let starting = false
    // The default in-memory adapter of the server this plugin started, while it is still in place.
    let localAdapter

    // With the in-memory adapter its rooms map is the index fetchSockets reads,
    // kept by socket.io on join, leave and disconnect: no entry, no socket to
    // fetch. Any other adapter (Redis) can hold the room on another server,
    // and its room changes reach this one with no guarantee, so it fetches.
    const roomIsEmpty = scopeName => {
      const adapter = io.sockets.adapter
      return adapter === localAdapter && !adapter.rooms.get(`${scopeName}:updates`)?.size
    }

    async function logRedisWarning (message, details) {
      try { await log.warn(message, details) } catch { /* Diagnostic writers must not escape Redis event handlers. */ }
    }

    async function logSocketInfo (message, details) {
      try { await log.info(message, details) } catch { /* Information logs must not interrupt socket event handling. */ }
    }

    async function closeRedisClient (role, client) {
      const diagnostic = getOperationDiagnosticContext({}, { phase: 'redisShutdown', method: 'socketioShutdown', backend: 'redis' })
      try {
        if (client.isOpen) await client.close()
      } catch (error) {
        await logRedisWarning('Socket.IO Redis shutdown failed', { ...diagnostic, role, error })
      }
    }

    api.startSocketServer = async (server, startSocketOptions) => {
      const { options: startOptions, auth: authConfig } = readStartOptions(startSocketOptions, pluginOptions)
      if (starting) throw new Error('Socket.IO server is already starting; wait for that startSocketServer call to finish')
      if (io) throw new Error('Socket.IO server is already started; close api.io before starting it again')
      const redisConfig = startOptions.redis ?? pluginOptions.redis ?? null
      const redisAdapterOptions = startOptions.redisAdapter ?? pluginOptions.redisAdapter

      const defaultPath = vars.transport?.mountPath ? `${vars.transport.mountPath}/socket.io` : '/socket.io'
      const path = startOptions.path || config.transport.path || defaultPath
      const cors = startOptions.cors || config.transport.cors
      const allowRequest = createOriginCheck(cors?.origin)

      let redisClients
      let createAdapter
      let pendingConnections = []
      // Set while the Redis clients are created and connect: a failure then is the redis option's.
      let connecting = false
      starting = true
      try {
        if (redisConfig) {
          let createClient
          try {
            ({ createClient } = await import('redis'))
          } catch (error) {
            throwMissingPackage('redis', 'socketio', 'Redis is required for Socket.IO horizontal scaling. This is a peer dependency.', error)
          }

          try {
            ({ createAdapter } = await import('@socket.io/redis-adapter'))
          } catch (error) {
            throwMissingPackage('@socket.io/redis-adapter', 'socketio',
              'Socket.IO Redis adapter is required for horizontal scaling. This is a peer dependency.', error)
          }

          connecting = true
          const pubClient = createClient(redisConfig)
          redisClients = { pubClient }
          redisClients.subClient = pubClient.duplicate()
          const diagnostic = getOperationDiagnosticContext({}, { phase: 'redisConnect', method: 'socketioStart', backend: 'redis' })
          for (const [role, client] of Object.entries(redisClients)) {
            client.on('error', error => logRedisWarning('Socket.IO Redis connection error', { ...diagnostic, role, error }))
          }
          // Async wrappers retain both attempts even if connect throws synchronously.
          pendingConnections = Object.values(redisClients).map(async client => client.connect())
          await Promise.all(pendingConnections)
          connecting = false
        }

        const socketServer = new Server({ path, cors, allowRequest, transports: ['websocket', 'polling'] })
        if (redisClients) {
          socketServer.adapter(createAdapter(redisClients.pubClient, redisClients.subClient, redisAdapterOptions))
          await logSocketInfo('Socket.IO configured with Redis adapter', getOperationDiagnosticContext({}, {
            phase: 'redisConnect', method: 'socketioStart', backend: 'redis'
          }))
        }
        socketServer.attach(server)
        io = socketServer
        localAdapter = redisClients ? undefined : io.sockets.adapter
        vars.socketIORedisClients = redisClients
        vars.socketIO = io
        api.io = io
        config.auth = authConfig
      } catch (error) {
        const errors = [error]
        for (const client of Object.values(redisClients || {})) {
          try {
            if (client.isOpen) await client.destroy()
          } catch (cleanupError) {
            errors.push(cleanupError)
          }
        }
        // Failed destruction may leave an attempt pending; do not wait for it forever.
        if (errors.length > 1) {
          throw new AggregateError(errors, connecting
            ? 'Socket.IO could not connect to Redis with the redis option, and closing its clients failed'
            : 'Socket.IO Redis setup and cleanup failed', { cause: error })
        }
        await Promise.allSettled(pendingConnections)
        throw connecting ? redisConnectError(error) : error
      } finally {
        starting = false
      }

      const socketServer = io
      server.once('close', () => {
        if (io !== socketServer) return
        io = undefined
        localAdapter = undefined
        delete api.io
        vars.socketIO = undefined
        vars.socketIORedisClients = undefined
        for (const [role, client] of Object.entries(redisClients || {})) closeRedisClient(role, client)
      })

      io.use(async (socket, next) => {
        try {
          const authContext = await authenticateSocket({ socket, api, helpers, log, config })
          socket.data.auth = authContext
          socket.data.subscriptions = []
          next()
        } catch (error) {
          try {
            await log.warn('Socket.IO authentication failed', {
              ...getOperationDiagnosticContext({}, { phase: 'authentication', method: 'socketAuthenticate', backend: 'socketio' }), error
            })
          } catch { /* The client must still receive the authentication rejection. */ }
          // Socket.IO gives `data` to the client's connect_error, so it can tell a code from another.
          const { message, ...data } = clientError(error, 'AUTHENTICATION_FAILED', 'Authentication failed')
          next(Object.assign(new Error(message, { cause: error }), { data }))
        }
      })

      io.on('connection', (socket) => {
        logSocketInfo(`Socket connected: ${socket.id}`, {
          ...getOperationDiagnosticContext({}, { phase: 'socketConnected', method: 'socketConnect', backend: 'socketio' }),
          userId: socket.data.auth?.userId ?? null
        })

        socket.emit('connected', {
          socketId: socket.id,
          serverTime: new Date().toISOString()
        })

        socket.on('subscribe', async (payload, callback) => {
          callback = typeof callback === 'function' ? callback : null
          try {
            const result = await registerSubscription({
              socket,
              data: payload,
              api,
              scopes,
              runHooks,
              log,
              config,
              counts
            })

            if (callback) callback({ success: true, data: result })
            else socket.emit('subscription.created', result)
          } catch (error) {
            const response = { error: subscriptionError(error) }
            if (callback) callback(response)
            else socket.emit('subscription.error', response.error)
          }
        })

        socket.on('unsubscribe', async (payload, callback) => {
          callback = typeof callback === 'function' ? callback : null
          // Without an acknowledgement a refusal arrives as an event, as subscribe's does.
          const refuse = error => callback ? callback({ error }) : socket.emit('unsubscribe.error', error)
          let scopeName
          try {
            const subscriptionId = payload?.subscriptionId
            if (!subscriptionId) {
              refuse({ code: 'MISSING_SUBSCRIPTION_ID', message: 'Subscription ID is required' })
              return
            }

            const subscription = socket.data.subscriptions?.find(item => item.id === subscriptionId)
            if (!subscription) {
              refuse({ code: 'SUBSCRIPTION_NOT_FOUND', message: 'Subscription not found' })
              return
            }
            scopeName = subscription.resource

            socket.data.subscriptions.splice(socket.data.subscriptions.indexOf(subscription), 1)
            counts.release(subscription)
            const hasOther = socket.data.subscriptions
              .some((sub) => sub.resource === subscription.resource)
            if (!hasOther) {
              await changeRoom(socket, 'leave', `${subscription.resource}:updates`)
            }

            await logSocketInfo(`Socket ${socket.id} unsubscribed from ${subscription.resource}`, {
              ...getOperationDiagnosticContext({}, { phase: 'subscriptionRemoved', method: 'unsubscribe', scopeName, backend: 'socketio' }), subscriptionId
            })
            if (callback) callback({ success: true })
            else socket.emit('subscription.removed', { subscriptionId })
          } catch (error) {
            try {
              await createEnhancedLogger(log, { schemaInfo: scopes[scopeName]?.vars?.schemaInfo }).error('Socket.IO unsubscribe error', {
                ...getOperationDiagnosticContext({}, { phase: 'subscriptionRemoval', method: 'unsubscribe', scopeName, backend: 'socketio' }), error
              })
            } catch { /* Report the room failure even when diagnostics fail. */ }
            refuse(clientError(error, 'UNSUBSCRIBE_ERROR', 'Unsubscribe failed'))
          }
        })

        socket.on('restore-subscriptions', async (payload, callback) => {
          callback = typeof callback === 'function' ? callback : null
          const refuse = error => callback ? callback({ error }) : socket.emit('restore-subscriptions.error', error)
          try {
            const subscriptions = payload?.subscriptions
            if (!Array.isArray(subscriptions)) {
              refuse({ code: 'INVALID_DATA', message: 'Subscriptions must be an array' })
              return
            }

            const result = await handleRestoreSubscriptions({
              socket,
              subscriptions,
              api,
              scopes,
              runHooks,
              log,
              config,
              counts
            })

            // The per-entry refusals in `failed` reach a client without an acknowledgement too.
            if (callback) callback({ success: true, ...result })
            else socket.emit('subscriptions.restored', result)
          } catch (error) {
            try {
              await log.error('Socket.IO restore subscriptions error', {
                ...getOperationDiagnosticContext({}, { phase: 'subscriptionRestore', method: 'restoreSubscriptions', backend: 'socketio' }), error
              })
            } catch { /* Report the restore failure even when diagnostics fail. */ }
            refuse(clientError(error, 'RESTORE_ERROR', 'Subscription restore failed'))
          }
        })

        socket.on('disconnect', (reason) => {
          for (const subscription of socket.data.subscriptions) counts.release(subscription)
          logSocketInfo(`Socket disconnected: ${socket.id}`, {
            ...getOperationDiagnosticContext({}, { phase: 'socketDisconnected', method: 'socketDisconnect', backend: 'socketio' }),
            reason,
            subscriptionCount: socket.data.subscriptions?.length || 0
          })
        })
      })

      await logSocketInfo('Socket.IO server started', {
        ...getOperationDiagnosticContext({}, { phase: 'socketStartup', method: 'socketioStart', backend: 'socketio' }), path
      })
      return io
    }

    // The single-write hooks match subscriptions with queries of their own and
    // never read the write's records, so they make no write read its row.
    addHook('beforeDataCall', 'socketio-capture-before', { batch: true, recordBlind: true }, async ({ context }) => {
      pendingChanges.delete(context)
      if (!io || !['post', 'put', 'patch', 'delete', 'postRelationship', 'deleteRelationship'].includes(context.method)) return
      const { scopeName, id, transaction } = context
      const candidates = []
      const shared = sharedMatches()
      const sockets = roomIsEmpty(scopeName) ? [] : await io.in(`${scopeName}:updates`).fetchSockets()
      for (const socket of sockets) {
        for (const subscription of socket.data.subscriptions || []) {
          if (subscription.resource !== scopeName) continue
          const before = context.method !== 'post' && !(context.method === 'put' && context.isCreate) && id != null &&
            await shared(subscription, () => matchesSubscription({ subscription, scopeName, id, transaction, api, scopes, log }))
          candidates.push({ socketId: socket.id, subscription, before })
        }
      }
      pendingChanges.set(context, candidates)
    })

    addHook('finish', 'socketio-broadcast', { batch: true, recordBlind: true }, async ({ context }) => {
      const candidates = pendingChanges.get(context)
      if (!candidates) return
      pendingChanges.delete(context)
      const { scopeName, id, transaction, isCreate } = context
      if (!io || id == null || id === '') return
      const method = ['postRelationship', 'deleteRelationship'].includes(context.method) ? 'patch' : context.method
      const recipients = []
      const shared = sharedMatches()
      for (const { socketId, subscription, before } of candidates) {
        const after = method !== 'delete' && await shared(subscription, () => matchesSubscription({ subscription, scopeName, id, transaction, api, scopes, log }))
        if (before || after) recipients.push({ socketId, subscriptionId: subscription.id, generation: subscription.generation })
      }
      if (recipients.length === 0) return
      // Capture operation values now; callers may reuse or mutate their context.
      const change = { method, scopeName, id, isCreate, recipients }
      if (transaction) {
        if (!pendingBroadcasts.has(transaction)) pendingBroadcasts.set(transaction, [])
        pendingBroadcasts.get(transaction).push(change)
      } else {
        await performBroadcast({ ...change, api, scopes, io, log })
      }
    })

    // Batch form: one subscription query per distinct subscription signature and
    // chunk of ids, before and after the write, then one notification per changed
    // record after commit.
    const subscriptionsOf = async scopeName => {
      const subscriptions = []
      if (roomIsEmpty(scopeName)) return subscriptions
      for (const socket of await io.in(`${scopeName}:updates`).fetchSockets()) {
        for (const subscription of socket.data.subscriptions || []) {
          if (subscription.resource === scopeName) subscriptions.push({ socketId: socket.id, subscription })
        }
      }
      return subscriptions
    }
    const matchingIds = async ({ subscription, scopeName, ids, transaction }) => {
      const matched = new Set()
      for (let offset = 0; offset < ids.length; offset += MANY_ROW_MATCH_CHUNK) {
        const part = ids.slice(offset, offset + MANY_ROW_MATCH_CHUNK)
        try {
          const result = await api.resources[scopeName].query({
            format: 'jsonapi',
            transaction,
            pageSizeLimit: part.length,
            queryParams: matchQueryParams(scopeName, subscription.filters, part.length),
            [queryConstraint]: { scopeName, idsQuery: part }
          }, { ...subscription.context, auth: subscription.auth })
          for (const record of result.data) matched.add(String(record.id))
        } catch (error) {
          try {
            await createEnhancedLogger(log, { schemaInfo: scopes[scopeName]?.vars?.schemaInfo }).warn('Socket.IO subscription query failed', {
              ...getOperationDiagnosticContext({ transaction }, { phase: 'subscriptionMatch', method: 'query', scopeName, backend: api.knex?.instance?.client?.config?.client }),
              subscriptionId: subscription.id,
              error
            })
          } catch { /* Warning failure must preserve the existing non-match result. */ }
        }
      }
      return matched
    }
    const captureBeforeMany = async ({ context }) => {
      pendingChanges.delete(context)
      if (!io) return
      const candidates = []
      const shared = sharedMatches()
      for (const { socketId, subscription } of await subscriptionsOf(context.scopeName)) {
        const before = context.method === 'postMany'
          ? new Set()
          : await shared(subscription, () => matchingIds({ subscription, scopeName: context.scopeName, ids: context.ids, transaction: context.transaction }))
        candidates.push({ socketId, subscription, before })
      }
      pendingChanges.set(context, candidates)
    }
    // An upsert's merged rows existed before it: they match or not like a patch's.
    const captureBeforeMerge = async ({ context }) => {
      const candidates = pendingChanges.get(context)
      if (!candidates || !context.mergedIds?.length) return
      const shared = sharedMatches()
      for (const { subscription, before } of candidates) {
        const matched = await shared(subscription, () => matchingIds({ subscription, scopeName: context.scopeName, ids: context.mergedIds, transaction: context.transaction }))
        for (const id of matched) before.add(id)
      }
    }
    const broadcastMany = async ({ context }) => {
      const candidates = pendingChanges.get(context)
      if (!candidates) return
      pendingChanges.delete(context)
      const ids = (context.ids || []).filter(id => id !== undefined)
      if (!io || !ids.length) return
      const { scopeName, transaction } = context
      const method = { postMany: 'post', deleteMany: 'delete', deleteWhere: 'delete' }[context.method] || 'patch'
      const merged = new Set(context.method === 'postMany' ? context.mergedIds : [])
      const recipientsById = new Map(ids.map(id => [id, []]))
      const shared = sharedMatches()
      for (const { socketId, subscription, before } of candidates) {
        const after = method === 'delete' ? new Set() : await shared(subscription, () => matchingIds({ subscription, scopeName, ids, transaction }))
        for (const id of ids) {
          if (before.has(id) || after.has(id)) recipientsById.get(id).push({ socketId, subscriptionId: subscription.id, generation: subscription.generation })
        }
      }
      const changes = [...recipientsById].filter(([, recipients]) => recipients.length)
        .map(([id, recipients]) => merged.has(id)
          ? { method: 'patch', scopeName, id, isCreate: false, recipients }
          : { method, scopeName, id, isCreate: method === 'post', recipients })
      if (!changes.length) return
      if (!pendingBroadcasts.has(transaction)) pendingBroadcasts.set(transaction, [])
      pendingBroadcasts.get(transaction).push(...changes)
    }
    addHook('beforeDataCallPostMany', 'socketio-capture-before-post-many', {}, captureBeforeMany)
    addHook('beforeDataCallPatchMany', 'socketio-capture-before-patch-many', {}, captureBeforeMany)
    addHook('beforeDataCallDeleteMany', 'socketio-capture-before-delete-many', {}, captureBeforeMany)
    addHook('beforeMergePostMany', 'socketio-capture-before-merge', {}, captureBeforeMerge)
    addHook('afterDataCallPostMany', 'socketio-broadcast-post-many', {}, broadcastMany)
    addHook('afterDataCallPatchMany', 'socketio-broadcast-patch-many', {}, broadcastMany)
    addHook('afterDataCallDeleteMany', 'socketio-broadcast-delete-many', {}, broadcastMany)

    addHook('afterCommit', 'socketio-broadcast-deferred', { recordBlind: true }, async ({ context }) => {
      if (!context?.transaction) return
      const broadcasts = pendingBroadcasts.get(context.transaction)
      if (!broadcasts) return
      pendingBroadcasts.delete(context.transaction)

      let failed = false
      let firstError
      // One notice at a time, in capture order as the guide promises; they share each room fetch.
      const socketsOf = roomSockets(io)
      for (const [broadcastIndex, broadcast] of broadcasts.entries()) {
        try {
          await performBroadcast({ ...broadcast, api, scopes, io, log, socketsOf })
        } catch (error) {
          (context.cleanupErrors ||= []).push({ phase: 'socketioBroadcast', broadcastIndex, error })
          if (!failed) {
            failed = true
            firstError = error
          }
        }
      }
      if (failed) throw firstError
    })

    addHook('afterRollback', 'socketio-cleanup-broadcasts', { recordBlind: true }, async ({ context }) => {
      pendingChanges.delete(context)
      if (!context?.transaction) return
      pendingBroadcasts.delete(context.transaction)
    })
  }
}
