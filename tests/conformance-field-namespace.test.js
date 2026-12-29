import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createSchemaEnrichmentApi, registerSchemaDeclaration } from './fixtures/api-configs.js'
import { useRefusalDatabase } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { assertWriteFailure, createJsonApiDocument } from './helpers/test-utils.js'
import { parseIncludeTree } from '../plugins/core/lib/querying/include-query-helpers.js'
import { RestApiValidationError } from '../lib/rest-api-errors.js'
import { generateKnexMigration } from '../plugins/core/lib/dbTablesOperations.js'
import { buildStorageInfo } from '../plugins/core/lib/storage/storage-mapping.js'

const tables = { items: 'schema_enrichment_items' }
const named = value => Object.fromEntries([['__proto__', value]])
const field = { type: 'string', storage: { column: 'safe_value' } }
const search = { type: 'string', actualField: 'name' }
const computed = { type: 'string', computed: true, compute: () => 'Computed' }
const projection = { type: 'string', select: ({ knex }) => knex.raw('?', ['Projected']) }
const relation = { type: 'hasMany', target: 'items', foreignKey: 'ownerId' }
const configurations = [
  ['stored field', { fields: named(field) }],
  ['computed field', { fields: named(computed) }],
  ['projection', { projections: true, resourceOptions: { queryFields: named(projection) } }],
  ['explicit filter', { searchSchema: named(search) }],
  ['generated filter', { fields: { name: { type: 'string', search: named({ type: 'string', filterOperator: '=' }) } } }],
  ['virtual filter declaration', { fields: { _virtual: { search: named(search) } } }],
  ['belongs-to alias', { fields: { ownerId: { type: 'id', belongsTo: 'items', as: '__proto__', nullable: true } } }],
  ['relationship declaration', { resourceOptions: { relationships: named(relation) } }],
  ['relationship backing field', { resourceOptions: { relationships: { owner: { belongsToPolymorphic: { types: ['items'], typeField: 'ownerType', idField: '__proto__' } } } } }],
  ['schema relationship backing field', { fields: { owner: { belongsToPolymorphic: { types: ['items'], typeField: 'ownerType', idField: '__proto__' } } } }],
  ['inherited schema declaration', { resourceOptions: { schema: { __proto__: field, name: { type: 'string' } } } }],
  ['inherited projection declaration', { projections: true, resourceOptions: { queryFields: { __proto__: projection } } }],
  ['inherited search declaration', { searchSchema: { __proto__: search } }],
  ['inherited relationship declaration', { resourceOptions: { relationships: { __proto__: relation } } }]
]

describe(`Relationship alias types (${storageMode.mode})`, () => {
  // Every test here builds an API that registration refuses, so they share one database.
  const refusals = useRefusalDatabase()
  for (const [label, as] of [['number', 7], ['boolean', true], ['array', ['owner']], ['object', { name: 'owner' }]]) {
    for (const enriched of [false, true]) {
      it(`rejects a ${label} alias in ${enriched ? 'enriched' : 'authored'} schema`, async () => {
        const definition = { type: 'id', belongsTo: 'items', as, nullable: true }
        const apiOptions = enriched
          ? { hooks: { 'schema:enrich': { functionName: 'invalid-alias', handler: ({ context }) => { context.fields.ownerId = definition } } } }
          : { fields: { ownerId: definition } }
        await assert.rejects(createSchemaEnrichmentApi(refusals.knex, apiOptions), /relationship alias.*items\.ownerId.*must be a string/i)
      })
    }
  }
})

describe(`Relationship mapping name types (${storageMode.mode})`, () => {
  const declarations = [
    ['hasMany target', { type: 'hasMany', target: ['items'], foreignKey: 'ownerId' }, 'target'],
    ['hasOne target', { type: 'hasOne', target: ['items'], foreignKey: 'ownerId' }, 'target'],
    ['manyToMany target', { type: 'manyToMany', target: ['items'], through: 'links', foreignKey: 'ownerId', otherKey: 'itemId' }, 'target'],
    ['manyToMany through', { type: 'manyToMany', target: 'items', through: ['links'], foreignKey: 'ownerId', otherKey: 'itemId' }, 'through'],
    ['hasMany via', { type: 'hasMany', target: 'items', via: ['subject'] }, 'via']
  ]
  for (const [label, definition, option] of declarations) {
    for (const enriched of [false, true]) {
      it(`rejects array ${label} in ${enriched ? 'enriched' : 'authored'} relationships`, async () => {
        const apiOptions = enriched
          ? { hooks: { 'computedSchema:enrich': { functionName: 'invalid-mapping-name', handler: ({ context }) => { context.schemaRelationships.owner = definition } } } }
          : { resourceOptions: { relationships: { owner: definition } } }
        let fixture
        try {
          await assert.rejects(async () => {
            fixture = await createConformanceFixture({ createApi: createSchemaEnrichmentApi, tables, apiOptions })
          }, new RegExp(`relationship.*items\\.owner.*${option}.*must be a string`, 'i'))
          if (!enriched) {
            const validDefinition = { ...definition, [option]: definition[option][0] }
            // Registration checks a relationship against its target: items declares the key and the polymorphic subject.
            const validOptions = {
              fields: { ownerId: { type: 'id', nullable: true }, subjectType: { type: 'string', nullable: true }, subjectId: { type: 'id', nullable: true } },
              resourceOptions: { relationships: { owner: validDefinition, subject: { belongsToPolymorphic: { types: ['items'], typeField: 'subjectType', idField: 'subjectId' } } } }
            }
            fixture = await createConformanceFixture({ createApi: createSchemaEnrichmentApi, tables, apiOptions: validOptions })
            assert.equal(fixture.api.resources.items.vars.schemaInfo.schemaRelationships.owner[option], validDefinition[option])
          }
        } finally { await fixture?.close() }
      })
    }
  }
})

describe(`Enriched relationship backing names (${storageMode.mode})`, () => {
  // Every test here builds an API that registration refuses, so they share one database.
  const refusals = useRefusalDatabase()
  for (const [type, option] of [['hasMany', 'foreignKey'], ['hasOne', 'foreignKey'], ['manyToMany', 'foreignKey'], ['manyToMany', 'otherKey']]) {
    it(`rejects an array ${type} ${option} introduced by enrichment`, async () => {
      await assert.rejects(createSchemaEnrichmentApi(refusals.knex, {
        hooks: {
          'computedSchema:enrich': {
            functionName: 'invalid-backing-name',
            handler: ({ context }) => {
              context.schemaRelationships.owner = { type, target: 'items', through: 'links', foreignKey: 'ownerId', otherKey: 'itemId', [option]: ['ownerId'] }
            }
          }
        }
      }), new RegExp(`relationship.*items\\.owner.*${option}.*must be a string`, 'i'))
    })
  }
})

describe(`Belongs-to target types (${storageMode.mode})`, () => {
  // Every test here builds an API that registration refuses, so they share one database.
  const refusals = useRefusalDatabase()
  for (const enriched of [false, true]) {
    it(`rejects an array belongsTo target in ${enriched ? 'enriched' : 'authored'} schema`, async () => {
      const definition = { type: 'id', belongsTo: ['items'], as: 'owner', nullable: true }
      const apiOptions = enriched
        ? { hooks: { 'schema:enrich': { functionName: 'invalid-belongs-to', handler: ({ context }) => { context.fields.ownerId = definition } } } }
        : { fields: { ownerId: definition } }
      await assert.rejects(createSchemaEnrichmentApi(refusals.knex, apiOptions), /items\.ownerId.*belongsTo.*must be a string/i)
    })
  }
})

describe(`Enriched polymorphic declarations (${storageMode.mode})`, () => {
  // Every test here builds an API that registration refuses, so they share one database.
  const refusals = useRefusalDatabase()
  const valid = { types: ['items'], typeField: 'subjectType', idField: 'subjectId' }
  for (const [label, override] of [
    ['empty target list', { types: [] }],
    ['string target list', { types: 'items' }],
    ['array target name', { types: [['items']] }],
    ['empty target name', { types: [''] }],
    ['missing discriminator', { typeField: undefined }],
    ['array discriminator', { typeField: ['subjectType'] }],
    ['missing identifier', { idField: undefined }],
    ['array identifier', { idField: ['subjectId'] }]
  ]) {
    it(`rejects a ${label} introduced by enrichment`, async () => {
      await assert.rejects(createSchemaEnrichmentApi(refusals.knex, {
        hooks: {
          'computedSchema:enrich': {
            functionName: 'invalid-polymorphic-shape',
            handler: ({ context }) => {
              context.schemaRelationships.subject = { belongsToPolymorphic: { ...valid, ...override } }
            }
          }
        }
      }), /Invalid polymorphic relationship 'subject' in scope 'items': belongsToPolymorphic\./)
    })
  }
})

describe(`Enriched reverse relationship requirements (${storageMode.mode})`, () => {
  // Every test here builds an API that registration refuses, so they share one database.
  const refusals = useRefusalDatabase()
  for (const [type, missing] of [
    ['hasMany', 'target'], ['hasMany', 'foreignKey'],
    ['hasOne', 'target'], ['hasOne', 'foreignKey'],
    ['manyToMany', 'through'], ['manyToMany', 'foreignKey'], ['manyToMany', 'otherKey']
  ]) {
    it(`rejects ${type} without ${missing} after enrichment`, async () => {
      await assert.rejects(createSchemaEnrichmentApi(refusals.knex, {
        hooks: {
          'computedSchema:enrich': {
            functionName: 'incomplete-reverse-relationship',
            handler: ({ context }) => {
              context.schemaRelationships.owner = { type, target: 'items', through: 'links', foreignKey: 'ownerId', otherKey: 'itemId', [missing]: undefined }
            }
          }
        }
      }), new RegExp(`Invalid ${type} relationship 'owner' in scope 'items':.*${missing}`))
    })
  }
})

describe(`Rejected field namespace declarations (${storageMode.mode})`, () => {
  // Every test here builds an API that registration refuses, so they share one database.
  const refusals = useRefusalDatabase()
  for (const [label, apiOptions] of configurations) {
    it(`rejects a ${label} before compiling away its name`, async () => {
      await assert.rejects(createSchemaEnrichmentApi(refusals.knex, apiOptions), /__proto__|own.*(field|declaration)|prototype.*(map|declaration)/i)
      assert.equal(Object.hasOwn(Object.prototype, 'safe_value'), false)
    })
  }

  for (const [hook, member, definition] of [
    ['schema:enrich', 'fields', field],
    ['schema:enrich', 'queryFields', projection],
    ['searchSchema:enrich', 'fields', search],
    ['computedSchema:enrich', 'fields', computed],
    ['computedSchema:enrich', 'schemaRelationships', relation]
  ]) {
    for (const style of ['own', 'inherited']) {
      it(`rejects ${style} declarations introduced by ${hook}.${member}`, async () => {
        await assert.rejects(createSchemaEnrichmentApi(refusals.knex, {
          hooks: {
            [hook]: {
              functionName: 'inject-invalid-field-name',
              handler: ({ context }) => {
                if (style === 'own') Object.defineProperty(context[member], '__proto__', { value: definition, enumerable: true })
                else Object.setPrototypeOf(context[member], definition)
              }
            }
          }
        }), /__proto__|own.*(field|declaration)|prototype.*(map|declaration)/i)
      })
    }
  }
})

describe('Own include tree properties', () => {
  it('preserves prototype-named segments without mutating inherited objects', () => {
    const tree = parseIncludeTree(['constructor.toString', '__proto__.nested'])
    assert.deepEqual(tree, JSON.parse('{"constructor":{"toString":{}},"__proto__":{"nested":{}}}'))
    assert.equal(Object.getPrototypeOf(tree), Object.prototype)
    assert.equal(Object.hasOwn(Object.prototype, 'nested'), false)
    assert.equal(Object.hasOwn(Object, 'toString'), false)
  })
})

describe(`Field additions and table declaration maps (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({ createApi: createSchemaEnrichmentApi, tables })
  })
  beforeEach(async () => fixture.reset())
  after(async () => fixture?.close())
  for (const style of ['own', 'inherited']) {
    const fields = () => style === 'own' ? named(field) : { __proto__: field }
    it(`rejects ${style} invalid field additions without changing records or published metadata`, async () => {
      const created = await fixture.seed('items', { name: 'Preserved' })
      const schemaInfo = fixture.api.resources.items.vars.schemaInfo
      await assert.rejects(fixture.api.resources.items.addKnexFields({ fields: fields() }), /__proto__|own field declarations/)
      assert.equal(fixture.api.resources.items.vars.schemaInfo, schemaInfo)
      const result = await fixture.api.resources.items.get({ id: created.id })
      assert.equal(result.data.attributes.name, 'Preserved')
      assert.equal(await fixture.count('items'), 1)
    })
    it(`rejects ${style} invalid names in direct storage mapping and migration generation`, () => {
      assert.throws(() => buildStorageInfo({ schemaStructure: fields() }), /__proto__|own field declarations/)
      assert.throws(() => generateKnexMigration('items', { structure: fields() }), /__proto__|own field declarations/)
    })
    it(`rejects ${style} invalid search additions before allocating canonical fields`, { skip: storageMode.mode !== 'anyapi' && 'canonical field allocation exists only in canonical storage; covered by npm run test:anyapi' }, async () => {
      const schemaInfo = fixture.api.resources.items.vars.schemaInfo
      await assert.rejects(fixture.api.resources.items.addKnexFields({ fields: { added: { type: 'string' } }, searchSchema: style === 'own' ? named(search) : { __proto__: search } }), /__proto__|own field declarations/)
      assert.equal(fixture.api.resources.items.vars.schemaInfo, schemaInfo)
      assert.equal(Object.hasOwn(schemaInfo.schemaStructure, 'added'), false)
    })
  }
})

describe(`Resource-name contract (${storageMode.mode})`, () => {
  // Every test here builds an API that registration refuses, so they share one database.
  const refusals = useRefusalDatabase()
  for (const resourceName of ['__proto__', 'constructor', 'prototype']) {
    it(`rejects reserved resource ${resourceName}`, async () => {
      await assert.rejects(createSchemaEnrichmentApi(refusals.knex, { resourceName }), { name: 'TypeError', message: `Invalid name '${resourceName}'` })
    })
  }
  for (const resourceName of ['toString', 'valueOf', 'hasOwnProperty']) {
    it(`uses resource ${resourceName} through its own registered scope`, async () => {
      let fixture
      try {
        fixture = await createConformanceFixture({ createApi: createSchemaEnrichmentApi, tables: { [resourceName]: 'schema_enrichment_items' }, apiOptions: { resourceName } })
        const created = await fixture.seed(resourceName, { name: 'Original' })
        const items = fixture.api.resources[resourceName]
        await items.patch({ id: created.id, document: createJsonApiDocument(resourceName, { name: 'Updated' }) })
        const result = await items.query({ queryParams: { fields: { [resourceName]: 'name' } } })
        assert.equal(result.data[0].type, resourceName)
        assert.deepEqual(result.data[0].attributes, { name: 'Updated' })
      } finally { await fixture?.close() }
    })
  }
})

describe('Canonical registry field namespace', storageMode.only('anyapi', 'the canonical registry exists only in canonical storage'), () => {
  let fixture, registry, tenant
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createSchemaEnrichmentApi,
      tables,
      apiOptions: {
        fields: { ownerId: { type: 'id', belongsTo: 'items', as: 'owner', nullable: true } }
      }
    })
    registry = fixture.api.anyapi.registry
    tenant = fixture.api.anyapi.tenantId
  })
  beforeEach(async () => { await fixture.reset(); await fixture.seed('items', { name: 'Preserved' }) })
  after(async () => fixture?.close())
  it('rejects direct registry allocation before writing metadata', async () => {
    const before = await registry.getDescriptor(tenant, 'items')
    await assert.rejects(registry.allocateField({ tenant, resource: 'items', fieldName: '__proto__', definition: { type: 'string' } }), /__proto__/)
    assert.deepEqual(await registry.getDescriptor(tenant, 'items'), before)
    assert.equal(await fixture.count('items'), 1)
  })
  for (const style of ['own', 'inherited']) {
    it(`rejects ${style} declarations through direct registry registration`, async () => {
      await assert.rejects(registry.registerResource({ tenant, resource: 'invalid', schema: style === 'own' ? named(field) : { __proto__: field } }), /__proto__|own field declarations/)
      assert.equal(await fixture.knex('any_resource_configs').where({ tenant_id: tenant, resource: 'invalid' }).first(), undefined)
    })
  }
  for (const [table, column] of [['any_field_configs', 'field_name'], ['any_relationship_configs', 'alias']]) {
    it(`rejects an invalid persisted ${column} before publishing a descriptor`, async () => {
      const row = await fixture.knex(table).first()
      try {
        await fixture.knex(table).where('id', row.id).update({ [column]: '__proto__' })
        registry.invalidateDescriptor(tenant, 'items')
        await assert.rejects(registry.getDescriptor(tenant, 'items'), /__proto__/)
        assert.equal(await fixture.count('items'), 1)
      } finally {
        await fixture.knex(table).where('id', row.id).update({ [column]: row[column] })
        registry.invalidateDescriptor(tenant, 'items')
        // Restore the pre-test cache state as well as the metadata row.
        await registry.getDescriptor(tenant, 'items')
      }
    })
  }
})

describe(`Null-prototype declaration maps (${storageMode.mode})`, () => {
  it('compiles own schema, search and projection fields', async () => {
    let fixture
    const ownMap = entries => Object.assign(Object.create(null), Object.fromEntries(entries))
    try {
      fixture = await createConformanceFixture({
        createApi: createSchemaEnrichmentApi,
        tables,
        apiOptions: {
          projections: true,
          searchSchema: ownMap([['toString', { type: 'string', actualField: 'name' }]]),
          resourceOptions: {
            schema: ownMap([['name', { type: 'string' }]]),
            queryFields: ownMap([['valueOf', { type: 'string', select: ({ knex, column }) => knex.raw('??', [column('name')]) }]]),
            relationships: Object.create(null)
          }
        }
      })
      await fixture.seed('items', { name: 'Record' })
      const result = await fixture.api.resources.items.query({ queryParams: { filters: { toString: 'Record' }, fields: { items: 'valueOf' } } })
      assert.deepEqual(result.data.map(row => row.attributes), [{ valueOf: 'Record' }])
    } finally { await fixture?.close() }
  })
})

describe(`Prototype-named foreign-key attributes (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createSchemaEnrichmentApi,
      tables,
      apiOptions: {
        fields: { constructor: { type: 'id', nullable: true, belongsTo: 'items', as: 'owner', storage: { column: 'owner_id' } } }
      }
    })
  })
  beforeEach(async () => fixture.reset())
  after(async () => fixture?.close())
  it('rejects direct foreign-key attributes instead of silently omitting them', async () => {
    await assert.rejects(fixture.api.resources.items.post({ document: createJsonApiDocument('items', { name: 'Record', constructor: '1' }) }), error => assertWriteFailure(error, { type: RestApiValidationError, outcome: 'rolledBack' }))
    assert.equal(await fixture.count('items'), 0)
  })
})

for (const alias of ['constructor', 'toString', 'prototype']) {
  describe(`Own relationship alias ${alias} (${storageMode.mode})`, () => {
    let fixture, parent, child
    before(async () => {
      fixture = await createConformanceFixture({
        createApi: createSchemaEnrichmentApi,
        tables,
        apiOptions: {
          fields: { ownerId: { type: 'id', belongsTo: 'items', as: alias, nullable: true, search: true } }
        }
      })
    })
    beforeEach(async () => {
      await fixture.reset()
      parent = await fixture.seed('items', { name: 'Parent' })
      child = await fixture.seed('items', { name: 'Child' }, { [alias]: { data: { type: 'items', id: parent.id } } })
    })
    after(async () => fixture?.close())
    it('builds nested include paths without adding properties to inherited functions', async () => {
      const inherited = Object.prototype[alias]
      const before = inherited && Object.getOwnPropertyDescriptor(inherited, alias)
      try {
        const root = await fixture.seed('items', { name: 'Root' })
        await fixture.api.resources.items.patch({
          id: parent.id,
          format: 'jsonapi',
          returning: 'none',
          document: { data: { type: 'items', id: parent.id, relationships: { [alias]: { data: { type: 'items', id: root.id } } } } }
        })
        const result = await fixture.api.resources.items.get({ id: child.id, format: 'jsonapi', queryParams: { include: [`${alias}.${alias}`] } })
        assert.deepEqual(result.included.map(row => row.attributes.name).sort(), ['Parent', 'Root'])
        if (inherited) assert.deepEqual(Object.getOwnPropertyDescriptor(inherited, alias), before)
      } finally {
        if (inherited) {
          if (before) Object.defineProperty(inherited, alias, before)
          else delete inherited[alias]
        }
      }
    })
    for (const format of ['jsonapi', 'plain']) {
      it(`reads and includes the declared relationship (${format})`, async () => {
        const result = await fixture.api.resources.items.get({ id: child.id, format, queryParams: { include: [alias], fields: { items: `name,${alias}` } } })
        if (format === 'jsonapi') {
          assert.equal(Object.hasOwn(result.data.relationships, alias), true)
          assert.deepEqual(result.data.relationships[alias].data, { type: 'items', id: parent.id })
          assert.equal(result.included[0].attributes.name, 'Parent')
        } else {
          assert.equal(Object.hasOwn(result, alias), true)
          assert.equal(result[alias].id, parent.id)
          assert.equal(result[alias].name, 'Parent')
        }
      })
      it(`filters through the declared relationship alias (${format})`, async () => {
        const result = await fixture.api.resources.items.query({ format, queryParams: { filters: { [alias]: parent.id } } })
        assert.deepEqual(result.data.map(row => row.id), [child.id])
      })
    }
  })
}

describe(`Nested JSON property names (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({ createApi: createSchemaEnrichmentApi, tables, apiOptions: { fields: { payload: { type: 'object' }, entries: { type: 'array' } } } })
  })
  beforeEach(async () => fixture.reset())
  after(async () => fixture?.close())
  for (const format of ['jsonapi', 'plain']) {
    it(`preserves prototype-named JSON values through writes and reads (${format})`, async () => {
      const payload = JSON.parse('{"__proto__":{"nested":true},"constructor":{"prototype":{"x":1}},"toString":"literal"}')
      const data = { name: 'Record', payload, entries: [payload] }
      const inputRecord = format === 'plain' ? data : createJsonApiDocument('items', data)
      const created = await fixture.api.resources.items.post({ format, returning: 'full', [format === 'plain' ? 'data' : 'document']: inputRecord })
      const id = format === 'plain' ? created.id : created.data.id
      for (const method of ['get', 'patch', 'put']) {
        const result = await fixture.api.resources.items[method]({ id, format, ...(method === 'get' ? {} : { returning: 'full', [format === 'plain' ? 'data' : 'document']: inputRecord }) })
        const attributes = format === 'plain' ? result : result.data.attributes
        assert.deepEqual(attributes.payload, payload)
        assert.deepEqual(attributes.entries, [payload])
        assert.equal(Object.getPrototypeOf(attributes.payload), Object.prototype)
        assert.equal(Object.hasOwn(attributes.payload, '__proto__'), true)
      }
      assert.equal(Object.hasOwn(Object.prototype, 'nested'), false)
      assert.equal(Object.hasOwn(Object.prototype, 'x'), false)
    })
  }
})

describe(`Polymorphic prototype-named resources and aliases (${storageMode.mode})`, () => {
  let fixture, parent, child
  const resourceName = 'toString'
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createSchemaEnrichmentApi,
      tables: { [resourceName]: 'schema_enrichment_items' },
      apiOptions: {
        resourceName,
        fields: { ownerType: { type: 'string', nullable: true }, ownerId: { type: 'id', nullable: true } },
        resourceOptions: { relationships: { constructor: { belongsToPolymorphic: { types: [resourceName], typeField: 'ownerType', idField: 'ownerId' } } } }
      }
    })
    parent = await fixture.seed(resourceName, { name: 'Parent' })
    child = await fixture.seed(resourceName, { name: 'Child' }, { constructor: { data: { type: resourceName, id: parent.id } } })
  })
  after(async () => fixture?.close())
  for (const format of ['jsonapi', 'plain']) {
    it(`includes a polymorphic resource whose type is inherited on ordinary objects (${format})`, async () => {
      const result = await fixture.api.resources[resourceName].get({ id: child.id, format, queryParams: { include: ['constructor'] } })
      const included = format === 'plain' ? result.constructor : result.included[0]
      assert.equal(included.id, parent.id)
      assert.equal(format === 'plain' ? included.name : included.attributes.name, 'Parent')
    })
    it(`preserves the empty-relationship representation for a prototype-named alias (${format})`, async () => {
      const result = await fixture.api.resources[resourceName].get({ id: parent.id, format, queryParams: { include: ['constructor'] } })
      if (format === 'plain') assert.equal(Object.hasOwn(result, 'constructor'), false)
      else assert.deepEqual(result.data.relationships.constructor.data, null)
    })
  }
})

describe(`Relationship and projection declaration refusals (${storageMode.mode})`, () => {
  // Every test here builds an API that registration refuses, so they share one database.
  const database = useRefusalDatabase()

  const select = ({ knex }) => knex.raw('?', ['x'])
  const relationship = (name, definition) => ({ relationships: { [name]: definition } })
  const polymorphic = override => relationship('subject', { belongsToPolymorphic: { types: ['items'], typeField: 'subjectType', idField: 'subjectId', ...override } })
  for (const [label, options, message] of [
    ['a belongsTo without as', { schema: { ownerId: { type: 'id', belongsTo: 'items', nullable: true } } },
      "Field 'ownerId' in resource 'items' has belongsTo: 'items' but is missing the required 'as' property. The 'as' property defines the relationship name used in JSON:API payloads. Example: ownerId: { type: 'id', belongsTo: 'items', as: 'ownerId' }"],
    // The namespace check refuses it before compileQueryFields would.
    ['queryFields that are not an object', { queryFields: [] }, "Invalid query fields in 'items': Expected an object with own field declarations and a plain or null prototype."],
    ['a query field that is not an object', { queryFields: { total: 5 } }, "Query field 'total' in scope 'items' must be an object."],
    ['a query field named like a schema field', { queryFields: { name: { type: 'string', select } } }, "Query field 'name' in scope 'items' conflicts with an existing schema, computed, or relationship name."],
    ['a query field without a type', { queryFields: { total: { select } } }, "Query field 'total' in scope 'items' must have a type."],
    ['a query field without select()', { queryFields: { total: { type: 'string' } } }, "Query field 'total' in scope 'items' must define a select() function."],
    ['a hasMany without target', relationship('kids', { type: 'hasMany', foreignKey: 'parentId' }),
      "Invalid hasMany relationship 'kids' in scope 'items': hasMany relationship requires 'target' to be specified."],
    ['a hasMany without foreignKey', relationship('kids', { type: 'hasMany', target: 'items' }),
      "Invalid hasMany relationship 'kids' in scope 'items': hasMany relationship requires foreignKey to be specified. Add foreignKey: '<field_name>' to the relationship definition."],
    ['a relationship type that is not one', relationship('kids', { type: 'hasmany', target: 'items', foreignKey: 'parentId' }),
      "Invalid relationship 'items.kids': type must be one of hasOne, hasMany, manyToMany, got 'hasmany'. A belongsTo is declared on its foreign key field (belongsTo with as), and a polymorphic one with belongsToPolymorphic."],
    ['a belongsTo declared among relationships', relationship('owner', { type: 'belongsTo', target: 'items' }),
      "Invalid relationship 'items.owner': type must be one of hasOne, hasMany, manyToMany, got 'belongsTo'. A belongsTo is declared on its foreign key field (belongsTo with as), and a polymorphic one with belongsToPolymorphic."],
    ['a relationship without a type', relationship('kids', { target: 'items', foreignKey: 'parentId' }),
      "Invalid relationship 'items.kids': type must be one of hasOne, hasMany, manyToMany, got none."],
    ['a relationship that is not an object', relationship('owner', null),
      "Invalid relationship 'items.owner': its definition must be an object, such as { type: 'hasMany', target: '<resource>', foreignKey: '<field>' }"],
    ['a hasOne without target', relationship('kid', { type: 'hasOne', foreignKey: 'parentId' }),
      "Invalid hasOne relationship 'kid' in scope 'items': hasOne relationship requires 'target' to be specified."],
    ['a hasOne without foreignKey', relationship('kid', { type: 'hasOne', target: 'items' }),
      "Invalid hasOne relationship 'kid' in scope 'items': hasOne relationship requires foreignKey to be specified. Add foreignKey: '<field_name>' to the relationship definition."],
    ['a manyToMany without through', relationship('tags', { type: 'manyToMany', target: 'items', foreignKey: 'itemId', otherKey: 'tagId' }),
      "Invalid manyToMany relationship 'tags' in scope 'items': manyToMany relationship requires 'through' table to be specified"],
    ['a manyToMany without foreignKey', relationship('tags', { type: 'manyToMany', target: 'items', through: 'items', otherKey: 'tagId' }),
      "Invalid manyToMany relationship 'tags' in scope 'items': manyToMany relationship requires foreignKey to be specified. Add foreignKey: '<field_name>' to the manyToMany configuration."],
    ['a manyToMany without otherKey', relationship('tags', { type: 'manyToMany', target: 'items', through: 'items', foreignKey: 'itemId' }),
      "Invalid manyToMany relationship 'tags' in scope 'items': manyToMany relationship requires otherKey to be specified. Add otherKey: '<field_name>' to the manyToMany configuration."],
    ['polymorphic types that are empty', polymorphic({ types: [] }), "Invalid polymorphic relationship 'subject' in scope 'items': belongsToPolymorphic.types must be a non-empty array"],
    ['polymorphic types that hold an empty name', polymorphic({ types: ['items', ''] }), "Invalid polymorphic relationship 'subject' in scope 'items': belongsToPolymorphic.types must contain non-empty strings"],
    ['a polymorphic relationship without typeField', polymorphic({ typeField: undefined }), "Invalid polymorphic relationship 'subject' in scope 'items': belongsToPolymorphic.typeField must be specified"],
    ['a polymorphic relationship without idField', polymorphic({ idField: undefined }), "Invalid polymorphic relationship 'subject' in scope 'items': belongsToPolymorphic.idField must be specified"],
    ['a polymorphic type that is not registered', polymorphic({ types: ['items', 'ghosts'] }), "Invalid polymorphic relationship 'subject' in scope 'items': Polymorphic type 'ghosts' is not a registered scope"]
  ]) {
    it(`refuses ${label}`, async () => {
      await assert.rejects(registerSchemaDeclaration(database.knex, options), error => {
        assert.ok(error.message.startsWith(message), `${error.message}\nexpected it to start with\n${message}`)
        return true
      })
    })
  }
})
