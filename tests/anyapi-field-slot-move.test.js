import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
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
    await knex('any_moved_slots').delete()
    await knex('any_resource_configs').where({ tenant_id: tenant }).delete()
  })

  it('moves a plain field to an indexed slot and back, keeping every value, in statements that do not grow with the rows', async () => {
    const api = await server(plain)
    const values = Array.from({ length: 60 }, (_, index) => `link-${index}`)
    for (const link of values) await post(api, { link })
    await post(api, { link: null })
    const plainSlot = await slotOf()
    assert.match(plainSlot, /^string_\d+$/)

    // Mercbot's case: a link field stored in a plain slot that the app now declares indexed.
    await assert.rejects(server(indexed), error => cause(error)?.details?.violations?.some(violation => violation.rule === 'indexed_change'))
    const toIndexed = await statements(() => move(true))
    assert.match(await slotOf(), /^indexed_string_\d+$/)
    // The old slot keeps its values for readers whose definition predates the move.
    assert.equal((await knex('any_records').whereNotNull(plainSlot).count({ n: '*' }))[0].n * 1, values.length)

    // The new declaration registers, reads every value, and filters through the slot's index.
    const moved = await server(indexed)
    assert.deepEqual(await links(moved), [...values, null].sort())
    await knex.raw(databaseClient === 'mysql2' ? 'analyze table any_records' : 'analyze any_records')
    assert.match(await planOf(moved, { link: 'link-7' }), new RegExp(`any_records_${await slotOf()}_idx`))
    assert.deepEqual((await moved.resources.items.query({ queryParams: { filters: { link: 'link-7' } } })).data.map(record => record.attributes.link), ['link-7'])
    // Moving again to the same kind changes nothing.
    assert.equal(await statements(() => move(true)) < toIndexed, true)

    // And back, then forward again over twice the rows: the same statements.
    for (const link of values) await post(moved, { link: `more-${link}` })
    await move(false)
    assert.match(await slotOf(), /^string_\d+$/)
    const back = await server(plain)
    assert.equal((await links(back)).length, values.length * 2 + 1)
    assert.equal(await statements(() => move(true)), toIndexed, 'twice the rows, the same statements')
    assert.equal((await links(await server(indexed))).length, values.length * 2 + 1)
  })

  it('keeps the write of a server whose definition predates the move: it reloads and writes the new slot', async () => {
    const stale = await server(plain)
    const kept = await post(stale, { link: 'before' })
    await move(true)
    // `stale` still holds the definition with the plain slot.
    await post(stale, { link: 'late' })
    await stale.resources.items.patch({ id: kept.data.id, document: { data: { type: 'items', id: kept.data.id, attributes: { link: null } } } })
    const fresh = await server(indexed)
    assert.deepEqual(await links(fresh), ['late', null].sort())
    assert.deepEqual((await fresh.resources.items.query({ queryParams: { filters: { link: 'late' } } })).data.length, 1)
  })

  it('refuses, loudly, a write to the old slot from a writer that cannot reload, and changes nothing', async () => {
    const api = await server(plain)
    await post(api, { link: 'before' })
    const plainSlot = await slotOf()
    await move(true)
    const refusal = error => /AnyAPI slot moved/.test(`${error?.message} ${error?.cause?.message ?? ''}`)
    // An older library version writes the slot it knows, with its own SQL.
    const config = { tenant_id: tenant, resource: 'items' }
    await assert.rejects(knex('any_records').where(config).update({ [plainSlot]: 'stale' }), refusal)
    await assert.rejects(knex('any_records').insert({ ...config, logical_id: 'raw', [plainSlot]: 'stale' }), refusal)
    // A write inside the caller's own transaction is not retried: it fails, naming the cause.
    const stale = await server(indexed)
    await move(false)
    await assert.rejects(stale.transaction(transaction => post(stale, { link: 'in a transaction' }, transaction)), refusal)
    assert.deepEqual(await links(await server(plain)), ['before'])
  })

  it('takes a moved slot last, and clears it when a new field takes it', async () => {
    const api = await server(plain)
    await post(api, { link: 'old' })
    const plainSlot = await slotOf()
    await move(true)
    const moved = await server(indexed)
    const add = async names => moved.resources.items.addKnexFields({ fields: Object.fromEntries(names.map(name => [name, { type: 'string', nullable: true }])) })
    // The default layout has 10 plain string slots: name takes one, the moved slot is another.
    await add(Array.from({ length: 8 }, (_, index) => `extra${index}`))
    for (let index = 0; index < 8; index++) assert.notEqual(await slotOf(`extra${index}`), plainSlot)
    await add(['last'])
    assert.equal(await slotOf('last'), plainSlot)
    const [record] = (await moved.resources.items.queryAll({})).data
    assert.equal(record.attributes.last, null, 'the new field starts empty')
    assert.equal(record.attributes.link, 'old')
    await moved.resources.items.patch({ id: record.id, document: { data: { type: 'items', id: record.id, attributes: { last: 'written' } } } })
    assert.equal((await moved.resources.items.get({ id: record.id })).data.attributes.last, 'written')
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
    await assert.rejects(move(true), refused(/more than 255 characters/))
    assert.match(await slotOf(), /^string_\d+$/)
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
      const sql = databaseClient === 'pg'
        ? "select count(*) as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'"
        : "select count(*) as waiting from information_schema.processlist where db = database() and command = 'Query' and info like '%any_resource_configs%for update%'"
      let waited = false
      for (const deadline = Date.now() + 10000; !waited && Date.now() < deadline; await delay(10)) {
        const result = await knex.raw(sql)
        waited = Number((result.rows ?? result[0])[0].waiting) > 0
      }
      assert.ok(waited, 'the move never waited for the open write')
    } finally {
      finish()
      await writing
    }
    await moving
    assert.deepEqual(await links(await server(indexed)), ['before', 'in flight'])
  })
})
