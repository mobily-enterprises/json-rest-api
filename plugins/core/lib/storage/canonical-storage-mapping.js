// @ts-check
import { serializeFieldValueForStorage } from './storage-mapping.js'
import { getPolymorphicLinkage } from '../querying-writing/relationship-contracts.js'
import { INDEXED_STRING_LENGTH } from '../anyapi/schema-utils.js'
import { SCHEMA_VERSION_COLUMN } from '../anyapi/unique-keys.js'
import { RestApiValidationError } from '../../../../lib/rest-api-errors.js'
import { databaseFamily } from '../querying-writing/database-capabilities.js'
import { handledQueryError } from '../../../../lib/error-context.js'
import { isDuplicateKeyError } from './unique-violation.js'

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
      // An online slot move copies the field: its writes fill the slot it moves to as well.
      if (slot.copySlot) row[slot.copySlot] = stored
      // Databases count code points; one surrogate pair is one character.
      if ((slot.indexed || slot.copySlot?.startsWith('indexed_')) && typeof stored === 'string' && stored.length > INDEXED_STRING_LENGTH && [...stored].length > INDEXED_STRING_LENGTH) {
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

  // The trigger refuses the write if the resource's schema changed since this descriptor.
  if (Object.keys(row).length && descriptor.schemaVersion != null) row[SCHEMA_VERSION_COLUMN] = descriptor.schemaVersion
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

// The canonical AnyAPI table's own row id, behind each row's logical id.
export const CANONICAL_ROW_ID = 'id'

/** A column's value as text, for a canonical row's logical id. @param {any} db @param {string} column */
const textOf = (db, column) => db.raw(databaseFamily(db) === 'mysql' ? 'CAST(?? AS CHAR)' : 'CAST(?? AS TEXT)', [column])

/**
 * Gives new canonical rows their row ids as logical ids in one UPDATE, but
 * not a row id a client already chose as an id: those rows get ids past the
 * resource's largest integer id. A many-row insert and a single create
 * (dataPost) come here, so a generated id costs one statement after the
 * insert, with no read first; on PostgreSQL a single create comes only when a
 * client already chose its row number as an id. PostgreSQL and SQLite leave such rows out of
 * the UPDATE. MySQL and MariaDB cannot read the table an UPDATE writes, so
 * there it meets the duplicate, which undoes that statement only, and every
 * row takes the second way. Returns, by row id, the ids given that are not
 * the row id.
 * @param {any} db
 * @param {{ rows: () => any, tableName: string, idColumn: string, canonical: { tenantColumn: string, resourceColumn: string }, rowIds: Array<string | number | undefined> }} request
 *   rows: a new query of the resource's rows (its tenant and resource); idColumn: the logical id column
 * @returns {Promise<Map<string, string>>}
 */
export async function copyRowIds (db, { rows: resourceRows, tableName, idColumn, canonical, rowIds }) {
  const { tenantColumn, resourceColumn } = canonical
  const rows = () => resourceRows().whereIn(CANONICAL_ROW_ID, rowIds)
  let copied = 0
  if (databaseFamily(db) === 'mysql') {
    try {
      copied = await rows().update({ [idColumn]: textOf(db, CANONICAL_ROW_ID) })
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error
      handledQueryError(db, error)
    }
  } else {
    const copy = () => rows()
      .whereNotExists(/** @param {any} taken */ taken => taken.select(db.raw('1')).from({ taken: tableName })
        .whereRaw('?? = ??', [`taken.${tenantColumn}`, `${tableName}.${tenantColumn}`])
        .whereRaw('?? = ??', [`taken.${resourceColumn}`, `${tableName}.${resourceColumn}`])
        .where(`taken.${idColumn}`, textOf(db, `${tableName}.${CANONICAL_ROW_ID}`)))
      .update({ [idColumn]: textOf(db, CANONICAL_ROW_ID) })
    // A row number another writer took as an id since this read meets the
    // unique index: the statement is undone (on PostgreSQL its savepoint),
    // and every row takes the second way.
    try {
      copied = await undoneAloneWhenRefused(db, copy)
    } catch (error) {
      if (!isLogicalIdClash(error)) throw error
      handledQueryError(db, error)
    }
  }
  /** @type {Map<string, string>} */
  const assigned = new Map()
  if (copied === rowIds.length) return assigned
  /** @type {Array<string | number>} */
  const pending = (await rows().whereNull(idColumn).orderBy(CANONICAL_ROW_ID).select(CANONICAL_ROW_ID)).map(/** @param {any} row */ row => row[CANONICAL_ROW_ID])
  /** @param {bigint} next */
  const idsFrom = next => pending.map((rowId, index) => /** @type {[string | number, string]} */ ([rowId, String(next + BigInt(index))]))
  const next = await writeGeneratedLogicalIds(db, {
    rows: resourceRows,
    column: idColumn,
    first: await nextIntegerLogicalId(db, resourceRows(), idColumn),
    count: pending.length,
    write: first => {
      let sql = 'case ??'
      /** @type {Array<string | number>} */
      const bindings = [CANONICAL_ROW_ID]
      for (const [rowId, id] of idsFrom(first)) {
        sql += ' when ? then ?'
        bindings.push(rowId, id)
      }
      return resourceRows().whereIn(CANONICAL_ROW_ID, pending).update({ [idColumn]: db.raw(`${sql} end`, bindings) })
    }
  })
  for (const [rowId, id] of idsFrom(next)) assigned.set(String(rowId), id)
  return assigned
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
 * How a descriptor's rows translate, found once per descriptor: every row of a
 * resource reads the same slots and leaves out the same columns.
 * @typedef {{
 *   attributeSlots: Array<[string, string]>,
 *   belongsTo: Array<[string, any]>,
 *   polymorphicBelongsTo: Array<[string, any]>,
 *   excludedColumns: Set<string>,
 *   readColumns: string[]
 * }} CanonicalTranslation
 */
/** @type {WeakMap<object, CanonicalTranslation>} */
const canonicalTranslations = new WeakMap()
/** @type {ReadonlySet<string>} */
const NO_EXTRA_FIELDS = new Set()

/** @param {unknown} column @returns {column is string} */
const isColumn = column => typeof column === 'string' && column !== ''

/** @param {Partial<CanonicalDescriptor>} descriptor @returns {CanonicalTranslation} */
const canonicalTranslation = (descriptor) => {
  const known = canonicalTranslations.get(descriptor)
  if (known) return known
  const logicalIdColumn = getCanonicalResourceIdColumn(descriptor)
  const attributeSlots = Object.entries(descriptor.reverseAttributes || {})
  const belongsTo = Object.entries(descriptor.belongsTo || {})
  const polymorphicBelongsTo = Object.entries(descriptor.polymorphicBelongsTo || {})
  // The columns a row's translation reads, in the order it reads them.
  const readColumns = [...new Set([
    'id',
    logicalIdColumn,
    ...attributeSlots.map(([slot]) => slot),
    ...belongsTo.flatMap(([, info]) => [info.idColumn, info.typeColumn]),
    ...polymorphicBelongsTo.flatMap(([, info]) => [info.typeColumn, info.idColumn])
  ].filter(isColumn))]
  /** @type {Partial<CanonicalDescriptor['canonical']>} */
  const canonical = descriptor.canonical || {}
  /** @type {CanonicalTranslation} */
  const translation = {
    attributeSlots,
    belongsTo,
    polymorphicBelongsTo,
    excludedColumns: new Set([
      ...readColumns,
      ...[canonical.tenantColumn, canonical.resourceColumn, 'created_at', 'updated_at', 'deleted_at'].filter(isColumn)
    ]),
    readColumns
  }
  canonicalTranslations.set(descriptor, translation)
  return translation
}

/**
 * The columns of the canonical table a row's translation reads (the physical
 * and logical ids, the descriptor's slots and its link columns), so a read
 * that is translated selects them alone.
 * @param {Partial<CanonicalDescriptor>} descriptor
 * @returns {readonly string[]}
 */
export const getCanonicalReadColumns = (descriptor = {}) => canonicalTranslation(descriptor).readColumns

/**
 * @param {StorageRow} [row]
 * @param {Partial<CanonicalDescriptor>} [descriptor]
 * @param {{ allowedExtraFields?: Iterable<string> | ReadonlySet<string> }} [options]
 * @returns {{ attributes: StorageRow, relationships: Record<string, { data: { type: string, id: string } | null }> }}
 */
export const translateCanonicalRecordFromStorage = (row = {}, descriptor = {}, options = {}) => {
  /** @type {StorageRow} */
  const attributes = {}
  const translation = canonicalTranslation(descriptor)
  const extra = options.allowedExtraFields
  const allowedExtraFields = extra instanceof Set ? extra : extra ? new Set(extra) : NO_EXTRA_FIELDS

  for (const [slot, logical] of translation.attributeSlots) {
    if (slot in row) {
      attributes[logical] = row[slot]
    }
  }

  /** @type {Record<string, { data: { type: string, id: string } | null }>} */
  const relationships = {}

  for (const [alias, info] of translation.belongsTo) {
    const backingField = descriptor.reverseAttributes?.[info.idColumn]
    if (backingField !== undefined) delete attributes[backingField]
    const idValue = row[info.idColumn]
    const relationshipData = idValue == null
      ? null
      : { type: info.target, id: String(idValue) }

    relationships[alias] = { data: relationshipData }
  }

  for (const [alias, info] of translation.polymorphicBelongsTo) {
    delete attributes[info.typeField]
    delete attributes[info.idField]
    const typeValue = info.typeColumn ? row[info.typeColumn] : null
    const idValue = info.idColumn ? row[info.idColumn] : null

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

  // Only a query field's own column can join the attributes.
  if (allowedExtraFields.size > 0) {
    for (const [columnName, value] of Object.entries(row)) {
      if (translation.excludedColumns.has(columnName) || !allowedExtraFields.has(columnName)) continue
      attributes[columnName] = value
    }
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
