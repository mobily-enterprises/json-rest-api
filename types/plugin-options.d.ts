import type { DirectResourceId, ResourceFormat, WriteReturning } from './representations.js'
import type { RemovedResourceOptions } from './resource-methods.js'
import type { Knex } from 'knex'
import type { AnyapiIndexedSlotCounts, AnyapiRegistry, AnyapiSchemaChange, AnyapiSlotCounts } from './anyapi.js'
import type { ExpressFileOptions } from './file-detectors.js'

export type RestApiPluginOptions = RemovedResourceOptions & {
  format?: ResourceFormat
  returning?: WriteReturning
  queryDefaultLimit?: number
  queryMaxLimit?: number
  includeDepthLimit?: number
  enablePaginationCounts?: boolean
  idProperty?: string
  normalizeId?: (value: unknown) => DirectResourceId | null | undefined
}

export interface HttpConnectorOptions {
  mountPath?: string
  publicBaseUrl?: string
  strictContentType?: boolean
  handle404?: boolean
  httpValidators?: boolean
}

// Checks supplied host capabilities without depending on Express's own types (an optional peer).
type ExpressHostFunction = (...args: never[]) => unknown
export interface ExpressPluginOptions extends HttpConnectorOptions, ExpressFileOptions {
  // The JSON body limit: a byte count, or a size such as '1mb' (the default) or '500kb'.
  requestSizeLimit?: number | string
  // A router of the host's own to carry the API routes; the connector makes one otherwise.
  router?: ExpressHostFunction & { use: ExpressHostFunction }
  // Middleware run on API paths before the request hooks, the media type checks and the body parser.
  middleware?: { beforeAll?: ExpressHostFunction[] }
}

export interface ResourceVersionOptions {
  // Compilation validates that this names a stored, untransformed string attribute.
  versionField?: string
  // A stored, non-nullable integer with a defaultTo (or required), advanced by one on every update.
  lockVersionField?: string
}

export type CorsOrigin = string | RegExp | ((origin: string) => boolean | Promise<boolean>) | CorsOrigin[]
export interface CorsPluginOptions {
  // false grants no origin.
  origin?: CorsOrigin | false
  credentials?: boolean
  methods?: string[]
  allowedHeaders?: string[]
  exposedHeaders?: string[]
  maxAge?: number
  optionsSuccessStatus?: number
}

export interface RestApiKnexPluginOptions {
  knex: Knex
}
export interface RestApiAnyapiKnexPluginOptions extends RestApiKnexPluginOptions {
  // Default 'default' (also for ''), for single-tenant use: APIs that omit it share one tenant's records.
  tenantId?: string
  // Share one registry across tenant APIs on the same Knex instance.
  registry?: AnyapiRegistry
  // false when migrations own the canonical tables.
  ensureSchema?: boolean
  // false leaves a shared Knex instance open when this API is released.
  ownsKnex?: boolean
  slots?: AnyapiSlotCounts
  indexedSlots?: AnyapiIndexedSlotCounts
  // Called after a committed schema change, for example to notify other servers.
  onSchemaChanged?: (change: AnyapiSchemaChange) => void | Promise<void>
  // Milliseconds between schema version checks; 0 checks on every request.
  schemaCheckInterval?: number
}
export interface BulkOperationsPluginOptions {
  // Entries one HTTP bulk request may carry (default 1000).
  maxBulkOperations?: number
}
export interface PositioningPluginOptions {
  // The string field that holds each record's position (default 'position').
  field?: string
  // Fields whose values each keep an ordering of their own.
  filters?: string[]
  excludeResources?: string[]
  // The virtual write field naming the record to place before (default 'beforeId').
  beforeIdField?: string
  defaultPosition?: 'first' | 'last'
  strategy?: 'fractional'
  autoIndex?: boolean
}
export interface LabelPluginOptions {
  preferNameFields?: string[]
  disable?: boolean
}
// Each limit is a positive safe integer, checked when the plugin installs.
export interface SocketIOSubscriptionLimits {
  // Active subscriptions on one socket (default 100).
  maxPerSocket?: number
  // Across this server's sockets with the same auth.userId (default 500); a socket without one is not counted here.
  maxPerUser?: number
  // Every subscription on this server; unset, the default, sets no limit. The Redis adapter does not share the count.
  maxTotal?: number
}
export interface SocketIOPluginOptions {
  auth?: {
    authenticate?: ((args: { socket: unknown; api: unknown; helpers: Record<string, unknown>; log: unknown }) => unknown) | null
    requireAuth?: boolean
    allowClientProvidedAuth?: boolean
    anonymousContext?: Record<string, unknown> | null
    onAuthenticationFailed?: ((args: { socket: unknown; error: unknown; log: unknown }) => unknown) | null
  }
  subscriptions?: SocketIOSubscriptionLimits
  transport?: { path?: string; cors?: Record<string, unknown> }
  redis?: Record<string, unknown> | null
  redisAdapter?: Record<string, unknown>
}
