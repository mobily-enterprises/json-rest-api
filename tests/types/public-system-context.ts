import { createSystemContext, isSystemContext } from '../../index.js'
import {
  RestApiRecordsNotFoundError, RestApiRowLimitError, RestApiBulkWriteUnsupportedError,
  RestApiBulkInsertIdsError, RestApiScopedQueryReadOnlyError
} from '../../types/errors.js'

// The system context keeps the caller's values and adds the flag and its reason.
const system = createSystemContext('nightly export', { tenantId: 7 })
const flag: true = system.system
const reason: string = system.systemReason
const tenant: number = system.tenantId
const checked: boolean = isSystemContext(system)
void [flag, reason, tenant, checked]

// @ts-expect-error TS2554 A system context always names its reason.
createSystemContext()

const missing: number | undefined = new RestApiRecordsNotFoundError({ missing: 2 }).details.missing
const notFound: 'not_found' = new RestApiRecordsNotFoundError().subtype
const rowLimit = new RestApiRowLimitError({ rowLimit: 10, operation: 'lockWhere' })
const operation: 'queryAll' | 'lockWhere' = rowLimit.details.operation
const rowCode: 'REST_API_ROW_LIMIT' = rowLimit.code
const bulk = new RestApiBulkWriteUnsupportedError({ hooks: ['beforeDataCallPatch'] })
const bulkStatus: 422 = bulk.statusCode
const bulkHooks: string[] | undefined = bulk.details.hooks
const idsCode: 'REST_API_BULK_INSERT_IDS' = new RestApiBulkInsertIdsError({ expected: 3, verified: 2 }).code
const readOnlyCode: 'REST_API_SCOPED_QUERY_READ_ONLY' = new RestApiScopedQueryReadOnlyError({ method: 'del' }).code
void [missing, notFound, operation, rowCode, bulkStatus, bulkHooks, idsCode, readOnlyCode]

// @ts-expect-error TS2322 The row limit names one of its two operations.
new RestApiRowLimitError({ operation: 'other' })
// @ts-expect-error TS2322 The missing count is a number, never the requested identifiers.
new RestApiRecordsNotFoundError({ missing: ['1', '2'] })
