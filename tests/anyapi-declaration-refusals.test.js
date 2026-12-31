import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { createUniqueDeclarationApi } from './fixtures/api-configs.js'
import { RestApiConfigurationError } from '../lib/rest-api-errors.js'

const fields = { workspace_id: { type: 'string', required: true }, code: { type: 'string', required: true } }

const refusal = (option, pattern) => error => {
  assert.ok(error instanceof RestApiConfigurationError, `expected RestApiConfigurationError, got ${error?.name}: ${error?.message}`)
  assert.equal(error.details.option, option)
  assert.equal(error.details.resourceType, 'items')
  assert.match(error.message, /AnyAPI storage does not enforce/)
  assert.match(error.message, pattern)
  return true
}

// Table-only constraints an AnyAPI resource declared were stored and silently not enforced.
describe(`AnyAPI refuses table-only constraint declarations (${databaseClient})`, () => {
  let database
  before(async () => { database = await createTestDatabase() })
  after(async () => {
    try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
  })

  const refuses = async (options, option, pattern) => {
    await assert.rejects(createUniqueDeclarationApi(database.knex, { storage: 'anyapi', fields, options }), refusal(option, pattern))
    assert.equal(await database.knex('any_resource_configs').where({ tenant_id: 'unique_declaration', resource: 'items' }).first(), undefined)
  }

  it('refuses a unique indexes entry, naming the scoped unique field to declare', () =>
    refuses({ indexes: [{ columns: ['workspace_id', 'code'], unique: true }] }, 'indexes',
      /indexes entry \(workspace_id, code\).*unique: \{ scope: \['workspace_id'\] \} on 'code'/))

  it('refuses a one-column unique indexes entry, naming unique: true', () =>
    refuses({ indexes: [{ columns: ['code'] }, { columns: ['code'], unique: true, name: 'uq_code' }] }, 'indexes',
      /indexes entry \(code\).*unique: true on 'code'/))

  it('refuses foreignKeys', () =>
    refuses({ foreignKeys: [{ columns: ['workspace_id'], referencedTableName: 'workspaces' }] }, 'foreignKeys', /foreignKeys.*belongsTo/))

  it('refuses checkConstraints', () =>
    refuses({ checkConstraints: [{ clause: "code <> ''" }] }, 'checkConstraints', /checkConstraints.*(min|enum)/))

  it('registers non-unique indexes and empty lists, and table storage still takes all three', async () => {
    const anyapi = await createUniqueDeclarationApi(database.knex, {
      storage: 'anyapi', fields, options: { indexes: [{ columns: ['workspace_id', 'code'] }], foreignKeys: [], checkConstraints: [] }
    })
    const created = await anyapi.resources.items.post({ document: { data: { type: 'items', attributes: { workspace_id: 'w1', code: 'a' } } } })
    assert.equal(created.data.attributes.code, 'a')

    const table = await createUniqueDeclarationApi(database.knex, {
      storage: 'knex',
      fields,
      options: {
        tableName: 'declaration_refusal_items',
        indexes: [{ columns: ['workspace_id', 'code'], unique: true }],
        checkConstraints: [{ clause: "code <> ''" }]
      }
    })
    assert.deepEqual(table.resources.items.vars.schemaInfo.indexes.map(index => index.columns), [['workspace_id', 'code']])
  })
})
