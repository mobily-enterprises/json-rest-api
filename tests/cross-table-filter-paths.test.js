import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createCrossTableFilterApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { causesOf, refusalOf } from './helpers/test-utils.js'
import { RestApiResourceError } from '../lib/rest-api-errors.js'

const tables = { people: 'cross_table_people', documents: 'cross_table_documents', notes: 'cross_table_notes', remarks: 'cross_table_remarks', memos: 'cross_table_memos' }

describe(`Cross-table filter paths (${storageMode.mode})`, () => {
  let fixture
  before(async () => { fixture = await createConformanceFixture({ createApi: createCrossTableFilterApi, tables, apiOptions: { searchPaths: true } }) })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })

  it('refuses a path whose resource two foreign keys reach, instead of joining through the first', async () => {
    const author = await fixture.seed('people', { name: 'Ada' })
    const editor = await fixture.seed('people', { name: 'Bob' })
    await fixture.seed('documents', { name: 'Draft' }, {
      author: { data: { type: 'people', id: author.id } },
      editor: { data: { type: 'people', id: editor.id } }
    })
    await assert.rejects(
      fixture.api.resources.documents.query({ queryParams: { filters: { editorName: 'Ada' } } }),
      /Ambiguous cross-table path 'people\.name' from 'documents': authorId, editorId reach 'people'/
    )
  })

  it('refuses a filter on an unindexed related field', async () => {
    await assert.rejects(
      fixture.api.resources.notes.query({ queryParams: { filters: { personNickname: 'Al' } } }),
      /Field 'people\.nickname' is not indexed\. Add 'indexed: true' to allow cross-table search/
    )
  })

  it('matches a reverse polymorphic path only through rows whose type names the parent resource', async () => {
    const person = await fixture.seed('people', { name: 'Ada' })
    const note = await fixture.seed('notes', { name: 'Memo' })
    assert.equal(note.id, person.id)
    await fixture.seed('remarks', { name: 'on-note' }, { subject: { data: { type: 'notes', id: note.id } } })
    await fixture.seed('remarks', { name: 'on-person' }, { subject: { data: { type: 'people', id: person.id } } })
    const matching = name => fixture.api.resources.people.query({ queryParams: { filters: { remarkName: name } } })
    assert.deepEqual((await matching('on-person')).data.map(record => record.id), [person.id])
    assert.deepEqual((await matching('on-note')).data, [])
  })

  it('matches a reverse polymorphic path whose id field holds numbers', async () => {
    const person = await fixture.seed('people', { name: 'Ada' })
    await fixture.seed('people', { name: 'Bob' })
    await fixture.seed('memos', { name: 'about-ada' }, { about: { data: { type: 'people', id: person.id } } })
    const matching = await fixture.api.resources.people.query({ queryParams: { filters: { memoName: 'about-ada' } } })
    assert.deepEqual(matching.data.map(record => record.id), [person.id])
  })

  it('filters by a polymorphic id kept as text that names a numeric id', async () => {
    const person = await fixture.seed('people', { name: 'Ada' })
    await fixture.seed('remarks', { name: 'on-person' }, { subject: { data: { type: 'people', id: person.id } } })
    await fixture.seed('remarks', { name: 'elsewhere' })
    const matching = await fixture.api.resources.remarks.query({ queryParams: { filters: { subjectId: String(person.id) } } })
    assert.deepEqual(matching.data.map(record => record.attributes.name), ['on-person'])
  })

  it('filters through a polymorphic subject kept as text to targets with numeric ids, and on through their belongsTo', async () => {
    const ada = await fixture.seed('people', { name: 'Ada' })
    const bob = await fixture.seed('people', { name: 'Bob' })
    const note = await fixture.seed('notes', { name: 'Memo' }, { person: { data: { type: 'people', id: ada.id } } })
    await fixture.seed('remarks', { name: 'on-note' }, { subject: { data: { type: 'notes', id: note.id } } })
    await fixture.seed('remarks', { name: 'on-ada' }, { subject: { data: { type: 'people', id: ada.id } } })
    await fixture.seed('remarks', { name: 'on-bob' }, { subject: { data: { type: 'people', id: bob.id } } })
    const matching = async name => (await fixture.api.resources.remarks.query({ queryParams: { filters: { subjectPersonName: name } } }))
      .data.map(record => record.attributes.name).sort()
    assert.deepEqual(await matching('Ada'), ['on-ada', 'on-note'])
    assert.deepEqual(await matching('Bob'), ['on-bob'])
  })
})

describe(`Cross-table filter configuration found wrong at query time (${storageMode.mode})`, () => {
  let fixture
  before(async () => { fixture = await createConformanceFixture({ createApi: createCrossTableFilterApi, tables, apiOptions: { misconfigured: true } }) })
  after(async () => { await fixture?.close() })

  it('refuses a filter through a belongsTo to an undeclared resource', async () => {
    await assert.rejects(fixture.api.resources.documents.query({ queryParams: { filters: { ghostId: '1' } } }), error => {
      const refusal = refusalOf(error, RestApiResourceError)
      assert.ok(refusal, `${error.name}: ${error.message}`)
      assert.equal(refusal.subtype, 'related_type_not_found')
      assert.equal(refusal.message, "Related resource 'ghosts' not found")
      return true
    })
  })

  it('refuses polymorphic filters naming no polymorphic relationship or an unknown path segment', async () => {
    const remarks = fixture.api.resources.remarks
    await assert.rejects(remarks.query({ queryParams: { filters: { unrelated: 'x' } } }), error => {
      assert.ok(causesOf(error).some(cause => cause.message === "Polymorphic field 'nope' not found in relationships for scope 'remarks'"), error.message)
      return true
    })
    await assert.rejects(remarks.query({ queryParams: { filters: { lostPath: 'x' } } }), error => {
      assert.ok(causesOf(error).some(cause => cause.message === "Cannot resolve relationship 'missing' in path 'missing.name' for scope 'people'"), error.message)
      return true
    })
  })
})
