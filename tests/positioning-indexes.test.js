import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { generateNKeysBetween } from 'fractional-indexing'
import { createConformanceFixture } from './fixtures/conformance.js'
import { analyzeSeededTables, createPositioningApi, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { databaseClient } from './helpers/test-database.js'
import { PositioningPlugin } from '../plugins/core/rest-api-positioning-plugin.js'
import { hasKnexTableIndex, introspectKnexTableSnapshot, normalizeRows } from '../plugins/core/lib/dbIntrospection.js'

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
async function neighbourPlan (knex, { sql: captured, bindings }) {
  // PostgreSQL statements arrive numbered ($1, $2...), in binding order.
  const sql = captured.replace(/\$\d+/g, '?')
  if (databaseClient === 'better-sqlite3') {
    const details = normalizeRows(await knex.raw(`EXPLAIN QUERY PLAN ${sql}`, bindings)).map(row => row.detail)
    return { indexed: details.some(detail => detail.includes(indexName)), sorts: details.some(detail => /TEMP B-TREE/.test(detail)), rows: null, details }
  }
  if (databaseClient === 'pg') {
    return knex.transaction(async trx => {
      const [{ 'QUERY PLAN': [{ Plan: plan }] }] = normalizeRows(await trx.raw(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, bindings))
      const nodes = scanNodes(plan)
      const rows = nodes.filter(node => /Scan/.test(node['Node Type']))
        .reduce((total, node) => total + (node['Actual Rows'] + (node['Rows Removed by Filter'] || 0)) * node['Actual Loops'], 0)
      return { indexed: nodes.some(node => node['Index Name'] === indexName), sorts: nodes.some(node => node['Node Type'] === 'Sort'), rows, details: plan }
    })
  }
  const [{ version }] = normalizeRows(await knex.raw('select version() as version'))
  if (!/mariadb/i.test(version)) {
    const [row] = normalizeRows(await knex.raw(`EXPLAIN FORMAT=JSON ${sql}`, bindings))
    const plan = JSON.parse(Object.values(row)[0])
    return { indexed: tablesOf(plan).some(table => table.key === indexName), sorts: JSON.stringify(plan).includes('"using_filesort": true'), rows: null, details: plan }
  }
  return knex.transaction(async trx => {
    const [row] = normalizeRows(await trx.raw(`ANALYZE FORMAT=JSON ${sql}`, bindings))
    const plan = JSON.parse(Object.values(row)[0])
    const read = tablesOf(plan)
    return {
      indexed: read.some(table => table.key === indexName),
      sorts: /"filesort"|"read_sorted_file"/.test(JSON.stringify(plan)),
      rows: read.reduce((total, table) => total + (table.r_rows ?? 0) * (table.r_loops ?? 1), 0),
      details: plan
    }
  })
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
    for (const size of [20, 2000]) {
      await fixture.reset()
      const group = (await fixture.seed('categories', { name: 'Group' })).id
      const other = (await fixture.seed('categories', { name: 'Other group' })).id
      // Two groups of the same size, so the read must also skip the other group's rows.
      const keys = generateNKeysBetween(null, null, size)
      const records = [group, other].flatMap((category, offset) => keys.map((position, index) => ({
        id: String(100000 + offset * size + index), title: `Task ${index}`, category_id: category, position
      })))
      for (let start = 0; start < records.length; start += 500) {
        await seedStorageAdapterRecords(fixture.knex, fixture.api.resources.tasks.vars.schemaInfo, records.slice(start, start + 500))
      }
      await analyzeSeededTables(fixture.knex)
      const reads = []
      const record = query => { if (/order by/i.test(query.sql) && query.sql.includes(taskTable)) reads.push({ sql: query.sql, bindings: query.bindings }) }
      fixture.knex.on('query', record)
      try {
        const post = data => fixture.api.resources.tasks.post({ data: { title: 'Placed', category: group, ...data }, format: 'plain', returning: 'minimal' })
        await post({})
        await post({ beforeId: String(100000 + size / 2) })
        await post({ beforeId: 'FIRST' })
      } finally { fixture.knex.removeListener('query', record) }
      // The last row for the append, the row below the target, and the first row with the row below it.
      assert.equal(reads.length, 4, reads.map(read => read.sql).join('\n'))
      plans[size] = []
      for (const read of reads) plans[size].push(await neighbourPlan(fixture.knex, read))
    }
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
