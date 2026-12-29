import { it } from 'node:test'
import assert from 'node:assert/strict'
import { defaultDataHelpers } from '../plugins/core/lib/querying-writing/default-data-helpers.js'

const placeholders = [
  ['dataExists', 'exists'], ['dataGet', 'get'], ['dataGetMinimal', 'getMinimal'],
  ['dataQuery', 'query'], ['dataAggregate', 'aggregate'], ['dataPost', 'post'],
  ['dataPatch', 'patch'], ['dataPut', 'put'], ['dataDelete', 'delete']
]

it('covers every missing-storage placeholder', () => {
  assert.deepEqual(Object.keys(defaultDataHelpers).sort(), placeholders.map(([method]) => method).sort())
})

for (const [method, operation] of placeholders) {
  it(`${method} rejects missing storage without examining caller data`, async () => {
    const request = new Proxy({}, { get () { throw new Error('Caller data inspected') } })
    await assert.rejects(defaultDataHelpers[method](request), {
      message: `No storage implementation for ${operation}: install RestApiKnexPlugin or RestApiAnyapiKnexPlugin before adding resources`
    })
  })
}
