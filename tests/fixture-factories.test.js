import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  createAutoFilterApi,
  createFieldGettersApi,
  createFieldSettersApi,
  createProjectedFieldsApi,
  createRowPolicyApi,
  useStoragePlugin
} from './fixtures/api-configs.js'
import { createDataAccessFixture, seedLedger } from './fixtures/data-access-api.js'
import { storageMode } from './helpers/storage-mode.js'
import { createTestDatabase } from './helpers/test-database.js'
import { measureStatements } from './helpers/measure-statements.js'
import { JsonRestApi } from '../lib/runtime/json-rest-api.js'
import { RestApiPlugin } from '../index.js'
import { ensureAnyApiSchema } from '../plugins/core/lib/anyapi/schema-utils.js'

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

  // The fixture is the start-up most suites copy: it checks the canonical
  // tables once, as guide 21's start-up does, never once itself and again
  // through the plugin.
  it('installs AnyAPI storage on a warm database with one canonical schema check', async () => {
    const database = await createTestDatabase()
    const previous = storageMode.currentTenant
    try {
      await ensureAnyApiSchema(database.knex)
      const install = async pluginOptions => {
        const api = new JsonRestApi({ name: 'fixture schema probe' })
        await api.use(RestApiPlugin)
        return measureStatements(database.knex, () => useStoragePlugin(api, database.knex, { storage: 'anyapi', tenantId: 'fixture_schema_probe', pluginOptions }))
      }
      const check = await measureStatements(database.knex, () => ensureAnyApiSchema(database.knex))
      const fixture = await install()
      const migrated = await install({ ensureSchema: false })
      assert.ok(check.statements > 0)
      assert.equal(fixture.statements, check.statements + migrated.statements,
        `fixture ${fixture.statements}, one check ${check.statements}, install without it ${migrated.statements}`)
    } finally {
      storageMode.setCurrentTenant(previous)
      storageMode.clearRegistry(database.knex)
      await database.close()
    }
  })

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
