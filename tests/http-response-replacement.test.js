import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { buildTransportData, executeConnectorRoute, handleConnectorError } from '../plugins/core/connectors/lib/connector-core.js'
import { createStrongEntityTag } from '../plugins/core/connectors/lib/http-validators.js'
import { RestApiPreconditionFailedError, RestApiResourceError, RestApiWriteError } from '../lib/rest-api-errors.js'
import { cloneRequestHeaders } from '../plugins/core/connectors/lib/request-helpers.js'
import { addMultipartField } from '../plugins/core/connectors/lib/multipart-helpers.js'

describe('Connector response body replacement', () => {
  it('copies repeated request header values for speculative views', () => {
    const original = { 'x-marker': 'original', 'x-values': ['first', 'second'] }
    const copy = cloneRequestHeaders(original)
    copy['x-marker'] = 'changed'
    copy['x-values'][0] = 'changed'
    assert.deepEqual(original, { 'x-marker': 'original', 'x-values': ['first', 'second'] })
    assert.deepEqual(cloneRequestHeaders(), {})
  })
  it('keeps wildcard existence independent of body serialization', async () => {
    const transportData = buildTransportData({ method: 'GET' })
    const outcome = await executeConnectorRoute({
      httpValidators: true,
      method: 'GET',
      headers: { 'if-match': '*' },
      context: { transport: transportData },
      transportData,
      handler: async () => ({ data: null }),
      runHooks: async (name, context) => { context.transport.response.body = undefined }
    })
    assert.equal(outcome.status, 200)
    assert.equal(outcome.body, undefined)
    assert.equal(outcome.headers.etag, undefined)
  })
  for (const method of ['GET', 'PATCH']) {
    for (const replacement of [{ errors: [], meta: { replaced: true } }, null, undefined]) {
      it(`preserves error replacement ${JSON.stringify(replacement)} for ${method}`, async () => {
        const transportData = buildTransportData({ method })
        const context = { transport: transportData }
        let calls = 0
        const outcome = await handleConnectorError({
          error: new RestApiResourceError('Missing resource', { subtype: 'not_found' }),
          context,
          transportData,
          runHooks: async (name, hookContext) => {
            assert.equal(name, 'transport:response')
            calls++
            hookContext.transport.response.body = replacement
          }
        })
        assert.equal(calls, 1)
        assert.equal(outcome.status, 404)
        assert.deepEqual(outcome.body, replacement)
      })
    }
  }
  for (const httpValidators of [false, true]) {
    for (const replacement of [{ data: null, meta: { replaced: true } }, null, undefined]) {
      it(`preserves ${JSON.stringify(replacement)} with validators ${httpValidators}`, async () => {
        const transportData = buildTransportData({ method: 'GET' })
        const context = { transport: transportData }
        let calls = 0
        const outcome = await executeConnectorRoute({
          httpValidators,
          method: 'GET',
          context,
          transportData,
          handler: async () => ({ data: { type: 'items', id: '1' } }),
          runHooks: async (name, hookContext) => {
            assert.equal(name, 'transport:response')
            calls++
            hookContext.transport.response.body = replacement
          }
        })
        const serialized = httpValidators && replacement !== undefined
        assert.equal(calls, 1)
        assert.equal(outcome.status, 200)
        assert.deepEqual(outcome.body, serialized ? JSON.stringify(replacement) : replacement)
        assert.equal(outcome.headers.etag, serialized ? createStrongEntityTag(JSON.stringify(replacement)) : undefined)
      })
    }
  }
})

// The database is the edge here: each error is shaped as its driver raises it.
describe('A conditional write that loses a serializable race', () => {
  const lose = error => executeConnectorRoute({
    api: { transaction: async () => { throw error } },
    httpValidators: true,
    method: 'PATCH',
    headers: { 'if-match': '"tag"' },
    params: { id: '7' },
    context: {},
    transportData: buildTransportData({ method: 'PATCH' }),
    routeMeta: { kind: 'resource', operation: 'patch', scopeName: 'items' },
    handler: async () => ({ data: null })
  })
  const preconditionFailed = error => {
    assert.ok(error instanceof RestApiPreconditionFailedError, `${error?.name}: ${error?.message}`)
    assert.deepEqual([error.code, error.message, error.details], ['REST_API_PRECONDITION_FAILED', "items '7' changed since the ETag in If-Match was read; GET it again and retry with its current ETag", { resourceType: 'items', resourceId: '7' }])
    return true
  }
  for (const [driver, failure] of [
    ['PostgreSQL serialization failure', { code: '40001' }],
    ['PostgreSQL deadlock', { code: '40P01' }],
    ['MySQL deadlock', { code: 'ER_LOCK_DEADLOCK' }],
    ['MySQL read-check failure', { code: 'ER_CHECKREAD' }],
    ['MySQL errno 1020', { errno: 1020 }],
    ['MySQL errno 1213', { errno: 1213 }],
    ['SQLite busy database', { code: 'SQLITE_BUSY' }],
    ['SQLite stale snapshot', { code: 'SQLITE_BUSY_SNAPSHOT' }]
  ]) {
    it(`answers a ${driver} as a failed precondition`, async () => {
      await assert.rejects(lose(Object.assign(new Error(driver), failure)), preconditionFailed)
    })
  }

  it('finds the race in the cause chain and keeps a write error with its outcome', async () => {
    const race = Object.assign(new Error('could not serialize access'), { code: '40001' })
    await assert.rejects(lose(new Error('Write failed', { cause: race })), preconditionFailed)
    await assert.rejects(lose(new RestApiWriteError('Write failed', { cause: race, transactionOutcome: 'rolledBack' })), error => {
      assert.ok(error instanceof RestApiWriteError, `${error?.name}: ${error?.message}`)
      assert.equal(error.transactionOutcome, 'rolledBack')
      return preconditionFailed(error.cause)
    })
  })

  it('leaves a committed write and an unrelated database error as they are', async () => {
    const committed = new RestApiWriteError('Committed', { cause: Object.assign(new Error('late'), { code: '40001' }), transactionOutcome: 'committed' })
    await assert.rejects(lose(committed), error => error === committed)
    const unique = Object.assign(new Error('duplicate key'), { code: '23505', errno: 1062 })
    await assert.rejects(lose(unique), error => error === unique)
  })
})

describe('Multipart field names', () => {
  it('refuses a nameless or non-string field name and collects repeated and bracketed names', () => {
    const fields = new Map()
    for (const name of ['', undefined, 7]) {
      assert.throws(() => addMultipartField(fields, name, 'x'), { code: 'REST_API_PAYLOAD', message: 'Multipart fields must have a name' })
    }
    assert.equal(fields.size, 0)
    addMultipartField(fields, 'tag', 'a')
    addMultipartField(fields, 'tag', 'b')
    addMultipartField(fields, 'list[]', 'c')
    assert.deepEqual(Object.fromEntries(fields), { tag: ['a', 'b'], list: ['c'] })
  })
})
