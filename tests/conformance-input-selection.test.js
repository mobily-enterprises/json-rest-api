import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createQueryConformanceApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { causesOf } from './helpers/test-utils.js'

const documentFor = (attributes, id, relationships) => ({
  data: { type: 'items', ...(id === undefined ? {} : { id }), attributes, ...(relationships ? { relationships } : {}) }
})

describe(`Independent input and output (${storageMode.mode})`, () => {
  let fixture, items, group, finishError
  before(async () => {
    fixture = await createConformanceFixture({ apiOptions: { format: undefined } })
    items = fixture.api.resources.items
    await fixture.api.customize({
      hooks: {
        finishPost: {
          functionName: 'input-selection-finish-failure',
          // Only single writes set finishError; many-row writes have nothing for it to do.
          batch: true,
          handler: () => { if (finishError) throw finishError }
        }
      }
    })
  })
  beforeEach(async () => {
    finishError = undefined
    await fixture.reset()
    group = await fixture.seed('groups', { name: 'Group' })
  })
  after(async () => { await fixture?.close() })

  for (const inputKey of ['data', 'document']) {
    for (const format of ['plain', 'jsonapi']) {
      for (const method of ['post', 'put', 'patch']) {
        for (const returning of ['full', 'minimal', 'none']) {
          it(`${method} accepts ${inputKey} with ${format}/${returning}`, async () => {
            const id = method === 'post' ? '99' : (await fixture.seed('items', { name: 'Before' })).id
            const attributes = { name: 'After', active: false, score: 4 }
            const input = inputKey === 'data'
              ? { id, ...attributes, group: group.id }
              : documentFor(attributes, id, { group: { data: { type: 'groups', id: group.id } } })
            const result = await items[method]({ id, [inputKey]: input, format, returning })
            if (returning === 'none') assert.equal(result, undefined)
            else if (returning === 'minimal') {
              const identifier = { type: 'items', id }
              assert.deepEqual(result, format === 'plain' ? identifier : { data: identifier })
            } else {
              assert.equal(format === 'plain' ? result.name : result.data.attributes.name, 'After')
              assert.equal(format === 'plain' ? result.group.id : result.data.relationships.group.data.id, group.id)
            }
            const stored = await items.get({ id })
            assert.equal(stored.name, 'After')
            assert.equal(stored.group.id, group.id)
          })
        }
      }
    }

    it(`${inputKey} defaults to plain output, including query collections`, async () => {
      const input = inputKey === 'data' ? { name: 'Default' } : documentFor({ name: 'Default' })
      const result = await items.post({ [inputKey]: input })
      assert.equal(result.name, 'Default')
      assert.equal(Object.hasOwn(result, 'attributes'), false)
      const collection = await items.query()
      assert.equal(collection.data[0].name, 'Default')
    })

    it(`${inputKey} response failure rolls back even with the other output format`, async () => {
      finishError = new Error('Cannot prepare successful response')
      const input = inputKey === 'data' ? { name: 'Rolled back' } : documentFor({ name: 'Rolled back' })
      await assert.rejects(items.post({ [inputKey]: input, format: inputKey === 'data' ? 'jsonapi' : 'plain' }), error => {
        assert.equal(error.cause, finishError)
        assert.equal(error.transactionOutcome, 'rolledBack')
        return true
      })
      assert.equal(await fixture.count('items'), 0)
    })
  }

  for (const format of ['plain', 'jsonapi']) {
    for (const inputKey of ['data', 'document']) {
      it(`many-row writes accept ${inputKey} with ${format} output`, async () => {
        const records = [{ name: 'First' }, { name: 'Second' }]
        const input = inputKey === 'data' ? records : { data: records.map(attributes => documentFor(attributes).data) }
        const created = await items.postMany({ [inputKey]: input, format, returning: 'full' })
        assert.equal(created.data.length, 2)
        assert.equal(format === 'plain' ? created.data[0].name : created.data[0].attributes.name, 'First')
        const changes = inputKey === 'data'
          ? created.data.map(record => ({ id: record.id, name: 'Changed' }))
          : { data: created.data.map(record => documentFor({ name: 'Changed' }, record.id).data) }
        const updated = await items.patchMany({ [inputKey]: changes, format, returning: 'full' })
        assert.equal(updated.data.length, 2)
        assert.equal(format === 'plain' ? updated.data[0].name : updated.data[0].attributes.name, 'Changed')
      })
    }
  }

  for (const params of [
    {}, { data: undefined }, { document: undefined }, { data: null }, { document: null },
    { data: [] }, { document: [] },
    { data: { name: 'Bad' }, document: undefined },
    { data: undefined, document: documentFor({ name: 'Bad' }) },
    { data: { name: 'Bad' }, document: documentFor({ name: 'Bad' }) },
    { inputRecord: { name: 'Old' } },
    { data: { name: 'Bad' }, inputRecord: undefined },
    { document: { ...documentFor({ name: 'Bad' }), included: [] } },
    { document: { ...documentFor({ name: 'Bad' }), errors: [] } }
  ]) {
    it(`rejects invalid selection ${JSON.stringify(params)} before SQL`, async () => {
      const statements = []
      const capture = query => statements.push(query.sql)
      fixture.knex.on('query', capture)
      try {
        await assert.rejects(items.post(params), { code: 'REST_API_VALIDATION' })
        assert.deepEqual(statements, [])
      } finally { fixture.knex.off('query', capture) }
    })
  }

  it('does not infer input selection from inherited properties', async () => {
    await assert.rejects(items.post(Object.create({ data: { name: 'Inherited' } })), { code: 'REST_API_VALIDATION' })
  })

  for (const [method, params] of [
    ['postMany', {}], ['postMany', { data: undefined }], ['postMany', { data: [] }], ['postMany', { document: { data: [] } }],
    ['postMany', { data: [null] }], ['postMany', { data: [{ name: 'Bad' }], document: { data: [] } }],
    ['postMany', { inputRecords: [{ name: 'Old' }] }], ['postMany', { data: [{ name: 'Bad' }], atomic: false }],
    ['patchMany', { operations: [{ id: '1', data: { name: 'Old shape' } }] }], ['patchMany', { document: documentFor({ name: 'Bad' }, '1') }]
  ]) {
    it(`${method} rejects invalid selection ${JSON.stringify(params)} before SQL`, async () => {
      const statements = []
      const capture = query => statements.push(query.sql)
      fixture.knex.on('query', capture)
      try {
        await assert.rejects(items[method](params), error => causesOf(error).some(reason => reason.code === 'REST_API_VALIDATION'))
        assert.deepEqual(statements, [])
      } finally { fixture.knex.off('query', capture) }
    })
  }
})

// Plain input names to-many links by their ids alone; it enters the same contract as a document.
describe(`Plain to-many relationship input (${storageMode.mode})`, () => {
  let fixture, items, first, second
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createQueryConformanceApi,
      tables: { items: 'conformance_items', groups: 'conformance_groups', memberships: 'conformance_memberships' }
    })
    items = fixture.api.resources.items
  })
  beforeEach(async () => {
    await fixture.reset()
    first = await fixture.seed('groups', { name: 'First' })
    second = await fixture.seed('groups', { name: 'Second' })
  })
  after(async () => { await fixture?.close() })
  const collections = async id => (await items.getRelationship({ id, relationshipName: 'collections' })).data

  it('types many-to-many ids with the declared target, not the relationship name', async () => {
    const created = await items.post({ data: { name: 'Child', active: true, score: 0, collections: [first.id] }, format: 'plain', returning: 'minimal' })
    assert.deepEqual(await collections(created.id), [{ type: 'groups', id: first.id }])
    await items.patch({ id: created.id, data: { collections: [second.id] }, returning: 'none' })
    assert.deepEqual(await collections(created.id), [{ type: 'groups', id: second.id }])
    const members = await fixture.api.resources.groups.getRelationship({ id: second.id, relationshipName: 'members' })
    assert.deepEqual(members.data, [{ type: 'items', id: created.id }])
  })

  for (const [label, valueOf] of [['null', () => null], ['an id', group => group.id], ['an object', group => ({ id: group.id })]]) {
    it(`refuses ${label} for a to-many relationship and keeps the links`, async () => {
      const child = await fixture.seed('items', { name: 'Child' }, { collections: { data: [{ type: 'groups', id: first.id }] } })
      const input = valueOf(second)
      await assert.rejects(items.patch({ id: child.id, data: { name: 'Renamed', collections: input }, returning: 'none' }), error => {
        const cause = causesOf(error).find(reason => reason.code === 'REST_API_VALIDATION')
        assert.equal(cause.code, 'REST_API_VALIDATION')
        assert.deepEqual(cause.details.fields, ['data.relationships.collections.data'])
        return true
      })
      assert.equal((await items.get({ id: child.id, format: 'plain' })).name, 'Child')
      assert.deepEqual(await collections(child.id), [{ type: 'groups', id: first.id }])
    })
  }
})

// Each refusal by its message and fields: the contract validation after it throws the same code.
describe(`Write input selection refusals (${storageMode.mode})`, () => {
  let fixture
  before(async () => { fixture = await createConformanceFixture({ apiOptions: { format: undefined } }) })
  after(async () => { await fixture?.close() })

  for (const [params, message, fields] of [
    [{}, 'Supply exactly one of data or document', ['data', 'document']],
    [{ data: { name: 'Bad' }, document: documentFor({ name: 'Bad' }) }, 'Supply exactly one of data or document', ['data', 'document']],
    [{ document: null }, 'document must be an object', ['document']],
    [{ document: [documentFor({ name: 'Bad' }).data] }, 'document must be an object', ['document']],
    [{ document: { ...documentFor({ name: 'Bad' }), included: [] } }, "Write documents do not support 'included'", ['document.included']],
    [{ document: { ...documentFor({ name: 'Bad' }), errors: [] } }, "Write documents do not support 'errors'", ['document.errors']],
    [{ document: { ...documentFor({ name: 'Bad' }), errors: [], included: [] } }, "Write documents do not support 'errors' or 'included'", ['document.errors', 'document.included']]
  ]) {
    it(`refuses ${JSON.stringify(params)} naming ${fields.join(', ')}`, async () => {
      const statements = []
      const capture = query => statements.push(query.sql)
      fixture.knex.on('query', capture)
      try {
        await assert.rejects(fixture.api.resources.items.post(params), error => {
          const failure = causesOf(error).find(reason => reason.code === 'REST_API_VALIDATION')
          assert.equal(failure.code, 'REST_API_VALIDATION')
          assert.equal(failure.message, message)
          assert.deepEqual(failure.details.fields, fields)
          return true
        })
        assert.deepEqual(statements, [])
      } finally { fixture.knex.off('query', capture) }
    })
  }
})
