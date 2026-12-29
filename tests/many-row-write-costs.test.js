import { describe, it, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { addVersionedAuthorShelves, createBulkOperationsApi, createSharedPatchApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { getRequestContracts } from '../plugins/core/lib/querying-writing/request-contracts.js'
import { RestApiBulkWriteUnsupportedError } from '../lib/rest-api-errors.js'
import { refusalOf } from './helpers/test-utils.js'

const tables = { countries: 'basic_countries', publishers: 'basic_publishers', authors: 'basic_authors', books: 'basic_books', book_authors: 'basic_book_authors' }

// Calls of target[method] (those `accept` takes) while the work runs.
async function calls (target, method, work, accept = () => true) {
  const own = Object.hasOwn(target, method)
  const original = target[method]
  let count = 0
  target[method] = function (...args) {
    if (accept(...args)) count++
    return original.apply(this, args)
  }
  try { await work() } finally {
    if (own) target[method] = original
    else delete target[method]
  }
  return count
}

// Enumerations of the object at holder[key] while the work runs: each is a scan of all its entries.
async function scans (holder, key, work) {
  const original = holder[key]
  let count = 0
  holder[key] = new Proxy(original, { ownKeys (target) { count++; return Reflect.ownKeys(target) } })
  try { await work() } finally { holder[key] = original }
  return count
}

// Iterations of the list at holder[key] (an empty one when it has none) while the work runs.
async function iterations (holder, key, work) {
  const own = Object.hasOwn(holder, key)
  const original = holder[key]
  let count = 0
  holder[key] = new Proxy(original || [], {
    get (target, property, receiver) {
      if (property === Symbol.iterator) count++
      return Reflect.get(target, property, receiver)
    }
  })
  try { await work() } finally {
    if (own) holder[key] = original
    else delete holder[key]
  }
  return count
}

// The request-contract checks and record validations of each shared-record patch at a size, into counts.
async function measureSharedPatches (api, type, size, counts, writes) {
  const schemaInfo = api.resources[type].vars.schemaInfo
  const contract = getRequestContracts({ scopeName: type, schemaInfo }).patch.schema
  for (const [name, work] of Object.entries(writes)) {
    let validations = 0
    counts[`${name} ${size} contracts`] = await calls(contract, 'patch', async () => {
      validations = await calls(schemaInfo.schemaInstance, 'patch', work)
    })
    counts[`${name} ${size} validations`] = validations
  }
}

// The per-row CPU work of many-row writes, counted at two sizes: work that
// does not depend on the row is done once per write, not once per row.
describe(`Many-row write costs (${storageMode.mode})`, () => {
  let fixture, api, countryId

  before(async () => {
    fixture = await createConformanceFixture({ createApi: createBulkOperationsApi, tables })
    api = fixture.api
  })
  after(async () => { await fixture?.close() })
  beforeEach(async () => {
    await fixture.reset()
    countryId = (await api.resources.countries.post({ document: { data: { type: 'countries', attributes: { name: 'Home', code: 'HM' } } } })).data.id
  })

  const publishers = async size => (await api.resources.publishers.postMany({
    data: Array.from({ length: size }, (_, index) => ({ name: `Publisher ${index}`, country: countryId })),
    returning: 'minimal'
  })).data.map(row => row.id)

  it('takes no copy of a postMany row for a permission check no hook makes, at 10 and 1,000 rows', async () => {
    const counts = []
    for (const size of [10, 1000]) {
      counts.push(await calls(globalThis, 'structuredClone', () => publishers(size)))
    }
    assert.equal(counts[0], counts[1], `structuredClone calls at 10 and 1,000 rows: ${counts.join(', ')}`)
    assert.equal(await fixture.count('publishers'), 1010)
  })

  it('reads schema facts once per write, not once per row, at 10 and 500 rows', async () => {
    const schemaInfo = api.resources.publishers.vars.schemaInfo
    const counts = {}
    // A first write of each kind, so the counts compare warm writes.
    const [first] = await publishers(1)
    await api.resources.publishers.patchMany({ data: [{ id: first, name: 'Renamed', country: countryId }] })
    for (const size of [10, 500]) {
      const work = async () => {
        const ids = await publishers(size)
        await api.resources.publishers.patchMany({ data: ids.map((id, index) => ({ id, name: `Renamed ${index}`, country: countryId })) })
      }
      let schemaRelationships, ownershipFields
      const schemaStructure = await scans(schemaInfo, 'schemaStructure', async () => {
        schemaRelationships = await scans(schemaInfo, 'schemaRelationships', async () => {
          ownershipFields = await iterations(schemaInfo, 'ownershipFields', work)
        })
      })
      counts[size] = { schemaStructure, schemaRelationships, ownershipFields }
    }
    assert.deepEqual(counts[500], counts[10], JSON.stringify(counts))
  })

  // publishers declare their id, which every field's rules see: each row's record is validated with its own id.
  it('checks the shared request of patchWhereIds and patchWhere once and validates each row with its own id, at 10 and 1,000 rows', async () => {
    const counts = {}
    for (const size of [10, 1000]) {
      await fixture.reset()
      countryId = (await api.resources.countries.post({ document: { data: { type: 'countries', attributes: { name: 'Home', code: 'HM' } } } })).data.id
      const ids = await publishers(size)
      await measureSharedPatches(api, 'publishers', size, counts, {
        patchWhereIds: () => api.resources.publishers.patchWhereIds({ ids, data: { name: 'Renamed', country: countryId } }),
        patchWhere: () => api.resources.publishers.patchWhere({ all: true, data: { name: 'Again', country: countryId } })
      })
      const stored = await api.resources.publishers.query({ format: 'plain', queryParams: { page: { size: 10 } } })
      assert.ok(stored.data.every(row => row.name === 'Again'))
    }
    for (const name of ['patchWhereIds', 'patchWhere']) {
      for (const size of [10, 1000]) {
        assert.equal(counts[`${name} ${size} contracts`], 1, JSON.stringify(counts))
        assert.equal(counts[`${name} ${size} validations`], size, JSON.stringify(counts))
      }
    }
  })

  it('finds the relationships a delete clears without scanning every resource, across 1 and 10 deletes', async () => {
    const authors = async size => (await api.resources.authors.postMany({ data: Array.from({ length: size }, (_, index) => ({ name: `Author ${index}` })), returning: 'minimal' })).data.map(row => row.id)
    const ids = await authors(24)
    const deletes = { many: [], single: [] }
    let next = 0
    // A first delete of each kind, so the counts compare warm deletes.
    await api.resources.authors.deleteMany({ ids: [ids[next++]] })
    await api.resources.authors.delete({ id: ids[next++] })
    for (const times of [1, 10]) {
      deletes.many.push(await scans(api, 'resources', async () => {
        for (let count = 0; count < times; count++) await api.resources.authors.deleteMany({ ids: [ids[next++]] })
      }))
    }
    assert.equal(next, 13)
    for (const times of [1, 10]) {
      deletes.single.push(await scans(api, 'resources', async () => {
        for (let count = 0; count < times; count++) await api.resources.authors.delete({ id: ids[next++] })
      }))
    }
    assert.equal(next, 24)
    assert.equal(await fixture.count('authors'), 0)
    assert.deepEqual(deletes, { many: [deletes.many[0], deletes.many[0]], single: [deletes.single[0], deletes.single[0]] }, JSON.stringify(deletes))
  })

  // Registers resources, so it runs last.
  it('takes in a many-to-many owner added after the deletes before it', async () => {
    const ids = (await api.resources.authors.postMany({ data: [{ name: 'Kept' }, { name: 'Gone' }], returning: 'minimal' })).data.map(row => row.id)
    await api.resources.authors.deleteMany({ ids: [ids[1]] })
    await addVersionedAuthorShelves(api)
    await assert.rejects(api.resources.authors.deleteMany({ ids: [ids[0]] }), error => {
      const refusal = refusalOf(error, RestApiBulkWriteUnsupportedError)
      assert.ok(refusal, `${error.name}: ${error.message}`)
      assert.match(refusal.message, /deletes advance the version of 'shelves' through a many-to-many relationship/)
      return true
    })
    assert.equal(await fixture.count('authors'), 1)
  })
})

// notes declare no id field: the rows of a shared-record patch differ only in
// the id no field's rule sees, so the shared record is validated once.
describe(`Shared-record patch costs without an id field (${storageMode.mode})`, () => {
  let fixture, api

  before(async () => {
    fixture = await createConformanceFixture({ createApi: createSharedPatchApi, tables: { tasks: 'shared_patch_tasks', notes: 'shared_patch_notes' } })
    api = fixture.api
  })
  after(async () => { await fixture?.close() })

  it('validates the shared record of patchWhereIds and patchWhere once, at 10 and 1,000 rows', async () => {
    const counts = {}
    for (const size of [10, 1000]) {
      await fixture.reset()
      const ids = (await api.resources.notes.postMany({ data: Array.from({ length: size }, (_, index) => ({ title: `Note ${index}` })), returning: 'minimal' })).data.map(row => row.id)
      await measureSharedPatches(api, 'notes', size, counts, {
        patchWhereIds: () => api.resources.notes.patchWhereIds({ ids, data: { title: 'Renamed' } }),
        patchWhere: () => api.resources.notes.patchWhere({ all: true, data: { title: 'Again' } })
      })
      assert.equal(await fixture.count('notes'), size)
      const stored = await api.resources.notes.query({ format: 'plain', queryParams: { page: { size: 10 } } })
      assert.ok(stored.data.every(row => row.title === 'Again'))
    }
    for (const name of ['patchWhereIds', 'patchWhere']) {
      for (const size of [10, 1000]) {
        assert.equal(counts[`${name} ${size} contracts`], 1, JSON.stringify(counts))
        assert.equal(counts[`${name} ${size} validations`], 1, JSON.stringify(counts))
      }
    }
  })
})
