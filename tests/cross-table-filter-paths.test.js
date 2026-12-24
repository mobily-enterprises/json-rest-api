import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createCrossTableFilterApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'

const tables = { people: 'cross_table_people', documents: 'cross_table_documents', notes: 'cross_table_notes' }

describe(`Cross-table filter paths (${storageMode.mode})`, () => {
  let fixture
  before(async () => { fixture = await createConformanceFixture({ createApi: createCrossTableFilterApi, tables }) })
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
})
