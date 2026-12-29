import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createSchemaEnrichmentApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { useRefusalDatabase } from './helpers/test-database.js'

const tables = { items: 'schema_enrichment_items' }

describe(`Version field configuration (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createSchemaEnrichmentApi,
      tables,
      apiOptions: { fields: { revision: { type: 'string', hidden: true } }, resourceOptions: { versionField: 'revision' } }
    })
  })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })

  it('publishes the explicit version field without changing its visibility', () => {
    const info = fixture.api.resources.items.vars.schemaInfo
    assert.equal(info.versionField, 'revision')
    assert.equal(info.outputFields.revision.hidden, true)
  })
})

// Each invalid declaration is refused before its table is created, naming the rule it broke, then the whole rule.
const versionFieldRefusal = reason => `${reason}; versionField must name a stored string attribute without getters, setters, serializers or relationships, distinct from the primary ID`

describe(`Invalid version field configuration (${storageMode.mode})`, () => {
  // Each declaration fails while its schema compiles, so one database serves every case.
  const database = useRefusalDatabase()
  const revision = "versionField 'revision' in 'items'"
  for (const [name, versionField, fields, reason] of [
    ['empty', '', {}, "versionField in 'items' is \"\", not a field name"],
    ['non-string', 1, {}, "versionField in 'items' is 1, not a field name"],
    ['missing', 'revision', {}, `${revision} is not a declared field; declare revision: { type: 'string' }`],
    ['numeric', 'revision', { revision: { type: 'number' } }, `${revision} has the type 'number', not 'string'`],
    ['computed', 'revision', { revision: { type: 'string', computed: true, compute: () => 'x' } }, `${revision} is computed`],
    ['virtual', 'revision', { revision: { type: 'string', virtual: true } }, `${revision} is virtual`],
    ['getter', 'revision', { revision: { type: 'string', getter: value => value } }, `${revision} has a getter`],
    ['setter', 'revision', { revision: { type: 'string', setter: value => value } }, `${revision} has a setter`],
    ['serializer', 'revision', { revision: { type: 'string', storage: { serialize: value => value } } }, `${revision} has a storage serializer`],
    ['relationship', 'revision', { revision: { type: 'string', belongsTo: 'items', as: 'parent' } }, `${revision} is a relationship`],
    ['primary ID', 'id', { id: { type: 'string' } }, "versionField 'id' in 'items' is the primary ID"]
  ]) {
    it(`rejects ${name} version field configuration (${storageMode.mode})`, async () => {
      await assert.rejects(createSchemaEnrichmentApi(database.knex, { fields, resourceOptions: { versionField } }), { message: versionFieldRefusal(reason) })
    })
  }
})

// The client name is in the Knex configuration, so it is known when the resource is added; no database answer is needed.
describe('Version field on an unverified Knex client (knex)', storageMode.only('knex', 'AnyAPI storage installs its tables through the driver, which an unverified client name misreads'), () => {
  const database = useRefusalDatabase()
  it('refuses a versioned resource at registration, naming the client and the fix', async () => {
    const config = database.knex.client.config
    const client = config.client
    // A SQLite connection under an unverified client's name: no conditional revision exists for it.
    config.client = 'oracledb'
    try {
      await assert.rejects(createSchemaEnrichmentApi(database.knex, { storage: 'knex', createTable: false, fields: { revision: { type: 'string' } }, resourceOptions: { versionField: 'revision' } }), {
        message: "versionField in 'items' needs conditional revisions, which json-rest-api implements for the Knex clients pg, postgresql, mysql2, mysql, better-sqlite3 and sqlite3; client 'oracledb' is unverified. Use one of those clients, or remove versionField."
      })
      // An unversioned resource still registers on that client.
      await createSchemaEnrichmentApi(database.knex, { storage: 'knex', createTable: false })
    } finally {
      config.client = client
    }
  })
})
