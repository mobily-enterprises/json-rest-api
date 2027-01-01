import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createIdConformanceApi, createQueryConformanceApi, createSchemaEnrichmentApi } from './fixtures/api-configs.js'
import { databaseClient } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { createPivotRecords, updateManyToManyRelationship } from '../plugins/core/lib/writing/many-to-many-manipulations.js'
import { causesOf } from './helpers/test-utils.js'

describe(`Inverse resource revisions (${storageMode.mode})`, () => {
  let fixture, first, second
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createQueryConformanceApi,
      tables: { items: 'conformance_items', groups: 'conformance_groups', memberships: 'conformance_memberships' },
      apiOptions: {
        groupOptions: {
          schema: { id: { type: 'id' }, name: { type: 'string', required: true, indexed: true }, revision: { type: 'string', required: true } },
          versionField: 'revision'
        }
      }
    })
    // A delete whose context asks for it loses its row first, as a concurrent delete would.
    await fixture.api.customize({
      hooks: {
        beforeDataCallDelete: {
          functionName: 'inverse-revisions-vanish',
          handler: async ({ context }) => {
            if (!context.vanish) return
            const removed = fixture.storage === 'anyapi'
              ? context.transaction('any_records').where({ tenant_id: fixture.api.anyapi.tenantId, resource: 'items', logical_id: String(context.id) }).delete()
              : context.transaction('conformance_items').where('id', context.id).delete()
            assert.equal(await removed, 1, 'the hook removed the row')
          }
        }
      }
    })
  })
  beforeEach(async () => {
    await fixture.reset()
    first = await fixture.seed('groups', { name: 'First' })
    second = await fixture.seed('groups', { name: 'Second' })
  })
  after(async () => { await fixture?.close() })
  const revision = async group => (await fixture.api.resources.groups.get({ id: group.id, format: 'plain' })).revision
  const link = group => ({ group: { data: { type: 'groups', id: group.id } } })

  it('invalidates a parent after child creation and prevents a stale membership replacement', async () => {
    const token = await revision(first)
    const child = await fixture.seed('items', { name: 'Child' }, link(first))
    assert.notEqual(await revision(first), token)
    assert.equal(await revision(second), second.attributes.revision)
    await assert.rejects(fixture.api.resources.groups.patchRelationship({ id: first.id, relationshipName: 'items', relationshipData: [], expectedVersion: token }), error => error.code === 'REST_API_VERSION_CONFLICT')
    assert.deepEqual((await fixture.api.resources.groups.getRelationship({ id: first.id, relationshipName: 'items' })).data.map(record => record.id), [child.id])
  })

  it('invalidates both parents when a child moves, but not on an attribute-only edit', async () => {
    const child = await fixture.seed('items', { name: 'Child' }, link(first))
    const oldFirst = await revision(first)
    const oldSecond = await revision(second)
    await fixture.api.resources.items.patch({ id: child.id, document: { data: { type: 'items', relationships: link(second) } } })
    assert.notEqual(await revision(first), oldFirst)
    assert.notEqual(await revision(second), oldSecond)
    const current = await revision(second)
    await fixture.api.resources.items.patch({ id: child.id, data: { name: 'Renamed' }, format: 'plain' })
    assert.equal(await revision(second), current)
  })

  it('invalidates parent membership after child deletion and restores it on caller rollback', async () => {
    const child = await fixture.seed('items', { name: 'Child' }, link(first))
    const token = await revision(first)
    const failure = new Error('Caller rollback')
    await assert.rejects(fixture.api.transaction(async transaction => {
      await fixture.api.resources.items.delete({ id: child.id, transaction })
      const changed = await fixture.api.resources.groups.get({ id: first.id, format: 'plain', transaction })
      assert.notEqual(changed.revision, token)
      throw failure
    }), error => causesOf(error).includes(failure))
    assert.equal(await revision(first), token)
    await fixture.api.resources.items.delete({ id: child.id })
    assert.notEqual(await revision(first), token)
  })

  it('tracks PUT-create and PUT replacement references', async () => {
    const put = group => fixture.api.resources.items.put({
      id: '91',
      document: {
        data: { type: 'items', attributes: { name: 'Child', active: true, score: 0 }, relationships: { ...link(group), collections: { data: [] } } }
      }
    })
    await put(first)
    const token = await revision(first)
    assert.notEqual(token, first.attributes.revision)
    await put(second)
    assert.notEqual(await revision(first), token)
    assert.notEqual(await revision(second), second.attributes.revision)
  })

  it('locks versioned parents for update before advancing their revisions', { skip: databaseClient === 'better-sqlite3' && 'SQLite takes no row locks; covered by npm run test:databases:proven' }, async () => {
    const queries = []
    const capture = query => queries.push(query)
    fixture.knex.on('query', capture)
    try {
      await fixture.seed('items', { name: 'Child' }, { ...link(first), collections: { data: [{ type: 'groups', id: second.id }] } })
    } finally { fixture.knex.off('query', capture) }
    // Two writers upgrading a shared lock on one parent would deadlock.
    const parentLocks = queries.filter(({ sql, bindings }) => /for update|for share|lock in share mode/.test(sql) &&
      (sql.includes('conformance_groups') || (sql.includes('any_records') && bindings.includes('groups'))))
    assert.equal(parentLocks.length, 2)
    assert.ok(parentLocks.every(({ sql }) => sql.endsWith('for update')), parentLocks.map(({ sql }) => sql).join('\n'))
  })

  for (const method of ['postRelationship', 'patchRelationship', 'deleteRelationship']) {
    it(`invalidates many-to-many inverse revisions through ${method}`, async () => {
      const child = await fixture.seed('items', { name: 'Child' }, { collections: { data: [{ type: 'groups', id: first.id }] } })
      const oldFirst = await revision(first)
      const oldSecond = await revision(second)
      const target = method === 'deleteRelationship' ? first : second
      await fixture.api.resources.items[method]({ id: child.id, relationshipName: 'collections', relationshipData: [{ type: 'groups', id: target.id }] })
      assert.notEqual(await revision(target), target === first ? oldFirst : oldSecond)
      if (method === 'patchRelationship') assert.notEqual(await revision(first), oldFirst)
      else assert.equal(await revision(target === first ? second : first), target === first ? oldSecond : oldFirst)
      await assert.rejects(fixture.api.resources.groups.patchRelationship({ id: target.id, relationshipName: 'members', relationshipData: [], expectedVersion: target === first ? oldFirst : oldSecond }), error => error.code === 'REST_API_VERSION_CONFLICT')
    })
  }

  for (const method of ['post', 'patch', 'put']) {
    it(`invalidates many-to-many inverse revisions through resource ${method}`, async () => {
      const child = method === 'post' ? undefined : await fixture.seed('items', { name: 'Child' }, { collections: { data: [{ type: 'groups', id: first.id }] } })
      const oldFirst = await revision(first)
      const oldSecond = await revision(second)
      await fixture.api.resources.items[method]({
        id: child?.id,
        document: {
          data: {
            type: 'items',
            attributes: { name: 'Child', active: true, score: 0 },
            relationships: { group: { data: null }, collections: { data: [{ type: 'groups', id: second.id }] } }
          }
        }
      })
      assert.notEqual(await revision(second), oldSecond)
      if (method !== 'post') assert.notEqual(await revision(first), oldFirst)
    })
  }

  it('batches large inverse invalidations and rolls back removed-member revisions', async () => {
    const groups = [first, second]
    for (let index = 2; index < 205; index++) groups.push(await fixture.seed('groups', { name: `Group ${index}` }))
    const unrelated = await fixture.seed('groups', { name: 'Unrelated' })
    const child = await fixture.seed('items', { name: 'Child' })
    const identifiers = groups.map(group => ({ type: 'groups', id: group.id }))
    const adapter = fixture.api.helpers.getStorageAdapter('groups')
    const idColumn = adapter.getIdColumn()
    const versionColumn = adapter.translateColumn('revision')
    const revisions = async () => new Map((await adapter.buildBaseQuery().select(idColumn, versionColumn)).map(row => [String(row[idColumn]), row[versionColumn]]))
    const updates = []
    const capture = query => { if (/^update /i.test(query.sql) && /CASE .* WHEN /i.test(query.sql)) updates.push(query) }
    fixture.knex.on('query', capture)
    try {
      await fixture.api.resources.items.postRelationship({ id: child.id, relationshipName: 'collections', relationshipData: identifiers })
      assert.equal(updates.length, 3)
      assert.ok(updates.every(query => query.bindings.length <= 302))
      const linked = await revisions()
      assert.equal(new Set(groups.map(group => linked.get(group.id))).size, groups.length)
      for (const group of groups) assert.notEqual(linked.get(group.id), group.attributes.revision)
      assert.equal(linked.get(unrelated.id), unrelated.attributes.revision)
      const failure = new Error('Rollback link replacement')
      await assert.rejects(fixture.api.transaction(async transaction => {
        await fixture.api.resources.items.patchRelationship({ id: child.id, relationshipName: 'collections', relationshipData: [identifiers[0]], transaction })
        throw failure
      }), error => causesOf(error).includes(failure))
      assert.deepEqual(await revisions(), linked)
      assert.equal(await fixture.count('memberships'), groups.length)
      updates.length = 0
      await fixture.api.resources.items.deleteRelationship({ id: child.id, relationshipName: 'collections', relationshipData: identifiers })
      assert.equal(updates.length, 3)
      assert.ok(updates.every(query => query.bindings.length <= 302))
      const removed = await revisions()
      for (const group of groups) assert.notEqual(removed.get(group.id), linked.get(group.id))
      assert.equal(removed.get(unrelated.id), unrelated.attributes.revision)
      assert.equal(await fixture.count('memberships'), 0)
    } finally { fixture.knex.off('query', capture) }
  })

  it('rejects direct versioned link writes without a transaction before changing membership', async () => {
    const child = await fixture.seed('items', { name: 'Child' })
    const relData = [{ type: 'groups', id: first.id }]
    const operation = fixture.storage === 'anyapi'
      ? () => fixture.api.anyapi.links.attachMany({ scopeName: 'items', relName: 'collections', relData, context: { id: child.id, db: fixture.knex } })
      : () => createPivotRecords(fixture.api, child.id, fixture.api.resources.items.vars.schemaInfo.schemaRelationships.collections, relData, fixture.knex)
    await assert.rejects(operation, /require an active transaction/)
    assert.equal(await fixture.count('memberships'), 0)
    assert.equal(await revision(first), first.attributes.revision)
    await fixture.api.resources.items.postRelationship({ id: child.id, relationshipName: 'collections', relationshipData: relData })
    const linked = await revision(first)
    const replacement = fixture.storage === 'anyapi'
      ? () => fixture.api.anyapi.links.syncMany({ scopeName: 'items', relName: 'collections', relData: [], isUpdate: true, context: { id: child.id, db: fixture.knex } })
      : () => updateManyToManyRelationship(null, { api: fixture.api, context: { resourceId: child.id, relDef: fixture.api.resources.items.vars.schemaInfo.schemaRelationships.collections, relData: [], transaction: fixture.knex } })
    await assert.rejects(replacement, /require an active transaction/)
    if (fixture.storage === 'anyapi') {
      await assert.rejects(fixture.api.anyapi.links.removeMany({ scopeName: 'items', relName: 'collections', relData, context: { id: child.id, db: fixture.knex } }), /require an active transaction/)
    }
    assert.equal(await fixture.count('memberships'), 1)
    assert.equal(await revision(first), linked)
  })

  it('tracks direct pivot rows according to their storage relationship semantics', async () => {
    const child = await fixture.seed('items', { name: 'Child' })
    const other = await fixture.seed('items', { name: 'Other child' })
    const pivot = await fixture.seed('memberships', {}, { group: { data: { type: 'groups', id: first.id } }, item: { data: { type: 'items', id: child.id } } })
    const members = async group => (await fixture.api.resources.groups.getRelationship({ id: group.id, relationshipName: 'members' })).data.map(record => record.id)
    if (fixture.storage === 'anyapi') {
      // Canonical through-resource records are separate from canonical links.
      assert.deepEqual(await members(first), [])
      assert.equal(await revision(first), first.attributes.revision)
      return
    }
    assert.deepEqual(await members(first), [child.id])
    const created = await revision(first)
    assert.notEqual(created, first.attributes.revision)
    await fixture.api.resources.memberships.patch({ id: pivot.id, document: { data: { type: 'memberships', relationships: { item: { data: { type: 'items', id: other.id } } } } } })
    const replaced = await revision(first)
    assert.notEqual(replaced, created)
    assert.deepEqual(await members(first), [other.id])
    await fixture.api.resources.memberships.patch({ id: pivot.id, document: { data: { type: 'memberships', relationships: { group: { data: { type: 'groups', id: second.id } } } } } })
    assert.notEqual(await revision(first), replaced)
    const moved = await revision(second)
    assert.notEqual(moved, second.attributes.revision)
    assert.deepEqual(await members(first), [])
    assert.deepEqual(await members(second), [other.id])
    const failure = new Error('Rollback pivot deletion')
    await assert.rejects(fixture.api.transaction(async transaction => {
      await fixture.api.resources.memberships.delete({ id: pivot.id, transaction })
      const changed = await fixture.api.resources.groups.get({ id: second.id, format: 'plain', transaction })
      assert.notEqual(changed.revision, moved)
      throw failure
    }), error => causesOf(error).includes(failure))
    assert.equal(await revision(second), moved)
    assert.deepEqual(await members(second), [other.id])
    await fixture.api.resources.memberships.delete({ id: pivot.id })
    assert.notEqual(await revision(second), moved)
    assert.deepEqual(await members(second), [])
  })

  it('invalidates surviving many-to-many parents when a member resource is deleted', async () => {
    const child = await fixture.seed('items', { name: 'Child' }, { collections: { data: [{ type: 'groups', id: first.id }] } })
    const token = await revision(first)
    const members = async () => (await fixture.api.resources.groups.getRelationship({ id: first.id, relationshipName: 'members' })).data.map(record => record.id)
    assert.deepEqual(await members(), [child.id])
    const failure = new Error('Rollback member deletion')
    await assert.rejects(fixture.api.transaction(async transaction => {
      await fixture.api.resources.items.delete({ id: child.id, transaction })
      const parent = await fixture.api.resources.groups.get({ id: first.id, format: 'plain', transaction })
      assert.notEqual(parent.revision, token)
      assert.deepEqual((await fixture.api.resources.groups.getRelationship({ id: first.id, relationshipName: 'members', transaction })).data, [])
      throw failure
    }), error => causesOf(error).includes(failure))
    assert.equal(await revision(first), token)
    assert.deepEqual(await members(), [child.id])
    await fixture.api.resources.items.delete({ id: child.id })
    assert.deepEqual(await members(), [])
    assert.notEqual(await revision(first), token)
    assert.equal(await revision(second), second.attributes.revision)
    await fixture.api.resources.items.post({ document: { data: { type: 'items', id: child.id, attributes: { name: 'Recreated' } } } })
    assert.deepEqual(await members(), [])
  })

  it('answers a plain not found for a member whose row vanished before its delete, and advances no revision', async () => {
    const child = await fixture.seed('items', { name: 'Child' }, link(first))
    const token = await revision(first)
    await assert.rejects(fixture.api.resources.items.delete({ id: child.id }, { vanish: true }), error => {
      const cause = causesOf(error).find(reason => reason.subtype === 'not_found')
      return cause.subtype === 'not_found' && cause.message === `items '${child.id}' not found`
    })
    assert.equal(await fixture.count('items'), 1, 'the vanished row came back with the rollback')
    assert.equal(await revision(first), token)
  })
})

describe(`Polymorphic inverse revisions (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createSchemaEnrichmentApi,
      tables: { items: 'schema_enrichment_items' },
      apiOptions: {
        fields: { revision: { type: 'string', required: true }, subjectId: { type: 'id', nullable: true }, subjectType: { type: 'string', nullable: true } },
        resourceOptions: {
          versionField: 'revision',
          relationships: {
            subject: { belongsToPolymorphic: { types: ['items'], idField: 'subjectId', typeField: 'subjectType' } },
            children: { type: 'hasMany', target: 'items', via: 'subject' }
          }
        }
      }
    })
  })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })
  it('invalidates old and new parents when a polymorphic reference moves or clears', async () => {
    const first = await fixture.seed('items', { name: 'First' })
    const second = await fixture.seed('items', { name: 'Second' })
    const subject = parent => ({ subject: { data: parent ? { type: 'items', id: parent.id } : null } })
    const child = await fixture.seed('items', { name: 'Child' }, subject(first))
    const items = fixture.api.resources.items
    const revision = async parent => (await items.get({ id: parent.id, format: 'plain' })).revision
    const initial = await revision(first)
    assert.notEqual(initial, first.attributes.revision)
    await items.patch({ id: child.id, document: { data: { type: 'items', relationships: subject(second) } } })
    assert.notEqual(await revision(first), initial)
    const linked = await revision(second)
    assert.notEqual(linked, second.attributes.revision)
    await items.patch({ id: child.id, document: { data: { type: 'items', relationships: subject(null) } } })
    assert.notEqual(await revision(second), linked)
  })
})

// GUIDE/08 declares many-to-many relationships without `target`: the target is
// the relationship's name. Items' `groups` relationship is declared that way.
describe(`Revisions through a many-to-many without target (${storageMode.mode})`, () => {
  const tables = { memberships: 'conformance_memberships', items: 'conformance_items', groups: 'conformance_groups' }
  const conflict = error => causesOf(error).some(reason => reason.code === 'REST_API_VERSION_CONFLICT')
  const unsupported = error => causesOf(error).some(reason => reason.code === 'REST_API_BULK_WRITE_UNSUPPORTED' && /through a many-to-many relationship/.test(reason.message))
  const linkGroups = (...groups) => ({ groups: { data: groups.map(group => ({ type: 'groups', id: group.id })) } })

  describe('when the owner is versioned', () => {
    let fixture
    before(async () => {
      fixture = await createConformanceFixture({ createApi: createIdConformanceApi, tables, apiOptions: { versioned: ['items'] } })
    })
    beforeEach(async () => { await fixture.reset() })
    after(async () => { await fixture?.close() })
    const revision = async item => (await fixture.api.resources.items.get({ id: item.id, format: 'plain' })).revision

    it('refuses many-row deletes of its members', async () => {
      const group = await fixture.seed('groups', { name: 'Group' })
      await fixture.seed('items', { name: 'Owner' }, linkGroups(group))
      for (const [method, params] of [['deleteMany', { ids: [group.id] }], ['deleteWhere', { all: true }]]) {
        await assert.rejects(fixture.api.resources.groups[method](params), unsupported, method)
      }
      assert.equal(await fixture.count('groups'), 1)
    })

    it('advances its revision and drops the links when a member is deleted', async () => {
      const group = await fixture.seed('groups', { name: 'Group' })
      const owner = await fixture.seed('items', { name: 'Owner' }, linkGroups(group))
      const token = await revision(owner)
      await fixture.api.resources.groups.delete({ id: group.id })
      assert.notEqual(await revision(owner), token)
      assert.deepEqual((await fixture.api.resources.items.getRelationship({ id: owner.id, relationshipName: 'groups' })).data, [])
      assert.equal(await fixture.count('memberships'), 0)
    })
  })

  describe('when the target is versioned', () => {
    let fixture
    before(async () => {
      fixture = await createConformanceFixture({ createApi: createIdConformanceApi, tables, apiOptions: { versioned: ['groups'], inverseMembership: true } })
    })
    beforeEach(async () => { await fixture.reset() })
    after(async () => { await fixture?.close() })
    const revision = async group => (await fixture.api.resources.groups.get({ id: group.id, format: 'plain' })).revision

    it('advances the target\'s revision on every link write, so a stale replacement conflicts', async () => {
      const first = await fixture.seed('groups', { name: 'First' })
      const second = await fixture.seed('groups', { name: 'Second' })
      const child = await fixture.seed('items', { name: 'Child' })
      const items = fixture.api.resources.items
      let token = await revision(first)
      await items.patch({ id: child.id, document: { data: { type: 'items', relationships: linkGroups(first) } } })
      assert.notEqual(await revision(first), token)
      token = await revision(second)
      await items.postRelationship({ id: child.id, relationshipName: 'groups', relationshipData: [{ type: 'groups', id: second.id }] })
      assert.notEqual(await revision(second), token)
      const stale = await revision(first)
      await items.deleteRelationship({ id: child.id, relationshipName: 'groups', relationshipData: [{ type: 'groups', id: first.id }] })
      assert.notEqual(await revision(first), stale)
      await assert.rejects(fixture.api.resources.groups.patchRelationship({ id: first.id, relationshipName: 'members', relationshipData: [{ type: 'items', id: child.id }], expectedVersion: stale }), conflict)
      assert.deepEqual((await items.getRelationship({ id: child.id, relationshipName: 'groups' })).data.map(record => record.id), [second.id])
    })
  })
})
