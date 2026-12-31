export class RestApiError extends Error {
  constructor(message: string, code?: unknown)
  code: unknown
}

/**
 * The `code` of the refusals the HTTP connectors and CORS answer before any resource method runs, so no JS error
 * carries it: 406 (Accept), 404 (no route), 415 (Content-Type) and the CORS 403 (origin not allowed).
 */
export type RestApiTransportErrorCode = 'REST_API_NOT_ACCEPTABLE' | 'REST_API_ROUTE_NOT_FOUND' | 'REST_API_UNSUPPORTED_MEDIA_TYPE' | 'REST_API_CORS_ORIGIN'

export type TransactionOutcome = 'none' | 'pending' | 'committed' | 'rolledBack' | 'unknown'
export interface ResourceErrorOptions {
  resourceType?: string
  resourceId?: string | number
}
/**
 * Where a refusal lies in the request: the relationship it is about, the row of a many-row write (`index`), and the
 * member as a dotted path (`data.1.relationships.tag.data`), which HTTP answers as `source.pointer`.
 */
export interface RefusalLocation {
  relationship?: string
  index?: number
  path?: string
}
export interface ValidationViolation {
  field: string
  rule?: string
  message: string
}
export interface SerializedError {
  name: string
  message: string
  [key: string]: unknown
}

export const REST_API_FIELDSET_ERROR_CODE: 'REST_API_FIELDSET_INVALID'
export const REST_API_INCLUDE_ERROR_CODE: 'REST_API_INCLUDE_INVALID'
export const REST_API_TEMPORAL_DATA_ERROR_CODE: 'REST_API_TEMPORAL_DATA_INVALID'
export const REST_API_STRUCTURED_DATA_ERROR_CODE: 'REST_API_STRUCTURED_DATA_INVALID'

export class RestApiWriteError extends RestApiError {
  constructor(message: string, options: { cause?: unknown; transactionOutcome: TransactionOutcome })
  cause?: unknown
  readonly transactionOutcome: TransactionOutcome
  code: unknown
  type?: unknown
  subtype?: unknown
  details?: unknown
  statusCode?: unknown
  status?: unknown
  path?: unknown
  parameter?: unknown
  validation?: unknown
  toJSON(): SerializedError & { transactionOutcome: TransactionOutcome }
}

export class RestApiValidationError extends RestApiError {
  constructor(message: string, options?: { fields?: string[]; violations?: ValidationViolation[] })
  code: 'REST_API_VALIDATION'
  // RestApiLockOutsideTransactionError narrows it to its own type.
  type: 'rest_api_validation' | 'rest_api_lock_outside_transaction'
  details: { fields: string[]; violations: ValidationViolation[] }
  toJSON(): SerializedError & Pick<RestApiValidationError, 'code' | 'type' | 'details'>
}

export class RestApiResourceError extends RestApiError {
  /**
   * Over HTTP `not_found` and `relationship_not_found` answer 404, `conflict` 409 and `forbidden` 403;
   * any other subtype answers 400. The error object carries `code` and `meta.subtype` either way, and
   * `source.pointer` at `details.path` when the error carries one.
   */
  constructor(message: string, options?: ResourceErrorOptions & RefusalLocation & { subtype?: string })
  code: string
  type: string
  subtype: string | undefined
  details: ResourceErrorOptions & RefusalLocation
  toJSON(): SerializedError & Pick<RestApiResourceError, 'code' | 'type' | 'subtype' | 'details'>
}

export class RestApiVersionConflictError extends RestApiResourceError {
  constructor(options?: ResourceErrorOptions)
  code: 'REST_API_VERSION_CONFLICT'
  type: 'rest_api_version_conflict'
  subtype: 'conflict'
}

export class RestApiUniqueViolationError extends RestApiResourceError {
  /** `relationships` names, by field, the relationship each belongs-to field is sent as; the message names that. A declaration or migration meeting records that already share a value passes its own `message`. */
  constructor(options?: ResourceErrorOptions & Omit<RefusalLocation, 'relationship'> & { field?: string; fields?: string[]; value?: unknown; relationships?: Record<string, string>; message?: string })
  code: 'REST_API_UNIQUE_VIOLATION'
  type: 'rest_api_unique_violation'
  subtype: 'conflict'
  /**
   * `fields` names every field of a key of several; `field` and `value` the one field of any other key, and
   * `relationship` the relationship a belongs-to `field` is sent as.
   */
  details: ResourceErrorOptions & RefusalLocation & { field?: string; fields?: string[]; value?: unknown }
}

export class RestApiReferencedError extends RestApiResourceError {
  constructor(options?: ResourceErrorOptions & { referencedBy?: string })
  code: 'REST_API_REFERENCED'
  type: 'rest_api_referenced'
  subtype: 'conflict'
  /** `referencedBy` names the referencing resource when the database names its table. */
  details: ResourceErrorOptions & { referencedBy?: string }
}

/** A declaration the library cannot follow; HTTP answers 500 with `REST_API_CONFIGURATION`. */
export class RestApiConfigurationError extends RestApiResourceError {
  constructor(message: string, options?: { subtype?: string; resourceType?: string; relationship?: string; option?: string })
  code: 'REST_API_CONFIGURATION'
  type: 'rest_api_configuration'
  details: { resourceType?: string; relationship?: string; option?: string }
}

export class RestApiPreconditionFailedError extends RestApiResourceError {
  /** `reason` words the message: `stale` (the default) for a changed representation, `missing` for a PUT target that does not exist. */
  constructor(options?: ResourceErrorOptions & { reason?: 'stale' | 'missing' })
  code: 'REST_API_PRECONDITION_FAILED'
  type: 'rest_api_precondition_failed'
  subtype: 'precondition_failed'
}

export class RestApiPayloadError extends RestApiError {
  constructor(message: string, options?: {
    path?: string
    parameter?: string
    expected?: unknown
    received?: unknown
    /** The HTTP status: a 4xx status is answered as given (413 titled Content Too Large); any other answers 400. */
    statusCode?: number
    cause?: unknown
  })
  code: 'REST_API_PAYLOAD'
  type: 'rest_api_payload'
  statusCode: number
  cause?: unknown
  path: string | undefined
  parameter: string | undefined
  details: { path: string | undefined; expected: unknown; received: unknown }
  toJSON(): SerializedError & Pick<RestApiPayloadError, 'code' | 'type' | 'statusCode' | 'path' | 'parameter' | 'details'>
}

export class RestApiFieldsetError extends RestApiError {
  constructor(options?: { field?: string; resourceType?: string })
  code: typeof REST_API_FIELDSET_ERROR_CODE
  type: 'rest_api_fieldset'
  statusCode: number
  details: { field?: string; resourceType?: string }
  toJSON(): SerializedError & Pick<RestApiFieldsetError, 'code' | 'type' | 'statusCode' | 'details'>
}

export class RestApiIncludeError extends RestApiError {
  /** maxDepth: the path is refused for being longer than this include depth limit. */
  constructor(options?: { path?: string; resourceType?: string; maxDepth?: number })
  code: typeof REST_API_INCLUDE_ERROR_CODE
  type: 'rest_api_include'
  statusCode: number
  details: { path?: string; resourceType?: string; maxDepth?: number }
  toJSON(): SerializedError & Pick<RestApiIncludeError, 'code' | 'type' | 'statusCode' | 'details'>
}

export class RestApiTemporalDataError extends RestApiError {
  constructor(options?: { field?: string; resourceType?: string; fieldType?: string; source?: string })
  code: typeof REST_API_TEMPORAL_DATA_ERROR_CODE
  type: 'rest_api_temporal_data'
  statusCode: number
  details: { field?: string; resourceType?: string; fieldType?: string; source: string }
  toJSON(): SerializedError & Pick<RestApiTemporalDataError, 'code' | 'type' | 'statusCode' | 'details'>
}

export class RestApiStructuredDataError extends RestApiError {
  constructor(options?: { field?: string; resourceType?: string; fieldType?: string; source?: string; cause?: unknown })
  code: typeof REST_API_STRUCTURED_DATA_ERROR_CODE
  type: 'rest_api_structured_data'
  statusCode: number
  cause?: unknown
  details: { field?: string; resourceType?: string; fieldType?: string; source: string }
  toJSON(): SerializedError & Pick<RestApiStructuredDataError, 'code' | 'type' | 'statusCode' | 'details'>
}

export class RestApiBulkWriteUnsupportedError extends RestApiError {
  constructor(options?: { resourceType?: string; operation?: string; reason?: string; hooks?: string[] })
  code: 'REST_API_BULK_WRITE_UNSUPPORTED'
  type: 'rest_api_bulk_write_unsupported'
  statusCode: 422
  /** `hooks` names the per-record hooks that caused the refusal; HTTP responses leave details out. */
  details: { resourceType?: string; operation?: string; reason?: string; hooks?: string[] }
  toJSON(): SerializedError & Pick<RestApiBulkWriteUnsupportedError, 'code' | 'type' | 'statusCode' | 'details'>
}

// Reports only how many requested records are missing or outside the caller's scope.
export class RestApiRecordsNotFoundError extends RestApiResourceError {
  constructor(options?: { resourceType?: string; missing?: number })
  subtype: 'not_found'
  details: { resourceType?: string; missing?: number }
}

export class RestApiBulkInsertIdsError extends RestApiError {
  constructor(options?: { resourceType?: string; expected?: number; verified?: number })
  code: 'REST_API_BULK_INSERT_IDS'
  type: 'rest_api_bulk_insert_ids'
  details: { resourceType?: string; expected?: number; verified?: number }
  toJSON(): SerializedError & Pick<RestApiBulkInsertIdsError, 'code' | 'type' | 'details'>
}

export class RestApiLockOutsideTransactionError extends RestApiValidationError {
  constructor(options?: { resourceType?: string; operation?: string })
  type: 'rest_api_lock_outside_transaction'
}

export class RestApiScopedQueryReadOnlyError extends RestApiError {
  constructor(options?: { resourceType?: string; method?: string })
  code: 'REST_API_SCOPED_QUERY_READ_ONLY'
  type: 'rest_api_scoped_query_read_only'
  details: { resourceType?: string; method?: string }
  toJSON(): SerializedError & Pick<RestApiScopedQueryReadOnlyError, 'code' | 'type' | 'details'>
}

export class RestApiRowLimitError extends RestApiError {
  constructor(options?: { resourceType?: string; rowLimit?: number; operation?: 'queryAll' | 'lockWhere' })
  code: 'REST_API_ROW_LIMIT'
  type: 'rest_api_row_limit'
  details: { resourceType?: string; rowLimit?: number; operation: 'queryAll' | 'lockWhere' }
  toJSON(): SerializedError & Pick<RestApiRowLimitError, 'code' | 'type' | 'details'>
}

export class RestApiWriteConflictError extends RestApiError {
  constructor(options?: { reason?: 'serialization' | 'deadlock' | 'lock_timeout' | 'busy' | 'schema_changed'; cause?: unknown })
  code: 'REST_API_WRITE_CONFLICT'
  type: 'rest_api_write_conflict'
  statusCode: 409
  cause?: unknown
  details: { reason?: 'serialization' | 'deadlock' | 'lock_timeout' | 'busy' | 'schema_changed' }
  toJSON(): SerializedError & Pick<RestApiWriteConflictError, 'code' | 'type' | 'statusCode' | 'details'>
}

export class RestApiPositionMaintenanceError extends RestApiError {
  constructor(options?: { resourceType?: string; field?: string; reason?: 'key_too_long' | 'invalid_key' })
  code: 'REST_API_POSITION_MAINTENANCE'
  type: 'rest_api_position_maintenance'
  statusCode: 409
  details: { resourceType?: string; field?: string; reason?: 'key_too_long' | 'invalid_key' }
  toJSON(): SerializedError & Pick<RestApiPositionMaintenanceError, 'code' | 'type' | 'statusCode' | 'details'>
}

export class RestApiDatabaseUnavailableError extends RestApiError {
  constructor(options?: { reason?: 'unreachable' | 'timeout'; cause?: unknown })
  code: 'REST_API_DATABASE_UNAVAILABLE'
  type: 'rest_api_database_unavailable'
  statusCode: 503
  cause?: unknown
  details: { reason?: 'unreachable' | 'timeout' }
  toJSON(): SerializedError & Pick<RestApiDatabaseUnavailableError, 'code' | 'type' | 'statusCode' | 'details'>
}

export class RestApiTransactionRolledBackError extends RestApiError {
  constructor()
  code: 'REST_API_TRANSACTION_ROLLED_BACK'
  type: 'rest_api_transaction_rolled_back'
  toJSON(): SerializedError & Pick<RestApiTransactionRolledBackError, 'code' | 'type'>
}
