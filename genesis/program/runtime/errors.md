# Error classes and diagnostic formatting

Callers and transports need to tell a bad payload from a missing record, a conflict or a broken write without parsing messages. This boundary defines the library's typed errors, each with a stable `code`, `type` and structured `details`, and a bounded formatter for logging any thrown value safely.

## Sources

- Main: `lib/rest-api-errors.js`
- `lib/error-formatter.js`

## Public contract

- `RestApiError(message, code)`: base class; sets `name` to the class name and `code` (default `REST_API_ERROR`). All classes below extend it and most define `toJSON()` returning `name`, `message`, `code`, `type`, `details` and any `statusCode`, never `stack` (so an application that sends one to a client sends no stack; `formatError` reads the stack itself for logs).
- `RestApiValidationError(message, { fields, violations })`: code `REST_API_VALIDATION`; `details.fields` and `details.violations` (`{ field, rule?, message }`). Transports map it to 422.
- `RestApiResourceError(message, { subtype, resourceType, resourceId })`: code `REST_API_RESOURCE`; `subtype` is e.g. `not_found`, `conflict`, `forbidden`. Subclasses: `RestApiVersionConflictError` (`REST_API_VERSION_CONFLICT`, subtype `conflict`), `RestApiUniqueViolationError` (`REST_API_UNIQUE_VIOLATION`, type `rest_api_unique_violation`, subtype `conflict`, `details: { resourceType, resourceId, field, value }`, or, constructed with `fields` naming several, `details: { resourceType, resourceId, fields }` and a message naming them all; a write clashing with a declared unique field in either storage mode or a unique `indexes` entry on table storage, or an AnyAPI schema change; never retried), `RestApiPreconditionFailedError` (`REST_API_PRECONDITION_FAILED`, subtype `precondition_failed`), `RestApiRecordsNotFoundError` (subtype `not_found`, reports only the `missing` count so it does not reveal which identifiers exist).
- `RestApiPayloadError(message, { path, parameter, expected, received, statusCode = 400, cause })`: malformed documents or parameters.
- `RestApiFieldsetError` and `RestApiIncludeError`: invalid sparse fieldsets or include paths, `statusCode` 400, codes exported as `REST_API_FIELDSET_ERROR_CODE` and `REST_API_INCLUDE_ERROR_CODE`.
- `RestApiTemporalDataError`: stored or enriched temporal value breaks the field's contract, `statusCode` 500, code `REST_API_TEMPORAL_DATA_ERROR_CODE`.
- `RestApiWriteError(message, { cause, transactionOutcome })`: code `REST_API_WRITE`; `transactionOutcome` must be one of `none`, `pending`, `committed`, `rolledBack`, `unknown` (else `TypeError`). Copies `code`, `type`, `subtype`, `details`, `statusCode`, `status`, `path`, `parameter`, `validation` from the cause when readable, keeping the cause non-enumerable.
- `RestApiBulkWriteUnsupportedError` (`statusCode` 422, `details.reason`, optional `hooks`): a many-row operation cannot run as one statement per chunk; there is no per-row fallback.
- `RestApiBulkInsertIdsError`: MySQL could not verify generated ids; the transaction rolls back and the call is safe to retry.
- `RestApiLockOutsideTransactionError` (a validation error): row locks need a transaction from `api.transaction`.
- `RestApiScopedQueryReadOnlyError`: a scoped query was asked to write or lock.
- `RestApiRowLimitError`: `queryAll` (or another operation) matched more than `rowLimit` rows.
- Formatting: `formatError(error, { includeStack, maxDepth, redactFields })` returns a plain object with `name`, `message`, optional `stack`, `toJSON()` output, enumerable fields and key fields (`code`, `type`, `details`, `violations`, `cause`...); `formatErrorString` pretty-prints it; `formatErrorSummary` gives one line with code, violations and fields; `formatDiagnosticValue` serializes any value. Output is bounded (node, text and entry budgets, `[Truncated]` markers), survives throwing getters and circular references, and replaces redacted fields with `[Redacted]`. A thrown primitive (string, number, bigint, symbol) formats as `{ name: 'Error', message: String(value) }`, and its summary is that text.

## Implementation map

- `createDiagnosticFormatter` holds the per-call budgets and redaction set; binary thrown values are described via `getBinaryDiagnostic` from `lib/error-context.js`.
