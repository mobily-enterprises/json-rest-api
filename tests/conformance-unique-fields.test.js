import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import request from 'supertest'
import { createConformanceFixture } from './fixtures/conformance.js'
import { DECLARED_UNIQUE_TABLES, createDeclaredUniqueApi } from './fixtures/api-configs.js'
import { causesOf, createJsonApiDocument, createRelationship, resourceIdentifier } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { databaseClient } from './helpers/test-database.js'
import { connectionId, waitForLockWait } from './helpers/lock-wait.js'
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

// The refusal of a clash on a declared unique key of several fields, which names them all.
const keyViolation = (resourceType, fields) => error => {
  assert.equal(error.code, 'REST_API_UNIQUE_VIOLATION', `${error?.name}: ${error?.message}`)
  const refusal = causesOf(error).at(-1)
  assert.ok(refusal instanceof RestApiUniqueViolationError, `${refusal?.name}: ${refusal?.message}`)
  assert.equal(refusal.details.resourceType, resourceType)
  assert.deepEqual(refusal.details.fields, fields)
  assert.equal(refusal.details.field, undefined)
  assert.equal(refusal.message, `${fields.map(field => `'${field}'`).join(' and ')} of ${resourceType} already hold these values in another record`)
  return true
}

const native = databaseClient !== 'better-sqlite3'
const tables = { badge_holders: DECLARED_UNIQUE_TABLES.badgeHolders, badges: DECLARED_UNIQUE_TABLES.badges, holders: DECLARED_UNIQUE_TABLES.holders, projects: DECLARED_UNIQUE_TABLES.projects }

describe(`Declared unique fields (${storageMode.mode})`, () => {
  let fixture, app
  const badges = () => fixture.api.resources.badges
  const post = attributes => badges().post({ document: createJsonApiDocument('badges', attributes) })

  before(async () => {
    app = express()
    fixture = await createConformanceFixture({ createApi: createDeclaredUniqueApi, tables, apiOptions: { app } })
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

  it('stores any number of records whose nullable unique field is null', async () => {
    await post({ code: 'A1', number: null })
    await post({ code: 'B2', number: null })
    await post({ code: 'C3' })
    assert.equal(await fixture.count('badges'), 3)
  })

  it('refuses the loser of two writers racing for one value with the unique violation', { skip: !native && 'SQLite has one writer at a time' }, async () => {
    let release, wrote, reportWaiter
    const holding = new Promise(resolve => { release = resolve })
    const firstWrote = new Promise(resolve => { wrote = resolve })
    const waiter = new Promise(resolve => { reportWaiter = resolve })
    const first = fixture.api.transaction(async transaction => {
      await badges().post({ transaction, document: createJsonApiDocument('badges', { code: 'A1' }) })
      wrote()
      await holding
    })
    first.catch(() => {})
    let second
    try {
      await firstWrote
      second = fixture.api.transaction(async transaction => {
        reportWaiter(await connectionId(transaction))
        return badges().post({ transaction, document: createJsonApiDocument('badges', { code: 'A1' }) })
      })
      second.catch(() => {})
      // The second insert waits on the first one's uncommitted key, then meets it once it commits.
      await waitForLockWait(fixture.knex, await waiter, second)
    } finally {
      release()
    }
    await first
    await assert.rejects(second, violation('code'))
    assert.equal(await fixture.count('badges'), 1)
  })

  it('refuses a pivot row repeating a pair its declared unique index holds', { skip: storageMode.isAnyApi() && 'the pair is a table index' }, async () => {
    const badge = await post({ code: 'A1' })
    const holder = await fixture.api.resources.holders.post({ document: createJsonApiDocument('holders', { name: 'Ann' }) })
    const pair = () => fixture.api.resources.badge_holders.post({
      document: createJsonApiDocument('badge_holders', {}, {
        holder: createRelationship(resourceIdentifier('holders', holder.data.id)),
        badge: createRelationship(resourceIdentifier('badges', badge.data.id))
      })
    })
    await pair()
    await assert.rejects(pair(), keyViolation('badge_holders', ['holder_id', 'badge_id']))
    // A link write leaves out the pair already linked.
    await fixture.api.resources.holders.postRelationship({ id: holder.data.id, relationshipName: 'badges', relationshipData: [{ type: 'badges', id: badge.data.id }] })
    assert.equal(await fixture.count('badge_holders'), 1)
    // The store refuses the pair whoever writes it.
    await assert.rejects(fixture.knex(DECLARED_UNIQUE_TABLES.badgeHolders).insert({ holder_id: holder.data.id, badge_id: badge.data.id }), error => {
      assert.ok(['23505', 'ER_DUP_ENTRY', 'SQLITE_CONSTRAINT_UNIQUE'].includes(error.code), `${error.name}: ${error.message}`)
      return true
    })
    assert.equal(await fixture.count('badge_holders'), 1)
  })

  it('keeps a name unique within its workspace only', async () => {
    const create = workspaceId => fixture.api.resources.projects.post({ document: createJsonApiDocument('projects', { name: 'Roadmap' }) }, { scopeValues: { workspaceId } })
    await create('ws-a')
    // Another workspace's name is neither refused nor disclosed.
    await create('ws-b')
    await assert.rejects(create('ws-a'), fixture.storage === 'knex'
      ? keyViolation('projects', ['workspace_id', 'name'])
      : error => {
        assert.equal(error.code, 'REST_API_UNIQUE_VIOLATION', `${error?.name}: ${error?.message}`)
        const refusal = causesOf(error).at(-1)
        assert.ok(refusal instanceof RestApiUniqueViolationError, `${refusal?.name}: ${refusal?.message}`)
        assert.deepEqual([refusal.details.resourceType, refusal.details.field], ['projects', 'name'])
        return true
      })
    for (const workspaceId of ['ws-a', 'ws-b']) {
      const listed = await fixture.api.resources.projects.query({ queryParams: {} }, { scopeValues: { workspaceId } })
      assert.deepEqual(listed.data.map(record => record.attributes.name), ['Roadmap'])
    }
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

  it('answers 409 naming every field of a key of several fields over HTTP', { skip: storageMode.isAnyApi() && 'the pair is a table index' }, async () => {
    const badge = await post({ code: 'A1' })
    const holder = await fixture.api.resources.holders.post({ document: createJsonApiDocument('holders', { name: 'Ann' }) })
    const body = JSON.stringify(createJsonApiDocument('badge_holders', {}, {
      holder: createRelationship(resourceIdentifier('holders', holder.data.id)),
      badge: createRelationship(resourceIdentifier('badges', badge.data.id))
    }))
    const send = () => request(app).post('/api/badge_holders')
      .set({ accept: 'application/vnd.api+json', 'content-type': 'application/vnd.api+json' }).send(body)
    assert.equal((await send()).statusCode, 201)
    const response = await send()
    assert.equal(response.statusCode, 409, response.text)
    const [error] = JSON.parse(response.text).errors
    assert.equal(error.code, 'REST_API_UNIQUE_VIOLATION')
    assert.equal(error.detail, "'holder_id' and 'badge_id' of badge_holders already hold these values in another record")
    assert.equal(error.source, undefined)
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
