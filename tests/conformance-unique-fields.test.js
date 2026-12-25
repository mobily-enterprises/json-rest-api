import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import request from 'supertest'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createDeclaredUniqueApi } from './fixtures/api-configs.js'
import { causesOf, createJsonApiDocument } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { RestApiUniqueViolationError } from '../index.js'

// The refusal however many write errors wrap it; each copies its code and details.
const violation = field => error => {
  assert.equal(error.code, 'REST_API_UNIQUE_VIOLATION', `${error?.name}: ${error?.message}`)
  assert.equal(error.details?.field, field)
  const refusal = causesOf(error).at(-1)
  assert.ok(refusal instanceof RestApiUniqueViolationError, `${refusal?.name}: ${refusal?.message}`)
  assert.equal(refusal.subtype, 'conflict')
  assert.equal(refusal.details.resourceType, 'badges')
  assert.equal(refusal.details.field, field)
  return true
}

describe(`Declared unique fields (${storageMode.mode})`, () => {
  let fixture, app
  const badges = () => fixture.api.resources.badges
  const post = attributes => badges().post({ document: createJsonApiDocument('badges', attributes) })

  before(async () => {
    app = express()
    fixture = await createConformanceFixture({ createApi: createDeclaredUniqueApi, tables: { badges: 'declared_unique_badges' }, apiOptions: { app } })
  })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })

  it('refuses a duplicate with RestApiUniqueViolationError naming the field, on every write', async () => {
    const first = await post({ code: 'A1', number: 7 })
    const second = await post({ code: 'B2', number: 8 })
    await assert.rejects(post({ code: 'A1' }), violation('code'))
    // A field stored in another column is named by its field.
    await assert.rejects(post({ code: 'C3', number: 7 }), violation('number'))
    await assert.rejects(badges().patch({ id: second.data.id, document: { data: { type: 'badges', id: second.data.id, attributes: { number: 7 } } } }), violation('number'))
    await assert.rejects(badges().put({ id: second.data.id, document: { data: { type: 'badges', id: second.data.id, attributes: { code: 'A1', number: 8, label: null } } } }), violation('code'))
    await assert.rejects(badges().postMany({ data: [{ code: 'D4' }, { code: 'A1' }] }), violation('code'))
    await assert.rejects(fixture.api.transaction(async transaction => badges().post({
      transaction, document: createJsonApiDocument('badges', { code: 'B2' })
    })), violation('code'))
    await assert.rejects(badges().patchMany({ data: [{ id: second.data.id, code: 'A1' }] }), violation('code'))
    await assert.rejects(badges().patchWhereIds({ ids: [second.data.id], data: { code: 'A1' } }), violation('code'))
    await assert.rejects(badges().patchWhere({ all: true, data: { code: 'A1' } }), violation('code'))
    const stored = await badges().query({ queryParams: { sort: ['code'] } })
    assert.deepEqual(stored.data.map(record => [record.id, record.attributes.code, record.attributes.number]), [
      [first.data.id, 'A1', 7],
      [second.data.id, 'B2', 8]
    ])
  })

  it('answers 409 with a pointer to the field over HTTP', async () => {
    await post({ code: 'A1' })
    const response = await request(app).post('/api/badges')
      .set({ accept: 'application/vnd.api+json', 'content-type': 'application/vnd.api+json' })
      .send(JSON.stringify(createJsonApiDocument('badges', { code: 'A1' })))
    assert.equal(response.statusCode, 409, response.text)
    const [error] = JSON.parse(response.text).errors
    assert.equal(error.code, 'REST_API_UNIQUE_VIOLATION')
    assert.deepEqual(error.source, { pointer: '/data/attributes/code' })
  })

  it('leaves a clash on an index the schema does not declare to the database', { skip: storageMode.isAnyApi() && 'needs table storage' }, async () => {
    await fixture.knex.schema.alterTable('declared_unique_badges', table => table.unique(['label'], { indexName: 'declared_unique_badges_label_once' }))
    try {
      await post({ code: 'A1', label: 'gold' })
      await assert.rejects(post({ code: 'B2', label: 'gold' }), error => {
        assert.notEqual(error.code, 'REST_API_UNIQUE_VIOLATION')
        assert.ok(['23505', 'ER_DUP_ENTRY', 'SQLITE_CONSTRAINT_UNIQUE'].includes(causesOf(error).at(-1).code), `${error.name}: ${error.message}`)
        return true
      })
    } finally {
      await fixture.knex.schema.alterTable('declared_unique_badges', table => table.dropUnique(['label'], 'declared_unique_badges_label_once'))
    }
  })
})
