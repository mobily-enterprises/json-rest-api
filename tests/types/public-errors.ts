import {
  RestApiWriteError, RestApiValidationError, RestApiResourceError,
  RestApiVersionConflictError, RestApiPreconditionFailedError,
  RestApiPayloadError, RestApiFieldsetError, RestApiIncludeError,
  RestApiTemporalDataError, RestApiUniqueViolationError, RestApiLockOutsideTransactionError
} from '../../types/errors.js'

const stale: RestApiResourceError = new RestApiVersionConflictError({ resourceType: 'items', resourceId: '1' })
const taken: RestApiResourceError = new RestApiUniqueViolationError({ resourceType: 'contacts', resourceId: '7', field: 'email', value: 'ann@example.com' })
const takenCode: 'REST_API_UNIQUE_VIOLATION' = new RestApiUniqueViolationError().code
const takenField: string | undefined = new RestApiUniqueViolationError({ field: 'email' }).details.field
const takenFields: string[] | undefined = new RestApiUniqueViolationError({ resourceType: 'memberships', fields: ['workspace_id', 'user_id'] }).details.fields
const takenAt: string | undefined = new RestApiUniqueViolationError({ field: 'user_id', relationships: { user_id: 'user' }, index: 1, path: 'data.1.relationships.user.data' }).details.path
const missingLink: string | undefined = new RestApiResourceError('Missing', { subtype: 'not_found', relationship: 'tag', index: 2, path: 'data.2.relationships.tag.data' }).details.relationship
void [taken, takenCode, takenField, takenFields, takenAt, missingLink]
const http: RestApiResourceError = new RestApiPreconditionFailedError({ resourceId: 1 })
const wrapped = new RestApiWriteError('Write failed', { cause: stale, transactionOutcome: 'rolledBack' })
const validation = new RestApiValidationError('Invalid', { violations: [{ field: 'name', rule: 'required', message: 'Required' }] })
const json: string = JSON.stringify([
  http.toJSON(), wrapped.toJSON(), validation.toJSON(),
  new RestApiPayloadError('Invalid', { received: null, cause: 42 }).toJSON(),
  new RestApiFieldsetError({ field: 'name' }).toJSON(),
  new RestApiIncludeError({ path: 'children' }).toJSON(),
  new RestApiTemporalDataError({ source: 'getter', fieldType: 'date' }).toJSON()
])
void json

// @ts-expect-error TS2554 The runtime requires an explicit valid transaction outcome.
new RestApiWriteError('Missing outcome')
// @ts-expect-error TS2322 Outcomes are the documented finite states.
new RestApiWriteError('Invalid outcome', { transactionOutcome: 'failed' })
// @ts-expect-error TS2540 The transaction outcome is not writable at runtime.
wrapped.transactionOutcome = 'committed'
// @ts-expect-error TS18046 A captured cause is unknown until narrowed.
wrapped.cause.message
// @ts-expect-error TS18046 Forwarded cause fields are not guaranteed strings.
wrapped.code.toLowerCase()
// @ts-expect-error TS2322 Resource identifiers cannot be arrays.
new RestApiPreconditionFailedError({ resourceId: ['1'] })
void new RestApiPreconditionFailedError({ resourceType: 'items', resourceId: '1', reason: 'missing' })
// @ts-expect-error TS2322 A precondition fails as stale or missing.
new RestApiPreconditionFailedError({ reason: 'gone' })
// @ts-expect-error TS2741 Validation violations need a message and field.
new RestApiValidationError('Invalid', { violations: [{ field: 'name' }] })

// A lock read outside a transaction is a validation error with its own type.
const lockError = new RestApiLockOutsideTransactionError({ resourceType: 'jobs', operation: 'lockByIds' })
const lockType: 'rest_api_lock_outside_transaction' = lockError.type
const lockAsValidation: RestApiValidationError = lockError
const validationType: 'rest_api_validation' | 'rest_api_lock_outside_transaction' = validation.type
void [lockType, lockAsValidation, validationType]
