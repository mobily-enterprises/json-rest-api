import { throwMissingPackage } from '../../../../lib/missing-package.js'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { RestApiPayloadError } from '../../../../lib/rest-api-errors.js'
import { isMultipartContentType } from './transport-http-helpers.js'
import {
  addMultipartField, discardRefusedBody, fileFieldByteLimits, fileFieldStreams, isUnchosenFile, malformedMultipartError, multipartBoundaryError, multipartLimitError,
  multipartLimits, repeatedFileError
} from './multipart-helpers.js'

// Formidable's error codes (formidable/src/FormidableError.js) for the refusals worded alike for both parsers.
const FORMIDABLE_LIMITS = { 1006: ['fieldsSize', 'maxFieldsSize'], 1007: ['fields', 'maxFields'], 1009: ['totalFileSize', 'maxTotalFileSize'], 1015: ['files', 'maxFiles'], 1016: ['fileSize', 'maxFileSize'] }
const FORMIDABLE_MALFORMED = 1012
const FORMIDABLE_NO_BOUNDARY = 1013

/** Formidable's refusal of the request in the words Busboy's gets; another of its 400s or 413s keeps its own text. */
function formidableRefusal (error, options, part) {
  const limit = FORMIDABLE_LIMITS[error.code]
  if (limit) return multipartLimitError(limit[0], { limit: options[limit[1]], name: limit[0] === 'fileSize' ? part?.name : undefined, cause: error })
  if (error.code === FORMIDABLE_MALFORMED) return malformedMultipartError(error)
  if (error.code === FORMIDABLE_NO_BOUNDARY) return multipartBoundaryError(error)
  return new RestApiPayloadError(error.message, { statusCode: error.httpCode, cause: error })
}

let formidable
try { formidable = (await import('formidable')).default } catch (error) {
  throwMissingPackage('formidable', 'express', "Formidable parses multipart uploads (fileParser: 'formidable').", error)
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
      let directory, failure, rejectParsing, result, kept, formOptions, currentPart
      const onAborted = () => rejectParsing?.(new RestApiPayloadError('Multipart request aborted'))
      req.once('aborted', onAborted)
      try {
        await fileSystem.mkdir(uploadDir, { recursive: true })
        directory = await fileSystem.mkdtemp(path.join(uploadDir, 'json-rest-upload-'))
        if (req.aborted) throw new RestApiPayloadError('Multipart request aborted')
        formOptions = {
          maxFileSize: multipartLimits.fileSize,
          maxTotalFileSize: multipartLimits.fileSize * multipartLimits.files,
          maxFiles: multipartLimits.files,
          maxFields: multipartLimits.fields,
          maxFieldsSize: multipartLimits.fieldSize * multipartLimits.fields,
          allowEmptyFiles: true,
          minFileSize: 0,
          ...parserOptions,
          uploadDir: directory
        }
        const form = formidable(formOptions)
        const entries = []
        const uploads = []
        // Formidable reads the parts in order, so the part being read is the one a refusal is about.
        form.onPart = part => {
          currentPart = part
          // Files and their types as Busboy reads them: a part with a file name, or of type application/octet-stream,
          // is a file whose type is the lower-case media type without parameters, text/plain when it names none
          // (RFC 7578); any other part is a text field.
          const type = typeof part.mimetype === 'string' ? part.mimetype.split(';')[0].trim().toLowerCase() : ''
          part.mimetype = part.originalFilename || type === 'application/octet-stream' ? type || 'text/plain' : null
          // Counted before Formidable's total, so the part over its own limit is the one named. Formidable checks
          // maxFileSize only once the whole file is read, so a file is refused here as soon as it passes the limit.
          // Failing the form stops Formidable resuming the request after each file write.
          const [kind, limit] = part.mimetype ? ['fileSize', formOptions.maxFileSize] : ['fieldSize', fieldSize]
          let bytes = 0
          part.on('data', chunk => {
            bytes += chunk.length
            if (bytes > limit) form._error(multipartLimitError(kind, { limit, name: part.name }))
          })
          return form._handlePart(part)
        }
        form.on('field', (name, value) => entries.push([name, value]))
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
        const seen = new Set()
        for (const [name, file] of uploads) {
          if (seen.has(name)) throw repeatedFileError(name)
          seen.add(name)
          if (isUnchosenFile(file.originalFilename, file.size)) continue
          const parsed = { filename: file.originalFilename ?? '', mimetype: file.mimetype, size: file.size }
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
        failure = [400, 413].includes(error.httpCode) ? formidableRefusal(error, formOptions, currentPart) : error
      } finally {
        req.removeListener('aborted', onAborted)
        if (failure) discardRefusedBody(req, params._expressRes)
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
