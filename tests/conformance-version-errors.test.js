import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createSchemaEnrichmentApi } from './fixtures/api-configs.js'
import { RestApiVersionConflictError } from '../index.js'
import { assertWriteFailure, causesOf } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { mapRestApiErrorToHttp } from '../plugins/core/connectors/lib/transport-http-helpers.js'

async function failureOf (call) {
  let failure
  await assert.rejects(call, error => { failure = error; return true })
  return failure
}

describe(`Version conflict visibility (${storageMode.mode})`, () => {
  let fixture, item
  const successfulWrites = []
  const commits = []
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createSchemaEnrichmentApi,
      tables: { items: 'schema_enrichment_items' },
      apiOptions: {
        hooks: {
          afterDataCall: { functionName: 'observe-version-success', handler: ({ context }) => { successfulWrites.push(context.method) } },
          afterCommit: { functionName: 'observe-version-commit', handler: ({ context }) => { commits.push(context.method) } },
          // A write whose context asks for it loses its row just before the version update, as a concurrent delete would.
          beforeDataCall: {
            functionName: 'vanish-versioned-row',
            handler: async ({ context }) => {
              if (!context.vanish) return
              const removed = fixture.storage === 'anyapi'
                ? context.transaction('any_records').where({ tenant_id: fixture.api.anyapi.tenantId, resource: 'items', logical_id: String(context.id) }).delete()
                : context.transaction('schema_enrichment_items').where('id', context.id).delete()
              assert.equal(await removed, 1, 'the hook removed the row')
            }
          }
        },
        fields: { revision: { type: 'string', required: true }, parentId: { type: 'id', belongsTo: 'items', as: 'parent', nullable: true } },
        resourceOptions: { versionField: 'revision', rowPolicy: 'visible', relationships: { children: { type: 'hasMany', target: 'items', foreignKey: 'parentId' } } },
        rowPolicyOptions: {
          policies: {
            visible: ({ context, query, column, value }) => {
              if (context.hide === true) return false
              if (context.allowedName !== undefined) query.where(column('name'), value('name', context.allowedName))
              return true
            }
          }
        }
      }
    })
  })
  beforeEach(async () => {
    await fixture.reset()
    item = await fixture.seed('items', { name: 'Original' })
    successfulWrites.length = 0
    commits.length = 0
  })
  after(async () => { await fixture?.close() })

  it('runs the observed success and commit hooks for an accepted conditional write', async () => {
    await fixture.api.resources.items.patch({ id: item.id, expectedVersion: item.attributes.revision, format: 'plain', data: { name: 'Accepted' } })
    assert.deepEqual(successfulWrites, ['patch'])
    assert.deepEqual(commits, ['patch'])
  })

  for (const method of ['patch', 'put', 'delete', 'postRelationship', 'patchRelationship', 'deleteRelationship']) {
    const change = (id, expectedVersion, context = {}) => fixture.api.resources.items[method]({
      id,
      expectedVersion,
      format: 'jsonapi',
      ...(method.endsWith('Relationship') ? { relationshipName: 'children', relationshipData: [] } : method === 'delete' ? {} : { document: { data: { type: 'items', attributes: { name: 'Changed' } } } })
    }, context)

    it(`identifies a visible ${method} version conflict without exposing revision values`, async () => {
      const error = await failureOf(change(item.id, 'stale-token'))
      assert.deepEqual(successfulWrites, [])
      assert.deepEqual(commits, [])
      assert.equal(error.code, 'REST_API_VERSION_CONFLICT')
      assertWriteFailure(error, { type: RestApiVersionConflictError, outcome: 'rolledBack' })
      const http = mapRestApiErrorToHttp(error)
      assert.equal(http.status, 409)
      assert.equal(http.body.errors[0].code, 'REST_API_VERSION_CONFLICT')
      // What changed, and what to do: read the record again for its current version.
      assert.equal(http.body.errors[0].detail, `items '${item.id}' changed since the version this write expected; read it again and retry with its current version`)
      assert.ok(!JSON.stringify(http).includes(item.attributes.revision))
      assert.ok(!JSON.stringify(http).includes('stale-token'))
      const stored = (await fixture.api.resources.items.get({ id: item.id, format: 'jsonapi' })).data
      assert.equal(stored.attributes.revision, item.attributes.revision)
      assert.equal(stored.attributes.name, 'Original')
    })

    it(`answers not found, not a version conflict, when the ${method} row is deleted before its unconditional write`, async () => {
      const error = await failureOf(change(item.id, undefined, { vanish: true }))
      const failure = causesOf(error).find(reason => reason.code === 'REST_API_RESOURCE')
      assert.deepEqual([failure.code, failure.subtype, failure.message, failure.details.resourceType, String(failure.details.resourceId)],
        ['REST_API_RESOURCE', 'not_found', `items '${item.id}' not found`, 'items', String(item.id)])
      assert.deepEqual([successfulWrites, commits], [[], []])
      assert.equal(await fixture.count('items'), 1, 'the deleted row came back with the rollback')
    })

    it(`does not distinguish a policy-hidden ${method} target from the same missing target`, async () => {
      const hidden = await failureOf(change(item.id, item.attributes.revision, { hide: true }))
      await fixture.api.resources.items.delete({ id: item.id })
      const missing = await failureOf(change(item.id, item.attributes.revision, { hide: true }))
      assert.equal(hidden.subtype, 'not_found')
      assert.equal(missing.subtype, 'not_found')
      assert.deepEqual(mapRestApiErrorToHttp(hidden), mapRestApiErrorToHttp(missing))
      assert.equal(await fixture.count('items'), 0)
    })

    it(`applies SQL row policy before accepting or disclosing a ${method} revision`, async () => {
      const before = await fixture.api.resources.items.get({ id: item.id })
      const context = { allowedName: 'Someone else' }
      const current = await failureOf(change(item.id, item.attributes.revision, context))
      const stale = await failureOf(change(item.id, 'stale-token', context))
      for (const error of [current, stale]) {
        assert.equal(error.code, 'REST_API_RESOURCE')
        assert.equal(error.subtype, 'not_found')
      }
      assert.deepEqual(mapRestApiErrorToHttp(current), mapRestApiErrorToHttp(stale))
      assert.deepEqual(await fixture.api.resources.items.get({ id: item.id }), before)
      await fixture.api.resources.items.delete({ id: item.id })
      const missing = await failureOf(change(item.id, item.attributes.revision, context))
      assert.deepEqual(mapRestApiErrorToHttp(current), mapRestApiErrorToHttp(missing))
    })
  }
})
