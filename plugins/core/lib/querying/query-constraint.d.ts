import type { MandatoryQueryConstraint, StorageAdapter, StorageQuery } from '../storage/storage-types.js'

export type { MandatoryQueryConstraint } from '../storage/storage-types.js'
export declare const queryConstraint: unique symbol
/** A get serving getRelationship loads default linkage for that one relationship only. */
export declare const linkageOf: unique symbol

export declare function applyQueryConstraint(options: {
  query: StorageQuery
  context: { [queryConstraint]?: MandatoryQueryConstraint }
  scopeName: string
  storageAdapter: StorageAdapter
  tableName: string
}): void

export declare const writeConditions: unique symbol
/** A condition value meaning "any owner but not the shared (NULL) rows". */
export declare const ANY_OWNER: unique symbol

/** Records that a write of `scopeName` must still find `field` equal to `value`. */
export declare function recordWriteCondition(context: { [writeConditions]?: Record<string, Record<string, unknown>> }, scopeName: string, field: string, value: unknown): void

/** Whether the scoped reads of `scopeName` recorded any write condition on `context`. */
export declare function hasWriteConditions(context: { [writeConditions]?: Record<string, Record<string, unknown>> }, scopeName: string): boolean

/** Repeats the ownership conditions the scoped reads of `scopeName` recorded on `context`. */
export declare function applyWriteConditions<Query extends StorageQuery>(options: {
  query: Query
  context: { [writeConditions]?: Record<string, Record<string, unknown>> }
  scopeName: string
  storageAdapter: StorageAdapter
  tableName: string
}): Query

/** Whether the scope's reads under this context's constraint take shared locks: a locked constraint, on MySQL or MariaDB. */
export declare function readsLockedRows(context: { [queryConstraint]?: MandatoryQueryConstraint }, scopeName: string, db: import('knex').Knex): boolean
