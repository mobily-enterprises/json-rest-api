import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import express from 'express'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { causesOf, createJsonApiDocument, createRelationship, createToManyRelationship, resourceIdentifier, writeConflict } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { createAnyApiFieldEvolutionApi, emptyAnyApiTables } from './fixtures/api-configs.js'
import { AnyapiRegistry } from '../plugins/core/lib/anyapi/anyapi-registry.js'
import { ensureAnyApiSchema } from '../plugins/core/lib/anyapi/schema-utils.js'
import { listKnexTableIndexes } from '../plugins/core/lib/dbIntrospection.js'
import { moveAnyApiFieldSlot } from '../index.js'

const tenant = 'field_evolution'
const note = { type: 'string', nullable: true, search: true }

// These tests are about what several servers sharing one set of metadata rows see.
// The file shares one database, emptied before each case; a case that changes the
// table layout or needs a pool of several connections owns a database instead.
let shared
before(async () => {
  shared = await createTestDatabase()
  await ensureAnyApiSchema(shared.knex)
})
after(async () => {
  try { await shared?.close() } finally { if (shared) storageMode.clearRegistry(shared.knex) }
})

function syncCase (name, run, { ownDatabase } = {}) {
  describe(`AnyAPI schema sync (${databaseClient}): ${name}`, () => {
    let database
    before(async () => {
      if (ownDatabase) database = await createTestDatabase(undefined, ownDatabase)
      else await emptyAnyApiTables(shared.knex)
    })
    after(async () => {
      try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
    })
    it(name, async () => run((database ?? shared).knex))
  })
}

const server = (knex, options = {}) => createAnyApiFieldEvolutionApi(knex, options)
const slotsOf = async (knex, resource = 'items') => {
  const config = await knex('any_resource_configs').where({ tenant_id: tenant, resource }).first()
  return Object.fromEntries((await knex('any_field_configs').where({ resource_config_id: config.id })).map(row => [row.field_name, row.slot_column]))
}
const versionOf = async (knex, resource = 'items') => Number((await knex('any_resource_configs').where({ tenant_id: tenant, resource }).first()).schema_version)
const post = (api, attributes) => api.resources.items.post({ document: createJsonApiDocument('items', attributes) })
// A validation refusal of `field` as an attribute the server does not know.
const refusesUnknownAttribute = field => error => {
  const chain = causesOf(error)
  assert.ok(chain.some(current => current.code === 'REST_API_VALIDATION' &&
    current.details?.violations?.some(violation => violation.field === `data.attributes.${field}`)),
  chain.map(current => `${current.name} ${current.code}: ${current.message} ${JSON.stringify(current.details)}`).join(' <- '))
  return true
}
const countQueries = async (knex, pattern, run) => {
  let count = 0
  const listener = ({ sql }) => { if (pattern.test(sql)) count++ }
  knex.on('query', listener)
  try { await run() } finally { knex.off('query', listener) }
  return count
}

syncCase('concurrent field additions never share a slot', async (knex) => {
  const api = await server(knex)
  const registry = api.anyapi.registry
  const other = new AnyapiRegistry({ knex })
  let allocated, release
  const firstAllocated = new Promise(resolve => { allocated = resolve })
  const released = new Promise(resolve => { release = resolve })
  let locks = 0
  let secondWaiting
  const waiting = new Promise(resolve => { secondWaiting = resolve })
  const listener = ({ sql }) => { if (/any_resource_configs.*for update/i.test(sql) && ++locks === 2) secondWaiting() }
  knex.on('query', listener)
  try {
    const first = api.transaction(async transaction => {
      await registry.allocateField({ tenant, resource: 'items', fieldName: 'first', definition: { type: 'string' } }, { transaction })
      allocated()
      await released
    })
    await firstAllocated
    // A separate registry and connection: the second server's view.
    const second = other.allocateField({ tenant, resource: 'items', fieldName: 'second', definition: { type: 'string' } })
    await Promise.race([second.catch(() => {}), waiting])
    release()
    const results = await Promise.allSettled([first, second])
    assert.equal(results[0].status, 'fulfilled')
    if (results[1].status === 'rejected') {
      // SQLite refuses the second writer instead of queueing it: a write conflict, the driver's busy error its cause.
      assert.equal(databaseClient, 'better-sqlite3')
      writeConflict(['SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT'], 'busy')(results[1].reason)
    }
  } finally {
    knex.off('query', listener)
  }
  const slots = await slotsOf(knex)
  assert.equal(new Set(Object.values(slots)).size, Object.keys(slots).length, `Shared slot in ${JSON.stringify(slots)}`)
  assert.equal(await versionOf(knex), 1 + Object.keys(slots).filter(name => ['first', 'second'].includes(name)).length)
}, { ownDatabase: { concurrent: true, maxConnections: 4 } })

syncCase('the metadata tables refuse two fields in one slot', async (knex) => {
  await server(knex)
  const config = await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).first()
  await assert.rejects(knex('any_field_configs').insert({
    resource_config_id: config.id, field_name: 'copy', slot_type: 'string', slot_index: 1, slot_column: 'string_1'
  }), /unique|duplicate/i)
})

syncCase('an upgrade refuses metadata whose fields already share a slot', async (knex) => {
  await server(knex)
  await knex.schema.alterTable('any_field_configs', table => table.dropUnique(['resource_config_id', 'slot_column'], 'any_field_configs_resource_slot_unique'))
  const config = await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).first()
  await knex('any_field_configs').insert({ resource_config_id: config.id, field_name: 'copy', slot_type: 'string', slot_index: 1, slot_column: 'string_1' })
  await assert.rejects(ensureAnyApiSchema(knex), /slot metadata repair required.*string_1/)
}, { ownDatabase: {} })

syncCase('an upgrade restores the slot index, rebuilding one an interrupted build left invalid', async (knex) => {
  await server(knex, { fields: { note } })
  const index = 'any_field_configs_resource_slot_unique'
  await knex.schema.alterTable('any_field_configs', table => table.dropUnique(['resource_config_id', 'slot_column'], index))
  if (databaseClient === 'pg') {
    // A concurrent build that fails (here on the two fields of one resource) leaves an invalid index of that name.
    await assert.rejects(knex.raw('create unique index concurrently ?? on any_field_configs (resource_config_id)', [index]))
    assert.equal((await listKnexTableIndexes(knex, 'any_field_configs')).get(index)?.valid, false)
  }
  await ensureAnyApiSchema(knex)
  assert.equal((await listKnexTableIndexes(knex, 'any_field_configs')).get(index)?.valid, true)
  const config = await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).first()
  const field = slot => ({ resource_config_id: config.id, field_name: `copy_${slot}`, slot_type: 'string', slot_index: 1, slot_column: slot })
  await assert.rejects(knex('any_field_configs').insert(field('string_1')), /unique|duplicate/i)
  await knex('any_field_configs').insert(field('string_9'))
}, { ownDatabase: {} })

for (const populated of [false, true]) {
  syncCase(`a server with the older declaration keeps runtime fields (${populated ? 'populated' : 'empty'})`, async (knex) => {
    const first = await server(knex)
    await first.resources.items.addKnexFields({
      fields: { note },
      searchSchema: { noteContains: { type: 'string', actualField: 'note', filterOperator: 'contains' } }
    })
    const slots = await slotsOf(knex)
    if (populated) await post(first, { name: 'Stored', note: 'kept value' })

    // Before the fix, this registration deleted note's mapping, or refused to boot once records existed.
    const restarted = await server(knex)
    assert.deepEqual(await slotsOf(knex), slots)
    const created = await post(restarted, { name: 'After restart', note: 'new value' })
    assert.equal(created.data.attributes.note, 'new value')
    const found = await restarted.resources.items.query({ queryParams: { filters: { noteContains: 'value' } } })
    assert.equal(found.data.length, populated ? 2 : 1)
  })
}

syncCase('runtime fields whose callbacks no code supplies are hidden, not served without them', async (knex) => {
  const first = await server(knex)
  const serialize = value => value == null ? null : `stored:${value}`
  await first.resources.items.addKnexFields({
    fields: { coded: { type: 'string', nullable: true, storage: { serialize } } },
    // A filter named after its field targets it without actualField.
    searchSchema: { coded: { type: 'string', filterOperator: '=' } }
  })
  const created = await post(first, { name: 'Value', coded: 'secret' })
  const slots = await slotsOf(knex)

  const warnings = []
  const restarted = await server(knex, { logger: { warn: (...args) => warnings.push(args) } })
  assert.match(String(warnings[0]?.[0]), /hides stored fields/)
  assert.deepEqual(warnings[0][1].filters, ['coded'])
  await assert.rejects(restarted.resources.items.query({ queryParams: { filters: { coded: 'stored:secret' } } }), { code: 'REST_API_VALIDATION' })
  const read = await restarted.resources.items.get({ id: created.data.id })
  assert.equal(Object.hasOwn(read.data.attributes, 'coded'), false)
  await assert.rejects(post(restarted, { name: 'Other', coded: 'plain' }), /validation failed/)
  assert.deepEqual(await slotsOf(knex), slots)

  // A hidden field leaves the declared sortable fields too: no sort reads its slot.
  const sorting = await server(knex, { sortableFields: ['id', 'name', 'coded'] })
  await assert.rejects(sorting.resources.items.query({ queryParams: { sort: ['coded'] } }), error => {
    assert.equal(error.code, 'REST_API_VALIDATION', error.message)
    assert.match(error.message, /Field 'coded' is not sortable/)
    return true
  })

  const declared = await server(knex, { fields: { coded: { type: 'string', nullable: true, storage: { serialize } } } })
  assert.equal((await declared.resources.items.get({ id: created.data.id })).data.attributes.coded, 'stored:secret')
})

syncCase('a sortable list whose fields are all hidden still refuses every other sort', async (knex) => {
  const first = await server(knex)
  await first.resources.items.addKnexFields({
    fields: { coded: { type: 'string', nullable: true, storage: { serialize: value => value == null ? null : `stored:${value}` } } }
  })
  await post(first, { name: 'Value', coded: 'secret' })

  const restarted = await server(knex, { sortableFields: ['coded'] })
  await assert.rejects(restarted.resources.items.query({ queryParams: { sort: ['name'] } }), error => {
    assert.equal(error.code, 'REST_API_VALIDATION', error.message)
    assert.match(error.message, /Field 'name' is not sortable/)
    return true
  })
  assert.equal((await restarted.resources.items.query({ queryParams: { sort: ['-id'] } })).data.length, 1)

  // An empty declared list means every field: hiding one keeps the others sortable.
  const everyField = await server(knex, { sortableFields: [] })
  assert.equal((await everyField.resources.items.query({ queryParams: { sort: ['name'] } })).data.length, 1)
})

syncCase('a declared field whose callbacks are not stored is hidden when the resource loads from storage', async (knex) => {
  const serialize = value => value == null ? null : `stored:${value}`
  const first = await server(knex, {
    fields: { coded: { type: 'string', nullable: true, storage: { serialize } } },
    searchSchema: {
      coded: { type: 'string', filterOperator: '=' },
      codedIs: { type: 'string', actualField: 'coded', filterOperator: '=' },
      either: { type: 'string', oneOf: ['name', 'coded'], filterOperator: 'contains' },
      named: { type: 'string', actualField: 'name', filterOperator: '=' }
    }
  })
  const created = await post(first, { name: 'Value', coded: 'secret' })

  const warnings = []
  const loader = await server(knex, { declare: false, logger: { warn: (...args) => warnings.push(args) } })
  const items = await loader.anyapi.loadResource('items')
  const warning = warnings.find(([message]) => /hides stored fields/.test(String(message)))?.[1]
  assert.deepEqual(warning?.fields, ['coded'])
  assert.deepEqual([...warning.filters].sort(), ['coded', 'codedIs', 'either'])
  assert.equal(Object.hasOwn((await items.get({ id: created.data.id })).data.attributes, 'coded'), false)
  for (const filter of ['coded', 'codedIs', 'either']) {
    await assert.rejects(items.query({ queryParams: { filters: { [filter]: 'stored:secret' } } }), { code: 'REST_API_VALIDATION' }, filter)
  }
  assert.equal((await items.query({ queryParams: { filters: { named: 'Value' } } })).data.length, 1)
  await assert.rejects(post(loader, { name: 'Other', coded: 'plain' }), refusesUnknownAttribute('coded'))
})

// JSON holds no Infinity or NaN, so such a value counts as code the stored row cannot carry.
syncCase('a declared field holding a number JSON cannot store is hidden when the resource loads from storage', async (knex) => {
  const first = await server(knex, { fields: { ceiling: { type: 'number', nullable: true, max: Infinity } } })
  const created = await post(first, { name: 'Value', ceiling: 5 })

  const warnings = []
  const loader = await server(knex, { declare: false, logger: { warn: (...args) => warnings.push(args) } })
  const items = await loader.anyapi.loadResource('items')
  const warning = warnings.find(([message]) => /hides stored fields/.test(String(message)))?.[1]
  assert.deepEqual(warning?.fields, ['ceiling'])
  const read = await items.get({ id: created.data.id })
  assert.equal(read.data.attributes.name, 'Value')
  assert.equal(Object.hasOwn(read.data.attributes, 'ceiling'), false)
})

// Releases before 3.8 accepted min and max on a string and stored them as declared, though nothing checked them.
syncCase('a stored string bound an earlier release ignored is dropped with a warning when the definition loads', async (knex) => {
  const first = await server(knex, { fields: { note } })
  await first.resources.items.addKnexFields({ fields: { extra: { type: 'string', nullable: true } } })
  const row = await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).first()
  const stored = JSON.parse(row.definition_json)
  stored.options.schema.note = { ...stored.options.schema.note, max: 5 }
  stored.runtime.schema.extra = { ...stored.runtime.schema.extra, min: 3 }
  await knex('any_resource_configs').where({ id: row.id }).update({ definition_json: JSON.stringify(stored) })

  for (const declare of [false, true]) {
    const warnings = []
    const loader = await server(knex, { declare, ...(declare ? { fields: { note } } : {}), logger: { warn: (...args) => warnings.push(args) } })
    const items = declare ? loader.resources.items : await loader.anyapi.loadResource('items')
    // Loading reports the declaration's bounds, publishing those of fields added at run time.
    const bounds = warnings.filter(([message]) => /drops stored bounds/.test(String(message))).flatMap(([, details]) => details.bounds)
    assert.deepEqual([...new Set(bounds)].sort(), declare ? ['extra.min'] : ['extra.min', 'note.max'], `declare: ${declare}`)
    // As before, neither bound limits a value.
    const created = await post(loader, { name: `Value ${declare}`, note: 'longer than five', extra: 'x' })
    assert.deepEqual([created.data.attributes.note, created.data.attributes.extra], ['longer than five', 'x'])
    assert.equal(Object.hasOwn(items.vars.schemaInfo.schemaStructure.extra, 'min'), false)
  }
  // A declaration in code is still refused.
  await assert.rejects(server(knex, { fields: { note: { ...note, max: 5 } } }), /declares max, .* declare maxLength: 5 instead/)
})

syncCase('another server reloads a runtime field with its search schema', async (knex) => {
  const changes = []
  const first = await server(knex, { pluginOptions: { onSchemaChanged: change => changes.push(change) } })
  assert.deepEqual(changes.map(change => [change.resource, change.version]), [['groups', 1], ['items', 1]])
  changes.length = 0
  const second = await server(knex, { pluginOptions: { onSchemaChanged: change => changes.push(change) } })
  assert.deepEqual(changes, [], 'Repeating an unchanged declaration changes nothing')
  const version = await versionOf(knex)
  assert.equal(version, 1)

  await first.resources.items.addKnexFields({
    fields: { note },
    searchSchema: { noteContains: { type: 'string', actualField: 'note', filterOperator: 'contains' } }
  })
  assert.deepEqual(changes, [{ tenant, resource: 'items', version: version + 1 }])
  await assert.rejects(post(second, { name: 'Stale', note: 'value' }), refusesUnknownAttribute('note'))

  assert.equal(await second.anyapi.handleSchemaChange(changes[0]), true)
  assert.equal(await second.anyapi.handleSchemaChange(changes[0]), false)
  assert.equal(await second.anyapi.handleSchemaChange({ ...changes[0], tenant: 'other' }), false)
  assert.equal(second.resources.items.vars.schemaInfo.descriptor.schemaVersion, version + 1)
  const created = await post(second, { name: 'Fresh', note: 'value' })
  assert.equal(created.data.attributes.note, 'value')
  const found = await second.resources.items.query({ queryParams: { filters: { noteContains: 'alu' } } })
  assert.deepEqual(found.data.map(row => row.id), [created.data.id])

  await assert.rejects(first.resources.items.addKnexFields({ fields: { name: { type: 'string' } } }), /already exists/)
  assert.equal(changes.length, 1, 'A rejected addition is not announced')
  assert.equal(await versionOf(knex), version + 1)
})

// Every record write holds the resource's config row with a shared lock, so a start that changes nothing must not queue for it.
syncCase('an unchanged registration locks nothing; a changed one locks the resource row', async (knex) => {
  const unique = { code: { type: 'string', nullable: true, unique: true } }
  await server(knex, { fields: unique })
  const locks = /for update|lock in share mode|for share|for key share/i
  assert.equal(await countQueries(knex, locks, () => server(knex, { fields: unique })), 0, 'an unchanged start locks nothing')
  // SQLite has no row locks: its write lock serializes the change.
  const changed = await countQueries(knex, /any_resource_configs.*for update/i, () => server(knex, { fields: { ...unique, note } }))
  assert.equal(changed, databaseClient === 'better-sqlite3' ? 0 : 1, 'the change locks the row it changes')
  assert.ok(Object.hasOwn(await slotsOf(knex), 'note'))
})

syncCase('each server keeps the fields the other added', async (knex) => {
  const first = await server(knex)
  const second = await server(knex)
  await first.resources.items.addKnexFields({ fields: { fromFirst: note } })
  await second.resources.items.addKnexFields({ fields: { fromSecond: note } })
  const created = await post(second, { name: 'Both', fromFirst: 'one', fromSecond: 'two' })
  assert.deepEqual([created.data.attributes.fromFirst, created.data.attributes.fromSecond], ['one', 'two'])
  await first.resources.items.reloadSchema()
  assert.equal((await first.resources.items.get({ id: created.data.id })).data.attributes.fromSecond, 'two')
})

syncCase('schema checks pick up changes without notifications', async (knex) => {
  const first = await server(knex)
  const eager = await server(knex, { pluginOptions: { schemaCheckInterval: 0 } })
  const lazy = await server(knex, { pluginOptions: { schemaCheckInterval: 60000 } })
  const checks = await countQueries(knex, /schema_version/, () => eager.resources.items.query())
  assert.equal(checks, 1)
  assert.equal(await countQueries(knex, /schema_version/, () => lazy.resources.items.query()), 0)

  await first.resources.items.addKnexFields({ fields: { note } })
  assert.equal((await post(eager, { name: 'Eager', note: 'checked' })).data.attributes.note, 'checked')
  // The interval has not elapsed; the rejected write itself triggers the check and one retry.
  assert.equal((await post(lazy, { name: 'Lazy', note: 'retried' })).data.attributes.note, 'retried')

  await first.resources.items.addKnexFields({ fields: { other: note } })
  await assert.rejects(lazy.transaction(async transaction => lazy.resources.items.post({
    document: createJsonApiDocument('items', { name: 'Inside', other: 'value' }), transaction
  })), refusesUnknownAttribute('other'), 'A caller transaction never reloads from metadata it may not have committed')
})

// A request that names no transaction runs outside the api.transaction whose callback makes it,
// so its schema check reads and publishes committed metadata, whatever becomes of that transaction.
syncCase('a request made in a transaction callback but outside the transaction checks the schema outside it', async (knex) => {
  const first = await server(knex)
  const eager = await server(knex, { pluginOptions: { schemaCheckInterval: 0 } })
  await first.resources.items.addKnexFields({ fields: { note } })
  const version = await versionOf(knex)
  await assert.rejects(eager.transaction(async transaction => {
    // PostgreSQL refuses every later statement of a transaction after a failed one.
    await transaction.raw('select * from no_such_table').catch(() => {})
    assert.equal((await post(eager, { name: 'Outside', note: 'checked' })).data.attributes.note, 'checked')
    throw new Error('undone')
  }), /undone/)
  assert.equal(eager.resources.items.vars.schemaInfo.descriptor.schemaVersion, version, 'the rollback keeps the committed schema')
  assert.ok(Object.hasOwn(eager.resources.items.vars.schemaInfo.schemaStructure, 'note'))
}, { ownDatabase: { concurrent: true, maxConnections: 4 } })

// Neither alias is a schema field or a filter, so the sort resolves it through the stored descriptor.
syncCase('a listed sortable alias sorts by the slot of the field it names', async (knex) => {
  const api = await server(knex, {
    fields: {
      groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true },
      code: { type: 'string', nullable: true, as: 'label' }
    },
    sortableFields: ['name', 'group', 'label']
  })
  const groups = []
  for (const name of ['G1', 'G2', 'G3']) groups.push((await api.resources.groups.post({ document: createJsonApiDocument('groups', { name }) })).data.id)
  for (const [name, group, code] of [['a', 2, 'q'], ['b', 0, 'r'], ['c', 1, 'p']]) {
    await api.resources.items.post({ document: createJsonApiDocument('items', { name, code }, { group: createRelationship(resourceIdentifier('groups', groups[group])) }) })
  }
  const names = async sort => (await api.resources.items.query({ queryParams: { sort: [sort] } })).data.map(item => item.attributes.name)
  assert.deepEqual(await names('group'), ['b', 'c', 'a'])
  assert.deepEqual(await names('-group'), ['a', 'c', 'b'])
  assert.deepEqual(await names('label'), ['c', 'a', 'b'])
  assert.deepEqual(await names('-label'), ['b', 'a', 'c'])
  // A cursor carries the alias's value, the group's id as a string, and continues after it.
  for (const [sort, expected] of [['group', ['b', 'c', 'a']], ['-label', ['b', 'a', 'c']]]) {
    const seen = []
    let after
    do {
      const page = await api.resources.items.query({ queryParams: { sort: [sort], page: { size: 1, ...(after ? { after } : {}) } } })
      seen.push(...page.data.map(item => item.attributes.name))
      after = page.meta.pagination.cursor?.next
    } while (after && seen.length < 4)
    assert.deepEqual(seen, expected, sort)
  }
})

syncCase('loading every stored resource takes as many statements for 30 resources as for 3', async (knex) => {
  const statementsFor = async extraResources => {
    const tenantId = `stored_${extraResources}`
    await server(knex, { tenantId, extraResources })
    const empty = await server(knex, { tenantId, declare: false })
    const statements = await countQueries(knex, /./, () => empty.anyapi.loadResources())
    assert.equal(Object.keys(empty.resources).length, extraResources + 2)
    return statements
  }
  assert.equal(await statementsFor(30), await statementsFor(3))
})

syncCase('reloading resources at once takes as many statements for 20 resources as for 2', async (knex) => {
  const statementsFor = async extraResources => {
    const api = await server(knex, { tenantId: `reload_${extraResources}`, extraResources })
    const names = Array.from({ length: extraResources }, (_, index) => `extra_${index + 1}`)
    const statements = await countQueries(knex, /./, () => Promise.all(names.map(name => api.resources[name].reloadSchema())))
    assert.deepEqual(names.map(name => api.resources[name].vars.schemaInfo.descriptor.schemaVersion), names.map(() => 1))
    return statements
  }
  assert.equal(await statementsFor(20), await statementsFor(2))
})

syncCase('an unchanged restart reads each resource\'s config row once, at 60 resources as at 5', async (knex) => {
  const configReads = /^\s*select\b[\s\S]*\bfrom\W+any_resource_configs\b/i
  const restartFor = async extraResources => {
    const tenantId = `restart_${extraResources}`
    await server(knex, { tenantId, extraResources })
    return countQueries(knex, configReads, () => server(knex, { tenantId, extraResources }))
  }
  const few = await restartFor(5)
  const many = await restartFor(60)
  // The start's own reads are the same at both sizes; each further resource adds its one unlocked read.
  assert.equal((many - few) / 55, 1, `config row reads: ${few} at 5 extra resources, ${many} at 60`)
})

syncCase('createKnexTable after the start reruns no schema check, at 10 resources as at 1', async (knex) => {
  // Catalog reads, and the start's probe for records without a logical id.
  const check = /information_schema|pragma|sqlite_master|\bpg_(index|indexes|class|proc|namespace|stat\w*)\b|logical_id\W*\s+is\s+null/i
  const callsFor = async extraResources => {
    const api = await server(knex, { tenantId: `tables_${extraResources}`, extraResources, createTable: false })
    const calls = []
    for (const name of Object.keys(api.resources)) {
      const statements = []
      const listener = ({ sql }) => statements.push(sql)
      knex.on('query', listener)
      try { await api.resources[name].createKnexTable() } finally { knex.off('query', listener) }
      calls.push(statements)
    }
    return calls
  }
  const few = await callsFor(1)
  const many = await callsFor(10)
  assert.deepEqual(few.concat(many).flat().filter(sql => check.test(sql)), [])
  const counts = calls => [...new Set(calls.map(statements => statements.length))]
  assert.deepEqual(counts(many), counts(few))
})

syncCase('adding fields stores their configuration in as many statements for 18 fields as for 2', async (knex) => {
  const statementsFor = async count => {
    const api = await server(knex, { tenantId: `fields_${count}` })
    // Half strings, half numbers: enough of each pool's free slots for 18.
    const fields = Object.fromEntries(Array.from({ length: count }, (_, index) => [`added${index}`, { type: index % 2 ? 'number' : 'string', nullable: true }]))
    fields.ownerId = { type: 'id', belongsTo: 'groups', as: 'owner', nullable: true }
    const statements = await countQueries(knex, /./, () => api.resources.items.addKnexFields({ fields }))
    const stored = new Set((await knex('any_field_configs').join('any_resource_configs', 'any_resource_configs.id', 'any_field_configs.resource_config_id')
      .where({ tenant_id: `fields_${count}`, resource: 'items' }).select('field_name')).map(row => row.field_name))
    assert.deepEqual(Object.keys(fields).filter(name => !stored.has(name)), [])
    return statements
  }
  assert.equal(await statementsFor(18), await statementsFor(2))
})

syncCase('a server with no declarations loads stored resources on demand', async (knex) => {
  const first = await server(knex, {
    fields: { groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true } }
  })
  await first.resources.items.addKnexFields({ fields: { note } })
  const group = await first.resources.groups.post({ document: createJsonApiDocument('groups', { name: 'Group' }) })
  const item = await first.resources.items.post({
    document: createJsonApiDocument('items', { name: 'Item', note: 'runtime' }, { group: createRelationship(resourceIdentifier('groups', group.data.id)) })
  })

  const empty = await server(knex, { declare: false })
  assert.equal(await empty.anyapi.loadResource('missing'), null)
  const items = await empty.anyapi.loadResource('items')
  assert.equal(items, empty.resources.items)
  assert.ok(empty.resources.groups, 'belongsTo targets load with the resource')
  const read = await items.get({ id: item.data.id, queryParams: { include: ['group'] } })
  assert.equal(read.data.attributes.note, 'runtime')
  assert.equal(read.included[0].attributes.name, 'Group')
  assert.equal(await empty.anyapi.loadResource('items'), items)

  const all = await server(knex, { declare: false })
  await all.anyapi.loadResources()
  assert.deepEqual(Object.keys(all.resources).sort(), ['groups', 'items'])
  const before = await slotsOf(knex)
  await all.resources.items.addKnexFields({ fields: { later: note } })
  assert.deepEqual({ ...await slotsOf(knex), later: undefined }, { ...before, later: undefined })
})

syncCase('a stored resource loads with the targets of its hasOne relationships', async (knex) => {
  const first = await server(knex, {
    fields: { groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true } },
    groupRelationships: { firstItem: { type: 'hasOne', target: 'items', foreignKey: 'groupId' } }
  })
  const group = await first.resources.groups.post({ document: createJsonApiDocument('groups', { name: 'Group' }) })
  await first.resources.items.post({
    document: createJsonApiDocument('items', { name: 'Only item' }, { group: createRelationship(resourceIdentifier('groups', group.data.id)) })
  })

  const empty = await server(knex, { declare: false })
  await empty.anyapi.loadResource('groups')
  assert.ok(empty.resources.items, 'hasOne targets load with the resource')
  const read = await empty.resources.groups.get({ id: group.data.id, queryParams: { include: ['firstItem'] } })
  assert.deepEqual(read.included.map(record => record.attributes.name), ['Only item'])
})

syncCase('a stored resource loads with the targets of belongsTo fields added at run time', async (knex) => {
  const first = await server(knex)
  await first.resources.items.addKnexFields({ fields: { ownerId: { type: 'id', belongsTo: 'groups', as: 'owner', nullable: true } } })
  const group = await first.resources.groups.post({ document: createJsonApiDocument('groups', { name: 'Owner' }) })
  const item = await first.resources.items.post({
    document: createJsonApiDocument('items', { name: 'Owned' }, { owner: createRelationship(resourceIdentifier('groups', group.data.id)) })
  })

  const empty = await server(knex, { declare: false })
  await empty.anyapi.loadResource('items')
  assert.ok(empty.resources.groups, 'the runtime field\'s target loads with the resource')
  const read = await empty.resources.items.get({ id: item.data.id, queryParams: { include: ['owner'] } })
  assert.deepEqual(read.included.map(record => record.attributes.name), ['Owner'])
})

syncCase('a hasMany keyed by a field another server added registers, declared or loaded from storage', async (knex) => {
  const first = await server(knex)
  await first.resources.items.addKnexFields({ fields: { ownerId: { type: 'id', belongsTo: 'groups', as: 'owner', nullable: true } } })
  const group = await first.resources.groups.post({ document: createJsonApiDocument('groups', { name: 'Owner' }) })
  await first.resources.items.post({
    document: createJsonApiDocument('items', { name: 'Owned' }, { owner: createRelationship(resourceIdentifier('groups', group.data.id)) })
  })
  const ownedNames = async api => (await api.resources.groups.get({ id: group.data.id, queryParams: { include: ['owned'] } })).included.map(record => record.attributes.name)

  // groups registers first; the items code declares no ownerId, its stored definition does.
  const declared = await server(knex, { groupRelationships: { owned: { type: 'hasMany', target: 'items', foreignKey: 'ownerId' } } })
  assert.deepEqual(await ownedNames(declared), ['Owned'])
  const loaded = await server(knex, { declare: false })
  await loaded.anyapi.loadResource('groups')
  assert.deepEqual(await ownedNames(loaded), ['Owned'])

  // A key neither declared nor stored is still refused.
  await assert.rejects(server(knex, { groupRelationships: { owned: { type: 'hasMany', target: 'items', foreignKey: 'missingId' } } }), error => {
    assert.ok(causesOf(error).some(current => current.code === 'REST_API_CONFIGURATION' && current.details?.option === 'foreignKey' &&
      current.message === "Relationship 'groups.owned' has foreignKey 'missingId', but 'items' has no field 'missingId'. Declare 'missingId' on 'items' (belongsTo: 'groups') or correct foreignKey."),
    `${error?.name}: ${error?.message}`)
    return true
  })
})

syncCase('a joined search path to a field another server added registers, declared or loaded from storage', async (knex) => {
  const fields = { groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true } }
  const first = await server(knex, { fields })
  await first.resources.groups.addKnexFields({ fields: { nickname: { type: 'string', nullable: true, indexed: true } } })
  const group = await first.resources.groups.post({ document: createJsonApiDocument('groups', { name: 'Group', nickname: 'gee' }) })
  const item = await first.resources.items.post({
    document: createJsonApiDocument('items', { name: 'Member' }, { group: createRelationship(resourceIdentifier('groups', group.data.id)) })
  })
  const found = async api => (await api.resources.items.query({ queryParams: { filters: { groupNick: 'gee' } } })).data.map(row => row.id)

  const declared = await server(knex, { fields, searchSchema: { groupNick: { type: 'string', actualField: 'groups.nickname' } } })
  assert.deepEqual(await found(declared), [item.data.id])
  // Loading items first, its path waits for groups, whose stored declaration has no nickname: the field is stored.
  const loaded = await server(knex, { declare: false })
  await loaded.anyapi.loadResource('items')
  assert.deepEqual(await found(loaded), [item.data.id])
})

syncCase('a stored resource loads with its polymorphic, hasMany, many-to-many and pivot targets', async (knex) => {
  const first = await server(knex, {
    fields: { groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true } },
    groupRelationships: { items: { type: 'hasMany', target: 'items', foreignKey: 'groupId' } },
    related: true
  })
  const create = (type, attributes, relationships) => first.resources[type].post({ document: createJsonApiDocument(type, attributes, relationships) })
  const group = await create('groups', { name: 'Group' })
  const tag = await create('tags', { name: 'Tag' })
  const item = await create('items', { name: 'Item' }, {
    group: createRelationship(resourceIdentifier('groups', group.data.id)),
    tags: createToManyRelationship([resourceIdentifier('tags', tag.data.id)])
  })
  const note = await create('notes', { body: 'About the item' }, { subject: createRelationship(resourceIdentifier('items', item.data.id)) })

  const notes = await server(knex, { declare: false })
  await notes.anyapi.loadResource('notes')
  assert.deepEqual(Object.keys(notes.resources).sort(), ['groups', 'item_tags', 'items', 'notes', 'tags'])
  const subject = await notes.resources.notes.get({ id: note.data.id, queryParams: { include: ['subject'] } })
  assert.deepEqual(subject.included.map(record => record.attributes.name), ['Item'])
  const tagged = await notes.resources.items.get({ id: item.data.id, queryParams: { include: ['tags'] } })
  assert.deepEqual(tagged.included.map(record => record.attributes.name), ['Tag'])

  const groups = await server(knex, { declare: false })
  await groups.anyapi.loadResource('groups')
  assert.ok(groups.resources.items, 'hasMany targets load with the resource')
  const children = await groups.resources.groups.get({ id: group.data.id, queryParams: { include: ['items'] } })
  assert.deepEqual(children.included.map(record => record.attributes.name), ['Item'])
})

syncCase('scoped reads pick up a field another server added', async (knex) => {
  const first = await server(knex)
  const eager = await server(knex, { pluginOptions: { schemaCheckInterval: 0 } })
  const lazy = await server(knex, { pluginOptions: { schemaCheckInterval: 60000 } })
  await eager.resources.items.query()
  await lazy.resources.items.query()
  await first.resources.items.addKnexFields({ fields: { code: { type: 'string', nullable: true, search: true } } })
  await post(first, { name: 'Coded', code: 'c1' })

  assert.deepEqual(await eager.resources.items.distinctValues({ field: 'code' }), { values: ['c1'], more: false })
  // The interval has not elapsed; the refusal itself triggers the check and one retry.
  const { query } = await lazy.resources.items.scopedQuery({ columns: ['code'], filters: { code: 'c1' } })
  // The derived table names the field's slot column, so count the rows the filter selects.
  assert.equal((await query).length, 1)
})

syncCase('middleware loads a stored resource before the API router handles it', async (knex) => {
  const first = await server(knex)
  const item = await post(first, { name: 'Over HTTP' })
  const api = await server(knex, { declare: false, includeExpress: true })
  const app = express()
  app.use('/api/:resource', (req, res, next) => api.anyapi.loadResource(req.params.resource).then(() => next(), next))
  api.http.express.mount(app)
  const httpServer = createServer(app)
  httpServer.listen(0)
  await once(httpServer, 'listening')
  try {
    const base = `http://127.0.0.1:${httpServer.address().port}/api`
    const response = await fetch(`${base}/items/${item.data.id}`)
    assert.equal(response.status, 200)
    assert.equal((await response.json()).data.attributes.name, 'Over HTTP')
    assert.equal((await fetch(`${base}/missing`)).status, 404)
  } finally {
    httpServer.close()
    await once(httpServer, 'close')
  }
})

syncCase('stored resources whose options need code are not loaded from storage', async (knex) => {
  await server(knex, { declare: false, codeOnlyResource: true })
  const empty = await server(knex, { declare: false })
  await assert.rejects(empty.anyapi.loadResource('scored'), /normalizeId.*declare the resource in code/)
  assert.equal(Object.hasOwn(empty.resources, 'scored'), false)
})

syncCase('a failing onSchemaChanged is logged and the committed change stands', async (knex) => {
  const errors = []
  const api = await server(knex, {
    logger: { error: (...args) => errors.push(args) },
    pluginOptions: { onSchemaChanged: change => { if (change.version > 1) throw new Error('bus down') } }
  })
  const version = await versionOf(knex)
  await api.resources.items.addKnexFields({ fields: { note } })
  assert.equal(await versionOf(knex), version + 1)
  assert.ok(Object.hasOwn(await slotsOf(knex), 'note'))
  const logged = errors.find(([message]) => message === 'AnyAPI onSchemaChanged failed')
  assert.ok(logged, JSON.stringify(errors.map(([message]) => message)))
  assert.deepEqual([logged[1].tenant, logged[1].scopeName, logged[1].version], [tenant, 'items', version + 1])
  assert.match(JSON.stringify(logged[1]), /bus down/)
})

syncCase('the plugin refuses invalid options before touching storage', async (knex) => {
  const refusals = [
    [{ onSchemaChanged: 'x' }, 'AnyapiKnexPlugin onSchemaChanged must be a function'],
    [{ schemaCheckInterval: -1 }, 'AnyapiKnexPlugin schemaCheckInterval must be a non-negative number of milliseconds'],
    [{ schemaCheckInterval: Number.NaN }, 'AnyapiKnexPlugin schemaCheckInterval must be a non-negative number of milliseconds'],
    [{ schemaCheckInterval: '10' }, 'AnyapiKnexPlugin schemaCheckInterval must be a non-negative number of milliseconds']
  ]
  for (const [pluginOptions, message] of refusals) {
    await assert.rejects(server(knex, { pluginOptions: { ensureSchema: false, ...pluginOptions } }), error => {
      assert.equal(error.message, message)
      return true
    })
  }
  await assert.rejects(server(null, { pluginOptions: { ensureSchema: false } }), { message: 'AnyapiKnexPlugin requires a knex instance' })
  await assert.rejects(server(knex, { tenantId: 't'.repeat(65), pluginOptions: { ensureSchema: false } }), {
    message: `AnyAPI tenant id '${'t'.repeat(65)}' is 65 characters long; AnyAPI tenant ids hold at most 64 characters`
  })
  // Its own empty database: the refusals come before any table is created.
  assert.equal(await knex.schema.hasTable('any_resource_configs'), false)
}, { ownDatabase: {} })

syncCase('loading refuses a nameless or definitionless resource, and a reload of a removed one is not found', async (knex) => {
  const first = await server(knex)
  const empty = await server(knex, { declare: false })
  await assert.rejects(empty.anyapi.loadResource(''), { name: 'TypeError', message: 'loadResource requires a resource name' })
  await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'groups' }).update({ definition_json: null })
  await assert.rejects(empty.anyapi.loadResource('groups'), {
    message: "AnyAPI resource 'groups' has no stored definition; declare it in code or register it again with this version"
  })
  assert.equal(Object.hasOwn(empty.resources, 'groups'), false)

  const config = await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).first()
  await knex('any_field_configs').where({ resource_config_id: config.id }).delete()
  await knex('any_relationship_configs').where({ resource_config_id: config.id }).delete()
  await knex('any_resource_configs').where({ id: config.id }).delete()
  await assert.rejects(first.resources.items.reloadSchema(), error => {
    assert.equal(error.subtype, 'not_found', error.message)
    assert.equal(error.message, "Resource 'items' is not registered in AnyAPI storage")
    return true
  })
})

// A running server keeps its declaration; a migration that moves the field back to a plain slot reaches it as a reload.
syncCase('a declared indexed field moved to a plain slot is reported when a running server reloads', async (knex) => {
  const warnings = []
  const running = await server(knex, { fields: { code: { type: 'string', nullable: true, indexed: true } }, logger: { warn: (...args) => warnings.push(args) } })
  await moveAnyApiFieldSlot(knex, { tenant, resource: 'items', field: 'code', indexed: false })
  await running.resources.items.reloadSchema()
  const warning = warnings.find(([message]) => /declares indexed fields stored in unindexed slots/.test(String(message)))
  assert.ok(warning, JSON.stringify(warnings.map(([message]) => message)))
  assert.deepEqual(warning[1].fields, ['code'])
})

syncCase('tenant instances share one registry and leave the shared connection open', async (knex) => {
  const registry = new AnyapiRegistry({ knex, cacheSize: 2 })
  const first = await server(knex, { tenantId: 'tenant_a', pluginOptions: { registry, ownsKnex: false } })
  assert.equal(first.anyapi.registry, registry)
  const queries = await countQueries(knex, /./, () => server(knex, {
    tenantId: 'tenant_b', declare: false, pluginOptions: { registry, ensureSchema: false, ownsKnex: false }
  }))
  assert.equal(queries, 0, 'A cheap instance repeats no start-up checks')

  const tenants = await Promise.all(['tenant_c', 'tenant_d', 'tenant_e'].map(tenantId => server(knex, {
    tenantId, pluginOptions: { registry, ensureSchema: false, ownsKnex: false }
  })))
  assert.ok(registry.cache.size <= 2)
  const ddl = await countQueries(knex, /create table|alter table|create unique index/i, () => tenants[0].resources.items.createKnexTable())
  assert.equal(ddl, 0)

  await first.release()
  assert.equal((await tenants[1].resources.items.query()).data.length, 0, 'Releasing one tenant API leaves the shared connection open')
  await assert.rejects(server(knex, { pluginOptions: { registry: new AnyapiRegistry({ knex: { client: {} } }) } }), /same knex instance/)
})

// Native pools run these registrations concurrently; in-memory SQLite queues them.
syncCase('tenants created at once register without deadlocks', async (knex) => {
  const registry = new AnyapiRegistry({ knex })
  await server(knex, { tenantId: 'tenant_seed', pluginOptions: { registry, ownsKnex: false } })
  const tenants = Array.from({ length: 12 }, (_, index) => `tenant_${index}`)
  const apis = await Promise.all(tenants.map(tenantId => server(knex, {
    tenantId, pluginOptions: { registry, ensureSchema: false, ownsKnex: false }
  })))
  for (const api of apis) assert.equal((await post(api, { name: 'Tenant item' })).data.attributes.name, 'Tenant item')
  const configs = await knex('any_resource_configs').whereIn('tenant_id', tenants).count({ count: '*' }).first()
  assert.equal(Number(configs.count), tenants.length * 2)
})

// Separate registries model separate servers starting at once. On a native pool their
// inserts of the same new resource race; in-memory SQLite runs them one after another.
syncCase('servers that create the same new resource at once both get it', async (knex) => {
  await ensureAnyApiSchema(knex)
  const definition = { tenant, resource: 'raced', schema: { id: { type: 'id' }, name: { type: 'string' } } }
  const descriptors = await Promise.all(Array.from({ length: 4 }, () => new AnyapiRegistry({ knex }).registerResource(definition)))
  for (const descriptor of descriptors) assert.deepEqual(descriptor.fields, descriptors[0].fields)
  const rows = await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'raced' })
  assert.deepEqual(rows.map(row => Number(row.schema_version)), [1])
}, databaseClient === 'better-sqlite3' ? undefined : { concurrent: true, maxConnections: 4 })

// A caller's transaction registers a resource another server creates at the
// same moment: its insert meets the other's row, and the registration goes on
// as an update of it, so the caller's own write still commits.
const racedDefinition = { tenant, resource: 'raced', schema: { id: { type: 'id' }, name: { type: 'string' } } }
// Pauses `registry`'s next registration after it read no stored row, until `rival` (started then) lets it go on.
const pauseAfterRead = (registry, rival) => {
  const readSlotPools = registry.getSlotPools
  registry.getSlotPools = async function (options) {
    registry.getSlotPools = readSlotPools
    await rival()
    return readSlotPools.call(registry, options)
  }
}
const callerWrite = (api, transaction) => api.resources.items.post({ document: createJsonApiDocument('items', { name: 'Caller write' }), transaction })
const assertOneRaced = async (knex, api, descriptors) => {
  for (const descriptor of descriptors) assert.deepEqual(descriptor.fields, descriptors[0].fields)
  const rows = await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'raced' })
  assert.deepEqual(rows.map(row => Number(row.schema_version)), [1])
  assert.deepEqual((await api.resources.items.query()).data.map(item => item.attributes.name), ['Caller write'])
}

syncCase('a registration in a caller transaction goes on when the resource appears before its insert', async (knex) => {
  const api = await server(knex)
  const registry = api.anyapi.registry
  let rival
  const registered = await api.transaction(async transaction => {
    // The row appears in the transaction itself, so the race is the same on every database and pool.
    pauseAfterRead(registry, async () => { rival = await new AnyapiRegistry({ knex }).registerResource(racedDefinition, { transaction }) })
    const descriptor = await registry.registerResource(racedDefinition, { transaction })
    await callerWrite(api, transaction)
    return descriptor
  })
  await assertOneRaced(knex, api, [registered, rival])
})

// Two servers, each on a connection of its own. PostgreSQL and MariaDB queue the second
// insert of the row; SQLite refuses the transaction that read before the other wrote.
syncCase('a caller transaction and another server that create the same new resource at once both get it', async (knex) => {
  const api = await server(knex)
  const registry = api.anyapi.registry
  let rival
  pauseAfterRead(registry, () => {
    rival = new AnyapiRegistry({ knex }).registerResource(racedDefinition)
    if (databaseClient === 'better-sqlite3') return rival
    // On MariaDB the caller's locking read holds the other insert until the caller commits.
    let sent
    const inserting = new Promise(resolve => { sent = resolve })
    const listener = ({ sql }) => { if (/insert into .any_resource_configs/i.test(sql)) sent() }
    knex.on('query', listener)
    return Promise.race([rival, inserting]).finally(() => knex.off('query', listener))
  })
  const register = () => api.transaction(async transaction => {
    const descriptor = await registry.registerResource(racedDefinition, { transaction })
    await callerWrite(api, transaction)
    return descriptor
  })
  let registered
  try {
    registered = await register()
  } catch (error) {
    // The caller read before the other server wrote, so SQLite cannot let it write: the caller retries its transaction.
    assert.equal(databaseClient, 'better-sqlite3', error.stack)
    writeConflict(['SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT'], 'busy')(error)
    registered = await register()
  }
  await assertOneRaced(knex, api, [registered, await rival])
}, { ownDatabase: { concurrent: true, maxConnections: 4 } })

syncCase('a migration raises slot limits for every server', async (knex) => {
  const api = await server(knex)
  const registry = api.anyapi.registry
  assert.equal((await registry.getSlotPools()).string.length, 10)
  const fields = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`text${index}`, { type: 'string', nullable: true }]))
  await api.resources.items.addKnexFields({ fields })
  await assert.rejects(api.resources.items.addKnexFields({ fields: { overflow: note } }), { message: "No available string slots remaining for field 'items.overflow'; add them with ensureAnyApiSchema(knex, { slots: { string: count } }) from a migration" })

  await ensureAnyApiSchema(knex, { slots: { string: 12, belongsTo: 6 } })
  // This server read the layout before the migration and rereads it once exhausted.
  await api.resources.items.addKnexFields({ fields: { overflow: note } })
  assert.equal((await slotsOf(knex)).overflow, 'string_11')
  await api.anyapi.registry.allocateField({ tenant, resource: 'items', fieldName: 'pinned', definition: note, canonicalField: 'string_12' })
  const columns = Object.keys(await knex('any_records').columnInfo())
  assert.ok(columns.includes('rel_6_id') && columns.includes('rel_6_type'))

  await ensureAnyApiSchema(knex, { slots: { string: 2 } })
  assert.ok(Object.keys(await knex('any_records').columnInfo()).includes('string_12'), 'Lower counts never drop columns')
  await assert.rejects(ensureAnyApiSchema(knex, { slots: { string: 0 } }), /positive integer/)
  await assert.rejects(ensureAnyApiSchema(knex, { slots: { text: 3 } }), /Unknown AnyAPI slot pool/)
}, { ownDatabase: {} })

syncCase('many-row writes pick up changes too', async (knex) => {
  const first = await server(knex)
  const eager = await server(knex, { pluginOptions: { schemaCheckInterval: 0 } })
  const lazy = await server(knex, { pluginOptions: { schemaCheckInterval: 60000 } })
  await eager.resources.items.query()
  await lazy.resources.items.query()
  await first.resources.items.addKnexFields({ fields: { note } })
  const rows = name => ({ document: { data: [{ type: 'items', attributes: { name, note: name } }] }, returning: 'full' })
  assert.equal((await eager.resources.items.postMany(rows('Eager'))).data[0].attributes.note, 'Eager')
  // The interval has not elapsed; the rejected write itself triggers the check and one retry.
  assert.equal((await lazy.resources.items.postMany(rows('Lazy'))).data[0].attributes.note, 'Lazy')
})
