import type {
  AggregateParams, FastifyHost, InferInput, InferOutput, PlainResource, ResourceCoreMethods,
  ResourceSchema, ResourceVersionOptions, RuntimeArguments
} from '../../index.js'

type Equal<Left, Right> = (<Type>() => Type extends Left ? 1 : 2) extends
  (<Type>() => Type extends Right ? 1 : 2) ? true : false
type Assert<Condition extends true> = Condition

// xid8 is answered as decimal text and accepts a bigint on input.
const ledger = { position: { type: 'xid8', required: true } } as const satisfies ResourceSchema
type Xid8Output = Assert<Equal<InferOutput<typeof ledger>['position'], string>>
type Xid8Input = Assert<Equal<InferInput<typeof ledger>['position'], string | bigint | undefined>>

// Server code may lower or raise one call's page size.
declare const books: ResourceCoreMethods<{ title: string }, { title?: string }, 'books'>
await books.query({ pageSizeLimit: 500 })
// @ts-expect-error TS2322 The page size limit is a number.
await books.query({ pageSizeLimit: '500' })

// A date field grouped by period.
const weekly: AggregateParams = {
  groupBy: ['status', { field: 'createdOn', bucket: 'week', timezone: '+10:00', as: 'week' }],
  measures: { total: { count: '*' } }
}
// @ts-expect-error TS2322 Buckets are day, week, month or year.
const quarterly: AggregateParams = { groupBy: [{ field: 'createdOn', bucket: 'quarter' }], measures: { total: { count: '*' } } }

const versions: ResourceVersionOptions = { versionField: 'etag', lockVersionField: 'lock_version' }
// @ts-expect-error TS2322 The lock version field is named, never a number.
const numbered: ResourceVersionOptions = { lockVersionField: 1 }

const cut: PlainResource<{ title: string }> = { id: '1', title: 'Dune', _relationshipMeta: { reviews: { hasMore: true, limit: 20 } } }
// @ts-expect-error TS2322 The meta names only lists the read cut, so hasMore is always true.
const uncut: PlainResource<{ title: string }> = { id: '1', _relationshipMeta: { reviews: { hasMore: false, limit: 20 } } }

const method = () => undefined
const host: FastifyHost = {
  route: method, register: method, hasContentTypeParser: method, removeContentTypeParser: method,
  addContentTypeParser: method, setErrorHandler: method, addHook: method, setNotFoundHandler: method
}
// @ts-expect-error TS2741 A host without addHook cannot carry the connector.
const partial: FastifyHost = {
  route: method, register: method, hasContentTypeParser: method, removeContentTypeParser: method,
  addContentTypeParser: method, setErrorHandler: method, setNotFoundHandler: method
}

declare const args: RuntimeArguments
const hooked: boolean = args.hasHooks('beforeDataCallPatch')
const names: string[] = args.hookNames('beforeDataCallPatch', args.scope)
const perRecord: Array<{ event: string; name: string }> = args.perRecordHooks(['beforeDataCallPatch'])
// @ts-expect-error TS2345 perRecordHooks takes a list of events.
args.perRecordHooks('beforeDataCallPatch')

void [weekly, quarterly, versions, numbered, cut, uncut, host, partial, hooked, names, perRecord]
export type { Xid8Output, Xid8Input }
