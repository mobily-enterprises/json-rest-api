import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createCrossTableFilterApi } from './fixtures/api-configs.js'
import { createStorageAdapter } from '../plugins/core/lib/storage/storage-adapter.js'
import { basicFiltersHook, crossTableFiltersHook, polymorphicFiltersHook, prepareReferenceSortColumns } from '../plugins/core/lib/querying/knex-query-helpers.js'
import { buildJoinChain } from '../plugins/core/lib/querying/knex-cross-table-search.js'
import { storageMode } from './helpers/storage-mode.js'

// Counts what enumerating `target` reads (Object.entries, Object.keys, spreads): one `enumerations` per walk and
// its entries in `keys`. Reading or checking one field by name counts nothing.
const counting = (target, counts) => new Proxy(target, {
  ownKeys (object) {
    const keys = Reflect.ownKeys(object)
    counts.enumerations++
    counts.keys += keys.length
    return keys
  }
})
const padding = (structure, size) => Object.fromEntries(Array.from({ length: Math.max(0, size - Object.keys(structure).length) },
  (_, index) => [`padding_${index}`, { type: 'string', nullable: true }]))

const tables = { people: 'cross_table_people', documents: 'cross_table_documents', notes: 'cross_table_notes', remarks: 'cross_table_remarks', memos: 'cross_table_memos' }

describe(`Filter hooks read each schema once, not on every request (${storageMode.mode})`, () => {
  let fixture
  before(async () => { fixture = await createConformanceFixture({ createApi: createCrossTableFilterApi, tables, apiOptions: { searchPaths: true } }) })
  beforeEach(async () => {
    await fixture.reset()
    const person = await fixture.seed('people', { name: 'Ada' })
    const note = await fixture.seed('notes', { name: 'Memo' }, { person: { data: { type: 'people', id: person.id } } })
    await fixture.seed('remarks', { name: 'on-note' }, { subject: { data: { type: 'notes', id: note.id } } })
    await fixture.seed('remarks', { name: 'on-person' }, { subject: { data: { type: 'people', id: person.id } } })
  })
  after(async () => { await fixture?.close() })

  // The resources as the hooks see them, each schema `size` fields wide and counted. A new view is a recompiled
  // schema: new schemaInfo objects.
  const viewOf = (size, counts, change = () => {}) => {
    const scopes = {}
    for (const name of Object.keys(tables)) {
      const real = fixture.api.resources[name]
      const schemaInfo = { ...real.vars.schemaInfo }
      const sharedStructure = schemaInfo.schemaStructure === schemaInfo.schemaInstance.structure
      const structure = counting({ ...schemaInfo.schemaStructure, ...padding(schemaInfo.schemaStructure, size) }, counts)
      schemaInfo.schemaStructure = structure
      schemaInfo.schemaInstance = Object.create(schemaInfo.schemaInstance, {
        structure: { value: sharedStructure ? structure : counting({ ...schemaInfo.schemaInstance.structure, ...padding(schemaInfo.schemaInstance.structure, size) }, counts), enumerable: true }
      })
      schemaInfo.schemaRelationships = { ...schemaInfo.schemaRelationships }
      change(name, schemaInfo)
      schemaInfo.schemaRelationships = counting(schemaInfo.schemaRelationships, counts)
      schemaInfo.searchSchemaStructure = counting({ ...schemaInfo.searchSchemaStructure }, counts)
      scopes[name] = { vars: { schemaInfo }, applyQueryFilters: (...args) => real.applyQueryFilters(...args) }
    }
    return scopes
  }

  const adapters = new Map()
  const adapterOf = name => {
    if (!adapters.has(name)) adapters.set(name, createStorageAdapter({ knex: fixture.knex, schemaInfo: fixture.api.resources[name].vars.schemaInfo }))
    return adapters.get(name)
  }

  // One filtered query's filter hooks, in the order the storage plugins run them.
  const filterQuery = async (scopes, scopeName, filters) => {
    const storageAdapter = adapterOf(scopeName)
    const tableName = fixture.api.resources[scopeName].vars.schemaInfo.tableName
    const query = storageAdapter.buildBaseQuery({ tableAlias: tableName })
    const hookParams = { context: { knexQuery: { scopeName, tableName, db: fixture.knex, storageAdapter, adapter: storageAdapter, query, filters } } }
    const dependencies = { knex: fixture.knex, scopes, log: { trace () {}, error () {} }, getStorageAdapter: adapterOf }
    for (const hook of [polymorphicFiltersHook, crossTableFiltersHook, basicFiltersHook]) await hook(hookParams, dependencies)
    // Wrapped: an async function returning the builder itself would run it.
    return { query }
  }

  // A plain filter, a polymorphic id and a polymorphic path; a belongsTo path; a reverse polymorphic path.
  const requests = [
    ['remarks', { label: 'on-note', subjectId: '1', subjectPersonName: 'Ada' }],
    ['notes', { personName: 'Ada' }],
    ['people', { remarkName: 'on-person' }]
  ]

  const measure = async (size, runs) => {
    const counts = { enumerations: 0, keys: 0 }
    const scopes = viewOf(size, counts)
    let statements, rows
    for (let run = 0; run < runs; run++) {
      const queries = []
      for (const [scopeName, filters] of requests) queries.push((await filterQuery(scopes, scopeName, filters)).query)
      statements = queries.map(query => query.toSQL().sql)
      rows = []
      for (const query of queries) rows.push((await query).length)
    }
    return { counts, statements, rows }
  }

  it('reads the schemas as often for ten identical filtered queries as for one, at 5 and at 200 fields', async (t) => {
    const measured = {}
    for (const size of [5, 200]) {
      const one = await measure(size, 1)
      const ten = await measure(size, 10)
      measured[size] = { one: one.counts, ten: ten.counts }
      assert.deepEqual(one.rows, [1, 1, 1])
      assert.deepEqual(ten.rows, one.rows)
      assert.deepEqual(ten.statements, one.statements)
    }
    const reported = JSON.stringify(measured)
    t.diagnostic(`schema reads per 1 and 10 queries: ${reported}`)
    for (const size of [5, 200]) assert.deepEqual(measured[size].ten, measured[size].one, `schema reads per 1 and 10 queries: ${reported}`)
  })

  it('builds the statements the same at 5 and at 200 fields', async () => {
    assert.deepEqual((await measure(200, 1)).statements, (await measure(5, 1)).statements)
  })

  it('looks the schema up again when it is compiled again', async () => {
    const counts = { enumerations: 0, keys: 0 }
    const sqlOf = async scopes => (await filterQuery(scopes, 'remarks', { subjectId: '1' })).query.toSQL().sql
    const linked = await sqlOf(viewOf(5, counts))
    assert.match(linked, /exists/i)
    const unlinked = await sqlOf(viewOf(5, counts, (name, schemaInfo) => { if (name === 'remarks') delete schemaInfo.schemaRelationships.subject }))
    assert.doesNotMatch(unlinked, /exists/i)
    assert.match(await sqlOf(viewOf(5, counts)), /exists/i)
  })

  // One query sorted by reference fields, prepared as the storage plugins' sorting does.
  const sortQuery = async (scopes, scopeName, fields) => {
    const storageAdapter = adapterOf(scopeName)
    const tableAlias = storageAdapter.getTableName()
    const query = storageAdapter.buildBaseQuery({ tableAlias })
    const columns = await prepareReferenceSortColumns({ query, fields, scopeName, tableAlias, context: { db: fixture.knex } },
      { knex: fixture.knex, scopes, getStorageAdapter: adapterOf })
    for (const { resultColumn } of columns.values()) query.orderBy(resultColumn)
    return { query }
  }
  // A belongsTo and a polymorphic id.
  const sorts = [['notes', ['personId']], ['remarks', ['subjectId', 'name']]]

  const measureSorts = async (size, runs, change) => {
    const counts = { enumerations: 0, keys: 0 }
    const scopes = viewOf(size, counts, change)
    let statements, rows
    for (let run = 0; run < runs; run++) {
      const queries = []
      for (const [scopeName, fields] of sorts) queries.push((await sortQuery(scopes, scopeName, fields)).query)
      statements = queries.map(query => query.toSQL().sql)
      rows = []
      for (const query of queries) rows.push((await query).length)
    }
    return { counts, statements, rows }
  }

  it('reads the schemas as often for ten identical reference-sorted queries as for one, at 5 and at 200 fields', async (t) => {
    const measured = {}
    for (const size of [5, 200]) {
      const one = await measureSorts(size, 1)
      const ten = await measureSorts(size, 10)
      measured[size] = { one: one.counts, ten: ten.counts }
      assert.deepEqual(one.rows, [1, 2])
      assert.deepEqual(ten.rows, one.rows)
      assert.deepEqual(ten.statements, one.statements)
    }
    assert.deepEqual((await measureSorts(200, 1)).statements, (await measureSorts(5, 1)).statements)
    const reported = JSON.stringify(measured)
    t.diagnostic(`schema reads per 1 and 10 sorted queries: ${reported}`)
    for (const size of [5, 200]) assert.deepEqual(measured[size].ten, measured[size].one, `schema reads per 1 and 10 sorted queries: ${reported}`)
  })

  it('names the sort column past a field a recompiled schema adds', async () => {
    const taken = (name, schemaInfo) => { if (name === 'notes') schemaInfo.schemaStructure.__jra_sort_value_0 = { type: 'string', nullable: true } }
    assert.match((await measureSorts(5, 1)).statements[0], /__jra_sort_value_0/)
    const renamed = (await measureSorts(5, 1, taken)).statements[0]
    assert.match(renamed, /__jra_sort_value_1/)
    assert.doesNotMatch(renamed, /__jra_sort_value_0/)
  })
})

describe('Join chains are read from the schema once per path', () => {
  const scope = (tableName, structure, schemaRelationships, counts, size) => {
    const counted = counting({ ...structure, ...padding(structure, size) }, counts)
    return { vars: { schemaInfo: { tableName, schemaInstance: { structure: counted }, schemaStructure: counted, schemaRelationships: counting(schemaRelationships, counts) } } }
  }
  const scopesOf = (counts, size, countryField = 'countryId') => ({
    books: scope('books', { authorId: { type: 'id', belongsTo: 'authors' } }, {}, counts, size),
    authors: scope('authors', { [countryField]: { type: 'id', belongsTo: 'countries' } }, { books: { type: 'hasMany', target: 'books', foreignKey: 'authorId' } }, counts, size),
    countries: scope('countries', { name: { type: 'string', indexed: true } }, {}, counts, size)
  })
  const log = { trace () {}, error () {} }

  it('scans as much for ten identical two-segment paths as for one, at 5 and at 200 fields', async (t) => {
    const measured = {}
    for (const size of [5, 200]) {
      measured[size] = {}
      for (const runs of [1, 10]) {
        const counts = { enumerations: 0, keys: 0 }
        const scopes = scopesOf(counts, size)
        const results = []
        for (let run = 0; run < runs; run++) results.push(await buildJoinChain(scopes, log, 'books', 'authors.countries.name'))
        assert.equal(results.at(-1).joinCondition, 'books.authorId = books_to_authors_authors.id AND books_to_authors_authors.countryId = authors_to_countries_countries.id')
        for (const result of results) assert.deepEqual(result, results[0])
        measured[size][runs] = counts
      }
    }
    t.diagnostic(`schema reads per 1 and 10 chains: ${JSON.stringify(measured)}`)
    for (const size of [5, 200]) assert.deepEqual(measured[size][10], measured[size][1], `schema reads per 1 and 10 chains: ${JSON.stringify(measured)}`)
  })

  it('builds the chain again when a resource on the path is compiled again', async () => {
    const counts = { enumerations: 0, keys: 0 }
    const scopes = scopesOf(counts, 5)
    assert.match((await buildJoinChain(scopes, log, 'books', 'authors.countries.name')).joinCondition, /\.countryId = /)
    scopes.authors = scopesOf(counts, 5, 'homeCountryId').authors
    assert.match((await buildJoinChain(scopes, log, 'books', 'authors.countries.name')).joinCondition, /\.homeCountryId = /)
  })

  it('refuses and logs a misconfigured path on every call', async () => {
    const errors = []
    const scopes = {
      books: { vars: { schemaInfo: { tableName: 'books', schemaInstance: { structure: {} }, schemaRelationships: { authors: { type: 'hasMany', target: 'authors' } } } } },
      authors: { vars: { schemaInfo: { tableName: 'authors', schemaInstance: { structure: { name: { type: 'string', indexed: true } } }, schemaRelationships: {} } } }
    }
    for (let call = 0; call < 2; call++) {
      await assert.rejects(buildJoinChain(scopes, { trace () {}, error: (...args) => errors.push(args) }, 'books', 'authors.name'), /Missing foreignKey/)
    }
    assert.equal(errors.length, 2)
  })
})
