import { createConformanceApi } from './api-configs.js'
import { cleanTables, countRecords, createJsonApiDocument } from '../helpers/test-utils.js'
import { storageMode } from '../helpers/storage-mode.js'
import { createTestDatabase } from '../helpers/test-database.js'

export async function createConformanceFixture ({
  storage = storageMode.mode,
  knexConfig,
  databaseOptions,
  apiOptions = {},
  createApi = createConformanceApi,
  tables = { items: 'conformance_items', groups: 'conformance_groups' }
} = {}) {
  const database = await createTestDatabase(knexConfig, databaseOptions)
  const { knex } = database
  try {
    const api = await createApi(knex, { ...apiOptions, storage })
    const actualStorage = api.anyapi ? 'anyapi' : 'knex'
    if (actualStorage !== storage) throw new Error(`Expected ${storage} fixture, got ${actualStorage}`)
    const nextIds = new Map()
    const seedings = new Set()
    const changed = () => { for (const seeding of seedings) if (!seeding.running) seeding.current = false }
    const fixture = {
      api,
      knex,
      databaseName: database.name,
      storage: actualStorage,
      idOrder: actualStorage === 'anyapi' ? 'lexical' : 'numeric',
      async reset () {
        changed()
        await cleanTables(knex, Object.values(tables), { storage })
        nextIds.clear()
      },
      async seed (type, attributes, relationships, { generatedId = false, context } = {}) {
        changed()
        const id = (nextIds.get(type) || 0) + 1
        const inputRecord = createJsonApiDocument(type, attributes, relationships)
        if (!generatedId) inputRecord.data.id = String(id)
        const created = (await api.resources[type].post({
          format: 'jsonapi',
          returning: 'full',
          document: inputRecord
        }, context)).data
        if (!generatedId) nextIds.set(type, id)
        return created
      },
      // A read-only test calls ensure() first: it resets and seeds only when a test changed the data. The
      // fixture's seed() and reset() mark the seed changed; call changed() after a write made another way.
      seedOnce (seedFn) {
        const seeding = { current: false, running: false }
        seedings.add(seeding)
        return {
          changed () { seeding.current = false },
          async ensure () {
            if (seeding.current) return
            seeding.running = true
            try {
              await fixture.reset()
              await seedFn()
            } finally { seeding.running = false }
            seeding.current = true
          }
        }
      },
      count: type => countRecords(knex, tables[type], { storage }),
      // Statements the work runs, from the driver's query events.
      async measure (work) {
        const statements = []
        const record = query => statements.push(query.sql)
        knex.on('query', record)
        try {
          const result = await work()
          return { result, statements: statements.length, sql: statements }
        } finally {
          knex.removeListener('query', record)
        }
      },
      async close () {
        try { await database.close() } finally { storageMode.clearRegistry(knex) }
      }
    }
    return fixture
  } catch (error) {
    try { await database.close() } finally { storageMode.clearRegistry(knex) }
    throw error
  }
}
