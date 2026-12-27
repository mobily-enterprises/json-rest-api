// @ts-check
import { serializeFieldValueForStorage } from './storage-mapping.js'
import { getPolymorphicLinkage } from '../querying-writing/relationship-contracts.js'
import { INDEXED_STRING_LENGTH } from '../anyapi/schema-utils.js'
import { RestApiValidationError } from '../../../../lib/rest-api-errors.js'
import { databaseFamily } from '../querying-writing/database-capabilities.js'
import { handledQueryError } from '../../../../lib/error-context.js'

/** @import { CanonicalDescriptor, StorageRow, StorageSchemaInfo, StorageWriteOptions } from './storage-types.js' */

/**
 * @param {StorageRow} [attributes]
 * @param {Partial<CanonicalDescriptor>} [descriptor]
 * @param {StorageWriteOptions & { schemaInfo?: Partial<StorageSchemaInfo> }} [options]
 * @returns {StorageRow}
 */
export const translateCanonicalAttributesForStorage = (attributes = {}, descriptor = {}, { schemaInfo, context = null, operation = null, databaseClient } = {}) => {
  /** @type {StorageRow} */
  const row = {}

  for (const [fieldName, value] of Object.entries(attributes)) {
    if (!descriptor.fields || !Object.hasOwn(descriptor.fields, fieldName)) continue
    const slot = descriptor.fields?.[fieldName]
    if (!slot) continue

    if (slot.slotType === 'belongsTo') {
      row[slot.slot] = value == null ? null : String(value)
    } else {
      const definition = schemaInfo?.schemaStructure?.[fieldName] || descriptor.schema?.[fieldName]
      const serialized = serializeFieldValueForStorage(value, {
        fieldName,
        columnName: slot.slot,
        definition,
        schemaInfo,
        context: context || { scopeName: descriptor.resource },
        operation,
        databaseClient,
        textStorage: slot.slotType === 'string'
      })
      row[slot.slot] = definition?.type === 'id' && serialized != null ? String(serialized) : serialized
      const stored = row[slot.slot]
      // Databases count code points; one surrogate pair is one character.
      if (slot.indexed && typeof stored === 'string' && stored.length > INDEXED_STRING_LENGTH && [...stored].length > INDEXED_STRING_LENGTH) {
        const field = `data.attributes.${fieldName}`
        throw new RestApiValidationError(`Field '${fieldName}' holds at most ${INDEXED_STRING_LENGTH} characters in its indexed slot.`, {
          fields: [field],
          violations: [{ field, rule: 'storage_range', message: `Indexed string slots hold at most ${INDEXED_STRING_LENGTH} characters.` }]
        })
      }
    }

    if (slot.slotType === 'belongsTo') {
      const alias = slot.alias || descriptor.fields?.[fieldName]?.alias
      const belongsToInfo = alias ? descriptor.belongsTo?.[alias] : null
      if (belongsToInfo) {
        row[belongsToInfo.typeColumn] = value == null ? null : belongsToInfo.target
      }
    }
  }

  return row
}

/** @param {Partial<CanonicalDescriptor>} [descriptor] @returns {string} */
export const getCanonicalResourceIdColumn = (descriptor = {}) => (
  descriptor?.canonical?.logicalIdColumn || 'logical_id'
)

/**
 * One past the largest of the rows' IDs that is a decimal integer without a
 * leading zero. Ordered by length, then text, such IDs read in numeric order
 * on every supported database. It reads all the resource's rows, so it runs
 * only when a client already chose the row number.
 * @param {import('knex').Knex | import('knex').Knex.Transaction} db
 * @param {import('knex').Knex.QueryBuilder} rows
 * @param {string} column
 * @returns {Promise<string>}
 */
export async function nextIntegerLogicalId (db, rows, column) {
  const length = databaseFamily(db) === 'sqlite' ? 'length' : 'char_length'
  const digitsRemoved = [...'0123456789'].reduce((expression, digit) => `replace(${expression}, '${digit}', '')`, '??')
  const largest = await rows
    .whereRaw(`${length}(??) > 0 and ${digitsRemoved} = ''`, [column, column])
    .whereNot(column, 'like', '0%')
    .orderByRaw(`${length}(??) desc, ?? desc`, [column, column])
    .first(column)
  return String(BigInt(largest?.[column] ?? 0) + 1n)
}

let savepointCount = 0
// The savepoint each transaction runs now, which the next one waits for.
/** @type {WeakMap<object, Promise<void>>} */
const savepointTurns = new WeakMap()

/**
 * Runs `run` in a savepoint of the transaction `db`, sent on `db` itself: undone
 * alone when `run` fails, released when it succeeds. Not through
 * db.transaction(), which waits for every nested transaction the caller has open
 * on `db`: a write sent on `db` from inside one would wait for itself. One
 * savepoint at a time per transaction, since a release also ends every
 * savepoint taken after it.
 * @template T
 * @param {any} db
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
async function inSavepoint (db, run) {
  const previous = savepointTurns.get(db)
  /** @type {() => void} */
  let finish = () => {}
  const turn = new Promise(resolve => { finish = () => resolve(undefined) })
  savepointTurns.set(db, turn)
  try {
    await previous
    const name = `jra_savepoint_${++savepointCount}`
    await db.raw(`savepoint ${name}`)
    let result
    try {
      result = await run()
    } catch (error) {
      await db.raw(`rollback to savepoint ${name}`)
      throw error
    }
    await db.raw(`release savepoint ${name}`)
    return result
  } finally {
    finish()
    if (savepointTurns.get(db) === turn) savepointTurns.delete(db)
  }
}

/**
 * Runs a write whose refusal the caller handles, so that a refusal undoes the
 * write alone: on a PostgreSQL transaction, which a refused statement would
 * abort whole, in a savepoint (inSavepoint); MySQL, MariaDB and SQLite undo
 * the refused statement by themselves.
 * @template T
 * @param {any} db
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
export const undoneAloneWhenRefused = (db, run) => databaseFamily(db) === 'pg' && db.isTransaction ? inSavepoint(db, run) : run()

/**
 * Whether a write was refused for an id its resource already holds
 * (any_records_tenant_resource_logical_id_unique).
 * @param {any} error
 */
export const isLogicalIdClash = error => {
  const text = `${error?.constraint ?? ''} ${error?.message ?? ''}`
  return text.includes('any_records_tenant_resource_logical_id_unique') ||
    text.includes('UNIQUE constraint failed: any_records.tenant_id, any_records.resource, any_records.logical_id')
}

/**
 * Gives new rows the generated ids `first` .. `first + count - 1` through
 * `write`. Another writer can take those ids after they were read and before
 * its write commits; the unique index refuses the later write, which then
 * takes the ids past both the clash and the resource's largest integer id as
 * read now. A snapshot (REPEATABLE READ) misses ids committed since it began,
 * so the ids may rise past one refusal at a time, with no fixed number of
 * tries: each refusal is an id another row holds, so the tries end. A refused
 * try leaves the transaction usable (undoneAloneWhenRefused). Returns the
 * first id given.
 * @param {any} db
 * @param {{ rows: () => import('knex').Knex.QueryBuilder, column: string, first: string, count?: number, write: (first: bigint) => Promise<unknown> }} request
 * @returns {Promise<bigint>}
 */
export async function writeGeneratedLogicalIds (db, { rows, column, first, count = 1, write }) {
  let next = BigInt(first)
  for (;;) {
    try {
      await undoneAloneWhenRefused(db, () => write(next))
      return next
    } catch (error) {
      if (!isLogicalIdClash(error)) throw error
      handledQueryError(db, error)
      const past = BigInt(await nextIntegerLogicalId(db, rows(), column))
      const shifted = next + BigInt(count)
      next = past > shifted ? past : shifted
    }
  }
}

/** @param {StorageRow | null} [row] @param {Partial<CanonicalDescriptor>} [descriptor] @returns {string | null} */
export const getCanonicalResourceId = (row = {}, descriptor = {}) => {
  const logicalIdColumn = getCanonicalResourceIdColumn(descriptor)
  const logicalId = row?.[logicalIdColumn]

  if (logicalId !== undefined && logicalId !== null) {
    return String(logicalId)
  }

  if (row?.id !== undefined && row?.id !== null) {
    return String(row.id)
  }

  return null
}

/**
 * @param {StorageRow} [row]
 * @param {Partial<CanonicalDescriptor>} [descriptor]
 * @param {{ allowedExtraFields?: string[] }} [options]
 * @returns {{ attributes: StorageRow, relationships: Record<string, { data: { type: string, id: string } | null }> }}
 */
export const translateCanonicalRecordFromStorage = (row = {}, descriptor = {}, options = {}) => {
  /** @type {StorageRow} */
  const attributes = {}
  const logicalIdColumn = getCanonicalResourceIdColumn(descriptor)
  const consumedColumns = new Set(['id', logicalIdColumn])
  const allowedExtraFields = new Set(options.allowedExtraFields || [])

  for (const [slot, logical] of Object.entries(descriptor.reverseAttributes || {})) {
    if (slot in row) {
      attributes[logical] = row[slot]
      consumedColumns.add(slot)
    }
  }

  /** @type {Record<string, { data: { type: string, id: string } | null }>} */
  const relationships = {}

  for (const [alias, info] of Object.entries(descriptor.belongsTo || {})) {
    const backingField = descriptor.reverseAttributes?.[info.idColumn]
    if (backingField !== undefined) delete attributes[backingField]
    const idValue = row[info.idColumn]
    consumedColumns.add(info.idColumn)
    if (info.typeColumn) {
      consumedColumns.add(info.typeColumn)
    }
    const relationshipData = idValue == null
      ? null
      : { type: info.target, id: String(idValue) }

    relationships[alias] = { data: relationshipData }
  }

  for (const [alias, info] of Object.entries(descriptor.polymorphicBelongsTo || {})) {
    delete attributes[info.typeField]
    delete attributes[info.idField]
    const typeValue = info.typeColumn ? row[info.typeColumn] : null
    const idValue = info.idColumn ? row[info.idColumn] : null
    if (info.typeColumn) {
      consumedColumns.add(info.typeColumn)
    }
    if (info.idColumn) {
      consumedColumns.add(info.idColumn)
    }

    relationships[alias] = {
      data: getPolymorphicLinkage({
        type: typeValue,
        id: idValue,
        types: info.types,
        scopeName: descriptor.resource,
        relationshipName: alias
      })
    }
  }

  /** @type {Partial<CanonicalDescriptor['canonical']>} */
  const canonical = descriptor.canonical || {}
  const internalColumns = new Set([
    canonical.tenantColumn,
    canonical.resourceColumn,
    'created_at',
    'updated_at',
    'deleted_at'
  ].filter(Boolean))

  for (const [columnName, value] of Object.entries(row)) {
    if (consumedColumns.has(columnName) || internalColumns.has(columnName)) {
      continue
    }
    if (!allowedExtraFields.has(columnName)) {
      continue
    }
    attributes[columnName] = value
  }

  return { attributes, relationships }
}

/** @param {StorageRow | null | undefined} row @param {Partial<CanonicalDescriptor>} descriptor @param {string} fieldName @returns {unknown} */
export const getCanonicalFieldValue = (row, descriptor = {}, fieldName) => {
  if (!row || !fieldName) return undefined

  const idProperty = descriptor.idProperty || 'id'
  if (fieldName === 'id' || fieldName === idProperty) {
    return getCanonicalResourceId(row, descriptor)
  }

  const fieldInfo = descriptor.fields?.[fieldName]
  if (fieldInfo?.slot && Object.hasOwn(row, fieldInfo.slot)) {
    return row[fieldInfo.slot]
  }

  if (Object.hasOwn(row, fieldName)) {
    return row[fieldName]
  }

  return undefined
}
