import { before, beforeEach, after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import v8 from 'node:v8'
import vm from 'node:vm'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { request as httpRequest } from 'node:http'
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
      refuse = true
      for (const [label, part] of [['valid', file()], ['outside accepts', file(bytes, 'attachment', 'text/plain')], ['over maxSize', file(Buffer.alloc(16))], ['unknown field', file(bytes, 'unknown')]]) {
        for (const [method, url] of [['post', '/api/documents'], ['put', `/api/documents/${id}`], ['patch', `/api/documents/${id}`]]) {
          const response = await send([{ name: 'title', data: 'Changed' }, part], { method, url })
          const where = `${method} ${label}: ${JSON.stringify(response.body)}`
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

    it('rejects MIME and schema size violations without retaining files', async () => {
      for (const upload of [file(bytes, 'attachment', 'text/plain'), file(Buffer.alloc(9))]) {
        const response = await send([title, upload])
        assert.equal(response.status, 422, JSON.stringify(response.body))
        await assertEmpty()
      }
      assert.equal((await send([title, file(Buffer.alloc(8))])).status, 201)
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

    it('rejects duplicate files and parser limits before persisting anything', async () => {
      for (const [parts, status] of [[[title, file(), file()], 400], [[title, file(Buffer.alloc(65))], 413]]) {
        const response = await send(parts)
        assert.equal(response.status, status, JSON.stringify(response.body))
        await assertEmpty()
      }
    })

    it('rejects malformed multipart instead of falling through to a different detector', async () => {
      const raw = multipartBody([title, file()])
      const response = await send(null, { raw: { ...raw, body: raw.body.subarray(0, raw.body.length - 12) } })
      assert.equal(response.status, 400, JSON.stringify(response.body))
      await assertEmpty()
    })

    it('rejects unknown uploaded fields without orphaning a file', async () => {
      const response = await send([title, file(bytes, 'unknown')])
      assert.equal(response.status, 422, JSON.stringify(response.body))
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
        fileParserOptions: { uploadDir: temporary }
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
          small: { status: 422, message: 'Maximum size is 100kb, got 200.0KB', kept: [0] },
          large: { status: 422, message: 'Maximum size is 100kb, got 2.0MB', kept: [0] }
        })
        // A file within the limit goes to LocalStorage, which takes a stream: no byte is held, every byte is stored.
        const within = await upload(100 * 1024)
        assert.deepEqual([within.status, within.kept], [201, [0]])
        const [name] = await readdir(stored)
        assert.deepEqual(await readFile(path.join(stored, name)), Buffer.alloc(100 * 1024, 7))
      } finally { detector.parse = parse }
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
      for (const [size, got] of [[200 * 1024, '200.0KB'], [2 * MiB, '2.0MB']]) {
        const { response, held } = await parsedBytes(() => send([{ name: 'title', data: 'Large' }, part('limited', Buffer.alloc(size, 1))]))
        assert.equal(response.status, 422, JSON.stringify(response.body))
        assert.equal(response.body.errors[0].detail, `Maximum size is 100kb, got ${got}`)
        assert.deepEqual(held, { limited: 0 })
        assert.deepEqual(streaming.received, [])
        await assertNothingKept()
      }
      const within = await send([{ name: 'title', data: 'Within' }, part('limited', Buffer.alloc(100 * 1024, 1))])
      assert.equal(within.status, 201, JSON.stringify(within.body))
      assert.equal(streaming.received[0].total, 100 * 1024)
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
})
