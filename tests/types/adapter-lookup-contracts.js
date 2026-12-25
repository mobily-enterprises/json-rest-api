// @ts-check
import { createStorageAdapterLookup } from '../../plugins/core/lib/storage/storage-adapter.js'
/** @import { StorageDatabase, StorageResource } from '../../plugins/core/lib/storage/storage-types.js' */

/** @param {StorageDatabase} knex @param {StorageResource} resource */
export function checkAdapterLookup (knex, resource) {
  const lookup = createStorageAdapterLookup({ knex, getResource: () => resource })
  const adapter = lookup('items')
  if (adapter) adapter.translateColumn('name').toUpperCase()
  // @ts-expect-error TS2345 Resource names are strings.
  lookup(1)
  // @ts-expect-error TS2559 Lookup resolves a current resource synchronously.
  createStorageAdapterLookup({ knex, getResource: async () => resource })
  // @ts-expect-error TS2741 Resource metadata must include a valid storage schema shape.
  createStorageAdapterLookup({ knex, getResource: () => ({ vars: { schemaInfo: { tableName: 'items' } } }) })
  // @ts-expect-error TS2531 Missing resources return null, not an adapter.
  lookup('missing').getTableName()
}
