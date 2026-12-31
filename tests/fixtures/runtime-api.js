import { JsonRestApi } from '../../lib/runtime/json-rest-api.js'

export async function createRuntimeProbeApi (options = {}) {
  const api = new JsonRestApi(options)
  await api.use({
    name: 'probe',
    install ({ addResourceMethod, addApiMethod, helpers }) {
      helpers.describe = () => 'initial'
      addResourceMethod('inspect', args => args)
      addResourceMethod('describe', ({ helpers }) => helpers.describe())
      addApiMethod('invoke', ({ params, context }) => params.handler(context))
    }
  })
  await api.addResource('first', {
    hooks: { probe: ({ context }) => context.events.push('first-only') }
  })
  await api.addResource('second', {
    helpers: { describe: () => 'local' },
    methods: { describe: () => 'local-method' }
  })
  return api
}

// resource:added refuses the 'broken' declaration while state.failing is set.
export async function createRegistrationProbeApi () {
  const api = new JsonRestApi()
  const state = { failing: true }
  await api.use({
    name: 'registration-probe',
    install ({ addHook }) {
      addHook('resource:added', 'refuse-broken', {}, ({ context }) => {
        if (state.failing && context.scopeName === 'broken') throw new Error('Broken declaration')
      })
    }
  })
  return {
    api,
    state,
    addBroken: (hooks = {}) => api.addResource('broken', { hooks }),
    addHealthy: () => api.addResource('healthy', {})
  }
}

// RestApiPlugin without storage, recording what addRoute hooks receive.
export async function createRouteProbeApi () {
  const { RestApiPlugin } = await import('../../plugins/core/rest-api-plugin.js')
  const api = new JsonRestApi()
  const routes = []
  await api.use(RestApiPlugin)
  await api.customize({
    hooks: {
      addRoute: ({ context }) => { routes.push({ method: context.method, path: context.path, handler: context.handler }) }
    }
  })
  return { api, routes }
}

// The resources the registration cases add to a probe API, by probe name: each gives a fresh
// [resource name, declaration].
const PROBE_RESOURCES = {
  // Only custom methods, which a probe without storage accepts.
  catalog: () => ['catalog', { schema: { sku: { type: 'string' } }, methods: { ping: () => 'pong' } }],
  // The removed scopeMethods option, which registration refuses.
  removedScopeMethods: () => ['third', { scopeMethods: {} }],
  // createRuntimeProbeApi's 'first' declared again.
  duplicateFirst: () => ['first', {}],
  // A resource with routes, for a resource:added hook to refuse.
  broken: () => ['broken', { schema: { id: { type: 'id' }, name: { type: 'string' } } }]
}

// Declares one named probe resource on a probe API.
export function addProbeResource (api, probe) {
  if (!Object.hasOwn(PROBE_RESOURCES, probe)) throw new Error(`Unknown probe resource '${probe}': use one of ${Object.keys(PROBE_RESOURCES).join(', ')}`)
  return api.addResource(...PROBE_RESOURCES[probe]())
}

// A resource declared before RestApiPlugin (storage: false) or before a storage plugin on knex, then that plugin installed.
export async function createLatePluginInstallApi (knex, storage) {
  const { RestApiPlugin } = await import('../../plugins/core/rest-api-plugin.js')
  const api = new JsonRestApi({ name: `late-${storage || 'rest-api'}` })
  if (storage) await api.use(RestApiPlugin)
  await api.addResource('late_books', { schema: { title: { type: 'string' } } })
  if (!storage) return api.use(RestApiPlugin)
  const { RestApiKnexPlugin } = await import('../../plugins/core/rest-api-knex-plugin.js')
  const { RestApiAnyapiKnexPlugin } = await import('../../plugins/core/rest-api-anyapi-knex-plugin.js')
  return api.use(storage === 'anyapi' ? RestApiAnyapiKnexPlugin : RestApiKnexPlugin, { knex, ...(storage === 'anyapi' ? { tenantId: 'late_storage' } : {}) })
}
