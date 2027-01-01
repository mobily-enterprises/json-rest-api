import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createQueryConformanceApi, seedCanonicalLinkRows, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { causesOf, refusalOf } from './helpers/test-utils.js'
import { RestApiReferencedError } from '../lib/rest-api-errors.js'
import express from 'express'
import request from 'supertest'

const tables = { memberships: 'conformance_memberships', items: 'conformance_items', groups: 'conformance_groups' }
// The items' search aliases join groups.name, which a joined filter path needs indexed.
const groupOptions = {
  schema: { id: { type: 'id' }, name: { type: 'string', required: true, indexed: true }, revision: { type: 'string', required: true } },
  versionField: 'revision'
}

if (storageMode.mode === 'anyapi') {
  describe('Canonical member deletion scope', () => {
    let fixture
    before(async () => {
      fixture = await createConformanceFixture({ createApi: createQueryConformanceApi, tables: { links: 'any_links', records: 'any_records' }, apiOptions: { groupOptions } })
    })
    beforeEach(async () => { await fixture.reset() })
    after(async () => { await fixture?.close() })
    for (const source of ['items', 'groups']) {
      it(`preserves overlapping foreign records and links when deleting ${source}`, async () => {
        const parent = await fixture.seed('groups', { name: 'Parent' })
        const child = await fixture.seed('items', { name: 'Child' }, { collections: { data: [{ type: 'groups', id: parent.id }] } })
        const token = (await fixture.api.resources.groups.get({ id: parent.id, format: 'plain' })).revision
        const { id: physicalId, ...link } = await fixture.knex('any_links').first()
        assert.ok(physicalId)
        const foreignLinks = [
          { ...link, tenant_id: 'neighbor' },
          { ...link, left_resource: `foreign_${link.left_resource}`, right_resource: `foreign_${link.right_resource}` }
        ]
        await seedCanonicalLinkRows(fixture.knex, foreignLinks)
        for (const type of ['items', 'groups']) {
          const schema = fixture.api.resources[type].vars.schemaInfo
          for (const scope of [{ tenant: 'neighbor' }, { resource: `foreign_${type}` }]) {
            await seedStorageAdapterRecords(fixture.knex, { ...schema, descriptor: { ...schema.descriptor, ...scope } }, [
              { id: '1', name: 'Foreign record', ...(type === 'groups' ? { revision: 'foreign-revision' } : {}) }
            ])
          }
        }
        const foreignRecords = () => fixture.knex('any_records').where(query => query.where('tenant_id', 'neighbor').orWhereIn('resource', ['foreign_items', 'foreign_groups'])).orderBy('id')
        const before = await foreignRecords()
        assert.equal(before.length, 4)
        await fixture.api.resources[source].delete({ id: source === 'items' ? child.id : parent.id })
        assert.deepEqual(await foreignRecords(), before)
        assert.deepEqual((await fixture.knex('any_links').orderBy('id')).map(({ id, ...row }) => row), foreignLinks)
        if (source === 'items') {
          assert.notEqual((await fixture.api.resources.groups.get({ id: parent.id, format: 'plain' })).revision, token)
        } else {
          assert.equal((await fixture.api.resources.items.get({ id: child.id, format: 'plain' })).name, 'Child')
        }
      })
    }
  })
}

if (storageMode.mode === 'knex') {
  for (const rule of ['RESTRICT', 'CASCADE']) {
    describe(`Member deletion with SQL ${rule}`, () => {
      let fixture, app
      before(async () => {
        fixture = await createConformanceFixture({ createApi: createQueryConformanceApi, tables, apiOptions: { groupOptions, pivotOnDelete: rule, includeExpress: true } })
        app = express()
        fixture.api.http.express.mount(app)
        if (fixture.knex.client.config.client === 'better-sqlite3') await fixture.knex.raw('PRAGMA foreign_keys = ON')
        // Only a call that asks for it (context.vanish) loses its row, so the hook is
        // registered once for every test.
        await fixture.api.customize({
          hooks: {
            beforeDataCallDelete: {
              functionName: 'member-deletion-vanish',
              batch: true,
              // As another writer's delete: under CASCADE the database removes the links itself.
              handler: async ({ context }) => {
                if (!context.vanish) return
                if (rule === 'RESTRICT') await context.transaction('conformance_memberships').where('child_key', context.id).delete()
                await context.transaction('conformance_items').where('id', context.id).delete()
              }
            }
          }
        })
      })
      beforeEach(async () => { await fixture.reset() })
      after(async () => { await fixture?.close() })
      it('honors the database rule and keeps membership revisions consistent', async () => {
        const parent = await fixture.seed('groups', { name: 'Parent' })
        const child = await fixture.seed('items', { name: 'Child' }, { collections: { data: [{ type: 'groups', id: parent.id }] } })
        const revision = async () => (await fixture.api.resources.groups.get({ id: parent.id, format: 'plain' })).revision
        const token = await revision()
        // Prove the constraint is active independently of public delete behavior.
        const sentinel = new Error('Rollback database probe')
        if (rule === 'RESTRICT') {
          await assert.rejects(fixture.knex('conformance_items').where('id', child.id).delete(), error => /foreign key/i.test(error.message))
          // The public delete is refused as still referenced, naming the referencing resource where the database
          // names its table (PostgreSQL, MySQL and MariaDB; SQLite names none).
          const referencedBy = fixture.knex.client.config.client === 'better-sqlite3' ? undefined : 'memberships'
          const detail = `items ${child.id} is still referenced by ${referencedBy ? 'records of memberships' : 'other records'}; delete or change those first`
          await assert.rejects(fixture.api.resources.items.delete({ id: child.id }), error => {
            assert.equal(error.code, 'REST_API_REFERENCED', error.stack)
            const refusal = causesOf(error).at(-1)
            assert.ok(refusal instanceof RestApiReferencedError, `${refusal?.name}: ${refusal?.message}`)
            assert.deepEqual([refusal.subtype, refusal.message, refusal.details], ['conflict', detail, { resourceType: 'items', resourceId: child.id, referencedBy }])
            assert.equal(error.transactionOutcome, 'rolledBack')
            return true
          })
          const response = await request(app).delete(`/api/items/${child.id}`).set({ accept: 'application/vnd.api+json' })
          assert.equal(response.statusCode, 409, response.text)
          const [answer] = JSON.parse(response.text).errors
          assert.deepEqual([answer.code, answer.title, answer.detail], ['REST_API_REFERENCED', 'Still Referenced', detail])
          assert.equal(await revision(), token)
          assert.equal(await fixture.count('items'), 1)
          assert.equal(await fixture.count('memberships'), 1)
          assert.deepEqual((await fixture.api.resources.groups.getRelationship({ id: parent.id, relationshipName: 'members' })).data.map(record => record.id), [child.id])
        } else {
          await assert.rejects(fixture.knex.transaction(async transaction => {
            await transaction('conformance_items').where('id', child.id).delete()
            assert.deepEqual(await transaction('conformance_memberships').select('*'), [])
            throw sentinel
          }), error => error === sentinel)
          await fixture.api.resources.items.delete({ id: child.id })
          assert.notEqual(await revision(), token)
          assert.equal(await fixture.count('memberships'), 0)
          await fixture.api.resources.items.post({ document: { data: { type: 'items', id: child.id, attributes: { name: 'Recreated' } } } })
          assert.deepEqual((await fixture.api.resources.groups.getRelationship({ id: parent.id, relationshipName: 'members' })).data, [])
        }
      })

      it('refuses a relationship write whose removed links other records reference as still referenced, not as a missing target', { skip: rule !== 'RESTRICT' && 'the database rule of the members is not what this checks' }, async () => {
        const parent = await fixture.seed('groups', { name: 'Parent' })
        const child = await fixture.seed('items', { name: 'Child' }, { collections: { data: [{ type: 'groups', id: parent.id }] } })
        const [membership] = await fixture.knex('conformance_memberships').select('id')
        const detail = `groups ${parent.id} is still referenced by other records; delete or change those first`
        // Rows of a table no resource stores reference the link; SQLite reports each rule's refusal its own way.
        for (const action of ['RESTRICT', 'NO ACTION']) {
          await fixture.knex.schema.createTable('conformance_membership_notes', table => {
            table.increments('id')
            table.integer('membership_id').unsigned().notNullable().references('id').inTable('conformance_memberships').onDelete(action)
          })
          try {
            await fixture.knex('conformance_membership_notes').insert({ membership_id: membership.id })
            await assert.rejects(fixture.api.resources.groups.patchRelationship({ id: parent.id, relationshipName: 'members', relationshipData: [] }), error => {
              assert.equal(error.code, 'REST_API_REFERENCED', error.stack)
              const refusal = refusalOf(error, RestApiReferencedError)
              assert.deepEqual([refusal.subtype, refusal.message, refusal.details], ['conflict', detail, { resourceType: 'groups', resourceId: parent.id, referencedBy: undefined }])
              return true
            }, action)
          } finally {
            await fixture.knex.schema.dropTable('conformance_membership_notes')
          }
        }
        assert.deepEqual((await fixture.api.resources.groups.getRelationship({ id: parent.id, relationshipName: 'members' })).data.map(record => record.id), [child.id])
      })

      it('answers not found for a member whose row vanished before its delete, and advances no revision', async () => {
        const parent = await fixture.seed('groups', { name: 'Parent' })
        const child = await fixture.seed('items', { name: 'Child' }, { collections: { data: [{ type: 'groups', id: parent.id }] } })
        const revision = async () => (await fixture.api.resources.groups.get({ id: parent.id, format: 'plain' })).revision
        const token = await revision()
        await assert.rejects(fixture.api.resources.items.delete({ id: child.id }, { vanish: true }), error => {
          const cause = causesOf(error).find(reason => reason.subtype === 'not_found')
          return cause.subtype === 'not_found' && cause.message === `items '${child.id}' not found`
        })
        assert.equal(await revision(), token)
        assert.equal(await fixture.count('items'), 1, 'the vanished row came back with the rollback')
        assert.equal(await fixture.count('memberships'), 1)
      })
    })
  }
}

describe(`Unversioned member deletion (${storageMode.mode})`, () => {
  let fixture
  before(async () => { fixture = await createConformanceFixture({ createApi: createQueryConformanceApi, tables }) })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })
  it('cleans both link directions without removing unrelated memberships', async () => {
    const first = await fixture.seed('groups', { name: 'First' })
    const second = await fixture.seed('groups', { name: 'Second' })
    const child = await fixture.seed('items', { name: 'Child' }, { collections: { data: [{ type: 'groups', id: first.id }] } })
    const other = await fixture.seed('items', { name: 'Other' }, { collections: { data: [{ type: 'groups', id: second.id }] } })
    await fixture.api.resources.items.delete({ id: child.id })
    await fixture.api.resources.items.post({ document: { data: { type: 'items', id: child.id, attributes: { name: 'Recreated' } } } })
    assert.deepEqual((await fixture.api.resources.groups.getRelationship({ id: first.id, relationshipName: 'members' })).data, [])
    assert.deepEqual((await fixture.api.resources.groups.getRelationship({ id: second.id, relationshipName: 'members' })).data.map(record => record.id), [other.id])
    await fixture.api.resources.groups.delete({ id: second.id })
    await fixture.api.resources.groups.post({ document: { data: { type: 'groups', id: second.id, attributes: { name: 'Recreated' } } } })
    assert.deepEqual((await fixture.api.resources.items.getRelationship({ id: other.id, relationshipName: 'collections' })).data, [])
  })
})
