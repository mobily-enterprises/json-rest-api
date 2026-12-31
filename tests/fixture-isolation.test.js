import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import knexLib from 'knex'
import { createFixtureIsolationApis, seedFixtureIsolationApis } from './fixtures/api-configs.js'
import { createConformanceFixture } from './fixtures/conformance.js'
import { cleanTables, countRecords } from './helpers/test-utils.js'

// SQLite on purpose: the subject is fixture isolation between in-memory databases.
const sharedDb = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
const separateDb = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })

describe('Fixture isolation between API instances and database connections', () => {
  let fixtures
  before(async () => { fixtures = await createFixtureIsolationApis(sharedDb, separateDb) })
  after(async () => { await Promise.all([sharedDb.destroy(), separateDb.destroy()]) })
  beforeEach(async () => {
    await cleanTables(sharedDb, ['isolation_left_countries', 'isolation_right_countries'])
    await cleanTables(separateDb, ['isolation_left_countries'])
    await seedFixtureIsolationApis(fixtures)
  })

  const names = async api => (await api.resources.countries.query({ format: 'jsonapi' })).data.map(record => record.attributes.name)

  it('preserves existing tenant data when another API is initialized', () => {
    assert.deepEqual(fixtures.afterSetup.data.map(record => record.attributes.name), ['Before another API'])
  })

  it('cleans one tenant without changing other tenants or databases', async () => {
    await cleanTables(sharedDb, ['isolation_left_countries'])
    assert.deepEqual(await names(fixtures.first), [])
    assert.deepEqual(await names(fixtures.second), ['Second'])
    assert.deepEqual(await names(fixtures.third), ['Third'])
  })

  it('counts matching table names using their own database and tenant', async () => {
    assert.equal(await countRecords(sharedDb, 'isolation_left_countries'), 1)
    assert.equal(await countRecords(sharedDb, 'isolation_right_countries'), 1)
    assert.equal(await countRecords(separateDb, 'isolation_left_countries'), 1)
  })

  it('reports missing fixture tables instead of silently passing cleanup or counts', async () => {
    await assert.rejects(cleanTables(sharedDb, ['missing_fixture_table']), /missing_fixture_table/)
    await assert.rejects(countRecords(sharedDb, 'missing_fixture_table'), /missing_fixture_table/)
  })
})

describe('A shared seeding', () => {
  let fixture
  let seeds = 0
  let seeding
  before(async () => {
    fixture = await createConformanceFixture()
    seeding = fixture.seedOnce(async () => {
      seeds++
      await fixture.seed('groups', { name: 'Seeded' })
    })
  })
  after(async () => { await fixture.close() })

  const post = (name, transaction) => fixture.api.resources.groups.post({ transaction, format: 'jsonapi', returning: 'minimal', document: { data: { type: 'groups', attributes: { name } } } })

  it('seeds again after any write the driver sends, and not after reads', async () => {
    const reseeds = async (label, work) => {
      await seeding.ensure()
      const before = seeds
      await work()
      await seeding.ensure()
      return [label, seeds - before]
    }
    const results = [
      await reseeds('query', () => fixture.api.resources.groups.query({ format: 'jsonapi' })),
      await reseeds('get', () => fixture.api.resources.groups.get({ id: '1', format: 'jsonapi' })),
      await reseeds('post', () => post('Posted')),
      await reseeds('post in a transaction', () => fixture.api.transaction(transaction => post('In a transaction', transaction))),
      // A raw statement the API never sees; it matches no row, as the shape of the statement is what counts.
      await reseeds('raw delete', () => fixture.knex.raw(`delete from ${fixture.storage === 'anyapi' ? 'any_records' : 'conformance_groups'} where 1 = 0`)),
      await reseeds('nothing', async () => {})
    ]
    assert.deepEqual(results, [['query', 0], ['get', 0], ['post', 1], ['post in a transaction', 1], ['raw delete', 1], ['nothing', 0]])
    assert.deepEqual((await fixture.api.resources.groups.query({ format: 'jsonapi' })).data.map(record => record.attributes.name), ['Seeded'])
  })
})
