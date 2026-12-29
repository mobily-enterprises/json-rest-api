import { throwMissingPackage } from '../../../../lib/missing-package.js'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { RestApiPayloadError } from '../../../../lib/rest-api-errors.js'
import { isMultipartContentType } from './transport-http-helpers.js'
import { addMultipartField, fileFieldByteLimits, fileFieldStreams, multipartLimits } from './multipart-helpers.js'

let formidable
try { formidable = (await import('formidable')).default } catch {
  throwMissingPackage('formidable', 'express-connector', 'Formidable is required for multipart uploads. Install the optional formidable peer.')
}

// Internal: the file system the detector uses, replaceable only by code that imports this key (tests).
export const formidableFileSystem = Symbol('formidable file system')

/**
 * Buffer completed uploads within their fields' limits, then remove this request's temporary directory. A field
 * whose storage takes streams keeps its temporary file instead; the directory then goes with the files' cleanup().
 */
export function createFormidableDetector (options = {}) {
  const { [formidableFileSystem]: fileSystem = fs, ...parserOptions } = options
  const uploadDir = path.resolve(parserOptions.uploadDir || tmpdir())
  // Formidable limits only the fields' total; each field also gets Busboy's
  // default limit, or the total when one is configured.
  const fieldSize = parserOptions.maxFieldsSize ?? multipartLimits.fieldSize
  return {
    name: 'formidable-multipart',
    detect: params => isMultipartContentType((params._httpReq || params._expressReq)?.headers?.['content-type']),
    parse: async (params) => {
      const req = params._httpReq || params._expressReq
      if (!req?.on || req.aborted) throw new RestApiPayloadError('Multipart request is unavailable or aborted')
      let directory, failure, rejectParsing, result, kept
      const onAborted = () => rejectParsing?.(new RestApiPayloadError('Multipart request aborted'))
      req.once('aborted', onAborted)
      try {
        await fileSystem.mkdir(uploadDir, { recursive: true })
        directory = await fileSystem.mkdtemp(path.join(uploadDir, 'json-rest-upload-'))
        if (req.aborted) throw new RestApiPayloadError('Multipart request aborted')
        const form = formidable({
          maxFileSize: multipartLimits.fileSize,
          maxTotalFileSize: multipartLimits.fileSize * multipartLimits.files,
          maxFiles: multipartLimits.files,
          maxFields: multipartLimits.fields,
          maxFieldsSize: multipartLimits.fieldSize * multipartLimits.fields,
          allowEmptyFiles: true,
          minFileSize: 0,
          ...parserOptions,
          uploadDir: directory
        })
        const entries = []
        const uploads = []
        form.on('field', (name, value) => {
          if (Buffer.byteLength(value) > fieldSize) {
            rejectParsing(new RestApiPayloadError(`Multipart limit exceeded: ${name}`, { path: name, statusCode: 413 }))
            return
          }
          entries.push([name, value])
        })
        form.on('file', (name, file) => uploads.push([name, file]))
        await new Promise((resolve, reject) => {
          rejectParsing = reject
          // Callback mode avoids an unobserved internal promise on early abort.
          form.parse(req, error => error ? reject(error) : resolve()).catch(reject)
        })
        const fields = new Map()
        const files = new Map()
        for (const [name, value] of entries) addMultipartField(fields, name, value)
        const fieldLimits = params[fileFieldByteLimits]
        const streamed = params[fileFieldStreams]
        const cleanup = () => fileSystem.rm(directory, { recursive: true, force: true })
        for (const [name, file] of uploads) {
          if (files.has(name)) throw new RestApiPayloadError(`Multiple files for field '${name}' are not supported`, { path: name })
          const parsed = { filename: file.originalFilename || 'unknown', mimetype: file.mimetype || 'application/octet-stream', size: file.size }
          // A file past its field's maxSize is refused after parsing, so it is not read back.
          if (file.size > fieldLimits?.get(name)) parsed.data = Buffer.alloc(0)
          else if (streamed?.has(name)) {
            kept = true
            Object.assign(parsed, { filepath: file.filepath, cleanup })
          } else parsed.data = await fileSystem.readFile(file.filepath)
          files.set(name, parsed)
        }
        result = { fields: Object.fromEntries(fields), files: Object.fromEntries(files) }
      } catch (error) {
        failure = [400, 413].includes(error.httpCode)
          ? new RestApiPayloadError(error.message, { statusCode: error.httpCode, cause: error })
          : error
      } finally {
        req.removeListener('aborted', onAborted)
        if (failure) req.resume()
        if (directory && (failure || !kept)) {
          try { await fileSystem.rm(directory, { recursive: true, force: true }) } catch (error) {
            if (failure) failure.cleanupError = error
            else failure = error
          }
        }
      }
      if (failure) throw failure
      return result
    }
  }
}
