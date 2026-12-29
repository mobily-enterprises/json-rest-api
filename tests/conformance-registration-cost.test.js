import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { addRegistrationLatecomer, createRegistrationFanApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { relationshipReads } from './helpers/test-utils.js'

describe(`Registration reads what the new resource names, not every resource (${storageMode.mode})`, () => {
  // Beside 5 and 60 racks, each with a pivot, so 10 and 120 resources whose relationships a scan would read.
  const fixtures = {}
  before(async () => {
    for (const unrelated of [5, 60]) {
      fixtures[unrelated] = await createConformanceFixture({ createApi: createRegistrationFanApi, apiOptions: { unrelated }, tables: {} })
    }
  })
  after(async () => {
    for (const fixture of Object.values(fixtures)) await fixture.close()
  })

  // The reads of every registered resource's schemaInfo, per property, while one more resource registers.
  const latecomerReads = async ({ api }) => relationshipReads(api, Object.keys(api.resources), () => addRegistrationLatecomer(api))

  it('reads as many relationships of the registered resources at 120 of them as at 10', async () => {
    const few = await latecomerReads(fixtures[5])
    const many = await latecomerReads(fixtures[60])
    assert.deepEqual(many, few, `schemaInfo reads beside 10 resources ${JSON.stringify(few)}, beside 120 ${JSON.stringify(many)}`)
  })
})
