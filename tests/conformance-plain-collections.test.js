import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createIdConformanceApi, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'

describe(`Large plain include conversion (${storageMode.mode})`, () => {
  let fixture
  const size = 1500
  const roots = ['100000', '100001']
  // Every `hiddenEvery`th target is hidden.
  const targetsOf = (count, hiddenEvery = 100) => Array.from({ length: count }, (_, index) => ({ id: String(index + 1), name: `${(index + 1) % hiddenEvery ? 'Group' : 'Hidden'} ${index + 1}` }))
  const childrenOf = targets => targets.map((target, index) => ({ id: target.id, name: `Child ${target.id}`, groupId: target.id, subjectType: 'groups', subjectId: roots[index % 2], active: true, score: 0 }))
  const targets = targetsOf(size)
  const children = childrenOf(targets)
  const seedTargets = async (count, hiddenEvery) => {
    const seed = async (type, rows) => {
      for (let offset = 0; offset < rows.length; offset += 100) await seedStorageAdapterRecords(fixture.knex, fixture.api.resources[type].vars.schemaInfo, rows.slice(offset, offset + 100))
    }
    const seeded = targetsOf(count, hiddenEvery)
    await seed('groups', [...roots.map(id => ({ id, name: 'Parent' })), ...seeded])
    await seed('items', childrenOf(seeded))
  }
  const read = method => fixture.api.resources.groups[method]({
    ...(method === 'get' ? { id: roots[0] } : {}),
    format: 'plain',
    queryParams: {
      ...(method === 'query' ? { filters: { name: 'Parent' }, sort: ['id'] } : {}),
      include: ['mentions.group.items'],
      fields: { groups: 'name,mentions,items', items: 'name,group' }
    }
  }, { hideRows: true })
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createIdConformanceApi,
      tables: { items: 'conformance_items', groups: 'conformance_groups', memberships: 'conformance_memberships' },
      apiOptions: {
        collectionInclude: { limit: null },
        resourcePolicy: ({ query, context, column }) => {
          if (context.hideRows) query.whereNot(column('name'), 'like', 'Hidden%')
          return true
        }
      }
    })
    // The expansion tests only read, so the rows are seeded once; the cost comparison, last, seeds again.
    await seedTargets(size)
  })
  after(async () => { await fixture?.close() })

  for (const method of ['get', 'query']) {
    it(`expands all visible targets through ${method} with sparse fields and cycle references`, async () => {
      const result = await read(method)
      const parents = method === 'get' ? [result] : result.data
      assert.deepEqual(parents.map(parent => parent.id).sort(), method === 'get' ? [roots[0]] : roots)
      for (const parent of parents) {
        assert.equal(parent.name, 'Parent')
        const expected = children.filter(child => child.subjectId === parent.id)
        assert.equal(parent.mentions.length, expected.length)
        const byId = new Map(parent.mentions.map(child => [child.id, child]))
        for (const child of expected) {
          const actual = byId.get(child.id)
          assert.equal(actual.name, child.name)
          assert.equal(actual.score, undefined)
          if (Number(child.id) % 100 === 0) assert.equal(actual.group, undefined)
          else {
            assert.equal(actual.group.name, `Group ${child.id}`)
            assert.deepEqual(actual.group.items, [{ id: child.id }])
          }
        }
      }
      assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
    })
  }

  it('expands 1,500 targets in as many statements as 15, through get and query', async () => {
    const large = { get: await fixture.measure(() => read('get')), query: await fixture.measure(() => read('query')) }
    await fixture.reset()
    // Hidden targets among the 15 too: a reference to one costs its own visibility read.
    await seedTargets(15, 10)
    for (const method of ['get', 'query']) {
      const small = await fixture.measure(() => read(method))
      const mentions = (method === 'get' ? [small.result] : small.result.data).flatMap(parent => parent.mentions)
      assert.equal(mentions.length, method === 'get' ? 8 : 15)
      assert.equal(large[method].statements, small.statements, `${method} at 15 targets: ${small.sql.join(' | ')}\nat 1,500: ${large[method].sql.join(' | ')}`)
    }
  })
})
