import { describe, it, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createBulkOperationsApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { refusalOf } from './helpers/test-utils.js'
import { RestApiBulkWriteUnsupportedError, RestApiResourceError } from '../index.js'

const tables = { countries: 'basic_countries', publishers: 'basic_publishers', authors: 'basic_authors', books: 'basic_books', book_authors: 'basic_book_authors' }
const country = id => ({ country: { data: { type: 'countries', id } } })

// postMany, patchMany and deleteMany on resources with belongsTo and many-to-many relationships.
// A batch that one invalid record refuses, naming its index: data-access-writes.test.js.
describe(`Many-row writes on related resources (${storageMode.mode})`, () => {
  let fixture, api, countryId

  before(async () => {
    fixture = await createConformanceFixture({ createApi: createBulkOperationsApi, tables })
    api = fixture.api
  })
  after(async () => { await fixture?.close() })
  beforeEach(async () => {
    await fixture.reset()
    countryId = (await api.resources.countries.post({ document: { data: { type: 'countries', attributes: { name: 'Test Country', code: 'TC' } } } })).data.id
  })

  it('creates records with belongsTo relationships in input order', async () => {
    const result = await api.resources.publishers.postMany({
      returning: 'full',
      format: 'jsonapi',
      document: { data: ['One', 'Two', 'Three'].map(name => ({ type: 'publishers', attributes: { name }, relationships: country(countryId) })) }
    })
    assert.deepEqual(result.data.map(row => row.attributes.name), ['One', 'Two', 'Three'])
    for (const publisher of result.data) assert.equal(publisher.relationships.country.data.id, countryId)
    const stored = await api.resources.publishers.query({ format: 'jsonapi', queryParams: { sort: ['name'] } })
    assert.deepEqual(stored.data.map(row => row.attributes.name), ['One', 'Three', 'Two'])
  })

  it('checks belongsTo targets for the whole batch', async () => {
    await assert.rejects(api.resources.publishers.postMany({
      document: {
        data: [
          { type: 'publishers', attributes: { name: 'Linked' }, relationships: country(countryId) },
          { type: 'publishers', attributes: { name: 'Orphan' }, relationships: country('999') }
        ]
      }
    }), error => {
      assert.equal(refusalOf(error, RestApiResourceError)?.code, 'REST_API_RESOURCE')
      assert.equal(refusalOf(error, RestApiResourceError).subtype, 'not_found')
      return true
    })
    assert.equal(await fixture.count('publishers'), 0)
  })

  it('refuses many-to-many links, which need single writes', async () => {
    const [author] = (await api.resources.authors.postMany({ data: [{ name: 'Writer' }], returning: 'minimal' })).data
    await assert.rejects(api.resources.books.postMany({
      document: { data: [{ type: 'books', attributes: { title: 'Linked' }, relationships: { ...country(countryId), authors: { data: [{ type: 'authors', id: author.id }] } } }] }
    }), error => refusalOf(error, RestApiBulkWriteUnsupportedError)?.code === 'REST_API_BULK_WRITE_UNSUPPORTED')
    assert.equal(await fixture.count('books'), 0)
  })

  it('updates attributes and belongsTo links of many records', async () => {
    const other = (await api.resources.countries.post({ document: { data: { type: 'countries', attributes: { name: 'Other', code: 'OT' } } } })).data.id
    const created = await api.resources.publishers.postMany({ data: [{ name: 'A', country: countryId }, { name: 'B', country: countryId }], returning: 'minimal' })
    const ids = created.data.map(row => row.id)
    const updated = await api.resources.publishers.patchMany({
      format: 'jsonapi',
      returning: 'full',
      document: { data: ids.map((id, index) => ({ type: 'publishers', id, attributes: { name: `Renamed ${index}` }, relationships: country(other) })) }
    })
    assert.deepEqual(updated.data.map(row => [row.attributes.name, row.relationships.country.data.id]), [['Renamed 0', other], ['Renamed 1', other]])
  })

  it('deletes records with their many-to-many links', async () => {
    const authors = await api.resources.authors.postMany({ data: [{ name: 'One' }, { name: 'Two' }], returning: 'minimal' })
    const book = (await api.resources.books.post({
      document: { data: { type: 'books', attributes: { title: 'Linked' }, relationships: { ...country(countryId), authors: { data: authors.data } } } }
    })).data
    // Table storage keeps the links in the pivot table, AnyAPI in its link table.
    const linked = async () => (await api.resources.books.get({ id: book.id, format: 'jsonapi', queryParams: { include: ['authors'] } })).data.relationships.authors.data.length
    assert.equal(await linked(), 2)
    assert.equal(await fixture.count('book_authors'), 2)

    const deleted = await api.resources.authors.deleteMany({ ids: authors.data.map(author => author.id), returning: 'minimal' })
    assert.deepEqual(deleted.data, authors.data)
    assert.equal(await fixture.count('authors'), 0)
    assert.equal(await linked(), 0)
    assert.equal(await fixture.count('book_authors'), 0)
    await assert.rejects(api.resources.authors.deleteMany({ ids: authors.data.map(author => author.id) }), error => refusalOf(error, RestApiResourceError)?.subtype === 'not_found')
  })

  it('writes large batches in chunks of one statement each', async () => {
    const statements = []
    const record = query => { if (/^insert/i.test(query.sql)) statements.push(query.sql) }
    fixture.knex.on('query', record)
    try {
      await api.resources.authors.postMany({ data: Array.from({ length: 250 }, (_, index) => ({ name: `Author ${index}` })), chunkSize: 100 })
    } finally { fixture.knex.removeListener('query', record) }
    assert.equal(statements.length, 3)
    assert.equal(await fixture.count('authors'), 250)
  })
})
