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

  // Table storage takes one column given as a string; the refusal names it all the same.
  it('names the column of a unique indexes entry given as a string', () =>
    refuses({ indexes: [{ columns: 'code', unique: true }] }, 'indexes', /indexes entry \(code\).*unique: true on 'code'/))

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

  // Earlier releases stored them with the definition and enforced none. A server loading that definition drops them
  // with a warning, as it drops stored bounds, instead of refusing a resource it has no declaration to change.
  it('loads a stored definition an earlier release kept them in, dropping them with a warning', async () => {
    const indexes = [{ columns: ['workspace_id', 'code'] }]
    const first = await createUniqueDeclarationApi(database.knex, { storage: 'anyapi', fields, options: { indexes } })
    const post = api => api.resources.items.post({ document: { data: { type: 'items', attributes: { workspace_id: 'w1', code: 'same' } } } })
    await post(first)
    const configs = () => database.knex('any_resource_configs').where({ tenant_id: 'unique_declaration', resource: 'items' })
    const row = await configs().first()
    const stored = JSON.parse(row.definition_json)
    stored.options.indexes = [...indexes, { columns: ['workspace_id', 'code'], unique: true }]
    stored.options.foreignKeys = [{ columns: ['workspace_id'], referencedTableName: 'workspaces' }]
    stored.options.checkConstraints = [{ clause: "code <> ''" }]
    await configs().update({ definition_json: JSON.stringify(stored) })

    const warnings = []
    const loader = await createUniqueDeclarationApi(database.knex, { storage: 'anyapi', declare: false, logger: { warn: (...args) => warnings.push(args) } })
    const items = await loader.anyapi.loadResource('items')
    const warning = warnings.find(([message]) => /drops stored table constraints/.test(String(message)))
    assert.match(String(warning?.[0]), /AnyAPI resource 'items' drops stored table constraints AnyAPI storage does not enforce/)
    assert.deepEqual(warning[1].constraints, ['indexes (workspace_id, code)', 'foreignKeys', 'checkConstraints'])
    assert.deepEqual(items.vars.schemaInfo.indexes, indexes)
    assert.deepEqual([items.vars.schemaInfo.foreignKeys, items.vars.schemaInfo.checkConstraints], [[], []])
    // As before, nothing enforces the dropped key.
    await post(loader)
    const codes = await items.query({})
    assert.deepEqual(codes.data.map(record => record.attributes.code).filter(code => code === 'same'), ['same', 'same'])
  })
})
