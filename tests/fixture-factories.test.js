import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  createAutoFilterApi,
  createFieldGettersApi,
  createFieldSettersApi,
  createProjectedFieldsApi,
  createRowPolicyApi
} from './fixtures/api-configs.js'
import { createDataAccessFixture, seedLedger } from './fixtures/data-access-api.js'
import { storageMode } from './helpers/storage-mode.js'
import { createTestDatabase } from './helpers/test-database.js'

describe(`Fixture factories (${storageMode.mode})`, () => {
  // Only AnyAPI runs switch the current tenant; table runs prove that nothing else does.
  for (const factory of [createFieldGettersApi, createProjectedFieldsApi, createFieldSettersApi, createAutoFilterApi, createRowPolicyApi]) {
    it(`${factory.name} restores the current tenant when its setup fails`, async () => {
      const database = await createTestDatabase()
      await database.close()
      const previous = storageMode.currentTenant
      storageMode.setCurrentTenant('fixture_factory_probe')
      try {
        await assert.rejects(factory(database.knex), /Unable to acquire a connection/)
        assert.equal(storageMode.currentTenant, 'fixture_factory_probe')
      } finally {
        storageMode.setCurrentTenant(previous)
        storageMode.clearRegistry(database.knex)
      }
    })
  }

  it('resets and seeds the storage a data-access fixture was given, not the run\'s', async () => {
    const storage = storageMode.isAnyApi() ? 'knex' : 'anyapi'
    const fixture = await createDataAccessFixture({ storage })
    try {
      await seedLedger(fixture)
      await seedLedger(fixture)
      assert.equal(Boolean(fixture.api.anyapi), storage === 'anyapi')
      assert.deepEqual((await fixture.rows('da_entries')).map(row => String(row.id)), ['1', '2', '3', '4', '5', '6', '7', '8', '9'])
    } finally { await fixture.close() }
  })
})
