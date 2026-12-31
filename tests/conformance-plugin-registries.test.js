import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createSchemaEnrichmentApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { useRefusalDatabase } from './helpers/test-database.js'
import { RestApiValidationError } from '../lib/rest-api-errors.js'
import { JsonRestApi } from '../lib/runtime/json-rest-api.js'
import { RestApiPlugin } from '../plugins/core/rest-api-plugin.js'
import { AutoFilterPlugin } from '../plugins/core/rest-api-autofilter-plugin.js'
import { RowPolicyPlugin } from '../plugins/core/rest-api-row-policy-plugin.js'
import { PositioningPlugin } from '../plugins/core/rest-api-positioning-plugin.js'

const tables = { items: 'schema_enrichment_items' }
const createFixture = apiOptions => createConformanceFixture({ createApi: createSchemaEnrichmentApi, tables, apiOptions })

// Each rejected registration fails before its table is created, so one database
// serves every rejection case.
const rejections = useRefusalDatabase()
const rejectConfiguration = (options, expected) => assert.rejects(createSchemaEnrichmentApi(rejections.knex, options), expected)

describe(`Resource query limits (${storageMode.mode})`, () => {
  it('rejects a default limit above the maximum at registration', async () => {
    await rejectConfiguration({ resourceOptions: { queryDefaultLimit: 10, queryMaxLimit: 5 } }, error => {
      assert.ok(error instanceof RestApiValidationError, `${error?.name}: ${error?.message}`)
      assert.deepEqual(error.details.fields, ['queryDefaultLimit', 'queryMaxLimit'])
      assert.match(error.message, /queryDefaultLimit \(10\) cannot exceed queryMaxLimit \(5\)/)
      return true
    })
  })

  // A limit that is not a positive integer would refuse every collection read as the caller's page[size].
  for (const [value, shown] of [['20', "'20'"], [0, '0'], [-1, '-1'], [2.5, '2.5'], [null, 'null'], [true, 'true']]) {
    for (const name of ['queryDefaultLimit', 'queryMaxLimit']) {
      it(`refuses ${name}=${shown} on a resource and on the plugin`, async () => {
        const refused = prefix => error => {
          assert.ok(error instanceof RestApiValidationError, `${error?.name}: ${error?.message}`)
          assert.deepEqual(error.details.fields, [name])
          assert.equal(error.message, `${prefix}: ${name} must be a positive safe integer (got ${shown})`)
          return true
        }
        await rejectConfiguration({ resourceOptions: { [name]: value } }, refused("Resource 'items'"))
        await assert.rejects(new JsonRestApi().use(RestApiPlugin, { [name]: value }), refused('RestApiPlugin'))
      })
    }
  }

  it('refuses a pagination count switch that is not a boolean, on a resource and on the plugin', async () => {
    const refused = prefix => error => {
      assert.deepEqual(error.details.fields, ['enablePaginationCounts'])
      assert.equal(error.message, `${prefix}: enablePaginationCounts must be true or false (got 'false')`)
      return true
    }
    await rejectConfiguration({ resourceOptions: { enablePaginationCounts: 'false' } }, refused("Resource 'items'"))
    await assert.rejects(new JsonRestApi().use(RestApiPlugin, { enablePaginationCounts: 'false' }), refused('RestApiPlugin'))
  })
})

describe('RestApiPlugin options', () => {
  const known = 'format, returning, queryDefaultLimit, queryMaxLimit, includeDepthLimit, enablePaginationCounts, idProperty, normalizeId'

  it('refuses an option name it does not take, suggesting the one meant', async () => {
    await assert.rejects(new JsonRestApi().use(RestApiPlugin, { queryMaxLimt: 10, logging: {} }), error => {
      assert.ok(error instanceof RestApiValidationError, `${error?.name}: ${error?.message}`)
      assert.deepEqual(error.details.fields, ['queryMaxLimt', 'logging'])
      assert.equal(error.message, `RestApiPlugin: unknown options 'queryMaxLimt' (did you mean 'queryMaxLimit'?), 'logging'. It takes: ${known}`)
      return true
    })
  })

  it('refuses an id property that is not a name and a normalizer that is not a function', async () => {
    await assert.rejects(new JsonRestApi().use(RestApiPlugin, { idProperty: '' }), {
      message: "RestApiPlugin: idProperty must be a non-empty string (got '')"
    })
    await assert.rejects(new JsonRestApi().use(RestApiPlugin, { normalizeId: 'upper' }), {
      message: "RestApiPlugin: normalizeId must be a function (got 'upper')"
    })
  })

  // Checked at install, not at the first addResource, whether the other side is given or the default.
  it('refuses a default page size above the maximum, naming both values and the fix', async () => {
    for (const [options, defaultLimit, maxLimit] of [[{ queryMaxLimit: 10 }, 20, 10], [{ queryDefaultLimit: 150 }, 150, 100], [{ queryDefaultLimit: 8, queryMaxLimit: 5 }, 8, 5]]) {
      await assert.rejects(new JsonRestApi().use(RestApiPlugin, options), error => {
        assert.ok(error instanceof RestApiValidationError, `${error?.name}: ${error?.message}`)
        assert.deepEqual(error.details.fields, ['queryDefaultLimit', 'queryMaxLimit'])
        assert.equal(error.message, `RestApiPlugin: queryDefaultLimit (${defaultLimit}) cannot exceed queryMaxLimit (${maxLimit}); raise queryMaxLimit or set queryDefaultLimit to ${maxLimit} or less`)
        return true
      }, JSON.stringify(options))
    }
    const api = await new JsonRestApi().use(RestApiPlugin, { queryDefaultLimit: 10, queryMaxLimit: 10 })
    assert.deepEqual([api.vars.queryDefaultLimit, api.vars.queryMaxLimit], [10, 10])
  })

  it('keeps the defaults for options set to undefined', async () => {
    const api = await new JsonRestApi().use(RestApiPlugin, { queryMaxLimit: undefined, queryDefaultLimit: undefined, idProperty: undefined })
    assert.deepEqual([api.vars.queryDefaultLimit, api.vars.queryMaxLimit, api.vars.idProperty], [20, 100, 'id'])
  })
})

describe('Plugin options argument', () => {
  it('refuses options that are not an object, naming the plugin, and installs nothing', async () => {
    const api = new JsonRestApi()
    const custom = { name: 'audit-trail', install: () => {} }
    for (const [plugin, value, message] of [
      [RestApiPlugin, null, 'RestApiPlugin: options must be an object (got null)'],
      [RestApiPlugin, 'strict', "RestApiPlugin: options must be an object (got 'strict')"],
      [RestApiPlugin, [], 'RestApiPlugin: options must be an object (got an array)'],
      [custom, 5, "Plugin 'audit-trail': options must be an object (got 5)"]
    ]) {
      await assert.rejects(api.use(plugin, value), error => {
        assert.ok(error instanceof RestApiValidationError, `${error?.name}: ${error?.message}`)
        assert.equal(error.message, message)
        return true
      })
    }
    // Nothing was installed, so the same plugins install with an object, or with none.
    await api.use(RestApiPlugin, {})
    await api.use(custom)
  })
})

describe(`Unknown registry names list the registered ones (${storageMode.mode})`, () => {
  const tenant = () => true
  const workspace = () => 'w1'
  it('names the row policies RowPolicyPlugin registered', async () => {
    await rejectConfiguration({ rowPolicyOptions: { policies: { tenant } }, resourceOptions: { rowPolicy: 'tenantt' } }, {
      message: "Unknown row policy 'tenantt' on resource 'items'. Registered policies: tenant. Register it in RowPolicyPlugin's policies option, or use one of these."
    })
  })

  it('names the autofilter resolvers AutoFilterPlugin registered', async () => {
    await rejectConfiguration({ autofilterOptions: { resolvers: { workspace } }, resourceOptions: { autofilter: [{ field: 'name', resolver: 'workspaces' }] } }, {
      message: "Unknown autofilter resolver 'workspaces' on resource 'items'. Registered resolvers: workspace. Register it in AutoFilterPlugin's resolvers option, or use one of these."
    })
  })

  it('names the resource and the autofilter presets AutoFilterPlugin registered', async () => {
    await rejectConfiguration({ autofilterOptions: { presets: { owned: [{ field: 'name', resolve: workspace }] } }, resourceOptions: { autofilter: 'own' } }, {
      message: "Unknown autofilter preset 'own' on resource 'items'. Registered presets: public, owned. Register it in AutoFilterPlugin's presets option, or use one of these."
    })
  })
})

for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
  describe(`Unregistered plugin name ${name} (${storageMode.mode})`, () => {
    it('rejects an inherited row-policy name at registration', async () => {
      await rejectConfiguration({ rowPolicyOptions: {}, resourceOptions: { rowPolicy: name } }, /Unknown row policy/)
    })

    it('rejects an inherited resolver name at registration', async () => {
      await rejectConfiguration({
        autofilterOptions: {},
        resourceOptions: { autofilter: [{ field: 'name', resolver: name }] }
      }, /Unknown autofilter resolver/)
    })

    it('rejects an inherited preset name as unknown', async () => {
      await rejectConfiguration({ autofilterOptions: {}, resourceOptions: { autofilter: name } }, /Unknown autofilter preset/)
    })

    it('rejects an inherited schema field at registration', async () => {
      await rejectConfiguration({
        autofilterOptions: {},
        resourceOptions: { autofilter: [{ field: name, resolve: () => 'value' }] }
      }, /Autofilter field .* does not exist/)
    })
  })

  describe(`Explicit plugin name ${name} (${storageMode.mode})`, () => {
    let fixture, allow, policyCalls
    before(async () => {
      fixture = await createFixture({
        autofilterOptions: {
          resolvers: Object.fromEntries([[name, () => 'visible']]),
          presets: Object.fromEntries([[name, [{ field: 'name', resolver: name }]]])
        },
        rowPolicyOptions: { policies: Object.fromEntries([[name, () => { policyCalls++; return allow }]]) },
        resourceOptions: { rowPolicy: name, autofilter: name }
      })
    })
    beforeEach(async () => { await fixture.reset(); allow = true; policyCalls = 0 })
    after(async () => fixture?.close())

    it('uses explicitly registered own entries and evaluates policy state per request', async () => {
      const resource = fixture.api.resources.items
      await fixture.seed('items', {})
      const visible = await resource.query()
      assert.equal(visible.data.length, 1)
      assert.equal(visible.data[0].attributes.name, 'visible')
      assert.ok(fixture.api.autofilter.getConfig().resolvers.includes(name))
      assert.ok(fixture.api.rowPolicies.getConfig().policies.includes(name))
      assert.ok(policyCalls > 0)
      allow = false
      assert.equal((await resource.query()).data.length, 0)
    })
  })
}

describe(`Installed plugin configuration ownership (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    const resolvers = { selected: () => 'installed', replacement: () => 'mutated' }
    const presets = { selected: [{ field: 'name', resolver: 'selected' }] }
    const policies = { selected: () => true }
    fixture = await createFixture({
      autofilterOptions: { resolvers, presets },
      rowPolicyOptions: { policies },
      resourceOptions: { autofilter: 'selected', rowPolicy: 'selected' },
      hooks: {
        'schema:enrich': {
          functionName: 'mutate-authored-plugin-input-after-install',
          handler: () => {
            presets.selected[0].resolver = 'replacement'
            resolvers.selected = () => 'mutated'
            policies.selected = () => false
          }
        }
      }
    })
  })
  beforeEach(async () => fixture.reset())
  after(async () => fixture?.close())

  it('captures preset declarations and callback maps at plugin installation', async () => {
    await fixture.seed('items', {})
    const result = await fixture.api.resources.items.query()
    assert.equal(result.data.length, 1)
    assert.equal(result.data[0].attributes.name, 'installed')
    assert.equal(fixture.api.autofilter.getScopeConfig('items').filters[0].resolver, 'selected')
  })
})

if (storageMode.mode === 'anyapi') {
  describe('Autofilter compiled owner replacement', () => {
    let fixture, alias, removeField
    const observed = []
    before(async () => {
      alias = 'owner'
      removeField = false
      fixture = await createFixture({
        autofilterOptions: {},
        fields: { ownerId: { type: 'id', belongsTo: 'items', as: 'owner', nullable: true } },
        resourceOptions: {
          // Optional: a required owner may not resolve to null.
          autofilter: [{ field: 'ownerId', required: false, resolve: ({ filter }) => { observed.push(filter.fieldDef.as); return null } }]
        },
        hooks: {
          'schema:enrich': {
            functionName: 'change-autofilter-field',
            handler: ({ context }) => {
              if (removeField) delete context.fields.ownerId
              else context.fields.ownerId.as = alias
            }
          }
        }
      })
    })
    beforeEach(async () => { await fixture.reset(); observed.length = 0 })
    after(async () => fixture?.close())
    it('refreshes resolver metadata after supported recompilation', async () => {
      alias = 'currentOwner'
      await fixture.api.resources.items.addKnexFields({ fields: { extra: { type: 'string', nullable: true } } })
      await fixture.seed('items', { name: 'Current' })
      assert.ok(observed.length > 0)
      assert.ok(observed.every(value => value === 'currentOwner'), JSON.stringify(observed))
    })
    it('rejects invalid candidate filter metadata before replacing the resource', async () => {
      const resource = fixture.api.resources.items
      const original = resource.vars.schemaInfo
      const aliasInEffect = resource.vars.schemaInfo.autofilter.filters[0].fieldDef.as
      removeField = true
      try {
        await assert.rejects(resource.addKnexFields({ fields: { rejected: { type: 'string', nullable: true } } }), /Autofilter field 'ownerId' does not exist/)
      } finally { removeField = false }
      assert.equal(resource.vars.schemaInfo, original)
      const descriptor = await fixture.api.anyapi.registry.getDescriptor(fixture.api.anyapi.tenantId, 'items')
      assert.equal(Object.hasOwn(descriptor.fields, 'rejected'), false)
      await fixture.seed('items', { name: 'Still valid' })
      assert.equal(resource.vars.schemaInfo.autofilter.filters[0].fieldDef.as, aliasInEffect)
      assert.ok(observed.length > 0)
      assert.ok(observed.every(value => value === aliasInEffect), JSON.stringify(observed))
    })
  })
}

describe(`Compiled plugin metadata publication (${storageMode.mode})`, () => {
  let fixture, candidate
  before(async () => {
    fixture = await createFixture({
      autofilterOptions: {},
      resourceOptions: { autofilter: [{ field: 'name', resolve: () => 'owned' }] },
      hooks: {
        'schema:compiled': {
          functionName: 'observe-compiled-plugin-metadata',
          handler: ({ context }) => { candidate = context.schemaInfo }
        }
      }
    })
  })
  beforeEach(async () => fixture.reset())
  after(async () => fixture?.close())
  it('publishes owned plugin metadata with aliases to the final field definitions', async () => {
    const published = fixture.api.resources.items.vars.schemaInfo
    assert.notEqual(candidate, published)
    assert.equal(published.autofilter.filters[0].fieldDef, published.schemaStructure.name)
    candidate.autofilter.filters.length = 0
    assert.equal(fixture.api.autofilter.getScopeConfig('items').filters.length, 1)
    const record = await fixture.seed('items', {})
    assert.equal(record.attributes.name, 'owned')
  })
})

describe(`Autofilter and row-policy declaration refusals (${storageMode.mode})`, () => {
  const resolve = () => 'value'
  for (const [title, options, message] of [
    ['a preset of the wrong shape', { autofilterOptions: { presets: { odd: 'value' } }, resourceOptions: { autofilter: 'odd' } }, "Autofilter preset 'odd' must be an array or an object with a filters array."],
    ['a filter that is not an object', { autofilterOptions: {}, resourceOptions: { autofilter: ['name'] } }, "Invalid autofilter definition on resource 'items'."],
    ['a filter without a field', { autofilterOptions: {}, resourceOptions: { autofilter: [{ resolve }] } }, "Autofilter definitions on resource 'items' must include a field."],
    ['a virtual filter field', { autofilterOptions: {}, fields: { shadow: { type: 'string', virtual: true } }, resourceOptions: { autofilter: [{ field: 'shadow', resolve }] } }, "Autofilter field 'shadow' on resource 'items' must be a persisted field."],
    ['a filter without a resolver', { autofilterOptions: {}, resourceOptions: { autofilter: [{ field: 'name' }] } }, "Autofilter field 'name' on resource 'items' must define a resolver."],
    ['a non-boolean shared flag', { autofilterOptions: {}, resourceOptions: { autofilter: [{ field: 'name', resolve, shared: 'yes' }] } }, "Autofilter field 'name' on resource 'items' must set shared to true or false."],
    ['a shared filter on a NOT NULL field', { autofilterOptions: {}, resourceOptions: { autofilter: [{ field: 'name', resolve, shared: true }] } }, "Autofilter field 'name' on resource 'items' is shared, so it must be nullable: NULL marks a shared row."],
    ['an object with neither filters nor preset', { autofilterOptions: {}, resourceOptions: { autofilter: {} } }, "Autofilter definition for resource 'items' must include a filters array or preset."],
    ['a definition of the wrong type', { autofilterOptions: {}, resourceOptions: { autofilter: 5 } }, "Invalid autofilter definition for resource 'items'."],
    ['a row policy of the wrong type', { rowPolicyOptions: {}, resourceOptions: { rowPolicy: 5 } }, "Row policy for resource 'items' must be a registered policy name, a function, or false."]
  ]) {
    it(`refuses ${title}`, async () => {
      await rejectConfiguration(options, { message })
    })
  }

  it('refuses a resolver or row policy that is not a function as an option value, naming it', async () => {
    for (const [options, fields, message] of [
      [{ autofilterOptions: { resolvers: { bad: 'value' } } }, ['resolvers.bad'], "AutoFilterPlugin: resolvers.bad must be a function (got 'value')"],
      [{ autofilterOptions: { resolvers: 'workspace' } }, ['resolvers'], "AutoFilterPlugin: resolvers must be an object of resolver functions by name (got 'workspace')"],
      [{ rowPolicyOptions: { policies: { bad: 'value' } } }, ['policies.bad'], "RowPolicyPlugin: policies.bad must be a function (got 'value')"],
      [{ rowPolicyOptions: { policies: ['owner'] } }, ['policies'], 'RowPolicyPlugin: policies must be an object of policy functions by name (got an array)']
    ]) {
      await rejectConfiguration(options, error => {
        assert.ok(error instanceof RestApiValidationError, `${error?.name}: ${error?.message}`)
        assert.deepEqual(error.details.fields, fields)
        assert.equal(error.message, message)
        return true
      })
    }
  })

  for (const [name, plugin, message] of [
    ['AutoFilterPlugin', AutoFilterPlugin, 'AutoFilterPlugin requires a storage plugin with knex support (rest-api-knex or rest-api-anyapi-knex).'],
    ['RowPolicyPlugin', RowPolicyPlugin, 'RowPolicyPlugin requires a storage plugin with knex support (rest-api-knex or rest-api-anyapi-knex).'],
    ['PositioningPlugin', PositioningPlugin, 'Positioning requires Knex storage']
  ]) {
    it(`refuses ${name} without storage, and on a storage plugin that gives no knex instance`, async () => {
      const bare = new JsonRestApi({ name: `${name}-without-storage` })
      await bare.use(RestApiPlugin)
      await assert.rejects(bare.use(plugin), {
        message: `Plugin '${plugin.name}' requires 'rest-api-knex' or 'rest-api-anyapi-knex': install RestApiKnexPlugin or RestApiAnyapiKnexPlugin first`
      })
      await bare.use({ name: 'rest-api-knex', install () {} })
      await assert.rejects(bare.use(plugin), { message })
    })
  }
})
