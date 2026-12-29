import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { storageMode } from './helpers/storage-mode.js'
import { buildJsonApiResponse } from '../plugins/core/lib/querying/knex-json-api-transformers-querying.js'
import { toJsonApiRecordWithBelongsTo } from '../plugins/core/lib/querying-writing/knex-json-api-transformers.js'
import { normalizeAttributes } from '../plugins/core/lib/querying-writing/database-value-normalizers.js'

// The work a read does that only the schema decides is done once per read, and
// what each row needs once per row: these count it at two sizes.
const SIZES = [5, 500]
// Every item of the group is included, not the default include limit's first 20.
const groupOptions = { relationships: { items: { type: 'hasMany', target: 'items', foreignKey: 'groupId', include: { limit: null } } } }
const MAPS = ['schemaStructure', 'schemaRelationships', 'computed', 'queryFields']
const READS = ['foreignKeyFields', 'storageInfo', 'autofilter']

// A view of `schemaInfo` that counts enumerations of its maps and reads of the named properties into `counts`.
function countingSchemaInfo (schemaInfo, type, counts) {
  const add = name => { counts[name] = (counts[name] || 0) + 1 }
  const maps = Object.fromEntries(MAPS.filter(name => schemaInfo[name] && typeof schemaInfo[name] === 'object').map(name => [
    name, new Proxy(schemaInfo[name], { ownKeys (target) { add(`${type}.${name} enumerations`); return Reflect.ownKeys(target) } })
  ]))
  return new Proxy(schemaInfo, {
    get (target, key, receiver) {
      if (READS.includes(key)) add(`${type}.${key} reads`)
      return Object.hasOwn(maps, key) ? maps[key] : Reflect.get(target, key, receiver)
    }
  })
}

// Counts while `work` runs, with fresh counting views, so nothing found before the work is reused.
async function schemaWork (api, types, work) {
  const counts = {}
  const originals = types.map(type => [type, api.resources[type].vars.schemaInfo])
  for (const [type, schemaInfo] of originals) api.resources[type].vars.schemaInfo = countingSchemaInfo(schemaInfo, type, counts)
  try {
    await work()
  } finally {
    for (const [type, schemaInfo] of originals) api.resources[type].vars.schemaInfo = schemaInfo
  }
  return counts
}

// Visits of map callbacks that answer each element's type: the walk a diagnostic of included types makes.
async function typeListVisits (work) {
  const map = Array.prototype.map
  let visits = 0
  // eslint-disable-next-line no-extend-native
  Array.prototype.map = function (...args) {
    const result = map.apply(this, args)
    if (this.length > 0 && result.every((value, index) => typeof value === 'string' && value === this[index]?.type)) visits += this.length
    return result
  }
  try { await work() } finally {
    // eslint-disable-next-line no-extend-native
    Array.prototype.map = map
  }
  return visits
}

// Diagnostic formatter runs: each formats into a WeakSet of the values it has seen.
async function formatterRuns (work) {
  const Original = globalThis.WeakSet
  let runs = 0
  globalThis.WeakSet = class extends Original { constructor (...args) { super(...args); runs++ } }
  try { await work() } finally { globalThis.WeakSet = Original }
  return runs
}

const seedItems = async (fixture, size) => {
  await fixture.reset()
  const group = await fixture.seed('groups', { name: 'Only group' })
  await fixture.api.resources.items.postMany({
    document: {
      data: Array.from({ length: size }, (_, index) => ({
        type: 'items',
        attributes: { name: `Item ${index}`, secret: 's', internal: 'i' },
        relationships: { group: { data: { type: 'groups', id: group.id } } }
      }))
    },
    returning: 'none'
  })
  return group
}

describe(`Per-row work of reads (${storageMode.mode})`, () => {
  let fixture
  const bySize = new Map()
  before(async () => {
    // A logger that writes errors and warnings only, as an application's often does.
    fixture = await createConformanceFixture({ apiOptions: { queryMaxLimit: 1000, groupOptions, logging: { logger: { warn () {}, error () {} } } } })
    for (const size of SIZES) {
      const group = await seedItems(fixture, size)
      const { items, groups } = fixture.api.resources
      const itemsWithGroup = () => items.query({ queryParams: { include: ['group'], page: { size } } })
      const groupWithItems = () => groups.get({ id: group.id, queryParams: { include: ['items'] } })
      const itemsRead = await itemsWithGroup()
      assert.equal(itemsRead.data.length, size)
      assert.equal(itemsRead.included.length, 1)
      assert.equal((await groupWithItems()).included.length, size)
      bySize.set(size, {
        itemsWithGroup: await schemaWork(fixture.api, ['items', 'groups'], itemsWithGroup),
        groupWithItems: await schemaWork(fixture.api, ['items', 'groups'], groupWithItems),
        typeListVisits: await typeListVisits(async () => { await itemsWithGroup(); await groupWithItems() }),
        formatterRuns: await formatterRuns(async () => {
          await itemsWithGroup()
          await items.query({ queryParams: { filters: { name: 'Item 1', active: true, rank: 1 }, page: { size } } })
        })
      })
    }
  })
  after(async () => { await fixture?.close() })

  const enumerations = counts => Object.fromEntries(Object.entries(counts).filter(([name]) => name.endsWith('enumerations')))

  it('enumerates each schema map as often at 500 rows as at 5, in a query with an include', t => {
    const [small, large] = SIZES.map(size => enumerations(bySize.get(size).itemsWithGroup))
    t.diagnostic(`5 rows: ${JSON.stringify(small)}; 500 rows: ${JSON.stringify(large)}`)
    assert.deepEqual(large, small, `5 rows: ${JSON.stringify(small)}; 500 rows: ${JSON.stringify(large)}`)
  })

  it('enumerates each schema map as often for 500 included rows as for 5', t => {
    const [small, large] = SIZES.map(size => enumerations(bySize.get(size).groupWithItems))
    t.diagnostic(`5 rows: ${JSON.stringify(small)}; 500 rows: ${JSON.stringify(large)}`)
    assert.deepEqual(large, small, `5 rows: ${JSON.stringify(small)}; 500 rows: ${JSON.stringify(large)}`)
  })

  it('converts a belongs-to target that every row names once, and asks once whether its link needs a read', t => {
    for (const name of ['groups.foreignKeyFields reads', 'groups.autofilter reads']) {
      const [small, large] = SIZES.map(size => bySize.get(size).itemsWithGroup[name] || 0)
      t.diagnostic(`${name}: ${small} at 5 rows, ${large} at 500`)
      assert.equal(large, small, `${name}: ${small} at 5 rows, ${large} at 500`)
    }
  })

  it('builds no diagnostic for a level the logger does not write, whatever the rows and filters', t => {
    for (const size of SIZES) {
      t.diagnostic(`${size} rows: ${bySize.get(size).typeListVisits} type-list visits, ${bySize.get(size).formatterRuns} formatter runs`)
      assert.equal(bySize.get(size).typeListVisits, 0, `type-list visits at ${size} rows`)
      assert.equal(bySize.get(size).formatterRuns, 0, `diagnostic formatter runs at ${size} rows`)
    }
  })
})

describe(`Row conversion translates each row once (${storageMode.mode})`, storageMode.only('knex', 'the table transformers convert table rows'), () => {
  let fixture
  before(async () => { fixture = await createConformanceFixture({ storage: 'knex' }) })
  after(async () => { await fixture?.close() })

  const rows = size => Array.from({ length: size }, (_, index) => ({ id: index + 1, name: `Item ${index}`, note: null, groupId: 1 }))
  async function conversionWork (convert, size) {
    const counts = {}
    const scope = { vars: { schemaInfo: countingSchemaInfo(fixture.api.resources.items.vars.schemaInfo, 'items', counts) } }
    const converted = await convert(scope, rows(size))
    return { counts, converted }
  }

  for (const [name, convert] of [
    ['a response', (scope, records) => buildJsonApiResponse(scope, records, [], false, 'items', { queryParams: {} }).then(response => response.data)],
    ['a minimal read', (scope, records) => records.map(record => toJsonApiRecordWithBelongsTo(scope, record, 'items'))]
  ]) {
    it(`converts the rows of ${name} with one translation each and one look at the schema`, async t => {
      const [small, large] = await Promise.all(SIZES.map(size => conversionWork(convert, size)))
      t.diagnostic(`5 rows: ${JSON.stringify(small.counts)}; 500 rows: ${JSON.stringify(large.counts)}`)
      assert.deepEqual(large.converted[0].relationships.group.data, { type: 'groups', id: '1' })
      assert.deepEqual(large.converted[0].attributes, { name: 'Item 0', note: null })
      for (const [index, size] of SIZES.entries()) {
        const { counts } = [small, large][index]
        // A translation from storage reads the compiled storage info twice (getStorageInfo).
        assert.equal(counts['items.storageInfo reads'], 2 * size, `translations of ${size} rows: ${JSON.stringify(counts)}`)
      }
      assert.deepEqual(enumerationsOf(large.counts), enumerationsOf(small.counts))
    })
  }
  const enumerationsOf = counts => Object.fromEntries(Object.entries(counts).filter(([key]) => key.endsWith('enumerations')))
})

describe(`AnyAPI minimal reads (${storageMode.mode})`, storageMode.only('anyapi', 'minimal reads of the canonical table'), () => {
  let fixture
  const bySize = new Map()
  before(async () => {
    fixture = await createConformanceFixture({ storage: 'anyapi', apiOptions: { queryMaxLimit: 1000 } })
    for (const size of SIZES) {
      await seedItems(fixture, size)
      const { api, knex } = fixture
      const ids = (await api.resources.items.query({ queryParams: { page: { size } } })).data.map(item => item.id)
      const context = () => ({ scopeName: 'items', db: knex, schemaInfo: api.resources.items.vars.schemaInfo, queryParams: {} })
      const widths = []
      const statements = []
      const capture = (result, query) => {
        if (!/any_records/.test(query.sql) || !result || typeof result !== 'object') return
        statements.push(query.sql)
        // A list read answers its rows; a single read (first()) answers its row.
        for (const row of Array.isArray(result) ? result : [result]) widths.push(Object.keys(row).length)
      }
      let minimal
      knex.on('query-response', capture)
      let queryFieldEnumerations
      try {
        const counts = await schemaWork(api, ['items'], async () => {
          minimal = await api.helpers.dataGetMinimal({ scopeName: 'items', context: context(), ids })
          await api.helpers.dataGetMinimal({ scopeName: 'items', context: { ...context(), id: ids[0] } })
        })
        queryFieldEnumerations = counts['items.queryFields enumerations'] || 0
      } finally { knex.off('query-response', capture) }
      assert.equal(minimal.length, size)
      assert.deepEqual(minimal.find(record => record.id === ids[0]).relationships.group.data.type, 'groups')
      bySize.set(size, { widths, statements, queryFieldEnumerations, minimal })
    }
  })
  after(async () => { await fixture?.close() })

  it('reads the descriptor\'s own columns, never every slot of the canonical table', t => {
    const { descriptor } = fixture.api.resources.items.vars.schemaInfo
    const columns = new Set(['id', descriptor.canonical.logicalIdColumn, ...Object.keys(descriptor.reverseAttributes),
      ...Object.values(descriptor.belongsTo).flatMap(info => [info.idColumn, info.typeColumn].filter(Boolean))])
    for (const size of SIZES) {
      const { widths, statements } = bySize.get(size)
      t.diagnostic(`${size} rows: ${widths.length} canonical rows read, widest ${Math.max(...widths)} columns, ${widths.reduce((sum, width) => sum + width, 0)} values; the descriptor has ${columns.size} columns`)
      assert.equal(widths.length, size + 1, `canonical rows read at ${size} rows: ${statements.join(' | ')}`)
      assert.deepEqual(statements.filter(sql => /any_records[`"]?\.\*/.test(sql)), [], `statements at ${size} rows`)
      assert.ok(Math.max(...widths) <= columns.size, `widest canonical row at ${size} rows: ${Math.max(...widths)} columns, the descriptor has ${columns.size}`)
    }
  })

  it('answers the same minimal records, finding the extra columns a row may keep once, not per row', t => {
    const [small, large] = SIZES.map(size => bySize.get(size).queryFieldEnumerations)
    t.diagnostic(`query field enumerations: ${small} at 5 rows, ${large} at 500`)
    assert.equal(large, small, `query field enumerations: ${small} at 5 rows, ${large} at 500`)
    const record = bySize.get(5).minimal[0]
    assert.deepEqual(Object.keys(record.attributes).sort(), ['active', 'internal', 'name', 'note', 'rank', 'score', 'secret'])
  })
})

describe(`File handle normalization (${storageMode.mode})`, storageMode.only('knex', 'normalizes values without storage'), () => {
  const schemaStructure = { attachment: { type: 'file' } }
  // TextDecoder constructions while `rows` stored file handles are normalized.
  const decoders = (rows) => {
    const Original = globalThis.TextDecoder
    let constructed = 0
    globalThis.TextDecoder = class extends Original { constructor (...args) { super(...args); constructed++ } }
    try {
      const values = Array.from({ length: rows }, (_, index) => normalizeAttributes({ attachment: Buffer.from(`files/é-${index}.txt`) }, schemaStructure).attachment)
      assert.equal(values.at(-1), `files/é-${rows - 1}.txt`)
    } finally { globalThis.TextDecoder = Original }
    return constructed
  }

  it('decodes every row\'s file handle without building a decoder per row', t => {
    const counts = [decoders(10), decoders(100)]
    t.diagnostic(`decoders built: ${counts[0]} for 10 rows, ${counts[1]} for 100`)
    assert.deepEqual(counts, [0, 0])
    assert.throws(() => normalizeAttributes({ attachment: Buffer.from([0xff, 0xfe]) }, schemaStructure, { resourceType: 'items' }), /Invalid database file handle 'items.attachment'/)
    assert.equal(normalizeAttributes({ attachment: Buffer.from('after.txt') }, schemaStructure).attachment, 'after.txt')
  })
})
