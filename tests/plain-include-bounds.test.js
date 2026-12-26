import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createChainNodesApi } from './fixtures/api-configs.js'

// Plain output expands linked records only along the requested include paths; every other link reads as its id. A
// chain of self-linked rows, each with two links to the next, must therefore read in output proportional to the rows,
// not once per path (2^n objects for an n-row chain).
const countObjects = value => {
  if (Array.isArray(value)) return value.reduce((sum, entry) => sum + countObjects(entry), 0)
  if (value === null || typeof value !== 'object') return 0
  return 1 + Object.values(value).reduce((sum, entry) => sum + countObjects(entry), 0)
}

describe('Plain reads expand only the requested include paths', () => {
  let fixture
  let nodes

  before(async () => {
    fixture = await createConformanceFixture({ createApi: createChainNodesApi, tables: { chain_nodes: 'chain_nodes' } })
    nodes = fixture.api.resources.chain_nodes
  })
  beforeEach(() => fixture.reset())
  after(() => fixture?.close())

  // Rows 1..size; row i links left and right to row i + 1, the last links to nothing.
  const seedChain = async size => {
    for (let id = size; id >= 1; id -= 1) {
      const next = id < size ? { type: 'chain_nodes', id: String(id + 1) } : null
      await nodes.post({
        format: 'jsonapi',
        document: {
          data: { type: 'chain_nodes', id: String(id), attributes: { name: `Node ${id}` }, relationships: { left: { data: next }, right: { data: next } } }
        }
      })
    }
  }

  for (const size of [16, 40]) {
    it(`reads a ${size}-row chain with a shallow include in output proportional to the rows`, async () => {
      await seedChain(size)
      const started = performance.now()
      const result = await nodes.query({ format: 'plain', queryParams: { include: ['left'], page: { size }, sort: ['id'] } })
      const elapsed = performance.now() - started
      assert.equal(result.data.length, size)
      // Per row: the row, its expanded left target, that target's left and right ids, and its own right id.
      const objects = countObjects(result.data)
      assert.ok(objects <= size * 5, `${objects} objects for ${size} rows`)
      // AnyAPI storage orders ids as text, so rows are found by id.
      const byId = new Map(result.data.map(row => [row.id, row]))
      assert.deepEqual(byId.get('1'), {
        id: '1',
        name: 'Node 1',
        left: { id: '2', name: 'Node 2', left: { id: '3' }, right: { id: '3' } },
        right: { id: '2' }
      })
      assert.deepEqual(byId.get(String(size)), { id: String(size), name: `Node ${size}` })
      assert.ok(elapsed < 5000, `plain read took ${Math.round(elapsed)} ms`)
    })
  }

  it('expands no linked record when no include is requested, even one that is a primary row', async () => {
    await seedChain(4)
    const result = await nodes.query({ format: 'plain', queryParams: { sort: ['id'] } })
    assert.deepEqual(result.data.map(row => [row.id, row.left, row.right]), [
      ['1', { id: '2' }, { id: '2' }],
      ['2', { id: '3' }, { id: '3' }],
      ['3', { id: '4' }, { id: '4' }],
      ['4', undefined, undefined]
    ])
    const single = await nodes.get({ id: '1', format: 'plain' })
    assert.deepEqual(single, { id: '1', name: 'Node 1', left: { id: '2' }, right: { id: '2' } })
  })

  it('follows each include path to its own depth and no further', async () => {
    await seedChain(5)
    const single = await nodes.get({ id: '1', format: 'plain', queryParams: { include: ['left.right', 'right'] } })
    assert.deepEqual(single, {
      id: '1',
      name: 'Node 1',
      left: { id: '2', name: 'Node 2', left: { id: '3' }, right: { id: '3', name: 'Node 3', left: { id: '4' }, right: { id: '4' } } },
      right: { id: '2', name: 'Node 2', left: { id: '3' }, right: { id: '3' } }
    })
  })
})
