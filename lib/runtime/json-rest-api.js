import { RestApiResourceError, RestApiValidationError } from '../rest-api-errors.js'
import { describeOptionValue } from '../plugin-options.js'
import { LOG_LEVEL_WRITES } from '../log-levels.js'

// Security lists never fail open on a false return: every scoping handler runs,
// and a permission check that returns false refuses as if it had thrown.
const RUN_EVERY_HANDLER = new Set(['knexQueryFiltering', 'subscriptionFilters'])
const HOOK_OPTIONS = ['beforeFunction', 'afterFunction', 'batch', 'guard', 'recordBlind']
const FALSE_REFUSES = new Set([
  'checkPermissions', 'checkPermissionsGetRelationship', 'checkPermissionsGetRelated', 'checkPermissionsPostRelationship',
  'checkPermissionsPatchRelationship', 'checkPermissionsDeleteRelationship', 'checkDataPermissions', 'checkDataPermissionsGet',
  'transport:request'
])

/**
 * A permission check's params and context key: the method the caller called,
 * when it is not the check's own (a many-row write asks as a post, patch or
 * delete), so a handler's false names what the caller asked for.
 */
export const calledMethod = Symbol('calledMethod')

export class Hooks {
  // Each event's list is replaced on registration, never changed in place, so a
  // run walks the list it started with; each resource's view of it (its own
  // handlers and the global ones, in order) is built once per registration.
  #events = new Map()
  #views = new Map()

  // batch: true marks a per-record handler whose work many-row operations do
  // through a batch hook (or that does not apply to them), so they may skip it.
  // guard: true marks a protection, which runs even after an earlier handler of
  // its list returned false.
  // recordBlind: true (or a function of the resource answering true) marks a
  // handler that never reads or changes the operation's records, so it alone
  // makes no write read its row and no read copy its records.
  add (event, name, options, handler, resource) {
    if (typeof handler !== 'function') throw new TypeError(`Hook '${name}' needs a function`)
    if (options === null || typeof options !== 'object') throw new TypeError(`Hook '${name}' options must be an object`)
    const { beforeFunction, afterFunction, batch = false, guard = false, recordBlind = false, ...unsupported } = options
    if (Object.keys(unsupported).length) {
      throw new TypeError(`Hook '${name}' has unknown option(s) ${Object.keys(unsupported).join(', ')}; supported: ${HOOK_OPTIONS.join(', ')}`)
    }
    if (beforeFunction && afterFunction) {
      throw new TypeError(`Hook '${name}' requires at most one beforeFunction or afterFunction`)
    }
    if (typeof batch !== 'boolean') throw new TypeError(`Hook '${name}' option batch must be a boolean`)
    if (typeof guard !== 'boolean') throw new TypeError(`Hook '${name}' option guard must be a boolean`)
    if (typeof recordBlind !== 'boolean' && typeof recordBlind !== 'function') {
      throw new TypeError(`Hook '${name}' option recordBlind must be a boolean or a function`)
    }
    const handlers = this.#events.get(event) || []
    const anchor = beforeFunction || afterFunction
    let index = handlers.length
    if (anchor) {
      index = handlers.findIndex(entry => entry.name === anchor)
      if (index < 0) throw new Error(`Hook '${event}' has no handler '${anchor}'`)
      if (afterFunction) index++
    }
    this.#events.set(event, [...handlers.slice(0, index), { name, handler, resource, batch, guard, recordBlind }, ...handlers.slice(index)])
    this.#views.delete(event)
  }

  // The handlers run(event) calls for this resource, in order.
  #view (event, resource) {
    const handlers = this.#events.get(event)
    if (!handlers) return []
    let views = this.#views.get(event)
    if (!views) this.#views.set(event, views = { global: undefined, resources: new WeakMap() })
    const keyed = resource !== null && (typeof resource === 'object' || typeof resource === 'function')
    let view = keyed ? views.resources.get(resource) : resource === undefined ? views.global : undefined
    if (!view) {
      view = handlers.filter(entry => !entry.resource || entry.resource === resource)
      if (keyed) views.resources.set(resource, view)
      else if (resource === undefined) views.global = view
    }
    return view
  }

  // Whether run(event) for this resource would call any handler.
  has (event, resource) {
    return this.#view(event, resource).length > 0
  }

  // Names of the handlers run(event) would call for this resource, in order;
  // with seesRecord, only those not registered record-blind for it.
  names (event, resource, { seesRecord = false } = {}) {
    const view = this.#view(event, resource)
    const listed = seesRecord
      ? view.filter(({ recordBlind }) => recordBlind !== true && !(typeof recordBlind === 'function' && recordBlind(resource)))
      : view
    return listed.map(entry => entry.name)
  }

  // Handlers of these events that would run for this resource and have no batch form.
  perRecord (events, resource) {
    const found = []
    for (const event of events) {
      for (const entry of this.#view(event, resource)) {
        if (!entry.batch) found.push({ event, name: entry.name })
      }
    }
    return found
  }

  async run (event, args) {
    let stopped = false
    for (const entry of this.#view(event, args.scope)) {
      if (stopped && !entry.guard) continue
      if (await entry.handler(args) !== false || RUN_EVERY_HANDLER.has(event)) continue
      if (FALSE_REFUSES.has(event)) {
        // Names what was refused (the operation and the resource), never why: the handler only said no.
        const asked = args.context?.[calledMethod] ?? args.context?.method
        const method = typeof asked === 'string' ? asked : undefined
        const target = method && args.scopeName ? `${method} on '${args.scopeName}'` : args.scopeName ? `This request on '${args.scopeName}'` : 'This request'
        throw new RestApiResourceError(`${target} is not permitted for this caller`, { subtype: 'forbidden', resourceType: args.scopeName })
      }
      stopped = true
    }
    return !stopped
  }
}

function checkName (name) {
  if (typeof name !== 'string' || !/^[A-Za-z_$][\w$]*$/.test(name) ||
      ['__proto__', 'prototype', 'constructor', 'then'].includes(name)) {
    throw new TypeError(`Invalid name '${name}'`)
  }
}

function checkResourceMethodName (name) {
  checkName(name)
  if (['name', 'vars', 'helpers', 'scopeOptions'].includes(name)) {
    throw new Error(`Resource member '${name}' is reserved`)
  }
}

function assignValues (target, values = {}) {
  for (const [name, value] of Object.entries(values)) {
    checkName(name)
    target[name] = value
  }
}

// The exported name of each built-in plugin, so a missing dependency names what to install.
const BUILT_IN_PLUGIN_EXPORTS = {
  'rest-api': 'RestApiPlugin',
  'rest-api-knex': 'RestApiKnexPlugin',
  'rest-api-anyapi-knex': 'RestApiAnyapiKnexPlugin',
  express: 'ExpressPlugin',
  fastify: 'FastifyPlugin',
  'file-handling': 'FileHandlingPlugin',
  'bulk-operations': 'BulkOperationsPlugin',
  autofilter: 'AutoFilterPlugin',
  'row-policy': 'RowPolicyPlugin',
  'rest-api-cors': 'CorsPlugin',
  'rest-api-label': 'LabelPlugin',
  positioning: 'PositioningPlugin',
  'query-projections': 'QueryProjectionsPlugin',
  socketio: 'SocketIOPlugin'
}

export class JsonRestApi {
  #hooks = new Hooks()
  #plugins = new Set()
  #resourceMethods = Object.create(null)

  constructor ({ name, logger = {}, ...options } = {}) {
    if ('log' in options || 'logging' in options) throw new TypeError('Pass logger directly instead of log or logging options')
    if (Object.keys(options).length) {
      throw new TypeError(`Unsupported JsonRestApi option(s): ${Object.keys(options).join(', ')}; the options are name and logger`)
    }
    this.name = name
    const writers = Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error', 'fatal'].map(level => [
      level, (...args) => logger[level]?.(...args)
    ]))
    const log = this.log = { ...writers }
    // A level writes when a writer was put in place of ours, or when the logger has its method at the
    // time of the call, as our writers look it up then.
    Object.defineProperty(log, LOG_LEVEL_WRITES, {
      value: level => log[level] !== writers[level] || typeof logger[level] === 'function'
    })
    this.options = Object.freeze(options)
    this.vars = Object.create(null)
    this.helpers = Object.create(null)
    this.resources = Object.create(null)
  }

  // Existing operation handlers receive the same explicit argument object.
  #arguments (resource, params = {}, context = {}) {
    return {
      api: this,
      name: this.name,
      apiOptions: this.options,
      params,
      context,
      scope: resource,
      scopeName: resource?.name,
      scopeOptions: resource?.scopeOptions,
      scopes: this.resources,
      vars: resource?.vars || this.vars,
      helpers: resource?.helpers || this.helpers,
      log: this.log,
      runHooks: (event, nextContext = context) => this.#hooks.run(event, this.#arguments(resource, {}, nextContext)),
      hasHooks: (event, scope = resource) => this.#hooks.has(event, scope),
      hookNames: (event, scope = resource, options) => this.#hooks.names(event, scope, options),
      perRecordHooks: (events, scope = resource) => this.#hooks.perRecord(events, scope)
    }
  }

  #method (handler, resource) {
    if (typeof handler !== 'function') throw new TypeError('Method needs a function')
    return async (params = {}, context = {}) => handler(this.#arguments(resource, params, context))
  }

  #addApiMethod (name, handler) {
    checkName(name)
    if (name in this) throw new Error(`API member '${name}' already exists`)
    this[name] = this.#method(handler)
  }

  #addResourceMethod (name, handler) {
    checkResourceMethodName(name)
    if (typeof handler !== 'function') throw new TypeError('Method needs a function')
    const api = this
    this.#resourceMethods[name] = async function (params = {}, context = {}) {
      return handler(api.#arguments(this, params, context))
    }
  }

  #addHooks (hooks = {}, resource) {
    for (const [event, definition] of Object.entries(hooks)) {
      if (typeof definition !== 'function' && (definition === null || typeof definition !== 'object')) {
        throw new TypeError(`Hook '${event}' needs a function or an object with a handler`)
      }
      const { handler, functionName = event, ...options } = typeof definition === 'function'
        ? { handler: definition }
        : definition
      const unsupported = Object.keys(options).filter(option => !HOOK_OPTIONS.includes(option))
      if (unsupported.length) {
        throw new TypeError(`Hook '${functionName}' has unknown option(s) ${unsupported.join(', ')}; supported: handler, functionName, ${HOOK_OPTIONS.join(', ')}`)
      }
      this.#hooks.add(event, functionName, options, handler, resource)
    }
  }

  async use (plugin, pluginOptions = {}) {
    if (!plugin?.name || typeof plugin.install !== 'function') throw new TypeError('Invalid plugin')
    if (this.#plugins.has(plugin.name)) throw new Error(`Plugin '${plugin.name}' already installed`)
    if (pluginOptions === null || typeof pluginOptions !== 'object' || Array.isArray(pluginOptions)) {
      const shown = Object.hasOwn(BUILT_IN_PLUGIN_EXPORTS, plugin.name) ? BUILT_IN_PLUGIN_EXPORTS[plugin.name] : `Plugin '${plugin.name}'`
      throw new RestApiValidationError(`${shown}: options must be an object (got ${describeOptionValue(pluginOptions)})`)
    }
    for (const dependency of plugin.dependencies || []) {
      const alternatives = Array.isArray(dependency) ? dependency : [dependency]
      if (!alternatives.some(name => this.#plugins.has(name))) {
        const install = alternatives.map(name => Object.hasOwn(BUILT_IN_PLUGIN_EXPORTS, name) ? BUILT_IN_PLUGIN_EXPORTS[name] : `the '${name}' plugin`).join(' or ')
        throw new Error(`Plugin '${plugin.name}' requires ${alternatives.map(name => `'${name}'`).join(' or ')}: install ${install} first`)
      }
    }
    await plugin.install({
      ...this.#arguments(),
      pluginOptions,
      addApiMethod: (name, handler) => this.#addApiMethod(name, handler),
      addResourceMethod: (name, handler) => this.#addResourceMethod(name, handler),
      addHook: (event, name, options, handler) => this.#hooks.add(event, name, options, handler)
    })
    this.#plugins.add(plugin.name)
    return this
  }

  async addResource (name, { hooks, methods = {}, vars, helpers, ...scopeOptions } = {}) {
    if ('scopeMethods' in scopeOptions) throw new TypeError('Use methods instead of scopeMethods')
    checkName(name)
    if (Object.hasOwn(this.resources, name)) throw new Error(`Resource '${name}' already exists`)
    const resource = Object.assign(Object.create(this.#resourceMethods), {
      name,
      scopeOptions: Object.freeze(scopeOptions),
      // One ordinary prototype link supplies live API defaults; writes stay local.
      vars: Object.create(this.vars),
      helpers: Object.create(this.helpers)
    })
    assignValues(resource.vars, vars)
    assignValues(resource.helpers, helpers)
    for (const [method, handler] of Object.entries(methods)) {
      checkResourceMethodName(method)
      resource[method] = this.#method(handler, resource)
    }
    this.resources[name] = resource
    try {
      await this.runHooks('resource:added', { scopeName: name, scopeOptions, vars: resource.vars, helpers: resource.helpers })
      this.#addHooks(hooks, resource)
    } catch (error) {
      // A refused declaration leaves no half-published resource; hooks bound to it never match another.
      delete this.resources[name]
      throw error
    }
    return resource
  }

  async customize ({ hooks, methods = {}, vars, helpers, ...unsupported } = {}) {
    if (Object.keys(unsupported).length) throw new TypeError(`Unsupported customization: ${Object.keys(unsupported).join(', ')}`)
    assignValues(this.vars, vars)
    assignValues(this.helpers, helpers)
    for (const [name, handler] of Object.entries(methods)) this.#addResourceMethod(name, handler)
    this.#addHooks(hooks)
    return this
  }

  async runHooks (event, context = {}) {
    return this.#hooks.run(event, this.#arguments(undefined, {}, context))
  }
}
