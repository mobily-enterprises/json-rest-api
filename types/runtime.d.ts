import type { DiagnosticLogger, DiagnosticWriter } from '../lib/logger-types.js'
import type { TransactionMethods } from './transactions.js'
import type { ResourceFormat, WriteReturning } from './representations.js'
import type { ResourceCoreMethods } from './resource-methods.js'
import type { ResourceField, ResourceSchema, ResourceSearchSchema, ResourceRelationship, InferInput, InferOutput } from './resource-schema.js'
import type { KnownHookName, HookHandler } from './hook-context.js'
import type {
  BulkOperationsPluginOptions, CorsPluginOptions, ExpressPluginOptions, LabelPluginOptions, PositioningPluginOptions,
  RestApiAnyapiKnexPluginOptions, RestApiKnexPluginOptions, RestApiPluginOptions, SocketIOPluginOptions
} from './plugin-options.js'
import type { FastifyPluginOptions } from './fastify-options.js'
import type { AutoFilterPluginOptions, ResourceAutoFilter } from './autofilter.js'
import type { ResourceRowPolicy, RowPolicyPluginOptions } from './row-policy.js'
import type { CanonicalDescriptor, StorageConfig } from '../plugins/core/lib/storage/storage-types.js'

export type RuntimeLogger = Record<'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal', DiagnosticWriter>
export interface RuntimeResource {
  name: string
  scopeOptions: Readonly<Record<string, unknown>>
  vars: Record<string, unknown>
  helpers: Record<string, unknown>
  [method: string]: unknown
}
export interface RuntimeArguments<Context extends object = Record<string, unknown>> {
  api: JsonRestApi
  name: string | undefined
  apiOptions: Readonly<Record<string, unknown>>
  params: Record<string, unknown>
  context: Context
  scope: RuntimeResource | undefined
  scopeName: string | undefined
  scopeOptions: Readonly<Record<string, unknown>> | undefined
  scopes: Record<string, RuntimeResource>
  vars: Record<string, unknown>
  helpers: Record<string, unknown>
  log: RuntimeLogger
  runHooks(event: string, context?: Record<string, unknown>): Promise<boolean>
  /** Whether runHooks(event) for this resource, or for scope when given, would call any handler. */
  hasHooks(event: string, scope?: RuntimeResource): boolean
  /** Names of the handlers runHooks(event) for this resource (or scope) would call, in order; with seesRecord, only those not registered recordBlind. */
  hookNames(event: string, scope?: RuntimeResource, options?: { seesRecord?: boolean }): string[]
  /** Handlers of these events that would run for this resource (or scope) without { batch: true }. */
  perRecordHooks(events: readonly string[], scope?: RuntimeResource): Array<{ event: string; name: string }>
}
export type RuntimeMethod<Context extends object = Record<string, unknown>> = (args: RuntimeArguments<Context>) => unknown
export type HookPlacement = { beforeFunction?: string; afterFunction?: never } | { beforeFunction?: never; afterFunction?: string }
// batch: true marks a per-record handler that many-row operations may skip: its work
// is done by a batch hook, or does not apply to them. Without it they refuse the resource.
// guard: true marks a protection that runs even after an earlier handler of its list returned false.
// recordBlind: true (or a function of the resource answering true) marks a handler that never reads
// or changes the operation's records, so it makes no write read its row and no read copy its records.
type HookRecordBlind = boolean | ((scope: RuntimeResource | undefined) => boolean)
type HookDefinition<Handler> = Handler | (HookPlacement & { functionName?: string; batch?: boolean; guard?: boolean; recordBlind?: HookRecordBlind; handler: Handler })
export type RuntimeHook<Context extends object = Record<string, unknown>> = HookDefinition<RuntimeMethod<Context>>
export type RuntimeHooks<Context extends object = Record<string, unknown>> = {
  [Event in KnownHookName]?: HookDefinition<HookHandler<Event, Context>>
} & {
  // Custom plugins own their context shape; annotate them with RuntimeHook<Context>.
  [event: string]: RuntimeHook<any> | undefined
}
export interface RuntimeCustomization<Context extends object = Record<string, unknown>> {
  hooks?: RuntimeHooks<Context>
  methods?: Record<string, RuntimeMethod>
  vars?: Record<string, unknown>
  helpers?: Record<string, unknown>
}
export interface RuntimeResourceOptions<Context extends object = Record<string, unknown>> extends RuntimeCustomization<Context>, RestApiPluginOptions {
  schema?: ResourceSchema
  searchSchema?: ResourceSearchSchema
  relationships?: Record<string, ResourceRelationship>
  tableName?: string
  storage?: StorageConfig
  canonicalFieldsMap?: CanonicalDescriptor['canonicalFieldMap']
  sortableFields?: string[]
  defaultSort?: string[]
  versionField?: string
  // A stored integer with a defaultTo (or required) that every library update of a row advances by one.
  lockVersionField?: string
  rowPolicy?: ResourceRowPolicy<Context>
  autofilter?: ResourceAutoFilter<Context>
  // nullsDistinct: false (a unique index only) makes NULLs in the key one value: table storage on
  // PostgreSQL 15 and later (NULLS NOT DISTINCT); refused at registration everywhere else.
  indexes?: Array<{ name?: string; columns: string[]; unique?: boolean; nullsDistinct?: boolean }>
  foreignKeys?: Array<{
    name?: string
    columns: string[]
    referencedTableName: string
    referencedColumns: string[]
    deleteRule?: string
    updateRule?: string
  }>
  checkConstraints?: Array<{ name?: string; clause: string }>
  scopeMethods?: never
}
export interface PluginInstallation extends RuntimeArguments {
  pluginOptions: Record<string, unknown>
  addApiMethod(name: string, handler: RuntimeMethod): void
  addResourceMethod(name: string, handler: RuntimeMethod): void
  // batch: true marks a per-record handler batch-safe; guard: true a protection; recordBlind one that sees no record (see HookDefinition).
  addHook(event: string, name: string, placement: HookPlacement & { batch?: boolean; guard?: boolean; recordBlind?: HookRecordBlind }, handler: RuntimeMethod): void
}
// The options of each built-in plugin, by its name: api.use checks them, and refuses an unknown one at install.
export interface PluginOptionsByName {
  'rest-api': RestApiPluginOptions
  'rest-api-knex': RestApiKnexPluginOptions
  'rest-api-anyapi-knex': RestApiAnyapiKnexPluginOptions
  express: ExpressPluginOptions
  fastify: FastifyPluginOptions
  'rest-api-cors': CorsPluginOptions
  'bulk-operations': BulkOperationsPluginOptions
  positioning: PositioningPluginOptions
  'rest-api-label': LabelPluginOptions
  socketio: SocketIOPluginOptions
  // Any context and API: an application's resolvers and policies type their own.
  autofilter: AutoFilterPluginOptions<any, any>
  'row-policy': RowPolicyPluginOptions<any, any>
}
export type PluginOptions<Name extends string> = Name extends keyof PluginOptionsByName ? PluginOptionsByName[Name] : object
export interface LibraryPlugin<Name extends string = string> {
  name: Name
  dependencies?: (string | string[])[]
  install(context: PluginInstallation): unknown
}

export type InferredResource<
  Schema extends ResourceSchema,
  Name extends string,
  Format extends ResourceFormat = 'plain',
  Returning extends WriteReturning = 'full',
  Context extends object = Record<string, unknown>,
  IdProperty extends string = 'id'
> = string extends IdProperty ? RuntimeResource
  : RuntimeResource & ResourceCoreMethods<Omit<InferOutput<Schema>, IdProperty>, Omit<InferInput<Schema>, IdProperty>, Name, Format, Returning, Context>

// Check literal field option names without attempting to infer arbitrary plugin extensions.
type CheckedResourceSchema<Schema extends ResourceSchema> = {
  [Key in keyof Schema]: Schema[Key] & Record<Exclude<keyof Schema[Key], keyof ResourceField>, never>
}

// Inference describes built-in CRUD with declared schemas and standard API defaults.
// Supply an explicit resource map for dynamic enrichment, method overrides or other defaults.
export class JsonRestApi<Resources extends object = Record<string, RuntimeResource>, Context extends object = Record<string, unknown>> {
  constructor(options?: { name?: string; logger?: DiagnosticLogger })
  name: string | undefined
  log: RuntimeLogger
  options: Readonly<Record<string, unknown>>
  vars: Record<string, unknown>
  helpers: Record<string, unknown>
  resources: Resources
  use<Name extends string>(plugin: LibraryPlugin<Name>, options?: PluginOptions<Name>): Promise<this>
  addResource<
    const Name extends keyof Resources & string,
    const Schema extends ResourceSchema,
    const Format extends ResourceFormat = 'plain',
    const Returning extends WriteReturning = 'full',
    const IdProperty extends string = 'id'
  >(name: Name, options: RuntimeResourceOptions<Context> & {
    schema: Schema & CheckedResourceSchema<Schema>
    format?: Format
    returning?: Returning
    idProperty?: IdProperty
    methods?: never
  }): Promise<string extends keyof Resources ? InferredResource<Schema, Name, Format, Returning, Context, IdProperty> : Resources[Name]>
  addResource<Name extends keyof Resources & string>(name: Name, options?: RuntimeResourceOptions<Context>): Promise<Resources[Name]>
  customize(options?: RuntimeCustomization<Context>): Promise<this>
  runHooks(event: string, context?: Record<string, unknown>): Promise<boolean>
  // Available after installing RestApiPlugin.
  transaction: TransactionMethods['transaction']
  release(): Promise<void>
  // Registers a custom route with the installed HTTP connectors (available after installing RestApiPlugin).
  addRoute(route: CustomRoute): Promise<{ registered: true; method: string; path: string }>
}
export interface CustomRoute {
  method: string
  path: string
  handler: (args: Record<string, unknown>) => unknown
  routeMeta?: Record<string, unknown>
}
