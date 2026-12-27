import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { registerSchemaDeclaration } from './fixtures/api-configs.js'
import { useRefusalDatabase } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { createJsonApiDocument, refusalOf, refusedAt } from './helpers/test-utils.js'
import { RestApiValidationError } from '../lib/rest-api-errors.js'

// json-rest-schema bounds numbers with min and max and strings with minLength and maxLength.
describe(`Field bounds a type never checks (${storageMode.mode})`, () => {
  const database = useRefusalDatabase()
  for (const [label, schema, message] of [
    ['max on a string', { code: { type: 'string', max: 2 } },
      "Field 'code' in resource 'items' declares max, which bounds only number, integer, epochMilliseconds and epochSeconds fields, so it would limit nothing on this 'string' field; declare maxLength: 2 instead"],
    ['min on a string', { code: { type: 'string', min: 8 } }, /declares min, .* on this 'string' field; declare minLength: 8 instead$/],
    ['max on a date', { due: { type: 'date', max: 5 } }, /declares max, .* on this 'date' field; remove it$/],
    ['maxLength on an array', { tags: { type: 'array', maxLength: 3 } }, /declares maxLength, which bounds only string, email and uuid fields, .* on this 'array' field; declare maxItems: 3 instead$/],
    ['maxLength on an integer', { rank: { type: 'integer', maxLength: 3 } }, /declares maxLength, which bounds only string, email and uuid fields, .* on this 'integer' field; remove it$/],
    ['max on an email', { contact: { type: 'email', max: 40 } }, /declares max, .* on this 'email' field; declare maxLength: 40 instead$/],
    ['max on a string filter', { searchSchema: { name: { type: 'string', max: 2 } } }, /^Field 'name' in the search schema of 'items' declares max/]
  ]) {
    it(`refuses ${label} at registration`, async () => {
      const options = schema.searchSchema ? schema : { schema }
      await assert.rejects(registerSchemaDeclaration(database.knex, options), error => {
        if (typeof message === 'string') assert.equal(error.message, message)
        else assert.match(error.message, message)
        return true
      })
    })
  }

  it('keeps min and max on numbers and minLength and maxLength on strings', async () => {
    await registerSchemaDeclaration(database.knex, {
      schema: { code: { type: 'string', minLength: 1, maxLength: 2 }, rank: { type: 'integer', min: 0, max: 9 }, score: { type: 'number', max: 1 } }
    })
  })

  it('bounds the length of email and uuid fields, which size their columns by maxLength', async () => {
    const api = await registerSchemaDeclaration(database.knex, {
      schema: { contact: { type: 'email', minLength: 8, maxLength: 20 }, key: { type: 'uuid', maxLength: 36 } }
    })
    const post = attributes => api.resources.items.post({ document: createJsonApiDocument('items', attributes) })
    await assert.rejects(post({ contact: 'a.long.name@example.com' }), refusedAt('data.attributes.contact', { rule: 'MAX_LENGTH' }))
    await assert.rejects(post({ contact: 'a@b.io' }), refusedAt('data.attributes.contact', { rule: 'MIN_LENGTH' }))
  })
})

describe(`Declared string length (${storageMode.mode})`, () => {
  let fixture
  before(async () => { fixture = await createConformanceFixture() })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })

  it('refuses a value longer than maxLength, naming the field and the limit, and stores nothing', async () => {
    // The conformance item's name declares maxLength: 60.
    await assert.rejects(
      fixture.api.resources.items.post({ document: createJsonApiDocument('items', { name: 'x'.repeat(61) }) }),
      error => {
        refusedAt('data.attributes.name', { rule: 'MAX_LENGTH' })(error)
        const { violations } = refusalOf(error, RestApiValidationError).details
        assert.equal(violations.find(entry => entry.field === 'data.attributes.name').message, 'Length must be no more than 60 characters.')
        return true
      }
    )
    assert.equal(await fixture.count('items'), 0)
    await fixture.api.resources.items.post({ document: createJsonApiDocument('items', { name: 'x'.repeat(60) }) })
    assert.equal(await fixture.count('items'), 1)
  })
})
