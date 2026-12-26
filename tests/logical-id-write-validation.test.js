import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createLogicalIdProfilesApi } from './fixtures/api-configs.js'
import {
  cleanTables,
  validateJsonApiStructure,
} from './helpers/test-utils.js'
import { createTestDatabase } from './helpers/test-database.js'

let database
let knex

let api

describe('Logical resource ids in write validation', () => {
  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    api = await createLogicalIdProfilesApi(knex)
  })

  after(async () => {
    await database?.close()
  })

  beforeEach(async () => {
    await cleanTables(knex, ['logical_id_profiles'])
  })

  it('accepts explicit resource ids in JSON:API POST without exposing id as an attribute', async () => {
    const created = await api.resources.profiles.post({
      document: {
        data: {
          type: 'profiles',
          id: '101',
          attributes: {
            name: 'Alice'
          }
        }
      }
    })

    validateJsonApiStructure(created)
    assert.equal(created.data.id, '101')
    assert.equal(created.data.attributes.name, 'Alice')
    assert.ok(!('id' in created.data.attributes))

    const dbRow = await knex('logical_id_profiles').where('user_id', 101).first()
    assert.ok(dbRow)
    assert.equal(String(dbRow.user_id), '101')
    assert.equal(dbRow.name, 'Alice')
  })

  it('reports missing logical ids against data.id during POST validation', async () => {
    await assert.rejects(
      () => api.resources.profiles.post({
        document: {
          data: {
            type: 'profiles',
            attributes: {
              name: 'Missing Id'
            }
          }
        }
      }),
      (error) => {
        assert.equal(error.code, 'REST_API_VALIDATION')
        assert.deepEqual(error.details?.fields, ['data.id'])
        assert.equal(error.details?.violations?.[0]?.field, 'data.id')
        return true
      }
    )
  })

  it('refuses the resource id inside attributes, writing nothing', async () => {
    await api.resources.profiles.post({ format: 'plain', returning: 'none', data: { id: '404', name: 'Kept' } })
    const refused = error => {
      assert.equal(error.code, 'REST_API_VALIDATION', error.stack)
      assert.deepEqual(error.details?.fields, ['data.attributes.id'])
      assert.equal(error.details?.violations?.[0]?.rule, 'id_in_attributes')
      return true
    }
    // As an attribute the id would skip the id normalizer and the hooks that read data.id before validation.
    await assert.rejects(api.resources.profiles.post({
      document: { data: { type: 'profiles', attributes: { id: '505', name: 'Smuggled' } } }
    }), refused)
    for (const method of ['put', 'patch']) {
      await assert.rejects(api.resources.profiles[method]({
        id: '404', document: { data: { type: 'profiles', id: '404', attributes: { id: '505', name: 'Changed' } } }
      }), refused, method)
    }
    const rows = await knex('logical_id_profiles').orderBy('user_id')
    assert.deepEqual(rows.map(row => [String(row.user_id), row.name]), [['404', 'Kept']])
  })

  it('accepts explicit resource ids in plain POST and still keeps id out of attributes', async () => {
    const created = await api.resources.profiles.post({ format: 'plain', data: { id: '202', name: 'Bob' } })

    assert.equal(created.id, '202')
    assert.equal(created.name, 'Bob')

    const fetched = await api.resources.profiles.get({
      id: '202',
      format: 'jsonapi'
    })

    validateJsonApiStructure(fetched)
    assert.equal(fetched.data.id, '202')
    assert.equal(fetched.data.attributes.name, 'Bob')
    assert.ok(!('id' in fetched.data.attributes))
  })

  it('accepts logical id validation through PUT full replacement', async () => {
    await api.resources.profiles.post({ format: 'plain', returning: 'none', data: { id: '303', name: 'Before' } })

    const updated = await api.resources.profiles.put({
      id: '303',
      document: {
        data: {
          type: 'profiles',
          id: '303',
          attributes: {
            name: 'After'
          }
        }
      }
    })

    validateJsonApiStructure(updated)
    assert.equal(updated.data.id, '303')
    assert.equal(updated.data.attributes.name, 'After')
    assert.ok(!('id' in updated.data.attributes))

    const dbRow = await knex('logical_id_profiles').where('user_id', 303).first()
    assert.ok(dbRow)
    assert.equal(dbRow.name, 'After')
  })
})
