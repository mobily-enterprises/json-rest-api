import { types } from 'node:util'

export class RestApiError extends Error {
  /** @param {string} message @param {unknown} [code] */
  constructor (message, code = 'REST_API_ERROR') {
    super(message)
    this.name = this.constructor.name
    this.code = code
    Error.captureStackTrace(this, this.constructor)
  }
}

export const REST_API_FIELDSET_ERROR_CODE = 'REST_API_FIELDSET_INVALID'
export const REST_API_INCLUDE_ERROR_CODE = 'REST_API_INCLUDE_INVALID'
export const REST_API_TEMPORAL_DATA_ERROR_CODE = 'REST_API_TEMPORAL_DATA_INVALID'
export const REST_API_STRUCTURED_DATA_ERROR_CODE = 'REST_API_STRUCTURED_DATA_INVALID'

const transactionOutcomes = new Set(['none', 'pending', 'committed', 'rolledBack', 'unknown'])
const writeErrorFields = ['code', 'type', 'subtype', 'details', 'statusCode', 'status', 'path', 'parameter', 'validation']

export class RestApiWriteError extends RestApiError {
  constructor (message, { cause, transactionOutcome } = {}) {
    super(message, 'REST_API_WRITE')
    if (!transactionOutcomes.has(transactionOutcome)) {
      const received = typeof transactionOutcome === 'string'
        ? `'${transactionOutcome}'`
        : transactionOutcome !== null && typeof transactionOutcome === 'object' ? 'an object' : String(transactionOutcome)
      throw new TypeError(`RestApiWriteError transactionOutcome must be one of ${[...transactionOutcomes].join(', ')}; got ${received}`)
    }
    Object.defineProperty(this, 'cause', { value: cause, configurable: true, writable: true })
    Object.defineProperty(this, 'transactionOutcome', { value: transactionOutcome, enumerable: true })
    if (cause && (typeof cause === 'object' || typeof cause === 'function')) {
      for (const field of writeErrorFields) {
        let descriptor
        let owner = cause
        try {
          while (owner) {
            descriptor = Object.getOwnPropertyDescriptor(owner, field)
            // Proxy prototype links may cycle or invent an unlimited chain.
            if (descriptor || types.isProxy(owner)) break
            owner = Object.getPrototypeOf(owner)
          }
        } catch { /* Unreadable metadata must not replace the original cause or outcome. */ }
        if (descriptor && Object.hasOwn(descriptor, 'value')) this[field] = descriptor.value
      }
    }
  }

  toJSON () {
    return {
      name: this.name,
      message: this.message,
      ...Object.fromEntries(writeErrorFields.filter(field => Object.hasOwn(this, field)).map(field => [field, this[field]])),
      transactionOutcome: this.transactionOutcome
    }
  }
}

/**
 * REST API specific error classes that can be mapped to HTTP status codes
 * by the HTTP plugin or other protocol plugins
 */

/**
 * Validation error for invalid payloads, schema violations, etc.
 * HTTP plugin should map this to 422 Unprocessable Entity
 */
export class RestApiValidationError extends RestApiError {
  /**
   * @param {string} message
   * @param {{ fields?: string[], violations?: Array<{ field: string, rule?: string, message: string }> }} [options]
   */
  constructor (message, { fields = [], violations = [] } = {}) {
    super(message, 'REST_API_VALIDATION_ERROR')
    this.code = 'REST_API_VALIDATION'
    this.type = 'rest_api_validation'
    this.details = {
      fields,
      violations
    }
  }

  toJSON () {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      type: this.type,
      details: this.details
    }
  }
}

/**
 * Resource-related errors (not found, conflicts, forbidden access)
 * HTTP plugin should map based on subtype
 */
export class RestApiResourceError extends RestApiError {
  /**
   * `relationship`, `index` and `path` locate the refusal in the request: the
   * relationship it is about, the row of a many-row write, and the member as a
   * dotted path (`data.1.relationships.tag.data`), which HTTP answers as its pointer.
   * @param {string} message
   * @param {{ subtype?: string, resourceType?: string, resourceId?: unknown, relationship?: string, index?: number, path?: string }} [options]
   */
  constructor (message, { subtype, resourceType, resourceId, relationship, index, path } = {}) {
    super(message, 'REST_API_RESOURCE_ERROR')
    this.code = 'REST_API_RESOURCE'
    this.type = 'rest_api_resource'
    this.subtype = subtype // 'not_found', 'conflict', 'forbidden'
    this.details = {
      resourceType,
      resourceId,
      ...(relationship === undefined ? {} : { relationship }),
      ...(index === undefined ? {} : { index }),
      ...(path === undefined ? {} : { path })
    }
  }

  toJSON () {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      type: this.type,
      subtype: this.subtype,
      details: this.details
    }
  }
}

/** The version a write expected is no longer the record's: another write changed it since. The message names no token. */
export class RestApiVersionConflictError extends RestApiResourceError {
  constructor ({ resourceType, resourceId } = {}) {
    const target = resourceType === undefined
      ? 'The record'
      : `${resourceType}${resourceId === undefined || resourceId === null ? '' : ` '${resourceId}'`}`
    super(`${target} changed since the version this write expected; read it again and retry with its current version`, { subtype: 'conflict', resourceType, resourceId })
    this.code = 'REST_API_VERSION_CONFLICT'
    this.type = 'rest_api_version_conflict'
  }
}

/**
 * A write that gives a unique field a value another live record of the
 * resource already holds. Never retried: the same write fails the same way.
 * A declaration or migration that meets records already sharing a value says so in `message`.
 */
export class RestApiUniqueViolationError extends RestApiResourceError {
  /**
   * `relationships` names, by field, the relationship a belongs-to field is
   * sent as, which the message names instead of the field.
   * @param {{ resourceType?: string, resourceId?: unknown, field?: string, fields?: string[], value?: unknown, relationships?: Record<string, string>, index?: number, path?: string, message?: string }} [options]
   */
  constructor ({ resourceType, resourceId, field, fields, value, relationships = {}, index, path, message } = {}) {
    const resource = resourceType ?? 'the resource'
    // A key of several fields is named whole; it has no one field to point at.
    const several = Array.isArray(fields) && fields.length > 1
    const named = name => `'${Object.hasOwn(relationships, name) ? relationships[name] : name}'`
    const names = several ? fields.map(named) : []
    const relationship = !several && field !== undefined && Object.hasOwn(relationships, field) ? relationships[field] : undefined
    super(message ?? (several
      ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)} of ${resource} already hold these values in another record`
      : field === 'id'
        ? `${resource} already has a record with this id; choose another id`
        : `${field === undefined ? 'A unique field' : named(field)} of ${resource} already holds this value in another record`), { subtype: 'conflict', resourceType, resourceId, relationship, index, path })
    this.code = 'REST_API_UNIQUE_VIOLATION'
    this.type = 'rest_api_unique_violation'
    const { resourceType: type, resourceId: id, ...located } = this.details
    this.details = several ? { resourceType: type, resourceId: id, fields: [...fields], ...located } : { resourceType: type, resourceId: id, field, value, ...located }
  }
}

/**
 * A delete the database refused because other records still reference the
 * record through a foreign key (RESTRICT or NO ACTION). `referencedBy` names
 * the referencing resource when the database names its table.
 */
export class RestApiReferencedError extends RestApiResourceError {
  constructor ({ resourceType, resourceId, referencedBy } = {}) {
    const record = resourceId === undefined ? `A record of ${resourceType ?? 'the resource'}` : `${resourceType ?? 'The record'} ${resourceId}`
    super(`${record} is still referenced by ${referencedBy === undefined ? 'other records' : `records of ${referencedBy}`}; delete or change those first`, { subtype: 'conflict', resourceType, resourceId })
    this.code = 'REST_API_REFERENCED'
    this.type = 'rest_api_referenced'
    this.details = { ...this.details, referencedBy }
  }
}

/**
 * A resource declaration the library cannot follow: a relationship naming a
 * resource that is not registered, or a declaration the database cannot serve.
 * The operator fixes it, not the caller, so HTTP answers 500 with this code.
 * Startup refuses what it can check once both resources are registered.
 */
export class RestApiConfigurationError extends RestApiResourceError {
  constructor (message, { subtype = 'invalid_configuration', resourceType, relationship, option } = {}) {
    super(message, { subtype, resourceType })
    this.code = 'REST_API_CONFIGURATION'
    this.type = 'rest_api_configuration'
    this.details = { resourceType, ...(relationship === undefined ? {} : { relationship }), ...(option === undefined ? {} : { option }) }
  }
}

/** `reason` is `stale` (the representation changed since the tag was read) or `missing` (a PUT target that does not exist). */
export class RestApiPreconditionFailedError extends RestApiResourceError {
  constructor ({ resourceType, resourceId, reason = 'stale' } = {}) {
    const target = resourceType === undefined
      ? 'The resource'
      : `${resourceType}${resourceId === undefined || resourceId === null ? '' : ` '${resourceId}'`}`
    super(reason === 'missing'
      ? `${target} does not exist, so If-Match cannot match it; send the PUT without If-Match to create it`
      : `${target} changed since the ETag in If-Match was read; GET it again and retry with its current ETag`, { subtype: 'precondition_failed', resourceType, resourceId })
    this.code = 'REST_API_PRECONDITION_FAILED'
    this.type = 'rest_api_precondition_failed'
  }
}

/**
 * Payload structure errors (malformed JSON:API documents)
 * HTTP plugin should map this to 400 Bad Request
 */
export class RestApiPayloadError extends RestApiError {
  constructor (message, { path, parameter, expected, received, statusCode = 400, cause } = {}) {
    super(message, 'REST_API_PAYLOAD_ERROR')
    this.code = 'REST_API_PAYLOAD'
    this.type = 'rest_api_payload'
    this.statusCode = statusCode
    if (cause !== undefined) this.cause = cause
    this.path = path
    this.parameter = parameter
    this.details = {
      path,
      expected,
      received
    }
  }

  toJSON () {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      type: this.type,
      path: this.path,
      parameter: this.parameter,
      statusCode: this.statusCode,
      details: this.details
    }
  }
}

/**
 * Invalid JSON:API sparse fieldset.
 *
 * The structured code lets transports distinguish invalid client input from
 * query or include failures without parsing the human-readable message.
 */
export class RestApiFieldsetError extends RestApiError {
  constructor ({ field, resourceType } = {}) {
    super(
      field === undefined
        ? `Unknown resource type '${resourceType}' requested in sparse fields`
        : `Unknown sparse field '${field}' requested for '${resourceType}'`,
      REST_API_FIELDSET_ERROR_CODE
    )
    this.type = 'rest_api_fieldset'
    this.statusCode = 400
    this.details = {
      field,
      resourceType
    }
  }

  toJSON () {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      type: this.type,
      statusCode: this.statusCode,
      details: this.details
    }
  }
}

export class RestApiIncludeError extends RestApiError {
  /** @param {{ path?: string, resourceType?: string, maxDepth?: number }} [options] maxDepth: the path is longer than this limit */
  constructor ({ path, resourceType, maxDepth } = {}) {
    super(maxDepth === undefined
      ? `Unsupported include path '${path}' requested for '${resourceType}'`
      : `Include path '${path}' exceeds maximum depth of ${maxDepth}; request paths of at most ${maxDepth} relationships.`, REST_API_INCLUDE_ERROR_CODE)
    this.type = 'rest_api_include'
    this.statusCode = 400
    this.details = maxDepth === undefined ? { path, resourceType } : { path, resourceType, maxDepth }
  }

  toJSON () {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      type: this.type,
      statusCode: this.statusCode,
      details: this.details
    }
  }
}

/**
 * A non-null temporal value produced by storage or response enrichment does
 * not satisfy the resource's public temporal contract.
 */
export class RestApiTemporalDataError extends RestApiError {
  constructor ({ field, resourceType, fieldType, source = 'database' } = {}) {
    const fieldPath = [resourceType, field].filter(Boolean).join('.') || 'unknown field'
    super(
      `Invalid ${source} value for ${fieldType || 'temporal'} field '${fieldPath}'.`,
      REST_API_TEMPORAL_DATA_ERROR_CODE
    )
    this.type = 'rest_api_temporal_data'
    this.statusCode = 500
    this.details = {
      field,
      resourceType,
      fieldType,
      source
    }
  }

  toJSON () {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      type: this.type,
      statusCode: this.statusCode,
      details: this.details
    }
  }
}

/**
 * A stored object or array value read back is not the JSON shape its field declares:
 * the server's data, not the request, is at fault.
 */
export class RestApiStructuredDataError extends RestApiError {
  constructor ({ field, resourceType, fieldType, source = 'database', cause } = {}) {
    const fieldPath = [resourceType, field].filter(Boolean).join('.') || 'unknown field'
    super(`Invalid ${source} value for ${fieldType || 'structured'} field '${fieldPath}'.`, REST_API_STRUCTURED_DATA_ERROR_CODE)
    if (cause !== undefined) this.cause = cause
    this.type = 'rest_api_structured_data'
    this.statusCode = 500
    this.details = { field, resourceType, fieldType, source }
  }

  toJSON () {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      type: this.type,
      statusCode: this.statusCode,
      details: this.details
    }
  }
}

/**
 * A many-row operation cannot run on this resource as one statement per chunk.
 * It never falls back to a per-row loop; the reason names what to change.
 */
export class RestApiBulkWriteUnsupportedError extends RestApiError {
  constructor ({ resourceType, operation, reason, hooks } = {}) {
    super(`${operation} on '${resourceType}' is not supported: ${reason}`, 'REST_API_BULK_WRITE_UNSUPPORTED')
    this.type = 'rest_api_bulk_write_unsupported'
    this.statusCode = 422
    this.details = { resourceType, operation, reason, ...(hooks ? { hooks } : {}) }
  }

  toJSON () {
    return { name: this.name, message: this.message, code: this.code, type: this.type, statusCode: this.statusCode, details: this.details }
  }
}

/**
 * Requested records are missing or outside the caller's scope. Only the count
 * is reported, so the error does not reveal which identifiers exist elsewhere.
 */
export class RestApiRecordsNotFoundError extends RestApiResourceError {
  constructor ({ resourceType, missing } = {}) {
    super(`${missing} requested ${resourceType} record(s) not found`, { subtype: 'not_found', resourceType })
    this.details = { resourceType, missing }
  }
}

/** A MySQL multi-row insert could not prove which identifiers it generated; the transaction rolls back and the call is safe to retry. */
export class RestApiBulkInsertIdsError extends RestApiError {
  constructor ({ resourceType, expected, verified } = {}) {
    super(`Could not verify the identifiers of ${expected} inserted ${resourceType} record(s); the write was rolled back and can be retried`, 'REST_API_BULK_INSERT_IDS')
    this.type = 'rest_api_bulk_insert_ids'
    this.details = { resourceType, expected, verified }
  }

  toJSON () {
    return { name: this.name, message: this.message, code: this.code, type: this.type, details: this.details }
  }
}

/** Row locks only last as long as a transaction; a lock taken outside one would end immediately. */
export class RestApiLockOutsideTransactionError extends RestApiValidationError {
  constructor ({ resourceType, operation } = {}) {
    super(`${operation} on '${resourceType}' needs a transaction from api.transaction`, {
      fields: ['transaction'],
      violations: [{ field: 'transaction', rule: 'lock_transaction', message: 'Row locks need an active transaction' }]
    })
    this.type = 'rest_api_lock_outside_transaction'
  }
}

/** A scoped query is SELECT-only; writes and locks go through the resource's write and lock methods. */
export class RestApiScopedQueryReadOnlyError extends RestApiError {
  constructor ({ resourceType, method } = {}) {
    super(`The scoped query of '${resourceType}' is read-only: ${method}() is not allowed`, 'REST_API_SCOPED_QUERY_READ_ONLY')
    this.type = 'rest_api_scoped_query_read_only'
    this.details = { resourceType, method }
  }

  toJSON () {
    return { name: this.name, message: this.message, code: this.code, type: this.type, details: this.details }
  }
}

/** queryAll stopped at the caller's rowLimit instead of reading an unbounded set. */
export class RestApiRowLimitError extends RestApiError {
  constructor ({ resourceType, rowLimit, operation = 'queryAll' } = {}) {
    const advice = operation === 'queryAll'
      ? 'read them in a background job or narrow the filters'
      : operation === 'lockWhere' ? `narrow the filters, or lock them in pages with limit (at most ${rowLimit}) and after` : 'narrow the filters'
    super(`${operation} on '${resourceType}' matched more than ${rowLimit} rows; ${advice}`, 'REST_API_ROW_LIMIT')
    this.type = 'rest_api_row_limit'
    this.details = { resourceType, rowLimit, operation }
  }

  toJSON () {
    return { name: this.name, message: this.message, code: this.code, type: this.type, details: this.details }
  }
}

/**
 * The database refused a statement because another transaction changed or
 * locked the same rows at the same moment: a serialization failure, a deadlock,
 * a lock wait that timed out, a busy SQLite database, or an AnyAPI write planned
 * against a resource schema another server changed since ('schema_changed')
 * (`details.reason`). The driver's error is the cause. The same call, started
 * again, can succeed.
 */
export class RestApiWriteConflictError extends RestApiError {
  constructor ({ reason, cause } = {}) {
    super('Another transaction changed or locked the same records at the same moment, so the database refused this one; retry it', 'REST_API_WRITE_CONFLICT')
    this.type = 'rest_api_write_conflict'
    this.statusCode = 409
    if (cause !== undefined) this.cause = cause
    this.details = { reason }
  }

  toJSON () {
    return { name: this.name, message: this.message, code: this.code, type: this.type, statusCode: this.statusCode, details: this.details }
  }
}

/**
 * A positioned write found its list's keys unusable: a new key would be longer
 * than the position field holds (`details.reason` 'key_too_long'), or a
 * neighbour's stored key is not a fractional key ('invalid_key'). Only an
 * offline rebalance repairs it, so the caller is told to retry later and the
 * plugin logs the repair for the operator.
 */
export class RestApiPositionMaintenanceError extends RestApiError {
  constructor ({ resourceType, field, reason } = {}) {
    super('This list needs maintenance (an offline rebalance); try again later', 'REST_API_POSITION_MAINTENANCE')
    this.type = 'rest_api_position_maintenance'
    this.statusCode = 409
    this.details = { resourceType, field, reason }
  }

  toJSON () {
    return { name: this.name, message: this.message, code: this.code, type: this.type, statusCode: this.statusCode, details: this.details }
  }
}

/**
 * The database could not be reached, refused or dropped the connection, or did
 * not answer in time (`details.reason`: 'unreachable' or 'timeout'). The
 * driver's error is the cause; the message repeats none of it.
 */
export class RestApiDatabaseUnavailableError extends RestApiError {
  constructor ({ reason, cause } = {}) {
    super(reason === 'timeout' ? 'The database did not answer in time; retry shortly' : 'The database is not reachable; retry shortly', 'REST_API_DATABASE_UNAVAILABLE')
    this.type = 'rest_api_database_unavailable'
    this.statusCode = 503
    if (cause !== undefined) this.cause = cause
    this.details = { reason }
  }

  toJSON () {
    return { name: this.name, message: this.message, code: this.code, type: this.type, statusCode: this.statusCode, details: this.details }
  }
}

/** PostgreSQL answered COMMIT with ROLLBACK: an earlier statement of the transaction failed, so nothing was saved. */
export class RestApiTransactionRolledBackError extends RestApiError {
  constructor () {
    super('The transaction was rolled back instead of committed: an earlier statement in it failed, so nothing was saved', 'REST_API_TRANSACTION_ROLLED_BACK')
    this.type = 'rest_api_transaction_rolled_back'
  }

  toJSON () {
    return { name: this.name, message: this.message, code: this.code, type: this.type }
  }
}
