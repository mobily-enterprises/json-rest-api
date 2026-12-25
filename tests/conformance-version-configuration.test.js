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

// The one refusal every invalid declaration gets, before its table is created.
const versionFieldRefusal = /^versionField in 'items' must name a stored string attribute without getters, setters, serializers or relationships, distinct from the primary ID$/

describe(`Invalid version field configuration (${storageMode.mode})`, () => {
  // Each declaration fails while its schema compiles, so one database serves every case.
  const database = useRefusalDatabase()
  for (const [name, versionField, fields] of [
    ['empty', '', {}],
    ['non-string', 1, {}],
    ['missing', 'revision', {}],
    ['numeric', 'revision', { revision: { type: 'number' } }],
    ['computed', 'revision', { revision: { type: 'string', computed: true, compute: () => 'x' } }],
    ['virtual', 'revision', { revision: { type: 'string', virtual: true } }],
    ['getter', 'revision', { revision: { type: 'string', getter: value => value } }],
    ['setter', 'revision', { revision: { type: 'string', setter: value => value } }],
    ['serializer', 'revision', { revision: { type: 'string', storage: { serialize: value => value } } }],
    ['relationship', 'revision', { revision: { type: 'string', belongsTo: 'items', as: 'parent' } }],
    ['primary ID', 'id', { id: { type: 'string' } }]
  ]) {
    it(`rejects ${name} version field configuration (${storageMode.mode})`, async () => {
      await assert.rejects(createSchemaEnrichmentApi(database.knex, { fields, resourceOptions: { versionField } }), { message: versionFieldRefusal })
    })
  }
})
