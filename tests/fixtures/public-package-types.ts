import {
  JsonRestApi, RestApiError, RestApiPlugin, RestApiKnexPlugin, AutoFilterPlugin, FastifyPlugin,
  LocalStorage, RestApiWriteError, RestApiVersionConflictError, RestApiUniqueViolationError,
  getUrlPrefix, REST_API_INCLUDE_ERROR_CODE, AnyapiRegistry, ensureAnyApiSchema, moveAnyApiFieldSlot, narrowAnyApiKeyColumns, readOnlyQueryBuilder
} from 'json-rest-api'
import { BulkOperationsPlugin } from 'json-rest-api/plugins/core/bulk-operations-plugin.js'
import { PositioningPlugin } from 'json-rest-api/plugins/core/rest-api-positioning-plugin.js'
import type {
  ResourceCoreMethods, TransactionMethods, RestApiPluginOptions,
  AutoFilterPluginOptions, RowPolicyPluginOptions, FileStorage,
  ResourceVersionOptions, RelationshipMethods,
  ToManyRelationship, HttpConnectorOptions, CorsPluginOptions, JsonApiDocument, JsonApiResource,
  ResourceSchema, InferInput, InferOutput, RuntimeCustomization, HookHandler,
  RestApiAnyapiKnexPluginOptions, AnyapiSchemaChange
} from 'json-rest-api'

const options = { format: 'plain', returning: 'minimal' } satisfies RestApiPluginOptions
const plugins = [RestApiPlugin, RestApiKnexPlugin, AutoFilterPlugin, FastifyPlugin]
const storage: FileStorage = new LocalStorage({ directory: '/tmp/uploads' })
const prefix: string = getUrlPrefix({}, { vars: { transport: { mountPath: '/api' } } })
const code: 'REST_API_INCLUDE_INVALID' = REST_API_INCLUDE_ERROR_CODE
const writeError = new RestApiWriteError('Failed', { transactionOutcome: 'rolledBack', cause: new Error('Database') })
const conflict: Error = new RestApiVersionConflictError({ resourceType: 'books', resourceId: 1 })
const taken: 'REST_API_UNIQUE_VIOLATION' = new RestApiUniqueViolationError({ resourceType: 'books', field: 'isbn', value: '978' }).code
interface Book { title: string }
declare const books: ResourceCoreMethods<Book>
declare const api: TransactionMethods
const record = await books.get({ id: 1 })
const title: string | undefined = record.title
const plainDocument = await books.post({ document: { data: { type: 'books', attributes: { title: 'Imported' } }, meta: { source: 'catalog' } } })
const importedTitle: string | undefined = plainDocument.title
const jsonPlain: JsonApiDocument<JsonApiResource<Book>> = await books.post({ data: { title: 'New' }, format: 'jsonapi' })
await api.transaction(async transaction => {
  const updated = await books.patch({ id: 1, data: { title: 'New' }, returning: 'minimal', transaction, expectedVersion: 'v1' })
  const id: string = updated.id
  return id
})
const filters: AutoFilterPluginOptions = { resolvers: { workspace: () => 'w1' } }
const policies: RowPolicyPluginOptions = { policies: { denied: () => false } }
declare const knex: RestApiAnyapiKnexPluginOptions['knex']
await ensureAnyApiSchema(knex, { slots: { string: 30 }, indexedSlots: { string: 8, boolean: 1 } })
await moveAnyApiFieldSlot(knex, { tenant: 'default', resource: 'contacts', field: 'phone', indexed: true })
// @ts-expect-error indexed says which kind of slot to move to.
await moveAnyApiFieldSlot(knex, { tenant: 'default', resource: 'contacts', field: 'phone' })
// @ts-expect-error JSON slots cannot be indexed.
await ensureAnyApiSchema(knex, { indexedSlots: { json: 1 } })
const narrowed: boolean = await narrowAnyApiKeyColumns(knex)
const registry = new AnyapiRegistry({ knex, cacheSize: 1000 })
const tenantOptions = {
  knex,
  tenantId: 'account_1',
  registry,
  ensureSchema: false,
  ownsKnex: false,
  indexedSlots: { number: 4 },
  schemaCheckInterval: 5000,
  onSchemaChanged: (change: AnyapiSchemaChange) => { void change.version }
} satisfies RestApiAnyapiKnexPluginOptions
// A read-only view takes index hints by name and stays a builder.
void readOnlyQueryBuilder(knex('books')).forceIndex('books_title_index', 'PRIMARY').select('title')
// @ts-expect-error forceIndex takes at least one index name.
void readOnlyQueryBuilder(knex('books')).forceIndex()
const version: number | null = await registry.getSchemaVersion('account_1', 'books')
await registry.retireFields({ tenant: 'account_1', resource: 'books', fields: ['isbn'] })
// The registry methods the schema guide calls directly.
const registration = await registry.register({ tenant: 'account_1', resource: 'books', schema: { title: { type: 'string' } } })
const registrationChanged: boolean = registration.changed
await registry.allocateFields({ tenant: 'account_1', resource: 'books', fields: { isbn13: { definition: { type: 'string' } } } })
await registry.allocateField({ tenant: 'account_1', resource: 'books', fieldName: 'pages', definition: { type: 'integer' } })
const descriptor = await registry.getDescriptor('account_1', 'books')
const storedResources: Array<{ tenant: string; resource: string }> = await registry.listResources('account_1')
const totals = await books.aggregate({
  groupBy: ['author'],
  measures: { pages: { sum: 'pages' }, rows: { count: '*' } },
  queryParams: { filters: { genre: 'fiction' }, sort: ['-pages'], page: { size: 10, number: 2 } }
})
const hasMore: boolean | undefined = totals.meta?.page.hasMore
void [options, plugins, storage, prefix, code, writeError, conflict, taken, title, filters, policies, importedTitle, jsonPlain, tenantOptions, version, hasMore, registrationChanged, descriptor, storedResources, narrowed]
// @ts-expect-error A measure names one aggregate function.
await books.aggregate({ measures: { pages: { median: 'pages' } } })
// @ts-expect-error Aggregates page by number, not cursor.
await books.aggregate({ groupBy: ['author'], measures: { rows: { count: '*' } }, queryParams: { page: { after: 'x' } } })

// @ts-expect-error Removed options must remain rejected through the package entry point.
const legacy: RestApiPluginOptions = { simplified: true }
// @ts-expect-error Canonical returning values remain checked through the package entry point.
await books.patch({ id: 1, data: { title: 'New' }, returning: 'record' })
// @ts-expect-error Sparse reads do not promise all fields are present.
const requiredTitle: string = record.title
// @ts-expect-error Removed inputRecord cannot be supplied alongside the new data key.
await books.post({ data: { title: 'New' }, ...{ inputRecord: { title: 'Old' } } })
// @ts-expect-error A write accepts either data or document, never both.
await books.post({ data: { title: 'New' }, document: { data: { type: 'books' } } })
// @ts-expect-error A write requires an input representation even with output format selected.
await books.post({ format: 'jsonapi' })
// @ts-expect-error Compound document writes are unsupported.
await books.post({ document: { data: { type: 'books' }, included: [] } })
void [legacy, requiredTitle]

const versioning = { versionField: 'revision' } satisfies ResourceVersionOptions
const validators = { httpValidators: true } satisfies HttpConnectorOptions
const cors = { exposedHeaders: ['ETag'], allowedHeaders: ['Content-Type', 'If-Match'] } satisfies CorsPluginOptions
declare const relationships: RelationshipMethods<{ authors: ToManyRelationship<{ name: string }, 'authors'> }>
await books.put({ id: 1, data: { title: 'Replacement' }, expectedVersion: 'v1' })
await books.delete({ id: 1, expectedVersion: 'v2' })
await books.patch({ id: 1, data: { title: 'Unconditional' } })
await books.patchMany({ data: [{ id: 1, title: 'New' }] })
await books.deleteMany({ ids: [1] })
await relationships.postRelationship({ id: 1, relationshipName: 'authors', relationshipData: [{ type: 'authors', id: 'a1' }], expectedVersion: 'v1' })
await relationships.patchRelationship({ id: 1, relationshipName: 'authors', relationshipData: [], expectedVersion: 'v2' })
await relationships.deleteRelationship({ id: 1, relationshipName: 'authors', relationshipData: [] })
void [versioning, validators, cors]

// @ts-expect-error Version configuration names a field, not a boolean toggle.
const invalidVersioning: ResourceVersionOptions = { versionField: true }
// @ts-expect-error Revision arguments are opaque strings, not numeric counters.
await books.delete({ id: 1, expectedVersion: 1 })
// @ts-expect-error Creation does not accept an expected revision.
await books.post({ data: { title: 'New' }, expectedVersion: 'v1' })
// @ts-expect-error Many-row writes take no revision conditions.
await books.deleteMany({ ids: [1], expectedVersions: ['v1'] })
// @ts-expect-error Relationship revision conditions are opaque strings too.
await relationships.patchRelationship({ id: 1, relationshipName: 'authors', relationshipData: [], expectedVersion: 1 })
// @ts-expect-error HTTP validator opt-in is boolean.
const invalidValidators: HttpConnectorOptions = { httpValidators: 'true' }
// @ts-expect-error CORS exposed header names are an array.
const invalidCors: CorsPluginOptions = { exposedHeaders: 'ETag' }
void [invalidVersioning, invalidValidators, invalidCors]

const host = new JsonRestApi<{ books: ResourceCoreMethods<Book> }>({ name: 'typed-host' })
await host.use(RestApiPlugin, { format: 'plain' })
await host.addResource('books', { schema: { title: { type: 'string' } } })
const typedBook = await host.resources.books.get({ id: 1 })
const typedTitle: string | undefined = typedBook.title
const baseError: RestApiError = new RestApiWriteError('Failed', { transactionOutcome: 'none' })
void [typedTitle, baseError]
await host.use(BulkOperationsPlugin, { maxBulkOperations: 10 })
await host.use(PositioningPlugin)
const bulkName: 'bulk-operations' = BulkOperationsPlugin.name
const positioningName: 'positioning' = PositioningPlugin.name
const route = await host.addRoute({ method: 'GET', path: '/health', handler: async () => ({ ok: true }) })
const registered: true = route.registered
const routePath: string = route.path
void [bulkName, positioningName, registered, routePath]
// @ts-expect-error A custom route needs a handler.
await host.addRoute({ method: 'GET', path: '/health' })
// @ts-expect-error Hooked-api logging options are no longer constructor options.
new JsonRestApi({ logging: { level: 'error' } })
// @ts-expect-error Resource names follow the explicitly supplied resource interfaces.
await host.resources.authors.get({ id: 1 })
// @ts-expect-error Method customization uses methods, not scopeMethods.
await host.customize({ scopeMethods: {} })

const inferredHost = new JsonRestApi()
const inferred = await inferredHost.addResource('inferred', {
  schema: {
    title: { type: 'string', required: true },
    pages: { type: 'number', nullable: true },
    summary: { type: 'string', computed: true }
  },
  hooks: {
    beforeSchemaValidatePost: ({ context }) => {
      context.inputRecord.data.attributes ??= {}
      context.inputRecord.data.attributes.title ??= 'Default'
    }
  }
})
const inferredResult = await inferred.post({ data: { pages: null } })
const inferredTitle: string | undefined = inferredResult.title
const inferredPages: number | null | undefined = inferredResult.pages
// @ts-expect-error Packed declarations infer writable value types from the schema.
await inferred.patch({ id: 1, data: { pages: 'long' } })
// @ts-expect-error Packed declarations reject undeclared writable fields.
await inferred.patch({ id: 1, data: { titel: 'Typo' } })
// @ts-expect-error Computed values are output-only.
await inferred.post({ data: { summary: 'Forged' } })
type RetiredContact = { phone: { type: 'string', retired: true }, email: { type: 'email' } }
const retiredInput: InferInput<RetiredContact> = { email: 'a@b.co' }
// @ts-expect-error Retired fields accept no new values.
const retiredWrite: InferInput<RetiredContact> = { phone: '555' }
void [retiredInput, retiredWrite]
// @ts-expect-error Resource options are checked without an unrestricted option index.
await inferredHost.addResource('typo', { schema: {}, sortableField: ['title'] })
// @ts-expect-error Literal field option names are checked through the packed declaration.
await inferredHost.addResource('fieldTypo', { schema: { title: { type: 'string', requird: true } } })

const literalSchema = { title: { type: 'string' } } as const satisfies ResourceSchema
const literalInput: InferInput<typeof literalSchema> = { title: 'Typed' }
const literalOutput: InferOutput<typeof literalSchema> = { title: 'Typed' }
interface HookState { cache: Map<string, boolean> }
const typedHooks: RuntimeCustomization<HookState> = {
  hooks: {
    beforeSchemaValidatePatch: ({ context }) => {
      context.cache.set('seen', true)
      // @ts-expect-error Operation identity is library-owned.
      context.method = 'post'
    },
    enrichAttributes: ({ context }) => {
      context.attributes.canEdit = context.parentContext.cache.get('edit')
    }
  }
}
const defaultHook: HookHandler<'beforeSchemaValidatePatch'> = ({ context }) => {
  context.customCache = new Map()
  // @ts-expect-error Default application context preserves named library-field ownership.
  context.returning = 'none'
}
void [inferredTitle, inferredPages, literalInput, literalOutput, typedHooks, defaultHook]
