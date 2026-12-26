// @ts-check
import { serializeFieldValueForStorage } from './storage-mapping.js'
import { getPolymorphicLinkage } from '../querying-writing/relationship-contracts.js'
import { INDEXED_STRING_LENGTH } from '../anyapi/schema-utils.js'
import { RestApiValidationError } from '../../../../lib/rest-api-errors.js'
import { databaseFamily } from '../querying-writing/database-capabilities.js'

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
