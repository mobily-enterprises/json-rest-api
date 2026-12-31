import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { addResourceRefusedAfterCompile, addVersionedOwnerRefusedAfterCompile, createRefusalIndexApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { inverseVersionTypes, manyToManyLinksOf } from '../plugins/core/lib/writing/resource-version.js'

describe(`A refused addResource leaves no relationship index entries (${storageMode.mode})`, () => {
  let fixture
  before(async () => { fixture = await createConformanceFixture({ createApi: createRefusalIndexApi, tables: { tags: 'refusal_tags' } }) })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })

  it('forgets the many-to-many of a resource refused after its schema was compiled, read while it was being added', async () => {
    const { api } = fixture
    const owners = () => manyToManyLinksOf(api, 'tags').links.map(link => `${link.ownerType}.${link.relName}`)
    assert.deepEqual(owners(), [])
    let seen
    await assert.rejects(addResourceRefusedAfterCompile(api, () => { seen = owners() }), { message: 'articles refused after compile' })
    assert.deepEqual(seen, ['articles.tags'], 'the index was read while articles was registered')
    assert.equal(Object.hasOwn(api.resources, 'articles'), false)
    assert.deepEqual(owners(), [])
    // A delete detaches a tag from the many-to-many relationships that name it: none is left.
    const tag = await fixture.seed('tags', { name: 'kept' })
    await api.resources.tags.delete({ id: tag.id })
    assert.equal((await api.resources.tags.query({})).data.length, 0)
  })
  it('forgets the inverse version references of a versioned resource refused after its schema was compiled', async () => {
    const { api } = fixture
    const parents = () => [...inverseVersionTypes(api, 'tags', api.resources.tags.vars.schemaInfo)]
    assert.deepEqual(parents(), [])
    let seen
    await assert.rejects(addVersionedOwnerRefusedAfterCompile(api, () => { seen = parents() }), { message: 'editions refused after compile' })
    assert.deepEqual(seen, ['editions'], 'the references were read while editions was registered')
    assert.equal(Object.hasOwn(api.resources, 'editions'), false)
    assert.deepEqual(parents(), [])
    // Many-row writes refuse a resource whose writes advance a versioned parent: tags advance none.
    const written = await api.resources.tags.postMany({ data: [{ name: 'one' }, { name: 'two' }], returning: 'minimal' })
    assert.equal(written.data.length, 2)
  })
})
