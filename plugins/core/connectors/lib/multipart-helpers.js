import { RestApiPayloadError } from '../../../../lib/rest-api-errors.js'

export const multipartLimits = Object.freeze({
  fileSize: 10 * 1024 * 1024,
  files: 10,
  fields: 100,
  fieldSize: 64 * 1024,
  parts: 110
})

// Set by the file-handling plugin on the params a detector parses: the byte limit of each file field that
// declares maxSize. The built-in parsers stop keeping a file's bytes once it passes its field's limit; the
// plugin still refuses it, with its whole size.
export const fileFieldByteLimits = Symbol('fileFieldByteLimits')

// Set beside it: the file fields whose storage declares `acceptsStream: true`. The built-in parsers write such
// a field's file to a temporary file and return its `filepath` and `cleanup()` instead of a `data` Buffer.
export const fileFieldStreams = Symbol('fileFieldStreams')

/** Where a multipart part lands in the resource document: file handling puts every part in its attributes. */
export const multipartPointer = name => `/data/attributes/${String(name).replaceAll('~', '~0').replaceAll('/', '~1')}`

const count = (limit, noun) => `${limit} ${noun}${limit === 1 ? '' : 's'}`
const LIMIT_MESSAGES = {
  fileSize: (limit, name) => `${name === undefined ? 'A file' : `File '${name}'`} is larger than the ${limit}-byte upload limit`,
  totalFileSize: limit => `The files of a multipart request may total at most ${limit} bytes`,
  fieldSize: (limit, name) => `${name === undefined ? 'A text field' : `Text field '${name}'`} is longer than the ${limit}-byte limit`,
  fieldsSize: limit => `The text fields of a multipart request may total at most ${limit} bytes`,
  fieldNameSize: limit => `A multipart field name may be at most ${limit} bytes long`,
  fields: limit => `A multipart request may carry at most ${count(limit, 'text field')}`,
  files: limit => `A multipart request may carry at most ${count(limit, 'file')}`,
  parts: limit => `A multipart request may carry at most ${count(limit, 'part')}`
}

/**
 * One refusal for a parser limit, worded alike whichever parser reached it; the parser's own error stays the cause.
 * A limit on one part points at that part; a count or total points nowhere.
 * @param {keyof typeof LIMIT_MESSAGES} kind
 * @param {{ limit: number, name?: string, cause?: unknown }} options
 */
export function multipartLimitError (kind, { limit, name, cause }) {
  const named = ['fileSize', 'fieldSize'].includes(kind) && typeof name === 'string'
  return new RestApiPayloadError(LIMIT_MESSAGES[kind](limit, name), { statusCode: 413, cause, ...(named ? { path: multipartPointer(name) } : {}) })
}

export const malformedMultipartError = cause => new RestApiPayloadError('Malformed multipart body: it is cut short or not valid multipart/form-data', { cause })
export const multipartBoundaryError = cause => new RestApiPayloadError('Invalid multipart Content-Type: multipart/form-data needs a boundary parameter', { cause })
export const repeatedFileError = name => new RestApiPayloadError(`Multiple files for field '${name}' are not supported`, { path: multipartPointer(name) })

// How much more of a refused request's body is read, so a client that sends a little more still reads the refusal.
export const refusedBodyReadLimit = 64 * 1024

// Set on a request whose body is being discarded, so it is discarded once.
const discarding = Symbol('discarding')

/**
 * Discard the rest of a refused request's body, up to `limit` bytes. Past it reading stops, the refusal asks for
 * `Connection: close` when its headers are not sent yet, and the connection closes once the refusal is sent;
 * `onOver` is called then. Without a response to wait for, reading only stops.
 */
export function discardRefusedBody (req, res, { limit = refusedBodyReadLimit, onOver } = {}) {
  if (req.complete || req.destroyed || req[discarding]) return
  req[discarding] = true
  let read = 0
  let over = false
  const close = () => { if (over && res?.writableFinished) req.socket?.destroy() }
  const count = chunk => {
    read += chunk.length
    if (read <= limit) return
    over = true
    req.removeListener('data', count)
    req.pause()
    if (res && !res.headersSent) res.setHeader('Connection', 'close')
    onOver?.()
    close()
  }
  req.on('data', count)
  req.once('end', () => req.removeListener('data', count))
  res?.once('finish', close)
  req.resume()
}

/**
 * Called as a refusal's headers are written: a body no one reads (refused before it was parsed, or left by a parser
 * that refused it) is discarded as above, and a declared length past the bound asks for `Connection: close` at
 * once. Otherwise Node reads such a body to its end after the response, to keep the connection.
 */
export function discardUnreadBody (req, res) {
  if (req.listenerCount('data') > 0 || req.listenerCount('readable') > 0) return
  if (!req.complete && Number(req.headers['content-length']) > refusedBodyReadLimit && !res.headersSent) res.setHeader('Connection', 'close')
  discardRefusedBody(req, res)
}

// A file part with no file name and no bytes is a browser's file input left empty: no file was chosen, so the
// parsers leave it out and the write keeps the attribute as it is.
export const isUnchosenFile = (filename, size) => !filename && size === 0

// Set by the file-handling plugin on api.rest: whether a resource declares file fields, and so takes a multipart body.
export const takesFileUploads = Symbol('takesFileUploads')

export function addMultipartField (fields, name, value) {
  if (typeof name !== 'string' || !name) throw new RestApiPayloadError('Multipart fields must have a name')
  const array = name.match(/^(.+)\[\d*\]$/)
  const key = array ? array[1] : name
  if (fields.has(key)) {
    fields.set(key, [...[].concat(fields.get(key)), value])
  } else fields.set(key, array ? [value] : value)
}
