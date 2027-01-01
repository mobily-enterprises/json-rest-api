import type { JsonApiDocument, JsonApiLinks, JsonApiRelationship, JsonApiResource } from '../../../../types/representations.js'
import type { SelectionParams } from '../../../../types/resource-methods.js'
import { RELATIONSHIPS_KEY } from '../querying-writing/knex-constants.js'
import { linkageOf, queryConstraint } from '../querying/query-constraint.js'
import type { TransactionContext } from '../../../../lib/transaction-types.js'
import type { Knex } from 'knex'

// Internal boundary types. Values remain unknown until their schema/driver owns conversion.
export type StorageRow = Record<string, unknown>
export type StorageQuery = Knex.QueryBuilder<StorageRow, StorageRow[]>
export type StorageDatabase = Knex<StorageRow, StorageRow[]>
export interface MandatoryQueryConstraint {
  scopeName: string
  values?: StorageRow
  idsQuery?: StorageQuery
  /** The caller's transaction holds row locks on the ids: read them as its locking reads see them. */
  locked?: boolean
}
export type SelectColumn = string | Knex.Raw<unknown> | StorageQuery | Record<string, string>
export type SelectColumns = SelectColumn[] | Record<string, string> | null | undefined
export type SelectTranslator = (field: string, alias?: string | null) => string
export type StorageNaming = 'snake_case' | 'exact'

export interface StorageConfig {
  naming?: 'snake' | 'snake_case' | 'snakeCase' | 'exact' | 'field' | 'verbatim'
  [option: string]: unknown
}

export interface StorageContext {
  scopeName?: string
  [key: string]: unknown
}

export interface StorageWriteOptions {
  context?: StorageContext | null
  operation?: string | null
  databaseClient?: string
}

export interface StorageSerializerDetails extends StorageWriteOptions {
  fieldName?: string
  columnName?: string
  definition: StorageFieldDefinition
  schemaInfo?: Partial<StorageSchemaInfo>
}

export interface StorageFieldDefinition {
  type?: string
  dataType?: string
  temporalPrecision?: number
  virtual?: boolean
  computed?: boolean
  hidden?: boolean
  normallyHidden?: boolean
  belongsTo?: string
  as?: string
  belongsToPolymorphic?: unknown
  actualField?: string
  isRelationship?: boolean
  storage?: {
    column?: string
    serialize?: (value: unknown, details: StorageSerializerDetails) => unknown
  }
  [option: string]: unknown
}

export interface FieldStorage {
  column: string
  serialize: NonNullable<StorageFieldDefinition['storage']>['serialize'] | null
  persisted: boolean
  definition: StorageFieldDefinition
}

export interface StorageInfo {
  idColumn: string
  storage: StorageConfig & { naming: StorageNaming }
  fields: Record<string, FieldStorage>
  columns: Record<string, string>
}

export interface CanonicalFieldSlot {
  slot: string
  slotType: string
  // The slot has a (tenant_id, resource, slot) index; belongsTo slots always do.
  indexed?: boolean
  alias?: string
  /** While an online slot move copies the field, the slot its writes also fill. */
  copySlot?: string
}

export interface CanonicalDescriptor {
  tenant: string
  resource: string
  idProperty?: string
  canonical: {
    tableName: string
    tenantColumn: string
    resourceColumn: string
    logicalIdColumn?: string
  }
  fields?: Record<string, CanonicalFieldSlot>
  schema?: Record<string, StorageFieldDefinition>
  /** The stored resource schema version this descriptor was read at; every write of a field names it. */
  schemaVersion?: number
  reverseAttributes?: Record<string, string>
  canonicalFieldMap?: Record<string, string | {
    slot?: string
    slotColumn?: string
    idSlot?: string
    typeSlot?: string
  }>
  belongsTo?: Record<string, { idColumn: string; typeColumn: string; target: string }>
  polymorphicBelongsTo?: Record<string, {
    typeField: string
    idField: string
    typeColumn?: string
    idColumn?: string
    types: string[]
  }>
}

export interface StorageSchemaInfo {
  tableName: string
  idProperty?: string
  schemaStructure: Record<string, StorageFieldDefinition>
  searchSchemaStructure?: Record<string, StorageFieldDefinition>
  computed?: Record<string, StorageFieldDefinition>
  storage?: StorageConfig
  storageInfo?: StorageInfo
  descriptor?: CanonicalDescriptor
  // A stored integer every library update advances by one.
  lockVersionField?: string
}

export interface ResourceConversionSchema extends StorageSchemaInfo {
  foreignKeyFields: ReadonlySet<string>
  schemaRelationships?: Record<string, StorageFieldDefinition & {
    belongsToPolymorphic?: { typeField: string; idField: string; types?: readonly string[] }
  }>
}

export interface ResourceConversionScope {
  vars: { schemaInfo: ResourceConversionSchema }
}

export interface StoragePartition {
  table: string
  column: string
  value: unknown
}

export interface StorageAdapter {
  isCanonical(): boolean
  // The partition of a shared table that holds this resource's rows, if it shares one.
  getPartition?(): StoragePartition | undefined
  getTableName(): string
  getIdColumn(): string
  translateColumn(field: string): string
  translateFilterValue(field: string, value: unknown): unknown
  translateCursorValue(field: string, value: unknown): unknown
  applyResourceScope(query: StorageQuery, tableAlias?: string): StorageQuery
  toStorageRow(attributes: StorageRow, options?: StorageWriteOptions): StorageRow
  getFieldValue(record: StorageRow | null | undefined, fieldName: string): unknown
  // Some internal callers pass a Knex instance through this option; neither handle is owned here.
  buildBaseQuery(options?: { transaction?: StorageDatabase | null; tableAlias?: string }): StorageQuery
  selectColumns(builder: StorageQuery, columns: SelectColumns): StorageQuery
}

export interface StorageAdapterOptions {
  knex: StorageDatabase
  schemaInfo: StorageSchemaInfo
}

export interface BaseStorageAdapterOptions {
  knex: StorageDatabase
  tableName: string
  idColumn: string
  translateColumn: StorageAdapter['translateColumn']
  translateFilterValue?: StorageAdapter['translateFilterValue']
  translateCursorValue?: StorageAdapter['translateCursorValue']
  applyResourceScope?: StorageAdapter['applyResourceScope']
  toStorageRow?: StorageAdapter['toStorageRow']
  getFieldValue?: StorageAdapter['getFieldValue']
  isCanonical?: boolean
  partition?: StoragePartition
}

export interface StorageHookParams {
  context?: {
    knexQuery?: { scopeName?: string; tableName?: string; storageAdapter?: StorageAdapter }
    storageAdapter?: StorageAdapter
  }
}

export interface StorageResource {
  vars?: { schemaInfo?: StorageSchemaInfo; storageAdapter?: StorageAdapter }
}

export interface StorageAdapterLookupOptions {
  knex: StorageDatabase
  getResource: (scopeName: string) => StorageResource | null | undefined
}

// Hook state may be cleared; entering filtering always requires a live builder.
export interface QueryFilteringState {
  query?: StorageQuery | null
  filters?: Record<string, unknown>
  schemaInfo?: StorageSchemaInfo
  scopeName?: string
  tableName?: string
  db?: StorageDatabase
  queryPurpose?: string
  adapter?: StorageAdapter
  storageAdapter?: StorageAdapter
  isAnyApi?: boolean
}

// Attributes have passed setters; their values need not be public JSON values.
export interface StorageInputRecord {
  data: {
    id?: string | number
    type?: string
    attributes?: StorageRow
    relationships?: Record<string, unknown>
  }
}

export interface DataWriteContext extends TransactionContext, StorageContext {
  db: StorageDatabase
  schemaInfo: DataOperationSchema
  storageAdapter?: StorageAdapter
  inputRecord: StorageInputRecord
}

export interface DataIdentityContext extends TransactionContext, StorageContext {
  db: StorageDatabase
  schemaInfo: DataOperationSchema
  storageAdapter?: StorageAdapter
  id: string | number
}

export interface DataWriteHelpers<UpdateResult, DeleteResult> {
  dataExists: (request: { scopeName: string, context: DataIdentityContext }) => Promise<boolean>
  // POST preserves backend-dependent insert results; do not assume a scalar type here.
  dataPost: (request: { scopeName: string, context: DataWriteContext }) => Promise<unknown>
  dataPut: (request: {
    scopeName: string
    context: DataWriteContext & DataIdentityContext & { isCreate: boolean }
  }) => Promise<UpdateResult>
  dataPatch: (request: {
    scopeName: string
    context: DataWriteContext & DataIdentityContext
    // The caller's scope as a query of the ids it may write (see recordScope): the UPDATE finds the row itself, in it,
    // with no read first.
    scope?: StorageQuery
    // The error when the UPDATE finds no row; storage's own not-found error by default.
    notFound?: (scopeName: string, id: string | number) => Error
  }) => Promise<UpdateResult>
  dataDelete: (request: { scopeName: string, context: DataIdentityContext, scope?: StorageQuery }) => Promise<DeleteResult>
}

export type OrdinaryDataWriteHelpers = DataWriteHelpers<void, { success: true }>
export type CanonicalDataWriteHelpers = DataWriteHelpers<number, number>

// Read helpers assemble resource-shaped values before final output normalization.
export interface DataResource extends JsonApiResource {
  __$jsonrestapi_computed_deps$__?: string[]
}

export type DataDocument<T> = JsonApiDocument<T>

export interface DataStorageRow extends StorageRow {
  [RELATIONSHIPS_KEY]?: Record<string, JsonApiRelationship>
}

export interface DataReadContext extends TransactionContext, StorageContext {
  scopeName: string
  [queryConstraint]?: MandatoryQueryConstraint
  [linkageOf]?: string
  db: StorageDatabase
  schemaInfo: DataOperationSchema
  storageAdapter?: StorageAdapter
  id?: string | number
  queryParams?: {
    filters?: StorageRow
    fields?: SelectionParams['fields']
    include?: string[]
    sort?: string[]
    page?: { size?: number; number?: number; before?: string; after?: string }
  }
  // Replaces the resource's queryMaxLimit for this query (a server caller's query param).
  pageSizeLimit?: number
  knexQuery?: QueryFilteringState | null
  computedDependencies?: string[]
  returnMeta?: {
    queryString?: string
    paginationMeta?: object
    paginationLinks?: JsonApiLinks | null
    [key: string]: unknown
  }
  sortableFields?: string[]
}

export interface DataReadRequest {
  scopeName: string
  context: DataReadContext
  runHooks?: (name: 'knexQueryFiltering') => unknown | Promise<unknown>
}

export type QueryBuilderResult = StorageQuery | { query: QueryBuilderResult }

export interface DataMinimalRequest extends DataReadRequest {
  filters?: StorageRow
  queryPurpose?: string
  /** The caller's transaction holds row locks on the ids (or the record), so read them as its locking reads see them. */
  locked?: boolean
  /**
   * With ids: lock the rows this read returns, in id order, in the same statement
   * (`FOR UPDATE` when exclusive, else `FOR KEY SHARE` on PostgreSQL with keyShare,
   * else a shared lock). The scope stays in a subquery, whose rows it does not lock.
   */
  lock?: { exclusive?: boolean, keyShare?: boolean }
  /** Read only the ids, as `{ type, id }` records without attributes (of one record: one, or null). */
  idsOnly?: boolean
  applyQueryFilters?: (params: QueryFilteringState & { query: StorageQuery }) => Promise<{ query: QueryBuilderResult } | null | undefined>
}

export interface DataMinimalReader {
  (request: DataMinimalRequest & { ids: Array<string | number> }): Promise<DataResource[]>
  (request: DataMinimalRequest & {
    ids?: undefined
    context: DataReadContext & { id: string | number }
  }): Promise<DataResource | null>
}

export interface DataReadHelpers<GetResult> {
  dataGetMinimal: DataMinimalReader
  dataGet: (request: DataReadRequest & {
    context: DataReadContext & { id: string | number }
    // Apply the row filters in this read, when no minimal read preceded it.
    scoped?: boolean
  }) => Promise<GetResult>
  // dataGet({ scoped: true }), for storages that support it.
  dataGetScoped?: (request: DataReadRequest & {
    runHooks: NonNullable<DataReadRequest['runHooks']>
    context: DataReadContext & { id: string | number }
  }) => Promise<GetResult>
  dataQuery: (request: DataReadRequest & {
    runHooks: NonNullable<DataReadRequest['runHooks']>
    context: DataReadContext & {
      queryParams: NonNullable<DataReadContext['queryParams']>
    }
  }) => Promise<DataDocument<DataResource[]>>
  // The plan comes from compileAggregateRequest; filters are in context.queryParams.
  dataAggregate: (request: DataReadRequest & {
    runHooks: NonNullable<DataReadRequest['runHooks']>
    context: DataReadContext & {
      queryParams: NonNullable<DataReadContext['queryParams']>
    }
    plan: AggregatePlan
  }) => Promise<AggregateResult>
}

// Compiled by compileAggregateRequest: outputs carry SQL aliases.
export interface AggregatePlan {
  scopeName: string
  // Buckets carry their period and zone; their SQL is written per dialect.
  groups: Array<{
    name: string; field: string; definition: StorageFieldDefinition; alias: string
    bucket?: 'day' | 'week' | 'month' | 'year'
    timezone?: { kind: 'utc' } | { kind: 'offset'; minutes: number } | { kind: 'named'; name: string }
  }>
  // where: the conditions of a conditional measure, ANDed inside a CASE.
  // multiply: the factors of a sum or avg of a product; field is then null.
  measures: Array<{
    name: string; fn: 'count' | 'countDistinct' | 'sum' | 'avg' | 'min' | 'max'; field: string | null; definition: StorageFieldDefinition | null; alias: string
    multiply?: Array<{ field: string; definition: StorageFieldDefinition }>
    where: Array<{ field: string; definition: StorageFieldDefinition; operator: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'notIn'; value: unknown }> | null
  }>
  sort: Array<{ alias: string; direction: 'asc' | 'desc' }>
  page: { size: number; number: number } | null
}
export interface AggregateResult {
  data: Array<Record<string, unknown>>
  meta?: { page: { size: number; number: number; hasMore: boolean } }
}

export type OrdinaryDataReadHelpers = DataReadHelpers<DataDocument<DataResource>>
export type CanonicalDataReadHelpers = DataReadHelpers<DataDocument<DataResource> | null>

export interface DatabaseInfo {
  client: string
  version: string
  /** MySQL and MariaDB: the server's max_allowed_packet, the longest statement it takes. */
  maxAllowedPacket?: number
  /** MariaDB: the server's in_predicate_conversion_threshold, the shortest IN list it turns into a join (0: none). */
  inPredicateConversionThreshold?: number
  error?: string
}

export interface CapabilityLogger {
  warn(message: string, details: unknown): unknown
  info?(message: string, details: unknown): unknown
}

export type InsertResultMode = 'insert-id' | 'rows' | 'driver-defined'

export interface TemporalStorageCapabilities {
  dateMinYear: number
  dateTimeMinYear: number
  maxYear: number
  dateTimeFractionDigits: number
  timeFractionDigits: number | null
}

export interface SchemaCapabilities {
  recognizedDialect: boolean
  fieldAlteration: 'standalone' | 'sqlite-rebuild' | 'transaction'
  callerFieldAlteration: 'forbidden' | 'foreign-keys-off' | 'savepoint'
  temporalColumnFractionDigits: number | null
  setValues: boolean
}

export interface SerializationCapabilities {
  readonly customSerializerResult: 'synchronous'
  readonly structuredTypes: readonly string[]
  readonly structuredEncoding: 'json'
  readonly wholeDocumentPredicates: false
}

export interface RelationshipCapabilities {
  readonly attributeKinds: readonly string[]
  readonly declaredCardinalities: {
    readonly hasOne: 'one'
    readonly hasMany: 'many'
    readonly manyToMany: 'many'
  }
}

export interface DatabaseCapabilities {
  dbInfo: DatabaseInfo
  windowFunctions: boolean
  insertResult: InsertResultMode
  serialization: SerializationCapabilities
  relationships: RelationshipCapabilities
  temporal: { native: TemporalStorageCapabilities; text: TemporalStorageCapabilities }
  schema: SchemaCapabilities
}

export interface PivotRelationship {
  through: string
  foreignKey: string
  otherKey: string
}

export interface RelatedQueryRequest {
  scopeName: string
  context: TransactionContext & { db: StorageDatabase; id: string | number; relationshipName: string }
  relDef: PivotRelationship
}

// Wrap thenable builders so awaiting the helper does not execute its subquery.
export type DataRelatedIdsQuery = (request: RelatedQueryRequest) => Promise<{ query: StorageQuery }>
export type CanonicalDataRelatedIdsQuery = (request: Omit<RelatedQueryRequest, 'relDef'> & { relDef?: unknown }) => Promise<{ query: StorageQuery }>

export interface CanonicalLinkContext extends TransactionContext {
  db?: StorageDatabase
  id: string | number
}

export interface CanonicalLinkRequest {
  scopeName: string
  relName: string
  context: CanonicalLinkContext
}

export interface CanonicalLinkMutation extends CanonicalLinkRequest {
  relData: Array<{ type: string; id: string | number }>
  relDef?: unknown
}

export interface CanonicalLinkHelpers {
  attachMany(request: CanonicalLinkMutation): Promise<void>
  // `hiddenTargets` answers, for each page of targets a replacement would unlink, those whose links stay.
  syncMany(request: CanonicalLinkMutation & { isUpdate: boolean, hiddenTargets?: (ids: string[]) => Promise<string[]> }): Promise<void>
  removeMany(request: CanonicalLinkMutation): Promise<void>
  listMany(request: CanonicalLinkRequest): Promise<Array<{ type: string; id: string | null }>>
  fetchManyToManyRows(request: {
    scopeName: string
    relName: string
    parentIds: Array<string | number>
    context: Omit<CanonicalLinkContext, 'id'>
  }): Promise<Array<{ parentId: string; childId: string; childType: string }>>
}

export interface DataOperationSchema extends ResourceConversionSchema {
  idProperty: string
  queryFields?: Record<string, import('../querying-writing/query-field-types.js').CompiledQueryField>
}

export interface DataOperationScope {
  checkPermissions(request: { method: 'query', originalContext: DataReadContext }): Promise<unknown>
  applyQueryFilters(request: QueryFilteringState, context: DataReadContext): Promise<{ query: QueryBuilderResult } | null | undefined>
  name?: string
  scopeName?: string
  vars: {
    schemaInfo: DataOperationSchema
    defaultSort?: string[]
    enablePaginationCounts?: boolean
    queryDefaultLimit?: number
    queryMaxLimit?: number
    [option: string]: unknown
  }
}

export interface DataOperationApi {
  resources: Record<string, DataOperationScope>
  knex: { instance: StorageDatabase, capabilities?: DatabaseCapabilities }
}

export interface DataSortDescriptor {
  field: string
  direction: string
  column?: string
  resultColumn?: string
  actualField?: string
  referenceField?: string
  definition?: StorageFieldDefinition | null
  isRelationship: boolean
  /** False when the column cannot hold NULL: it then sorts and pages without a null placement. */
  nullable?: boolean
  queryFieldRuntime?: import('../querying-writing/query-field-types.js').ProjectionRuntime
}

export interface DataSortRequest {
  query: StorageQuery
  sort?: unknown
  schemaInfo: StorageSchemaInfo
  sortableFields?: string[]
  storageAdapter: StorageAdapter
  defaultSort?: string[]
  scopeName: string
  context: DataReadContext
  before?: boolean
  queryFieldRuntimeByField: Map<string, import('../querying-writing/query-field-types.js').ProjectionRuntime>
}

export interface OrdinaryDataDependencies {
  api: DataOperationApi
  scopes: Record<string, DataOperationScope>
  knex: StorageDatabase
  log: import('../../../../types/runtime.js').RuntimeLogger
  getScopeStorageAdapter(scopeName: string): StorageAdapter | null
}

export interface DataCursorOptions {
  schemaInfo?: StorageSchemaInfo | null
  definitions?: Record<string, StorageFieldDefinition | null | undefined>
  before?: boolean
}

export interface CanonicalDataDependencies {
  api: DataOperationApi
  knex: StorageDatabase
  getScopeStorageAdapter(scopeName: string): StorageAdapter | null
  getDescriptor(scopeName: string): CanonicalDescriptor
  linkStore: {
    invalidateDeletedLinkTargets(scopeName: string, context: DataIdentityContext, lockRow: () => Promise<void>): Promise<void>
    deleteResourceLinks(request: { descriptor: CanonicalDescriptor, scopeName: string, ids: Array<string | number>, db: StorageDatabase }): Promise<void>
  }
  buildIncludes(request: { parentResources: DataResource[], descriptor: CanonicalDescriptor, context: DataReadContext }): Promise<DataResource[]>
  /** Reverse and many-to-many default linkage, its reads sent together. */
  attachLinkage(request: { resources: DataResource[], descriptor: CanonicalDescriptor, context: DataReadContext, only?: string }): Promise<void>
  applyBuiltInAnyApiQueryFilters(context: DataReadContext): Promise<void>
}

export interface CanonicalDataSortRequest {
  query: StorageQuery
  sort?: string[]
  descriptor: CanonicalDescriptor
  scope: DataOperationScope
  tableAlias: string
  context: DataReadContext
  before?: boolean
  queryFieldRuntimeByField: Map<string, import('../querying-writing/query-field-types.js').ProjectionRuntime>
}
