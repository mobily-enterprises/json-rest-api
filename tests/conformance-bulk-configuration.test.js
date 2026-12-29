import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import request from 'supertest'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createIdConformanceApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { useRefusalDatabase } from './helpers/test-database.js'

const create = (bulk, connectorOptions = {}) => createConformanceFixture({
  createApi: createIdConformanceApi,
  apiOptions: { bulk, ...connectorOptions },
  tables: { memberships: 'conformance_memberships', items: 'conformance_items', groups: 'conformance_groups' }
})

describe(`Bulk configuration (${storageMode.mode})`, () => {
  // Each refused option fails while the bulk plugin installs, before any table is
  // created, so one database serves every refusal.
  const database = useRefusalDatabase()
  for (const [name, values] of [
    ['maxBulkOperations', [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '2', null]],
    ['defaultAtomic', [true, false]],
    ['batchSize', [0, 10]],
    ['enableOptimizations', [true, false]],
    ['bulk-operations', [{ maxBulkOperations: 2 }]],
    ['maxBulkOperation', [2]]
  ]) {
    for (const value of values) {
      it(`rejects ${name}=${String(value)} during installation`, async () => {
        await assert.rejects(createIdConformanceApi(database.knex, { bulk: { [name]: value } }), error => {
          assert.equal(error.code, 'REST_API_VALIDATION')
          assert.deepEqual(error.details.fields, [name])
          assert.ok(error.message.includes(name), error.message)
          return true
        })
      })
    }
  }

  // Routes added later would sit behind each resource's /:id routes, so PATCH /bulk would reach the record 'bulk'.
  it('refuses installation after resources are declared, naming them', async () => {
    const fixture = await create(false)
    try {
      const { BulkOperationsPlugin } = await import('../plugins/core/bulk-operations-plugin.js')
      const declared = Object.keys(fixture.api.resources)
      assert.ok(declared.length > 0)
      await assert.rejects(fixture.api.use(BulkOperationsPlugin), {
        message: `Install BulkOperationsPlugin before declaring resources: resources declared earlier get no bulk routes (already declared: ${declared.join(', ')})`
      })
    } finally { await fixture.close() }
  })

  it('installs with a custom limit and refuses a bulk request over it before writing', async () => {
    const app = express()
    const fixture = await create({ maxBulkOperations: 2 }, { connector: 'express', app })
    try {
      const rows = count => ({ data: Array.from({ length: count }, (_, index) => ({ type: 'items', id: String(index + 1), attributes: { name: `Row ${index + 1}` } })) })
      const post = body => request(app).post('/api/items/bulk')
        .set({ accept: 'application/vnd.api+json', 'content-type': 'application/vnd.api+json' }).send(body)

      const refused = await post(rows(3))
      assert.equal(refused.status, 422, JSON.stringify(refused.body))
      assert.deepEqual(refused.body.errors.map(error => [error.detail, error.source?.pointer]), [['At most 2 entries per bulk request; send the rest in further requests', '/data']])
      assert.equal(await fixture.count('items'), 0)

      const accepted = await post(rows(2))
      assert.equal(accepted.status, 201, JSON.stringify(accepted.body))
      assert.equal(await fixture.count('items'), 2)
    } finally { await fixture.close() }
  })
})
