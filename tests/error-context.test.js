import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { RestApiBulkInsertIdsError, RestApiError, RestApiResourceError, RestApiRowLimitError, RestApiScopedQueryReadOnlyError, RestApiValidationError, RestApiWriteError } from '../lib/rest-api-errors.js'
import { beginWriteTransaction, causeChain, commitTransaction, getBinaryDiagnostic, isRestApiError, withWriteOutcome, wrapUnexpectedError, wrapWriteError } from '../lib/error-context.js'
import { formatDiagnosticValue, formatError } from '../lib/error-formatter.js'
import { throwMissingPackage } from '../lib/missing-package.js'
import { createSystemContext } from '../lib/system-context.js'
import { getUnsupportedMediaTypeErrorBody, mapRestApiErrorToHttp } from '../plugins/core/connectors/lib/transport-http-helpers.js'
import { buildTransportData, handleConnectorError } from '../plugins/core/connectors/lib/connector-core.js'

describe('HTTP mapping of absent thrown values', () => {
  for (const failure of [null, undefined]) {
    it(`maps ${String(failure)} to an internal error response`, () => {
      const result = mapRestApiErrorToHttp(failure)
      assert.equal(result.status, 500)
      assert.deepEqual(JSON.parse(JSON.stringify(result.body)), {
        errors: [{ status: '500', title: 'Internal Server Error', detail: 'An unexpected error occurred' }]
      })
    })
  }
})

describe('Unexpected error context', () => {
  const typed = new RestApiValidationError('Invalid included value')
  it('retains a typed API error by identity', () => {
    assert.equal(isRestApiError(typed), true)
    assert.equal(isRestApiError(new Error('Ordinary failure')), false)
    assert.equal(wrapUnexpectedError(typed, { message: 'Include failed' }), typed)
  })

  it('stops classification before inspecting an inherited cyclic proxy prototype', async () => {
    let prototypeReads = 0
    const prototype = new Proxy({}, {
      getPrototypeOf () { prototypeReads++; return prototype }
    })
    const cause = Object.assign(Object.create(prototype), { message: 'Original failure', publicNote: 'Visible' })

    assert.equal(isRestApiError(cause), false)
    assert.equal(getBinaryDiagnostic(cause), undefined)
    assert.equal(wrapUnexpectedError(cause, { message: 'Operation failed' }).cause, cause)
    assert.deepEqual(formatDiagnosticValue(cause), { message: 'Original failure', publicNote: 'Visible' })
    assert.equal(formatError(cause).message, 'Original failure')
    assert.equal(mapRestApiErrorToHttp(cause).status, 500)
    assert.equal(prototypeReads, 0)

    const wrapped = wrapWriteError(cause, { transactionOutcome: 'committed' })
    assert.equal(wrapped.cause, cause)
    assert.equal(wrapped.transactionOutcome, 'committed')
    assert.equal(wrapped.code, 'REST_API_WRITE')
    assert.equal(prototypeReads, 0)

    const transportData = buildTransportData({ method: 'POST' })
    const response = await handleConnectorError({
      error: cause,
      context: { transport: transportData },
      transportData,
      runHooks: async () => {}
    })
    assert.equal(response.status, 500)
    assert.equal(response.body.errors[0].meta.transactionOutcome, 'none')
  })

  for (const [type, value] of [
    ['Buffer', Buffer.from('Private bytes')],
    ['ArrayBufferView', new Uint16Array([1, 2])],
    ['ArrayBufferView', new DataView(new ArrayBuffer(8), 2, 4)],
    ['ArrayBuffer', new ArrayBuffer(8)],
    ['SharedArrayBuffer', new SharedArrayBuffer(8)]
  ]) {
    it(`preserves ${value.constructor.name} diagnostic classification`, () => {
      const expected = { type, byteLength: value.byteLength }
      assert.deepEqual(getBinaryDiagnostic(value), expected)
      assert.deepEqual(formatDiagnosticValue(value), expected)
      assert.deepEqual(formatError(value).data, expected)
    })
  }

  it('reads an accessor message once when retaining an unexpected cause', () => {
    let reads = 0
    const cause = {
      get message () {
        if (++reads > 1) throw new Error('Message read twice')
        return 'Original failure'
      }
    }
    const wrapped = wrapUnexpectedError(cause, { message: 'Write failed' })
    assert.equal(wrapped.message, 'Write failed: Original failure')
    assert.equal(wrapped.cause, cause)
    assert.equal(reads, 1)
  })

  for (const [label, original, detail] of [
    ['frozen error', Object.freeze(new Error('Primary')), 'Primary'],
    ['null', null, 'null'],
    ['undefined', undefined, 'undefined'],
    ['string', 'Primary', 'Primary'],
    ['zero', 0, '0'],
    ['false', false, 'false'],
    ['symbol', Symbol('Primary'), 'Symbol(Primary)'],
    ['object', { reason: 'Primary' }, '[object Object]'],
    ['unprintable object', Object.create(null), 'Non-Error value thrown']
  ]) {
    it(`retains the cause and context for ${label}`, () => {
      const context = { resource: 'groups', relationship: 'items' }
      const wrapped = wrapUnexpectedError(original, { message: 'Include failed', context })
      assert.equal(wrapped.cause, original)
      assert.ok(Object.hasOwn(wrapped, 'cause'))
      assert.equal(wrapped.context, context)
      assert.equal(wrapped.message, `Include failed: ${detail}`)
    })
  }
})

describe('Write error snapshots', () => {
  for (const trap of ['getOwnPropertyDescriptor', 'getPrototypeOf']) {
    it(`retains a committed cause when ${trap} rejects error inspection`, () => {
      const cause = new Proxy({}, { [trap]: () => { throw new Error('Inspection failed') } })
      const wrapped = wrapWriteError(cause, { transactionOutcome: 'committed' })
      assert.equal(wrapped.cause, cause)
      assert.equal(wrapped.transactionOutcome, 'committed')
      assert.equal(wrapped.code, 'REST_API_WRITE')
      const unexpected = wrapUnexpectedError(cause, { message: 'Operation failed' })
      assert.equal(unexpected.cause, cause)
    })
  }

  it('refuses a write error whose transaction outcome is unknown or missing', () => {
    for (const [options, received] of [[{ transactionOutcome: 'done' }, "'done'"], [{}, 'undefined'], [undefined, 'undefined'], [{ transactionOutcome: {} }, 'an object']]) {
      assert.throws(() => new RestApiWriteError('Operation failed', options), {
        name: 'TypeError',
        message: `RestApiWriteError transactionOutcome must be one of none, pending, committed, rolledBack, unknown; got ${received}`
      })
    }
    for (const transactionOutcome of ['none', 'pending', 'committed', 'rolledBack', 'unknown']) {
      assert.equal(new RestApiWriteError('Operation failed', { transactionOutcome }).transactionOutcome, transactionOutcome)
    }
  })

  it('terminates metadata inspection of a cyclic proxy prototype', () => {
    const cause = new Proxy({}, { getPrototypeOf: () => cause })
    const wrapped = new RestApiWriteError('Operation failed', { cause, transactionOutcome: 'committed' })
    assert.equal(wrapped.cause, cause)
    assert.equal(wrapped.transactionOutcome, 'committed')
    assert.equal(wrapped.code, 'REST_API_WRITE')
    assert.equal(wrapWriteError(cause, { transactionOutcome: 'committed' }).cause, cause)
    assert.equal(wrapUnexpectedError(cause, { message: 'Operation failed' }).cause, cause)
  })

  it('retains own metadata without following an unbounded proxy prototype chain', () => {
    let prototypeReads = 0
    function proxyLink () {
      return new Proxy({ code: 'UPSTREAM_FAILURE' }, {
        getPrototypeOf () {
          if (++prototypeReads > 20) throw new Error('Synthetic prototype chain exceeded test limit')
          return proxyLink()
        }
      })
    }
    const cause = proxyLink()
    const wrapped = new RestApiWriteError('Primary failure', { cause, transactionOutcome: 'committed' })
    assert.equal(wrapped.cause, cause)
    assert.equal(wrapped.transactionOutcome, 'committed')
    assert.equal(wrapped.code, 'UPSTREAM_FAILURE')
    assert.equal(prototypeReads, 0)
  })

  for (const cause of [Object.freeze(new Error('Frozen')), null, undefined, false, 0, 'failure', Symbol('failure'), Object.create(null)]) {
    it(`preserves ${typeof cause} failures without modifying them`, async () => {
      const context = { transactionOutcome: 'committed', transaction: {}, transactionCommitted: true }
      const write = withWriteOutcome(async () => { throw cause })
      await assert.rejects(write({ context }), error => {
        assert.ok(error instanceof RestApiWriteError)
        assert.equal(error.cause, cause)
        assert.equal(error.transactionOutcome, 'none')
        assert.equal(context.error, cause)
        assert.equal(context.transaction, undefined)
        assert.equal(context.transactionCommitted, false)
        return true
      })
    })
  }

  it('preserves typed fields and independent immutable outcomes when a frozen error is reused', () => {
    const cause = Object.freeze(new RestApiValidationError('Invalid name', { fields: ['name'] }))
    const pending = wrapWriteError(cause, { transaction: { isCompleted: () => false } })
    const committed = wrapWriteError(cause, { transactionOutcome: 'committed' })
    assert.notEqual(pending, committed)
    for (const error of [pending, committed]) {
      assert.equal(error.cause, cause)
      assert.equal(error.code, cause.code)
      assert.equal(error.type, cause.type)
      assert.equal(error.details, cause.details)
      assert.throws(() => { error.transactionOutcome = 'rolledBack' }, TypeError)
      assert.equal(Object.hasOwn(error.toJSON(), 'cause'), false)
      assert.equal(Object.hasOwn(error.toJSON(), 'transaction'), false)
    }
    assert.equal(pending.transactionOutcome, 'pending')
    assert.equal(committed.transactionOutcome, 'committed')
    assert.equal(Object.hasOwn(cause, 'transactionOutcome'), false)
  })

  it('does not invoke a throwing diagnostic getter while retaining the failure', () => {
    let calls = 0
    const cause = Object.defineProperty(new Error('Primary'), 'code', { get () { calls++; throw new Error('Secondary') } })
    const error = wrapWriteError(cause, {})
    assert.equal(error.cause, cause)
    assert.equal(error.code, 'REST_API_WRITE')
    assert.equal(error.message, 'Primary')
    assert.equal(calls, 0)
  })

  it('preserves inherited HTTP status data without cloning the original error class', () => {
    const cause = Object.assign(Object.create({ status: 413, statusCode: 413 }), { message: 'Too large' })
    const error = wrapWriteError(cause, {})
    assert.equal(error.status, 413)
    assert.equal(error.statusCode, 413)
    assert.equal(mapRestApiErrorToHttp(error).status, 413)
    assert.equal(error.cause, cause)
  })

  it('retains separate child and owner outcomes without rewriting the child error', () => {
    const cause = new RestApiValidationError('Child failed')
    const child = wrapWriteError(cause, { transaction: { isCompleted: () => false } })
    const owner = wrapWriteError(child, { transactionOutcome: 'rolledBack' })
    assert.equal(owner.cause, child)
    assert.equal(child.cause, cause)
    assert.equal(owner.transactionOutcome, 'rolledBack')
    assert.equal(child.transactionOutcome, 'pending')
  })

  for (const transactionOutcome of ['none', 'pending', 'committed', 'rolledBack', 'unknown']) {
    it(`maps ${transactionOutcome} to each HTTP error without changing classification or exposing its cause`, () => {
      const cause = new RestApiValidationError('Invalid fields', {
        violations: [
          { field: 'data.attributes.name', message: 'Name required' }, { field: 'data.attributes.score', message: 'Score invalid' }
        ]
      })
      const error = wrapWriteError(cause, { transactionOutcome, transaction: { secret: 'internal' } })
      const response = mapRestApiErrorToHttp(error)
      assert.equal(response.status, 422)
      assert.deepEqual(response.body.errors.map(item => item.meta), [{ transactionOutcome }, { transactionOutcome }])
      assert.deepEqual(response.body.errors.map(item => item.source.pointer), ['/data/attributes/name', '/data/attributes/score'])
      assert.equal(JSON.stringify(response).includes('internal'), false)
      assert.equal(JSON.stringify(response).includes('cause'), false)
    })
  }
})

describe('HTTP error documents', () => {
  it('keeps the message of a plain error wrapped by nested writes out of the response', () => {
    const cause = new Error('insert into "items" ("name") values (\'private\') - SQLITE_CONSTRAINT')
    const inner = wrapWriteError(cause, { transactionOutcome: 'rolledBack' })
    const outer = wrapWriteError(inner, { transactionOutcome: 'rolledBack' })
    for (const error of [inner, outer]) {
      const response = mapRestApiErrorToHttp(error)
      assert.equal(response.status, 500)
      assert.equal(response.body.errors[0].detail, 'An unexpected error occurred')
      assert.equal(JSON.stringify(response).includes('private'), false)
    }
    const typed = wrapWriteError(wrapWriteError(new RestApiValidationError('Name required'), {}), {})
    assert.equal(mapRestApiErrorToHttp(typed).body.errors[0].detail, 'Name required')
  })

  it('titles every body-size rejection Content Too Large', () => {
    const parserError = Object.assign(new Error('request entity too large'), { status: 413, statusCode: 413, type: 'entity.too.large' })
    for (const error of [parserError, wrapWriteError(parserError, {})]) {
      const response = mapRestApiErrorToHttp(error)
      assert.equal(response.status, 413)
      assert.equal(response.body.errors[0].title, 'Content Too Large')
    }
  })

  it('says a multipart body is refused because the API, or the named resource, takes no file uploads', () => {
    const multipart = 'multipart/form-data; boundary=x'
    assert.deepEqual([
      getUnsupportedMediaTypeErrorBody({ contentType: multipart }),
      getUnsupportedMediaTypeErrorBody({ contentType: multipart, allowMultipart: true, resourceType: 'countries' })
    ].map(body => body.errors[0].detail), [
      'multipart/form-data is not accepted: this API takes no file uploads; send application/vnd.api+json or application/json',
      "multipart/form-data is not accepted: 'countries' has no file fields; send application/vnd.api+json or application/json"
    ])
  })

  it('words a framework body-size refusal one way, naming the limit where it is known', () => {
    const express = Object.assign(new Error('request entity too large'), { status: 413, statusCode: 413, type: 'entity.too.large', limit: 2048 })
    const fastify = Object.assign(new Error('Request body is too large'), { statusCode: 413, code: 'FST_ERR_CTP_BODY_TOO_LARGE' })
    const details = [express, wrapWriteError(express, {}), fastify].map(error => mapRestApiErrorToHttp(error).body.errors[0].detail)
    details.push(mapRestApiErrorToHttp(fastify, { bodyLimit: 4096 }).body.errors[0].detail)
    assert.deepEqual(details, [
      'The request body is larger than this API accepts (2048 bytes); send a smaller body',
      'The request body is larger than this API accepts (2048 bytes); send a smaller body',
      'The request body is larger than this API accepts; send a smaller body',
      'The request body is larger than this API accepts (4096 bytes); send a smaller body'
    ])
  })

  it('carries a library error\'s code at every status, and no code for any other error', () => {
    const driver = Object.assign(new Error('UNIQUE constraint failed: items.name'), { code: 'SQLITE_CONSTRAINT', errno: 19 })
    const answers = [
      new RestApiRowLimitError({ resourceType: 'items', rowLimit: 5 }),
      wrapWriteError(new RestApiBulkInsertIdsError({ resourceType: 'items', expected: 3, verified: 2 }), { transactionOutcome: 'rolledBack' }),
      new RestApiScopedQueryReadOnlyError({ resourceType: 'items', method: 'update' }),
      wrapWriteError(new RestApiResourceError('Gone', { subtype: 'gone' }), {}),
      Object.assign(new RestApiError('Library refusal', 'REST_API_CUSTOM'), { statusCode: 409 }),
      driver,
      wrapWriteError(driver, {}),
      Object.assign(new Error('Upstream failed'), { statusCode: 403, code: 'UPSTREAM' })
    ].map(error => {
      const { status, body: { errors: [item] } } = mapRestApiErrorToHttp(error)
      return [status, item.code, item.meta?.subtype]
    })
    // The rolled-back insert says the caller may retry it.
    assert.equal(mapRestApiErrorToHttp(new RestApiBulkInsertIdsError({ resourceType: 'items', expected: 3, verified: 2 })).body.errors[0].detail,
      'Could not verify the identifiers of 3 inserted items record(s); the write was rolled back and can be retried')
    assert.deepEqual(answers, [
      [500, 'REST_API_ROW_LIMIT', undefined],
      // Rolled back, so the same request can succeed when retried: 503.
      [503, 'REST_API_BULK_INSERT_IDS', undefined],
      [500, 'REST_API_SCOPED_QUERY_READ_ONLY', undefined],
      [400, 'REST_API_RESOURCE', 'gone'],
      [409, 'REST_API_CUSTOM', undefined],
      [500, undefined, undefined],
      [500, undefined, undefined],
      [403, undefined, undefined]
    ])
  })

  it('keeps the message of a library or HTTP framework 4xx refusal and of no other error with a 4xx status', () => {
    const kept = [
      Object.assign(new RestApiError('Library refusal', 'REST_API_CUSTOM'), { statusCode: 409 }),
      Object.assign(new Error('request aborted'), { status: 400, statusCode: 400, type: 'request.aborted' }),
      Object.assign(new Error('Unexpected end of JSON input'), { status: 400, type: 'entity.parse.failed' }),
      Object.assign(new Error('Body cannot be empty when content-type is set'), { statusCode: 400, code: 'FST_ERR_CTP_EMPTY_JSON_BODY' })
    ]
    for (const error of kept) {
      for (const thrown of [error, wrapWriteError(error, {})]) assert.equal(mapRestApiErrorToHttp(thrown).body.errors[0].detail, error.message)
    }
    // http-errors marks its 4xx errors expose: true whatever library created them.
    const other = Object.assign(new Error('Upstream http://10.0.0.5/internal failed'), { statusCode: 403, expose: true, type: 'upstream' })
    for (const thrown of [other, wrapWriteError(other, {})]) {
      const response = mapRestApiErrorToHttp(thrown)
      assert.equal(response.status, 403)
      assert.deepEqual(response.body.errors.map(({ status, title, detail }) => ({ status, title, detail })), [{ status: '403', title: 'Forbidden', detail: 'Forbidden' }])
    }
  })

  it('names the failing document member with a JSON Pointer and a query value with its parameter', () => {
    const sources = [
      ['data.attributes.name', { pointer: '/data/attributes/name' }],
      ['data.relationships.country.data.id', { pointer: '/data/relationships/country/data/id' }],
      ['data.0.attributes.a/b~c', { pointer: '/data/0/attributes/a~1b~0c' }],
      ['data', { pointer: '/data' }],
      ['document.links', { pointer: '/links' }],
      ['filters', { parameter: 'filter' }],
      ['filters.name', { parameter: 'filter[name]' }],
      ['page.after', { parameter: 'page[after]' }],
      ['queryParams.page.size', { parameter: 'page[size]' }],
      ['fields.countries', { parameter: 'fields[countries]' }],
      ['sort', { parameter: 'sort' }],
      ['include', { parameter: 'include' }],
      // A route's own query parameter, outside the JSON:API families, is named as sent.
      ['queryParams.returning', { parameter: 'returning' }],
      ['queryParams.fields[policy_tasks]', { parameter: 'fields[policy_tasks]' }],
      ['queryParams', undefined],
      ['queryParams.simplified', { parameter: 'simplified' }],
      ['headers.if-match', { header: 'If-Match' }],
      ['lockMode', undefined]
    ]
    const error = new RestApiValidationError('Invalid', { violations: sources.map(([field]) => ({ field, message: field })) })
    const response = mapRestApiErrorToHttp(error)
    assert.equal(response.status, 422)
    assert.deepEqual(response.body.errors.map(item => item.source), sources.map(([, source]) => source))
  })
})

describe('Transaction ownership refusals', () => {
  // Stands in for a Knex transaction: the ownership checks read only these members.
  const transactionDouble = () => ({ on () {}, isCompleted: () => false })
  const refusal = (message, fields) => error => {
    assert.ok(error instanceof RestApiValidationError, String(error))
    assert.equal(error.message, message)
    assert.deepEqual(error.details?.fields, fields)
    return true
  }

  // A storage plugin that sets no transaction factory is a setup fault, not the caller's input.
  it('refuses to own a write without a transaction factory, naming the storage plugins', async () => {
    await assert.rejects(beginWriteTransaction({}, null, undefined), error => {
      assert.ok(!(error instanceof RestApiValidationError), String(error))
      assert.equal(error.code, 'REST_API_CONFIGURATION')
      assert.equal(error.message, 'No transaction factory is installed (helpers.newTransaction): install RestApiKnexPlugin or RestApiAnyapiKnexPlugin, or a storage plugin that provides one')
      return true
    })
  })

  it('refuses a factory that hands back a transaction another context owns, and completion by a non-owner', async () => {
    const transaction = transactionDouble()
    const owner = {}
    await beginWriteTransaction(owner, null, async () => transaction)
    await assert.rejects(beginWriteTransaction({}, null, async () => transaction),
      refusal('A transaction factory must create a new transaction, not return an existing owner', ['transaction']))
    await assert.rejects(commitTransaction(transaction, {}), refusal('Only the transaction owner can complete it', ['transaction']))
  })
})

describe('causeChain', () => {
  it('stops after ten links of a cyclic or very deep cause', () => {
    const cyclic = new Error('self')
    cyclic.cause = cyclic
    assert.equal([...causeChain(cyclic)].length, 10)
    let deep = new Error('root')
    for (let index = 0; index < 20; index++) deep = new Error(`level ${index}`, { cause: deep })
    assert.equal([...causeChain(deep)].length, 10)
  })
})

describe('Small runtime helpers', () => {
  it('names the missing optional peer and how to install it', () => {
    assert.throws(() => throwMissingPackage('busboy', 'express', 'It parses multipart uploads.'), {
      message: "Plugin 'express' requires 'busboy'. Install it with npm install busboy. It parses multipart uploads."
    })
    const notFound = Object.assign(new Error("Cannot find package 'busboy' imported from /app/busboy-detector.js"), { code: 'ERR_MODULE_NOT_FOUND' })
    assert.throws(() => throwMissingPackage('busboy', 'express', 'It parses multipart uploads.', notFound), error => {
      assert.equal(error.message, "Plugin 'express' requires 'busboy'. Install it with npm install busboy. It parses multipart uploads.")
      assert.equal(error.cause, notFound)
      return true
    })
  })

  it('reports an installed peer that fails to load with its own error, not as missing', () => {
    const failures = [
      new SyntaxError("The requested module 'engine.io' does not provide an export named 'Server'"),
      // A dependency of the peer is missing, not the peer itself.
      Object.assign(new Error("Cannot find package 'engine.io' imported from /app/node_modules/socket.io/dist/index.js"), { code: 'ERR_MODULE_NOT_FOUND' }),
      Object.assign(new Error("Cannot find package 'socket.io-parser' imported from /app/node_modules/socket.io/dist/index.js"), { code: 'ERR_MODULE_NOT_FOUND' })
    ]
    for (const failure of failures) {
      assert.throws(() => throwMissingPackage('socket.io', 'socketio', 'Socket.IO is required for WebSocket support.', failure), error => {
        assert.equal(error.message, `Plugin 'socketio' could not load 'socket.io': ${failure.message}`)
        assert.equal(error.cause, failure)
        return true
      }, failure.message)
    }
  })

  it('refuses system context values that are not an object', () => {
    for (const values of [null, [], 'x', 3]) {
      assert.throws(() => createSystemContext('nightly job', values), { name: 'TypeError', message: 'createSystemContext values must be an object' }, String(values))
    }
    assert.deepEqual(Object.fromEntries(Object.entries(createSystemContext('nightly job', { tenant: 't1' }))), { tenant: 't1', system: true, systemReason: 'nightly job' })
  })
})
