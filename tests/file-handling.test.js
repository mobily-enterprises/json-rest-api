import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import knexLib from 'knex'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { assertWriteFailure, causesOf, cleanTables, refusalOf, refusedAt } from './helpers/test-utils.js'
import { createFileUploadApi } from './fixtures/api-configs.js'
import { RestApiPayloadError, RestApiResourceError, RestApiValidationError } from '../lib/rest-api-errors.js'

// SQLite on purpose: the subject is file detection and upload cleanup, not storage.
const knex = knexLib({
  client: 'better-sqlite3',
  connection: {
    filename: ':memory:'
  },
  useNullAsDefault: true
})

let api
let detectorState
let storage
const diagnostics = []

function createTrackingStorage () {
  return {
    uploaded: [],
    deleted: [],

    async upload (file) {
      const url = `/uploads/${file.filename}`
      this.uploaded.push(url)
      return url
    },

    async delete (url) {
      this.deleted.push(url)
    }
  }
}

function createTestFile ({ filename = 'upload.png', mimetype = 'image/png', cleanup } = {}) {
  return {
    filename,
    mimetype,
    size: 1,
    data: Buffer.from('x'),
    cleanup
  }
}

describe('File handling cleanup', () => {
  before(async () => {
    detectorState = { payload: null }
    storage = createTrackingStorage()
    api = await createFileUploadApi(knex, {
      detectorState, storage, logging: { logger: { debug: (...args) => diagnostics.push(args) } }
    })
  })

  after(async () => {
    await knex.destroy()
  })

  beforeEach(async () => {
    await cleanTables(knex, ['file_documents'])
    detectorState.payload = null
    storage.uploaded = []
    storage.deleted = []
    diagnostics.length = 0
  })

  it('bounds detector registration diagnostics without changing detector identity', () => {
    const detector = { name: 'd'.repeat(65536), detect: () => false, parse: () => ({}) }
    api.rest.registerFileDetector(detector)
    assert.equal(api.rest.fileDetectors.at(-1), detector)
    assert.equal(detector.name.length, 65536)
    assert.equal(diagnostics.length, 1)
    assert.match(diagnostics[0][0], /^Registered file detector:/)
    assert.ok(JSON.stringify(diagnostics[0]).length < 10000)
    assert.ok(!JSON.stringify(diagnostics[0]).includes(detector.name))
  })

  it('refuses a detector without a name, detect() or parse()', () => {
    const before = api.rest.fileDetectors.length
    for (const detector of [undefined, { detect: () => false, parse: () => ({}) }, { name: 'x', parse: () => ({}) }, { name: 'x', detect: () => false }]) {
      assert.throws(() => api.rest.registerFileDetector(detector), { message: 'File detector must have name, detect(), and parse() properties' })
    }
    assert.equal(api.rest.fileDetectors.length, before)
  })

  it("refuses a file over the field's '1mb' maxSize, read as 1024 * 1024 bytes", async () => {
    detectorState.payload = { fields: { title: 'Large' }, files: { attachment: { ...createTestFile(), size: 1024 * 1024 + 1 } } }
    await assert.rejects(api.resources.documents.post({
      document: { data: { type: 'documents', attributes: {} } }, format: 'jsonapi'
    }), error => {
      refusedAt('data.attributes.attachment', { rule: 'file_size', message: /^File too large for field 'attachment'$/ })(error)
      assert.deepEqual(refusalOf(error, RestApiValidationError).details.violations.map(violation => violation.message), ['Maximum size is 1.0MB (1048576 bytes), got 1.0MB (1048577 bytes)'])
      return true
    })
    detectorState.payload = { fields: { title: 'Exact' }, files: { attachment: { ...createTestFile(), size: 1024 * 1024 } } }
    const created = await api.resources.documents.post({ document: { data: { type: 'documents', attributes: {} } }, format: 'jsonapi' })
    assert.equal(created.data.attributes.attachment, '/uploads/upload.png')
  })

  it('cleans detector temp files when MIME validation rejects an upload', async () => {
    let cleanupCalls = 0
    detectorState.payload = {
      fields: { title: 'Invalid MIME' },
      files: {
        attachment: createTestFile({
          filename: 'invalid.txt',
          mimetype: 'text/plain',
          cleanup: async () => {
            cleanupCalls++
          }
        })
      }
    }

    await assert.rejects(
      api.resources.documents.post({
        document: { data: { type: 'documents', attributes: {} } },
        format: 'jsonapi'
      }),
      /Invalid file type for field 'attachment'/
    )

    assert.equal(cleanupCalls, 1)
    assert.deepEqual(storage.uploaded, [])
    assert.deepEqual(storage.deleted, [])
  })

  it('stores nothing when a later write validation error refuses the write', async () => {
    let cleanupCalls = 0
    detectorState.payload = {
      fields: {},
      files: {
        attachment: createTestFile({
          filename: 'valid.png',
          cleanup: async () => {
            cleanupCalls++
          }
        })
      }
    }

    await assert.rejects(
      api.resources.documents.post({
        document: { data: { type: 'documents', attributes: {} } },
        format: 'jsonapi'
      }),
      /Schema validation failed for resource attributes/
    )

    assert.equal(cleanupCalls, 1)
    assert.deepEqual(storage.uploaded, [])
    assert.deepEqual(storage.deleted, [])
  })

  it('preserves typed errors from file detectors', async () => {
    const detector = api.rest.fileDetectors[0]
    const originalParse = detector.parse
    const error = new RestApiPayloadError('Malformed upload', { path: 'attachment' })
    detectorState.payload = { fields: { title: 'Upload' }, files: {} }
    detector.parse = async () => { throw error }
    try {
      await assert.rejects(api.resources.documents.post({
        document: { data: { type: 'documents', attributes: { title: 'Upload' } } }, format: 'jsonapi'
      }), actual => assertWriteFailure(actual, { cause: error, outcome: 'rolledBack' }))
      assert.equal((await api.resources.documents.query({ format: 'jsonapi' })).data.length, 0)
    } finally {
      detector.parse = originalParse
    }
  })

  it('does not swallow unexpected errors from a matched detector', async () => {
    const detector = api.rest.fileDetectors[0]
    const originalParse = detector.parse
    const error = new Error('Detector failed')
    detectorState.payload = { fields: {}, files: {} }
    detector.parse = async () => { throw error }
    try {
      await assert.rejects(api.resources.documents.post({ data: { title: 'Document' }, format: 'plain' }), actual => assertWriteFailure(actual, { outcome: 'rolledBack' }) && actual.cause.cause === error)
      assert.equal((await api.resources.documents.query()).data.length, 0)
    } finally { detector.parse = originalParse }
  })

  it('merges uploaded files and text fields into the canonical plain-format input', async () => {
    detectorState.payload = { fields: { title: 'Parsed title' }, files: { attachment: createTestFile() } }
    const result = await api.resources.documents.post({ data: {}, format: 'plain' })
    assert.equal(result.title, 'Parsed title')
    assert.equal(result.attachment, '/uploads/upload.png')
    assert.equal((await api.resources.documents.get({ id: result.id })).data.attributes.attachment, result.attachment)
  })

  it('preserves unknown prototype-like attributes for validation in both formats', async () => {
    for (const format of ['plain', 'jsonapi']) {
      for (const name of ['__proto__', 'constructor', 'toString']) {
        const attributes = { title: 'Rejected', [name]: 'unknown' }
        const inputRecord = format === 'plain' ? attributes : { data: { type: 'documents', attributes } }
        await assert.rejects(api.resources.documents.post({ [format === 'plain' ? 'data' : 'document']: inputRecord, format }), { code: 'REST_API_VALIDATION' })
        assert.equal((await api.resources.documents.query()).data.length, 0)
      }
    }
  })

  it('preserves typed upload errors and still cleans temporary files', async () => {
    const originalUpload = storage.upload
    const error = new RestApiResourceError('Upload forbidden', { subtype: 'forbidden' })
    let cleanupCalls = 0
    detectorState.payload = {
      fields: { title: 'Upload' },
      files: { attachment: createTestFile({ cleanup: async () => { cleanupCalls++ } }) }
    }
    storage.upload = async () => { throw error }
    try {
      await assert.rejects(api.resources.documents.post({
        document: { data: { type: 'documents', attributes: {} } }, format: 'jsonapi'
      }), actual => assertWriteFailure(actual, { cause: error, outcome: 'rolledBack' }))
      assert.equal(cleanupCalls, 1)
      assert.equal((await api.resources.documents.query({ format: 'jsonapi' })).data.length, 0)
    } finally {
      storage.upload = originalUpload
    }
  })
})

describe('File field settings', () => {
  const settingsKnex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
  const wildcardState = { payload: null }
  const wildcardStorage = createTrackingStorage()
  let wildcardApi

  before(async () => {
    wildcardApi = await createFileUploadApi(settingsKnex, {
      apiName: 'file-wildcard-api',
      tableName: 'file_wildcard_documents',
      tablePrefix: 'file_wildcard',
      detectorState: wildcardState,
      storage: wildcardStorage,
      fileAccepts: ['image/*'],
      fileMaxSize: 1024
    })
  })

  after(async () => {
    await settingsKnex.destroy()
  })

  for (const [index, maxSize] of ['10 megabytes', '5tb', -1, Infinity, {}].entries()) {
    it(`refuses a file field with maxSize ${String(maxSize)} when the resource is added`, async () => {
      await assert.rejects(createFileUploadApi(settingsKnex, {
        apiName: 'file-bad-size-api',
        tableName: `file_bad_size_documents_${index}`,
        tablePrefix: `file_bad_size_${index}`,
        storage: createTrackingStorage(),
        fileMaxSize: maxSize
      }), { message: /maxSize of file field 'attachment' in resource 'documents'/ })
    })
  }

  for (const [index, accepts] of ['image/png', [42]].entries()) {
    it(`refuses a file field with accepts ${JSON.stringify(accepts)} when the resource is added`, async () => {
      await assert.rejects(createFileUploadApi(settingsKnex, {
        apiName: 'file-bad-accepts-api',
        tableName: `file_bad_accepts_documents_${index}`,
        tablePrefix: `file_bad_accepts_${index}`,
        storage: createTrackingStorage(),
        fileAccepts: accepts
      }), { message: /accepts of file field 'attachment' in resource 'documents'/ })
    })
  }

  // json-rest-schema applies these to string fields only.
  for (const [index, [option, value]] of [['maxLength', 40], ['minLength', 1], ['pattern', /^\/uploads\//]].entries()) {
    it(`refuses a file field with ${option} when the resource is added`, async () => {
      await assert.rejects(createFileUploadApi(settingsKnex, {
        apiName: 'file-string-rule-api',
        tableName: `file_string_rule_documents_${index}`,
        tablePrefix: `file_string_rule_${index}`,
        storage: createTrackingStorage(),
        fileRules: { attachment: { [option]: value } }
      }), { message: new RegExp(`File field 'attachment' in resource 'documents' cannot declare ${option}`) })
    })
  }

  it('registers a file field with rules that apply to its stored URL', async () => {
    const api = await createFileUploadApi(settingsKnex, {
      apiName: 'file-url-rule-api',
      tableName: 'file_url_rule_documents',
      tablePrefix: 'file_url_rule',
      storage: createTrackingStorage(),
      fileRules: { attachment: { enum: ['/uploads/photo.png'], length: 100, validator: () => undefined } }
    })
    assert.ok(api.resources.documents)
  })

  const uploadTo = async (target, state, file) => {
    state.payload = { fields: { title: 'Upload' }, files: { attachment: file } }
    try {
      return await target.resources.documents.post({ document: { data: { type: 'documents', attributes: {} } }, format: 'jsonapi' })
    } finally { state.payload = null }
  }

  it('accepts any subtype of an image/* field and refuses a type that only shares its prefix', async () => {
    wildcardStorage.uploaded = []
    const created = await uploadTo(wildcardApi, wildcardState, createTestFile({ filename: 'photo.jpg', mimetype: 'image/jpeg' }))
    assert.equal(created.data.attributes.attachment, '/uploads/photo.jpg')
    assert.deepEqual(wildcardStorage.uploaded, ['/uploads/photo.jpg'])
    await assert.rejects(uploadTo(wildcardApi, wildcardState, createTestFile({ filename: 'odd.png', mimetype: 'imagex/png' })), error => {
      refusedAt('data.attributes.attachment', { rule: 'file_type', message: /^Invalid file type for field 'attachment'$/ })(error)
      assert.deepEqual(refusalOf(error, RestApiValidationError).details.violations.map(violation => violation.message), ['Expected image/*, got imagex/png'])
      return true
    })
    assert.deepEqual(wildcardStorage.uploaded, ['/uploads/photo.jpg'])
  })

  it('refuses an SVG from an image/* field, and takes it only where the field lists image/svg+xml', async () => {
    const svg = () => createTestFile({ filename: 'drawing.svg', mimetype: 'image/svg+xml' })
    wildcardStorage.uploaded = []
    await assert.rejects(uploadTo(wildcardApi, wildcardState, svg()), error => {
      refusedAt('data.attributes.attachment', { rule: 'file_type', message: /^Invalid file type for field 'attachment'$/ })(error)
      assert.deepEqual(refusalOf(error, RestApiValidationError).details.violations.map(violation => violation.message), ['Expected image/*, got image/svg+xml: an SVG is accepted only by a field that lists image/svg+xml'])
      return true
    })
    // A detector's own spelling of the type is no way around it.
    await assert.rejects(uploadTo(wildcardApi, wildcardState, { ...svg(), mimetype: 'image/SVG+XML; charset=utf-8' }), refusedAt('data.attributes.attachment', { rule: 'file_type' }))
    assert.deepEqual(wildcardStorage.uploaded, [])
    const state = { payload: null }
    const storage = createTrackingStorage()
    const listed = await createFileUploadApi(settingsKnex, {
      apiName: 'file-svg-listed-api',
      tableName: 'file_svg_listed_documents',
      tablePrefix: 'file_svg_listed',
      detectorState: state,
      storage,
      fileAccepts: ['image/*', 'image/svg+xml']
    })
    const created = await uploadTo(listed, state, svg())
    assert.equal(created.data.attributes.attachment, '/uploads/drawing.svg')
    assert.deepEqual(storage.uploaded, ['/uploads/drawing.svg'])
  })

  it('refuses a file over a numeric maxSize with the limit and the size it got, both in bytes', async () => {
    await assert.rejects(uploadTo(wildcardApi, wildcardState, { ...createTestFile(), size: 2048 }), error => {
      refusedAt('data.attributes.attachment', { rule: 'file_size', message: /^File too large for field 'attachment'$/ })(error)
      assert.deepEqual(refusalOf(error, RestApiValidationError).details.violations.map(violation => violation.message), ['Maximum size is 1.0KB (1024 bytes), got 2.0KB (2048 bytes)'])
      return true
    })
  })

  it('refuses an upload to a file field that has no storage as a field that takes no uploads, storing nothing', async () => {
    const state = { payload: null }
    const unstored = await createFileUploadApi(settingsKnex, {
      apiName: 'file-unstored-api',
      tableName: 'file_unstored_documents',
      tablePrefix: 'file_unstored',
      detectorState: state,
      fieldStorage: null
    })
    await assert.rejects(uploadTo(unstored, state, createTestFile()), error => {
      refusedAt('data.attributes.attachment', { rule: 'file_upload', message: /^File field 'attachment' takes no uploads$/ })(error)
      assert.deepEqual(refusalOf(error, RestApiValidationError).details.violations.map(violation => violation.message),
        ["File field 'attachment' takes no uploads: send its URL as a string in a JSON:API document"])
      return true
    })
    // Its URL, written as JSON, is stored as before.
    const linked = await unstored.resources.documents.post({ document: { data: { type: 'documents', attributes: { title: 'Linked', attachment: '/uploads/kept.png' } } }, format: 'jsonapi' })
    assert.equal(linked.data.attributes.attachment, '/uploads/kept.png')
    assert.equal((await unstored.resources.documents.query()).data.length, 1)
  })

  for (const [index, [method, value, got]] of [['upload', 'local', 'string'], ['delete', true, 'boolean'], ['upload', null, 'null']].entries()) {
    it(`refuses a file field whose storage ${method} is ${got} when the resource is added`, async () => {
      await assert.rejects(createFileUploadApi(settingsKnex, {
        apiName: 'file-bad-storage-api',
        tableName: `file_bad_storage_documents_${index}`,
        tablePrefix: `file_bad_storage_${index}`,
        storage: { ...createTrackingStorage(), [method]: value }
      }), { message: `${method} of the storage of file field 'attachment' in resource 'documents' must be a function, got ${got}: storage is an adapter with upload(file) and, for rollback cleanup, delete(url), such as new LocalStorage({ directory: './uploads' }).` })
    })
  }

  it("answers a storage adapter's validation refusal that names no violation at the file's field, with its own message", async () => {
    const { upload } = wildcardStorage
    const before = (await wildcardApi.resources.documents.query()).data.length
    wildcardStorage.upload = async () => { throw new RestApiValidationError('The bucket is full') }
    try {
      await assert.rejects(uploadTo(wildcardApi, wildcardState, createTestFile({ filename: 'photo.png' })), error => {
        refusedAt('data.attributes.attachment', { rule: 'file_storage', message: /^The storage of field 'attachment' refused the file$/ })(error)
        assert.deepEqual(refusalOf(error, RestApiValidationError).details.violations.map(violation => violation.message), ['The bucket is full'])
        return true
      })
    } finally { wildcardStorage.upload = upload }
    assert.equal((await wildcardApi.resources.documents.query()).data.length, before)
  })

  it('answers a file without a MIME type with a validation error for a typed field', async () => {
    wildcardState.payload = {
      fields: { title: 'No type' },
      files: { attachment: { filename: 'a', size: 1, data: Buffer.from('x') } }
    }
    try {
      await assert.rejects(wildcardApi.resources.documents.post({
        document: { data: { type: 'documents', attributes: {} } }, format: 'jsonapi'
      }), error => {
        assertWriteFailure(error, { type: RestApiValidationError })
        refusedAt('data.attributes.attachment', { rule: 'file_type', message: /^Invalid file type for field 'attachment'$/ })(error)
        assert.deepEqual(refusalOf(error, RestApiValidationError).details.violations.map(violation => violation.message), ['Expected image/*, got no type'])
        return true
      })
    } finally {
      wildcardState.payload = null
    }
  })
})

describe('File handling for a storage adapter that accepts streams', () => {
  const streamKnex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
  const state = { payload: null }
  let streamApi, directory, failUpload
  const received = []
  const streams = []
  const streamingStorage = {
    acceptsStream: true,
    async upload (file) {
      streams.push(file.stream)
      if (failUpload) throw new Error('Storage unavailable')
      const chunks = []
      for await (const chunk of file.stream) chunks.push(chunk)
      received.push({ keys: Object.keys(file).sort(), filename: file.filename, size: file.size, isStream: file.stream instanceof Readable, bytes: Buffer.concat(chunks).toString() })
      return `/streamed/${file.filename}`
    },
    async delete () {}
  }
  const post = async file => {
    state.payload = { fields: { title: 'Upload' }, files: { attachment: file } }
    try {
      return await streamApi.resources.documents.post({ document: { data: { type: 'documents', attributes: {} } }, format: 'jsonapi' })
    } finally { state.payload = null }
  }

  before(async () => {
    directory = await mkdtemp(join(tmpdir(), 'file-handling-stream-'))
    streamApi = await createFileUploadApi(streamKnex, {
      apiName: 'file-stream-api',
      tableName: 'file_stream_documents',
      tablePrefix: 'file_stream',
      detectorState: state,
      storage: streamingStorage
    })
  })
  beforeEach(() => {
    failUpload = false
    received.length = streams.length = 0
  })
  after(async () => {
    try { await streamKnex.destroy() } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it("hands a detector's Buffer to the adapter as a stream, without the Buffer", async () => {
    const created = await post({ ...createTestFile({ filename: 'memory.png' }), data: Buffer.from('in memory'), size: 9 })
    assert.equal(created.data.attributes.attachment, '/streamed/memory.png')
    assert.deepEqual(received, [{ keys: ['filename', 'mimetype', 'size', 'stream'], filename: 'memory.png', size: 9, isStream: true, bytes: 'in memory' }])
  })

  it("hands a detector's temporary file to the adapter as a stream, then runs the file's cleanup", async () => {
    const filepath = join(directory, 'spooled')
    await writeFile(filepath, 'from disk')
    let cleaned = 0
    const created = await post({ filename: 'disk.png', mimetype: 'image/png', size: 9, filepath, cleanup: async () => { cleaned++; await rm(filepath, { force: true }) } })
    assert.equal(created.data.attributes.attachment, '/streamed/disk.png')
    assert.deepEqual(received, [{ keys: ['filename', 'mimetype', 'size', 'stream'], filename: 'disk.png', size: 9, isStream: true, bytes: 'from disk' }])
    assert.equal(cleaned, 1)
    assert.equal(streams[0].destroyed, true)
  })

  it('closes the stream an upload refused without reading it, and still runs the cleanup', async () => {
    const filepath = join(directory, 'unread')
    await writeFile(filepath, 'never read')
    let cleaned = 0
    failUpload = true
    const rows = (await streamApi.resources.documents.query()).data.length
    await assert.rejects(post({ filename: 'unread.png', mimetype: 'image/png', size: 10, filepath, cleanup: async () => { cleaned++; await rm(filepath, { force: true }) } }),
      error => causesOf(error).some(cause => cause.message === 'Storage unavailable'))
    assert.equal(streams.length, 1)
    assert.equal(streams[0].destroyed, true)
    assert.equal(cleaned, 1)
    assert.equal((await streamApi.resources.documents.query()).data.length, rows)
  })

  for (const [index, acceptsStream] of ['yes', 1, null].entries()) {
    it(`refuses a file field whose storage declares acceptsStream ${JSON.stringify(acceptsStream)} when the resource is added`, async () => {
      await assert.rejects(createFileUploadApi(streamKnex, {
        apiName: 'file-bad-stream-flag-api',
        tableName: `file_bad_stream_flag_documents_${index}`,
        tablePrefix: `file_bad_stream_flag_${index}`,
        storage: { acceptsStream, upload: () => '/x', delete: () => {} }
      }), { message: /acceptsStream of the storage of file field 'attachment' in resource 'documents' must be true or false/ })
    })
  }
})
