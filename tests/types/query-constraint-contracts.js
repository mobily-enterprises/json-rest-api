// @ts-check
import { ANY_OWNER, applyQueryConstraint, hasWriteConditions, queryConstraint, recordWriteCondition, writeConditions } from '../../plugins/core/lib/querying/query-constraint.js'
/** @import { StorageAdapter, StorageQuery } from '../../plugins/core/lib/storage/storage-types.js' */

/** @param {StorageAdapter} storageAdapter @param {StorageQuery} query */
export function checkQueryConstraintContracts (storageAdapter, query) {
  const options = { query, storageAdapter, scopeName: 'items', tableName: 'items' }
  applyQueryConstraint({ ...options, context: {} })
  applyQueryConstraint({ ...options, context: { [queryConstraint]: { scopeName: 'items', values: { ownerId: '1', discriminator: null } } } })
  applyQueryConstraint({ ...options, context: { [queryConstraint]: { scopeName: 'items', idsQuery: query.clone().select('id') } } })
  // @ts-expect-error TS2418 Membership targets must identify their resource.
  applyQueryConstraint({ ...options, context: { [queryConstraint]: { values: { id: '1' } } } })
  // @ts-expect-error TS2740 Subqueries must remain builders, not executed rows.
  applyQueryConstraint({ ...options, context: { [queryConstraint]: { scopeName: 'items', idsQuery: [{ id: '1' }] } } })
  // @ts-expect-error TS2740 A promise is not an unexecuted membership builder.
  applyQueryConstraint({ ...options, context: { [queryConstraint]: { scopeName: 'items', idsQuery: Promise.resolve([]) } } })
  // @ts-expect-error TS2322 Mandatory values are a logical field/value map.
  applyQueryConstraint({ ...options, context: { [queryConstraint]: { scopeName: 'items', values: ['1'] } } })
  // @ts-expect-error TS2322 Scope identifiers are strings.
  applyQueryConstraint({ ...options, scopeName: 1, context: {} })
  // @ts-expect-error TS2740 Translation requires the existing storage adapter contract.
  applyQueryConstraint({ ...options, storageAdapter: {}, context: {} })

  const writeContext = {}
  recordWriteCondition(writeContext, 'items', 'ownerId', ANY_OWNER)
  /** @type {boolean} */
  const conditioned = hasWriteConditions(writeContext, 'items')
  /** @type {Record<string, Record<string, unknown>> | undefined} */
  const recorded = /** @type {{ [writeConditions]?: Record<string, Record<string, unknown>> }} */ (writeContext)[writeConditions]
  // @ts-expect-error TS2345 Write conditions are recorded per resource name.
  recordWriteCondition(writeContext, 1, 'ownerId', ANY_OWNER)
  return { conditioned, recorded }
}
