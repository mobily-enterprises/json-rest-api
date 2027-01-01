import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase, useRefusalDatabase } from './helpers/test-database.js'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createMisconfiguredRelationshipApi, createReverseRelationshipApi, registerResourceDeclarations, seedReverseRelationshipRecord, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { causesOf, countRecords, refusalOf } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { RestApiConfigurationError, RestApiResourceError } from '../lib/rest-api-errors.js'
import { connectorClient, createConnectorApp } from './helpers/http.js'
import { holdManagedTransaction } from './helpers/transaction-completion.js'

for (const childIdProperty of ['id', 'key']) {
  describe(`Reverse relationship writes, child ID ${childIdProperty} (${storageMode.mode})`, () => {
    let fixture
    let knex
    let api
    let parent
    let otherParent
    let owned
    let foreign
    let free
    const childWrites = []
    const seed = (type, name, relationships) => seedReverseRelationshipRecord(api, type, name, relationships)
    const identifier = (record) => ({ type: record.type, id: record.id })
    const relationship = (record) => ({ data: record ? identifier(record) : null })
    const linkage = async (record = parent, name = 'children', transaction) => (await api.resources[record.type].getRelationship({
      id: record.id, relationshipName: name, transaction
    })).data
    const children = async () => (await linkage()).map(record => record.id).sort()
    const mutate = (method, records, options = {}, context = {}) => api.resources.parents[method]({
      id: parent.id, relationshipName: 'children', relationshipData: records.map(identifier), ...options
    }, context)

    before(async () => {
      fixture = await createConformanceFixture({
        createApi: createReverseRelationshipApi,
        apiOptions: { childIdProperty },
        tables: Object.fromEntries(['children', 'profiles', 'requiredChildren', 'comments', 'parents', 'others'].map(name => [name, `reverse_${name}`]))
      })
      knex = fixture.knex
      api = fixture.api
      await api.customize({
        hooks: {
          checkPermissions: {
            functionName: 'deny-selected-child-write',
            handler: ({ context, scopeName }) => {
              const request = context.originalContext
              if (scopeName === 'children' && context.method === 'patch' && request?.denyChildId !== undefined && request.denyChildId === request.id) {
                throw new RestApiResourceError('Child write denied', { subtype: 'forbidden' })
              }
            }
          },
          afterDataCallPatch: {
            functionName: 'observe-child-membership-write',
            handler: ({ context, scopeName }) => {
              if (scopeName === 'children') childWrites.push({ id: context.id, transaction: context.transaction, marker: context.marker })
            }
          }
        }
      })
    })
    after(async () => { await fixture?.close() })
    // The fixed parents and children go straight to storage, no test asserts how they were written.
    // Their IDs start at 1001 so that records the tests create through the API, which take generated
    // IDs from 1, never collide with them.
    const store = async (type, rows) => {
      await seedStorageAdapterRecords(knex, api.resources[type].vars.schemaInfo, rows)
      return rows.map(({ id }) => ({ type, id }))
    }
    beforeEach(async () => {
      await fixture.reset()
      ;[parent, otherParent] = await store('parents', [{ id: '1001', name: 'Parent' }, { id: '1002', name: 'Other parent' }])
      const stored = await store('children', [
        ...[0, 1, 2, 3].map(index => ({ id: String(1001 + index), name: `Owned ${index}`, parentId: parent.id })),
        { id: '1005', name: 'Foreign', parentId: otherParent.id },
        { id: '1006', name: 'Free', parentId: null }
      ])
      owned = stored.slice(0, 4)
      foreign = stored[4]
      free = stored[5]
      childWrites.length = 0
    })

    it('adds members once and preserves existing members', async () => {
      assert.equal(await mutate('postRelationship', [free, free, owned[0]], {}, { marker: 'caller' }), undefined)
      assert.deepEqual(await children(), [...owned, free].map(record => record.id).sort())
      assert.deepEqual(childWrites.map(record => record.id), [free.id])
      assert.equal(childWrites[0].marker, 'caller')
      await mutate('postRelationship', [free])
      assert.equal(childWrites.length, 1)
    })

    it('removes members idempotently without detaching another parent or deleting a child', async () => {
      const missing = { type: 'children', id: '99999' }
      assert.equal(await mutate('deleteRelationship', [owned[0], owned[0], foreign, free, missing]), undefined)
      assert.deepEqual(await children(), owned.slice(1).map(record => record.id).sort())
      assert.deepEqual(await linkage(otherParent), [identifier(foreign)])
      assert.equal((await api.resources.children.get({ id: owned[0].id })).data.relationships.parent.data, null)
      await mutate('deleteRelationship', [owned[0], missing])
      assert.deepEqual(childWrites.map(record => record.id), [owned[0].id])
    })

    it('replaces the whole collection beyond query limits and clears it explicitly', async () => {
      assert.equal(await mutate('patchRelationship', [owned[1], free, free]), undefined)
      assert.deepEqual(await children(), [owned[1].id, free.id].sort())
      await mutate('patchRelationship', [])
      assert.deepEqual(await children(), [])
      assert.deepEqual(await linkage(otherParent), [identifier(foreign)])
    })

    for (const method of ['postRelationship', 'patchRelationship', 'deleteRelationship']) {
      it(`${method} rejects the wrong target type even when its ID exists as a child`, async () => {
        await assert.rejects(mutate(method, [{ type: 'parents', id: owned[0].id }]), { code: 'REST_API_VALIDATION' })
        assert.deepEqual(await children(), owned.map(record => record.id).sort())
      })

      it(`${method} rolls back earlier child changes if a later child rejects the write`, async () => {
        const selected = method === 'postRelationship' ? [free, foreign] : [owned[0], owned[1]]
        const denied = method === 'patchRelationship' ? owned[3] : selected[1]
        await assert.rejects(mutate(method, selected, {}, { denyChildId: denied.id }), { code: 'REST_API_RESOURCE', subtype: 'forbidden' })
        assert.deepEqual(await children(), owned.map(record => record.id).sort())
        assert.deepEqual(await linkage(otherParent), [identifier(foreign)])
        assert.equal((await api.resources.children.get({ id: free.id })).data.relationships.parent.data, null)
      })
    }

    it('keeps a borrowed transaction open and rolls back membership with the caller', async () => {
      const unit = await holdManagedTransaction(api)
      const transaction = unit.transaction
      try {
        await mutate('patchRelationship', [free], { transaction })
        assert.deepEqual(await linkage(parent, 'children', transaction), [identifier(free)])
        assert.equal(transaction.isCompleted(), false)
        assert.ok(childWrites.every(record => record.transaction === transaction))
      } finally { await unit.rollback() }
      assert.deepEqual(await children(), owned.map(record => record.id).sort())
    })

    it('rolls back replacement if a requested child does not exist', async () => {
      await assert.rejects(mutate('patchRelationship', [free, { type: 'children', id: '99999' }]), {
        code: 'REST_API_RESOURCE', subtype: 'not_found'
      })
      assert.deepEqual(await children(), owned.map(record => record.id).sort())
    })

    it('updates reverse relationships in resource POST, PATCH and PUT payloads', async () => {
      const created = (await api.resources.parents.post({
        document: { data: { type: 'parents', attributes: { name: 'Created' }, relationships: { children: { data: [identifier(free)] } } } }
      })).data
      assert.deepEqual(await linkage(created), [identifier(free)])
      await api.resources.parents.patch({
        id: created.id,
        document: {
          data: { type: 'parents', relationships: { children: { data: [identifier(foreign)] } } }
        }
      })
      assert.deepEqual(await linkage(created), [identifier(foreign)])
      await api.resources.parents.put({
        id: created.id,
        document: {
          data: { type: 'parents', attributes: { name: 'Replaced' }, relationships: { children: { data: [identifier(free)] } } }
        }
      })
      assert.deepEqual(await linkage(created), [identifier(free)])
      await api.resources.parents.put({
        id: created.id,
        document: {
          data: { type: 'parents', attributes: { name: 'Cleared' }, relationships: {} }
        }
      })
      assert.deepEqual(await linkage(created), [])
    })

    it('keeps reverse relationships when a PUT has no relationships object', async () => {
      await api.resources.parents.put({ id: parent.id, document: { data: { type: 'parents', attributes: { name: 'Renamed' } } } })
      assert.deepEqual(await children(), owned.map(record => record.id).sort())
    })

    it('creates reverse linkage through PUT creation and plain PATCH input', async () => {
      const created = (await api.resources.parents.put({
        id: '999',
        document: {
          data: { type: 'parents', attributes: { name: 'PUT created' }, relationships: { children: { data: [identifier(free)] } } }
        }
      })).data
      assert.deepEqual(await linkage(created), [identifier(free)])
      await api.resources.parents.patch({ id: parent.id, data: { children: [free.id] }, format: 'plain' })
      assert.deepEqual(await children(), [free.id])
      assert.deepEqual(await linkage(created), [])
    })

    it('rolls back the parent create or attribute update when a reverse child write fails', async () => {
      const document = { data: { type: 'parents', attributes: { name: 'Must roll back' }, relationships: { children: { data: [identifier(free)] } } } }
      await assert.rejects(api.resources.parents.post({ document }, { denyChildId: free.id }), { code: 'REST_API_RESOURCE', subtype: 'forbidden' })
      assert.equal(await countRecords(knex, 'reverse_parents'), 2)
      await assert.rejects(api.resources.parents.patch({ id: parent.id, document }, { denyChildId: free.id }), { code: 'REST_API_RESOURCE', subtype: 'forbidden' })
      assert.deepEqual(await children(), owned.map(record => record.id).sort())
      assert.equal((await api.resources.parents.get({ id: parent.id })).data.attributes.name, 'Parent')
    })

    it('leaves a failed borrowed transaction for its owner to roll back', async () => {
      const unit = await holdManagedTransaction(api)
      const transaction = unit.transaction
      try {
        await assert.rejects(mutate('deleteRelationship', [owned[0], owned[1]], { transaction }, { denyChildId: owned[1].id }), {
          code: 'REST_API_RESOURCE', subtype: 'forbidden'
        })
        assert.equal(transaction.isCompleted(), false)
        assert.deepEqual((await linkage(parent, 'children', transaction)).map(record => record.id).sort(), owned.slice(1).map(record => record.id).sort())
      } finally { await unit.rollback() }
      assert.deepEqual(await children(), owned.map(record => record.id).sort())
    })

    it('replaces and clears a hasOne relationship without violating uniqueness', async () => {
      const original = await seed('profiles', 'Original', { parent: relationship(parent) })
      const next = await seed('profiles', 'Next', { parent: relationship(otherParent) })
      await api.resources.parents.patchRelationship({ id: parent.id, relationshipName: 'profile', relationshipData: identifier(next) })
      assert.deepEqual(await linkage(parent, 'profile'), identifier(next))
      assert.equal((await api.resources.parents.getRelated({ id: parent.id, relationshipName: 'profile' })).data.id, next.id)
      assert.equal(await linkage(otherParent, 'profile'), null)
      assert.equal((await api.resources.profiles.get({ id: original.id })).data.relationships.parent.data, null)
      await api.resources.parents.patchRelationship({ id: parent.id, relationshipName: 'profile', relationshipData: null })
      assert.equal(await linkage(parent, 'profile'), null)
    })

    it('reads, replaces and clears the belongsTo side of the same relationship', async () => {
      await api.resources.children.patchRelationship({ id: owned[0].id, relationshipName: 'parent', relationshipData: identifier(otherParent) })
      assert.deepEqual(await linkage(owned[0], 'parent'), identifier(otherParent))
      assert.equal((await api.resources.children.getRelated({ id: owned[0].id, relationshipName: 'parent' })).data.id, otherParent.id)
      await api.resources.children.patchRelationship({ id: owned[0].id, relationshipName: 'parent', relationshipData: null })
      assert.equal(await linkage(owned[0], 'parent'), null)
      assert.equal(await api.resources.children.getRelated({ id: owned[0].id, relationshipName: 'parent', format: 'plain' }), null)
    })

    it('reads both polymorphic target types and empty polymorphic linkage', async () => {
      const comment = await seed('comments', 'Polymorphic child', { subject: relationship(parent) })
      const other = await seed('others', 'Other target')
      const related = await api.resources.comments.getRelated({
        id: comment.id, relationshipName: 'subject', queryParams: { fields: { parents: 'name' } }
      })
      assert.equal(related.data.id, parent.id)
      assert.equal(related.data.type, 'parents')
      await api.resources.comments.patchRelationship({ id: comment.id, relationshipName: 'subject', relationshipData: identifier(other) })
      assert.deepEqual(await linkage(comment, 'subject'), identifier(other))
      const plain = await api.resources.comments.getRelated({ id: comment.id, relationshipName: 'subject', format: 'plain' })
      assert.equal(plain.id, other.id)
      assert.equal(plain.name, 'Other target')
      await api.resources.comments.patchRelationship({ id: comment.id, relationshipName: 'subject', relationshipData: null })
      assert.equal(await linkage(comment, 'subject'), null)
      assert.equal((await api.resources.comments.getRelated({ id: comment.id, relationshipName: 'subject' })).data, null)
    })

    it('refuses a PUT that omits a stored belongs-to, polymorphic or not, and keeps the link', async () => {
      const comment = await seed('comments', 'Linked comment', { subject: relationship(parent) })
      const omitted = (name, field) => error => {
        assert.equal(error.code, 'REST_API_VALIDATION')
        assert.deepEqual(error.details.fields, [`data.relationships.${name}.data${field}`])
        return true
      }
      for (const relationships of [undefined, {}]) {
        const put = record => api.resources[record.type].put({
          id: record.id, document: { data: { type: record.type, attributes: { name: 'Replaced' }, ...(relationships ? { relationships } : {}) } }
        })
        await assert.rejects(put(comment), omitted('subject', ''), `relationships ${JSON.stringify(relationships)}`)
        await assert.rejects(put(owned[0]), omitted('parent', '.id'), `relationships ${JSON.stringify(relationships)}`)
      }
      assert.deepEqual(await linkage(comment, 'subject'), identifier(parent))
      assert.deepEqual(await linkage(owned[0], 'parent'), identifier(parent))
      await api.resources.comments.put({ id: comment.id, document: { data: { type: 'comments', attributes: { name: 'Unlinked' }, relationships: { subject: { data: null } } } } })
      assert.equal(await linkage(comment, 'subject'), null)
    })

    it('updates polymorphic members using both parent type and ID', async () => {
      const other = await seed('others', 'Other type')
      const comment = await seed('comments', 'Owned comment', { subject: relationship(parent) })
      const unrelated = await seed('comments', 'Other type comment', { subject: relationship(other) })
      const next = await seed('comments', 'Free comment')
      await api.resources.parents.postRelationship({ id: parent.id, relationshipName: 'comments', relationshipData: [identifier(next)] })
      await api.resources.parents.deleteRelationship({ id: parent.id, relationshipName: 'comments', relationshipData: [identifier(unrelated)] })
      assert.deepEqual((await linkage(parent, 'comments')).map(record => record.id).sort(), [comment.id, next.id].sort())
      assert.deepEqual((await api.resources.comments.get({ id: unrelated.id })).data.relationships.subject.data, identifier(other))
      await api.resources.parents.patchRelationship({ id: parent.id, relationshipName: 'comments', relationshipData: [identifier(next)] })
      assert.deepEqual(await linkage(parent, 'comments'), [identifier(next)])
      assert.equal((await api.resources.comments.get({ id: comment.id })).data.relationships.subject.data, null)
    })

    it('rejects clearing a required child relationship without changing membership', async () => {
      const child = await seed('requiredChildren', 'Required', { parent: relationship(parent) })
      await assert.rejects(api.resources.parents.patchRelationship({ id: parent.id, relationshipName: 'requiredChildren', relationshipData: [] }), {
        code: 'REST_API_VALIDATION'
      })
      assert.deepEqual(await linkage(parent, 'requiredChildren'), [identifier(child)])
    })
  })
}

describe(`Relationships a call cannot follow (${storageMode.mode})`, () => {
  let database
  let api
  let http
  const records = {}
  before(async () => {
    database = await createTestDatabase()
    api = await createMisconfiguredRelationshipApi(database.knex, { connector: 'express' })
    const app = await createConnectorApp('express')
    api.http.express.mount(app.app)
    http = connectorClient(app.app, 'express')
    // A full answer would read the misconfigured relationships back.
    for (const type of Object.keys(api.resources)) {
      records[type] = (await api.resources[type].post({ document: { data: { type, attributes: { name: type } } }, returning: 'minimal' })).data
    }
  })
  after(async () => {
    try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
  })

  const refused = (subtype, message) => error => {
    const failure = refusalOf(error, RestApiConfigurationError)
    assert.ok(failure, `expected a RestApiConfigurationError, got ${error?.name}: ${error?.message}`)
    assert.ok(failure instanceof RestApiResourceError)
    assert.equal(failure.code, 'REST_API_CONFIGURATION')
    assert.equal(failure.subtype, subtype)
    assert.equal(failure.message, message)
    return true
  }
  // The server's declaration is at fault, so HTTP answers 500 with the code, never a 400 or 422 the client cannot fix.
  const answersConfiguration = async (method, url, body, detail) => {
    const response = await http.send(method, url, { body, headers: { accept: 'application/vnd.api+json', 'content-type': 'application/vnd.api+json' } })
    assert.equal(response.status, 500, JSON.stringify(response.body))
    assert.deepEqual(response.body.errors.map(({ status, code, title, detail }) => ({ status, code, title, detail })),
      [{ status: '500', code: 'REST_API_CONFIGURATION', title: 'Server Configuration Error', detail }])
  }

  it('names a related type that was never registered, on reads and writes, in JS and over HTTP', async () => {
    const ghost = "Relationship 'mis_haunted.ghost' names 'mis_ghosts' as its belongsTo, but no resource 'mis_ghosts' is registered. Add resource 'mis_ghosts' or correct belongsTo."
    const ghosts = "Relationship 'mis_haunted.ghosts' names 'mis_ghosts' as its target, but no resource 'mis_ghosts' is registered. Add resource 'mis_ghosts' or correct target."
    await assert.rejects(api.resources.mis_haunted.getRelated({ id: records.mis_haunted.id, relationshipName: 'ghost' }), refused('related_type_not_found', ghost))
    await assert.rejects(api.resources.mis_haunted.postRelationship({ id: records.mis_haunted.id, relationshipName: 'ghosts', relationshipData: [{ type: 'mis_ghosts', id: '1' }] }),
      refused('related_type_not_found', ghosts))
    await assert.rejects(api.resources.mis_haunted.deleteRelationship({ id: records.mis_haunted.id, relationshipName: 'ghosts', relationshipData: [{ type: 'mis_ghosts', id: '1' }] }),
      refused('related_type_not_found', ghosts))
    for (const [name, message] of [['ghost', ghost], ['ghosts', ghosts]]) {
      await assert.rejects(api.resources.mis_haunted.get({ id: records.mis_haunted.id, queryParams: { include: [name] } }), refused('related_type_not_found', message), `include ${name}`)
    }
    await answersConfiguration('GET', `/api/mis_haunted/${records.mis_haunted.id}/ghost`, undefined, ghost)
    await answersConfiguration('POST', `/api/mis_haunted/${records.mis_haunted.id}/relationships/ghosts`, { data: [{ type: 'mis_ghosts', id: '1' }] }, ghosts)
    await answersConfiguration('GET', `/api/mis_haunted/${records.mis_haunted.id}?include=ghosts`, undefined, ghosts)
    // A relationship the resource does not declare stays the caller's refusal.
    // On a polymorphic path the other target type declares writer too, so the path is valid; a comment on a video
    // still reaches the relationship whose target was never registered.
    const onVideo = (await api.resources.mis_comments.post({
      document: { data: { type: 'mis_comments', attributes: { name: 'on a video' }, relationships: { subject: { data: { type: 'mis_videos', id: records.mis_videos.id } } } } },
      returning: 'minimal'
    })).data
    const writer = "Relationship 'mis_videos.writer' names 'mis_ghosts' as its belongsTo, but no resource 'mis_ghosts' is registered. Add resource 'mis_ghosts' or correct belongsTo."
    await assert.rejects(api.resources.mis_comments.get({ id: onVideo.id, queryParams: { include: ['subject.writer'] } }), refused('related_type_not_found', writer))
    await answersConfiguration('GET', `/api/mis_comments/${onVideo.id}?include=subject.writer`, undefined, writer)
    await assert.rejects(api.resources.mis_haunted.get({ id: records.mis_haunted.id, queryParams: { include: ['phantoms'] } }),
      { code: 'REST_API_INCLUDE_INVALID', message: "Unsupported include path 'phantoms' requested for 'mis_haunted'" })
  })

  it('names a many-to-many pivot that was never registered, the same on every path', storageMode.only('knex', 'AnyAPI keeps many-to-many links itself and needs no pivot resource'), async () => {
    const pivot = refused('missing_pivot_resource', "Relationship 'mis_grouped.members' names 'mis_memberships' as its through, but no resource 'mis_memberships' is registered. Add resource 'mis_memberships' or correct through.")
    const id = records.mis_grouped.id
    const members = [{ type: 'mis_children', id: records.mis_children.id }]
    await assert.rejects(api.resources.mis_grouped.post({
      document: { data: { type: 'mis_grouped', attributes: { name: 'Another' }, relationships: { members: { data: members } } } }, returning: 'minimal'
    }), pivot, 'post')
    for (const method of ['postRelationship', 'patchRelationship', 'deleteRelationship']) {
      await assert.rejects(api.resources.mis_grouped[method]({ id, relationshipName: 'members', relationshipData: members }), pivot, method)
    }
    await assert.rejects(api.resources.mis_grouped.get({ id, queryParams: { include: ['members'] } }), pivot, 'include')
    await assert.rejects(api.resources.mis_grouped.get({ id }), pivot, 'default linkage')
    assert.equal(await countRecords(database.knex, 'mis_grouped'), 1, 'the refused post rolled back')
    await answersConfiguration('POST', '/api/mis_grouped', { data: { type: 'mis_grouped', attributes: { name: 'Another' }, relationships: { members: { data: members } } } },
      "Relationship 'mis_grouped.members' names 'mis_memberships' as its through, but no resource 'mis_memberships' is registered. Add resource 'mis_memberships' or correct through.")
  })

  it('names a many-to-many target that was never registered, the same on every path', storageMode.only('anyapi', 'table storage refuses the unregistered pivot first'), async () => {
    const message = "Relationship 'mis_tagged.ghostTags' names 'mis_ghosts' as its target, but no resource 'mis_ghosts' is registered. Add resource 'mis_ghosts' or correct target."
    const id = records.mis_tagged.id
    const tags = [{ type: 'mis_ghosts', id: '1' }]
    const relationship = { id, relationshipName: 'ghostTags' }
    const calls = {
      'default linkage': () => api.resources.mis_tagged.get({ id }),
      include: () => api.resources.mis_tagged.get({ id, queryParams: { include: ['ghostTags'] } }),
      getRelationship: () => api.resources.mis_tagged.getRelationship(relationship),
      getRelated: () => api.resources.mis_tagged.getRelated(relationship),
      postRelationship: () => api.resources.mis_tagged.postRelationship({ ...relationship, relationshipData: tags }),
      patchRelationship: () => api.resources.mis_tagged.patchRelationship({ ...relationship, relationshipData: tags }),
      deleteRelationship: () => api.resources.mis_tagged.deleteRelationship({ ...relationship, relationshipData: tags }),
      listMany: () => api.anyapi.links.listMany({ context: { id }, scopeName: 'mis_tagged', relName: 'ghostTags' }),
      fetchManyToManyRows: () => api.anyapi.links.fetchManyToManyRows({ context: {}, scopeName: 'mis_tagged', relName: 'ghostTags', parentIds: [id] })
    }
    const answers = []
    for (const [path, call] of Object.entries(calls)) {
      try {
        await call()
        answers.push([path, 'answered'])
      } catch (error) {
        const failure = refusalOf(error, RestApiConfigurationError)
        answers.push([path, failure ? `${failure.code} ${failure.subtype}: ${failure.message}` : `${error?.name}: ${error?.message}`])
      }
    }
    assert.deepEqual(answers, Object.keys(calls).map(path => [path, `REST_API_CONFIGURATION related_type_not_found: ${message}`]))
    await answersConfiguration('GET', `/api/mis_tagged/${id}/relationships/ghostTags`, undefined, message)
  })

  it('links a child whose foreign key has no belongsTo back to the parent through the attribute', async () => {
    const note = records.mis_notes
    const parent = records.mis_parents
    const stored = async () => (await api.resources.mis_notes.get({ id: note.id })).data.attributes.parentId
    await api.resources.mis_parents.postRelationship({ id: parent.id, relationshipName: 'notes', relationshipData: [{ type: 'mis_notes', id: note.id }] })
    assert.equal(String(await stored()), String(parent.id))
    await api.resources.mis_parents.deleteRelationship({ id: parent.id, relationshipName: 'notes', relationshipData: [{ type: 'mis_notes', id: note.id }] })
    assert.equal(await stored(), null)
  })
})

describe(`Relationship declarations checked once both resources are registered (${storageMode.mode})`, () => {
  // Every API here registers declarations only, so they share one database.
  const database = useRefusalDatabase()
  const both = (first, second) => [[first, second], [second, first]]
  const children = ['children', { schema: { parentId: { type: 'id', belongsTo: 'parents', as: 'parent', nullable: true } } }]
  const posts = relationship => ['posts', { relationships: { comments: relationship } }]
  const comments = types => ['comments', {
    schema: { subjectType: { type: 'string', nullable: true }, subjectId: { type: 'id', nullable: true } },
    relationships: { subject: { belongsToPolymorphic: { types, typeField: 'subjectType', idField: 'subjectId' } } }
  }]
  const refusedAs = (option, message) => error => {
    const failure = refusalOf(error, RestApiConfigurationError)
    assert.ok(failure, `expected a RestApiConfigurationError, got ${error?.name}: ${error?.message}`)
    assert.equal(failure.message, message)
    assert.equal(failure.details.option, option)
    return true
  }
  const cases = [
    ['a via naming a plain belongsTo', both(['parents', { relationships: { kids: { type: 'hasMany', target: 'children', via: 'parent' } } }], children),
      refusedAs('via', "Relationship 'parents.kids' has via 'parent', but 'children' has no belongsToPolymorphic relationship 'parent' (it has: none). Name one of them in via, or declare 'parent' in the relationships of 'children'.")],
    // The polymorphic child lists registered types, so a third resource lets it register first.
    ['a via naming another polymorphic relationship', both(posts({ type: 'hasMany', target: 'comments', via: 'commentable' }), comments(['others'])).map(order => [['others', {}], ...order]),
      refusedAs('via', "Relationship 'posts.comments' has via 'commentable', but 'comments' has no belongsToPolymorphic relationship 'commentable' (it has: subject). Name one of them in via, or declare 'commentable' in the relationships of 'comments'.")],
    ['a foreign key the target does not have', both(['parents', { relationships: { kids: { type: 'hasMany', target: 'children', foreignKey: 'missingId' } } }], children),
      refusedAs('foreignKey', "Relationship 'parents.kids' has foreignKey 'missingId', but 'children' has no field 'missingId'. Declare 'missingId' on 'children' (belongsTo: 'parents') or correct foreignKey.")],
    ['a pivot without the other key', both(
      ['parents', { relationships: { kids: { type: 'manyToMany', target: 'parents', through: 'links', foreignKey: 'parentId', otherKey: 'kidId' } } }],
      ['links', { schema: { parentId: { type: 'id', belongsTo: 'parents', as: 'parent' } } }]),
    refusedAs('otherKey', "Relationship 'parents.kids' goes through 'links', but 'links' has no field 'kidId' (its otherKey). Declare 'kidId' on 'links' or correct otherKey.")]
  ]
  for (const [label, orders, refusal] of cases) {
    for (const order of orders) {
      it(`refuses ${label} when ${order.at(-1)[0]} registers after ${order.at(-2)[0]}`, async () => {
        await assert.rejects(registerResourceDeclarations(database.knex, order), refusal)
      })
    }
  }

  it('refuses a via whose polymorphic relationship does not list the parent', async () => {
    await assert.rejects(registerResourceDeclarations(database.knex, [['others', {}], comments(['others']), posts({ type: 'hasMany', target: 'comments', via: 'subject' })]),
      refusedAs('via', "Relationship 'posts.comments' has via 'subject', but 'comments.subject' does not list 'posts' in its types (others). Add 'posts' to its types or correct via."))
  })

  it('registers correct declarations in either order', async () => {
    for (const order of [
      ...both(['parents', { relationships: { kids: { type: 'hasMany', target: 'children', foreignKey: 'parentId' } } }], children),
      ...both(['parents', { relationships: { kids: { type: 'manyToMany', target: 'parents', through: 'links', foreignKey: 'parentId', otherKey: 'kidId' } } }],
        ['links', { schema: { parentId: { type: 'id', belongsTo: 'parents', as: 'parent' }, kidId: { type: 'id', belongsTo: 'parents', as: 'kid' } } }])
    ]) {
      const api = await registerResourceDeclarations(database.knex, order)
      assert.deepEqual(Object.keys(api.resources).sort(), order.map(([name]) => name).sort())
    }
    // A polymorphic child lists registered types, so it registers after the parent naming it in via.
    const api = await registerResourceDeclarations(database.knex, [posts({ type: 'hasMany', target: 'comments', via: 'subject' }), comments(['posts'])])
    assert.deepEqual(Object.keys(api.resources).sort(), ['comments', 'posts'])
  })
})

describe(`Plain relationship input refusals (${storageMode.mode})`, () => {
  let database
  let api
  before(async () => {
    database = await createTestDatabase()
    api = await createReverseRelationshipApi(database.knex)
  })
  after(async () => {
    try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
  })

  const refused = (field, rule, message) => error => {
    const failure = causesOf(error).find(reason => reason?.code === 'REST_API_VALIDATION')
    assert.ok(failure, `${error?.name}: ${error?.message}`)
    assert.equal(failure.message, message)
    assert.deepEqual(failure.details.violations.map(violation => [violation.field, violation.rule]), [[field, rule]])
    return true
  }

  it('refuses a physical foreign key in plain input and names the relationship to use', async () => {
    const parent = await seedReverseRelationshipRecord(api, 'parents', 'Parent')
    await assert.rejects(api.resources.children.post({ data: { name: 'Child', parentId: parent.id } }),
      refused('data.attributes.parentId', 'foreign_key_in_attributes', "Foreign key field 'parentId' cannot be set directly. Use the relationship name 'parent' instead: { parent: <id> }"))
    assert.equal(await countRecords(database.knex, 'reverse_children'), 0)
    const child = await api.resources.children.post({ data: { name: 'Child', parent: parent.id }, format: 'plain', returning: 'full' })
    assert.equal(String(child.parent.id), String(parent.id))
  })

  it('refuses a polymorphic value that is not { id, _type } or null', async () => {
    const parent = await seedReverseRelationshipRecord(api, 'parents', 'Subject')
    for (const subject of [parent.id, { id: parent.id }, { _type: 'parents' }, [{ id: parent.id, _type: 'parents' }]]) {
      await assert.rejects(api.resources.comments.post({ data: { name: 'Comment', subject } }),
        refused('subject', 'polymorphic_format', "Invalid format for polymorphic relationship 'subject'. Expected { id: 'value', _type: 'type' } or null"), JSON.stringify(subject))
    }
    assert.equal(await countRecords(database.knex, 'reverse_comments'), 0)
    const comment = await api.resources.comments.post({ data: { name: 'Comment', subject: { id: parent.id, _type: 'parents' } }, returning: 'full' })
    assert.deepEqual(comment.data.relationships.subject.data, { type: 'parents', id: String(parent.id) })
  })
})
