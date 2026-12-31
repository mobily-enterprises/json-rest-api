import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createIdConformanceApi, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'

const GROUPS = 10
const highestChild = (group, children) => String(1000 + group * children)

// A hasOne whose parents hold several children (left by competing replacements)
// lists the highest target id per parent. Its include and its linkage read one
// row per parent, with and without window functions, whatever the children.
describe(`hasOne reads one row per parent (${storageMode.mode})`, () => {
  let fixture
  const warnings = []
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createIdConformanceApi,
      apiOptions: { logging: { logger: { warn: (...args) => { warnings.push(args) } } } },
      tables: { memberships: 'conformance_memberships', items: 'conformance_items', groups: 'conformance_groups' }
    })
  })
  after(async () => { await fixture?.close() })

  // Group g's children are 1000 + (g - 1) * children + 1 through 1000 + g * children.
  async function seedChildren (children) {
    await fixture.reset()
    const { knex, api } = fixture
    await seedStorageAdapterRecords(knex, api.resources.groups.vars.schemaInfo,
      Array.from({ length: GROUPS }, (_, index) => ({ id: String(index + 1), name: `Group ${index + 1}` })))
    const items = Array.from({ length: GROUPS * children }, (_, index) => ({
      id: String(1001 + index), name: `Item ${1001 + index}`, groupId: String(Math.floor(index / children) + 1), active: true, score: 0
    }))
    for (let offset = 0; offset < items.length; offset += 100) {
      await seedStorageAdapterRecords(knex, api.resources.items.vars.schemaInfo, items.slice(offset, offset + 100))
    }
  }

  async function measureRows (work, { windowFunctions }) {
    const capabilities = fixture.api.knex.capabilities
    const sql = []
    let rows = 0
    const count = query => { sql.push(query.sql) }
    const read = response => { if (Array.isArray(response)) rows += response.length }
    capabilities.windowFunctions = windowFunctions
    warnings.length = 0
    fixture.knex.on('query', count)
    fixture.knex.on('query-response', read)
    try {
      const result = await work()
      return { result, statements: sql.length, sql, rows, warnings: warnings.filter(([message]) => message.includes('Multiple records found for hasOne')).length }
    } finally {
      fixture.knex.removeListener('query', count)
      fixture.knex.removeListener('query-response', read)
      capabilities.windowFunctions = true
    }
  }

  const atTwoSizes = async (work, options) => {
    await seedChildren(2)
    const small = await measureRows(work, options)
    await seedChildren(50)
    const large = await measureRows(work, options)
    // The highest child is the MAX per parent whether or not the database has window functions: one SQL form.
    assert.equal([...small.sql, ...large.sql].some(sql => /row_number\s*\(|over\s*\(/i.test(sql)), false, [...small.sql, ...large.sql].join('\n'))
    assert.equal(large.statements, small.statements, `statements: ${small.statements} at 2 children per parent, ${large.statements} at 50`)
    assert.equal(large.rows, small.rows, `rows read: ${small.rows} at 2 children per parent, ${large.rows} at 50`)
    return { small, large }
  }

  // The hasOne alone: the to-many linkage beside it reads up to its cap, which more children reach.
  const groupsPage = (queryParams, format = 'jsonapi') => () => fixture.api.resources.groups.query({ format, queryParams: { sort: ['id'], fields: { groups: 'name,firstItem' }, ...queryParams } })

  for (const windowFunctions of [true, false]) {
    const label = windowFunctions ? 'with window functions' : 'without window functions'

    it(`includes the highest child per parent, reading one row each, ${label}`, async () => {
      const { small, large } = await atTwoSizes(groupsPage({ include: ['firstItem'] }), { windowFunctions })
      for (const [children, { result }] of [[2, small], [50, large]]) {
        assert.equal(result.data.length, GROUPS)
        for (const group of result.data) {
          assert.deepEqual(group.relationships.firstItem.data, { type: 'items', id: highestChild(Number(group.id), children) })
        }
        assert.deepEqual(result.included.map(item => item.id).sort(), result.data.map(group => highestChild(Number(group.id), children)).sort())
        for (const item of result.included) assert.deepEqual(Object.keys(item.attributes).filter(key => key.startsWith('__')), [], 'no internal column reaches the attributes')
      }
      // Table storage warns once per include that found duplicates, whatever their number.
      assert.equal(large.warnings, small.warnings)
      if (!storageMode.isAnyApi()) assert.equal(small.warnings, 1)
    })

    it(`includes the highest child in the plain format, ${label}`, async () => {
      const { large } = await atTwoSizes(groupsPage({ include: ['firstItem'] }, 'plain'), { windowFunctions })
      large.result.data.forEach(group => {
        assert.equal(String(group.firstItem.id), highestChild(Number(group.id), 50))
        assert.deepEqual(Object.keys(group.firstItem).filter(key => key.startsWith('__')), [])
      })
    })

    it(`lists the highest child as linkage, reading one row per parent, ${label}`, async () => {
      const { large } = await atTwoSizes(groupsPage({}), { windowFunctions })
      large.result.data.forEach(group => {
        assert.deepEqual(group.relationships.firstItem.data, { type: 'items', id: highestChild(Number(group.id), 50) })
      })
    })

    it(`answers the relationship endpoint with the highest child, reading one row, ${label}`, async () => {
      const { large } = await atTwoSizes(() => fixture.api.resources.groups.getRelationship({ id: '3', relationshipName: 'firstItem' }), { windowFunctions })
      assert.deepEqual(large.result.data, { type: 'items', id: highestChild(3, 50) })
    })
  }
})
