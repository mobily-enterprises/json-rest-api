import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import request from 'supertest'
import { createConformanceFixture } from './fixtures/conformance.js'
import { DECLARED_UNIQUE_TABLES, NULL_KEY_LABELS_TABLE, createDeclaredUniqueApi, createNullKeyLabelsApi, registerAutofilteredDeclaration } from './fixtures/api-configs.js'
import { causesOf, createJsonApiDocument, createRelationship, resourceIdentifier } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { databaseClient, useRefusalDatabase } from './helpers/test-database.js'
import { connectionId, waitForLockWait } from './helpers/lock-wait.js'
import { RestApiUniqueViolationError } from '../index.js'
import { assertNullsDistinctSupport, generateKnexMigration } from '../plugins/core/lib/dbTablesOperations.js'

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

// The refusal of a clash on a declared unique key of several fields, which names them all, each as the
// caller sends it (`names`: a belongs-to field by its relationship).
const keyViolation = (resourceType, fields, names = fields) => error => {
  assert.equal(error.code, 'REST_API_UNIQUE_VIOLATION', `${error?.name}: ${error?.message}`)
  const refusal = causesOf(error).at(-1)
  assert.ok(refusal instanceof RestApiUniqueViolationError, `${refusal?.name}: ${refusal?.message}`)
  assert.equal(refusal.details.resourceType, resourceType)
  assert.deepEqual(refusal.details.fields, fields)
  assert.equal(refusal.details.field, undefined)
  assert.equal(refusal.message, `${names.map(name => `'${name}'`).join(' and ')} of ${resourceType} already hold these values in another record`)
  return true
}

const native = databaseClient !== 'better-sqlite3'
const tables = {
  badge_holders: DECLARED_UNIQUE_TABLES.badgeHolders,
  badges: DECLARED_UNIQUE_TABLES.badges,
  holder_cards: DECLARED_UNIQUE_TABLES.holderCards,
  holders: DECLARED_UNIQUE_TABLES.holders,
  projects: DECLARED_UNIQUE_TABLES.projects
}
const jsonApi = { accept: 'application/vnd.api+json', 'content-type': 'application/vnd.api+json' }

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
    await assert.rejects(pair(), keyViolation('badge_holders', ['holder_id', 'badge_id'], ['holder', 'badge']))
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
    // The workspace the library fills in is left out: both storages name the field the caller sent.
    await assert.rejects(create('ws-a'), error => {
      assert.equal(error.code, 'REST_API_UNIQUE_VIOLATION', `${error?.name}: ${error?.message}`)
      const refusal = causesOf(error).at(-1)
      assert.ok(refusal instanceof RestApiUniqueViolationError, `${refusal?.name}: ${refusal?.message}`)
      assert.deepEqual([refusal.message, refusal.details.resourceType, refusal.details.field, refusal.details.fields, refusal.details.value, refusal.details.path],
        ["'name' of projects already holds this value in another record", 'projects', 'name', undefined, 'Roadmap', 'data.attributes.name'])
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
    // The fields are named as the caller sends them; a key of several fields has no one member to point at.
    assert.equal(error.detail, "'holder' and 'badge' of badge_holders already hold these values in another record")
    assert.equal(error.source, undefined)
  })

  it('refuses a clash on an index the schema does not declare as a unique violation naming no field', { skip: storageMode.isAnyApi() && 'needs table storage' }, async () => {
    await fixture.knex.schema.alterTable('declared_unique_badges', table => table.unique(['label'], { indexName: 'declared_unique_badges_label_once' }))
    try {
      await post({ code: 'A1', label: 'gold' })
      await assert.rejects(post({ code: 'B2', label: 'gold' }), error => {
        assert.equal(error.code, 'REST_API_UNIQUE_VIOLATION', `${error.name}: ${error.message}`)
        const refusal = causesOf(error).at(-1)
        assert.ok(refusal instanceof RestApiUniqueViolationError, `${refusal?.name}: ${refusal?.message}`)
        assert.equal(refusal.message, 'A unique field of badges already holds this value in another record')
        assert.equal(refusal.details.field, undefined)
        return true
      })
      const response = await request(app).post('/api/badges')
        .set({ accept: 'application/vnd.api+json', 'content-type': 'application/vnd.api+json' })
        .send(JSON.stringify(createJsonApiDocument('badges', { code: 'C3', label: 'gold' })))
      assert.equal(response.statusCode, 409, response.text)
      const [answer] = JSON.parse(response.text).errors
      assert.deepEqual([answer.code, answer.title, answer.detail, answer.source], ['REST_API_UNIQUE_VIOLATION', 'Already Used', 'A unique field of badges already holds this value in another record', undefined])
      assert.equal(await fixture.count('badges'), 1)
    } finally {
      await fixture.knex.schema.alterTable('declared_unique_badges', table => table.dropUnique(['label'], 'declared_unique_badges_label_once'))
    }
  })

  it('answers 409 for a client id another record has, over HTTP, changing nothing', async () => {
    const first = await post({ code: 'A1' })
    const response = await request(app).post('/api/badges')
      .set({ accept: 'application/vnd.api+json', 'content-type': 'application/vnd.api+json' })
      .send(JSON.stringify({ data: { type: 'badges', id: first.data.id, attributes: { code: 'B2' } } }))
    assert.equal(response.statusCode, 409, response.text)
    const [error] = JSON.parse(response.text).errors
    assert.deepEqual([error.code, error.detail, error.source], ['REST_API_UNIQUE_VIOLATION', 'badges already has a record with this id; choose another id', { pointer: '/data/id' }])
    assert.equal((await badges().get({ id: first.data.id })).data.attributes.code, 'A1')
    assert.equal(await fixture.count('badges'), 1)
  })

  it('points a bulk write\'s clash at the row that gave the value, and at no row when several did', async () => {
    const first = await post({ code: 'A1', number: 7 })
    const second = await post({ code: 'B2', number: 8 })
    const send = (method, body) => request(app)[method]('/api/badges/bulk').set(jsonApi).send(JSON.stringify(body))
    const answer = async (response, detail) => {
      assert.equal(response.statusCode, 409, response.text)
      const [error] = JSON.parse(response.text).errors
      assert.deepEqual([error.code, error.detail], ['REST_API_UNIQUE_VIOLATION', detail])
      return error.source
    }
    const row = attributes => ({ type: 'badges', attributes })
    const codeTaken = "'code' of badges already holds this value in another record"
    const numberTaken = "'number' of badges already holds this value in another record"
    assert.deepEqual(await answer(await send('post', { data: [row({ code: 'A1' })] }), codeTaken), { pointer: '/data/0/attributes/code' })
    // Only the second row gives a number: it is the one that clashed.
    assert.deepEqual(await answer(await send('post', { data: [row({ code: 'C3' }), row({ code: 'C4', number: 7 })] }), numberTaken), { pointer: '/data/1/attributes/number' })
    // Every row gives a code, so the refusal cannot tell which one clashed.
    assert.equal(await answer(await send('post', { data: [row({ code: 'C3' }), row({ code: 'A1' })] }), codeTaken), undefined)
    assert.deepEqual(await answer(await send('patch', { data: [{ type: 'badges', id: second.data.id, attributes: { number: 7 } }] }), numberTaken), { pointer: '/data/0/attributes/number' })
    // In code, the row is the refusal's index.
    await assert.rejects(badges().postMany({ data: [{ code: 'C3' }, { code: 'C4', number: 7 }] }), error => {
      assert.ok(violation('number')(error))
      assert.deepEqual([error.details.index, error.details.path, error.details.value], [1, 'data.1.attributes.number', 7])
      return true
    })
    const stored = await badges().query({ queryParams: { sort: ['code'] } })
    assert.deepEqual(stored.data.map(record => [record.id, record.attributes.code, record.attributes.number]), [[first.data.id, 'A1', 7], [second.data.id, 'B2', 8]])
  })

  it('names a unique belongs-to field by its relationship and points at its linkage', async () => {
    const holder = await fixture.api.resources.holders.post({ document: createJsonApiDocument('holders', { name: 'Ann' }) })
    const card = label => createJsonApiDocument('holder_cards', { label }, { holder: createRelationship(resourceIdentifier('holders', holder.data.id)) })
    const send = body => request(app).post('/api/holder_cards').set(jsonApi).send(JSON.stringify(body))
    assert.equal((await send(card('first'))).statusCode, 201)
    const response = await send(card('second'))
    assert.equal(response.statusCode, 409, response.text)
    const [error] = JSON.parse(response.text).errors
    assert.deepEqual([error.code, error.detail, error.source], [
      'REST_API_UNIQUE_VIOLATION', "'holder' of holder_cards already holds this value in another record", { pointer: '/data/relationships/holder/data' }
    ])
    await assert.rejects(fixture.api.resources.holder_cards.postMany({ document: { data: [card('third').data] } }), error => {
      assert.equal(error.code, 'REST_API_UNIQUE_VIOLATION', `${error?.name}: ${error?.message}`)
      const refusal = causesOf(error).at(-1)
      assert.deepEqual([refusal.details.field, refusal.details.relationship, refusal.details.index, refusal.details.path, String(refusal.details.value)],
        ['holder_id', 'holder', 0, 'data.0.relationships.holder.data', String(holder.data.id)])
      return true
    })
    assert.equal(await fixture.count('holder_cards'), 1)
  })
})

describe(`A bare unique field on an autofiltered resource (${storageMode.mode})`, () => {
  // Declarations only: one database for the describe.
  const database = useRefusalDatabase()
  const warningsOf = async declaration => {
    const warnings = []
    const logger = { warn: (...args) => { warnings.push(args.map(String).join(' ')) } }
    await registerAutofilteredDeclaration(database.knex, { ...declaration, logger })
    return warnings.filter(warning => warning.includes('unique'))
  }

  it('warns at registration that it compares every owner, naming the owner-scoped forms, and still registers', async () => {
    const warnings = await warningsOf({ schema: { name: { type: 'string', required: true, unique: true } } })
    assert.equal(warnings.length, 1, warnings.join('\n'))
    assert.match(warnings[0], /'labels\.name' declares unique: true on a resource autofiltered by workspace_id/)
    assert.match(warnings[0], /indexes: \[\{ columns: \['workspace_id', 'name'\], unique: true \}\]/)
    assert.match(warnings[0], /unique: \{ scope: \['workspace_id'\] \}/)
  })

  it('does not warn for a key scoped by the owner, or for the owner field itself', async () => {
    const scoped = storageMode.isAnyApi()
      ? { schema: { name: { type: 'string', required: true, unique: { scope: ['workspace_id'] } } } }
      : { schema: { name: { type: 'string', required: true } }, indexes: [{ columns: ['workspace_id', 'name'], unique: true }] }
    assert.deepEqual(await warningsOf(scoped), [])
    assert.deepEqual(await warningsOf({ schema: { workspace_id: { type: 'string', required: true, unique: true } } }), [])
  })
})

function loadMigration (source) {
  const exports = {}
  // eslint-disable-next-line no-new-func -- Execute the actual generated migration against the test database.
  new Function('exports', source)(exports)
  return exports
}

// PostgreSQL 15 added NULLS NOT DISTINCT; no other database, and no AnyAPI slot, keeps one NULL per key.
const holdsNullsNotDistinct = databaseClient === 'pg' && !storageMode.isAnyApi()
const nullKeyIndex = { columns: ['owner', 'name'], unique: true, nullsDistinct: false }

describe(`An indexes entry with nullsDistinct: false (${storageMode.mode})`, () => {
  // Declarations only, outside the PostgreSQL describe: one database for them.
  const database = useRefusalDatabase()
  describe('on table storage on PostgreSQL 15 and later', { skip: !holdsNullsNotDistinct && 'needs table storage on PostgreSQL' }, () => {
    let fixture
    const labels = () => fixture.api.resources.null_key_labels
    const post = attributes => labels().post({ document: createJsonApiDocument('null_key_labels', attributes) })

    before(async () => {
      fixture = await createConformanceFixture({ createApi: createNullKeyLabelsApi, tables: { null_key_labels: NULL_KEY_LABELS_TABLE } })
    })
    beforeEach(async () => { await fixture.reset() })
    after(async () => { await fixture?.close() })

    it('refuses a second record whose key repeats a null member, as it refuses a repeated value', async () => {
      await post({ owner: null, name: 'gold' })
      await assert.rejects(post({ owner: null, name: 'gold' }), keyViolation('null_key_labels', ['owner', 'name']))
      await assert.rejects(labels().postMany({ data: [{ owner: null, name: 'silver' }, { owner: null, name: 'silver' }] }), keyViolation('null_key_labels', ['owner', 'name']))
      await post({ owner: null, name: 'silver' })
      await post({ owner: 'ann', name: 'gold' })
      await assert.rejects(post({ owner: 'ann', name: 'gold' }), keyViolation('null_key_labels', ['owner', 'name']))
      // The store refuses it whoever writes it.
      await assert.rejects(fixture.knex(NULL_KEY_LABELS_TABLE).insert({ owner: null, name: 'gold' }), error => {
        assert.equal(error.code, '23505', `${error.name}: ${error.message}`)
        return true
      })
      const stored = await labels().query({ queryParams: { sort: ['name', 'owner'] } })
      assert.deepEqual(stored.data.map(record => [record.attributes.owner, record.attributes.name]), [['ann', 'gold'], [null, 'gold'], [null, 'silver']])
    })

    it('writes NULLS NOT DISTINCT into generated migrations and reads it back, so a diff of the table is clean', async () => {
      const created = await labels().generateKnexMigration()
      assert.match(created, /add constraint \?\? unique nulls not distinct \(\?\?, \?\?\)/)
      const snapshot = await labels().introspectKnexTableSnapshot()
      const index = snapshot.indexes.find(entry => entry.name === `uq_${NULL_KEY_LABELS_TABLE}_owner_name`)
      assert.deepEqual(index, { name: `uq_${NULL_KEY_LABELS_TABLE}_owner_name`, unique: true, indexType: 'BTREE', columns: ['owner', 'name'], nullsDistinct: false })
      const { plan, warnings } = await labels().generateKnexMigrationDiff()
      assert.deepEqual([plan.addIndexes, plan.dropIndexes, warnings], [[], [], []])
    })

    it('adds the index through a migration diff, online or not, after counting the rows a null member repeats in', async () => {
      const name = `uq_${NULL_KEY_LABELS_TABLE}_owner_name`
      for (const online of [false, true]) {
        await fixture.knex.schema.alterTable(NULL_KEY_LABELS_TABLE, table => table.dropUnique(['owner', 'name'], name))
        const { migration } = await labels().generateKnexMigrationDiff({ options: { online } })
        assert.match(migration, online ? /create unique index concurrently \?\? on \?\? \(\?\?, \?\?\) nulls not distinct/ : /add constraint \?\? unique nulls not distinct/)
        // A repeated key with a null member breaks the index, so the migration stops before changing anything.
        await post({ owner: null, name: 'gold' })
        await post({ owner: null, name: 'gold' })
        await assert.rejects(loadMigration(migration).up(fixture.knex), new RegExp(`unique index '${name}': 1 value of \\(owner, name\\) held by more than one row`))
        await fixture.reset()
        await loadMigration(migration).up(fixture.knex)
        await post({ owner: null, name: 'gold' })
        await assert.rejects(post({ owner: null, name: 'gold' }), keyViolation('null_key_labels', ['owner', 'name']))
        const { plan } = await labels().generateKnexMigrationDiff()
        assert.deepEqual([plan.addIndexes, plan.dropIndexes], [[], []])
        await fixture.reset()
      }
    })

    it('replaces a unique index whose NULLs count as distinct when only nullsDistinct differs', async () => {
      const name = `uq_${NULL_KEY_LABELS_TABLE}_owner_name`
      await fixture.knex.schema.alterTable(NULL_KEY_LABELS_TABLE, table => table.dropUnique(['owner', 'name'], name))
      await fixture.knex.schema.alterTable(NULL_KEY_LABELS_TABLE, table => table.unique(['owner', 'name'], { indexName: name }))
      const { plan, migration, warnings } = await labels().generateKnexMigrationDiff()
      assert.deepEqual([plan.dropIndexes.map(index => [index.name, index.nullsDistinct ?? true]), plan.addIndexes.map(index => [index.name, index.nullsDistinct])],
        [[[name, true]], [[name, false]]])
      assert.ok(warnings.some(warning => warning.includes(`Index '${name}' will be dropped and recreated`)), warnings.join('; '))
      await loadMigration(migration).up(fixture.knex)
      await post({ owner: null, name: 'gold' })
      await assert.rejects(post({ owner: null, name: 'gold' }), keyViolation('null_key_labels', ['owner', 'name']))
      const after = await labels().generateKnexMigrationDiff()
      assert.deepEqual([after.plan.addIndexes, after.plan.dropIndexes], [[], []])
    })
  })

  it('refuses nullsDistinct: false where the database cannot hold it, naming the option and why', async () => {
    const declare = indexes => createNullKeyLabelsApi(database.knex, { indexes, createTable: false })
    const refusal = /^Index \(owner, name\) of 'null_key_labels' sets nullsDistinct: false, which only table storage on PostgreSQL 15 and later holds \(NULLS NOT DISTINCT\)/
    if (storageMode.isAnyApi()) {
      // nullsDistinct: false is refused for itself; AnyAPI also refuses every other unique indexes entry (it enforces none).
      await assert.rejects(declare([nullKeyIndex]), error => {
        assert.match(error.message, refusal)
        assert.match(error.message, /AnyAPI storage builds no index from indexes entries/)
        return true
      })
      const anyApiRefusal = /AnyAPI resource 'null_key_labels' declares a unique indexes entry \(owner, name\), which AnyAPI storage does not enforce/
      await assert.rejects(declare([{ ...nullKeyIndex, nullsDistinct: true }]), anyApiRefusal)
      await assert.rejects(declare([{ ...nullKeyIndex, nullsDistinct: 'no' }]), /Index \(owner, name\) of 'null_key_labels' sets nullsDistinct to "no"; it takes true or false/)
      await assert.rejects(declare([{ columns: ['owner', 'name'], nullsDistinct: false }]), /Index \(owner, name\) of 'null_key_labels' sets nullsDistinct: false without unique: true; only a unique index compares NULLs/)
      return
    }
    if (holdsNullsNotDistinct) {
      await declare([nullKeyIndex])
    } else {
      const why = databaseClient === 'better-sqlite3' ? /SQLite counts every NULL as distinct in a unique index/ : /MySQL and MariaDB count every NULL as distinct in a unique index/
      await assert.rejects(declare([nullKeyIndex]), error => {
        assert.match(error.message, refusal)
        assert.match(error.message, why)
        return true
      })
    }
    // The default, nullsDistinct: true, is taken everywhere; other values and a non-unique index are refused.
    await declare([{ ...nullKeyIndex, nullsDistinct: true }])
    await assert.rejects(declare([{ ...nullKeyIndex, nullsDistinct: 'no' }]), /Index \(owner, name\) of 'null_key_labels' sets nullsDistinct to "no"; it takes true or false/)
    await assert.rejects(declare([{ columns: ['owner', 'name'], nullsDistinct: false }]), /Index \(owner, name\) of 'null_key_labels' sets nullsDistinct: false without unique: true; only a unique index compares NULLs/)
  })

  it('refuses it at addResource when the PostgreSQL server is before 15', { skip: !holdsNullsNotDistinct && 'needs table storage on PostgreSQL' }, async () => {
    await assert.rejects(createNullKeyLabelsApi(database.knex, { createTable: false, serverVersion: 'PostgreSQL 14.12 on x86_64-pc-linux-gnu' }),
      /^Error: Index \(owner, name\) of 'null_key_labels' sets nullsDistinct: false, which only table storage on PostgreSQL 15 and later holds \(NULLS NOT DISTINCT\); this server is PostgreSQL 14\.$/)
    await createNullKeyLabelsApi(database.knex, { createTable: false, serverVersion: 'PostgreSQL 15.0 on x86_64-pc-linux-gnu' })
  })

  it('refuses it before PostgreSQL 15, and in a migration generated for another database or none', () => {
    const target = "of 'null_key_labels'"
    assert.throws(() => assertNullsDistinctSupport([nullKeyIndex], target, { dialect: 'pg', version: 'PostgreSQL 14.12 on x86_64-pc-linux-gnu' }),
      /^Error: Index \(owner, name\) of 'null_key_labels' sets nullsDistinct: false, which only table storage on PostgreSQL 15 and later holds \(NULLS NOT DISTINCT\); this server is PostgreSQL 14\.$/)
    assertNullsDistinctSupport([nullKeyIndex], target, { dialect: 'pg', version: 'PostgreSQL 15.0 on x86_64-pc-linux-gnu' })
    const schema = { structure: { id: { type: 'id' }, owner: { type: 'string', nullable: true }, name: { type: 'string', required: true } }, indexes: [nullKeyIndex] }
    assert.throws(() => generateKnexMigration(NULL_KEY_LABELS_TABLE, schema, { dialect: 'mysql2' }), /sets nullsDistinct: false, which only table storage on PostgreSQL 15 and later holds \(NULLS NOT DISTINCT\); MySQL and MariaDB count every NULL as distinct/)
    assert.throws(() => generateKnexMigration(NULL_KEY_LABELS_TABLE, schema), /sets nullsDistinct: false, .*; generate the migration with dialect: 'pg'/)
    assert.match(generateKnexMigration(NULL_KEY_LABELS_TABLE, schema, { dialect: 'pg' }), /\.raw\('alter table \?\? add constraint \?\? unique nulls not distinct \(\?\?, \?\?\)', \['null_key_labels', 'uq_null_key_labels_owner_name', 'owner', 'name'\]\)/)
  })
})
