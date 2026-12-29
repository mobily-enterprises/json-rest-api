import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { RestApiResourceError, RestApiValidationError } from '../index.js'
import { storageMode } from './helpers/storage-mode.js'
import { cleanTables, refusalOf } from './helpers/test-utils.js'
import { connectorClient, createConnectorApp } from './helpers/http.js'
import { createConformanceFixture } from './fixtures/conformance.js'
import { closeWebSocketApi, createRowPolicyApi, createSchemaEnrichmentApi, createWebSocketApi, seedPolicyConformanceApi } from './fixtures/api-configs.js'
import { createTestDatabase } from './helpers/test-database.js'
import { closeSockets, connectSocket, drainSocketEvents, installSocketBarrier } from './helpers/socketio.js'
import { createDataAccessFixture, seedLedger, workspaceA, workspaceB } from './fixtures/data-access-api.js'

const forbidden = error => refusalOf(error, RestApiResourceError)?.subtype === 'forbidden'
const ids = result => result.data.map(record => String(record.id)).sort((a, b) => Number(a) - Number(b))
const amounts = async (fixture, wanted) => (await fixture.rows('da_entries'))
  .filter(row => wanted.includes(String(row.id))).map(row => Number(row.amount))

const RELATIONSHIP_PERMISSION_EVENTS = ['checkPermissionsGetRelationship', 'checkPermissionsGetRelated', 'checkPermissionsPostRelationship', 'checkPermissionsPatchRelationship', 'checkPermissionsDeleteRelationship']
// The autofilter's write checks sit on ordinary lists, where false stops the handlers after it.
const AUTOFILTER_WRITE_CHECKS = {
  beforeProcessingPost: 'autofilter-stamp-post',
  beforeProcessingPut: 'autofilter-stamp-put',
  beforeProcessingPatch: 'autofilter-validate-patch',
  beforeProcessingPostMany: 'autofilter-stamp-post-many',
  beforeDataCallPatch: 'autofilter-shared-row-patch',
  beforeDataCallDelete: 'autofilter-shared-row-delete'
}

// A handler that returns false, as a row-policy author would to mean "deny", ahead of the row policy and autofilter.
const falseReturningHooks = api => api.customize({
  hooks: {
    knexQueryFiltering: { functionName: 'returns-false-first', beforeFunction: 'apply-row-policy', handler: () => false },
    checkPermissions: {
      functionName: 'deny-by-false',
      handler: ({ context, scopeName }) => {
        const operation = context.originalContext ?? context
        // denyRowByFalse passes the method-level check and refuses each entry's record check (not a target's read).
        if (operation.denyByFalse || (operation.denyRowByFalse && context.stage === 'record' && scopeName === 'da_entries')) return false
      }
    },
    checkDataPermissions: {
      functionName: 'deny-data-by-false',
      handler: ({ context }) => { if (context.denyDataByFalse) return false }
    },
    ...Object.fromEntries(RELATIONSHIP_PERMISSION_EVENTS.map(event => [event, {
      functionName: 'deny-relationship-by-false',
      handler: ({ context }) => { if (context.denyRelationshipByFalse) return false }
    }])),
    ...Object.fromEntries(Object.entries(AUTOFILTER_WRITE_CHECKS).map(([event, check]) => [event, {
      functionName: `stops-before-${check}`,
      beforeFunction: check,
      batch: true,
      handler: ({ context }) => { if (context.stopByFalse) return false }
    }]))
  }
})

describe(`A security hook returning false never fails open (${storageMode.mode})`, () => {
  let fixture
  before(async () => { fixture = await createDataAccessFixture({ extraPlugins: falseReturningHooks }) })
  beforeEach(async () => { await seedLedger(fixture) })
  after(async () => { await fixture?.close() })

  it('still applies the row policy and autofilter after a filtering handler returns false', async () => {
    const entries = fixture.api.resources.da_entries
    // Workspace A in group g1 sees account 1's entries only: not g2's (row policy) nor workspace B's (autofilter).
    assert.deepEqual(ids(await entries.query({}, workspaceA())), ['1', '2', '3'])
    assert.deepEqual(ids(await entries.query({}, workspaceB())), ['7', '8', '9'])
    await assert.rejects(entries.get({ id: '1' }, workspaceB()), error => refusalOf(error, RestApiResourceError)?.subtype === 'not_found')
  })

  it('still scopes many-row writes after a filtering handler returns false', async () => {
    const entries = fixture.api.resources.da_entries
    await assert.rejects(entries.patchMany({ data: [{ id: '1', amount: 999 }] }, workspaceB()))
    assert.deepEqual(await amounts(fixture, ['1']), [10])
    const patched = await entries.patchWhere({ filters: { status: 'open' }, data: { amount: 5 }, returning: 'minimal' }, workspaceB())
    assert.deepEqual(ids(patched), ['7', '8', '9'])
    await entries.deleteWhere({ filters: { status: 'open' } }, workspaceB())
    assert.deepEqual((await fixture.rows('da_entries')).map(row => String(row.id)), ['1', '2', '3', '4', '5', '6'])
    assert.deepEqual(await amounts(fixture, ['1', '2', '3', '4', '5', '6']), [10, 20, 30, 40, 50, 60])
  })

  it('refuses an operation a checkPermissions handler returns false for', async () => {
    const entries = fixture.api.resources.da_entries
    const denied = { ...workspaceA(), denyByFalse: true }
    // The refusal names the operation and the resource.
    const forbiddenAs = method => error => forbidden(error) && refusalOf(error, RestApiResourceError).message === `${method} on 'da_entries' is not permitted for this caller`
    await assert.rejects(entries.patch({ id: '1', data: { amount: 999 } }, denied), forbiddenAs('patch'))
    await assert.rejects(entries.delete({ id: '2' }, denied), forbiddenAs('delete'))
    await assert.rejects(entries.query({}, denied), forbiddenAs('query'))
    await assert.rejects(entries.getRelationship({ id: '1', relationshipName: 'labels' }, denied), forbidden)
    assert.deepEqual(await amounts(fixture, ['1', '2']), [10, 20])
    await entries.patch({ id: '1', data: { amount: 11 } }, workspaceA())
    assert.deepEqual(await amounts(fixture, ['1']), [11])
  })

  it('names the many-row method the caller called when a checkPermissions handler returns false', async () => {
    const entries = fixture.api.resources.da_entries
    const forbiddenAs = method => error => {
      assert.ok(forbidden(error), `${error?.name}: ${error?.message}`)
      assert.equal(refusalOf(error, RestApiResourceError).message, `${method} on 'da_entries' is not permitted for this caller`)
      return true
    }
    const entry = { code: 'N100', amount: 100, access_group: 'g1', account: 1 }
    const calls = {
      postMany: context => entries.postMany({ data: [entry] }, context),
      patchMany: context => entries.patchMany({ data: [{ id: '1', amount: 999 }] }, context),
      patchWhereIds: context => entries.patchWhereIds({ ids: ['1'], data: { amount: 999 } }, context),
      patchWhere: context => entries.patchWhere({ filters: { status: 'open' }, data: { amount: 999 } }, context),
      deleteMany: context => entries.deleteMany({ ids: ['1'] }, context),
      deleteWhere: context => entries.deleteWhere({ filters: { status: 'open' } }, context)
    }
    // Refused by the method-level check, then by each row's check (as a post, patch or delete of the row).
    for (const flag of ['denyByFalse', 'denyRowByFalse']) {
      for (const [method, call] of Object.entries(calls)) {
        await assert.rejects(call({ ...workspaceA(), [flag]: true }), forbiddenAs(method), `${flag} ${method}`)
      }
    }
    // A single write's record check keeps its own method.
    await assert.rejects(entries.patch({ id: '1', data: { amount: 999 } }, { ...workspaceA(), denyRowByFalse: true }), forbiddenAs('patch'))
    assert.deepEqual(await amounts(fixture, ['1', '2', '3']), [10, 20, 30])
    assert.equal((await fixture.rows('da_entries')).length, 9)
  })

  it('refuses a relationship operation its own permission handler returns false for', async () => {
    const entries = fixture.api.resources.da_entries
    await fixture.seed('da_labels', [{ id: '1', name: 'Kept', workspace_id: 'ws-a' }, { id: '2', name: 'Other', workspace_id: 'ws-a' }])
    const relationship = { id: '1', relationshipName: 'labels' }
    const kept = { type: 'da_labels', id: '1' }
    await entries.postRelationship({ ...relationship, relationshipData: [kept] }, workspaceA())
    const denied = { ...workspaceA(), denyRelationshipByFalse: true }
    await assert.rejects(entries.getRelationship(relationship, denied), forbidden)
    await assert.rejects(entries.getRelated(relationship, denied), forbidden)
    await assert.rejects(entries.postRelationship({ ...relationship, relationshipData: [{ type: 'da_labels', id: '2' }] }, denied), forbidden)
    await assert.rejects(entries.patchRelationship({ ...relationship, relationshipData: [] }, denied), forbidden)
    await assert.rejects(entries.deleteRelationship({ ...relationship, relationshipData: [kept] }, denied), forbidden)
    const linked = await entries.getRelationship(relationship, workspaceA())
    assert.deepEqual(linked.data.map(({ id }) => String(id)), ['1'])
  })

  it('still checks ownership on writes after an earlier handler of the list returns false', async () => {
    const { da_entries: entries, da_labels: labels } = fixture.api.resources
    // A shared row (no owner) is readable by every owner and changed only in a system context.
    await fixture.seed('da_labels', [{ id: '1', name: 'Shared', workspace_id: null }, { id: '2', name: 'Theirs', workspace_id: 'ws-b' }])
    const stopping = { ...workspaceB(), stopByFalse: true }
    const toA = { code: 'MOVED', amount: 1, access_group: 'g1', workspace_id: 'ws-a' }
    const writes = {
      post: () => entries.post({ data: toA, returning: 'none' }, stopping),
      postMany: () => entries.postMany({ data: [{ ...toA, code: 'MOVED_MANY' }], returning: 'none' }, stopping),
      put: () => labels.put({ id: '2', data: { name: 'Theirs', workspace_id: 'ws-a' }, returning: 'none' }, stopping),
      patch: () => entries.patch({ id: '8', data: { workspace_id: 'ws-a' }, returning: 'none' }, stopping),
      'patch of a shared row': () => labels.patch({ id: '1', data: { name: 'Taken' }, returning: 'none' }, stopping),
      'delete of a shared row': () => labels.delete({ id: '1' }, stopping)
    }
    const answers = {}
    for (const [name, write] of Object.entries(writes)) {
      answers[name] = await write().then(() => 'written', error =>
        refusalOf(error, RestApiValidationError)?.details.violations?.[0]?.rule ?? refusalOf(error, RestApiResourceError)?.subtype ?? String(error))
    }
    assert.deepEqual(answers, {
      post: 'autofilter_consistency',
      postMany: 'autofilter_consistency',
      put: 'autofilter_consistency',
      patch: 'autofilter_consistency',
      'patch of a shared row': 'forbidden',
      'delete of a shared row': 'forbidden'
    })
    const stored = await fixture.rows('da_entries')
    assert.deepEqual(stored.filter(row => row.workspace_id === 'ws-b').map(row => String(row.id)).sort(), ['7', '8', '9'])
    assert.equal(stored.some(row => row.code.startsWith('MOVED')), false)
    const labelRows = (await fixture.rows('da_labels')).sort((left, right) => Number(left.id) - Number(right.id))
    assert.deepEqual(labelRows.map(row => [row.name, row.workspace_id]), [['Shared', null], ['Theirs', 'ws-b']])
  })

  it('refuses a read a checkDataPermissions handler returns false for', async () => {
    await assert.rejects(fixture.api.resources.da_entries.get({ id: '1' }, { ...workspaceA(), denyDataByFalse: true }), forbidden)
  })
})

for (const connector of ['express', 'fastify']) {
  describe(`A transport:request handler returning false refuses the request ${connector} (${storageMode.mode})`, () => {
    let fixture, server, client
    before(async () => {
      server = await createConnectorApp(connector)
      fixture = await createConformanceFixture({
        createApi: createSchemaEnrichmentApi,
        tables: { items: 'schema_enrichment_items' },
        apiOptions: {
          app: server.app,
          connector,
          hooks: {
            'transport:request': { functionName: 'returns-false-first', handler: ({ context }) => { if (context.transport.request.headers['x-skip']) return false } }
          }
        }
      })
      await fixture.api.customize({
        hooks: { 'transport:request': { functionName: 'require-token', handler: ({ context }) => { if (!context.request.token) context.reject(401, 'Sign in first') } } }
      })
      await server.ready()
      client = connectorClient(server.app, connector)
    })
    beforeEach(async () => { await fixture.reset() })
    after(async () => { await server?.close(); await fixture?.close() })

    it('answers 403 and writes nothing instead of skipping the later check', async () => {
      const body = { data: { type: 'items', attributes: { name: 'Anonymous' } } }
      const headers = { 'content-type': 'application/vnd.api+json', 'x-skip': '1' }
      const response = await client.send('POST', '/api/items', { body, headers })
      assert.equal(response.status, 403)
      assert.equal(response.body.errors[0].title, 'Forbidden')
      assert.match(response.body.errors[0].detail, /^\S.* is not permitted for this caller$/)
      assert.equal(await fixture.count('items'), 0)
      const unsigned = await client.send('POST', '/api/items', { body, headers: { 'content-type': 'application/vnd.api+json' } })
      assert.equal(unsigned.status, 401)
      const signed = await client.send('POST', '/api/items', { body, headers: { 'content-type': 'application/vnd.api+json', authorization: 'Bearer t' } })
      assert.equal(signed.status, 201)
    })
  })
}

describe(`A subscriptionFilters handler returning false does not skip later narrowing (${storageMode.mode})`, () => {
  let api, server, knex, database, seeded
  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    ;({ api, server } = await createWebSocketApi(knex, {
      createApi: createRowPolicyApi,
      connector: 'express',
      searchIds: true,
      socketio: { auth: { authenticate: () => ({ userId: 'viewer' }) } }
    }))
    installSocketBarrier(api.io)
    // The first handler grants context and returns false; the second narrows the subscription to one project.
    await api.customize({
      hooks: {
        subscriptionFilters: {
          functionName: 'context-then-false',
          handler: ({ context: { subscription } }) => {
            subscription.context = { visibility: { all: true }, scopeValues: { workspaceId: 'workspace-a' } }
            return false
          }
        }
      }
    })
    await api.customize({
      hooks: {
        subscriptionFilters: {
          functionName: 'narrow-to-visible-project',
          handler: ({ context: { subscription } }) => { subscription.filters = { ...subscription.filters, id: seeded.project.id } }
        }
      }
    })
  })
  beforeEach(async () => {
    await cleanTables(knex, ['row_policy_project_tasks', 'row_policy_tasks', 'row_policy_projects', 'row_policy_broken'])
    seeded = await seedPolicyConformanceApi(api)
  })
  after(async () => {
    closeSockets()
    try { await closeWebSocketApi(api, server) } finally {
      try { await database?.close() } finally { storageMode.clearRegistry(knex) }
    }
  })

  it('applies the later handler\'s filters to the subscription and its notifications', async () => {
    const socket = await connectSocket(server, { token: 'viewer' })
    const events = []
    socket.on('subscription.update', event => events.push(event))
    const ack = await socket.timeout(3000).emitWithAck('subscribe', { resource: 'policy_projects', filters: {}, subscriptionId: 'narrowed' })
    assert.equal(ack.success, true, JSON.stringify(ack))
    const patch = id => api.resources.policy_projects.patch({ id, format: 'plain', returning: 'none', data: { name: `Changed ${id}` } }, seeded.admin)
    await patch(seeded.hiddenProject.id)
    await patch(seeded.project.id)
    await drainSocketEvents(socket)
    assert.deepEqual(events.map(event => event.id), [seeded.project.id])
    // The filter is validated, so the id comes back typed.
    assert.deepEqual(Object.entries(ack.data.filters).map(([key, value]) => [key, String(value)]), [['id', seeded.project.id]])
  })
})
