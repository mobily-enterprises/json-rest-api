import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createSchemaEnrichmentApi, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { useRefusalDatabase } from './helpers/test-database.js'

const tables = { items: 'schema_enrichment_items' }
const options = include => ({
  fields: { parentId: { type: 'id', belongsTo: 'items', as: 'parent', nullable: true } },
  resourceOptions: { relationships: { children: { type: 'hasMany', target: 'items', foreignKey: 'parentId', include } } }
})
const create = apiOptions => createConformanceFixture({ createApi: createSchemaEnrichmentApi, tables, apiOptions })

describe(`Compiled include configuration (${storageMode.mode})`, () => {
  // Each refused declaration fails while its schema compiles, before its table is
  // created, so one database serves every refusal.
  const refusals = useRefusalDatabase()
  const rejected = (apiOptions, expected) => assert.rejects(createSchemaEnrichmentApi(refusals.knex, apiOptions), expected)

  // Also proves an explicit resource maximum is used before include limits are validated.
  it('returns every included record up to a validated limit above 1000', async () => {
    const config = options({ limit: 1500 })
    config.resourceOptions.queryMaxLimit = 2000
    let fixture
    try {
      fixture = await create(config)
      const seed = records => seedStorageAdapterRecords(fixture.knex, fixture.api.resources.items.vars.schemaInfo, records)
      await seed([{ id: '1', name: 'Parent' }])
      for (let offset = 0; offset < 1200; offset += 200) {
        await seed(Array.from({ length: 200 }, (_, index) => ({ id: String(offset + index + 2), name: 'Child', parentId: '1' })))
      }
      const result = await fixture.api.resources.items.get({ id: '1', queryParams: { include: ['children'] } })
      assert.equal(result.data.relationships.children.data.length, 1200)
      assert.equal(result.included.length, 1200)
    } finally { await fixture?.close() }
  })
  it('checks enriched limits against an explicit lower resource maximum', async () => {
    const config = options({ limit: 10 })
    config.resourceOptions.queryDefaultLimit = 5
    config.resourceOptions.queryMaxLimit = 20
    config.hooks = {
      'computedSchema:enrich': {
        functionName: 'raise-include-limit',
        handler: ({ context }) => { context.schemaRelationships.children.include.limit = 30 }
      }
    }
    await rejected(config, /exceeds queryMaxLimit/)
  })
  for (const limit of [-1, 0.5, NaN, '']) {
    it(`rejects invalid include limit ${String(limit)}`, async () => {
      await rejected(options({ limit }), /non-negative integer/)
    })
  }
  it('rejects invalid include sort entries during compilation', async () => {
    await rejected(options({ orderBy: [3] }), /sort must be a string or an array of strings/)
  })
  for (const limit of [0, null, false]) {
    it(`accepts the supported include limit ${String(limit)}`, async () => {
      let fixture
      try {
        fixture = await create(options({ limit }))
        assert.equal(fixture.api.resources.items.vars.schemaInfo.schemaRelationships.children.include.limit, limit)
        const parent = await fixture.seed('items', { name: 'Parent' })
        for (const name of ['First', 'Second']) await fixture.seed('items', { name }, { parent: { data: { type: 'items', id: parent.id } } })
        const result = await fixture.api.resources.items.get({ id: parent.id, queryParams: { include: ['children'] } })
        // Zero includes no child; null and false set no limit.
        const expected = limit === 0 ? [] : ['2', '3']
        assert.deepEqual(result.data.relationships.children.data.map(child => child.id), expected)
        assert.deepEqual((result.included || []).map(child => child.id), expected)
        // Zero cuts both children, so the empty list says so, in both formats.
        const cut = limit === 0 ? { hasMore: true, limit: 0 } : undefined
        assert.deepEqual(result.data.relationships.children.meta, cut)
        const plain = await fixture.api.resources.items.get({ id: parent.id, format: 'plain', queryParams: { include: ['children'] } })
        assert.deepEqual(plain._relationshipMeta?.children, cut)
      } finally { await fixture?.close() }
    })
  }
})

if (storageMode.mode === 'anyapi') {
  describe('Include validation before canonical publication', () => {
    let fixture, invalid
    before(async () => {
      invalid = false
      const config = options({ limit: 10 })
      config.resourceOptions.queryDefaultLimit = 5
      config.resourceOptions.queryMaxLimit = 20
      config.hooks = {
        'computedSchema:enrich': {
          functionName: 'conditionally-invalid-include-limit',
          handler: ({ context }) => { if (invalid) context.schemaRelationships.children.include.limit = 30 }
        }
      }
      fixture = await create(config)
    })
    beforeEach(async () => fixture.reset())
    after(async () => fixture?.close())
    it('keeps the previous owner and descriptor when a candidate limit is invalid', async () => {
      const resource = fixture.api.resources.items
      const original = resource.vars.schemaInfo
      const record = await fixture.seed('items', { name: 'Existing' })
      invalid = true
      try {
        await assert.rejects(resource.addKnexFields({ fields: { rejected: { type: 'string', nullable: true } } }), /exceeds queryMaxLimit/)
      } finally { invalid = false }
      assert.equal(resource.vars.schemaInfo, original)
      assert.equal(original.schemaRelationships.children.include.limit, 10)
      const descriptor = await fixture.api.anyapi.registry.getDescriptor(fixture.api.anyapi.tenantId, 'items')
      assert.equal(Object.hasOwn(descriptor.fields, 'rejected'), false)
      const result = await resource.get({ id: record.id, queryParams: { include: ['children'] } })
      assert.equal(result.data.attributes.name, 'Existing')
    })
  })
}

describe(`Include orderBy shape (${storageMode.mode})`, () => {
  const refusals = useRefusalDatabase()
  const rejected = (apiOptions, expected) => assert.rejects(createSchemaEnrichmentApi(refusals.knex, apiOptions), expected)
  // A sort may be one string elsewhere; an include orderBy must be a list.
  for (const orderBy of ['-name', {}]) {
    it(`rejects the non-array include orderBy ${JSON.stringify(orderBy)}`, async () => {
      await rejected(options({ orderBy }), /Invalid include orderBy for items\.children: orderBy must be an array/)
    })
  }
})

describe(`Include limits and temporary columns (${storageMode.mode})`, () => {
  it('caps a default include at 1000 rows when the resource default is higher', async () => {
    const config = options()
    config.resourceOptions.queryDefaultLimit = 1500
    config.resourceOptions.queryMaxLimit = 2000
    let fixture
    try {
      fixture = await create(config)
      const seed = records => seedStorageAdapterRecords(fixture.knex, fixture.api.resources.items.vars.schemaInfo, records)
      await seed([{ id: '1', name: 'Parent' }])
      for (let offset = 0; offset < 1001; offset += 200) {
        await seed(Array.from({ length: Math.min(200, 1001 - offset) }, (_, index) => ({ id: String(offset + index + 2), name: 'Child', parentId: '1' })))
      }
      const result = await fixture.api.resources.items.get({ id: '1', queryParams: { include: ['children'] } })
      assert.equal(result.included.length, 1000)
      assert.equal(result.data.relationships.children.data.length, 1000)
      assert.deepEqual(result.data.relationships.children.meta, { hasMore: true, limit: 1000 })
      // At exactly the cap nothing was cut, and the list says nothing.
      await fixture.api.resources.items.delete({ id: '1002' })
      const complete = await fixture.api.resources.items.get({ id: '1', queryParams: { include: ['children'] } })
      assert.equal(complete.data.relationships.children.data.length, 1000)
      assert.equal(complete.data.relationships.children.meta, undefined)
    } finally { await fixture?.close() }
  })

  // The include query adds its parent column to the target's own columns under a name none of them uses.
  it('keeps a target column named like the include\'s parent column apart from it', { skip: storageMode.isAnyApi() && 'AnyAPI attributes live in slots' }, async () => {
    const config = options()
    config.fields.marker = { type: 'string', nullable: true, storage: { column: '__jra_include_parent' } }
    let fixture
    try {
      fixture = await create(config)
      const seed = records => seedStorageAdapterRecords(fixture.knex, fixture.api.resources.items.vars.schemaInfo, records)
      await seed([{ id: '1', name: 'Parent', marker: 'parent' }, { id: '2', name: 'Child', marker: 'own-2', parentId: '1' }, { id: '3', name: 'Child', marker: 'own-3', parentId: '1' }])
      const result = await fixture.api.resources.items.get({ id: '1', queryParams: { include: ['children'] } })
      assert.deepEqual(result.data.relationships.children.data.map(child => child.id), ['2', '3'])
      assert.deepEqual(result.included.map(record => [record.id, record.attributes.marker]).sort(), [['2', 'own-2'], ['3', 'own-3']])
    } finally { await fixture?.close() }
  })
})
