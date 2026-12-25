import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createReturnRecordApi } from './fixtures/api-configs.js'
import { cleanTables } from './helpers/test-utils.js'
import { createTestDatabase } from './helpers/test-database.js'

let database
let knex
let api
const refusesOnly = field => error => {
  assert.equal(error.code, 'REST_API_VALIDATION')
  assert.deepEqual(error.details?.fields, [field])
  return true
}

// Refusals of removed options and malformed format and returning values: conformance-response-options.test.js.
describe('Explicit response options', () => {
  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    api = await createReturnRecordApi(knex)
  })
  after(async () => { await database?.close() })
  beforeEach(async () => { await cleanTables(knex, ['return_global_items', 'return_scope_items']) })

  it('uses global and resource defaults, with per-call overrides', async () => {
    const global = await api.resources.global_items.post({ data: { name: 'Global' }, format: 'plain' })
    assert.equal(global.name, 'Global')
    const scoped = await api.resources.scope_items.post({ data: { id: '43', name: 'Scoped' }, format: 'plain' })
    assert.deepEqual(scoped, { type: 'scope_items', id: '43' })
    const full = await api.resources.scope_items.patch({
      id: scoped.id, data: { name: 'Updated' }, format: 'plain', returning: 'full'
    })
    assert.equal(full.name, 'Updated')
    assert.equal(await api.resources.scope_items.patch({
      id: scoped.id, data: { name: 'Stored' }, format: 'plain', returning: 'none'
    }), undefined)
    assert.equal((await api.resources.scope_items.get({ id: scoped.id, format: 'plain' })).name, 'Stored')
  })

  it('keeps record fields separate from operation controls', async () => {
    const created = await api.resources.global_items.post({
      data: { id: '41', name: 'Options', format: 'record format', returning: 'record returning', queryParams: 'record query', data: { type: 'record data', value: 0 } },
      format: 'plain',
      returning: 'full'
    })
    assert.equal(created.id, '41')
    assert.equal(created.format, 'record format')
    assert.equal(created.returning, 'record returning')
    assert.equal(created.queryParams, 'record query')
    assert.deepEqual(created.data, { type: 'record data', value: 0 })
    await assert.rejects(api.resources.global_items.patch({
      id: '41', data: { id: '42', name: 'Wrong target' }, format: 'plain'
    }), refusesOnly('data.id'))
    assert.equal((await api.resources.global_items.get({ id: '41', format: 'plain' })).name, 'Options')
    await assert.rejects(api.resources.global_items.get({ id: '42' }), { code: 'REST_API_RESOURCE', subtype: 'not_found' })
  })

  it('rejects ambiguous shorthand before writing', async () => {
    await assert.rejects(api.resources.global_items.post({ name: 'Missing data or document' }), {
      code: 'REST_API_VALIDATION', details: { fields: ['data', 'document'], violations: [] }
    })
    assert.deepEqual((await api.resources.global_items.query({})).data, [])
  })
})
