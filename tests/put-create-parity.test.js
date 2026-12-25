import { describe, it, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { PUT_CREATE_TENANT, createPutCreateParityApi } from './fixtures/api-configs.js'
import {
  cleanTables,
  validateJsonApiStructure,
} from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { createTestDatabase } from './helpers/test-database.js'

let database
let knex

const tenantId = PUT_CREATE_TENANT
const profilesTable = 'put_create_profiles'
const accountsTable = 'put_create_accounts'

let api

const findStoredRow = async (tableName, resourceName, idColumn, id) => {
  if (storageMode.isAnyApi()) {
    return knex('any_records')
      .where({
        tenant_id: tenantId,
        resource: resourceName,
        logical_id: String(id),
      })
      .first()
  }

  return knex(tableName)
    .where(idColumn, id)
    .first()
}

const countStoredRows = async (tableName, resourceName, idColumn, id) => {
  if (storageMode.isAnyApi()) {
    const row = await knex('any_records')
      .where({
        tenant_id: tenantId,
        resource: resourceName,
        logical_id: String(id),
      })
      .count('* as count')
      .first()
    return Number(row?.count || 0)
  }

  const row = await knex(tableName)
    .where(idColumn, id)
    .count('* as count')
    .first()
  return Number(row?.count || 0)
}

describe(`PUT create parity (${storageMode.mode})`, () => {
  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    if (storageMode.isAnyApi()) storageMode.clearRegistry(knex)
    api = await createPutCreateParityApi(knex)
  })

  after(async () => {
    await api?.release()
    await database?.close()
    if (storageMode.isAnyApi()) {
      storageMode.clearRegistry(knex)
    }
  })

  beforeEach(async () => {
    await cleanTables(knex, [profilesTable, accountsTable])
  })

  it('creates a missing resource through PUT with the default id property', async () => {
    const created = await api.resources.profiles.put({
      id: '101',
      document: {
        data: {
          type: 'profiles',
          id: '101',
          attributes: {
            name: 'Created Profile',
            code: 'CP'
          }
        }
      },
      format: 'jsonapi'
    })

    validateJsonApiStructure(created)
    assert.equal(created.data.id, '101')
    assert.equal(created.data.attributes.name, 'Created Profile')

    const stored = await findStoredRow(profilesTable, 'profiles', 'id', 101)
    assert(stored, 'PUT create should persist a row')
    assert.equal(await countStoredRows(profilesTable, 'profiles', 'id', 101), 1)
    const fetched = await api.resources.profiles.get({ id: '101', format: 'jsonapi' })
    assert.deepEqual(fetched.data.attributes, { name: 'Created Profile', code: 'CP' })
  })

  it('creates and then replaces a missing resource through PUT with a custom id property', async () => {
    const created = await api.resources.accounts.put({
      id: '501',
      document: {
        data: {
          type: 'accounts',
          id: '501',
          attributes: {
            name: 'Created Account',
            code: 'CA'
          }
        }
      },
      format: 'jsonapi'
    })

    validateJsonApiStructure(created)
    assert.equal(created.data.id, '501')
    assert.equal(created.data.attributes.name, 'Created Account')
    assert.equal(created.data.attributes.account_id, undefined)

    const replaced = await api.resources.accounts.put({
      id: '501',
      document: {
        data: {
          type: 'accounts',
          id: '501',
          attributes: {
            name: 'Replaced Account',
            code: 'RA'
          }
        }
      },
      format: 'jsonapi'
    })

    assert.equal(replaced.data.id, '501')
    assert.equal(replaced.data.attributes.name, 'Replaced Account')
    assert.equal(await countStoredRows(accountsTable, 'accounts', 'account_id', 501), 1)

    const fetched = await api.resources.accounts.get({
      id: '501',
      format: 'jsonapi'
    })
    assert.equal(fetched.data.attributes.name, 'Replaced Account')
    assert.equal(fetched.data.attributes.code, 'RA')
    assert.equal(fetched.data.attributes.account_id, undefined)
  })

  it('persists an explicit POST id on a custom id property the schema does not declare', async () => {
    const created = await api.resources.accounts.post({ format: 'plain', data: { id: '7', name: 'Posted Account', code: 'PA' } })
    assert.equal(created.id, '7')
    assert.equal(created.name, 'Posted Account')
    assert.equal(created.account_id, undefined)

    const stored = await findStoredRow(accountsTable, 'accounts', 'account_id', 7)
    assert.equal(String(storageMode.isAnyApi() ? stored.logical_id : stored.account_id), '7')
    if (!storageMode.isAnyApi()) assert.equal(stored.name, 'Posted Account')
    const fetched = await api.resources.accounts.get({ id: '7', format: 'plain' })
    assert.deepEqual({ id: fetched.id, name: fetched.name, code: fetched.code }, { id: '7', name: 'Posted Account', code: 'PA' })
  })
})
