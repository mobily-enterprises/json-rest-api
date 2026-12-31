import { before, beforeEach, after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import v8 from 'node:v8'
import vm from 'node:vm'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Agent, request as httpRequest } from 'node:http'
import { once } from 'node:events'
import express from 'express'
import fastify from 'fastify'
import request from 'supertest'
import knexLib from 'knex'
import { LocalStorage } from '../plugins/storage/local-storage.js'
import { createFileUploadApi } from './fixtures/api-configs.js'
import { cleanTables } from './helpers/test-utils.js'
import { RestApiResourceError, RestApiValidationError } from '../lib/rest-api-errors.js'
import { storageMode } from './helpers/storage-mode.js'
import { multipartBody, waitForPartialUpload } from './helpers/multipart.js'

// The refusal a caller reads; the write's transaction outcome is checked by the rollback tests.
const errorsOf = response => response.body.errors?.map(({ meta, ...error }) => error)

// Sends `body` to a route that refuses it unread, on a keep-alive connection, as fast as the server reads it
// (`chunked` declares no length), then asks GET /api/documents on the same agent. Returns the refusal's status
// and Connection header, how many bytes the refused request's connection read, and the connections both took.
async function sendToRefusal (server, { path: url = '/api/documents', contentType, body, chunked = false }) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  const sockets = []
  const onConnection = socket => sockets.push(socket)
  server.on('connection', onConnection)
  const ask = (method, url, headers = {}) => httpRequest({ method, path: url, hostname: '127.0.0.1', port: server.address().port, agent, headers: { accept: 'application/vnd.api+json', ...headers } })
  const answer = req => new Promise((resolve, reject) => {
    req.on('response', res => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection })); res.on('error', reject) })
    req.on('error', () => {})
  })
  try {
    const req = ask('POST', url, { 'content-type': contentType, ...(chunked ? {} : { 'content-length': body.length }) })
    const answered = answer(req)
    const closed = new Promise(resolve => req.on('close', resolve))
    for (let offset = 0; !req.destroyed && offset < body.length; offset += 64 * 1024) {
      if (req.write(body.subarray(offset, offset + 64 * 1024))) continue
      await new Promise(resolve => {
        const go = () => { req.off('drain', go); req.off('close', go); resolve() }
        req.on('drain', go).on('close', go)
      })
    }
    if (!req.destroyed) req.end()
    const { status, connection } = await answered
    await closed
    const next = ask('GET', '/api/documents')
    next.end()
    assert.equal((await answer(next)).status, 200)
    return { status, connection, bytesRead: sockets[0].bytesRead, connections: sockets.length }
  } finally {
    server.off('connection', onConnection)
    agent.destroy()
  }
}

// A refusal answered before the body is read reads at most the 64 KiB bound more of a large body, then closes the
// connection: it says so in its Connection header when the declared length is past the bound, while a chunked body
// passes it after the refusal is sent. A small body is read to its end as before and the connection stays.
// The socket reads ahead a little past the bound; a body refused at a size limit was read up to it (`read`) first.
const assertBoundedRefusal = (outcome, { status, chunked }, where, read = 0) => assert.ok(
  outcome.status === status && (chunked || outcome.connection === 'close') && outcome.connections === 2 && outcome.bytesRead < read + 1024 * 1024,
  `${where}: ${JSON.stringify(outcome)}`)
const assertKeptRefusal = (outcome, status, where) => assert.deepEqual(
  [outcome.status, outcome.connection, outcome.connections], [status, 'keep-alive', 1], where)

for (const parser of ['busboy', 'formidable']) {
  describe(`Real express multipart (${parser}, ${storageMode.mode})`, () => {
    let api, app, knex, directory, temporary, stored, rollback, storage, refuse
    const bytes = Buffer.from([0, 255, 1, 2])
    const file = (data = bytes, name = 'attachment', mimetype = 'image/png') => ({ name, data, filename: 'photo.png', mimetype })
    const title = { name: 'title', data: 'Upload' }
    const send = async (parts, { method = 'post', url = '/api/documents', raw } = {}) => {
      const { body, contentType } = raw || multipartBody(parts)
      return request(app)[method](url).set('Accept', 'application/vnd.api+json').set('Content-Type', contentType).send(body).timeout({ response: 3000, deadline: 5000 })
    }
    const assertEmpty = async () => {
      assert.deepEqual((await api.resources.documents.query()).data, [])
      assert.deepEqual(await readdir(stored), [])
      assert.deepEqual(await readdir(temporary), [])
    }
    before(async () => {
      directory = await mkdtemp(path.join(tmpdir(), 'library-multipart-'))
      temporary = path.join(directory, 'temporary')
      stored = path.join(directory, 'stored')
      await mkdir(temporary)
      await mkdir(stored)
      app = express()
      // SQLite on purpose: the subject is multipart transport and file cleanup, not storage.
      knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
      api = await createFileUploadApi(knex, {
        app,
        fileParser: parser,
        fileMaxSize: 8,
        fileRequired: true,
        storage: storage = new LocalStorage({ directory: stored, fileBaseUrl: '/uploads' }),
        fileParserOptions: parser === 'busboy'
          ? { uploadDir: temporary, limits: { fileSize: 64, files: 2, fields: 4, parts: 6 } }
          : { uploadDir: temporary, maxFileSize: 64, maxFiles: 2, maxFields: 4 }
      })
      await api.customize({
        hooks: {
          afterRollback: { functionName: 'observe-multipart-rollback', handler: () => rollback?.resolve() },
          checkPermissions: {
            functionName: 'refuse-multipart-writes',
            handler: ({ context }) => {
              if (refuse && (refuse === true || refuse === context.stage) && ['post', 'put', 'patch'].includes(context.method)) {
                throw new RestApiResourceError('Write refused', { subtype: 'forbidden', resourceType: 'documents' })
              }
            }
          }
        }
      })
      assert.equal(api.anyapi ? 'anyapi' : 'knex', storageMode.mode)
    })
    beforeEach(async () => {
      refuse = false
      await cleanTables(knex, ['file_documents'])
      for (const name of await readdir(stored)) await rm(path.join(stored, name))
    })
    after(async () => {
      try { await knex?.destroy() } finally {
        storageMode.clearRegistry(knex)
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('registers the selected real detector', () => {
      assert.deepEqual(api.rest.fileDetectors.map(detector => detector.name), [`express-${parser}-multipart`])
    })

    it('creates a resource and persists the exact uploaded bytes', async () => {
      const response = await send([title, file()])
      assert.equal(response.status, 201, JSON.stringify(response.body))
      assert.equal(response.headers['content-type'], 'application/vnd.api+json')
      const record = response.body.data
      assert.equal(record.attributes.title, 'Upload')
      assert.deepEqual(await readFile(path.join(stored, path.basename(record.attributes.attachment))), bytes)
      assert.equal((await api.resources.documents.get({ id: record.id })).data.attributes.attachment, record.attributes.attachment)
      assert.deepEqual(await readdir(temporary), [])
    })

    it('supports multipart PUT creation with identity taken from the URL', async () => {
      const response = await send([title, file()], { method: 'put', url: '/api/documents/701' })
      assert.equal(response.status, 200, JSON.stringify(response.body))
      assert.equal(response.body.data.id, '701')
      assert.deepEqual(await readFile(path.join(stored, path.basename(response.body.data.attributes.attachment))), bytes)
      assert.deepEqual(await readdir(temporary), [])
    })

    it('updates text fields through multipart PATCH without replacing an omitted file', async () => {
      const created = await send([title, file()])
      assert.equal(created.status, 201, JSON.stringify(created.body))
      const updated = await send([{ name: 'title', data: 'Updated' }], { method: 'patch', url: `/api/documents/${created.body.data.id}` })
      assert.equal(updated.status, 200, JSON.stringify(updated.body))
      assert.equal(updated.body.data.attributes.title, 'Updated')
      assert.equal(updated.body.data.attributes.attachment, created.body.data.attributes.attachment)
      assert.equal((await readdir(stored)).length, 1)
      assert.deepEqual(await readdir(temporary), [])
    })

    it('refuses a caller without write permission before reading, checking or storing any file', async t => {
      const created = await send([title, file()])
      assert.equal(created.status, 201, JSON.stringify(created.body))
      const id = created.body.data.id
      const kept = await readdir(stored)
      const upload = t.mock.method(storage, 'upload')
      // The parsed detector: a refused caller's body is never parsed at all.
      const parse = t.mock.method(api.rest.fileDetectors[0], 'parse')
      refuse = true
      for (const [label, part] of [['valid', file()], ['outside accepts', file(bytes, 'attachment', 'text/plain')], ['over maxSize', file(Buffer.alloc(16))], ['unknown field', file(bytes, 'unknown')]]) {
        for (const [method, url] of [['post', '/api/documents'], ['put', `/api/documents/${id}`], ['patch', `/api/documents/${id}`]]) {
          const response = await send([{ name: 'title', data: 'Changed' }, part], { method, url })
          const where = `${method} ${label}: ${JSON.stringify(response.body)}`
          assert.equal(parse.mock.callCount(), 0, where)
          assert.equal(response.status, 403, where)
          assert.deepEqual(response.body.errors.map(error => [error.status, error.detail]), [['403', 'Write refused']], where)
          assert.doesNotMatch(JSON.stringify(response.body), /image\/png|text\/plain|Maximum size|Unknown file field/, where)
          assert.deepEqual(await readdir(stored), kept, where)
          assert.deepEqual(await readdir(temporary), [], where)
        }
      }
      assert.equal(upload.mock.callCount(), 0)
      refuse = false
      assert.deepEqual((await api.resources.documents.query()).data.map(record => record.attributes.title), ['Upload'])
    })

    it('refuses a write at the record stage without storing its file', async t => {
      const created = await send([title, file()])
      assert.equal(created.status, 201, JSON.stringify(created.body))
      const id = created.body.data.id
      const kept = await readdir(stored)
      const upload = t.mock.method(storage, 'upload')
      refuse = 'record'
      for (const [method, url] of [['post', '/api/documents'], ['put', `/api/documents/${id}`], ['patch', `/api/documents/${id}`]]) {
        const response = await send([{ name: 'title', data: 'Changed' }, file()], { method, url })
        assert.equal(response.status, 403, `${method}: ${JSON.stringify(response.body)}`)
        assert.deepEqual(response.body.errors.map(error => error.detail), ['Write refused'])
        assert.deepEqual(await readdir(stored), kept, method)
        assert.deepEqual(await readdir(temporary), [], method)
      }
      assert.equal(upload.mock.callCount(), 0)
      refuse = false
      assert.deepEqual((await api.resources.documents.query()).data.map(record => record.attributes.title), ['Upload'])
    })

    it('rejects MIME and schema size violations at the file field, without retaining files', async () => {
      for (const [upload, detail] of [
        [file(bytes, 'attachment', 'text/plain'), 'Expected image/png, got text/plain'],
        [file(Buffer.alloc(9)), 'Maximum size is 8 bytes, got 9 bytes']
      ]) {
        const response = await send([title, upload])
        assert.equal(response.status, 422, JSON.stringify(response.body))
        assert.deepEqual(errorsOf(response), [{ status: '422', code: 'REST_API_VALIDATION', title: 'Validation Error', detail, source: { pointer: '/data/attributes/attachment' } }])
        await assertEmpty()
      }
      assert.equal((await send([title, file(Buffer.alloc(8))])).status, 201)
    })

    it("refuses a file whose extension LocalStorage's allowedExtensions refuses, at its field, storing nothing", async () => {
      storage.allowedExtensions = ['.jpg']
      try {
        const response = await send([title, file()])
        assert.equal(response.status, 422, JSON.stringify(response.body))
        assert.deepEqual(errorsOf(response), [{
          status: '422',
          code: 'REST_API_VALIDATION',
          title: 'Validation Error',
          detail: "File extension '.png' is not allowed; allowed: .jpg",
          source: { pointer: '/data/attributes/attachment' }
        }])
        await assertEmpty()
      } finally { storage.allowedExtensions = undefined }
    })

    it('uses the resource schema to require a file on creation', async () => {
      assert.equal((await send([title])).status, 422)
      await assertEmpty()
    })

    it('removes an uploaded file when later resource validation rolls back', async () => {
      const response = await send([file()])
      assert.equal(response.status, 422, JSON.stringify(response.body))
      await assertEmpty()
    })

    it('rejects duplicate files and parser limits before persisting anything, in the same words for either parser', async () => {
      for (const [parts, error] of [
        [[title, file(), file()], { status: '400', code: 'REST_API_PAYLOAD', title: 'Bad Request', detail: "Multiple files for field 'attachment' are not supported", source: { pointer: '/data/attributes/attachment' } }],
        [[title, file(Buffer.alloc(65))], { status: '413', code: 'REST_API_PAYLOAD', title: 'Content Too Large', detail: "File 'attachment' is larger than the 64-byte upload limit", source: { pointer: '/data/attributes/attachment' } }],
        // A count limit is about no one part.
        [[title, ...['a', 'b', 'c', 'd'].map(name => ({ name, data: 'x' }))], { status: '413', code: 'REST_API_PAYLOAD', title: 'Content Too Large', detail: 'A multipart request may carry at most 4 text fields' }]
      ]) {
        const response = await send(parts)
        assert.deepEqual([response.status, errorsOf(response)], [Number(error.status), [error]])
        await assertEmpty()
      }
    })

    it('answers a part over the parser limit with 413, reads a bounded amount more of a body that keeps coming, then closes', { timeout: 10000 }, async () => {
      const server = app.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const connected = once(server, 'connection')
      // 16 MiB after a part refused at 64 bytes; the client writes it as fast as the server reads.
      const raw = multipartBody([title, file(Buffer.alloc(16 * 1024 * 1024))])
      const req = httpRequest({ method: 'POST', path: '/api/documents', hostname: '127.0.0.1', port: server.address().port, agent: false, headers: { accept: 'application/vnd.api+json', 'content-type': raw.contentType, 'content-length': raw.body.length } })
      const answered = new Promise((resolve, reject) => req.on('response', res => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { text += chunk })
        res.on('end', () => resolve({ status: res.statusCode, errors: JSON.parse(text).errors.map(({ meta, ...error }) => error) }))
        res.on('error', reject)
      }))
      const closed = new Promise(resolve => req.on('close', resolve))
      req.on('error', () => {})
      try {
        const [socket] = await connected
        for (let offset = 0; !req.destroyed && offset < raw.body.length; offset += 64 * 1024) {
          if (!req.write(raw.body.subarray(offset, offset + 64 * 1024))) {
            // Each wait removes its own listeners, so a long body never piles them up.
            await new Promise(resolve => {
              const done = () => { req.off('drain', done); req.off('close', done); resolve() }
              req.once('drain', done)
              req.once('close', done)
            })
          }
        }
        if (!req.destroyed) req.end()
        assert.deepEqual(await answered, { status: 413, errors: [{ status: '413', code: 'REST_API_PAYLOAD', title: 'Content Too Large', detail: "File 'attachment' is larger than the 64-byte upload limit", source: { pointer: '/data/attributes/attachment' } }] })
        await closed
        // The refused part's first 64 bytes, at most 64 KiB more, and what the socket had read ahead before pausing.
        assert.ok(socket.bytesRead < 1024 * 1024, `the server read ${socket.bytesRead} of ${raw.body.length} bytes`)
        await assertEmpty()
      } finally {
        req.destroy()
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
      }
    })

    it('refuses an unread body (permission, 415, 413), reads at most about 64 KiB more of a large one and closes; a small one keeps the connection', { timeout: 20000 }, async () => {
      const server = app.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const large = 16 * 1024 * 1024
      const upload = multipartBody([title, file(Buffer.alloc(large))])
      try {
        refuse = true
        for (const chunked of [false, true]) {
          assertBoundedRefusal(await sendToRefusal(server, { ...upload, chunked }), { status: 403, chunked }, `permission, chunked ${chunked}`)
          assertBoundedRefusal(await sendToRefusal(server, { contentType: 'text/plain', body: Buffer.alloc(large), chunked }), { status: 415, chunked }, `415, chunked ${chunked}`)
          // Over the connector's 1mb requestSizeLimit, declared or found while reading.
          assertBoundedRefusal(await sendToRefusal(server, { contentType: 'application/vnd.api+json', body: Buffer.alloc(large, ' '), chunked }), { status: 413, chunked }, `413, chunked ${chunked}`, 1024 * 1024)
        }
        assertKeptRefusal(await sendToRefusal(server, multipartBody([title, file()])), 403, 'small permission refusal')
        assertKeptRefusal(await sendToRefusal(server, { contentType: 'text/plain', body: Buffer.alloc(1024), chunked: true }), 415, 'small 415')
        await assertEmpty()
      } finally {
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
      }
    })

    it('rejects malformed multipart instead of falling through to a different detector', async () => {
      const raw = multipartBody([title, file()])
      const response = await send(null, { raw: { ...raw, body: raw.body.subarray(0, raw.body.length - 12) } })
      assert.equal(response.status, 400, JSON.stringify(response.body))
      assert.deepEqual(errorsOf(response), [{ status: '400', code: 'REST_API_PAYLOAD', title: 'Bad Request', detail: 'Malformed multipart body: it is cut short or not valid multipart/form-data' }])
      await assertEmpty()
    })

    it('rejects unknown uploaded fields at their pointer without orphaning a file', async () => {
      const response = await send([title, file(bytes, 'unknown')])
      assert.equal(response.status, 422, JSON.stringify(response.body))
      assert.deepEqual(errorsOf(response), [{ status: '422', code: 'REST_API_VALIDATION', title: 'Validation Error', detail: "Unknown file field 'unknown'", source: { pointer: '/data/attributes/unknown' } }])
      await assertEmpty()
    })

    it('keeps prototype-like text fields visible to resource validation', async () => {
      const response = await send([title, { name: '__proto__', data: 'value' }, file()])
      assert.equal(response.status, 422, JSON.stringify(response.body))
      await assertEmpty()
    })

    it('rolls back a canceled real HTTP upload and removes partial files', { timeout: 5000 }, async () => {
      const controller = new AbortController()
      const detector = api.rest.fileDetectors[0]
      const originalParse = detector.parse
      const started = Promise.withResolvers()
      rollback = Promise.withResolvers()
      detector.parse = (...args) => {
        const parsing = originalParse(...args)
        started.resolve()
        return parsing
      }
      // LocalStorage takes streams, so both parsers write the file to the temporary directory first.
      const partialWritten = waitForPartialUpload(temporary, AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]))
      const server = app.listen(0, '127.0.0.1')
      await once(server, 'listening')
      // Within the field's maxSize, so a spooling parser writes the bytes it has before the cancellation.
      const raw = multipartBody([title, file(Buffer.alloc(8))])
      const req = httpRequest({ method: 'POST', path: '/api/documents', hostname: '127.0.0.1', port: server.address().port, headers: { 'content-type': raw.contentType, 'content-length': raw.body.length } })
      req.on('error', () => {})
      try {
        req.write(raw.body.subarray(0, raw.body.length - 30))
        await started.promise
        await partialWritten
        req.destroy()
        await rollback.promise
        await assertEmpty()
      } finally {
        controller.abort()
        req.destroy()
        detector.parse = originalParse
        rollback = undefined
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
      }
    })
  })
}

for (const parser of ['busboy', 'formidable']) {
  describe(`Real express multipart field maxSize while parsing (${parser}, ${storageMode.mode})`, () => {
    let api, app, knex, directory, temporary, stored
    before(async () => {
      directory = await mkdtemp(path.join(tmpdir(), 'library-multipart-limit-'))
      temporary = path.join(directory, 'temporary')
      stored = path.join(directory, 'stored')
      await mkdir(temporary)
      await mkdir(stored)
      app = express()
      // SQLite on purpose: the subject is what the parser keeps of an upload, not storage.
      knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
      api = await createFileUploadApi(knex, {
        app,
        apiName: `file-upload-limit-${parser}`,
        fileParser: parser,
        fileMaxSize: '100kb',
        storage: new LocalStorage({ directory: stored, fileBaseUrl: '/uploads' }),
        // The parsers' own per-file limit stays at its 10 MB default.
        fileParserOptions: { uploadDir: temporary },
        // A resource without file fields beside one with them, and their bulk routes.
        withNotes: true,
        bulk: true
      })
    })
    after(async () => {
      try { await knex?.destroy() } finally {
        storageMode.clearRegistry(knex)
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('keeps no bytes of a file past its field\'s maxSize, at any size, and refuses it with its whole size', async () => {
      const detector = api.rest.fileDetectors[0]
      const parse = detector.parse
      let kept
      detector.parse = async (...args) => {
        const parsed = await parse(...args)
        kept = Object.values(parsed.files).map(file => file.data?.length ?? 0)
        return parsed
      }
      const upload = async size => {
        kept = undefined
        const { body, contentType } = multipartBody([{ name: 'title', data: 'Large' }, { name: 'attachment', data: Buffer.alloc(size, 7), filename: 'large.png', mimetype: 'image/png' }])
        const response = await request(app).post('/api/documents').set('Accept', 'application/vnd.api+json').set('Content-Type', contentType).send(body)
        return { status: response.status, message: response.body.errors?.[0]?.detail ?? JSON.stringify(response.body), kept }
      }
      try {
        assert.deepEqual({ small: await upload(200 * 1024), large: await upload(2 * 1024 * 1024) }, {
          small: { status: 422, message: 'Maximum size is 100.0KB (102400 bytes), got 200.0KB (204800 bytes)', kept: [0] },
          large: { status: 422, message: 'Maximum size is 100.0KB (102400 bytes), got 2.0MB (2097152 bytes)', kept: [0] }
        })
        // A file within the limit goes to LocalStorage, which takes a stream: no byte is held, every byte is stored.
        const within = await upload(100 * 1024)
        assert.deepEqual([within.status, within.kept], [201, [0]])
        const [name] = await readdir(stored)
        assert.deepEqual(await readFile(path.join(stored, name)), Buffer.alloc(100 * 1024, 7))
      } finally { detector.parse = parse }
      assert.deepEqual(await readdir(temporary), [])
    })

    it('refuses a multipart write to a resource without file fields, and to a relationship, as Fastify does, writing nothing', async () => {
      const note = await api.resources.notes.post({ document: { data: { type: 'notes', attributes: { text: 'Kept' } } }, format: 'jsonapi' })
      const { body, contentType } = multipartBody([{ name: 'text', data: 'Changed' }])
      const refused = detail => [{ status: '415', code: 'REST_API_UNSUPPORTED_MEDIA_TYPE', title: 'Unsupported Media Type', detail }]
      const noFileFields = "multipart/form-data is not accepted: 'notes' has no file fields; send application/vnd.api+json or application/json"
      // documents has file fields: they are uploaded through its own writes, not its relationship routes.
      const elsewhere = 'multipart/form-data is not accepted: this route takes no file uploads; upload through POST /api/documents or PUT/PATCH /api/documents/{id}, and send this route application/vnd.api+json or application/json'
      for (const [method, url, detail] of [
        ['post', '/api/notes', noFileFields], ['patch', `/api/notes/${note.data.id}`, noFileFields], ['put', `/api/notes/${note.data.id}`, noFileFields],
        ['patch', '/api/documents/1/relationships/notes', elsewhere]
      ]) {
        const response = await request(app)[method](url).set('Accept', 'application/vnd.api+json').set('Content-Type', contentType).send(body)
        assert.deepEqual([response.status, errorsOf(response)], [415, refused(detail)], `${method} ${url}: ${JSON.stringify(response.body)}`)
      }
      assert.deepEqual((await api.resources.notes.query()).data.map(record => [record.id, record.attributes.text]), [[note.data.id, 'Kept']])
      // The same write as JSON goes through.
      const json = await request(app).patch(`/api/notes/${note.data.id}`).set('Content-Type', 'application/vnd.api+json')
        .send({ data: { type: 'notes', id: note.data.id, attributes: { text: 'Changed' } } })
      assert.equal(json.status, 200, JSON.stringify(json.body))
      assert.equal(json.body.data.attributes.text, 'Changed')
      await api.resources.notes.delete({ id: note.data.id })
    })

    it('refuses a multipart body on the bulk routes, with or without file fields, as on the other routes', async () => {
      const { body, contentType } = multipartBody([{ name: 'text', data: 'Bulk' }])
      for (const [scope, detail] of [
        ['notes', "multipart/form-data is not accepted: 'notes' has no file fields; send application/vnd.api+json or application/json"],
        // documents has file fields, uploaded one record at a time through its own writes.
        ['documents', 'multipart/form-data is not accepted: this route takes no file uploads; upload through POST /api/documents or PUT/PATCH /api/documents/{id}, and send this route application/vnd.api+json or application/json']
      ]) {
        for (const method of ['post', 'patch', 'delete']) {
          const response = await request(app)[method](`/api/${scope}/bulk`).set('Accept', 'application/vnd.api+json').set('Content-Type', contentType).send(body)
          assert.deepEqual([response.status, errorsOf(response)], [415, [{ status: '415', code: 'REST_API_UNSUPPORTED_MEDIA_TYPE', title: 'Unsupported Media Type', detail }]], `${method} ${scope}: ${JSON.stringify(response.body)}`)
        }
      }
      assert.deepEqual((await api.resources.notes.query()).data, [])
      // As JSON the bulk create answers as before: 201, and no Location, since it creates many.
      const created = await request(app).post('/api/notes/bulk').set('Content-Type', 'application/vnd.api+json')
        .send({ data: [{ type: 'notes', attributes: { text: 'One' } }, { type: 'notes', attributes: { text: 'Two' } }] })
      assert.equal(created.status, 201, JSON.stringify(created.body))
      assert.equal(created.headers.location, undefined)
      assert.deepEqual(created.body.data.map(record => record.attributes.text), ['One', 'Two'])
      for (const record of created.body.data) await api.resources.notes.delete({ id: record.id })
    })

    it('leaves the attribute alone when a form is sent without choosing a file (an empty file input)', async () => {
      const send = (method, url, parts) => {
        const { body, contentType } = multipartBody(parts)
        return request(app)[method](url).set('Accept', 'application/vnd.api+json').set('Content-Type', contentType).send(body)
      }
      const emptyInput = { name: 'attachment', filename: '', data: Buffer.alloc(0) }
      const created = await send('post', '/api/documents', [{ name: 'title', data: 'First' }, { name: 'attachment', data: Buffer.alloc(4, 1), filename: 'a.png', mimetype: 'image/png' }])
      assert.equal(created.status, 201, JSON.stringify(created.body))
      const kept = await readdir(stored)
      const patched = await send('patch', `/api/documents/${created.body.data.id}`, [{ name: 'title', data: 'Renamed' }, emptyInput])
      assert.equal(patched.status, 200, JSON.stringify(patched.body))
      assert.deepEqual([patched.body.data.attributes.title, patched.body.data.attributes.attachment], ['Renamed', created.body.data.attributes.attachment])
      const posted = await send('post', '/api/documents', [{ name: 'title', data: 'No file' }, emptyInput])
      assert.equal(posted.status, 201, JSON.stringify(posted.body))
      assert.equal(posted.body.data.attributes.attachment ?? null, null)
      assert.deepEqual(await readdir(stored), kept)
      assert.deepEqual(await readdir(temporary), [])
    })
  })
}

const MiB = 1024 * 1024
const sha256 = data => createHash('sha256').update(data).digest('hex')

// A storage adapter recording what each upload hands it. `streams` declares acceptsStream; without it
// the adapter is a legacy one that reads file.data.
function createRecordingStorage ({ streams }) {
  const storage = {
    received: [],
    stored: new Map(),
    deleted: [],
    async upload (file) {
      const entry = {
        keys: Object.keys(file).filter(key => file[key] !== undefined).sort(),
        filename: file.filename,
        mimetype: file.mimetype,
        size: file.size,
        // Off-heap bytes reachable when the adapter is handed the file.
        arrayBuffers: storage.measure ? arrayBuffersNow() : undefined
      }
      if (streams) {
        assert.ok(file.stream instanceof Readable, 'a streaming adapter is handed a Readable')
        const hash = createHash('sha256')
        let largestChunk = 0
        let total = 0
        for await (const chunk of file.stream) {
          hash.update(chunk)
          largestChunk = Math.max(largestChunk, chunk.length)
          total += chunk.length
        }
        Object.assign(entry, { sha: hash.digest('hex'), total, largestChunk, heldInMemory: 0 })
      } else {
        assert.ok(Buffer.isBuffer(file.data), 'a buffered adapter is handed a Buffer')
        Object.assign(entry, { sha: sha256(file.data), total: file.data.length, largestChunk: file.data.length, heldInMemory: file.data.length })
      }
      storage.received.push(entry)
      const url = `/${streams ? 'streamed' : 'buffered'}/${storage.received.length}-${file.filename}`
      storage.stored.set(url, entry.sha)
      return url
    },
    async delete (url) {
      storage.deleted.push(url)
      storage.stored.delete(url)
    },
    reset () {
      storage.received = []
      storage.deleted = []
      storage.stored.clear()
    }
  }
  if (streams) storage.acceptsStream = true
  return storage
}

// Garbage-collected off-heap byte count, for the reported measurement only; nothing asserts on it.
v8.setFlagsFromString('--expose-gc')
const collectGarbage = vm.runInNewContext('gc')
function arrayBuffersNow () {
  collectGarbage()
  return process.memoryUsage().arrayBuffers
}

for (const parser of ['busboy', 'formidable']) {
  describe(`Real express multipart to a streaming and a buffered adapter (${parser}, ${storageMode.mode})`, () => {
    let api, app, knex, directory, temporary, failAfterUpload
    const streaming = createRecordingStorage({ streams: true })
    const buffered = createRecordingStorage({ streams: false })
    const part = (name, data, filename = 'photo.png', mimetype = 'image/png') => ({ name, data, filename, mimetype })
    const send = async (parts, { method = 'post', url = '/api/documents', raw } = {}) => {
      const { body, contentType } = raw || multipartBody(parts)
      return request(app)[method](url).set('Accept', 'application/vnd.api+json').set('Content-Type', contentType).send(body).timeout({ response: 20000, deadline: 25000 })
    }
    // What the detector's result holds in memory: the bytes of its files' data buffers.
    const parsedBytes = async work => {
      const detector = api.rest.fileDetectors[0]
      const parse = detector.parse
      let held
      detector.parse = async (...args) => {
        const parsed = await parse(...args)
        held = Object.fromEntries(Object.entries(parsed.files).map(([name, file]) => [name, file.data?.length ?? 0]))
        return parsed
      }
      try {
        const response = await work()
        return { response, held }
      } finally { detector.parse = parse }
    }
    const assertNothingKept = async () => {
      assert.deepEqual([...streaming.stored.keys(), ...buffered.stored.keys()], [])
      assert.deepEqual(await readdir(temporary), [])
    }
    before(async () => {
      directory = await mkdtemp(path.join(tmpdir(), 'library-multipart-stream-'))
      temporary = path.join(directory, 'temporary')
      await mkdir(temporary)
      app = express()
      // SQLite on purpose: the subject is what the parsers and adapters hold of an upload, not storage.
      knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
      api = await createFileUploadApi(knex, {
        app,
        apiName: `file-upload-stream-${parser}`,
        fileParser: parser,
        fileFields: ['streamed', 'buffered', 'limited'],
        fileMaxSize: '32mb',
        storage: streaming,
        fileRules: {
          streamed: { validator: value => value.includes('refused') ? 'is refused' : undefined },
          buffered: { storage: buffered, validator: value => value.includes('refused') ? 'is refused' : undefined },
          limited: { maxSize: '100kb' }
        },
        hooks: {
          finishPost: {
            functionName: 'fail-after-upload',
            handler: () => { if (failAfterUpload) throw new RestApiValidationError('Refused after the upload') }
          }
        },
        fileParserOptions: parser === 'busboy'
          ? { uploadDir: temporary, limits: { fileSize: 32 * MiB, files: 3 } }
          : { uploadDir: temporary, maxFileSize: 32 * MiB, maxTotalFileSize: 64 * MiB, maxFiles: 3 }
      })
    })
    beforeEach(async () => {
      failAfterUpload = false
      streaming.reset()
      buffered.reset()
      await cleanTables(knex, ['file_documents'])
    })
    after(async () => {
      try { await knex?.destroy() } finally {
        storageMode.clearRegistry(knex)
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('hands the streaming adapter a stream and the buffered adapter a Buffer, side by side', async () => {
      const streamedBytes = Buffer.from([0, 255, 1, 2, 3])
      const bufferedBytes = Buffer.from([9, 8, 7])
      const { response, held } = await parsedBytes(() => send([{ name: 'title', data: 'Both' }, part('streamed', streamedBytes, 'a.png'), part('buffered', bufferedBytes, 'b.png')]))
      assert.equal(response.status, 201, JSON.stringify(response.body))
      assert.deepEqual(held, { streamed: 0, buffered: 3 })
      assert.deepEqual(streaming.received.map(({ keys, filename, mimetype, size, sha }) => ({ keys, filename, mimetype, size, sha })), [
        { keys: ['encoding', 'filename', 'mimetype', 'size', 'stream'].filter(key => parser === 'busboy' || key !== 'encoding'), filename: 'a.png', mimetype: 'image/png', size: 5, sha: sha256(streamedBytes) }
      ])
      assert.deepEqual(buffered.received.map(({ keys, filename, size, sha }) => ({ keys, filename, size, sha })), [
        { keys: ['data', 'encoding', 'filename', 'mimetype', 'size'].filter(key => parser === 'busboy' || key !== 'encoding'), filename: 'b.png', size: 3, sha: sha256(bufferedBytes) }
      ])
      const { attributes } = response.body.data
      assert.deepEqual([attributes.streamed, attributes.buffered], ['/streamed/1-a.png', '/buffered/1-b.png'])
      assert.deepEqual(await readdir(temporary), [])
    })

    it('holds no file bytes in memory for the streaming adapter at 2 MiB and 20 MiB, and the whole file for the buffered one', async t => {
      const measure = async (field, size) => {
        const adapter = field === 'streamed' ? streaming : buffered
        adapter.reset()
        adapter.measure = true
        const data = Buffer.alloc(size, 5)
        const raw = multipartBody([{ name: 'title', data: 'Sized' }, part(field, data)])
        const baseline = arrayBuffersNow()
        const { response, held } = await parsedBytes(() => send(null, { raw }))
        adapter.measure = false
        assert.equal(response.status, 201, JSON.stringify(response.body))
        const [entry] = adapter.received
        assert.equal(entry.sha, sha256(data))
        assert.equal(entry.total, size)
        t.diagnostic(`${parser} ${field} ${size / MiB} MiB: parse result holds ${held[field]} B, adapter handed ${entry.heldInMemory} B in memory, largest chunk ${entry.largestChunk} B, off-heap bytes over the baseline at the hand-over ${entry.arrayBuffers - baseline} B`)
        return { held: held[field], heldInMemory: entry.heldInMemory, largestChunk: entry.largestChunk }
      }
      const streamed = { small: await measure('streamed', 2 * MiB), large: await measure('streamed', 20 * MiB) }
      const kept = { small: await measure('buffered', 2 * MiB), large: await measure('buffered', 20 * MiB) }
      // Streaming: nothing held, and the read size does not grow with the file.
      assert.deepEqual([streamed.small.held, streamed.large.held, streamed.small.heldInMemory, streamed.large.heldInMemory], [0, 0, 0, 0])
      assert.equal(streamed.large.largestChunk, streamed.small.largestChunk)
      assert.ok(streamed.small.largestChunk < 2 * MiB, `largest chunk ${streamed.small.largestChunk}`)
      // Buffered: unchanged, the whole file at each size.
      assert.deepEqual(kept, {
        small: { held: 2 * MiB, heldInMemory: 2 * MiB, largestChunk: 2 * MiB },
        large: { held: 20 * MiB, heldInMemory: 20 * MiB, largestChunk: 20 * MiB }
      })
      assert.deepEqual(await readdir(temporary), [])
    })

    it("refuses a streamed file past its field's maxSize with its whole size, keeping none of it", async () => {
      for (const [size, got] of [[200 * 1024, '200.0KB (204800 bytes)'], [2 * MiB, '2.0MB (2097152 bytes)']]) {
        const { response, held } = await parsedBytes(() => send([{ name: 'title', data: 'Large' }, part('limited', Buffer.alloc(size, 1))]))
        assert.equal(response.status, 422, JSON.stringify(response.body))
        assert.equal(response.body.errors[0].detail, `Maximum size is 100.0KB (102400 bytes), got ${got}`)
        assert.deepEqual(held, { limited: 0 })
        assert.deepEqual(streaming.received, [])
        await assertNothingKept()
      }
      const within = await send([{ name: 'title', data: 'Within' }, part('limited', Buffer.alloc(100 * 1024, 1))])
      assert.equal(within.status, 201, JSON.stringify(within.body))
      assert.equal(streaming.received[0].total, 100 * 1024)
    })

    it('refuses a write whose one file of several is over its maxSize with 422, storing none of them', async () => {
      const within = [part('streamed', Buffer.from('s'), 'a.png'), part('buffered', Buffer.from('b'), 'b.png')]
      const over = part('limited', Buffer.alloc(200 * 1024, 1), 'c.png')
      // The file over its limit after the others, and before them.
      for (const files of [[...within, over], [over, ...within]]) {
        const response = await send([{ name: 'title', data: 'Several' }, ...files])
        assert.deepEqual([response.status, response.body.errors?.map(({ status, code, detail, source }) => ({ status, code, detail, source }))], [422, [{
          status: '422',
          code: 'REST_API_VALIDATION',
          detail: 'Maximum size is 100.0KB (102400 bytes), got 200.0KB (204800 bytes)',
          source: { pointer: '/data/attributes/limited' }
        }]], JSON.stringify(response.body))
        assert.deepEqual([streaming.received, buffered.received], [[], []])
        await assertNothingKept()
      }
      assert.deepEqual((await api.resources.documents.query()).data, [])
    })

    it('refuses a streamed file outside accepts before storing it', async () => {
      const response = await send([{ name: 'title', data: 'Text' }, part('streamed', Buffer.from('hello'), 'note.txt', 'text/plain')])
      assert.equal(response.status, 422, JSON.stringify(response.body))
      assert.match(response.body.errors[0].detail, /Expected image\/png, got text\/plain/)
      assert.deepEqual(streaming.received, [])
      await assertNothingKept()
    })

    it('deletes a streamed and a buffered file whose URL the field refuses, or whose write rolls back', async () => {
      const refused = await send([{ name: 'title', data: 'Refused' }, part('streamed', Buffer.from('s'), 'refused.png')])
      assert.equal(refused.status, 422, JSON.stringify(refused.body))
      assert.deepEqual(streaming.deleted, ['/streamed/1-refused.png'])
      const refusedBuffered = await send([{ name: 'title', data: 'Refused' }, part('buffered', Buffer.from('b'), 'refused.png')])
      assert.equal(refusedBuffered.status, 422, JSON.stringify(refusedBuffered.body))
      assert.deepEqual(buffered.deleted, ['/buffered/1-refused.png'])
      await assertNothingKept()

      failAfterUpload = true
      const rolledBack = await send([{ name: 'title', data: 'Rolled back' }, part('streamed', Buffer.from('s')), part('buffered', Buffer.from('b'))])
      assert.equal(rolledBack.status, 422, JSON.stringify(rolledBack.body))
      assert.deepEqual([streaming.deleted.length, buffered.deleted.length], [2, 2])
      await assertNothingKept()
      assert.deepEqual((await api.resources.documents.query()).data, [])
    })
  })
}

describe(`Fastify multipart to a streaming and a buffered adapter (${storageMode.mode})`, () => {
  let api, app, knex
  const streaming = createRecordingStorage({ streams: true })
  const buffered = createRecordingStorage({ streams: false })
  before(async () => {
    app = fastify()
    // SQLite on purpose: the subject is the connector's refusal, not storage.
    knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
    api = await createFileUploadApi(knex, {
      fastify: app,
      apiName: 'file-upload-stream-fastify',
      fileFields: ['streamed', 'buffered'],
      storage: streaming,
      fileRules: { buffered: { storage: buffered } }
    })
    await app.ready()
  })
  after(async () => {
    try { await app?.close() } finally {
      try { await knex?.destroy() } finally { storageMode.clearRegistry(knex) }
    }
  })

  it('refuses multipart with 415 and hands neither adapter anything; JSON writes store the given URLs', async () => {
    const { body, contentType } = multipartBody([{ name: 'title', data: 'x' }, { name: 'streamed', data: Buffer.from('s'), filename: 'a.png', mimetype: 'image/png' }])
    const refused = await app.inject({ method: 'POST', url: '/api/documents', payload: body, headers: { 'content-type': contentType } })
    assert.equal(refused.statusCode, 415)
    const created = await app.inject({
      method: 'POST',
      url: '/api/documents',
      payload: { data: { type: 'documents', attributes: { title: 'Linked', streamed: '/streamed/kept.png', buffered: '/buffered/kept.png' } } },
      headers: { 'content-type': 'application/vnd.api+json' }
    })
    assert.equal(created.statusCode, 201, created.body)
    assert.deepEqual([created.json().data.attributes.streamed, created.json().data.attributes.buffered], ['/streamed/kept.png', '/buffered/kept.png'])
    assert.deepEqual([streaming.received, buffered.received], [[], []])
    assert.equal(api.rest.fileDetectors.length, 0)
  })

  it('refuses an unread body (415, 413), reads at most about 64 KiB more of a large one and closes; a small one keeps the connection', { timeout: 20000 }, async () => {
    await app.listen({ port: 0, host: '127.0.0.1' })
    const large = 16 * 1024 * 1024
    const upload = multipartBody([{ name: 'title', data: 'x' }, { name: 'streamed', data: Buffer.alloc(large), filename: 'a.png', mimetype: 'image/png' }])
    for (const chunked of [false, true]) {
      assertBoundedRefusal(await sendToRefusal(app.server, { ...upload, chunked }), { status: 415, chunked }, `multipart 415, chunked ${chunked}`)
      // Over Fastify's default 1 MiB bodyLimit.
      assertBoundedRefusal(await sendToRefusal(app.server, { contentType: 'application/vnd.api+json', body: Buffer.alloc(large, ' '), chunked }), { status: 413, chunked }, `413, chunked ${chunked}`, 1024 * 1024)
    }
    assertKeptRefusal(await sendToRefusal(app.server, multipartBody([{ name: 'title', data: 'x' }])), 415, 'small multipart 415')
    assert.deepEqual([streaming.received, buffered.received], [[], []])
  })
})
