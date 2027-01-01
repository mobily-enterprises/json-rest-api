import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { causesOf, createJsonApiDocument } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { createAnyApiFieldEvolutionApi } from './fixtures/api-configs.js'
import { AnyapiRegistry } from '../plugins/core/lib/anyapi/anyapi-registry.js'

const tenant = 'field_evolution'
const fields = {
  code: { type: 'string', nullable: true, indexed: true, search: true },
  note: { type: 'string', nullable: true }
}
// A stored field's slot is fixed, so its `indexed` declaration is too.
const indexedChange = field => error => {
  const refusal = causesOf(error).find(reason => reason.type === 'rest_api_validation')
  return refusal?.type === 'rest_api_validation' &&
    refusal.details.violations.some(violation => violation.field === field && violation.rule === 'indexed_change') &&
    /moveAnyApiFieldSlot/.test(refusal.message)
}

describe(`AnyAPI indexed declarations are fixed once stored (${databaseClient})`, () => {
  let database, knex
  const slotsOf = async () => {
    const config = await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).first()
    return Object.fromEntries((await knex('any_field_configs').where({ resource_config_id: config.id }))
      .map(row => [row.field_name, row.slot_column]))
  }
  const version = async () => (await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).first()).schema_version

  before(async () => { database = await createTestDatabase() })
  after(async () => {
    try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
  })

  it('refuses dropping or adding indexed on a stored field, and migrateField still moves one', async () => {
    knex = database.knex
    const api = await createAnyApiFieldEvolutionApi(knex, { fields })
    await api.resources.items.post({ document: createJsonApiDocument('items', { name: 'First', code: 'a', note: 'n' }) })
    const slots = await slotsOf()
    const stored = await version()
    assert.equal(slots.code, 'indexed_string_1')

    await assert.rejects(
      createAnyApiFieldEvolutionApi(knex, { fields: { ...fields, code: { type: 'string', nullable: true, search: true } } }),
      indexedChange('code')
    )
    await assert.rejects(
      createAnyApiFieldEvolutionApi(knex, { fields: { ...fields, note: { type: 'string', nullable: true, indexed: true } } }),
      indexedChange('note')
    )
    // The registry refuses it directly too, whoever registers.
    await assert.rejects(new AnyapiRegistry({ knex }).registerResource({
      tenant, resource: 'items', schema: { id: { type: 'id' }, name: { type: 'string', required: true }, ...fields, code: { type: 'string', nullable: true } }
    }), indexedChange('code'))
    assert.deepEqual(await slotsOf(), slots)
    assert.equal(await version(), stored)

    // The same declaration still registers, and migrateField copies a field into an indexed one.
    const same = await createAnyApiFieldEvolutionApi(knex, { fields })
    await same.resources.items.migrateField({ from: 'note', to: { name: 'noteKey', type: 'string', nullable: true, indexed: true, search: true } })
    const found = await same.resources.items.query({ queryParams: { filters: { noteKey: 'n' } } })
    assert.deepEqual(found.data.map(record => record.attributes.name), ['First'])
  })
})
