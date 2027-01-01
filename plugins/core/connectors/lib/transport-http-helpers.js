import {
  RestApiResourceError,
  RestApiWriteError,
  REST_API_FIELDSET_ERROR_CODE,
  REST_API_INCLUDE_ERROR_CODE,
  REST_API_TEMPORAL_DATA_ERROR_CODE
} from '../../../../lib/rest-api-errors.js'
import { causeChain, isRestApiError, writeErrorOrigin } from '../../../../lib/error-context.js'
import { STATUS_CODES } from 'node:http'
import { parse as parseContentType } from 'content-type'
import vary from 'vary'

// The HTTP framework's own refusals of a request body: Express's body-parser and
// raw-body name theirs by `type`, Fastify's carry an `FST_ERR_` code.
const BODY_PARSER_ERROR_TYPES = new Set([
  'charset.unsupported', 'encoding.unsupported', 'entity.parse.failed', 'entity.too.large', 'entity.verify.failed',
  'parameters.too.many', 'request.aborted', 'request.size.invalid', 'stream.encoding.set', 'stream.not.readable'
])
const isFrameworkRefusal = error => {
  try {
    return BODY_PARSER_ERROR_TYPES.has(error?.type) || (typeof error?.code === 'string' && error.code.startsWith('FST_ERR_'))
  } catch { return false } // A write's cause may be any thrown value, getters included.
}

export function mergeResponseHeaders (...sources) {
  const headers = new Map()
  for (const source of sources) {
    for (const [name, value] of Object.entries(source || {})) {
      if (value === undefined || value === null) continue
      const key = name.toLowerCase()
      headers.set(key, key === 'vary' ? vary.append(headers.get(key) || '', value) : value)
    }
  }
  return Object.fromEntries(headers)
}

export function getHttpDiagnosticError (error) {
  // Parser messages and stacks can quote raw input before a resource is known.
  // Keep the original error for hooks/responses, but log only this safe preview.
  if (error?.type === 'entity.parse.failed') {
    return { name: 'SyntaxError', message: 'Invalid JSON request body', type: 'entity.parse.failed', status: 400 }
  }
  // A database error repeats the stored values: in the message Knex builds
  // from the SQL and its bindings, in MySQL's sql and sqlMessage, and in
  // PostgreSQL's detail. Log only which failure it was.
  const failure = databaseFailure(error)
  return failure ? { name: failure.name, code: failure.code } : error
}

/**
 * The database driver error behind `error`, which may wrap it as its cause
 * (a RestApiWriteError does).
 * @param {unknown} error
 */
function databaseFailure (error) {
  for (const current of causeChain(error)) {
    if (typeof current !== 'object') break
    if (!isRestApiError(current)) {
      const { sqlState, sqlMessage, errno, severity, code } = current
      // mysql2 (and socket) errors, pg errors, and better-sqlite3 or sqlite3 errors.
      if (typeof sqlState === 'string' || typeof sqlMessage === 'string' || typeof errno === 'number' ||
        typeof severity === 'string' || /^SQLITE_/.test(String(code ?? ''))) return current
    }
  }
}

const JSON_API_WRITE_CONTENT_TYPES = [
  'application/vnd.api+json',
  'application/json'
]

export function isWriteMethod (method) {
  return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(method || '').toUpperCase())
}

export function isMultipartContentType (contentType) {
  try { return parseContentType(contentType).type === 'multipart/form-data' } catch { return false }
}

export function getAllowedWriteContentTypes ({ allowMultipart = false } = {}) {
  return allowMultipart
    ? [...JSON_API_WRITE_CONTENT_TYPES, 'multipart/form-data']
    : [...JSON_API_WRITE_CONTENT_TYPES]
}

export function isAllowedWriteContentType (contentType, { allowMultipart = false } = {}) {
  if (!contentType) return true
  try {
    const media = parseContentType(contentType)
    return getAllowedWriteContentTypes({ allowMultipart }).includes(media.type) &&
      (media.type !== JSON_API_WRITE_CONTENT_TYPES[0] || Object.keys(media.parameters).every(key => key === 'profile'))
  } catch { return false }
}

export function acceptsJsonApi (accept) {
  if (accept === undefined) return true
  // Split only between media ranges; quoted profile URIs can contain commas.
  const ranges = (String(accept).match(/(?:[^,"]|"(?:\\.|[^"\\])*")+/g) || []).flatMap(value => {
    try { return [parseContentType(value.trim())] } catch { return [] }
  })
  const vendorType = JSON_API_WRITE_CONTENT_TYPES[0]
  const validParameters = media => Object.keys(media.parameters).every(key => ['profile', 'q'].includes(key))
  const vendorRanges = ranges.filter(media => media.type === vendorType)
  if (vendorRanges.length && !vendorRanges.some(validParameters)) return false
  const matches = ranges.flatMap(media => {
    const specificity = [vendorType, 'application/*', '*/*'].indexOf(media.type)
    if (specificity < 0 || !validParameters(media)) return []
    const q = media.parameters.q ?? '1'
    const quality = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(q) ? Number(q) : 0
    return [{ specificity, quality }]
  })
  matches.sort((a, b) => a.specificity - b.specificity || b.quality - a.quality)
  return (matches[0]?.quality || 0) > 0
}

export function getNotAcceptableErrorBody () {
  return { errors: [{ status: '406', code: 'REST_API_NOT_ACCEPTABLE', title: 'Not Acceptable', detail: 'Accept must allow application/vnd.api+json without unsupported parameters or extensions' }] }
}

export function getNotFoundErrorBody (method, url) {
  return { errors: [{ status: '404', code: 'REST_API_ROUTE_NOT_FOUND', title: 'Not Found', detail: `The requested endpoint ${method} ${url} does not exist` }] }
}

/**
 * Why `contentType` is refused: a JSON:API type with a refused parameter, multipart without uploads
 * (by the API, by `resourceType`, which has no file fields, or by a route of a resource whose uploads go to
 * `uploadPath`), or another type.
 */
function unsupportedMediaTypeDetail (contentType, allowMultipart, resourceType, uploadPath) {
  const acceptedTypes = getAllowedWriteContentTypes({ allowMultipart }).join(' or ')
  let media
  try { media = parseContentType(contentType) } catch { return `Content-Type must be ${acceptedTypes}` }
  if (media.type === JSON_API_WRITE_CONTENT_TYPES[0]) {
    const refused = Object.keys(media.parameters).filter(key => key !== 'profile')
    return `Content-Type ${media.type} takes no media type parameter other than profile (got ${refused.join(', ')}); remove it, or send application/json`
  }
  if (media.type === 'multipart/form-data' && uploadPath !== undefined) {
    return `multipart/form-data is not accepted: this route takes no file uploads; upload through POST ${uploadPath} or PUT/PATCH ${uploadPath}/{id}, and send this route ${JSON_API_WRITE_CONTENT_TYPES.join(' or ')}`
  }
  if (media.type === 'multipart/form-data' && resourceType !== undefined) {
    return `multipart/form-data is not accepted: '${resourceType}' has no file fields; send ${JSON_API_WRITE_CONTENT_TYPES.join(' or ')}`
  }
  if (media.type === 'multipart/form-data' && !allowMultipart) {
    return `multipart/form-data is not accepted: this API takes no file uploads; send ${acceptedTypes}`
  }
  return `Content-Type must be ${acceptedTypes}`
}

export function getUnsupportedMediaTypeErrorBody ({ allowMultipart = false, contentType, resourceType, uploadPath } = {}) {
  return {
    errors: [{
      status: '415',
      code: 'REST_API_UNSUPPORTED_MEDIA_TYPE',
      title: 'Unsupported Media Type',
      detail: unsupportedMediaTypeDetail(contentType, allowMultipart, resourceType, uploadPath)
    }]
  }
}

export function determineResponseStatus (method, result) {
  const upperMethod = String(method || '').toUpperCase()

  if (result && typeof result.statusCode === 'number') {
    return result.statusCode
  }

  if (upperMethod === 'POST' && result) return 201
  if (upperMethod === 'POST' && !result) return 204
  if (upperMethod === 'DELETE') return 204
  if ((upperMethod === 'PUT' || upperMethod === 'PATCH') && !result) return 204

  return 200
}

// Violation fields are dotted input paths: `data.…` and `document.…` name a
// document member, `headers.<name>` a request header, the rest a query
// parameter; `queryParams.<name>` names any query parameter by its own name (one
// outside the JSON:API families, such as a removed `simplified`, is named as sent).
const QUERY_PARAMETERS = { filters: 'filter', fields: 'fields', include: 'include', page: 'page', sort: 'sort' }
const toPointer = segments => segments.map(segment => `/${segment.replaceAll('~', '~0').replaceAll('/', '~1')}`).join('')
const headerName = name => name.split('-').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join('-')

/** @param {unknown} field @returns {{ source?: { pointer: string } | { parameter: string } | { header: string } }} */
function violationSource (field) {
  if (typeof field !== 'string' || field === '') return {}
  if (field.startsWith('headers.') && field.length > 8) return { source: { header: headerName(field.slice(8)) } }
  const segments = field.split('.')
  const named = segments[0] === 'queryParams' && segments.length > 1
  if (named) segments.shift()
  if (segments[0] === 'data') return { source: { pointer: toPointer(segments) } }
  if (segments[0] === 'document') return { source: { pointer: toPointer(segments.slice(1)) } }
  const parameter = Object.hasOwn(QUERY_PARAMETERS, segments[0]) ? QUERY_PARAMETERS[segments[0]] : undefined
  if (parameter) return { source: { parameter: `${parameter}${segments.slice(1).map(segment => `[${segment}]`).join('')}` } }
  return named && segments[0] ? { source: { parameter: field.slice('queryParams.'.length) } } : {}
}

// A framework's refusal of a body over its limit: Express (raw-body) names it by type and carries the
// limit, Fastify by code; its body limit comes from the route.
const isBodyTooLarge = error => error?.type === 'entity.too.large' || error?.code === 'FST_ERR_CTP_BODY_TOO_LARGE'
const bodyTooLargeDetail = limit => `The request body is larger than this API accepts${Number.isSafeInteger(limit) && limit >= 0 ? ` (${limit} bytes)` : ''}; send a smaller body`

/** What a client may branch on: a library error's code, and its subtype where it has one. */
function libraryIdentity (origin) {
  if (!isRestApiError(origin)) return { identity: {}, meta: {} }
  const code = typeof origin.code === 'string' ? origin.code : undefined
  const subtype = typeof origin.subtype === 'string' ? origin.subtype : undefined
  return { identity: code ? { code } : {}, meta: subtype ? { subtype } : {} }
}
const withMeta = (item, meta) => Object.keys(meta).length ? { ...item, meta: { ...item.meta, ...meta } } : item

/**
 * The level a failure is logged at: `info` for the library's own refusal of a request, an error the
 * mapping below answers with a 4xx (validation, not found, conflict, forbidden, unique violation,
 * referenced, precondition); `error` for anything else, a 500 or 503, a driver's or another library's error.
 * @param {unknown} error
 * @returns {'info' | 'error'}
 */
export function failureLogLevel (error) {
  if (!isRestApiError(writeErrorOrigin(error))) return 'error'
  const { status } = mapRestApiErrorToHttp(error)
  return status >= 400 && status < 500 ? 'info' : 'error'
}

/**
 * @param {unknown} error
 * @param {{ bodyLimit?: number }} [options] `bodyLimit` names the limit of a framework refusal that does not carry it.
 */
export function mapRestApiErrorToHttp (error, { bodyLimit } = {}) {
  // Read hooks can reject with null or undefined.
  error ??= {}
  const statusHint = error.statusCode ?? error.status
  // Only the library's own errors carry messages meant for clients; a write
  // error wraps what failed, once per enclosing write. Other messages, a
  // database's above all, can repeat SQL and stored values.
  const origin = writeErrorOrigin(error)
  // Every library error object carries the error's code, as the JS error does; another error's code
  // (a driver's, a framework's) is not the library's contract and is never copied.
  const { identity, meta: libraryMeta } = libraryIdentity(origin)
  let status = 500
  let errors = [{
    status: '500',
    ...identity,
    title: 'Internal Server Error',
    detail: isRestApiError(origin) ? error.message : 'An unexpected error occurred'
  }]

  if (error?.validation) {
    status = 400
    errors = error.validation.map((issue) => ({
      status: '400',
      title: 'Bad Request',
      detail: issue.message,
      ...(issue.instancePath ? { source: { pointer: issue.instancePath } } : {})
    }))
  } else if (error.code === REST_API_FIELDSET_ERROR_CODE) {
    status = 400
    errors = [{
      status: '400',
      code: error.code,
      title: 'Invalid Sparse Fieldset',
      detail: error.message,
      ...(typeof error.details?.resourceType === 'string' ? { source: { parameter: `fields[${error.details.resourceType}]` } } : {})
    }]
  } else if (error.code === REST_API_INCLUDE_ERROR_CODE) {
    status = 400
    errors = [{
      status: '400',
      code: error.code,
      title: 'Invalid Include Path',
      detail: error.message,
      source: { parameter: 'include' }
    }]
  } else if (error.code === REST_API_TEMPORAL_DATA_ERROR_CODE) {
    status = 500
    errors = [{
      status: '500',
      code: error.code,
      title: 'Invalid Temporal Data',
      detail: error.message
    }]
  } else if (error.code === 'REST_API_VALIDATION') {
    status = 422
    if (error.details?.violations?.length) {
      errors = error.details.violations.map((violation) => ({
        status: '422',
        code: error.code,
        title: 'Validation Error',
        detail: violation.message,
        ...violationSource(violation.field),
        ...(typeof violation.rule === 'string' ? { meta: { rule: violation.rule } } : {})
      }))
    } else {
      errors = [{
        status: '422',
        code: error.code,
        title: 'Validation Error',
        detail: error.message,
        // A JSON:API source names a pointer or parameter, never the error's own details.
        ...violationSource(error.details?.fields?.[0])
      }]
    }
  } else if (error.code === 'REST_API_BULK_WRITE_UNSUPPORTED') {
    status = 422
    errors = [{ status: '422', code: error.code, title: 'Unsupported Bulk Write', detail: error.message }]
  } else if (error.code === 'REST_API_PRECONDITION_FAILED') {
    status = 412
    errors = [{ status: '412', code: error.code, title: 'Precondition Failed', detail: error.message, source: { header: 'If-Match' } }]
  } else if (error.code === 'REST_API_UNIQUE_VIOLATION') {
    status = 409
    errors = [{
      status: '409',
      code: error.code,
      title: 'Already Used',
      detail: error.message,
      // The member the refusal locates: the field, or the row of a many-row write.
      ...violationSource(error.details?.path)
    }]
  } else if (error.code === 'REST_API_VERSION_CONFLICT') {
    status = 409
    errors = [{ status: '409', code: error.code, title: 'Version Conflict', detail: error.message }]
  } else if (error.code === 'REST_API_REFERENCED') {
    status = 409
    errors = [{ status: '409', code: error.code, title: 'Still Referenced', detail: error.message }]
  } else if (error.code === 'REST_API_WRITE_CONFLICT') {
    status = 409
    errors = [{ status: '409', code: error.code, title: 'Write Conflict', detail: error.message }]
  } else if (error.code === 'REST_API_POSITION_MAINTENANCE') {
    status = 409
    errors = [{ status: '409', code: error.code, title: 'Positions Need Maintenance', detail: error.message }]
  } else if (error.code === 'REST_API_DATABASE_UNAVAILABLE' || error.code === 'REST_API_BULK_INSERT_IDS') {
    // Both passed with the write rolled back: the same request can succeed when retried.
    status = 503
    errors = [{ status: '503', code: error.code, title: 'Service Unavailable', detail: error.message }]
  } else if (error.code === 'REST_API_CONFIGURATION') {
    // The server's declaration is at fault: the caller cannot fix it.
    status = 500
    errors = [{ status: '500', code: error.code, title: 'Server Configuration Error', detail: error.message }]
  } else if (error.code === 'REST_API_RESOURCE') {
    // Other subtypes answer 400 (docs/API.md, Common Error Types).
    const [resourceStatus, title] = { not_found: [404, 'Not Found'], relationship_not_found: [404, 'Not Found'], conflict: [409, 'Conflict'], forbidden: [403, 'Forbidden'] }[error.subtype] ?? [400, 'Bad Request']
    status = resourceStatus
    // A refusal about one member of the request (a link, a row) points at it.
    errors = [{ status: String(status), code: error.code, title, detail: error.message, ...violationSource(error.details?.path) }]
  } else if (error.code === 'REST_API_PAYLOAD') {
    // Its statusCode is honoured when it is a client error; anything else answers 400.
    status = Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 400
    errors = [{
      status: String(status),
      code: error.code,
      title: status === 413 ? 'Content Too Large' : STATUS_CODES[status] ?? 'Bad Request',
      detail: error.message,
      ...(error.parameter ? { source: { parameter: error.parameter } } : error.path ? { source: { pointer: error.path } } : {})
    }]
  } else if (typeof statusHint === 'number' && statusHint >= 400 && statusHint < 500) {
    status = statusHint
    const title = status === 413 ? 'Content Too Large' : STATUS_CODES[status] ?? 'Bad Request'
    // The frameworks word a body over the limit each their own way; it is one refusal.
    const tooLarge = !isRestApiError(origin) && isFrameworkRefusal(origin) && isBodyTooLarge(origin)
    errors = [withMeta({
      status: String(status),
      ...identity,
      title,
      // Another library's error can carry a status and a message naming its internals.
      detail: tooLarge
        ? bodyTooLargeDetail(origin.limit ?? bodyLimit)
        : isRestApiError(origin) || isFrameworkRefusal(origin) ? error.message : title
    }, libraryMeta)]
  }

  // A resource error carries its subtype whatever code its class gives it.
  if (isRestApiError(origin) && origin instanceof RestApiResourceError) errors = errors.map(item => withMeta(item, libraryMeta))

  if (isRestApiError(error) && error instanceof RestApiWriteError) {
    errors = errors.map(item => ({ ...item, meta: { ...item.meta, transactionOutcome: error.transactionOutcome } }))
  }

  // A 503 is a passing condition: tell the client when to try again.
  return status === 503
    ? { status, body: { errors }, headers: { 'retry-after': '1' } }
    : { status, body: { errors } }
}
