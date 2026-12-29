import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { generateNKeysBetween } from 'fractional-indexing'
import { createConformanceFixture } from './fixtures/conformance.js'
import { analyzeSeededTables, createPositioningApi, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { databaseClient } from './helpers/test-database.js'
import { PositioningPlugin } from '../plugins/core/rest-api-positioning-plugin.js'
import { hasKnexTableIndex, introspectKnexTableSnapshot, listKnexIndexKeyColumns, normalizeRows } from '../plugins/core/lib/dbIntrospection.js'
import { createStorageAdapter } from '../plugins/core/lib/storage/storage-adapter.js'
import * as anyapiSchema from '../plugins/core/lib/anyapi/schema-utils.js'

const tables = { tasks: 'positioning_tasks', categories: 'positioning_categories', projects: 'positioning_projects', items: 'positioning_items' }
const taskTable = tables.tasks
const indexName = `idx_${taskTable}_positioning`
const excludeResources = ['categories', 'projects', 'items']

function positionedApi (warnings, options = {}) {
  return {
    beforeResources: async api => {
      if (warnings) api.log.warn = message => { warnings.push(message) }
      await api.use(PositioningPlugin, { filters: ['category'], excludeResources, autoIndex: true, ...options })
    }
  }
}

async function indexColumns (knex, name) {
  if (!await hasKnexTableIndex(knex, taskTable, name)) return null
  return (await introspectKnexTableSnapshot(knex, { tableName: taskTable })).indexes.find(index => index.name === name).columns
}

async function dropPositionIndex (knex) {
  if (!await hasKnexTableIndex(knex, taskTable, indexName)) return
  await knex.schema.table(taskTable, table => table.dropIndex([], indexName))
}

// Registers the positioned resources again against the tables the fixture created.
const reregister = (knex, warnings, options) => {
  const { beforeResources } = positionedApi(warnings, options)
  return createPositioningApi(knex, {
    apiName: 'positioning-reregistered',
    beforeResources: async api => {
      await beforeResources(api)
      await api.customize({ methods: { createKnexTable: () => {} } })
    }
  })
}

const scanNodes = plan => [plan, ...(plan.Plans || []).flatMap(scanNodes)]
const tablesOf = node => {
  if (!node || typeof node !== 'object') return []
  return [...(node.table ? [node.table] : []), ...Object.values(node).flatMap(value => Array.isArray(value) ? value.flatMap(tablesOf) : tablesOf(value))]
}

// The index the neighbour read uses, whether it sorts, and the rows it reads.
async function neighbourPlan (knex, { sql: captured, bindings }, indexName) {
  // PostgreSQL statements arrive numbered ($1, $2...), in binding order.
  const sql = captured.replace(/\$\d+/g, '?')
  if (databaseClient === 'better-sqlite3') {
    const details = normalizeRows(await knex.raw(`EXPLAIN QUERY PLAN ${sql}`, bindings)).map(row => row.detail)
    return { indexed: Boolean(indexName) && details.some(detail => detail.includes(indexName)), sorts: details.some(detail => /TEMP B-TREE/.test(detail)), rows: null, used: details.map(detail => /INDEX (\S+)/.exec(detail)?.[1]).filter(Boolean), details }
  }
  if (databaseClient === 'pg') {
    return knex.transaction(async trx => {
      const [{ 'QUERY PLAN': [{ Plan: plan }] }] = normalizeRows(await trx.raw(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, bindings))
      const nodes = scanNodes(plan)
      const rows = nodes.filter(node => /Scan/.test(node['Node Type']))
        .reduce((total, node) => total + (node['Actual Rows'] + (node['Rows Removed by Filter'] || 0)) * node['Actual Loops'], 0)
      return { indexed: Boolean(indexName) && nodes.some(node => node['Index Name'] === indexName), sorts: nodes.some(node => node['Node Type'] === 'Sort'), rows, used: nodes.map(node => node['Index Name']).filter(Boolean), details: plan }
    })
  }
  const [{ version }] = normalizeRows(await knex.raw('select version() as version'))
  if (!/mariadb/i.test(version)) {
    const [row] = normalizeRows(await knex.raw(`EXPLAIN FORMAT=JSON ${sql}`, bindings))
    const plan = JSON.parse(Object.values(row)[0])
    return { indexed: Boolean(indexName) && tablesOf(plan).some(table => table.key === indexName), sorts: JSON.stringify(plan).includes('"using_filesort": true'), rows: null, details: plan }
  }
  return knex.transaction(async trx => {
    const [row] = normalizeRows(await trx.raw(`ANALYZE FORMAT=JSON ${sql}`, bindings))
    const plan = JSON.parse(Object.values(row)[0])
    const read = tablesOf(plan)
    return {
      indexed: Boolean(indexName) && read.some(table => table.key === indexName),
      sorts: /"filesort"|"read_sorted_file"/.test(JSON.stringify(plan)),
      rows: read.reduce((total, table) => total + (table.r_rows ?? 0) * (table.r_loops ?? 1), 0),
      used: read.map(table => table.key).filter(Boolean),
      details: plan
    }
  })
}

// Seeds a group of `size` rows and another of twice that, then appends, places before the middle row and places first
// in one of them, and returns the plan of each neighbour read those writes ran.
async function neighbourPlans (fixture, size, { table, indexName }) {
  await fixture.reset()
  const group = (await fixture.seed('categories', { name: 'Group' })).id
  const other = (await fixture.seed('categories', { name: 'Other group' })).id
  // The other group's keys sort below and above this group's, so a read that walks the position
  // alone passes all of them before it reaches a row of this group.
  const keys = generateNKeysBetween(null, null, 3 * size)
  const records = keys.map((position, index) => {
    const own = index >= size && index < 2 * size
    return { id: String((own ? 100000 - size : 200000) + index), title: `Task ${index}`, category_id: own ? group : other, position }
  })
  for (let start = 0; start < records.length; start += 500) {
    await seedStorageAdapterRecords(fixture.knex, fixture.api.resources.tasks.vars.schemaInfo, records.slice(start, start + 500))
  }
  await analyzeSeededTables(fixture.knex)
  const reads = []
  // The neighbour reads select the position column as `position`; visibility checks read ids only.
  const record = query => { if (/order by/i.test(query.sql) && /\bas ["`]?position["`]?/i.test(query.sql) && query.sql.includes(table)) reads.push({ sql: query.sql, bindings: query.bindings }) }
  fixture.knex.on('query', record)
  try {
    const post = data => fixture.api.resources.tasks.post({ data: { title: 'Placed', category: group, ...data }, format: 'plain', returning: 'minimal' })
    await post({})
    await post({ beforeId: String(100000 + size / 2) })
    await post({ beforeId: 'FIRST' })
  } finally { fixture.knex.removeListener('query', record) }
  // The last row for the append, the row below the target, and the first row with the row below it.
  assert.equal(reads.length, 4, reads.map(read => read.sql).join('\n'))
  const plans = []
  for (const read of reads) plans.push(await neighbourPlan(fixture.knex, read, indexName))
  return plans
}

describe(`Positioning indexes (${storageMode.mode})`, storageMode.only('knex', 'the positioning index is a table index; canonical storage keeps positions in shared slots'), () => {
  let fixture
  const warnings = []
  before(async () => {
    fixture = await createConformanceFixture({ createApi: createPositioningApi, apiOptions: positionedApi(warnings), tables })
  })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })

  it('builds the positioning index with a table createKnexTable creates', async () => {
    assert.deepEqual(await indexColumns(fixture.knex, indexName), ['category_id', 'position'])
  })

  it('reads a write\'s neighbours through the positioning index, the same few rows for a group of 20 and of 2,000', async () => {
    const plans = {}
    for (const size of [20, 2000]) plans[size] = await neighbourPlans(fixture, size, { table: taskTable, indexName })
    for (const [index, plan] of plans[2000].entries()) {
      const shown = JSON.stringify(plan.details)
      assert.equal(plan.indexed, true, `uses ${indexName}: ${shown}`)
      assert.equal(plan.sorts, false, `reads in index order, without a sort: ${shown}`)
      if (plan.rows !== null) assert.ok(plan.rows <= plans[20][index].rows, `reads ${plan.rows} rows for 2,000, ${plans[20][index].rows} for 20: ${shown}`)
    }
    assert.deepEqual(warnings.filter(message => /no index on the column serves/.test(message)), [])
  })

  it('builds a missing index on an existing table without blocking its writes', async () => {
    await dropPositionIndex(fixture.knex)
    const statements = []
    const record = query => { if (/index/i.test(query.sql) && !/^\s*select|^pragma/i.test(query.sql)) statements.push(query.sql) }
    fixture.knex.on('query', record)
    try { await reregister(fixture.knex) } finally { fixture.knex.removeListener('query', record) }
    assert.deepEqual(await indexColumns(fixture.knex, indexName), ['category_id', 'position'])
    const build = statements.find(sql => /create index|add index/i.test(sql))
    assert.ok(build, statements.join('\n'))
    if (databaseClient === 'pg') assert.match(build, /create index concurrently/i)
    if (databaseClient === 'mysql2') assert.match(build, /algorithm\s*=\s*inplace,\s*lock\s*=\s*none/i)
  })

  it('logs a failed index build and still registers the resource, whose writes keep positioning', async t => {
    await dropPositionIndex(fixture.knex)
    const query = fixture.knex.client.query
    const builds = []
    t.mock.method(fixture.knex.client, 'query', function (connection, statement, ...args) {
      if (/create index|add index/i.test(statement.sql)) {
        builds.push(statement.sql)
        return Promise.reject(new Error('Index build failed'))
      }
      return query.call(this, connection, statement, ...args)
    })
    const reported = []
    const api = await reregister(fixture.knex, reported)
    t.mock.restoreAll()
    assert.equal(builds.length, 1, builds.join('\n'))
    assert.deepEqual(reported.filter(message => /positioning/i.test(message)), ['Could not create positioning index for tasks: Index build failed'])
    assert.equal(await indexColumns(fixture.knex, indexName), null)
    const category = (await fixture.seed('categories', { name: 'Group' })).id
    const created = await api.resources.tasks.post({ data: { title: 'After a failed build', category }, format: 'plain' })
    assert.equal(created.position, 'a0')
  })

  it('reports a positioning index whose columns no longer match the groups, and leaves it', async () => {
    await dropPositionIndex(fixture.knex)
    await fixture.knex.schema.table(taskTable, table => table.index(['category_id', 'position'], indexName))
    const reported = []
    await reregister(fixture.knex, reported, { filters: ['version'] })
    assert.deepEqual(await indexColumns(fixture.knex, indexName), ['category_id', 'position'])
    const stale = reported.filter(message => message.includes(indexName))
    assert.equal(stale.length, 1, reported.join('\n'))
    assert.match(stale[0], new RegExp(`${indexName} on ${taskTable} has columns \\(category_id, position\\), but positioning reads tasks by \\(version, position\\)`))
  })
})

describe('Positioning on a column without a bytewise collation', { skip: databaseClient !== 'mysql2' && 'a MySQL-family collation case' }, () => {
  let fixture
  const warnings = []
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createPositioningApi, apiOptions: positionedApi(warnings), tables, databaseOptions: { mysqlCollation: 'utf8mb4_general_ci' }
    })
  })
  after(async () => { await fixture?.close() })

  it('keeps binary comparisons, so keys that differ only in case stay ordered, and says no index serves them', async () => {
    const category = (await fixture.seed('categories', { name: 'Group' })).id
    const post = data => fixture.api.resources.tasks.post({ data: { category, ...data }, format: 'plain' })
    // Keys run a0..a9, aA..aZ, aa..az: under utf8mb4_general_ci aA equals aa.
    const created = []
    for (let index = 0; index < 40; index++) created.push(await post({ title: `Task ${index}` }))
    const placed = await post({ title: 'Placed', beforeId: created[37].id })
    const keys = [...created.map(task => task.position), placed.position].sort()
    assert.equal(new Set(keys).size, 41)
    assert.ok(created[36].position < placed.position && placed.position < created[37].position, `${created[36].position} < ${placed.position} < ${created[37].position}`)
    assert.deepEqual(warnings.filter(message => /no index on the column serves/.test(message)).length, 1, warnings.join('\n'))
  })
})

describe(`Positioning indexes on canonical storage (${storageMode.mode})`, storageMode.only('anyapi', 'canonical storage keeps positions in slots of any_records'), () => {
  let fixture
  const warnings = []
  const slotsOf = (api, group) => {
    const adapter = createStorageAdapter({ knex: fixture.knex, schemaInfo: api.resources.tasks.vars.schemaInfo })
    return ['tenant_id', 'resource', adapter.translateColumn(group), adapter.translateColumn('position')]
  }
  const slots = () => slotsOf(fixture.api, 'category_id')
  const indexStarting = async columns => (await listKnexIndexKeyColumns(fixture.knex, 'any_records'))
    .find(index => index.valid && columns.every((column, position) => index.columns[position] === column))
  const positioningIndex = () => indexStarting(slots())
  // Registers the positioned resources for another tenant, with an indexed position and the given group,
  // keeping the statements that build an index and the warnings.
  const registerTenant = async (apiName, filters) => {
    const reported = []
    const builds = []
    const record = query => { if (/create index|add index/i.test(query.sql)) builds.push(query.sql) }
    fixture.knex.on('query', record)
    try {
      const { beforeResources } = positionedApi(reported, { filters })
      const api = await createPositioningApi(fixture.knex, {
        apiName,
        positionFieldOptions: { indexed: true },
        beforeResources: async api => {
          await beforeResources(api)
          await api.customize({ methods: { createKnexTable: () => {} } })
        }
      })
      return { api, reported, builds }
    } finally {
      fixture.knex.removeListener('query', record)
      storageMode.setCurrentTenant(fixture.api.anyapi.tenantId)
    }
  }
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createPositioningApi, apiOptions: { ...positionedApi(warnings), positionFieldOptions: { indexed: true } }, tables
    })
  })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })

  // Characters each of any_records' tenant_id and resource holds; SQLite keeps no length.
  const nameLengths = async () => {
    if (databaseClient === 'better-sqlite3') return null
    const rows = await fixture.knex('information_schema.columns')
      .select({ column: 'column_name', length: 'character_maximum_length' })
      .where('table_schema', fixture.knex.raw(databaseClient === 'pg' ? 'current_schema()' : 'database()'))
      .where('table_name', 'any_records').whereIn('column_name', ['tenant_id', 'resource'])
    return Object.fromEntries(rows.map(row => [row.column, Number(row.length)]))
  }

  it('creates tenant_id and resource with 64 characters on MySQL and MariaDB, 255 on PostgreSQL, and narrowing leaves them', async () => {
    const expected = { mysql2: { resource: 64, tenant_id: 64 }, pg: { resource: 255, tenant_id: 255 }, 'better-sqlite3': null }[databaseClient]
    assert.deepEqual(await nameLengths(), expected)
    assert.equal(await anyapiSchema.narrowAnyApiKeyColumns(fixture.knex), false)
    assert.deepEqual(await nameLengths(), expected)
  })

  it('builds an index on any_records over the group slot and the indexed position slot', async () => {
    assert.match(slots()[2], /^rel_\d+_id$/)
    assert.match(slots()[3], /^indexed_string_\d+$/)
    // On MySQL and MariaDB tenant_id and resource take 256 bytes each in utf8mb4 and the two VARCHAR(255) slots 1,020 each: 2,552 of an InnoDB key's 3,072.
    assert.ok(await positioningIndex(), `an index of any_records starts with (${slots().join(', ')})`)
    assert.deepEqual(warnings.filter(message => /positioning index|InnoDB/.test(message)), [])
  })

  it('reads a write\'s neighbours through that index, the same few rows for a group of 20 and of 2,000', async t => {
    const indexName = (await positioningIndex())?.name
    const plans = {}
    for (const size of [20, 2000]) plans[size] = await neighbourPlans(fixture, size, { table: 'any_records', indexName })
    for (const size of [20, 2000]) {
      t.diagnostic(`neighbour reads at ${size}: ${JSON.stringify(plans[size].map(({ indexed, sorts, rows, used }) => ({ indexed, sorts, rows, used })))}`)
    }
    for (const [index, plan] of plans[2000].entries()) {
      const shown = JSON.stringify(plan.details)
      assert.equal(plan.indexed, true, `uses ${indexName}: ${shown}`)
      assert.equal(plan.sorts, false, `reads in index order, without a sort: ${shown}`)
      if (plan.rows !== null) assert.ok(plan.rows <= plans[20][index].rows, `reads ${plan.rows} rows for 2,000, ${plans[20][index].rows} for 20: ${shown}`)
    }
    assert.deepEqual(warnings.filter(message => /no index/.test(message)), [])
  })

  it('says that a position kept in a plain slot has no index', async () => {
    const reported = []
    try {
      // Another API name is another tenant, whose tasks keep their position in a plain slot.
      await reregister(fixture.knex, reported)
    } finally { storageMode.setCurrentTenant(fixture.api.anyapi.tenantId) }
    const plain = reported.filter(message => /plain slot/.test(message))
    assert.equal(plain.length, 1, reported.join('\n'))
    assert.match(plain[0], /indexed: true/)
  })

  it('builds the index at a start for a belongs-to group and for a number group', async () => {
    const belongsTo = await registerTenant('positioning-belongs-to-key', ['category'])
    const number = await registerTenant('positioning-number-key', ['version'])
    const numberSlots = slotsOf(number.api, 'version')
    assert.match(numberSlots[2], /^number_\d+$/)
    assert.ok(await indexStarting(slotsOf(belongsTo.api, 'category_id')), `an index of any_records starts with (${slotsOf(belongsTo.api, 'category_id').join(', ')})`)
    assert.ok(await indexStarting(numberSlots), `an index of any_records starts with (${numberSlots.join(', ')})`)
    assert.deepEqual([...belongsTo.reported, ...number.reported].filter(message => /positioning index|InnoDB/.test(message)), [])
  })

  it('on an older MySQL table names narrowAnyApiKeyColumns, which narrows tenant_id and resource once no row holds a longer value', { skip: databaseClient !== 'mysql2' && 'only MySQL and MariaDB narrowed these columns' }, async () => {
    const { knex } = fixture
    // The layout before 64-character names, over which the positioning index does not fit, so it goes first.
    for (const { name } of (await listKnexIndexKeyColumns(knex, 'any_records')).filter(index => index.name.startsWith('any_records_positioning_'))) {
      await knex.raw('alter table ?? drop index ??', ['any_records', name])
    }
    await knex.raw('alter table ?? modify ?? varchar(255) not null, modify ?? varchar(255) not null', ['any_records', 'tenant_id', 'resource'])
    let narrowedNow
    try {
      const old = await registerTenant('positioning-old-layout', ['category'])
      assert.deepEqual(old.builds, [])
      const named = old.reported.filter(message => /InnoDB/.test(message))
      assert.equal(named.length, 1, old.reported.join('\n'))
      assert.match(named[0], /takes up to 4080 bytes, over the 3072 an InnoDB index key holds, so no index is built: each positioned write reads its whole group; any_records\.tenant_id and resource predate the VARCHAR\(64\) layout, so run narrowAnyApiKeyColumns\(knex\) from a migration and start again$/)

      const long = 't'.repeat(65)
      await knex('any_records').insert({ tenant_id: long, resource: 'tasks', logical_id: 'long-tenant' })
      await assert.rejects(anyapiSchema.narrowAnyApiKeyColumns(knex), {
        message: `AnyAPI cannot narrow any_records.tenant_id and resource to 64 characters: rows hold longer values (tenant '${long}', resource 'tasks'). Rename those tenants and resources, then run it again.`
      })
      assert.deepEqual(await nameLengths(), { resource: 255, tenant_id: 255 })
    } finally {
      // Narrowing is the step under test, and it leaves the table as the other tests found it.
      await knex('any_records').where({ logical_id: 'long-tenant' }).del()
      narrowedNow = await anyapiSchema.narrowAnyApiKeyColumns(knex)
    }
    assert.equal(narrowedNow, true)
    assert.deepEqual(await nameLengths(), { resource: 64, tenant_id: 64 })
    assert.equal(await anyapiSchema.narrowAnyApiKeyColumns(knex), false)
    const narrowed = await registerTenant('positioning-narrowed-layout', ['category'])
    assert.equal(narrowed.builds.length, 1, narrowed.builds.join('\n'))
    assert.ok(await indexStarting(slotsOf(narrowed.api, 'category_id')))
    assert.deepEqual(narrowed.reported.filter(message => /positioning index|InnoDB/.test(message)), [])
  })
})
