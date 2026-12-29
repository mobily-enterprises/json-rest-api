import { describe, it, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createSharedPatchApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { refusedAt } from './helpers/test-utils.js'

const tables = { tasks: 'shared_patch_tasks', notes: 'shared_patch_notes' }

// patchWhereIds and patchWhere give every id one record; each row is still validated as the record it writes.
describe(`Shared-record patches (${storageMode.mode})`, () => {
  let fixture, api

  before(async () => {
    fixture = await createConformanceFixture({ createApi: createSharedPatchApi, tables })
    api = fixture.api
  })
  after(async () => { await fixture?.close() })
  beforeEach(async () => { await fixture.reset() })

  const seed = async (type, count) => (await api.resources[type].postMany({
    data: Array.from({ length: count }, (_, index) => ({ title: `Row ${index}` })),
    returning: 'minimal'
  })).data.map(row => row.id)
  const stored = async type => (await api.resources[type].query({ format: 'plain', queryParams: { sort: ['id'] } })).data
    .map(({ id, title, successor }) => ({ id: String(id), title, ...(type === 'tasks' ? { successor } : {}) }))

  it('refuses the row whose own id a field validator refuses', async () => {
    const ids = await seed('tasks', 3)
    const before = await stored('tasks')
    const refused = refusedAt('data.1.attributes.successor', { rule: 'CUSTOM_VALIDATOR_FAILED' })
    await assert.rejects(api.resources.tasks.patchWhereIds({ ids, data: { successor: String(ids[1]) } }), refused)
    await assert.rejects(api.resources.tasks.patchWhere({ all: true, data: { successor: before[1].id } }), refused)
    assert.deepEqual(await stored('tasks'), before)
    // The same record is valid for every other row.
    await api.resources.tasks.patchWhereIds({ ids: [ids[0], ids[2]], data: { successor: String(ids[1]) } })
    assert.deepEqual((await stored('tasks')).map(row => row.successor), [String(ids[1]), null, String(ids[1])])
  })

  // Registers a hook, so it runs last.
  it('validates in full, and writes, a row a beforeProcessingPatchMany hook changed', async () => {
    await api.customize({
      hooks: {
        beforeProcessingPatchMany: {
          functionName: 'shared-patch-retitle-one-row',
          handler: ({ context }) => {
            const change = context.retitleRow
            if (!change) return
            const row = context.inputRecords[change.index].data
            row.attributes = { ...row.attributes, title: change.title }
          }
        }
      }
    })
    // tasks declare their id and notes do not: each takes its own path for a row equal to the first.
    for (const type of ['tasks', 'notes']) {
      const ids = await seed(type, 3)
      const before = await stored(type)
      await assert.rejects(
        api.resources[type].patchWhereIds({ ids, data: { title: 'Renamed' } }, { retitleRow: { index: 2, title: 'x'.repeat(41) } }),
        refusedAt('data.2.attributes.title'),
        type
      )
      assert.deepEqual(await stored(type), before, type)
      await api.resources[type].patchWhere({ all: true, data: { title: 'Renamed' } }, { retitleRow: { index: 1, title: 'Its own title' } })
      assert.deepEqual((await stored(type)).map(row => row.title), ['Renamed', 'Its own title', 'Renamed'], type)
    }
  })
})
