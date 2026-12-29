import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { causesOf, createJsonApiDocument } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { createAnyApiFieldEvolutionApi } from './fixtures/api-configs.js'
import { RestApiUniqueViolationError } from '../index.js'
import { ensureAnyApiSchema } from '../plugins/core/lib/anyapi/schema-utils.js'

const tenant = 'field_evolution'
const KEYS = [1, 2, 3, 4, 5].map(index => `unique_key_${index}`)
const base = {
  code: { type: 'string', nullable: true, indexed: true, search: true },
  owner: { type: 'string', nullable: true },
  gone_at: { type: 'dateTime', nullable: true }
}
// A declaration meeting records that already share a value says so, naming the value and what to do; a migration names the record.
const declarationRefusal = (field, value) => `Cannot make 'items.${field}' unique (tenant '${tenant}'): live records already share the value '${value}'. ` +
  'Make those values differ, or put the extra records away, then declare it again'
const sharedValue = (field, value, message = declarationRefusal(field, value)) => error => {
  const refusal = causesOf(error).at(-1)
  assert.ok(refusal instanceof RestApiUniqueViolationError, `${error?.name}: ${error?.message}`)
  assert.equal(error.code, 'REST_API_UNIQUE_VIOLATION')
  assert.equal(refusal.details.field, field)
  assert.deepEqual(refusal.details.value, value)
  if (typeof message === 'string') assert.equal(refusal.message, message)
  else assert.match(refusal.message, message)
  return true
}

describe(`AnyAPI unique fields on populated resources (${databaseClient})`, () => {
  let database, knex
  const server = fields => createAnyApiFieldEvolutionApi(knex, { fields: { ...base, ...fields } })
  const post = (api, attributes) => api.resources.items.post({ document: createJsonApiDocument('items', { name: 'n', ...attributes }) })
  // What a refused change must leave as it was.
  const state = async () => {
    const config = await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).first()
    const keys = await knex('any_records').where({ tenant_id: tenant, resource: 'items' })
      .where(builder => KEYS.forEach(key => builder.orWhereNotNull(key)))
    return {
      version: config.schema_version,
      schema: config.schema_json,
      mappings: (await knex('any_unique_keys').where({ tenant_id: tenant, resource: 'items' }).select('key_index', 'field_name')).map(row => `${row.key_index}:${row.field_name}`).sort(),
      keyed: keys.length
    }
  }

  before(async () => {
    database = await createTestDatabase()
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

  it('makes a populated field unique, or refuses naming a live shared value and changes nothing', async () => {
    const api = await server()
    await post(api, { code: 'A', owner: 'u1' })
    await post(api, { code: 'a', owner: 'u2' })
    await post(api, { code: 'b', owner: 'u1', gone_at: '2026-01-01T00:00:00.000Z' })
    await post(api, { code: 'B', owner: 'u1' })

    const before = await state()
    await assert.rejects(server({ code: { ...base.code, unique: { ignoreCase: true } } }), sharedValue('code', 'A'))
    assert.deepEqual(await state(), before)

    // The put-away 'b' does not count, and per owner 'A' and 'a' differ.
    const unique = await server({ code: { ...base.code, unique: { ignoreCase: true, scope: ['owner'], liveWhenNull: 'gone_at' } } })
    assert.deepEqual((await state()).mappings, ['1:code'])
    await assert.rejects(post(unique, { code: 'b', owner: 'u1' }), error => error.code === 'REST_API_UNIQUE_VIOLATION')
    await post(unique, { code: 'b', owner: 'u2' })

    // Changing its options rechecks every row; dropping the scope finds 'a' and 'A' again.
    await assert.rejects(server({ code: { ...base.code, unique: { ignoreCase: true, liveWhenNull: 'gone_at' } } }), sharedValue('code', 'A'))
    assert.deepEqual((await state()).mappings, ['1:code'])

    // Removing unique frees the key.
    const free = await server()
    assert.deepEqual((await state()).mappings, [])
    assert.equal((await state()).keyed, 0)
    await post(free, { code: 'b', owner: 'u1' })
  })

  it('enforces a unique field stored before unique keys existed, at the next start', async () => {
    const declared = { code: { ...base.code, unique: true } }
    const api = await server(declared)
    // The state a release before unique keys left: the declaration stored, no mapping, no keys.
    await knex('any_unique_keys').where({ tenant_id: tenant }).delete()
    await post(api, { code: 'same' })
    await post(api, { code: 'same' })
    await assert.rejects(server(declared), sharedValue('code', 'same'))
    assert.deepEqual((await state()).mappings, [])

    await knex('any_records').where({ tenant_id: tenant, resource: 'items' }).delete()
    const restarted = await server(declared)
    assert.deepEqual((await state()).mappings, ['1:code'])
    await post(restarted, { code: 'same' })
    await assert.rejects(post(restarted, { code: 'same' }), error => error.code === 'REST_API_UNIQUE_VIOLATION')
  })

  it('names the smallest shared value when several are shared', async () => {
    const api = await server()
    // Grouped by owner first, u1's 'Z' comes before u2's 'A'.
    for (const [code, owner] of [['Z', 'u1'], ['Z', 'u1'], ['A', 'u2'], ['A', 'u2']]) await post(api, { code, owner })
    await assert.rejects(server({ code: { ...base.code, unique: { scope: ['owner'] } } }), sharedValue('code', 'A'))
  })

  // MySQL's collation folds case and accents; the keys compare bytes, so must the search for the shared value.
  it('names only a value shared byte for byte, not one equal only by case or accent', async () => {
    // The run's MySQL databases compare bytes; a server's default collation folds case and accents, so this case takes one that does.
    const folding = databaseClient === 'mysql2' ? await createTestDatabase(undefined, { mysqlCollation: 'utf8mb4_general_ci' }) : null
    const db = folding?.knex ?? knex
    try {
      if (folding) await ensureAnyApiSchema(db)
      const declare = fields => createAnyApiFieldEvolutionApi(db, { fields: { ...base, ...fields } })
      const api = await declare()
      for (const code of ['A', 'a', 'e', '\u00e9', 'B', 'B']) await post(api, { code })
      if (folding) {
        const config = await db('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).first()
        const { slot_column: slot } = await db('any_field_configs').where({ resource_config_id: config.id, field_name: 'code' }).first()
        for (const value of ['a', 'e']) assert.equal(Number((await db('any_records').where(slot, value).count({ n: '*' }).first()).n), 2, value)
      }
      await assert.rejects(declare({ code: { ...base.code, unique: true } }), sharedValue('code', 'B'))
    } finally {
      try { await folding?.close() } finally { if (folding) storageMode.clearRegistry(folding.knex) }
    }
  })

  it('frees the key of a retired field, and migrateField refuses to copy shared values into a unique field', async () => {
    const api = await server({ note: { type: 'string', nullable: true } })
    await post(api, { code: 'x', note: 'same' })
    await post(api, { code: 'y', note: 'same' })

    const before = await state()
    await assert.rejects(api.resources.items.migrateField({ from: 'note', to: { name: 'noteKey', type: 'string', nullable: true, unique: true } }), sharedValue('noteKey', 'same', /^Cannot migrate into unique 'items\.noteKey': record '\d+' would share its value 'same' with another live record\. Make those values differ, then migrate again$/))
    assert.deepEqual(await state(), before)

    const [y] = (await api.resources.items.query({ queryParams: { filters: { code: 'y' } } })).data
    await api.resources.items.patch({ id: y.id, document: { data: { type: 'items', id: y.id, attributes: { note: 'other' } } } })
    await api.resources.items.migrateField({ from: 'note', to: { name: 'noteKey', type: 'string', nullable: true, unique: true } })
    assert.deepEqual((await state()).mappings, ['1:noteKey'])
    await assert.rejects(post(api, { noteKey: 'same' }), error => error.code === 'REST_API_UNIQUE_VIOLATION')

    await api.resources.items.retireKnexFields(['noteKey'])
    assert.deepEqual((await state()).mappings, [])
    assert.equal((await state()).keyed, 0)
  })

  it('refuses retiring a field another unique field scopes by or lives by, naming both', async () => {
    const api = await server({ code: { ...base.code, unique: { scope: ['owner'], liveWhenNull: 'gone_at' } } })
    await post(api, { code: 'A', owner: 'u1' })
    const before = await state()
    const naming = (field, option) => error => {
      const refusal = causesOf(error).at(-1)
      assert.equal(refusal.code, 'REST_API_VALIDATION', `${error?.name}: ${error?.message}`)
      assert.match(refusal.message, new RegExp(`'items\\.${field}' cannot be retired.*'items\\.code'.*unique\\.${option}`))
      return true
    }
    await assert.rejects(api.resources.items.retireKnexFields(['owner']), naming('owner', 'scope'))
    await assert.rejects(api.resources.items.retireKnexFields(['gone_at']), naming('gone_at', 'liveWhenNull'))
    await assert.rejects(api.resources.items.migrateField({ from: 'owner', to: { name: 'ownerName', type: 'string', nullable: true } }), naming('owner', 'scope'))
    assert.deepEqual(await state(), before)
    // Retiring both together is fine.
    await api.resources.items.retireKnexFields(['code', 'owner', 'gone_at'])
    assert.deepEqual((await state()).mappings, [])
  })
})
