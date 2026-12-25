import type { Knex } from 'knex'
import type { TransactionMethods } from '../../types/transactions.js'
import type { ResourceCoreMethods } from '../../types/resource-methods.js'
import type { RelationshipMethods } from '../../types/relationship-methods.js'

declare const api: TransactionMethods
declare const items: ResourceCoreMethods<{ name: string }>
declare const relationships: RelationshipMethods
declare const raw: Knex.Transaction

await items.get({ id: '1', transaction: raw })
await relationships.getRelationship({ id: '1', relationshipName: 'children', transaction: raw })
const result: number = await api.transaction(async transaction => {
  await items.patch({ id: '1', data: { name: 'Changed' }, transaction })
  await relationships.patchRelationship({ id: '1', relationshipName: 'children', relationshipData: [], transaction })
  await items.deleteMany({ ids: ['2'], transaction })
  await transaction('audit_entries').insert({ message: 'Changed' })
  return 42
})
const synchronous: string = await api.transaction(() => 'result')
void [result, synchronous]

// @ts-expect-error TS2322 Raw Knex transactions cannot own library writes.
await items.patch({ id: '1', data: { name: 'Changed' }, transaction: raw })
// @ts-expect-error TS2322 The same ownership rule applies to deletion.
await items.delete({ id: '1', transaction: raw })
// @ts-expect-error TS2322 Relationship writes also require a managed owner.
await relationships.postRelationship({ id: '1', relationshipName: 'children', relationshipData: [], transaction: raw })
// @ts-expect-error TS2322 Many-row writes cannot borrow an unmanaged transaction.
await items.deleteMany({ ids: ['1'], transaction: raw })
await api.transaction(async transaction => {
  // @ts-expect-error TS2349 Completion belongs to the library.
  await transaction.commit()
  // @ts-expect-error TS2349 Throw from the callback to roll back.
  await transaction.rollback()
  // @ts-expect-error TS2349 Child savepoints are not supported for managed writes.
  await transaction.savepoint()
})
// @ts-expect-error TS2353 The transaction method takes a callback, not an options object.
await api.transaction({ callback: () => 42 })
