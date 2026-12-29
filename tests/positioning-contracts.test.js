import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createPositioningApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { PositioningPlugin } from '../plugins/core/rest-api-positioning-plugin.js'
import { hasKnexTableIndex, introspectKnexTableSnapshot } from '../plugins/core/lib/dbIntrospection.js'
import { databaseClient } from './helpers/test-database.js'
import { connectorClient, createConnectorApp } from './helpers/http.js'
import { RestApiBulkWriteUnsupportedError, RestApiValidationError } from '../lib/rest-api-errors.js'

describe(`Positioning configuration and storage boundaries (${storageMode.mode})`, () => {
  let fixture
  const positionFieldOptions = { maxLength: 2, storage: { column: 'ordering_key' } }
  const config = { filters: ['category'], excludeResources: ['categories', 'projects', 'items'], autoIndex: false }
  const post = data => fixture.api.resources.tasks.post({ data, format: 'jsonapi' })

  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createPositioningApi,
      apiOptions: { positionFieldOptions, beforeResources: api => api.use(PositioningPlugin, config) },
      tables: { tasks: 'positioning_tasks', categories: 'positioning_categories', projects: 'positioning_projects', items: 'positioning_items' }
    })
  })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })

  it('refuses postMany on a positioned resource, writing nothing', async () => {
    await assert.rejects(fixture.api.resources.tasks.postMany({ data: [{ title: 'Batch' }] }), error => {
      let refusal = error
      while (refusal && !(refusal instanceof RestApiBulkWriteUnsupportedError)) refusal = refusal.cause
      assert.ok(refusal, String(error))
      assert.equal(refusal.details.reason, 'it is positioned; create and move positioned rows with single writes')
      return true
    })
    assert.equal(await fixture.count('tasks'), 0)
  })

  // Positioning reads and locks rows by id and group without the caller's scope: on a
  // positioned resource the patch's scoped stored-row read must answer a missing row first
  // (returning 'none', since a full response reads the row whatever the hooks).
  it('answers a patch of a missing task from its stored-row read, before reading any neighbour', async () => {
    await post({ title: 'Kept', category: null })
    const { sql } = await fixture.measure(() => assert.rejects(fixture.api.resources.tasks.patch({ id: '999999', data: { title: 'Moved' }, format: 'plain', returning: 'none' }), error => {
      let refusal = error
      while (refusal && refusal.subtype !== 'not_found') refusal = refusal.cause
      assert.ok(refusal, String(error))
      return true
    }))
    assert.deepEqual(sql.filter(statement => /order by/i.test(statement)), [])
  })

  it('refuses a positioning configuration it cannot honour', async () => {
    const tables = { tasks: 'positioning_tasks', categories: 'positioning_categories', projects: 'positioning_projects', items: 'positioning_items' }
    for (const [options, message] of [
      [{ strategy: 'integer', excludeResources: ['categories', 'projects', 'items'] }, "Positioning supports only the 'fractional' strategy"],
      [{ filters: ['nope'], excludeResources: ['categories', 'projects', 'items'] }, "Unknown positioning group field 'nope'"]
    ]) {
      await assert.rejects(createConformanceFixture({
        createApi: createPositioningApi,
        apiOptions: { positionFieldOptions, beforeResources: api => api.use(PositioningPlugin, { autoIndex: false, ...options }) },
        tables
      }), error => {
        let current = error
        while (current && current.message !== message) current = current.cause
        assert.ok(current, `${message}: ${error.message}`)
        return true
      })
    }
  })

  // The caller cannot repair a full or corrupt key space: it is told to retry later, and the operator
  // gets the repair in the log.
  const MAINTENANCE = 'This list needs maintenance (an offline rebalance); try again later'
  const refusedForMaintenance = error => {
    assert.deepEqual([error.code, error.statusCode, error.message, error.transactionOutcome], ['REST_API_POSITION_MAINTENANCE', 409, MAINTENANCE, 'rolledBack'])
    return true
  }
  const headers = { accept: 'application/vnd.api+json', 'content-type': 'application/vnd.api+json' }
  async function postOverHttp (connector, attributes) {
    const connectorApp = await createConnectorApp(connector)
    const logged = []
    try {
      await createPositioningApi(fixture.knex, {
        positionFieldOptions,
        connector,
        app: connectorApp.app,
        beforeResources: async api => {
          api.log.error = message => { logged.push(message) }
          await api.use(PositioningPlugin, config)
          // The primary fixture already created these tables.
          await api.customize({ methods: { createKnexTable: () => {} } })
        }
      })
      await connectorApp.ready()
      const body = JSON.stringify({ data: { type: 'tasks', attributes } })
      const response = await connectorClient(connectorApp.app, connector).send('POST', '/api/tasks', { body, headers })
      return { response, logged: logged.filter(message => String(message).startsWith('Positioning')) }
    } finally { await connectorApp.close() }
  }
  const maintenanceAnswer = [{ status: '409', code: 'REST_API_POSITION_MAINTENANCE', title: 'Positions Need Maintenance', detail: MAINTENANCE, meta: { transactionOutcome: 'rolledBack' } }]

  it('refuses key exhaustion as a conflict before a mapped physical column can truncate the key', async () => {
    const first = (await post({ title: 'First', category: null })).data
    const target = (await post({ title: 'Target', category: null })).data
    assert.equal(first.attributes.position, 'a0')
    assert.equal(target.attributes.position, 'a1')
    await assert.rejects(post({ title: 'Between', category: null, beforeId: target.id }), refusedForMaintenance)
    for (const connector of ['express', 'fastify']) {
      const { response, logged } = await postOverHttp(connector, { title: 'Between', beforeId: target.id })
      assert.equal(response.status, 409, response.text)
      assert.deepEqual(response.body.errors, maintenanceAnswer)
      assert.deepEqual(logged, ["Positioning cannot place a row of tasks: its new 'position' key would be 3 characters long, over the field's maxLength of 2. " +
        "Rebalance the list offline: read every row of its position group in position order, pass them to rebalancePositions(rows, 'position', 0) and write the new keys in a data migration while no positioned writes run"])
    }
    assert.equal(await fixture.count('tasks'), 2)
  })

  it('refuses a write as a conflict when existing data has an unusable fractional key', async () => {
    const existing = (await post({ title: 'Existing', category: null })).data
    const adapter = fixture.api.knex.helpers.getStorageAdapter('tasks')
    // Simulate an older/imported row whose key bypassed application validation.
    await adapter.buildBaseQuery().where(adapter.getIdColumn(), adapter.translateFilterValue('id', existing.id))
      .update({ [adapter.translateColumn('position')]: '12' })
    await assert.rejects(post({ title: 'After invalid', category: null }), refusedForMaintenance)
    for (const connector of ['express', 'fastify']) {
      const { response, logged } = await postOverHttp(connector, { title: 'After invalid' })
      assert.equal(response.status, 409, response.text)
      assert.deepEqual(response.body.errors, maintenanceAnswer)
      assert.deepEqual(logged, ["Positioning cannot place a row of tasks: a neighbouring row's 'position' value is not a valid fractional key. " +
        'Repair the list offline: read every row of its position group, give the rows without a valid key new ones with getUnpositionedItems and assignInitialPositions ' +
        '(or renumber the whole group with rebalancePositions) and write them in a data migration while no positioned writes run'])
    }
    assert.equal(await fixture.count('tasks'), 1)
  })

  it('names the lock table and how to provision it when setup cannot create it', async t => {
    const denied = new Error('permission denied for schema public')
    const schemaBuilder = fixture.knex.client.schemaBuilder
    t.mock.method(fixture.knex.client, 'schemaBuilder', function (...args) {
      const builder = schemaBuilder.apply(this, args)
      const { hasTable, createTable } = builder
      builder.hasTable = function (name, ...rest) {
        return name === 'json_rest_api_positioning_locks' ? Promise.resolve(false) : hasTable.call(this, name, ...rest)
      }
      builder.createTable = function (name, ...rest) {
        return name === 'json_rest_api_positioning_locks' ? Promise.reject(denied) : createTable.call(this, name, ...rest)
      }
      return builder
    })
    await assert.rejects(createPositioningApi(fixture.knex, { positionFieldOptions, beforeResources: api => api.use(PositioningPlugin, config) }), error => {
      let refusal = error
      while (refusal && !refusal.message?.startsWith('Positioning could not create')) refusal = refusal.cause
      assert.ok(refusal, String(error))
      assert.equal(refusal.message, 'Positioning could not create its json_rest_api_positioning_locks table (permission denied for schema public). ' +
        "Create it before start-up, in a deployment migration run by an account that may create tables: knex.schema.createTable('json_rest_api_positioning_locks', table => { table.string('resource', 64).primary() }); " +
        'this account then needs only read and write access to it')
      assert.equal(refusal.cause, denied)
      return true
    })
  })

  it('creates the declared ordinary-table index when registration finds an existing table', async () => {
    const options = {
      positionFieldOptions,
      beforeResources: async api => {
        await api.use(PositioningPlugin, { ...config, autoIndex: true })
        // The primary fixture already created these tables; register against them.
        await api.customize({ methods: { createKnexTable: () => {} } })
      }
    }
    await createPositioningApi(fixture.knex, options)
    const adapter = fixture.api.knex.helpers.getStorageAdapter('tasks')
    const tableName = adapter.getTableName()
    const name = `idx_${tableName}_positioning`
    assert.equal(await hasKnexTableIndex(fixture.knex, tableName, name), fixture.storage === 'knex')
    if (fixture.storage === 'knex') {
      const snapshot = await introspectKnexTableSnapshot(fixture.knex, { tableName })
      assert.deepEqual(snapshot.indexes.find(index => index.name === name)?.columns, ['category_id', 'ordering_key'])
    }
    // Repeated setup must recognize the existing index rather than attempt another CREATE.
    await createPositioningApi(fixture.knex, options)
  })

  // Installed after its resources, the plugin checks and indexes them as it would have on registration.
  const registeredFirst = (fieldOptions = positionFieldOptions) => createPositioningApi(fixture.knex, {
    positionFieldOptions: fieldOptions,
    // The primary fixture already created these tables; register against them.
    beforeResources: api => api.customize({ methods: { createKnexTable: () => {} } })
  })

  it('refuses a late install whose earlier resource has an unusable position field', async () => {
    const api = await registeredFirst({ ...positionFieldOptions, setter: value => value })
    await assert.rejects(api.use(PositioningPlugin, config), error => {
      let current = error
      while (current && current.message !== "Positioning field 'position' cannot have a setter") current = current.cause
      assert.ok(current, error.message)
      return true
    })
    const unknownGroup = await registeredFirst()
    await assert.rejects(unknownGroup.use(PositioningPlugin, { ...config, excludeResources: ['categories', 'projects'] }), error => {
      let current = error
      while (current && current.message !== "Unknown positioning group field 'category'") current = current.cause
      assert.ok(current, error.message)
      return true
    })
  })

  it('creates nothing when a late install is refused, not even its lock table', async () => {
    const lockTable = 'json_rest_api_positioning_locks'
    const api = await registeredFirst({ ...positionFieldOptions, setter: value => value })
    // The primary fixture's install created the table; the refused install must not create it again.
    await fixture.knex.schema.dropTable(lockTable)
    try {
      await assert.rejects(api.use(PositioningPlugin, config))
      assert.equal(await fixture.knex.schema.hasTable(lockTable), false)
    } finally {
      if (!await fixture.knex.schema.hasTable(lockTable)) await fixture.knex.schema.createTable(lockTable, table => table.string('resource', 64).primary())
    }
  })

  it('indexes the resources it finds when installed after them', async () => {
    const adapter = fixture.api.knex.helpers.getStorageAdapter('tasks')
    const tableName = adapter.getTableName()
    const name = `idx_${tableName}_positioning`
    if (await hasKnexTableIndex(fixture.knex, tableName, name)) await fixture.knex.schema.alterTable(tableName, table => table.dropIndex([], name))
    const api = await registeredFirst()
    const warnings = []
    api.log.warn = message => { warnings.push(message) }
    await api.use(PositioningPlugin, { ...config, autoIndex: true })
    if (fixture.storage === 'knex') {
      const snapshot = await introspectKnexTableSnapshot(fixture.knex, { tableName })
      assert.deepEqual(snapshot.indexes.find(index => index.name === name)?.columns, ['category_id', 'ordering_key'])
    } else {
      // Canonical storage keeps the position in a plain slot, which the plugin reports instead of indexing.
      assert.ok(warnings.some(message => /^Positioning reads tasks by \(.*\), but AnyAPI keeps .* in a plain slot/.test(message)), warnings.join('\n'))
    }
    const result = await api.resources.tasks.post({ data: { title: 'Late install', category: null }, format: 'jsonapi' })
    assert.equal(result.data.attributes.position, 'a0')
  })

  if (!storageMode.isAnyApi()) {
    for (const [name, failure] of [
      ['null', null],
      ['undefined', undefined],
      ['typed failure', Object.freeze(new RestApiValidationError('Index inspection failed'))],
      ['long failure', Object.freeze(new Error('Index inspection failed: ' + 'x'.repeat(65536)))]
    ]) {
      for (const loggerFailure of ['none', 'throw', 'reject']) {
        it(`retains best-effort positioning setup after ${name} with a ${loggerFailure} warning sink`, async t => {
          const warnings = []
          const diagnostics = []
          let indexChecks = 0
          const originalQuery = fixture.knex.client.query
          const queryMock = t.mock.method(fixture.knex.client, 'query', function (connection, query, ...args) {
            if (/pragma index_list|information_schema.*statistics|pg_indexes/i.test(query.sql)) {
              indexChecks++
              return Promise.reject(failure)
            }
            return originalQuery.call(this, connection, query, ...args)
          })
          let api
          try {
            api = await createPositioningApi(fixture.knex, {
              positionFieldOptions,
              beforeResources: async api => {
                api.log.warn = (message, diagnostic) => {
                  warnings.push(message)
                  diagnostics.push(diagnostic)
                  if (loggerFailure === 'throw') throw new Error('Warning sink failed')
                  if (loggerFailure === 'reject') return Promise.reject(new Error('Warning sink rejected'))
                }
                await api.use(PositioningPlugin, { ...config, autoIndex: true })
                await api.customize({ methods: { createKnexTable: () => {} } })
              }
            })
          } finally {
            queryMock.mock.restore()
          }
          assert.equal(indexChecks, 1)
          assert.deepEqual(diagnostics.map(({ method, scopeName, phase, backend, transactionOutcome }) => ({ method, scopeName, phase, backend, transactionOutcome })), [{
            method: 'addResource', scopeName: 'tasks', phase: 'positionIndex', backend: fixture.knex.client.config.client, transactionOutcome: 'none'
          }])
          if (name === 'long failure') {
            assert.equal(warnings.length, 1)
            assert.match(warnings[0], /^Could not create positioning index for tasks: Index inspection failed:/)
            assert.ok(warnings[0].length < 10000)
            assert.equal(failure.message.length, 'Index inspection failed: '.length + 65536)
          } else {
            assert.deepEqual(warnings, [`Could not create positioning index for tasks: ${failure == null ? String(failure) : failure.message}`])
          }
          const result = await api.resources.tasks.post({ data: { title: 'After index failure', category: null }, format: 'jsonapi' })
          assert.equal(result.data.attributes.position, 'a0')
          assert.equal(await fixture.count('tasks'), 1)
        })
      }
    }
  }

  it('uses a positioning field supplied by schema enrichment', async () => {
    const api = await createPositioningApi(fixture.knex, {
      positionFieldOptions,
      beforeResources: async api => {
        await api.customize({
          methods: { createKnexTable: () => {} },
          hooks: {
            'schema:enrich': ({ context }) => {
              if (context.scopeName !== 'tasks') return
              context.fields.compiledPosition = context.fields.position
              delete context.fields.position
            }
          }
        })
        await api.use(PositioningPlugin, { ...config, field: 'compiledPosition' })
      }
    })
    const tasks = api.resources.tasks
    assert.equal(tasks.scopeOptions.schema.compiledPosition, undefined)
    assert.equal(tasks.vars.schemaInfo.schemaStructure.compiledPosition.type, 'string')
    const result = await tasks.post({ data: { title: 'Enriched position', category: null }, format: 'jsonapi' })
    assert.equal(result.data.attributes.compiledPosition, 'a0')
    assert.equal(result.data.attributes.position, undefined)
  })

  for (const [name, enrich, message] of [
    // An integer takes no maxLength, which addResource would refuse first.
    ['changed type', fields => { fields.position.type = 'integer'; delete fields.position.maxLength }, /must declare a string 'position'/],
    ['added setter', fields => { fields.position.setter = value => value }, /cannot have a setter/],
    ['removed field', fields => { delete fields.position }, /must declare a string 'position'/]
  ]) {
    it(`rejects an invalid compiled positioning declaration: ${name}`, async () => {
      await assert.rejects(createPositioningApi(fixture.knex, {
        positionFieldOptions,
        beforeResources: async api => {
          await api.customize({
            methods: { createKnexTable: () => {} },
            hooks: {
              'schema:enrich': ({ context }) => {
                if (context.scopeName === 'tasks') enrich(context.fields)
              }
            }
          })
          await api.use(PositioningPlugin, config)
        }
      }), message)
    })
  }

  it('rejects inert options and exposes only implemented positioning helpers', async () => {
    await assert.rejects(createPositioningApi(fixture.knex, {
      beforeResources: api => api.use(PositioningPlugin, { ...config, rebalanceThreshold: 50 })
    }), /rebalanceThreshold is not supported/)
    await assert.rejects(createPositioningApi(fixture.knex, {
      beforeResources: api => api.use(PositioningPlugin, { ...config, defaultPosition: 'middle' })
    }), /defaultPosition must be/)
    assert.equal(fixture.api.positioning.reorder, undefined)
    assert.equal(fixture.api.positioning.isEnabled('tasks'), true)
    assert.equal(fixture.api.positioning.isEnabled('categories'), false)
    assert.equal(fixture.api.positioning.isEnabled('missing'), false)
    const copy = fixture.api.positioning.getConfig()
    copy.filters.push('not-shared')
    assert.deepEqual(fixture.api.positioning.getConfig().filters, ['category'])
  })

  // A mistyped filters would put every group in one ordering; a string excludeResources would match by substring.
  it('refuses an option it does not take and a value of the wrong type at install, naming the option', async () => {
    const known = 'field, filters, excludeResources, beforeIdField, defaultPosition, strategy, autoIndex'
    for (const [options, field, message] of [
      [{ filter: ['category'] }, 'filter', `PositioningPlugin: unknown option 'filter' (did you mean 'filters'?). It takes: ${known}`],
      [{ autoindex: false }, 'autoindex', `PositioningPlugin: unknown option 'autoindex' (did you mean 'autoIndex'?). It takes: ${known}`],
      [{ filters: 'category' }, 'filters', "PositioningPlugin: filters must be an array of field names such as ['status'] (got 'category')"],
      [{ excludeResources: 'audit_log' }, 'excludeResources', "PositioningPlugin: excludeResources must be an array of resource names (got 'audit_log')"],
      [{ field: '' }, 'field', "PositioningPlugin: field must be a non-empty field name (got '')"],
      [{ beforeIdField: 3 }, 'beforeIdField', 'PositioningPlugin: beforeIdField must be a non-empty field name (got 3)'],
      [{ autoIndex: 'no' }, 'autoIndex', "PositioningPlugin: autoIndex must be true or false (got 'no')"]
    ]) {
      await assert.rejects(createPositioningApi(fixture.knex, {
        beforeResources: api => api.use(PositioningPlugin, { ...config, ...options })
      }), error => {
        assert.equal(error.code, 'REST_API_VALIDATION', `${error?.name}: ${error?.message}`)
        assert.deepEqual(error.details.fields, [field])
        assert.equal(error.message, message)
        return true
      }, JSON.stringify(options))
    }
  })

  // The install check lets an option set to undefined through as not given, so it must keep its default.
  it('keeps the default of an option set to undefined', async () => {
    const api = await createPositioningApi(fixture.knex, {
      positionFieldOptions,
      beforeResources: async api => {
        await api.customize({ methods: { createKnexTable: () => {} } })
        await api.use(PositioningPlugin, { ...config, field: undefined, beforeIdField: undefined, defaultPosition: undefined, strategy: undefined })
      }
    })
    const { field, beforeIdField, defaultPosition, strategy } = api.positioning.getConfig()
    assert.deepEqual({ field, beforeIdField, defaultPosition, strategy }, { field: 'position', beforeIdField: 'beforeId', defaultPosition: 'last', strategy: 'fractional' })
    const result = await api.resources.tasks.post({ data: { title: 'Default options', category: null }, format: 'jsonapi' })
    assert.equal(result.data.attributes.position, 'a0')
  })
})

describe(`Positioning with exact large IDs (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createPositioningApi,
      apiOptions: {
        beforeResources: api => api.use(PositioningPlugin, {
          filters: ['category'], excludeResources: ['categories', 'projects', 'items'], autoIndex: false
        })
      },
      tables: { tasks: 'positioning_tasks', categories: 'positioning_categories', projects: 'positioning_projects', items: 'positioning_items' }
    })
    // Ordinary fixtures normally use 32-bit generated IDs on these drivers.
    if (fixture.storage === 'knex' && databaseClient === 'pg') {
      await fixture.knex.raw('ALTER TABLE ?? ALTER COLUMN ?? TYPE bigint', ['positioning_tasks', 'id'])
    } else if (fixture.storage === 'knex' && databaseClient === 'mysql2') {
      await fixture.knex.raw('ALTER TABLE ?? MODIFY ?? bigint unsigned NOT NULL AUTO_INCREMENT', ['positioning_tasks', 'id'])
    }
  })
  after(async () => { await fixture?.close() })

  it('positions between adjacent IDs that collapse to the same JavaScript number', async () => {
    const post = data => fixture.api.resources.tasks.post({ data, format: 'jsonapi' })
    const neighbor = await fixture.seed('tasks', { title: 'Neighbor' })
    const target = await fixture.seed('tasks', { title: 'Target' })
    const adapter = fixture.api.knex.helpers.getStorageAdapter('tasks')
    for (const [record, id] of [[neighbor, '9007199254740992'], [target, '9007199254740993']]) {
      // Existing/imported 64-bit identities must not be rounded by positioning reads.
      await adapter.buildBaseQuery().where(adapter.getIdColumn(), adapter.translateFilterValue('id', record.id))
        .update({ [adapter.getIdColumn()]: id })
      record.id = id
    }
    const placed = (await post({ id: '1', title: 'Between', category: null, beforeId: target.id })).data
    assert.equal(neighbor.id, '9007199254740992')
    assert.equal(target.id, '9007199254740993')
    assert.ok(neighbor.attributes.position < placed.attributes.position)
    assert.ok(placed.attributes.position < target.attributes.position)
    const result = await fixture.api.resources.tasks.query({ format: 'jsonapi', queryParams: { sort: ['position'] } })
    assert.deepEqual(result.data.map(record => record.attributes.title), ['Neighbor', 'Between', 'Target'])
  })
})

describe(`Positioning with an omitted large group ID (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      apiOptions: {
        itemOptions: {
          schema: {
            id: { type: 'id' },
            name: { type: 'string', required: true },
            groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true, search: true },
            position: { type: 'string', maxLength: 255 },
            beforeId: { type: 'string', virtual: true }
          },
          sortableFields: ['id', 'position']
        }
      }
    })
    await fixture.api.use(PositioningPlugin, { filters: ['group'], excludeResources: ['groups'], autoIndex: false })
    const groupColumn = fixture.api.knex.helpers.getStorageAdapter('items').translateColumn('groupId')
    if (fixture.storage === 'knex' && databaseClient === 'pg') {
      await fixture.knex.raw('ALTER TABLE ?? ALTER COLUMN ?? TYPE bigint', ['conformance_groups', 'id'])
      await fixture.knex.raw('ALTER TABLE ?? ALTER COLUMN ?? TYPE bigint', ['conformance_items', groupColumn])
    } else if (fixture.storage === 'knex' && databaseClient === 'mysql2') {
      await fixture.knex.raw('ALTER TABLE ?? MODIFY ?? bigint unsigned NOT NULL AUTO_INCREMENT', ['conformance_groups', 'id'])
      await fixture.knex.raw('ALTER TABLE ?? MODIFY ?? bigint unsigned NULL', ['conformance_items', groupColumn])
    }
  })
  after(async () => { await fixture?.close() })

  it('retains the exact stored group while moving a record without resubmitting its group', async () => {
    const group = await fixture.seed('groups', { name: 'Large group' })
    const members = []
    for (const name of ['First', 'Target', 'Moving']) {
      members.push(await fixture.seed('items', { name }, { group: { data: { type: 'groups', id: group.id } } }))
    }
    const groupAdapter = fixture.api.knex.helpers.getStorageAdapter('groups')
    const itemAdapter = fixture.api.knex.helpers.getStorageAdapter('items')
    const largeId = '9007199254740993'
    await groupAdapter.buildBaseQuery().where(groupAdapter.getIdColumn(), group.id)
      .update({ [groupAdapter.getIdColumn()]: largeId })
    await itemAdapter.buildBaseQuery().where(itemAdapter.translateColumn('groupId'), group.id)
      .update({ [itemAdapter.translateColumn('groupId')]: largeId })

    const moved = (await fixture.api.resources.items.patch({
      id: members[2].id, data: { beforeId: members[1].id }, format: 'jsonapi'
    })).data
    assert.ok(members[0].attributes.position < moved.attributes.position)
    assert.ok(moved.attributes.position < members[1].attributes.position)
    assert.equal(moved.relationships.group.data.id, largeId)
    const result = await fixture.api.resources.items.query({ format: 'jsonapi', queryParams: { sort: ['position'] } })
    assert.deepEqual(result.data.map(record => record.attributes.name), ['First', 'Moving', 'Target'])
    assert.equal(new Set(result.data.map(record => record.attributes.position)).size, 3)
  })
})

describe(`Positioning a record its parent's PUT links (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      apiOptions: {
        itemOptions: {
          schema: {
            id: { type: 'id' },
            name: { type: 'string', required: true },
            groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true, search: true },
            position: { type: 'string', maxLength: 255 },
            beforeId: { type: 'string', virtual: true }
          },
          sortableFields: ['id', 'position']
        }
      }
    })
    await fixture.api.use(PositioningPlugin, { excludeResources: ['groups'], autoIndex: false })
  })
  after(async () => { await fixture?.close() })

  it('keeps the place of a record that a PUT creating its parent links', async () => {
    const first = await fixture.seed('items', { name: 'First' })
    const second = await fixture.seed('items', { name: 'Second' })
    // The PUT links First through a PATCH of its own, which moves no record.
    await fixture.api.resources.groups.put({
      id: '500',
      document: { data: { type: 'groups', id: '500', attributes: { name: 'Created' }, relationships: { items: { data: [{ type: 'items', id: first.id }] } } } },
      returning: 'none'
    })
    const result = await fixture.api.resources.items.query({ format: 'jsonapi', queryParams: { sort: ['position'] } })
    assert.deepEqual(result.data.map(record => [record.attributes.name, record.attributes.position, record.relationships.group.data?.id]), [
      ['First', first.attributes.position, '500'],
      ['Second', second.attributes.position, undefined]
    ])
  })
})
