import type { CorsPluginOptions, ExpressPluginOptions, HttpConnectorOptions, PositioningPluginOptions, RestApiPluginOptions, SocketIOPluginOptions } from '../../types/plugin-options.js'
import type { FastifyPluginOptions } from '../../types/fastify-options.js'
import type { JsonRestApi, LibraryPlugin } from '../../types/runtime.js'
import { AutoFilterPlugin, CorsPlugin, ExpressPlugin, FastifyPlugin, RestApiPlugin, RowPolicyPlugin } from '../../index.js'
import type { AutoFilterResolver } from '../../types/autofilter.js'
import type { RowPolicy } from '../../types/row-policy.js'
import { BulkOperationsPlugin } from '../../plugins/core/bulk-operations-plugin.js'
import { PositioningPlugin } from '../../plugins/core/rest-api-positioning-plugin.js'
import type { InputResourceIdentifier } from '../../types/representations.js'
import type { RelationshipMethods } from '../../types/relationship-methods.js'

const core: RestApiPluginOptions = {
  format: 'plain', returning: 'full', enablePaginationCounts: false,
  normalizeId: value => typeof value === 'bigint' ? value : typeof value === 'string' ? value.trim() : null
}
const http: HttpConnectorOptions = { httpValidators: true, mountPath: '/api' }
const cors: CorsPluginOptions = {
  origin: ['https://app.example.com', /^https:\/\/preview\.example\.com$/, async origin => origin.endsWith('.example.com')],
  credentials: true, allowedHeaders: ['Content-Type', 'If-Match'], exposedHeaders: ['ETag']
}
declare const relationships: RelationshipMethods
await relationships.getRelationship({ id: 1n, relationshipName: 'children' })
const socketio: SocketIOPluginOptions = {
  auth: { requireAuth: false }, subscriptions: { maxPerSocket: 20, maxPerUser: 100, maxTotal: 10000 }
}
void [core, http, cors, socketio]

// @ts-expect-error TS2322 HTTP validator opt-in is boolean.
const invalidHttp: HttpConnectorOptions = { httpValidators: 'true' }
// @ts-expect-error TS2322 The old representation configuration is removed.
const oldCore: RestApiPluginOptions = { simplified: true }
// @ts-expect-error TS2322 ID normalization is synchronous.
const asyncNormalizer: RestApiPluginOptions = { normalizeId: async () => '1' }
// @ts-expect-error TS2322 ID normalizers must return a supported scalar or missing value.
const objectNormalizer: RestApiPluginOptions = { normalizeId: () => ({ id: '1' }) }
// @ts-expect-error TS2322 An origin predicate returns a decision, not a replacement origin.
const invalidOrigin: CorsPluginOptions = { origin: () => 'https://app.example.com' }
// @ts-expect-error TS2322 Header configuration uses arrays, not comma-separated strings.
const invalidHeaders: CorsPluginOptions = { exposedHeaders: 'ETag' }
// @ts-expect-error TS2322 Direct BigInt IDs must be converted before use in linkage payloads.
const invalidLinkage: InputResourceIdentifier = { type: 'items', id: 1n }
// @ts-expect-error TS2322 Subscription limits are numbers; integer/range validation is runtime.
const invalidSubscriptionLimit: SocketIOPluginOptions = { subscriptions: { maxTotal: '10000' } }
// @ts-expect-error TS2353 The per-user limit is maxPerUser.
const unknownSubscriptionLimit: SocketIOPluginOptions = { subscriptions: { maxPerIdentity: 5 } }
void [invalidSubscriptionLimit, unknownSubscriptionLimit]
void [invalidHttp, oldCore, asyncNormalizer, objectNormalizer, invalidOrigin, invalidHeaders, invalidLinkage]

// Express takes the HTTP and file options plus its own; api.use checks each built-in plugin's options by its name.
const expressOptions = {
  mountPath: '/api', requestSizeLimit: '5mb', fileParser: 'busboy', middleware: { beforeAll: [(request: unknown, response: unknown, next: () => void) => next()] }
} satisfies ExpressPluginOptions
const positioningOptions = { filters: ['status'], defaultPosition: 'first', autoIndex: false } satisfies PositioningPluginOptions
declare const api: JsonRestApi
await api.use(RestApiPlugin, { format: 'jsonapi', queryMaxLimit: 50 })
await api.use(ExpressPlugin, expressOptions)
await api.use(ExpressPlugin, { requestSizeLimit: 1024 })
await api.use(BulkOperationsPlugin, { maxBulkOperations: 5 })
await api.use(PositioningPlugin, positioningOptions)
await api.use(CorsPlugin, { origin: 'https://app.example.com' })
// The filter plugins take resolvers and policies typed with the application's own context.
const workspaceResolver: AutoFilterResolver<{ workspaceId: string }> = ({ context }) => context.workspaceId
const ownerPolicy: RowPolicy<{ userId: string }> = ({ query, column, context }) => { query.where(column('owner_id'), context.userId); return true }
await api.use(AutoFilterPlugin, { resolvers: { workspace: workspaceResolver }, presets: { workspace: [{ field: 'workspace_id', resolver: 'workspace' }] } })
await api.use(RowPolicyPlugin, { policies: { owner: ownerPolicy } })
const ownPlugin: LibraryPlugin<'own'> = { name: 'own', install () {} }
await api.use(ownPlugin, { anything: true })
void [expressOptions, positioningOptions]

// @ts-expect-error TS2322 The JSON body limit is a byte count or a size string.
const invalidLimit: ExpressPluginOptions = { requestSizeLimit: true }
// @ts-expect-error TS2561 The only bulk option is maxBulkOperations.
await api.use(BulkOperationsPlugin, { maxBulkOperation: 5 })
// @ts-expect-error TS2561 A misspelt Express option is refused by name.
await api.use(ExpressPlugin, { mountpath: '/api' })
// @ts-expect-error TS2353 Fastify takes its body limit from the Fastify instance.
await api.use(FastifyPlugin, { app: {} as FastifyPluginOptions['app'], requestSizeLimit: '1mb' })
// @ts-expect-error TS2561 A misspelt RestApiPlugin option is refused by name.
await api.use(RestApiPlugin, { queryMaxLimt: 10 })
// @ts-expect-error TS2322 Position groups are an array of field names.
await api.use(PositioningPlugin, { filters: 'status' })
// @ts-expect-error TS2322 Autofilter resolvers are functions, not resolved values.
await api.use(AutoFilterPlugin, { resolvers: { workspace: 'w1' } })
// @ts-expect-error TS2322 Row policies are functions, not policy names.
await api.use(RowPolicyPlugin, { policies: { owner: 'owner' } })
void [invalidLimit]
