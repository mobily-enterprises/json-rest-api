import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { waitForLockedStatement } from './helpers/lock-wait.js'
import { createJsonApiDocument } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { createAnyApiFieldEvolutionApi } from './fixtures/api-configs.js'
import { RestApiValidationError, moveAnyApiFieldSlot } from '../index.js'
import { ensureAnyApiSchema } from '../plugins/core/lib/anyapi/schema-utils.js'

const tenant = 'field_evolution'
const native = databaseClient !== 'better-sqlite3'
const plain = { link: { type: 'string', nullable: true, search: true } }
const indexed = { link: { ...plain.link, indexed: true } }
const cause = error => error?.cause ?? error
const refused = pattern => error => cause(error) instanceof RestApiValidationError &&
  cause(error).details.violations.some(violation => violation.rule === 'slot_move') && pattern.test(cause(error).message)

describe(`AnyAPI field slot moves (${databaseClient})`, () => {
  let database, knex
  const server = fields => createAnyApiFieldEvolutionApi(knex, { fields })
  const move = (to, field = 'link') => moveAnyApiFieldSlot(knex, { tenant, resource: 'items', field, indexed: to })
  const post = (api, attributes, transaction) => api.resources.items.post({ transaction, document: createJsonApiDocument('items', { name: 'n', ...attributes }) })
  const slotOf = async (field = 'link') => {
    const config = await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).first()
    return (await knex('any_field_configs').where({ resource_config_id: config.id, field_name: field }).first()).slot_column
  }
  const links = async api => (await api.resources.items.queryAll({ pageSize: 100 })).data.map(record => record.attributes.link).sort()
  const version = async () => Number((await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).first()).schema_version)
  const statements = async work => {
    const sql = []
    const listener = query => sql.push(query.sql)
    knex.on('query', listener)
    try { await work() } finally { knex.off('query', listener) }
    return sql.length
  }
  // The plan for the statement a filtered query sends, as text naming the index it uses.
  const planOf = async (api, filters) => {
    let captured
    const listener = query => { if (/any_records/.test(query.sql) && !captured) captured = query }
    knex.on('query', listener)
    try { await api.resources.items.query({ queryParams: { filters } }) } finally { knex.off('query', listener) }
    const sql = captured.sql.replace(/\$\d+/g, '?')
    if (databaseClient === 'pg') {
      return knex.transaction(async trx => {
        // A small table favours a sequential scan; the question is whether the index applies.
        await trx.raw('set local enable_seqscan = off')
        return (await trx.raw(`explain ${sql}`, captured.bindings)).rows.map(row => row['QUERY PLAN']).join('\n')
      })
    }
    if (databaseClient === 'mysql2') return (await knex.raw(`explain ${sql}`, captured.bindings))[0].map(row => String(row.key)).join('\n')
    return (await knex.raw(`explain query plan ${sql}`, captured.bindings)).map(row => row.detail).join('\n')
  }

  before(async () => {
    database = await createTestDatabase(undefined, { maxConnections: 6 })
    knex = database.knex
    await ensureAnyApiSchema(knex)
  })
  after(async () => {
    try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
  })
  beforeEach(async () => {
    await knex('any_records').delete()
    await knex('any_unique_keys').delete()
    await knex('any_resource_configs').where({ tenant_id: tenant }).delete()
  })

  it('moves a plain field to an indexed slot and back, keeping every value, in statements that do not grow with the rows', async () => {
    const api = await server(plain)
    const values = Array.from({ length: 60 }, (_, index) => `link-${index}`)
    for (const link of values) await post(api, { link })
    await post(api, { link: null })
    const plainSlot = await slotOf()
    assert.match(plainSlot, /^string_\d+$/)

    const toIndexed = await statements(() => move(true))
    assert.match(await slotOf(), /^indexed_string_\d+$/)
    assert.equal(await knex('any_records').whereNotNull(plainSlot).first('id'), undefined, 'the old slot is cleared')

    // The new declaration registers, reads every value, and filters through the slot's index.
    const moved = await server(indexed)
    assert.deepEqual(await links(moved), [...values, null].sort())
    await knex.raw(databaseClient === 'mysql2' ? 'analyze table any_records' : 'analyze any_records')
    assert.match(await planOf(moved, { link: 'link-7' }), new RegExp(`any_records_${await slotOf()}_idx`))
    assert.deepEqual((await moved.resources.items.query({ queryParams: { filters: { link: 'link-7' } } })).data.map(record => record.attributes.link), ['link-7'])
    // Moving again to the same kind changes nothing.
    const unmoved = { version: await version(), slot: await slotOf(), links: await links(moved) }
    assert.equal(await statements(() => move(true)) < toIndexed, true)
    assert.deepEqual({ version: await version(), slot: await slotOf(), links: await links(moved) }, unmoved)

    // And back, then forward again over twice the rows: the same statements.
    for (const link of values) await post(moved, { link: `more-${link}` })
    await move(false)
    assert.match(await slotOf(), /^string_\d+$/)
    const back = await server(plain)
    assert.equal((await links(back)).length, values.length * 2 + 1)
    assert.equal(await statements(() => move(true)), toIndexed, 'twice the rows, the same statements')
    assert.equal((await links(await server(indexed))).length, values.length * 2 + 1)
  })

  it('clears what a 3.6.0 move left in the old slot, so a field that takes it starts empty', async () => {
    const api = await server(plain)
    await post(api, { link: 'kept' })
    const plainSlot = await slotOf()
    await move(true)
    // What 3.6.0 left: the old slot still full and listed, and on SQLite a trigger reading the list.
    await knex('any_records').where({ tenant_id: tenant, resource: 'items' }).update({ [plainSlot]: 'stale' })
    await knex.schema.createTable('any_moved_slots', table => {
      table.increments('id')
      table.string('tenant_id')
      table.string('resource')
      table.string('slot', 64)
      table.string('field_name')
    })
    await knex('any_moved_slots').insert({ tenant_id: tenant, resource: 'items', slot: plainSlot, field_name: 'link' })
    // 3.6.0's trigger refused any write while a slot was listed; SQLite had a trigger of its own for it.
    if (databaseClient === 'better-sqlite3') {
      await knex.raw("create trigger any_records_moved_slots_update before update on any_records for each row when exists (select 1 from any_moved_slots) begin select raise(abort, 'AnyAPI slot moved'); end")
    } else if (databaseClient === 'pg') {
      await knex.raw(`create or replace function any_records_unique_keys() returns trigger language plpgsql as $$
        BEGIN
          IF EXISTS (SELECT 1 FROM any_moved_slots) THEN RAISE EXCEPTION 'AnyAPI slot moved'; END IF;
          RETURN NEW;
        END $$`)
    } else {
      await knex.raw('drop trigger if exists any_records_unique_keys_update')
      await knex.raw(`create trigger any_records_unique_keys_update before update on any_records for each row
        BEGIN IF EXISTS (SELECT 1 FROM any_moved_slots) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'AnyAPI slot moved'; END IF; END`)
    }

    await ensureAnyApiSchema(knex)
    assert.equal(await knex.schema.hasTable('any_moved_slots'), false)
    assert.equal(await knex('any_records').whereNotNull(plainSlot).first('id'), undefined, 'the old values are gone')
    const moved = await server(indexed)
    await moved.resources.items.addKnexFields({ fields: Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`extra${index}`, { type: 'string', nullable: true }])) })
    const slots = []
    for (let index = 0; index < 9; index++) slots.push(await slotOf(`extra${index}`))
    const taker = slots.indexOf(plainSlot)
    assert.notEqual(taker, -1, 'a new field took the old slot')
    const [record] = (await moved.resources.items.queryAll({})).data
    assert.equal(record.attributes[`extra${taker}`], null)
    assert.equal(record.attributes.link, 'kept')
    await moved.resources.items.patch({ id: record.id, document: { data: { type: 'items', id: record.id, attributes: { [`extra${taker}`]: 'new' } } } })
    const patched = (await moved.resources.items.get({ id: record.id })).data.attributes
    assert.deepEqual([patched[`extra${taker}`], patched.link], ['new', 'kept'], 'the field that took the slot stores its own value')
    assert.equal((await knex('any_records').where({ logical_id: record.id }).first(plainSlot))[plainSlot], 'new')
  })

  it('refuses, changing nothing, when no indexed slot of the kind is free', async () => {
    const full = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`key${index}`, { type: 'string', nullable: true, indexed: true }]))
    const api = await server({ ...plain, ...full })
    await post(api, { link: 'kept' })
    const config = await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).first()
    await assert.rejects(move(true), refused(/no free indexed string slot/))
    const after = await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).first()
    assert.equal(after.schema_version, config.schema_version)
    assert.match(await slotOf(), /^string_\d+$/)
    assert.deepEqual(await links(api), ['kept'])
    await assert.rejects(move(true, 'missing'), refused(/no stored slot/))
  })

  it('refuses a value too long for an indexed string slot, changing nothing', async () => {
    const api = await server(plain)
    await post(api, { link: 'x'.repeat(300) })
    const before = await version()
    await assert.rejects(move(true), refused(/more than 255 characters/))
    assert.match(await slotOf(), /^string_\d+$/)
    assert.equal(await version(), before)
    assert.deepEqual(await links(api), ['x'.repeat(300)])
  })

  it('refuses relationship fields and kinds with no indexed slot, changing nothing', async () => {
    const api = await server({
      ...plain,
      groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true },
      flag: { type: 'boolean', nullable: true },
      extra: { type: 'object', nullable: true }
    })
    await post(api, { link: 'kept', flag: true, extra: { a: 1 } })
    const before = { version: await version(), slots: [await slotOf('groupId'), await slotOf('flag'), await slotOf('extra')] }
    await assert.rejects(move(false, 'groupId'), refused(/relationship slots are always indexed/))
    // The default layout has no indexed boolean slot, which a migration can add.
    await assert.rejects(move(true, 'flag'), refused(/ensureAnyApiSchema\(knex, \{ indexedSlots: \{ boolean: count \} \}\)/))
    await assert.rejects(move(true, 'extra'), refused(/json slots cannot be indexed/))
    assert.deepEqual({ version: await version(), slots: [await slotOf('groupId'), await slotOf('flag'), await slotOf('extra')] }, before)
    assert.deepEqual(await links(api), ['kept'])
  })

  it('keeps a unique field unique through the move', async () => {
    const unique = { link: { ...plain.link, unique: true } }
    const api = await server(unique)
    await post(api, { link: 'one' })
    await move(true)
    const moved = await server({ link: { ...indexed.link, unique: true } })
    await assert.rejects(post(moved, { link: 'one' }), error => error.code === 'REST_API_UNIQUE_VIOLATION')
    await post(moved, { link: 'two' })
    assert.deepEqual(await links(moved), ['one', 'two'])
  })

  it('waits for a write in flight and moves its value too', { skip: !native && 'SQLite has one writer at a time' }, async () => {
    const api = await server(plain)
    await post(api, { link: 'before' })
    let finish
    const release = new Promise(resolve => { finish = resolve })
    let started
    const begun = new Promise(resolve => { started = resolve })
    const writing = api.transaction(async transaction => {
      await post(api, { link: 'in flight' }, transaction)
      started()
      await release
    })
    writing.catch(() => {})
    let moving
    try {
      await begun
      moving = move(true)
      moving.catch(() => {})
      // The move waits for the write's lock on the resource's config row.
      await waitForLockedStatement(knex, 'any_resource_configs', 'the move never waited for the open write')
    } finally {
      finish()
      await writing
    }
    await moving
    assert.deepEqual(await links(await server(indexed)), ['before', 'in flight'])
  })
})
