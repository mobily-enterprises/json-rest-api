import { createConformanceApi } from './api-configs.js'
import { cleanTables, countRecords, createJsonApiDocument } from '../helpers/test-utils.js'
import { storageMode } from '../helpers/storage-mode.js'
import { createTestDatabase, movePastExplicitIds } from '../helpers/test-database.js'
import { measureStatements } from '../helpers/measure-statements.js'

// A statement that may change rows: everything but reads, transaction control and locks.
const WRITE = /^\s*(?:insert|update|delete|replace|merge|truncate|create|drop|alter)\b|^\s*with\b[\s\S]*\b(?:insert|update|delete)\b/i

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
    // Any statement that may write, from the driver's query events (a transaction's too), marks every
    // seeding not being made changed, whatever sent it: the API, a raw statement or the fixture itself.
    const markWrites = query => { if (WRITE.test(query.sql)) changed() }
    knex.on('query', markWrites)
    const fixture = {
      api,
      knex,
      databaseName: database.name,
      storage: actualStorage,
      idOrder: actualStorage === 'anyapi' ? 'lexical' : 'numeric',
      async reset () {
        await cleanTables(knex, Object.values(tables), { storage })
        nextIds.clear()
      },
      async seed (type, attributes, relationships, { generatedId = false, context } = {}) {
        const id = (nextIds.get(type) || 0) + 1
        const inputRecord = createJsonApiDocument(type, attributes, relationships)
        if (!generatedId) inputRecord.data.id = String(id)
        const created = (await api.resources[type].post({
          format: 'jsonapi',
          returning: 'full',
          document: inputRecord
        }, context)).data
        if (!generatedId) {
          nextIds.set(type, id)
          if (actualStorage === 'knex') await movePastExplicitIds(knex, api.resources[type].vars.schemaInfo.tableName)
        }
        return created
      },
      // A read-only test calls ensure() first: it resets and seeds only when a write has run since.
      seedOnce (seedFn) {
        const seeding = { current: false, running: false }
        seedings.add(seeding)
        return {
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
      measure: work => measureStatements(knex, work),
      async close () {
        knex.removeListener('query', markWrites)
        try { await database.close() } finally { storageMode.clearRegistry(knex) }
      }
    }
    return fixture
  } catch (error) {
    knex.removeAllListeners('query')
    try { await database.close() } finally { storageMode.clearRegistry(knex) }
    throw error
  }
}
