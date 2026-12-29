import { before, beforeEach, after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import request from 'supertest'
import { createBusboyDetector } from '../plugins/core/connectors/lib/busboy-detector.js'
import { createFormidableDetector, formidableFileSystem } from '../plugins/core/connectors/lib/formidable-detector.js'
import { fileFieldByteLimits, fileFieldStreams, multipartLimits } from '../plugins/core/connectors/lib/multipart-helpers.js'
import { multipartBody, waitForPartialUpload } from './helpers/multipart.js'

for (const parser of ['busboy', 'formidable']) {
  describe(`Real ${parser} multipart detector`, () => {
    let server, directory, options, result, error, started, finished, fieldParams
    const makeDetector = () => createDetector({ ...options, uploadDir: directory })
    const createDetector = parser === 'busboy' ? createBusboyDetector : createFormidableDetector
    const send = async (parts, raw) => {
      const { body, contentType } = raw || multipartBody(parts)
      return request(server).post('/').set('Content-Type', contentType).send(body).timeout({ response: 3000, deadline: 5000 })
    }
    const file = (name = 'attachment', data = Buffer.from([0, 255, 1, 2])) => ({ name, data, filename: 'photo.png', mimetype: 'image/png' })
    before(async () => {
      directory = await mkdtemp(path.join(tmpdir(), 'library-detector-'))
      await writeFile(path.join(directory, 'unrelated'), 'keep')
      server = createServer(async (req, res) => {
        try {
          const parsing = makeDetector().parse({ _httpReq: req, ...fieldParams })
          started.resolve()
          result = await parsing
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result))
        } catch (caught) {
          error = caught
          res.writeHead(caught.statusCode || 500).end(caught.message)
        } finally { finished.resolve() }
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
    })
    beforeEach(() => {
      result = error = undefined
      options = {}
      fieldParams = {}
      started = Promise.withResolvers()
      finished = Promise.withResolvers()
    })
    after(async () => {
      server?.closeAllConnections()
      await new Promise(resolve => server?.close(resolve))
      await rm(directory, { recursive: true, force: true })
    })

    it('uses complete media-type detection', () => {
      const detector = makeDetector()
      assert.equal(detector.detect({ _httpReq: { headers: { 'content-type': 'Multipart/Form-Data; boundary=test' } } }), true)
      assert.equal(detector.detect({ _httpReq: { headers: { 'content-type': 'text/plain; note="multipart/form-data"' } } }), false)
    })

    it('parses binary contents, filename, MIME type and fields without leaving temp files', async () => {
      assert.equal((await send([{ name: 'title', data: 'Photo' }, file()])).status, 200, error?.stack)
      assert.deepEqual(result.fields, { title: 'Photo' })
      assert.equal(result.files.attachment.filename, 'photo.png')
      assert.equal(result.files.attachment.mimetype, 'image/png')
      assert.equal(result.files.attachment.size, 4)
      assert.deepEqual(result.files.attachment.data, file().data)
      assert.deepEqual(await readdir(directory), ['unrelated'])
    })

    it('preserves UTF-8 filenames, empty files and repeated text fields', async () => {
      assert.equal((await send([
        { name: 'tags[]', data: 'one' }, { name: 'tags[]', data: 'two' },
        { name: 'title', data: 'first' }, { name: 'title', data: 'second' },
        { ...file(), filename: 'café.png', data: Buffer.alloc(0) }
      ])).status, 200, error?.stack)
      assert.deepEqual(result.fields, { tags: ['one', 'two'], title: ['first', 'second'] })
      assert.equal(result.files.attachment.filename, 'café.png')
      assert.equal(result.files.attachment.size, 0)
      assert.deepEqual(await readdir(directory), ['unrelated'])
    })

    it('preserves prototype-like names as ordinary own properties', async () => {
      assert.equal((await send([{ name: '__proto__', data: 'value' }, { name: 'constructor', data: 'name' }])).status, 200, error?.stack)
      assert.equal(Object.getPrototypeOf(result.fields), Object.prototype)
      assert.equal(Object.getOwnPropertyDescriptor(result.fields, '__proto__')?.value, 'value')
      assert.equal(result.fields.constructor, 'name')
    })

    it('keeps simultaneous uploads independent and preserves unrelated files', async () => {
      const responses = await Promise.all(['first', 'second'].map(data => send([{ name: 'title', data }, file('attachment', Buffer.from(data))])))
      for (const [index, value] of ['first', 'second'].entries()) {
        assert.equal(responses[index].status, 200)
        assert.equal(responses[index].body.fields.title, value)
        assert.deepEqual(responses[index].body.files.attachment.data.data, [...Buffer.from(value)])
      }
      assert.deepEqual(await readdir(directory), ['unrelated'])
    })

    it('spools a file whose storage takes streams to a temporary file, which its cleanup removes', async () => {
      const bytes = Buffer.from([0, 255, 1, 2])
      fieldParams = { [fileFieldStreams]: new Set(['attachment']) }
      assert.equal((await send([{ name: 'title', data: 'Photo' }, file('attachment', bytes), file('other', Buffer.from('kept'))])).status, 200, error?.stack)
      const { attachment, other } = result.files
      assert.deepEqual([attachment.filename, attachment.mimetype, attachment.size, attachment.data], ['photo.png', 'image/png', 4, undefined])
      assert.equal(path.dirname(path.dirname(attachment.filepath)), directory)
      assert.deepEqual(await readFile(attachment.filepath), bytes)
      // A field whose storage does not take streams is buffered as before.
      assert.deepEqual([other.data, other.filepath, other.size], [Buffer.from('kept'), undefined, 4])
      await attachment.cleanup()
      await other.cleanup?.()
      assert.deepEqual(await readdir(directory), ['unrelated'])
      await attachment.cleanup()
    })

    it("keeps no temporary file of a streamed file past its field's maxSize, and reports its whole size", async () => {
      fieldParams = { [fileFieldStreams]: new Set(['attachment']), [fileFieldByteLimits]: new Map([['attachment', 2]]) }
      assert.equal((await send([file('attachment', Buffer.alloc(4096, 1))])).status, 200, error?.stack)
      assert.deepEqual([result.files.attachment.size, result.files.attachment.filepath, result.files.attachment.data?.length], [4096, undefined, 0])
      await result.files.attachment.cleanup?.()
      assert.deepEqual(await readdir(directory), ['unrelated'])
    })

    it('removes the temporary file of a streamed file when a limit refuses the request', async () => {
      options = parser === 'busboy' ? { limits: { fileSize: 8 } } : { maxFileSize: 8 }
      fieldParams = { [fileFieldStreams]: new Set(['attachment']) }
      assert.equal((await send([file('attachment', Buffer.alloc(8))])).status, 200, error?.stack)
      await result.files.attachment.cleanup()
      result = undefined
      assert.equal((await send([file('attachment', Buffer.alloc(9))])).status, 413)
      assert.equal(result, undefined)
      for (const parts of [[file(), file()], [file(), { name: '', data: 'x' }]]) {
        assert.equal((await send(parts)).status, 400)
        assert.equal(result, undefined)
      }
      assert.deepEqual(await readdir(directory), ['unrelated'])
    })

    it('rejects a text part without a name', async () => {
      assert.equal((await send([{ name: '', data: 'x' }])).status, 400)
      assert.equal(error.code, 'REST_API_PAYLOAD')
      assert.equal(error.message, 'Multipart fields must have a name')
      assert.equal(result, undefined)
    })

    it('rejects repeated file fields without keeping a first or last file', async () => {
      assert.equal((await send([file(), file()])).status, 400)
      assert.equal(error.code, 'REST_API_PAYLOAD')
      assert.equal(result, undefined)
      assert.deepEqual(await readdir(directory), ['unrelated'])
    })

    it('accepts the exact file-size limit and rejects one byte over', async () => {
      options = parser === 'busboy' ? { limits: { fileSize: 8 } } : { maxFileSize: 8 }
      assert.equal((await send([file('attachment', Buffer.alloc(8))])).status, 200, error?.stack)
      result = undefined
      assert.equal((await send([file('attachment', Buffer.alloc(9))])).status, 413)
      assert.equal(result, undefined)
      assert.deepEqual(await readdir(directory), ['unrelated'])
    })

    it('rejects oversized text fields and extra files or fields', async () => {
      options = parser === 'busboy' ? { limits: { fieldSize: 8 } } : { maxFieldsSize: 8 }
      assert.equal((await send([{ name: 'title', data: '12345678' }])).status, 200)
      // Either parser's refusal reads the same, naming the limit, and points at a part only when one part is over it.
      for (const [busboy, formidable, parts, message, pointer] of [
        [{ limits: { fieldSize: 8 } }, { maxFieldsSize: 8 }, [{ name: 'title', data: '123456789' }], "Text field 'title' is longer than the 8-byte limit", '/data/attributes/title'],
        [{ limits: { fields: 1 } }, { maxFields: 1 }, [{ name: 'a', data: 'one' }, { name: 'b', data: 'two' }], 'A multipart request may carry at most 1 text field'],
        [{ limits: { files: 1 } }, { maxFiles: 1 }, [file('one'), file('two')], 'A multipart request may carry at most 1 file']
      ]) {
        options = parser === 'busboy' ? busboy : formidable
        assert.equal((await send(parts)).status, 413, error?.stack)
        assert.deepEqual([error.code, error.message, error.path], ['REST_API_PAYLOAD', message, pointer])
        assert.deepEqual(await readdir(directory), ['unrelated'])
      }
      if (parser === 'busboy') {
        options = { limits: { parts: 1 } }
        assert.equal((await send([file()])).status, 200)
        assert.equal((await send([file(), { name: 'title', data: 'extra' }])).status, 413)
        assert.equal(error.message, 'A multipart request may carry at most 1 part')
      }
    })

    it('refuses a text field one byte over the default per-field limit, with room left in the total', async () => {
      const limit = multipartLimits.fieldSize
      assert.equal((await send([{ name: 'title', data: 'x'.repeat(limit) }, { name: 'note', data: 'y'.repeat(limit) }])).status, 200, error?.stack)
      assert.deepEqual([result.fields.title.length, result.fields.note.length], [limit, limit])
      result = undefined
      assert.equal((await send([{ name: 'note', data: 'y' }, { name: 'title', data: 'x'.repeat(limit + 1) }])).status, 413)
      assert.equal(error.code, 'REST_API_PAYLOAD')
      assert.equal(error.message, "Text field 'title' is longer than the 65536-byte limit")
      assert.equal(error.path, '/data/attributes/title')
      assert.equal(result, undefined)
      assert.deepEqual(await readdir(directory), ['unrelated'])
    })

    // Busboy reads any number of fields and bytes when not told otherwise; the library's defaults stop them.
    describe('with the default limits', () => {
      const fields = count => Array.from({ length: count }, (_, index) => ({ name: `field${index}`, data: 'x' }))
      const refused = async (parts, message, pointer) => {
        const response = await send(parts)
        assert.equal(response.status, 413, error?.stack ?? `answered ${response.status}`)
        assert.equal(error.code, 'REST_API_PAYLOAD')
        // The same words from either parser, never its option or event names.
        assert.equal(error.message, message)
        assert.equal(error.path, pointer)
        assert.equal(result, undefined)
        assert.deepEqual(await readdir(directory), ['unrelated'])
      }

      it('accepts 100 text fields and refuses 101', async () => {
        assert.equal((await send(fields(100))).status, 200, error?.stack)
        assert.equal(Object.keys(result.fields).length, 100)
        result = undefined
        await refused(fields(101), 'A multipart request may carry at most 100 text fields')
      })

      it('accepts a 10 MiB file and refuses one byte more', async () => {
        assert.equal((await send([file('attachment', Buffer.alloc(10 * 1024 * 1024))])).status, 200, error?.stack)
        assert.equal(result.files.attachment.size, 10 * 1024 * 1024)
        result = undefined
        await refused([file('attachment', Buffer.alloc(10 * 1024 * 1024 + 1))], "File 'attachment' is larger than the 10485760-byte upload limit", '/data/attributes/attachment')
      })

      if (parser === 'busboy') {
        it('accepts 110 parts and refuses 111, whatever the field and file limits allow', async () => {
          options = { limits: { fields: 1000, files: 1000 } }
          assert.equal((await send(fields(110))).status, 200, error?.stack)
          result = undefined
          await refused(fields(111), 'A multipart request may carry at most 110 parts')
        })
      }
    })

    it('rejects missing boundaries and truncated multipart bodies, in the same words for either parser', async () => {
      const raw = multipartBody([file()])
      for (const [malformed, message] of [
        [{ body: raw.body, contentType: 'multipart/form-data' }, 'Invalid multipart Content-Type: multipart/form-data needs a boundary parameter'],
        [{ ...raw, body: raw.body.subarray(0, raw.body.length - 12) }, 'Malformed multipart body: it is cut short or not valid multipart/form-data']
      ]) {
        assert.equal((await send(null, malformed)).status, 400, error?.stack)
        assert.deepEqual([error.code, error.message], ['REST_API_PAYLOAD', message])
        assert.deepEqual(await readdir(directory), ['unrelated'])
      }
    })

    it('tells files from text fields, and gives a file its type and name, as the other parser does', async () => {
      const boundary = 'library-test-boundary'
      const part = (disposition, type, data) => `--${boundary}\r\nContent-Disposition: form-data; ${disposition}\r\n${type ? `Content-Type: ${type}\r\n` : ''}\r\n${data}\r\n`
      const body = Buffer.from([
        // A named file without a type is text/plain (RFC 7578).
        part('name="untyped"; filename="a.bin"', '', 'u'),
        // A type is the lower-case media type without its parameters.
        part('name="typed"; filename="b.png"', 'Image/PNG; charset=binary', 'pp'),
        // A browser's empty file input (no file name, application/octet-stream, no bytes) chose no file: it is left out.
        part('name="empty"; filename=""', 'application/octet-stream', ''),
        // A file part without a file name but with bytes is kept, named ''.
        part('name="unnamed"', 'application/octet-stream', 'b'),
        // A part with a type but no file name is a text field.
        part('name="note"', 'text/plain', 'hello'),
        `--${boundary}--\r\n`
      ].join(''))
      assert.equal((await send(null, { body, contentType: `multipart/form-data; boundary=${boundary}` })).status, 200, error?.stack)
      assert.deepEqual(result.fields, { note: 'hello' })
      assert.deepEqual(Object.fromEntries(Object.entries(result.files).map(([name, { filename, mimetype, size }]) => [name, { filename, mimetype, size }])), {
        untyped: { filename: 'a.bin', mimetype: 'text/plain', size: 1 },
        typed: { filename: 'b.png', mimetype: 'image/png', size: 2 },
        unnamed: { filename: '', mimetype: 'application/octet-stream', size: 1 }
      })
      assert.deepEqual(await readdir(directory), ['unrelated'])
    })

    it('leaves out an empty file input for a field whose storage takes streams, keeping no temporary file', async () => {
      fieldParams = { [fileFieldStreams]: new Set(['empty']) }
      const { body, contentType } = multipartBody([{ name: 'title', data: 'Kept' }, { name: 'empty', filename: '', data: Buffer.alloc(0) }])
      assert.equal((await send(null, { body, contentType })).status, 200, error?.stack)
      assert.deepEqual([result.fields, result.files], [{ title: 'Kept' }, {}])
      assert.deepEqual(await readdir(directory), ['unrelated'])
    })

    if (parser === 'formidable') {
      it('reports a temp-directory removal that fails, alone or beside the parse failure', async () => {
        const refused = Object.assign(new Error('removal refused'), { code: 'EBUSY' })
        const removals = []
        // The real file system, except that removing the request's directory fails.
        options = { [formidableFileSystem]: { mkdir, mkdtemp, readFile, rm: async target => { removals.push(target); throw refused } } }
        try {
          assert.equal((await send([{ name: 'title', data: 'Kept' }])).status, 500)
          assert.equal(error, refused)
          assert.equal(result, undefined)
          assert.equal((await send([{ name: '', data: 'x' }])).status, 400)
          assert.equal(error.message, 'Multipart fields must have a name')
          assert.equal(error.cleanupError, refused)
          assert.equal(removals.length, 2)
          assert.ok(removals.every(target => path.dirname(target) === directory && path.basename(target).startsWith('json-rest-upload-')), JSON.stringify(removals))
        } finally {
          for (const target of removals) await rm(target, { recursive: true, force: true })
        }
        assert.deepEqual(await readdir(directory), ['unrelated'])
      })
    }

    for (const streamed of [false, true]) {
      it(`settles an aborted real HTTP upload and removes partial temp files${streamed ? ', spooling it for a streaming adapter' : ''}`, { timeout: 5000 }, async () => {
        if (streamed) fieldParams = { [fileFieldStreams]: new Set(['attachment']) }
        const controller = new AbortController()
        const partialWritten = parser === 'formidable' || streamed
          ? waitForPartialUpload(directory, AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]))
          : Promise.resolve()
        const raw = multipartBody([file('attachment', Buffer.alloc(128))])
        const req = httpRequest({ method: 'POST', hostname: '127.0.0.1', port: server.address().port, headers: { 'content-type': raw.contentType, 'content-length': raw.body.length } })
        req.on('error', () => {})
        try {
          req.write(raw.body.subarray(0, raw.body.length - 30))
          await started.promise
          await partialWritten
          req.destroy()
          await finished.promise
          assert.equal(error?.code, 'REST_API_PAYLOAD')
          assert.deepEqual(await readdir(directory), ['unrelated'])
        } finally { controller.abort(); req.destroy() }
      })
    }
  })
}

it('observes partial upload bytes that exist before the cancellation wait starts', { timeout: 2000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'library-partial-wait-'))
  try {
    const upload = await mkdtemp(path.join(directory, 'json-rest-upload-'))
    await writeFile(path.join(upload, 'partial'), Buffer.from([0, 1]))
    await waitForPartialUpload(directory, AbortSignal.timeout(1000))
  } finally { await rm(directory, { recursive: true, force: true }) }
})
