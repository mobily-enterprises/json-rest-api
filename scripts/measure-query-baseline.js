import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { createBasicApi, createRowPolicyApi, seedQueryPolicyApi } from '../tests/fixtures/api-configs.js'
import { storageMode } from '../tests/helpers/storage-mode.js'
import { createTestDatabase, databaseClient } from '../tests/helpers/test-database.js'

const database = await createTestDatabase()
const { knex } = database
// The basic shapes again, at a realistic size, on a database of their own.
const largeDatabase = await createTestDatabase()
const measurements = []

// The basic shapes' exact statement counts, the same in both storage modes and at both seeded sizes:
// a change in either direction is a decision to make here. The other shapes have ceilings.
const exactBudgets = {
  flat: 4,
  sparse: 1,
  'nested-includes': 4,
  'many-to-many-related': 3,
  'patch-full': 8,
  'patch-nested-includes': 8
}

function statementBudget (name, { size, polymorphicTypes } = {}) {
  if (Object.hasOwn(exactBudgets, name)) return exactBudgets[name]
  if (['tasks-authorized', 'shared_tasks-authorized'].includes(name)) return 4 + polymorphicTypes
  if (['tasks-authorized-polymorphic', 'shared_tasks-authorized-polymorphic'].includes(name)) return 4 + 2 * polymorphicTypes
  if (name === 'relationship-authorization-denied') return 5 + Math.ceil((size + 1) / 100)
  if (name === 'relationship-authorization-allowed') {
    const batches = Math.ceil(size / 100)
    return 4 + 3 * batches
  }
  // Many-row writes (table storage only) cost the same within one 500-row write chunk; each further
  // chunk repeats only its own statements (at most three), as the comparison at 101 and 1,000 rows shows.
  const manyRow = { 'post-many-full': 12, 'patch-many-full': 12, 'delete-many': 8 }
  if (Object.hasOwn(manyRow, name)) return manyRow[name] + 3 * (Math.ceil(size / 500) - 1)
}

async function measure (name, operation, expectedRecords, shape = {}, check = () => {}, db = knex) {
  const maxStatements = statementBudget(name, shape)
  assert.ok(Number.isSafeInteger(maxStatements) && maxStatements >= 0, `Missing query budget for ${name}`)
  let statements = 0
  let metadataStatements = 0
  const sql = []
  const count = ({ sql: text }) => {
    statements++
    sql.push(text)
    if (/any_(resource|field|relationship)_configs/.test(text)) metadataStatements++
  }
  db.on('query', count)
  const started = performance.now()
  const heapBefore = process.memoryUsage().heapUsed
  let result, elapsedMs, heapDeltaBytes
  try {
    result = await operation()
    elapsedMs = Number((performance.now() - started).toFixed(3))
    heapDeltaBytes = process.memoryUsage().heapUsed - heapBefore
  } finally {
    db.removeListener('query', count)
  }
  const records = Array.isArray(result?.data) ? result.data.length : result?.data ? 1 : 0
  assert.equal(records, expectedRecords, name)
  assert.equal(metadataStatements, 0, `${name} must use published resource metadata`)
  check(result)
  if (Object.hasOwn(exactBudgets, name)) assert.equal(statements, maxStatements, `${name} (${storageMode.mode}, ${JSON.stringify(shape)}): ${statements} SQL statements, budget exactly ${maxStatements}`)
  else assert.ok(statements <= maxStatements, `${name} (${storageMode.mode}, ${JSON.stringify(shape)}): ${statements} SQL statements exceed budget ${maxStatements}`)
  measurements.push({ name, ...shape, statements, maxStatements, metadataStatements, records, included: result?.included?.length || 0, elapsedMs, heapDeltaBytes })
  return { result, statements, sql }
}

// Books, each by the same three authors, spread over `publishers` publishers and `countries` countries.
async function seedBooks (db, { books: bookCount, publishers: publisherCount, countries: countryCount }) {
  const api = await createBasicApi(db)
  const post = async (resource, attributes, relationships = {}) => (await api.resources[resource].post({
    format: 'jsonapi',
    document: { data: { type: resource, attributes, relationships } }
  })).data
  const link = ({ type, id }) => ({ data: { type, id } })
  const countries = []
  for (let i = 0; i < countryCount; i++) countries.push(await post('countries', { name: `Country ${i}`, code: `C${i}` }))
  const publishers = []
  for (let i = 0; i < publisherCount; i++) publishers.push(await post('publishers', { name: `Publisher ${i}` }, { country: link(countries[i % countryCount]) }))
  const authors = []
  for (let i = 0; i < 3; i++) authors.push(await post('authors', { name: `Author ${i}` }))
  const books = []
  for (let i = 0; i < bookCount; i++) {
    books.push(await post('books', { title: `Book ${i}` }, {
      country: link(countries[i % countryCount]),
      publisher: link(publishers[i % publisherCount]),
      authors: { data: authors.map(({ id, type }) => ({ id, type })) }
    }))
  }
  return { api, books }
}

try {
  // Each basic shape at 10 books from one publisher in one country, and at 200 books whose default
  // 20-row page spans 20 publishers in 20 countries: the counts must be equal, and within the budget.
  const sizes = [
    { db: knex, shape: { books: 10, publishers: 1, countries: 1 }, page: 10 },
    { db: largeDatabase.knex, shape: { books: 200, publishers: 20, countries: 20 }, page: 20 }
  ]
  const basic = {}
  for (const { db, shape, page } of sizes) {
    const { api, books } = await seedBooks(db, shape)
    const scenarios = [
      ['flat', () => api.resources.books.query({ format: 'jsonapi' }), page],
      ['sparse', () => api.resources.books.query({ format: 'jsonapi', queryParams: { fields: { books: 'title' } } }), page],
      ['nested-includes', () => api.resources.books.query({ format: 'jsonapi', queryParams: { include: ['publisher.country', 'authors'] } }), page, result => {
        const types = result.included.map(row => row.type)
        assert.equal(types.filter(type => type === 'publishers').length, Math.min(page, shape.publishers))
        assert.equal(types.filter(type => type === 'countries').length, Math.min(page, shape.countries))
      }],
      ['many-to-many-related', () => api.resources.books.getRelated({ format: 'jsonapi', id: books[0].id, relationshipName: 'authors' }), 3],
      ['patch-full', () => api.resources.books.patch({ format: 'jsonapi', returning: 'full', id: books[0].id, document: { data: { type: 'books', id: books[0].id, attributes: { title: 'Updated' } } } }), 1],
      ['patch-nested-includes', () => api.resources.books.patch({ format: 'jsonapi', returning: 'full', id: books[0].id, document: { data: { type: 'books', id: books[0].id, attributes: { title: 'Updated' } } }, queryParams: { include: ['publisher.country', 'authors'] } }), 1]
    ]
    for (const [name, operation, expectedRecords, check] of scenarios) {
      basic[name] ??= []
      basic[name].push(await measure(name, operation, expectedRecords, shape, check, db))
    }
  }
  for (const [name, [few, many]] of Object.entries(basic)) {
    assert.equal(many.statements, few.statements, `${name} (${storageMode.mode}): ${few.statements} statements at 10 books, ${many.statements} at 200\n${few.sql.map(text => text.slice(0, 120)).join(' | ')}\n${many.sql.map(text => text.slice(0, 120)).join(' | ')}`)
  }

  const policyApi = await createRowPolicyApi(knex, { polymorphic: true })
  const projects = policyApi.resources.policy_projects
  const tasks = policyApi.resources.policy_tasks
  const linkage = ({ type, id }) => ({ type, id })
  for (const size of [1, 10, 40, 101]) {
    const { viewer, project, subject, visible, hidden } = await seedQueryPolicyApi(policyApi, size)
    const expectedIds = visible.map(row => row.id)
    const shape = { size, linkedRows: size * 3 }
    if (size <= 40) {
      for (const relationshipName of ['tasks', 'shared_tasks']) {
        for (const include of [[], ['subject']]) {
          await measure(`${relationshipName}-authorized${include.length ? '-polymorphic' : ''}`, () => projects.getRelated({
            id: project.id,
            relationshipName,
            format: 'jsonapi',
            queryParams: { sort: ['title'], page: { number: 1, size }, include }
          }, viewer), size, { ...shape, polymorphicTypes: Math.min(size, 2) }, result => {
            assert.deepEqual(result.data.map(row => row.id), expectedIds)
            assert.equal(result.meta.pagination.total, size)
            if (include.length) {
              const expected = (size === 1 ? [project] : [project, subject]).map(row => `${row.type}:${row.id}`).sort()
              assert.deepEqual(result.included.map(row => `${row.type}:${row.id}`).sort(), expected)
              for (const [index, row] of result.data.entries()) {
                assert.deepEqual(row.relationships.subject.data, linkage(index % 2 === 0 ? project : subject))
              }
            }
          })
        }
      }
    }

    await measure('relationship-authorization-allowed', () => projects.postRelationship({
      id: project.id,
      relationshipName: 'shared_tasks',
      format: 'jsonapi',
      relationshipData: visible.map(linkage)
    }, viewer), 0, { size })
    await measure('relationship-authorization-denied', async () => {
      await assert.rejects(projects.postRelationship({
        id: project.id,
        relationshipName: 'shared_tasks',
        relationshipData: [...visible, hidden[0]].map(linkage)
      }, viewer), { code: 'REST_API_RESOURCE', subtype: 'not_found' })
    }, 0, { size, requestedTargets: size + 1 })
    const retained = await projects.getRelationship({ id: project.id, relationshipName: 'shared_tasks' }, viewer)
    assert.deepEqual(retained.data.map(row => row.id).sort(), [...expectedIds].sort())

    // Table storage only: AnyAPI many-row write counts are held flat by tests/data-access-writes.test.js.
    if (storageMode.isAnyApi()) continue
    const resources = Array.from({ length: size }, (_, index) => ({
      type: 'policy_tasks',
      attributes: { title: `Bulk ${index}`, access_group: 'group-a' },
      relationships: { project: { data: linkage(project) } }
    }))
    const { result: created } = await measure('post-many-full', () => tasks.postMany({
      format: 'jsonapi', returning: 'full', document: { data: resources }
    }, viewer), size, { size }, result => {
      assert.equal(new Set(result.data.map(row => row.id)).size, size)
      for (const [index, row] of result.data.entries()) {
        assert.equal(row.attributes.title, `Bulk ${index}`)
        assert.deepEqual(row.relationships.project.data, linkage(project))
      }
    })
    const ids = created.data.map(row => row.id)
    await measure('patch-many-full', () => tasks.patchMany({
      format: 'jsonapi',
      returning: 'full',
      document: { data: ids.map(id => ({ type: 'policy_tasks', id, attributes: { title: 'Bulk updated' } })) }
    }, viewer), size, { size }, result => {
      assert.deepEqual(result.data.map(row => row.id), ids)
      assert.ok(result.data.every(row => row.attributes.title === 'Bulk updated'))
    })
    await measure('delete-many', () => tasks.deleteMany({ ids, returning: 'minimal' }, viewer), size, { size }, result => {
      assert.deepEqual(result.data.map(row => row.id), ids)
    })
    for (const id of ids) await assert.rejects(tasks.get({ id }, viewer), { code: 'REST_API_RESOURCE', subtype: 'not_found' })
  }

  // Many-row writes past one 500-row write chunk: 1,000 rows cost what 101 do plus each further
  // chunk's write statements, and on MySQL a patch's or delete's locking read (table storage only, as above).
  if (!storageMode.isAnyApi()) {
    const { viewer, project } = await seedQueryPolicyApi(policyApi, 1)
    const isWrite = text => /^(insert|update|delete) /i.test(text)
    const outline = sql => sql.map(text => text.slice(0, 80)).join(' | ')
    const costs = {}
    for (const size of [101, 1000]) {
      const record = (name, measured) => { (costs[name] ??= []).push({ ...measured, writes: measured.sql.filter(isWrite).length }) }
      const resources = Array.from({ length: size }, (_, index) => ({
        type: 'policy_tasks', attributes: { title: `Chunked ${index}`, access_group: 'group-a' }, relationships: { project: { data: linkage(project) } }
      }))
      const created = await measure('post-many-full', () => tasks.postMany({ format: 'jsonapi', returning: 'full', document: { data: resources } }, viewer), size, { size, chunks: Math.ceil(size / 500) })
      record('post-many-full', created)
      const ids = created.result.data.map(row => row.id)
      record('patch-many-full', await measure('patch-many-full', () => tasks.patchMany({
        format: 'jsonapi', returning: 'full', document: { data: ids.map(id => ({ type: 'policy_tasks', id, attributes: { title: 'Chunked updated' } })) }
      }, viewer), size, { size, chunks: Math.ceil(size / 500) }))
      record('delete-many', await measure('delete-many', () => tasks.deleteMany({ ids, returning: 'minimal' }, viewer), size, { size, chunks: Math.ceil(size / 500) }))
    }
    // On MySQL and MariaDB a patch or delete also reads each chunk's listed rows with a locking read first
    // (patch-many.js, delete-many.js).
    const chunkReads = name => name !== 'post-many-full' && databaseClient === 'mysql2' ? 1 : 0
    for (const [name, [one, two]] of Object.entries(costs)) {
      assert.ok(one.writes > 0, name)
      assert.equal(two.writes, 2 * one.writes, `${name}: write statements at 101 and 1,000 rows`)
      assert.equal(two.statements, one.statements + one.writes + chunkReads(name), `${name}: 101 rows ${outline(one.sql)}\n1,000 rows ${outline(two.sql)}`)
    }
  }
  console.log(JSON.stringify({ node: process.version, database: databaseClient, storage: storageMode.mode, measurements }, null, 2))
} finally {
  try { await database.close() } finally { storageMode.clearRegistry(knex) }
  try { await largeDatabase.close() } finally { storageMode.clearRegistry(largeDatabase.knex) }
}
