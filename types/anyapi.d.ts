import type { Knex } from 'knex'

export type AnyapiSlotPool = 'string' | 'number' | 'boolean' | 'date' | 'json' | 'belongsTo'
export type AnyapiSlotCounts = Partial<Record<AnyapiSlotPool, number>>
// Pools whose slots can carry a (tenant_id, resource, slot) index.
export type AnyapiIndexedSlotPool = 'string' | 'number' | 'boolean' | 'date'
export type AnyapiIndexedSlotCounts = Partial<Record<AnyapiIndexedSlotPool, number>>

export interface AnyapiSchemaOptions {
  slots?: AnyapiSlotCounts
  // Fields declared `indexed: true` take these slots.
  indexedSlots?: AnyapiIndexedSlotCounts
}

export interface AnyapiSchemaChange {
  tenant: string
  resource: string
  version: number
}

export interface AnyapiRegistryOptions {
  knex: Knex
  log?: Partial<Record<'debug' | 'info' | 'warn' | 'error', (...args: unknown[]) => unknown>>
  // Descriptors cached across every tenant API that shares the registry.
  cacheSize?: number
}

export interface AnyapiTransactionOptions {
  transaction?: Knex.Transaction
}

// A resource's stored mapping: its fields' slots, relationships and schema version.
export type AnyapiDescriptor = Record<string, unknown>

export interface AnyapiResourceRegistration {
  tenant: string
  resource: string
  schema: Record<string, unknown>
  relationships?: Record<string, unknown>
  canonicalFieldMap?: Record<string, unknown> | null
  // The option name refusals of canonicalFieldMap cite; a plugin passes the resource option it maps onto it.
  canonicalFieldMapLabel?: string
  idProperty?: string
  // The uncompiled declaration stored for servers that load the resource.
  declaration?: Record<string, unknown>
}

export interface AnyapiFieldAllocation {
  definition: Record<string, unknown>
  declaration?: Record<string, unknown>
  // An explicit slot column, such as 'string_3'.
  canonicalField?: string | Record<string, unknown>
}

/** Canonical metadata shared by tenant APIs that use one Knex instance. */
export class AnyapiRegistry {
  constructor(options: AnyapiRegistryOptions)
  readonly knex: Knex
  readonly cacheSize: number
  ensureSchema(options?: AnyapiSchemaOptions): Promise<void>
  getCapabilities(log?: AnyapiRegistryOptions['log']): Promise<Record<string, unknown>>
  // The slot columns any_records has, by pool, indexed ones under `indexed`.
  getSlotPools(options?: { db?: Knex | Knex.Transaction; refresh?: boolean }): Promise<Record<string, unknown>>
  register(definition: AnyapiResourceRegistration, options?: AnyapiTransactionOptions): Promise<{ descriptor: AnyapiDescriptor; changed: boolean }>
  registerResource(definition: AnyapiResourceRegistration, options?: AnyapiTransactionOptions): Promise<AnyapiDescriptor>
  allocateField(params: { tenant: string; resource: string; fieldName: string; canonicalFieldLabel?: string } & AnyapiFieldAllocation, options?: AnyapiTransactionOptions): Promise<AnyapiDescriptor>
  // Several fields under one lock and one schema version.
  // `canonicalFieldLabel` is the option name refusals of a field's canonicalField cite (default 'canonicalField'); a plugin passes its own.
  allocateFields(params: { tenant: string; resource: string; fields: Record<string, AnyapiFieldAllocation>; searchSchema?: Record<string, unknown>; canonicalFieldLabel?: string }, options?: AnyapiTransactionOptions): Promise<AnyapiDescriptor>
  getDescriptor(tenant: string, resource: string, options?: AnyapiTransactionOptions & { bypassCache?: boolean }): Promise<AnyapiDescriptor | null>
  listResources(tenant?: string): Promise<Array<{ tenant: string; resource: string }>>
  // The tenant's stored descriptors (only `resources` when given), one statement per registry table; cached unless read in `transaction`.
  listDescriptors(tenant: string, options?: AnyapiTransactionOptions & { resources?: string[] }): Promise<AnyapiDescriptor[]>
  getSchemaVersion(tenant: string, resource: string, options?: AnyapiTransactionOptions): Promise<number | null>
  // Retired fields keep their slots and values and reject new writes.
  retireFields(params: { tenant: string; resource: string; fields: string[] }, options?: AnyapiTransactionOptions): Promise<Record<string, unknown>>
  // Moves a stored field into a free indexed or plain slot, values included, by default in one transaction:
  // every write to the resource waits until it commits, a time that grows with the resource's records.
  // `online: true` copies in batches while writes go on, then switches under a short lock; run again, it finishes a stopped move.
  moveFieldSlot(params: AnyapiFieldSlotMove, options?: AnyapiFieldSlotMoveOptions): Promise<Record<string, unknown>>
  invalidateDescriptor(tenant: string, resource: string): void
}

export type AnyapiFieldSlotMoveOptions =
  | (AnyapiTransactionOptions & { online?: false })
  | {
      online: true
      // Records per copy or clear statement (default 1000).
      batchSize?: number
      // Awaited after each batch and after the switch; a failure stops the move, which the next online run finishes.
      onProgress?: (step: { phase: 'copy' | 'verify' | 'clear'; records: number }) => unknown
      transaction?: never
    }

export interface AnyapiFieldSlotMove {
  tenant: string
  resource: string
  field: string
  // true moves the field into an indexed slot, false into a plain one.
  indexed: boolean
}

/**
 * Change a stored field's `indexed` setting: run from a migration before registering the new declaration.
 * By default every write to the resource waits for the whole move, which grows with the resource's records;
 * with `{ online: true }` writes go on, waiting only for its short steps under the resource's lock.
 */
export function moveAnyApiFieldSlot(knex: Knex, params: AnyapiFieldSlotMove, options?: AnyapiFieldSlotMoveOptions): Promise<Record<string, unknown>>

/** Create or upgrade the canonical tables; counts only ever add slot columns. */
export function ensureAnyApiSchema(knex: Knex, options?: AnyapiSchemaOptions): Promise<void>

/**
 * On MySQL and MariaDB, narrow an older `any_records.tenant_id` and `resource` to VARCHAR(64), refusing while a row
 * holds a longer value. MySQL copies the table and holds its writes meanwhile. Resolves whether it changed them.
 */
export function narrowAnyApiKeyColumns(knex: Knex): Promise<boolean>
