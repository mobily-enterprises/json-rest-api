import type { CorsPluginOptions, HttpConnectorOptions, RestApiPluginOptions, SocketIOPluginOptions } from '../../types/plugin-options.js'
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
