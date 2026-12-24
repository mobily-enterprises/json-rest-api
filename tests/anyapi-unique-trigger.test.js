import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { ensureAnyApiSchema } from '../plugins/core/lib/anyapi/schema-utils.js'
import { listKnexTableIndexes } from '../plugins/core/lib/dbIntrospection.js'
import { RestApiUniqueViolationError } from '../index.js'

// The trigger is storage below the API: these cases write any_unique_keys and
// any_records directly, because what they prove is that the database fills
// and enforces the keys whatever the writer knows.
const KEYS = [1, 2, 3, 4, 5].map(index => `unique_key_${index}`)

function layoutCase (name, run, options = {}) {
  describe(`AnyAPI unique key trigger (${databaseClient}): ${name}`, options, () => {
    let database
    before(async () => { database = await createTestDatabase() })
    after(async () => {
      try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
    })
    it(name, async () => run(database.knex))
  })
}

const resource = async (knex, tenant, name) => knex('any_resource_configs').insert({
  tenant_id: tenant, resource: name, schema_json: '{}', relationships_json: '{}'
})
const mapKey = (knex, row) => knex('any_unique_keys').insert({ ignore_case: false, ...row })
let nextId = 0
const insert = (knex, row) => knex('any_records').insert({ logical_id: String(++nextId), tenant_id: 't1', resource: 'people', ...row })
const keysOf = async (knex, logicalId) => {
  const row = await knex('any_records').where({ logical_id: logicalId }).first(...KEYS)
  return KEYS.map(key => row[key])
}
const duplicate = error => /unique|duplicate/i.test(String(error?.message)) && /unique_key_1/.test(String(error?.message) + String(error?.constraint))

layoutCase('new tables carry key columns, their unique indexes and the mapping table', async (knex) => {
  await ensureAnyApiSchema(knex)
  const columns = Object.keys(await knex('any_records').columnInfo())
  for (const key of KEYS) assert.ok(columns.includes(key), key)
  const indexes = await listKnexTableIndexes(knex, 'any_records')
  for (const key of KEYS) assert.equal(indexes.get(`any_records_${key}`)?.valid, true, key)
  assert.ok(await knex.schema.hasTable('any_unique_keys'))

  // A second start finds everything in place and changes nothing.
  const statements = []
  const record = ({ sql }) => statements.push(sql)
  knex.on('query', record)
  try { await ensureAnyApiSchema(knex) } finally { knex.off('query', record) }
  assert.deepEqual(statements.filter(sql => /^\s*(create|drop|alter|lock)\b/i.test(sql)), [])
})

layoutCase('the trigger fills keys by case, emptiness, put-away rows and scope, and the index refuses duplicates', async (knex) => {
  await ensureAnyApiSchema(knex)
  await resource(knex, 't1', 'people')
  await resource(knex, 't1', 'others')
  await resource(knex, 't2', 'people')
  // email: case-insensitive per owner, free while date_1 (put away) is set; badge: a number, whole table.
  await mapKey(knex, { tenant_id: 't1', resource: 'people', key_index: 1, field_name: 'email', value_slot: 'indexed_string_1', ignore_case: true, scope_slot_1: 'indexed_string_2', live_slot: 'date_1' })
  await mapKey(knex, { tenant_id: 't1', resource: 'people', key_index: 2, field_name: 'badge', value_slot: 'number_1' })
  await mapKey(knex, { tenant_id: 't2', resource: 'people', key_index: 1, field_name: 'email', value_slot: 'indexed_string_1', ignore_case: true, scope_slot_1: 'indexed_string_2', live_slot: 'date_1' })

  await insert(knex, { indexed_string_1: 'Alice@x', indexed_string_2: 'u1', number_1: 7 })
  const [email, badge] = await keysOf(knex, '1')
  assert.ok(email && badge, 'live values get keys')
  await assert.rejects(insert(knex, { indexed_string_1: 'ALICE@X', indexed_string_2: 'u1' }), duplicate, 'case is ignored')
  await insert(knex, { indexed_string_1: 'ALICE@X', indexed_string_2: 'u2' })
  await insert(knex, { indexed_string_1: 'alice@x', indexed_string_2: 'u1', date_1: '2026-01-01 00:00:00' })
  assert.equal((await keysOf(knex, String(nextId)))[0], null, 'a put-away row holds no key')
  for (const value of ['', '', null, null]) await insert(knex, { indexed_string_1: value, indexed_string_2: 'u1' })
  // Two rows without an owner share one bucket; an empty owner is another.
  await insert(knex, { indexed_string_1: 'bob@x', indexed_string_2: null })
  await assert.rejects(insert(knex, { indexed_string_1: 'Bob@x', indexed_string_2: null }), duplicate)
  await insert(knex, { indexed_string_1: 'bob@x', indexed_string_2: '' })
  await assert.rejects(insert(knex, { number_1: 7 }), error => /unique|duplicate/i.test(String(error?.message)), 'numbers compare as stored')
  await insert(knex, { number_1: 7.5 })

  // Other tenants and resources never clash.
  await insert(knex, { tenant_id: 't2', indexed_string_1: 'alice@x', indexed_string_2: 'u1' })
  await insert(knex, { resource: 'others', indexed_string_1: 'alice@x', indexed_string_2: 'u1' })

  // Bringing a put-away row back while its value is taken is refused; renaming it first works.
  const putAway = await knex('any_records').where({ tenant_id: 't1', resource: 'people', indexed_string_1: 'alice@x' }).whereNotNull('date_1').first('id')
  await assert.rejects(knex('any_records').where({ id: putAway.id }).update({ date_1: null }), duplicate)
  await knex('any_records').where({ id: putAway.id }).update({ indexed_string_1: 'carol@x', date_1: null })
  assert.ok((await knex('any_records').where({ id: putAway.id }).first('unique_key_1')).unique_key_1)

  // A key the writer sets itself is replaced by the trigger's.
  await insert(knex, { resource: 'others', unique_key_1: 'forged', indexed_string_1: 'x' })
  assert.equal((await keysOf(knex, String(nextId)))[0], null)
})

layoutCase('existing tables gain the keys, and the trigger follows slots added later', async (knex) => {
  await ensureAnyApiSchema(knex)
  await resource(knex, 't1', 'people')
  await insert(knex, { indexed_string_1: 'kept' })
  // The layout of every release before unique keys.
  if (databaseClient === 'pg') await knex.raw('drop trigger if exists any_records_unique_keys on any_records')
  else for (const event of ['insert', 'update']) await knex.raw(`drop trigger if exists any_records_unique_keys_${event}`)
  await knex.schema.dropTable('any_unique_keys')
  await knex.schema.alterTable('any_records', table => KEYS.forEach(key => table.dropIndex([], `any_records_${key}`)))
  await knex.schema.alterTable('any_records', table => table.dropColumns(...KEYS))

  await ensureAnyApiSchema(knex, { indexedSlots: { string: 21 } })
  assert.ok(await knex('any_records').where({ indexed_string_1: 'kept' }).first('id'), 'the existing row is kept')
  await mapKey(knex, { tenant_id: 't1', resource: 'people', key_index: 3, field_name: 'code', value_slot: 'indexed_string_21' })
  await insert(knex, { indexed_string_21: 'A' })
  await assert.rejects(insert(knex, { indexed_string_21: 'A' }), error => /unique|duplicate/i.test(String(error?.message)))
  await insert(knex, { indexed_string_21: 'a' })
})

layoutCase('keys an older case fold wrote are rebuilt, or the start refuses naming the value now shared', async (knex) => {
  await ensureAnyApiSchema(knex)
  await resource(knex, 't1', 'people')
  await mapKey(knex, { tenant_id: 't1', resource: 'people', key_index: 1, field_name: 'email', value_slot: 'indexed_string_1', ignore_case: true })
  // Earlier releases folded with a plain lower(), which in the runner's C-locale database lowers A-Z only.
  const { rows: [{ body }] } = await knex.raw("select prosrc as body from pg_proc where proname = 'any_records_unique_keys'")
  await knex.raw(`create or replace function any_records_unique_keys() returns trigger language plpgsql as $jra$${body.replace(/v := lower\([^;]*\);/, 'v := lower(v);')}$jra$`)
  await insert(knex, { indexed_string_1: 'CRÈME' })
  await insert(knex, { indexed_string_1: 'crème' })

  await assert.rejects(ensureAnyApiSchema(knex), (error) => {
    assert.ok(error instanceof RestApiUniqueViolationError, `${error?.name}: ${error?.message}`)
    assert.deepEqual([error.details.field, error.details.value], ['email', 'CRÈME'])
    return true
  })
  await knex('any_records').where({ indexed_string_1: 'crème' }).delete()
  await ensureAnyApiSchema(knex)
  await assert.rejects(insert(knex, { indexed_string_1: 'crème' }), duplicate, 'the stored key was rebuilt with the new fold')
}, { skip: databaseClient !== 'pg' && 'only the PostgreSQL fold changed; MySQL and MariaDB already fold non-ASCII letters, SQLite folds ASCII only' })
