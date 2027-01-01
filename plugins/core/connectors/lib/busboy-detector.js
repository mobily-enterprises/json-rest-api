import { createWriteStream, promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { throwMissingPackage } from '../../../../lib/missing-package.js'
import { RestApiPayloadError } from '../../../../lib/rest-api-errors.js'
import { isMultipartContentType } from './transport-http-helpers.js'
import {
  addMultipartField, discardRefusedBody, fileFieldByteLimits, fileFieldStreams, isUnchosenFile, malformedMultipartError, multipartBoundaryError, multipartLimitError,
  multipartLimits, repeatedFileError
} from './multipart-helpers.js'

let busboyFactory
try { busboyFactory = (await import('busboy')).default } catch (error) {
  throwMissingPackage('busboy', 'express', "Busboy parses multipart uploads (fileParser: 'busboy').", error)
}

/**
 * Parse a streamed multipart request into text fields and files: buffered, or, for a field whose storage
 * takes streams, written to a temporary file of its own beneath `uploadDir`.
 */
export function createBusboyDetector (options = {}) {
  const { uploadDir, ...parserOptions } = options
  const spoolDirectory = path.resolve(uploadDir || tmpdir())
  const limits = { ...multipartLimits, ...parserOptions.limits }
  return {
    name: 'busboy-multipart',
    detect: params => isMultipartContentType((params._httpReq || params._expressReq)?.headers?.['content-type']),
    parse: async (params) => {
      const req = params._httpReq || params._expressReq
      if (!req?.pipe || req.aborted) throw new RestApiPayloadError('Multipart request is unavailable or aborted')
      return new Promise((resolve, reject) => {
        let parser
        const fields = new Map()
        const files = new Map()
        const fileNames = new Set()
        const spools = []
        let failure, spoolRoot
        const cleanup = () => {
          req.removeListener('aborted', onAborted)
          req.removeListener('error', onError)
        }
        const fail = error => {
          if (failure) return
          failure = error
          fields.clear()
          files.clear()
          req.unpipe(parser)
          discardRefusedBody(req, params._expressRes)
          cleanup()
          // A limit event can run inside Busboy's current write; destroy afterwards.
          queueMicrotask(() => parser?.destroy())
          removeSpools().then(cleanupError => {
            if (cleanupError) error.cleanupError = cleanupError
            reject(error)
          })
        }
        // A refused request's temporary files are removed before the refusal is answered.
        const removeSpools = async () => {
          let cleanupError
          for (const spool of spools) {
            spool.counter.destroy()
            spool.writer?.destroy()
            let directory
            try { directory = await spool.directory } catch { continue }
            await spool.closed
            try { await fs.rm(directory, { recursive: true, force: true }) } catch (error) { cleanupError ??= error }
          }
          return cleanupError
        }
        // Counts the part's bytes, refuses it past the parser limit, and drops them past its field's maxSize.
        const spoolFile = (name, stream, fieldLimit, info) => {
          const spool = { size: 0 }
          spool.counter = new Transform({
            transform (chunk, encoding, done) {
              spool.size += chunk.length
              if (spool.size > limits.fileSize) return done(limitError('fileSize', name))
              if (spool.size > fieldLimit) spool.over = true
              done(null, spool.over ? undefined : chunk)
            }
          })
          spool.directory = (spoolRoot ||= fs.mkdir(spoolDirectory, { recursive: true }))
            .then(() => fs.mkdtemp(path.join(spoolDirectory, 'json-rest-upload-')))
          spool.written = spool.directory.then(directory => {
            // Refused while its directory was being made: nothing is written.
            if (failure) {
              stream.resume()
              return
            }
            spool.filepath = path.join(directory, 'upload')
            spool.writer = createWriteStream(spool.filepath, { flags: 'wx' })
            spool.closed = new Promise(resolve => spool.writer.once('close', resolve))
            return pipeline(stream, spool.counter, spool.writer)
          })
          spool.ready = spool.written.then(async () => {
            await spool.closed
            if (failure) return
            const directory = await spool.directory
            const remove = () => fs.rm(directory, { recursive: true, force: true })
            const file = { ...info, size: spool.size }
            const unchosen = isUnchosenFile(info.filename, spool.size)
            // A file past its field's maxSize is refused after parsing; only its size is kept.
            if (spool.over || unchosen) await remove()
            if (unchosen) return
            files.set(name, spool.over ? { ...file, data: Buffer.alloc(0) } : { ...file, filepath: spool.filepath, cleanup: remove })
          }).catch(fail)
          spools.push(spool)
        }
        const onError = cause => fail(cause?.code === 'REST_API_PAYLOAD' ? cause : malformedMultipartError(cause))
        const onAborted = () => fail(new RestApiPayloadError('Multipart request aborted'))
        // Busboy's default for the field-name limit.
        const limitError = (kind, name) => multipartLimitError(kind, { limit: kind === 'fieldNameSize' ? limits.fieldNameSize ?? 100 : limits[kind], name })
        try {
          parser = busboyFactory({
            defParamCharset: 'utf8',
            ...parserOptions,
            headers: req.headers,
            // Busboy reports truncation when a limit is reached, including exact size.
            limits: { ...limits, fileSize: limits.fileSize + 1, fieldSize: limits.fieldSize + 1, parts: limits.parts + 1 }
          })
        } catch (cause) { reject(multipartBoundaryError(cause)); return }
        req.once('aborted', onAborted)
        req.once('error', onError)
        parser.on('field', (name, value, info) => {
          if (failure) return
          if (info.nameTruncated) return fail(limitError('fieldNameSize'))
          if (info.valueTruncated || Buffer.byteLength(value) > limits.fieldSize) return fail(limitError('fieldSize', name))
          try { addMultipartField(fields, name, value) } catch (error) { fail(error) }
        })
        parser.on('file', (name, stream, { filename, encoding, mimeType }) => {
          stream.on('error', onError)
          if (failure) { stream.resume(); return }
          if (fileNames.has(name)) {
            stream.resume()
            fail(repeatedFileError(name))
            return
          }
          fileNames.add(name)
          const fieldLimit = params[fileFieldByteLimits]?.get(name)
          stream.on('limit', () => fail(limitError('fileSize', name)))
          // A file part without a file name has the name '', as Formidable gives it.
          filename ??= ''
          if (params[fileFieldStreams]?.has(name)) {
            spoolFile(name, stream, fieldLimit, { filename, encoding, mimetype: mimeType })
            return
          }
          let chunks = []
          let size = 0
          stream.on('data', chunk => {
            if (failure) return
            size += chunk.length
            if (size > limits.fileSize) { fail(limitError('fileSize', name)); return }
            // A file past its field's maxSize is refused after parsing; only its size is still counted.
            if (size > fieldLimit) chunks = undefined
            else chunks?.push(chunk)
          })
          stream.on('end', () => {
            if (!failure && !isUnchosenFile(filename, size)) files.set(name, { filename, encoding, mimetype: mimeType, size, data: chunks ? Buffer.concat(chunks) : Buffer.alloc(0) })
          })
        })
        for (const kind of ['parts', 'files', 'fields']) parser.on(`${kind}Limit`, () => fail(limitError(kind)))
        parser.on('error', onError)
        parser.on('close', () => {
          cleanup()
          if (failure) return
          Promise.all(spools.map(spool => spool.ready)).then(() => {
            if (!failure) resolve({ fields: Object.fromEntries(fields), files: Object.fromEntries(files) })
          })
        })
        req.pipe(parser)
      })
    }
  }
}
