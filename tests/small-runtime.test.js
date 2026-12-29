import { before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { addProbeResource, createLatePluginInstallApi, createRegistrationProbeApi, createRouteProbeApi, createRuntimeProbeApi } from './fixtures/runtime-api.js'
import knexLib from 'knex'
import { RestApiResourceError, RestApiValidationError } from '../lib/rest-api-errors.js'
import { installStorageOnKnex } from './fixtures/api-configs.js'
import { useRefusalDatabase } from './helpers/test-database.js'
import { Hooks } from '../lib/runtime/json-rest-api.js'

// This is the new assembly contract; operation regressions exercise its SQL users.
describe('Small resource runtime', () => {
  let api
  before(async () => { api = await createRuntimeProbeApi() })

  it('exposes stable resource and method identities', () => {
    assert.equal(api.resources.first, api.resources.first)
    assert.equal(api.resources.first.inspect, api.resources.first.inspect)
    assert.equal(typeof api.resources.first, 'object')
    assert.deepEqual(Object.keys(api.resources), ['first', 'second'])
    assert.equal(api.scopes, undefined)
    assert.equal(api.addScope, undefined)
  })

  it('shares the exact caller context and keeps resource hooks local', async () => {
    const context = { events: [] }
    const args = await api.resources.first.inspect({}, context)
    assert.equal(args.context, context)
    assert.equal(args.scope, api.resources.first)
    await args.runHooks('probe')
    const other = await api.resources.second.inspect({}, context)
    await other.runHooks('probe')
    assert.deepEqual(context.events, ['first-only'])
  })

  it('applies late helper defaults while keeping local overrides', async () => {
    await api.customize({ helpers: { describe: () => 'updated' } })
    assert.equal(await api.resources.first.describe(), 'updated')
    assert.equal((await api.resources.second.inspect()).helpers.describe(), 'local')
    api.resources.first.helpers.describe = () => 'first override'
    assert.equal(api.helpers.describe(), 'updated')
    assert.equal(await api.resources.first.describe(), 'first override')
    delete api.resources.first.helpers.describe
    assert.equal(await api.resources.first.describe(), 'updated')
  })

  it('applies late methods without replacing resource-specific methods', async () => {
    await api.customize({ methods: { describe: () => 'new method' } })
    assert.equal(await api.resources.first.describe(), 'new method')
    assert.equal(await api.resources.second.describe(), 'local-method')
    await api.use({
      name: 'late',
      install ({ addResourceMethod }) {
        addResourceMethod('late', ({ scopeName }) => scopeName)
      }
    })
    assert.equal(await api.resources.first.late(), 'first')
    assert.equal(await api.resources.second.late(), 'second')
  })

  for (const value of [null, undefined, false, 0, 'failure', Object.freeze(new Error('frozen'))]) {
    it(`preserves the exact rejected value: ${String(value)}`, async () => {
      const result = await api.invoke({ handler: () => { throw value } }).then(
        () => assert.fail('Expected rejection'), error => ({ error })
      )
      assert.equal(result.error, value)
    })
  }

  it('rejects prototype pollution and accidental thenable methods', async () => {
    await assert.rejects(api.customize({ vars: JSON.parse('{"__proto__": {"polluted": true}}') }), /Invalid name/)
    await assert.rejects(api.customize({ methods: { then () {} } }), /Invalid name/)
    assert.equal(api.vars.polluted, undefined)
  })

  it('rejects removed logging and customization options', async () => {
    await assert.rejects(createRuntimeProbeApi({ logging: { level: 'error' } }), /Pass logger directly/)
    await assert.rejects(createRuntimeProbeApi({ log: { level: 'error' } }), /Pass logger directly/)
    await assert.rejects(api.customize({ scopeMethods: {} }), /Unsupported customization/)
    await assert.rejects(api.customize({ apiMethods: {} }), /Unsupported customization/)
  })

  it('refuses constructor options it does not know, naming them and the known ones', async () => {
    for (const [options, unknown] of [[{ loggr: {} }, 'loggr'], [{ name: 'x', logLevel: 'debug', format: 'plain' }, 'logLevel, format']]) {
      await assert.rejects(createRuntimeProbeApi(options), {
        name: 'TypeError',
        message: `Unsupported JsonRestApi option(s): ${unknown}; the options are name and logger`
      })
    }
    assert.deepEqual(api.options, {})
  })

  it('names an unknown hook option instead of reporting a placement conflict', async () => {
    const handler = () => {}
    await assert.rejects(api.customize({ hooks: { afterDataCallPost: { functionName: 'audit', bacth: true, handler } } }), {
      name: 'TypeError',
      message: "Hook 'audit' has unknown option(s) bacth; supported: handler, functionName, beforeFunction, afterFunction, batch, guard, recordBlind"
    })
    for (const definition of [null, 'audit']) {
      await assert.rejects(api.customize({ hooks: { afterDataCallPost: definition } }), {
        name: 'TypeError',
        message: "Hook 'afterDataCallPost' needs a function or an object with a handler"
      })
    }
  })

  it('rejects missing dependencies and duplicate installations', async () => {
    let installed = false
    await assert.rejects(api.use({ name: 'missing', dependencies: ['absent'], install () { installed = true } }), {
      message: "Plugin 'missing' requires 'absent': install the 'absent' plugin first"
    })
    assert.equal(installed, false)
    await assert.rejects(api.use({ name: 'probe', install () {} }), /already installed/)
    await api.use({ name: 'alternative', dependencies: [['absent', 'probe']], install () { installed = true } })
    assert.equal(installed, true)
  })
})

describe('Resource registration failures', () => {
  it('removes a resource whose resource:added hook throws, so a corrected declaration can be added', async () => {
    const { api, state, addBroken, addHealthy } = await createRegistrationProbeApi()
    await assert.rejects(addBroken(), /Broken declaration/)
    assert.equal(Object.hasOwn(api.resources, 'broken'), false)
    await addHealthy()
    assert.deepEqual(Object.keys(api.resources), ['healthy'])
    state.failing = false
    const resource = await addBroken()
    assert.equal(api.resources.broken, resource)
  })

  it('removes a resource whose own hook declarations are refused', async () => {
    const { api, state, addBroken } = await createRegistrationProbeApi()
    state.failing = false
    await assert.rejects(addBroken({ probe: { handler: () => {}, beforeFunction: 'missing' } }), /no handler 'missing'/)
    assert.equal(Object.hasOwn(api.resources, 'broken'), false)
    await addBroken({ probe: () => {} })
    assert.ok(api.resources.broken)
  })
})

describe('Plugins installed after resources', () => {
  const database = useRefusalDatabase()
  for (const [storage, plugin, advice] of [
    [false, 'RestApiPlugin', 'install RestApiPlugin and a storage plugin, then call addResource'],
    ['knex', 'RestApiKnexPlugin', 'install the storage plugin, then call addResource'],
    ['anyapi', 'RestApiAnyapiKnexPlugin', 'install the storage plugin, then call addResource']
  ]) {
    it(`refuses ${plugin} after a resource was added, naming the resource and the order`, async () => {
      await assert.rejects(createLatePluginInstallApi(database.knex, storage), {
        message: `${plugin} must be installed before resources: late_books; ${advice}`
      })
    })
  }
})

describe('Custom routes', () => {
  it('refuses a route without method, path or handler and reports a registered one', async () => {
    const { api, routes } = await createRouteProbeApi()
    const handler = async () => ({ ok: true })
    const route = { method: 'GET', path: '/health', handler }
    const refusals = [
      ['method', undefined, 'Route /health requires a method, an HTTP method name such as GET (got undefined)'],
      ['method', 7, 'Route /health requires a method, an HTTP method name such as GET (got 7)'],
      ['path', undefined, "Route GET requires a path, a string starting with '/' (got undefined)"],
      ['path', 'health', "Route GET requires a path, a string starting with '/' (got 'health')"],
      ['handler', undefined, 'Route GET /health requires a handler, a function (got undefined)'],
      ['handler', 'health', "Route GET /health requires a handler, a function (got 'health')"]
    ]
    for (const [member, value, message] of refusals) {
      await assert.rejects(api.addRoute({ ...route, [member]: value }), error => {
        assert.ok(error instanceof RestApiValidationError)
        assert.equal(error.message, message)
        assert.deepEqual(error.details.fields, [member])
        return true
      })
    }
    assert.deepEqual(routes, [])
    assert.deepEqual(await api.addRoute(route), { registered: true, method: 'GET', path: '/health' })
    assert.deepEqual(routes, [{ method: 'GET', path: '/health', handler }])
  })
})

// Registration without storage is allowed for resources that only carry custom methods (guide 14).
describe('Resource methods without a storage plugin', () => {
  const message = method => `Resource 'catalog' has no storage: install RestApiKnexPlugin or RestApiAnyapiKnexPlugin before adding resources; ${method}() needs one`
  let api
  before(async () => {
    ({ api } = await createRouteProbeApi())
    await addProbeResource(api, 'catalog', { schema: { sku: { type: 'string' } }, methods: { ping: () => 'pong' } })
  })

  it('refuses each read with a setup error naming the storage plugins, not a caller error', async () => {
    for (const [method, call] of [
      ['query', () => api.resources.catalog.query({})],
      ['get', () => api.resources.catalog.get({ id: '1' })],
      ['getRelated', () => api.resources.catalog.getRelated({ id: '1', relationshipName: 'x' })],
      ['queryAll', () => api.resources.catalog.queryAll({})]
    ]) {
      await assert.rejects(call(), error => {
        assert.ok(!(error instanceof RestApiValidationError), `${error?.name}: ${error?.message}`)
        assert.equal(error.code, 'REST_API_CONFIGURATION')
        assert.equal(error.message, message(method))
        return true
      }, method)
    }
  })

  it('refuses each write with the same setup error as its cause, having started nothing', async () => {
    for (const [method, call] of [
      ['post', () => api.resources.catalog.post({ data: { sku: 'x' } })],
      ['patch', () => api.resources.catalog.patch({ id: '1', data: { sku: 'x' } })],
      ['postMany', () => api.resources.catalog.postMany({ data: [{ sku: 'x' }] })]
    ]) {
      await assert.rejects(call(), error => {
        assert.equal(error.transactionOutcome, 'none', `${error?.name}: ${error?.message}`)
        assert.equal(error.message, message(method))
        assert.ok(!(error.cause instanceof RestApiValidationError), String(error.cause))
        assert.equal(error.cause.message, message(method))
        assert.equal(error.cause.code, 'REST_API_CONFIGURATION')
        return true
      }, method)
    }
  })

  it('keeps the resource\'s own methods working', async () => {
    assert.equal(await api.resources.catalog.ping(), 'pong')
  })
})

describe('Sequential named hooks', () => {
  it('awaits handlers in explicit order and stops on false', async () => {
    const hooks = new Hooks()
    const events = []
    hooks.add('event', 'middle', {}, async () => { await Promise.resolve(); events.push('middle') })
    hooks.add('event', 'before', { beforeFunction: 'middle' }, () => { events.push('before') })
    hooks.add('event', 'after', { afterFunction: 'middle' }, () => { events.push('after'); return false })
    hooks.add('event', 'unreachable', {}, () => assert.fail('Ran after false'))
    assert.equal(await hooks.run('event', {}), false)
    assert.deepEqual(events, ['before', 'middle', 'after'])
  })

  it('still runs a guard after an earlier handler returns false, and no other handler', async () => {
    const hooks = new Hooks()
    const events = []
    hooks.add('event', 'stops', {}, () => { events.push('stops'); return false })
    hooks.add('event', 'skipped', {}, () => { events.push('skipped') })
    hooks.add('event', 'protection', { guard: true }, () => { events.push('protection') })
    assert.equal(await hooks.run('event', {}), false)
    assert.deepEqual(events, ['stops', 'protection'])
    assert.throws(() => hooks.add('event', 'guarded', { guard: 'yes' }, () => {}), { name: 'TypeError', message: "Hook 'guarded' option guard must be a boolean" })
  })

  it('does not run hooks registered during the current dispatch', async () => {
    const hooks = new Hooks()
    const events = []
    hooks.add('event', 'register', {}, () => {
      hooks.add('event', 'late', {}, () => { events.push('late') })
    })
    await hooks.run('event', {})
    assert.deepEqual(events, [])
    await hooks.run('event', {})
    assert.deepEqual(events, ['late'])
  })

  // A per-row hook (enrichAttributes) runs once per record: its cost must not
  // grow with the other resources that declare the same event.
  it('reads the scope once per run, however many other resources declare the event', async () => {
    const scopeReads = async others => {
      const hooks = new Hooks()
      const own = {}
      const ran = []
      hooks.add('event', 'global', {}, () => { ran.push('global') })
      hooks.add('event', 'own', {}, () => { ran.push('own') }, own)
      for (let index = 0; index < others; index++) hooks.add('event', `other-${index}`, {}, () => assert.fail('Ran for another resource'), {})
      let reads = 0
      await hooks.run('event', { get scope () { reads++; return own } })
      assert.deepEqual(ran, ['global', 'own'])
      assert.deepEqual(hooks.names('event', own), ['global', 'own'])
      return reads
    }
    assert.equal(await scopeReads(100), await scopeReads(1))
  })

  // The scope read above stands in for the walk only while each visited entry
  // reads it; this counts the elements every array walk visits (filter, map,
  // for...of, ...) during warm calls, so filtering the whole event list again
  // on each call shows as growth with the other resources.
  it('walks only the resource view on warm run, has, names and perRecord, however many other resources declare the event', async () => {
    const walked = async others => {
      const hooks = new Hooks()
      const own = {}
      hooks.add('event', 'global', {}, () => {})
      hooks.add('event', 'own', {}, () => {}, own)
      for (let index = 0; index < others; index++) hooks.add('event', `other-${index}`, {}, () => assert.fail('Ran for another resource'), {})
      const calls = {
        run: () => hooks.run('event', { scope: own }),
        has: () => hooks.has('event', own),
        names: () => hooks.names('event', own),
        seesRecord: () => hooks.names('event', own, { seesRecord: true }),
        perRecord: () => hooks.perRecord(['event'], own)
      }
      for (const call of Object.values(calls)) await call()
      const counts = {}
      for (const [label, call] of Object.entries(calls)) {
        counts[label] = await countArrayVisits(async () => { for (let index = 0; index < 10; index++) await call() })
      }
      return counts
    }
    const small = await walked(1)
    const large = await walked(100)
    assert.ok(small.run >= 10 * 2, `ten runs visit at least the two handlers they call: ${JSON.stringify(small)}`)
    assert.deepEqual(large, small, `visits at 1 and 100 other resources: ${JSON.stringify({ small, large })}`)
  })

  it('lists the handlers that can see a record, without those registered record-blind', () => {
    const hooks = new Hooks()
    const positioned = {}
    const plain = {}
    hooks.add('event', 'sees', {}, () => {})
    hooks.add('event', 'blind', { recordBlind: true }, () => {})
    hooks.add('event', 'blind-unless-positioned', { recordBlind: scope => scope !== positioned }, () => {})
    assert.deepEqual(hooks.names('event', plain), ['sees', 'blind', 'blind-unless-positioned'])
    assert.deepEqual(hooks.names('event', plain, { seesRecord: true }), ['sees'])
    assert.deepEqual(hooks.names('event', positioned, { seesRecord: true }), ['sees', 'blind-unless-positioned'])
    assert.throws(() => hooks.add('event', 'odd', { recordBlind: 'yes' }, () => {}),
      { name: 'TypeError', message: "Hook 'odd' option recordBlind must be a boolean or a function" })
  })

  // The views are kept between calls: a later registration, global or for the
  // resource, must reach every call made after it.
  it('sees handlers registered after a view was built, globally and for the resource', async () => {
    const hooks = new Hooks()
    const own = {}
    const ran = []
    hooks.add('event', 'first', {}, () => { ran.push('first') }, own)
    assert.deepEqual([hooks.names('event', own), hooks.has('event')], [['first'], false])
    await hooks.run('event', { scope: own })
    hooks.add('event', 'global', { beforeFunction: 'first' }, () => { ran.push('global') })
    hooks.add('event', 'own-later', { batch: true }, () => { ran.push('own-later') }, own)
    ran.length = 0
    await hooks.run('event', { scope: own })
    assert.deepEqual(ran, ['global', 'first', 'own-later'])
    assert.deepEqual(hooks.names('event', own), ['global', 'first', 'own-later'])
    assert.deepEqual(hooks.perRecord(['event'], own), [{ event: 'event', name: 'global' }, { event: 'event', name: 'first' }])
    assert.deepEqual([hooks.names('event'), hooks.has('event')], [['global'], true])
  })

  // A resource's answer may change (a schema enriched, a field added), so it is never kept.
  it('asks a recordBlind function at each call', () => {
    const hooks = new Hooks()
    const own = {}
    let positioned = false
    hooks.add('event', 'positions', { recordBlind: scope => scope === own && !positioned }, () => {})
    assert.deepEqual(hooks.names('event', own, { seesRecord: true }), [])
    positioned = true
    assert.deepEqual(hooks.names('event', own, { seesRecord: true }), ['positions'])
  })

  for (const value of [null, undefined, false, 0, 'failure']) {
    it(`preserves ${String(value)} thrown by a hook and stops dispatch`, async () => {
      const hooks = new Hooks()
      hooks.add('event', 'fail', {}, () => { throw value })
      hooks.add('event', 'unreachable', {}, () => assert.fail('Ran after rejection'))
      const result = await hooks.run('event', {}).then(
        () => assert.fail('Expected rejection'), error => ({ error })
      )
      assert.equal(result.error, value)
    })
  }

  it('refuses malformed hook registrations', () => {
    const hooks = new Hooks()
    assert.throws(() => hooks.add('event', 'notFunction', {}, 'handler'), { name: 'TypeError', message: "Hook 'notFunction' needs a function" })
    hooks.add('event', 'first', {}, () => {})
    assert.throws(() => hooks.add('event', 'both', { beforeFunction: 'first', afterFunction: 'first' }, () => {}),
      { name: 'TypeError', message: "Hook 'both' requires at most one beforeFunction or afterFunction" })
    assert.throws(() => hooks.add('event', 'batched', { batch: 'yes' }, () => {}), { name: 'TypeError', message: "Hook 'batched' option batch must be a boolean" })
  })

  it('refuses malformed plugins, methods and resources', async () => {
    const api = await createRuntimeProbeApi()
    for (const plugin of [null, {}, { name: 'nameless-install' }, { install () {} }]) {
      await assert.rejects(api.use(plugin), { name: 'TypeError', message: 'Invalid plugin' })
    }
    const install = register => api.use({ name: `methods-${Math.random()}`, install: register })
    for (const reserved of ['name', 'vars', 'helpers', 'scopeOptions']) {
      await assert.rejects(install(({ addResourceMethod }) => addResourceMethod(reserved, () => {})), { message: `Resource member '${reserved}' is reserved` })
    }
    await assert.rejects(install(({ addResourceMethod }) => addResourceMethod('notFunction', 'x')), { name: 'TypeError', message: 'Method needs a function' })
    await assert.rejects(install(({ addApiMethod }) => addApiMethod('invoke', () => {})), { message: "API member 'invoke' already exists" })
    await assert.rejects(install(({ addApiMethod }) => addApiMethod('notFunctionApi', 'x')), { name: 'TypeError', message: 'Method needs a function' })
    await assert.rejects(addProbeResource(api, 'third', { scopeMethods: {} }), { name: 'TypeError', message: 'Use methods instead of scopeMethods' })
    await assert.rejects(addProbeResource(api, 'first', {}), { message: "Resource 'first' already exists" })
    assert.deepEqual(Object.keys(api.resources), ['first', 'second'])
    assert.equal(typeof api.resources.first.helpers, 'object')
  })

  it('rejects unknown ordering options and missing anchors', () => {
    const hooks = new Hooks()
    assert.throws(() => hooks.add('event', 'bad', { sequence: 50 }, () => {}),
      { name: 'TypeError', message: "Hook 'bad' has unknown option(s) sequence; supported: beforeFunction, afterFunction, batch, guard, recordBlind" })
    assert.throws(() => hooks.add('event', 'bad', null, () => {}), { name: 'TypeError', message: "Hook 'bad' options must be an object" })
    assert.throws(() => hooks.add('event', 'bad', { beforeFunction: 'missing' }, () => {}), /no handler/)
  })
})

describe('Routes of a resource whose registration failed', () => {
  it('answer not found for the scope instead of calling a removed resource', async () => {
    const { api, routes } = await createRouteProbeApi()
    // A resource:added hook after the routes refuses the resource, which is then removed; its routes stay.
    await api.customize({ hooks: { 'resource:added': ({ context }) => { if (context.scopeName === 'broken') throw new Error('Broken declaration') } } })
    await assert.rejects(addProbeResource(api, 'broken', { schema: { id: { type: 'id' }, name: { type: 'string' } } }), /Broken declaration/)
    assert.equal(Object.hasOwn(api.resources, 'broken'), false)
    const scopeRoutes = routes.filter(route => route.path === '/broken' || route.path === '/broken/:id')
    assert.ok(scopeRoutes.length > 0, JSON.stringify(routes.map(route => `${route.method} ${route.path}`)))
    for (const route of scopeRoutes) {
      await assert.rejects(route.handler({ queryString: '', headers: {}, params: { id: '1' }, body: { data: { type: 'broken' } }, context: {} }), error => {
        assert.ok(error instanceof RestApiResourceError, `${route.method} ${route.path}: ${error.name}: ${error.message}`)
        assert.equal(error.message, "Resource 'broken' not found")
        assert.equal(error.subtype, 'not_found')
        assert.equal(error.details.resourceType, 'broken')
        return true
      }, `${route.method} ${route.path}`)
    }
  })
})

describe('Releasing an API', () => {
  for (const storage of ['knex', 'anyapi']) {
    it(`destroys the Knex connection its ${storage} storage owns`, async () => {
      const knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
      try {
        const api = await installStorageOnKnex(knex, storage)
        await knex.raw('select 1')
        await api.release()
        await assert.rejects(knex.raw('select 1'), /Unable to acquire a connection/)
      } finally { await knex.destroy() }
    })
  }
})

// Elements visited by array walks while `work` runs: callback methods count
// each callback call and iteration counts each element it yields. The wrappers
// use Reflect.apply and plain loops, since a spread would iterate an array.
async function countArrayVisits (work) {
  let visits = 0
  const prototype = Array.prototype
  const replaced = []
  const replace = (key, wrap) => {
    const original = prototype[key]
    replaced.push([key, original])
    Object.defineProperty(prototype, key, { value: wrap(original), writable: true, configurable: true, enumerable: false })
  }
  for (const key of ['filter', 'map', 'forEach', 'some', 'every', 'find', 'findIndex', 'findLast', 'findLastIndex', 'flatMap', 'reduce']) {
    replace(key, original => function (callback) {
      const args = Array.from(arguments)
      args[0] = function () { visits++; return Reflect.apply(callback, this, arguments) }
      return Reflect.apply(original, this, args)
    })
  }
  replace(Symbol.iterator, original => function () {
    const iterator = Reflect.apply(original, this, [])
    const next = iterator.next
    return {
      next () {
        const step = Reflect.apply(next, iterator, [])
        if (!step.done) visits++
        return step
      },
      [Symbol.iterator] () { return this }
    }
  })
  try {
    await work()
  } finally {
    for (let index = replaced.length - 1; index >= 0; index--) {
      Object.defineProperty(prototype, replaced[index][0], { value: replaced[index][1], writable: true, configurable: true, enumerable: false })
    }
  }
  return visits
}
