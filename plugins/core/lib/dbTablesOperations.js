/**
 * @file Creates Knex table definitions and migration plans from json-rest-schema definitions
 */

import { assertWritableKnexColumns, buildStorageInfo } from './storage/storage-mapping.js'
import { introspectKnexColumnConstraints, missingTableError, normalizeRows } from './dbIntrospection.js'
import { createKnexTransaction } from '../../../lib/knex-transaction.js'
import { transactionMethod, withWriteOutcome } from '../../../lib/error-context.js'
import { assertFieldNameMap, assertTableMetadataLists } from './querying-writing/field-utils.js'
import { getSchemaCapabilities } from './querying-writing/database-capabilities.js'
import { mysqlBlobColumnBytes, mysqlBlobColumnType } from './querying-writing/blob-fields.js'

const runOwnedTransaction = withWriteOutcome(transactionMethod)

const MYSQL_DIALECT_PATTERN = /mysql/i
// MySQL's index kinds and PostgreSQL's access methods.
const INDEX_TYPES = new Set(['BTREE', 'HASH', 'FULLTEXT', 'SPATIAL', 'GIN', 'GIST', 'SPGIST', 'BRIN'])

function normalizeText (value) {
  if (value == null) return ''
  return String(value).trim()
}

function quoteJsString (value) {
  const escaped = String(value)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')

  return `'${escaped}'`
}

function formatArrayLiteral (values = []) {
  return `[${values.map((value) => quoteJsString(value)).join(', ')}]`
}

function formatPlainObjectLiteral (value) {
  const entries = Object.entries(value).map(([key, entryValue]) => {
    return `${JSON.stringify(key)}: ${formatCodeLiteral(entryValue)}`
  })

  return `{ ${entries.join(', ')} }`
}

function formatCodeLiteral (value) {
  if (value === undefined) {
    throw new Error('Cannot generate a migration literal from undefined.')
  }

  if (typeof value === 'function') {
    throw new Error('Cannot generate deterministic migrations for function defaults.')
  }

  if (typeof value === 'string') {
    return quoteJsString(value)
  }

  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'number') {
    return String(value)
  }

  if (typeof value === 'boolean') {
    return value ? 'true' : 'false'
  }

  if (value === null) {
    return 'null'
  }

  if (Array.isArray(value)) {
    return `[${value.map((entry) => formatCodeLiteral(entry)).join(', ')}]`
  }

  if (typeof value === 'object') {
    return formatPlainObjectLiteral(value)
  }

  return JSON.stringify(value)
}

function detectKnexDialect (knex) {
  return normalizeText(
    knex?.client?.config?.client ||
    knex?.client?.dialect ||
    knex?.client?.driverName
  ).toLowerCase()
}

function isMysqlDialect (dialect = '') {
  return MYSQL_DIALECT_PATTERN.test(String(dialect || ''))
}

function ensureStringArray (value, label) {
  const values = Array.isArray(value) ? value : [value]
  const normalized = values
    .map((entry) => normalizeText(entry))
    .filter(Boolean)

  if (normalized.length < 1) {
    throw new Error(`${label} must define at least one column.`)
  }

  return normalized
}

function escapeEnumValues (values, dialect) {
  // Knex's enum compiler interpolates its values without escaping SQL literals.
  return values.map(value => {
    const text = String(value)
    return (isMysqlDialect(dialect) ? text.replace(/\\/g, '\\\\') : text).replace(/'/g, "''")
  })
}

function quotePostgresString (value) {
  const text = String(value).replace(/'/g, "''")
  // Keep literal question marks away from Knex's PostgreSQL binding-position pass.
  return text.includes('?') ? `U&'${text.replace(/\\/g, '\\005c').replace(/\?/g, '\\003f')}'` : `'${text}'`
}

function defaultStringValue (definition) {
  if (!hasStaticDefault(definition)) return null
  if (typeof definition.defaultTo === 'string') return definition.defaultTo
  if (['array', 'object', 'serialize'].includes(definition.type) && definition.defaultTo !== null) return JSON.stringify(definition.defaultTo)
  return null
}

function hasJsonDefault (definition) {
  return ['array', 'object', 'serialize'].includes(definition.type) && hasStaticDefault(definition) && definition.defaultTo !== null
}

function columnDefaultLiteral (definition, dialect) {
  const text = defaultStringValue(definition)
  if (text === null) return null
  const literal = ['pg', 'postgresql'].includes(dialect) ? quotePostgresString(text) : `'${escapeEnumValues([text], dialect)[0]}'`
  if (hasJsonDefault(definition)) return `(${literal})`.replace(/\?/g, '\\?')
  return ['pg', 'postgresql'].includes(dialect) && text.includes('?') ? literal : null
}

function buildSetColumnType (values = []) {
  const normalized = values.map((value) => normalizeText(value)).filter(Boolean)
  if (normalized.length < 1) {
    throw new Error('setValues must contain at least one value.')
  }

  return `set(${escapeEnumValues(normalized, 'mysql2').map(value => `'${value}'`).join(', ')})`
}

function createTableBuilderContext (schemaStructure = {}, idColumn = 'id', storage = undefined) {
  const storageInfo = buildStorageInfo({ schemaStructure, idProperty: idColumn, storage })
  assertWritableKnexColumns(storageInfo)
  return {
    schemaStructure,
    idProperty: idColumn,
    storageInfo
  }
}

function resolveFieldOrColumnName (tableContext, fieldOrColumn) {
  const normalized = normalizeText(fieldOrColumn)
  if (!normalized) return ''

  if (normalized === 'id') {
    return tableContext.storageInfo.idColumn
  }

  return tableContext.storageInfo.fields[normalized]?.column || normalized
}

function getColumnNameForDefinition (tableContext, fieldName) {
  return resolveFieldOrColumnName(tableContext, fieldName)
}

const NULLS_NOT_DISTINCT_SQL = columns => `alter table ?? add constraint ?? unique nulls not distinct (${columns.map(() => '??').join(', ')})`

function nullsNotDistinctRefusal ({ anyapi, dialect, version }) {
  if (anyapi) return 'AnyAPI storage builds no index from indexes entries'
  if (!dialect) return "a migration generated without a dialect cannot tell its database; generate the migration with dialect: 'pg'"
  if (isSqliteDialectName(dialect)) return 'SQLite counts every NULL as distinct in a unique index'
  if (isMysqlDialect(dialect)) return 'MySQL and MariaDB count every NULL as distinct in a unique index'
  if (!['pg', 'postgresql'].includes(dialect)) return `'${dialect}' has no such index`
  const major = Number(/PostgreSQL (\d+)/.exec(String(version ?? ''))?.[1])
  return major < 15 ? `this server is PostgreSQL ${major}` : null
}

/**
 * Refuses an `indexes` entry's `nullsDistinct` where it cannot hold: a value
 * other than a boolean, `false` on a non-unique index, and `false` anywhere but
 * table storage on PostgreSQL 15 and later. An unknown PostgreSQL version (the
 * server has not answered yet) is not refused.
 * @param {unknown} indexes
 * @param {string} location
 * @param {{ anyapi?: boolean, dialect?: string, version?: string }} target
 */
export function assertNullsDistinctSupport (indexes, location, target) {
  for (const entry of Array.isArray(indexes) ? indexes : []) {
    if (entry?.nullsDistinct === undefined) continue
    const columns = Array.isArray(entry.columns) ? entry.columns : [entry.columns]
    const label = `Index ${entry.name ? `'${entry.name}'` : `(${columns.join(', ')})`} ${location}`
    if (typeof entry.nullsDistinct !== 'boolean') {
      throw new Error(`${label} sets nullsDistinct to ${JSON.stringify(entry.nullsDistinct)}; it takes true or false.`)
    }
    if (entry.nullsDistinct) continue
    if (entry.unique !== true) {
      throw new Error(`${label} sets nullsDistinct: false without unique: true; only a unique index compares NULLs.`)
    }
    const refusal = nullsNotDistinctRefusal({ ...target, dialect: normalizeText(target.dialect).toLowerCase() })
    if (refusal) throw new Error(`${label} sets nullsDistinct: false, which only table storage on PostgreSQL 15 and later holds (NULLS NOT DISTINCT); ${refusal}.`)
  }
}

function normalizeTopLevelIndexes (schemaLike, tableName, tableContext) {
  const indexes = Array.isArray(schemaLike?.indexes) ? schemaLike.indexes : []

  return indexes.map((indexDef, indexPosition) => {
    if (!indexDef || typeof indexDef !== 'object' || Array.isArray(indexDef)) {
      throw new Error(`Index metadata for table '${tableName}' must be an object.`)
    }

    const columns = ensureStringArray(indexDef.columns, `Index ${indexPosition + 1}`)
      .map((column) => resolveFieldOrColumnName(tableContext, column))
    const unique = indexDef.unique === true
    const indexType = normalizeText(indexDef.indexType).toUpperCase()
    const name = normalizeText(indexDef.name) || `${unique ? 'uq' : 'idx'}_${tableName}_${columns.join('_')}`

    if (unique && indexType) {
      throw new Error(`Unique index '${name}' on table '${tableName}' cannot define indexType.`)
    }
    // Knex writes indexType into the DDL unquoted.
    if (indexType && !INDEX_TYPES.has(indexType)) {
      throw new Error(`Index '${name}' on table '${tableName}' has unknown indexType '${indexType}'; use one of ${[...INDEX_TYPES].join(', ')}.`)
    }

    return {
      name,
      unique,
      columns,
      indexType,
      ...(indexDef.nullsDistinct === false ? { nullsDistinct: false } : {})
    }
  })
}

function normalizeFieldIndexes (schemaStructure, tableName, tableContext) {
  const indexes = []

  for (const [fieldName, definition] of Object.entries(schemaStructure)) {
    const columnName = getColumnNameForDefinition(tableContext, fieldName)

    if (definition.unique === true) {
      indexes.push({
        name: `uq_${tableName}_${columnName}`,
        unique: true,
        columns: [columnName],
        indexType: ''
      })
    }

    if (definition.index === true) {
      indexes.push({
        name: `idx_${tableName}_${columnName}`,
        unique: false,
        columns: [columnName],
        indexType: ''
      })
    }
  }

  return indexes
}

// InnoDB's 3,072-byte key holds 768 utf8mb4 characters; PostgreSQL and MySQL names hold 63.
const LOOKUP_INDEX_MAX_CHARACTERS = 768
const INDEX_NAME_MAX_LENGTH = 63

function boundedIndexName (name) {
  if (name.length <= INDEX_NAME_MAX_LENGTH) return name
  let hash = 0x811c9dc5
  for (let position = 0; position < name.length; position++) {
    hash = Math.imul(hash ^ name.charCodeAt(position), 0x01000193) >>> 0
  }
  const suffix = hash.toString(16).padStart(8, '0')
  return `${name.slice(0, INDEX_NAME_MAX_LENGTH - suffix.length - 1)}_${suffix}`
}

function holdsPlainIndex (definition = {}) {
  const shape = normalizeColumnShape(definition)
  if (shape === 'json' || shape === 'binary') return false
  return shape !== 'string' || (definition.maxLength || 255) <= LOOKUP_INDEX_MAX_CHARACTERS
}

const indexLeadsWith = (index, columns) => columns.every((column, position) => index.columns[position] === column)

/**
 * The indexes the library's own reads need, as AnyAPI gives its indexed and
 * belongsTo slots: each `indexed: true` field (cross-table filters), each
 * belongsTo, `references` and foreign-key column (includes, linkage and
 * cascades), and each polymorphic (type, id) pair, over columns the structure
 * declares. A column with `index: false`, or one a declared index already
 * leads with, gets none.
 */
function deriveLookupIndexes (schemaLike, tableName, tableContext, { declaredIndexes, foreignKeys, idColumn }) {
  const structure = schemaLike.structure
  const columnOf = fieldName => getColumnNameForDefinition(tableContext, fieldName)
  const definitionOf = new Map(Object.entries(structure).map(([fieldName, definition]) => [columnOf(fieldName), definition]))
  const candidates = []
  for (const relationship of Object.values(schemaLike.relationships || {})) {
    const { typeField, idField } = relationship?.belongsToPolymorphic || {}
    if (structure[typeField] && structure[idField]) candidates.push([columnOf(typeField), columnOf(idField)])
  }
  for (const foreignKey of foreignKeys) candidates.push(foreignKey.columns)
  for (const [fieldName, definition] of Object.entries(structure)) {
    if (definition.indexed === true || definition.belongsTo || definition.references) candidates.push([columnOf(fieldName)])
  }

  const indexes = [...declaredIndexes]
  const lookupIndexes = []
  const baseName = tableName.split('.').at(-1)
  // Wider candidates first, so a (type, id) pair also serves a lone type column.
  for (const columns of candidates.sort((left, right) => right.length - left.length)) {
    if (columns[0] === idColumn) continue
    if (columns.some(column => !definitionOf.has(column) || definitionOf.get(column).index === false || !holdsPlainIndex(definitionOf.get(column)))) continue
    if (indexes.some(index => indexLeadsWith(index, columns))) continue
    const name = boundedIndexName(`idx_${baseName}_${columns.join('_')}`)
    if (indexes.some(index => index.name === name)) continue
    const index = { name, unique: false, columns, indexType: '' }
    indexes.push(index)
    lookupIndexes.push(index)
  }
  return lookupIndexes
}

const FOREIGN_KEY_RULES = new Set(['CASCADE', 'RESTRICT', 'SET NULL', 'SET DEFAULT', 'NO ACTION'])

// Knex writes the rule into the DDL unquoted, and a generated migration into its source.
function foreignKeyRule (value, option, name, tableName) {
  const rule = normalizeText(value).toUpperCase()
  if (rule && !FOREIGN_KEY_RULES.has(rule)) {
    throw new Error(`Foreign key '${name}' on table '${tableName}' has the unknown ${option} rule '${rule}'; use one of ${[...FOREIGN_KEY_RULES].join(', ')}.`)
  }
  return rule
}

function normalizeTopLevelForeignKeys (schemaLike, tableName, tableContext) {
  const foreignKeys = Array.isArray(schemaLike?.foreignKeys) ? schemaLike.foreignKeys : []

  return foreignKeys.map((foreignKeyDef, foreignKeyPosition) => {
    if (!foreignKeyDef || typeof foreignKeyDef !== 'object' || Array.isArray(foreignKeyDef)) {
      throw new Error(`Foreign key metadata for table '${tableName}' must be an object.`)
    }

    const columns = ensureStringArray(foreignKeyDef.columns, `Foreign key ${foreignKeyPosition + 1}`)
      .map((column) => resolveFieldOrColumnName(tableContext, column))
    const referencedTableName = normalizeText(
      foreignKeyDef.referencedTableName ||
      foreignKeyDef.table ||
      foreignKeyDef.references?.table
    )

    if (!referencedTableName) {
      throw new Error(`Foreign key ${foreignKeyPosition + 1} on table '${tableName}' requires referencedTableName.`)
    }

    const referencedColumns = ensureStringArray(
      foreignKeyDef.referencedColumns ||
      foreignKeyDef.references?.columns ||
      foreignKeyDef.references?.column ||
      'id',
      `Foreign key ${foreignKeyPosition + 1}`
    )
    const name = normalizeText(foreignKeyDef.name) || `${tableName}_${columns.join('_')}_foreign`

    return {
      name,
      columns,
      referencedTableName,
      referencedColumns,
      deleteRule: foreignKeyRule(foreignKeyDef.deleteRule || foreignKeyDef.onDelete, 'onDelete', name, tableName),
      updateRule: foreignKeyRule(foreignKeyDef.updateRule || foreignKeyDef.onUpdate, 'onUpdate', name, tableName)
    }
  })
}

function normalizeFieldForeignKeys (schemaStructure, tableName, tableContext) {
  const foreignKeys = []

  for (const [fieldName, definition] of Object.entries(schemaStructure)) {
    if (!definition.references) continue

    const columnName = getColumnNameForDefinition(tableContext, fieldName)
    const referencedTableName = normalizeText(definition.references.table)
    if (!referencedTableName) {
      throw new Error(`Field '${fieldName}' on table '${tableName}' declares references without a table; use references: { table: 'users', column: 'id' }.`)
    }
    const name = normalizeText(definition.references.name) || `${tableName}_${columnName}_foreign`
    foreignKeys.push({
      name,
      columns: [columnName],
      referencedTableName,
      referencedColumns: [normalizeText(definition.references.column || 'id')],
      deleteRule: foreignKeyRule(definition.references.onDelete, 'onDelete', name, tableName),
      updateRule: foreignKeyRule(definition.references.onUpdate, 'onUpdate', name, tableName)
    })
  }

  return foreignKeys
}

function normalizeCheckConstraints (schemaLike, tableName) {
  const constraints = Array.isArray(schemaLike?.checkConstraints) ? schemaLike.checkConstraints : []

  return constraints.map((constraintDef, constraintIndex) => {
    if (!constraintDef || typeof constraintDef !== 'object' || Array.isArray(constraintDef)) {
      throw new Error(`Check constraint metadata for table '${tableName}' must be an object.`)
    }

    const clause = normalizeText(constraintDef.clause)
    if (!clause) {
      throw new Error(`Check constraint ${constraintIndex + 1} on table '${tableName}' requires a clause.`)
    }

    return {
      name: normalizeText(constraintDef.name) || `${tableName}_check_${constraintIndex + 1}`,
      clause
    }
  })
}

function dedupeBySignature (entries, signatureFn, sortFn) {
  const deduped = new Map()

  for (const entry of entries) {
    deduped.set(signatureFn(entry), entry)
  }

  return [...deduped.values()].sort(sortFn)
}

function compareByName (left, right) {
  return left.name.localeCompare(right.name)
}

function normalizeColumnShape (definition = {}) {
  if (Array.isArray(definition.enum) && definition.enum.length > 0) {
    return 'enum'
  }
  if (Array.isArray(definition.setValues) && definition.setValues.length > 0) {
    return 'set'
  }

  switch (definition.type) {
    case 'integer':
    case 'id':
      return 'integer'
    case 'number':
      return definition.precision !== undefined && definition.scale !== undefined ? 'decimal' : 'float'
    case 'boolean':
      return 'boolean'
    case 'date':
      return 'date'
    case 'dateTime':
      return 'datetime'
    case 'time':
      return 'time'
    case 'epochMilliseconds':
    case 'epochSeconds':
      return 'bigint'
    case 'array':
    case 'object':
    case 'serialize':
      return 'json'
    case 'blob':
    case 'file':
      return 'binary'
    case 'string':
    case 'none':
    default:
      return 'string'
  }
}

function normalizeDesiredTypeKind (definition = {}) {
  if (Array.isArray(definition.enum) && definition.enum.length > 0) {
    return 'string'
  }
  if (Array.isArray(definition.setValues) && definition.setValues.length > 0) {
    return 'string'
  }

  switch (definition.type) {
    case 'integer':
    case 'id':
      return 'integer'
    case 'number':
      return 'number'
    case 'boolean':
      return 'boolean'
    case 'date':
      return 'date'
    case 'dateTime':
      return 'datetime'
    case 'time':
      return 'time'
    case 'array':
    case 'object':
    case 'serialize':
      return 'json'
    case 'blob':
    case 'file':
      return 'binary'
    case 'epochMilliseconds':
    case 'epochSeconds':
      return 'integer'
    case 'xid8':
      return 'xid8'
    case 'string':
    case 'none':
    default:
      return 'string'
  }
}

function normalizeComparableDefault (value, type) {
  if (value === undefined) return undefined
  if (typeof value === 'boolean') return value ? '1' : '0'
  if (value === null) return null
  if (typeof value === 'object') return JSON.stringify(value)
  if (['number', 'integer', 'id', 'epochMilliseconds', 'epochSeconds'].includes(type)) {
    const parts = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(value))
    if (parts) {
      const whole = parts[2].replace(/^0+(?=\d)/, '')
      const fraction = (parts[3] || '').replace(/0+$/, '')
      return `${whole === '0' && !fraction ? '' : parts[1]}${whole}${fraction ? `.${fraction}` : ''}`
    }
  }
  return String(value)
}

const hasStaticDefault = (definition = {}) => (
  definition.defaultTo !== undefined && typeof definition.defaultTo !== 'function'
)

function normalizeDesiredColumn (tableContext, fieldName, definition, options = {}) {
  // A primary key column is never null, declared required or not.
  const nullable = definition.nullable === true
    ? true
    : !(definition.required === true || definition.nullable === false || definition.primary === true)
  const shape = normalizeColumnShape(definition)

  return {
    fieldName,
    name: getColumnNameForDefinition(tableContext, fieldName),
    definition,
    shape,
    typeKind: normalizeDesiredTypeKind(definition),
    nullable,
    required: definition.required === true,
    hasDefault: hasStaticDefault(definition) && definition.defaultTo !== null,
    defaultValue: hasStaticDefault(definition) && definition.defaultTo !== null
      ? normalizeComparableDefault(definition.defaultTo, definition.type)
      : undefined,
    unsigned: definition.type === 'id' ? definition.unsigned !== false : definition.unsigned === true,
    maxLength: shape === 'string' ? (definition.maxLength || 255) : null,
    numericPrecision: definition.precision ?? null,
    numericScale: definition.scale ?? null,
    datetimePrecision: ['datetime', 'time'].includes(shape) ? (definition.temporalPrecision ?? 6) : null,
    enumValues: Array.isArray(definition.enum) ? definition.enum.map((value) => String(value)) : [],
    setValues: Array.isArray(definition.setValues) ? definition.setValues.map((value) => String(value)) : [],
    autoIncrement: options.autoIncrement === true
  }
}

function buildImplicitIdDefinition (idColumn) {
  return {
    type: 'id',
    primary: true,
    storage: {
      column: idColumn
    }
  }
}

function assertNativeSetSupport ({ schemaStructure }, dialect) {
  if (getSchemaCapabilities(dialect).setValues) return
  for (const [fieldName, definition] of Object.entries(schemaStructure)) {
    if (Array.isArray(definition?.setValues) && definition.setValues.length > 0) {
      throw new Error(`Field '${fieldName}' uses setValues, which requires a MySQL-compatible knex client.`)
    }
  }
}

function resolveTableSchemaContext (schemaLike, options = {}) {
  const schemaStructure = schemaLike?.structure
  if (!schemaStructure || typeof schemaStructure !== 'object' || Array.isArray(schemaStructure)) {
    throw new Error('Table schema must provide a structure field map. Wrap field definitions as { structure: fields }.')
  }
  assertFieldNameMap(schemaStructure, 'table schema structure')
  assertTableMetadataLists(schemaLike, `for table '${options.tableName || 'table'}'`)
  for (const [fieldName, definition] of Object.entries(schemaStructure)) {
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
      throw new Error(`Field '${fieldName}' must have an object definition. Wrap bare field maps as { structure: fields }.`)
    }
  }
  // Generated migrations write these into JavaScript source, and Knex into DDL.
  for (const [fieldName, definition] of Object.entries(schemaStructure)) {
    for (const option of ['maxLength', 'precision', 'scale']) {
      const value = definition[option]
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw new Error(`Field '${fieldName}' ${option} must be a non-negative integer.`)
      }
    }
    // Only both together make a decimal column; either alone would give a double silently.
    if (definition.type === 'number' && (definition.precision === undefined) !== (definition.scale === undefined)) {
      const [declared, missing] = definition.precision === undefined ? ['scale', 'precision'] : ['precision', 'scale']
      throw new Error(`Field '${fieldName}' declares ${declared} without ${missing}; declare both for a decimal column, or neither for a double.`)
    }
  }
  const dialect = normalizeText(options.dialect).toLowerCase()
  const { temporalColumnFractionDigits } = getSchemaCapabilities(dialect)
  for (const [fieldName, definition] of Object.entries(schemaStructure)) {
    if (!['time', 'dateTime'].includes(definition?.type)) continue
    const precision = definition.temporalPrecision ?? 6
    if (!Number.isInteger(precision) || precision < 0) {
      throw new Error(`Field '${fieldName}' temporalPrecision must be a non-negative integer.`)
    }
    if (temporalColumnFractionDigits !== null && precision > temporalColumnFractionDigits) {
      throw new Error(`Field '${fieldName}' temporalPrecision exceeds the native maximum of ${temporalColumnFractionDigits} for '${dialect}'. Use a text column with an appropriate storage mapping for finer precision.`)
    }
    if (!dialect && precision > 6) {
      throw new Error(`Field '${fieldName}' temporalPrecision above 6 requires an explicit migration dialect.`)
    }
  }
  const configuredIdColumn = options.idProperty || schemaStructure.id?.storage?.column || 'id'
  const storage = options.storage ?? schemaLike?.storage
  const tableContext = createTableBuilderContext(schemaStructure, configuredIdColumn, storage)

  let resourceIdField = null
  for (const fieldName of Object.keys(schemaStructure)) {
    const columnName = getColumnNameForDefinition(tableContext, fieldName)
    if (columnName === configuredIdColumn) {
      resourceIdField = fieldName
      break
    }
  }
  const resourceIdDefinition = resourceIdField ? schemaStructure[resourceIdField] : null
  if (resourceIdDefinition && resourceIdDefinition.primary !== true && options.autoIncrement !== false && !['id', 'integer'].includes(resourceIdDefinition.type)) {
    throw new Error(`Cannot create an implicit auto-increment column for '${resourceIdDefinition.type}' resource ID '${resourceIdField}'. Declare primary: true for application-supplied IDs, or set autoIncrement: false.`)
  }

  const implicitIndexes = normalizeFieldIndexes(schemaStructure, options.tableName || 'table', tableContext)
  assertNullsDistinctSupport(schemaLike.indexes, `of table '${options.tableName || 'table'}'`, { dialect })
  const explicitIndexes = normalizeTopLevelIndexes(schemaLike, options.tableName || 'table', tableContext)
  const implicitForeignKeys = normalizeFieldForeignKeys(schemaStructure, options.tableName || 'table', tableContext)
  const explicitForeignKeys = normalizeTopLevelForeignKeys(schemaLike, options.tableName || 'table', tableContext)
  const checkConstraints = normalizeCheckConstraints(schemaLike, options.tableName || 'table')
  const declaredIndexes = dedupeBySignature(
    [...implicitIndexes, ...explicitIndexes],
    (entry) => `${entry.name}|${entry.unique ? 'unique' : 'index'}|${entry.columns.join(',')}|${entry.nullsDistinct ?? true}`,
    compareByName
  )
  const foreignKeys = dedupeBySignature(
    [...implicitForeignKeys, ...explicitForeignKeys],
    (entry) => `${entry.name}|${entry.columns.join(',')}|${entry.referencedTableName}|${entry.referencedColumns.join(',')}`,
    compareByName
  )
  const lookupIndexes = deriveLookupIndexes(schemaLike, options.tableName || 'table', tableContext, {
    declaredIndexes,
    foreignKeys,
    idColumn: configuredIdColumn
  })

  return {
    schemaStructure,
    idColumn: configuredIdColumn,
    resourceIdField,
    hasPrimaryIdField: resourceIdDefinition?.primary === true,
    tableContext,
    indexes: [...declaredIndexes, ...lookupIndexes].sort(compareByName),
    lookupIndexNames: new Set(lookupIndexes.map(index => index.name)),
    foreignKeys,
    checkConstraints: dedupeBySignature(
      checkConstraints,
      (entry) => `${entry.name}|${entry.clause}`,
      compareByName
    )
  }
}

// resolveTableSchemaContext has validated temporalPrecision.
function timeColumnType (definition) {
  const precision = definition.temporalPrecision ?? 6
  return `time(${precision})`
}

function mapTypeToKnex (table, columnName, definition, options = {}) {
  const {
    precision,
    scale,
    maxLength,
    unsigned,
    temporalPrecision
  } = definition
  const enumValues = Array.isArray(definition.enum) ? definition.enum : []
  const setValues = Array.isArray(definition.setValues) ? definition.setValues : []
  const dialect = normalizeText(options.dialect).toLowerCase()

  if (setValues.length > 0) {
    return table.specificType(columnName, buildSetColumnType(setValues))
  }

  switch (definition.type) {
    case 'string':
      if (enumValues.length > 0) {
        if (options.alter === true && (['pg', 'postgresql'].includes(dialect) || isSqliteDialectName(dialect))) return table.text(columnName)
        if (['pg', 'postgresql'].includes(dialect)) return table.specificType(columnName, `text check (${buildEnumCheckClause(columnName, enumValues, dialect)})`)
        return table.enu(columnName, escapeEnumValues(enumValues, dialect))
      }
      return maxLength ? table.string(columnName, maxLength) : table.string(columnName)

    case 'number':
      if (precision !== undefined && scale !== undefined) {
        return table.decimal(columnName, precision, scale)
      }
      // A JavaScript number is a double; Knex's float is float(8,2) on MySQL and single precision on PostgreSQL.
      return table.double(columnName)

    case 'integer':
      return unsigned === true ? table.integer(columnName).unsigned() : table.integer(columnName)

    case 'id': {
      const col = table.integer(columnName)
      return unsigned !== false ? col.unsigned() : col
    }

    case 'boolean':
      return table.boolean(columnName)

    case 'date':
      return table.date(columnName)

    case 'dateTime':
      return table.datetime(columnName, { precision: temporalPrecision ?? 6 })

    case 'time':
      // Knex's PostgreSQL time builder ignores its precision argument.
      return table.specificType(columnName, timeColumnType(definition))

    case 'epochMilliseconds':
    case 'epochSeconds':
      return table.bigInteger(columnName)

    case 'xid8':
      return table.specificType(columnName, 'xid8')

    case 'array':
    case 'object':
    case 'serialize':
      if (hasJsonDefault(definition)) return table.specificType(columnName, 'json')
      return table.json(columnName)

    case 'blob':
      // MySQL's BLOB holds 64 KiB; each binary type holds a maximum of its own.
      return isMysqlDialect(dialect) && definition.maxBytes ? table.specificType(columnName, mysqlBlobColumnType(definition.maxBytes)) : table.binary(columnName)

    case 'file':
      return table.binary(columnName)

    case 'none':
    default:
      return table.string(columnName)
  }
}

function applyColumnConstraints (column, definition, knex, dialect) {
  if (definition.nullable === true) {
    column.nullable()
  } else if (definition.required === true || definition.nullable === false) {
    column.notNullable()
  }

  if (hasStaticDefault(definition)) {
    const literal = columnDefaultLiteral(definition, dialect)
    column.defaultTo(literal === null ? definition.defaultTo : knex.raw(literal))
  }

  if (definition.primary === true) {
    column.primary()
  }

  if (definition.comment) {
    column.comment(definition.comment)
  }
}

function applyTableMetadata (table, tableSchemaContext, knex) {
  for (const index of tableSchemaContext.indexes) {
    // Knex has no NULLS NOT DISTINCT: the table's creation adds it after (nullsNotDistinctStatements).
    if (index.nullsDistinct === false) continue
    if (index.unique) {
      table.unique(index.columns, index.name)
      continue
    }

    const indexOptions = index.indexType
      ? { indexType: index.indexType }
      : undefined
    table.index(index.columns, index.name, indexOptions)
  }

  for (const foreignKey of tableSchemaContext.foreignKeys) {
    const reference = table.foreign(foreignKey.columns, foreignKey.name)
      .references(foreignKey.referencedColumns)
      .inTable(foreignKey.referencedTableName)

    if (foreignKey.deleteRule) {
      reference.onDelete(foreignKey.deleteRule)
    }

    if (foreignKey.updateRule) {
      reference.onUpdate(foreignKey.updateRule)
    }
  }

  for (const constraint of tableSchemaContext.checkConstraints) {
    table.check(constraint.clause, [], knex.raw('??', [constraint.name]).toQuery())
  }
}

function buildColumnBuilderCode (columnName, definition, options = {}) {
  const dialect = normalizeText(options.dialect).toLowerCase()
  const enumValues = Array.isArray(definition.enum) ? definition.enum : []
  const setValues = Array.isArray(definition.setValues) ? definition.setValues : []
  if (!dialect && (enumValues.some(value => /[\\?]/.test(String(value))) || defaultStringValue(definition)?.includes('?') || (hasJsonDefault(definition) && /[\\']/.test(defaultStringValue(definition))))) {
    throw new Error(`Field '${columnName}' requires an explicit migration dialect for SQL-sensitive enum/default values.`)
  }
  let line = ''

  if (setValues.length > 0) {
    if (!dialect) {
      throw new Error(`Field '${columnName}' uses setValues and requires an explicit migration dialect.`)
    }
    if (!isMysqlDialect(dialect)) {
      throw new Error(`Field '${columnName}' uses setValues, which requires a MySQL-compatible migration target.`)
    }
    line = `table.specificType(${quoteJsString(columnName)}, ${quoteJsString(buildSetColumnType(setValues))})`
  } else {
    switch (definition.type) {
      case 'string':
        if (enumValues.length > 0 && options.alter === true && (['pg', 'postgresql'].includes(dialect) || isSqliteDialectName(dialect))) {
          line = `table.text(${quoteJsString(columnName)})`
        } else if (enumValues.length > 0 && ['pg', 'postgresql'].includes(dialect)) {
          line = `table.specificType(${quoteJsString(columnName)}, ${quoteJsString(`text check (${buildEnumCheckClause(columnName, enumValues, dialect)})`)})`
        } else if (enumValues.length > 0) {
          line = `table.enu(${quoteJsString(columnName)}, ${formatArrayLiteral(escapeEnumValues(enumValues, dialect))})`
        } else {
          line = definition.maxLength
            ? `table.string(${quoteJsString(columnName)}, ${definition.maxLength})`
            : `table.string(${quoteJsString(columnName)})`
        }
        break

      case 'number':
        if (definition.precision !== undefined && definition.scale !== undefined) {
          line = `table.decimal(${quoteJsString(columnName)}, ${definition.precision}, ${definition.scale})`
        } else {
          line = `table.double(${quoteJsString(columnName)})`
        }
        break

      case 'integer':
        line = `table.integer(${quoteJsString(columnName)})`
        if (definition.unsigned === true) line += '.unsigned()'
        break

      case 'id':
        line = `table.integer(${quoteJsString(columnName)})`
        if (definition.unsigned !== false) {
          line += '.unsigned()'
        }
        break

      case 'boolean':
        line = `table.boolean(${quoteJsString(columnName)})`
        break

      case 'date':
        line = `table.date(${quoteJsString(columnName)})`
        break

      case 'dateTime':
        line = `table.datetime(${quoteJsString(columnName)}, { precision: ${definition.temporalPrecision ?? 6} })`
        break

      case 'time':
        line = `table.specificType(${quoteJsString(columnName)}, ${quoteJsString(timeColumnType(definition))})`
        break

      case 'epochMilliseconds':
      case 'epochSeconds':
        line = `table.bigInteger(${quoteJsString(columnName)})`
        break

      case 'xid8':
        line = `table.specificType(${quoteJsString(columnName)}, 'xid8')`
        break

      case 'array':
      case 'object':
      case 'serialize':
        line = hasJsonDefault(definition) ? `table.specificType(${quoteJsString(columnName)}, 'json')` : `table.json(${quoteJsString(columnName)})`
        break

      case 'blob':
        if (isMysqlDialect(dialect) && definition.maxBytes) {
          line = `table.specificType(${quoteJsString(columnName)}, ${quoteJsString(mysqlBlobColumnType(definition.maxBytes))})`
        } else if (!dialect && definition.maxBytes > 65535) {
          throw new Error(`Field '${columnName}' is a blob of more than 64 KiB, whose MySQL column type a migration needs an explicit dialect to choose.`)
        } else {
          line = `table.binary(${quoteJsString(columnName)})`
        }
        break

      case 'file':
        line = `table.binary(${quoteJsString(columnName)})`
        break

      case 'none':
      default:
        line = `table.string(${quoteJsString(columnName)})`
    }
  }

  if (definition.nullable === true) {
    line += '.nullable()'
  } else if (definition.required === true || definition.nullable === false) {
    line += '.notNullable()'
  }

  if (hasStaticDefault(definition)) {
    const literal = columnDefaultLiteral(definition, dialect)
    line += `.defaultTo(${literal === null ? formatCodeLiteral(definition.defaultTo) : `knex.raw(${quoteJsString(literal)})`})`
  }

  if (definition.primary === true && options.includePrimary !== false) {
    line += '.primary()'
  }

  if (definition.comment) {
    line += `.comment(${quoteJsString(definition.comment)})`
  }

  if (options.alter === true) {
    // PostgreSQL's alter drops NOT NULL first, which a primary key column refuses.
    const alterOptions = options.alterOptions ?? (definition.primary === true ? { alterNullable: false } : undefined)
    line += alterOptions ? `.alter({ ${Object.entries(alterOptions).map(([key, value]) => `${key}: ${value}`).join(', ')} })` : '.alter()'
  }

  return line
}

function nullsNotDistinctStatement (tableName, index) {
  return [NULLS_NOT_DISTINCT_SQL(index.columns), [tableName, index.name, ...index.columns]]
}

function buildNullsNotDistinctCall (tableName, index) {
  const [sql, bindings] = nullsNotDistinctStatement(tableName, index)
  return `raw(${quoteJsString(sql)}, ${formatCodeLiteral(bindings)})`
}

function buildIndexLine (index) {
  if (index.unique) {
    return `table.unique(${formatCodeLiteral(index.columns)}, ${quoteJsString(index.name)})`
  }

  if (index.indexType) {
    return `table.index(${formatCodeLiteral(index.columns)}, ${quoteJsString(index.name)}, ${formatCodeLiteral({ indexType: index.indexType })})`
  }

  return `table.index(${formatCodeLiteral(index.columns)}, ${quoteJsString(index.name)})`
}

function buildForeignKeyLine (foreignKey) {
  let line = `table.foreign(${formatCodeLiteral(foreignKey.columns)}, ${quoteJsString(foreignKey.name)})`
  line += `.references(${formatCodeLiteral(foreignKey.referencedColumns)})`
  line += `.inTable(${quoteJsString(foreignKey.referencedTableName)})`

  if (foreignKey.deleteRule) {
    line += `.onDelete(${quoteJsString(foreignKey.deleteRule)})`
  }

  if (foreignKey.updateRule) {
    line += `.onUpdate(${quoteJsString(foreignKey.updateRule)})`
  }

  return line
}

function buildCheckConstraintLine (constraint) {
  return `table.check(${quoteJsString(constraint.clause)}, [], knex.raw('??', [${quoteJsString(constraint.name)}]).toQuery())`
}

function buildDesiredColumnsMap (tableSchemaContext, options = {}) {
  const desiredColumns = new Map()

  if (!tableSchemaContext.hasPrimaryIdField && options.autoIncrement === true) {
    const implicitIdDefinition = buildImplicitIdDefinition(tableSchemaContext.idColumn)
    desiredColumns.set(
      tableSchemaContext.idColumn,
      normalizeDesiredColumn(
        createTableBuilderContext({ id: implicitIdDefinition }, tableSchemaContext.idColumn),
        'id',
        implicitIdDefinition,
        { autoIncrement: true }
      )
    )
  }

  for (const [fieldName, definition] of Object.entries(tableSchemaContext.schemaStructure)) {
    if (fieldName === tableSchemaContext.resourceIdField && !tableSchemaContext.hasPrimaryIdField && options.autoIncrement === true) {
      continue
    }

    desiredColumns.set(
      getColumnNameForDefinition(tableSchemaContext.tableContext, fieldName),
      normalizeDesiredColumn(tableSchemaContext.tableContext, fieldName, definition)
    )
  }

  return desiredColumns
}

function valuesEqual (left, right) {
  return JSON.stringify(left) === JSON.stringify(right)
}

function normalizeSnapshotDefaultValue (column = {}) {
  if (!column.hasDefault) return undefined
  if (column.typeKind === 'boolean') {
    if (String(column.defaultValue).toLowerCase() === 'true') return '1'
    if (String(column.defaultValue).toLowerCase() === 'false') return '0'
  }
  return normalizeComparableDefault(column.defaultValue, column.typeKind)
}

function singlePrecisionWarning (column, dialect) {
  const range = isMysqlDialect(dialect) ? ', and its declared range refuses larger values' : ''
  return `Column '${column.name}' is a single-precision '${column.columnType || column.dataType}' column, but a number field is a double: values keep about 7 significant digits${range}. Pass widenFloatColumns: true to alter it to double precision.`
}

// What each step does over the rows already in the table: what it checks, and whether writers wait meanwhile.
function collectStepWarnings (plan, { tableName, dialect, online, changesByColumn, checkedFirst, restoredForeignKeys }) {
  const pg = ['pg', 'postgresql'].includes(dialect)
  const mysql = isMysqlDialect(dialect)
  const warnings = []
  const offline = pg && !online
  const onlineHint = 'pass online: true to add it NOT VALID and validate it while writes continue'

  for (const column of plan.alterColumns) {
    const changes = changesByColumn.get(column.name)
    if (pg && changes.type) {
      warnings.push(`Column '${column.name}' changes type: PostgreSQL rewrites the table unless the old values convert unchanged, and reads and writes wait meanwhile (ACCESS EXCLUSIVE).`)
    }
    if (pg && changes.nullability && !column.nullable) {
      warnings.push(`Column '${column.name}' becomes not-null: PostgreSQL reads every row to check it while reads and writes wait (ACCESS EXCLUSIVE).`)
    }
    // MODIFY restates a single-precision float as a double, whatever else changes.
    if (mysql && (changes.type || changes.nullability || changes.widensFloat)) {
      warnings.push(`Column '${column.name}' is restated with MODIFY: MySQL and MariaDB copy the table for most type and nullability changes, and writes wait for the copy.`)
    }
  }

  for (const index of plan.addIndexes) {
    const columns = index.columns.join(', ')
    if (index.unique) {
      const counted = checkedFirst.has(index.name)
        ? `the migration first counts the values of (${columns}) held by more than one row, and refuses before any change if there are any`
        : 'its columns are new in this migration, so it is not counted first and the build itself refuses a duplicate'
      const lock = offline
        ? ' Reads and writes wait while it builds; pass online: true to build it concurrently.'
        : pg ? ' It is built concurrently, so writes continue.' : mysql ? ' MySQL and MariaDB build it in place, so writes continue.' : ''
      warnings.push(`Unique index '${index.name}' is built over the existing rows of '${tableName}': ${counted}.${lock}`)
    } else if (offline) {
      warnings.push(`Index '${index.name}' is built over every existing row of '${tableName}' while writes wait (CREATE INDEX holds a SHARE lock); pass online: true to build it concurrently.`)
    }
  }

  for (const foreignKey of plan.addForeignKeys) {
    const columns = foreignKey.columns.join(', ')
    const counted = restoredForeignKeys.has(foreignKey.name)
      ? ' again when it is restored'
      : checkedFirst.has(foreignKey.name)
        ? `: the migration first counts the rows whose (${columns}) has no match in '${foreignKey.referencedTableName}', and refuses before any change if there are any`
        : ': its columns are new in this migration, so it is not counted first and the check itself refuses a row without a match'
    const lock = offline
      ? ` While it checks them writes wait on both tables (SHARE ROW EXCLUSIVE); ${onlineHint}.`
      : pg ? ' It is added NOT VALID and then validated, so writes continue.' : mysql ? ' MySQL and MariaDB copy the table to add it, and writes wait for the copy.' : ' SQLite rebuilds the table to add it.'
    warnings.push(`Foreign key '${foreignKey.name}' is checked against the existing rows of '${tableName}'${counted}.${lock}`)
  }

  for (const check of plan.addCheckConstraints) {
    if (offline) warnings.push(`Check constraint '${check.name}' is checked against every existing row of '${tableName}' while reads and writes wait (ACCESS EXCLUSIVE); ${onlineHint}.`)
    if (mysql) warnings.push(`Check constraint '${check.name}' is checked against every existing row of '${tableName}'; MySQL and MariaDB copy the table to add it, and writes wait for the copy.`)
  }

  if (online && !pg) warnings.push(`online: true changes PostgreSQL migrations only; this '${dialect || 'unknown'}' migration is the ordinary one.`)
  return warnings
}

// Generated code that counts the existing rows breaking each new unique index and foreign key, and refuses
// before the migration changes anything. A constraint over columns this migration adds is left to the database.
function buildBreakingRowCount (plan, tableName, checkedFirst) {
  const lines = []
  for (const index of plan.addIndexes) {
    if (!index.unique || !checkedFirst.has(index.name)) continue
    const columns = formatArrayLiteral(index.columns)
    // A key with a null part repeats only when its NULLs count as one value.
    const present = index.nullsDistinct === false ? '' : index.columns.map(column => `.whereNotNull(${quoteJsString(column)})`).join('')
    lines.push(`  found = await count(knex.count({ n: '*' }).from(knex(${quoteJsString(tableName)}).select(${columns})${present}.groupBy(${columns}).havingRaw('count(*) > 1').as('duplicates')));`)
    lines.push(`  if (found) breaking.push(${quoteJsString(`unique index '${index.name}': `)} + found + (found === 1 ? ' value' : ' values') + ${quoteJsString(` of (${index.columns.join(', ')}) held by more than one row`)});`)
  }
  for (const foreignKey of plan.addForeignKeys) {
    if (!checkedFirst.has(foreignKey.name)) continue
    // A key with a null part is not matched against the parent.
    const present = foreignKey.columns.map(column => `.whereNotNull(${quoteJsString(`child.${column}`)})`).join('')
    const matches = foreignKey.columns.map((column, position) => `.whereRaw('?? = ??', [${quoteJsString(`parent.${foreignKey.referencedColumns[position]}`)}, ${quoteJsString(`child.${column}`)}])`).join('')
    lines.push(`  found = await count(knex({ child: ${quoteJsString(tableName)} }).count({ n: '*' })${present}.whereNotExists(knex({ parent: ${quoteJsString(foreignKey.referencedTableName)} }).select(knex.raw('1'))${matches}));`)
    lines.push(`  if (found) breaking.push(${quoteJsString(`foreign key '${foreignKey.name}': `)} + found + (found === 1 ? ' row' : ' rows') + ${quoteJsString(` whose (${foreignKey.columns.join(', ')}) has no match in '${foreignKey.referencedTableName}'`)});`)
  }
  if (!lines.length) return ''
  return `  // Count the existing rows that break each constraint this migration adds, before changing anything.
  const breaking = [];
  const count = async (query) => Number(Object.values(await query.first())[0]);
  let found;
${lines.join('\n')}
  if (breaking.length) throw new Error(${quoteJsString(`Existing rows of '${tableName}' break constraints this migration adds; correct them and run it again: `)} + breaking.join('; ') + '.');
`
}

const lockWaitLiteral = timeout => typeof timeout === 'number' ? String(timeout) : quoteJsString(timeout)

// A migration's steps with each lock wait bounded by lockTimeout. Outside a transaction PostgreSQL and MySQL run it
// in one, which holds PostgreSQL's local setting and keeps MySQL's session setting on one connection; SQLite has one.
function boundLockWaits (steps, { code, timeout, transactional, oneConnection, lockTimeout }) {
  // A PostgreSQL error aborts the transaction, whose rollback undoes the setting.
  const body = transactional
    ? steps
    : `  try {
${steps.replace(/^(?=.)/gm, '  ')}  } catch (error) {
    await ${code.write('previousLockWait')}.catch(() => {});
    throw error;
  }
`
  return `  // lockTimeout: a statement waiting more than ${lockTimeout} ms for a lock fails, instead of queueing writers behind it.
${oneConnection ? '  if (!knex.isTransaction) return knex.transaction((trx) => exports.up(trx));\n' : ''}  const previousLockWait = ${code.read};
  await ${code.write(lockWaitLiteral(timeout))};
${body}  await ${code.write('previousLockWait')};
`
}

// PostgreSQL's online migration. Drops, column changes and checks added NOT VALID share one short transaction; then
// each index is built concurrently, each foreign key added NOT VALID, and every new constraint validated while writes
// continue. A rerun after a later step failed (an interrupted build, rows a validation found) finds that transaction
// committed, so each step first checks that it is still needed, and an invalid leftover index is built again.
// With lockTimeout, the short transaction and each statement that makes writers wait (a foreign key added NOT VALID,
// a unique constraint over its built index) bound their lock waits; concurrent builds and validations never make
// writers wait.
function buildPostgresOnlineMigration (plan, tableName, { addColumnLines, alterColumnLines, lockWait }) {
  const setLockWait = db => lockWait ? `await ${lockWait.code.write(lockWaitLiteral(lockWait.timeout)).replace(/^knex\./, `${db}.`)}; ` : ''
  const bounded = statement => lockWait ? `knex.transaction(async (trx) => { ${setLockWait('trx')}await trx.raw(${statement}); })` : `knex.raw(${statement})`
  const parts = tableName.split('.')
  const schema = parts.length === 2 ? quoteJsString(parts[0]) : 'null'
  const bareTable = quoteJsString(parts.at(-1))
  const qualified = name => quoteJsString(parts.length === 2 ? `${parts[0]}.${name}` : name)
  const table = quoteJsString(tableName)
  const placeholders = columns => columns.map(() => '??').join(', ')
  const lines = [
    `  const pgConstraint = async (db, name) => (await db.raw('select 1 from pg_constraint k join pg_class t on t.oid = k.conrelid join pg_namespace n on n.oid = t.relnamespace where k.conname = ? and t.relname = ? and n.nspname = coalesce(?, current_schema())', [name, ${bareTable}, ${schema}])).rows.length > 0;`,
    `  const pgColumn = async (db, name) => (await db.raw('select 1 from pg_attribute a join pg_class t on t.oid = a.attrelid join pg_namespace n on n.oid = t.relnamespace where a.attname = ? and not a.attisdropped and t.relname = ? and n.nspname = coalesce(?, current_schema())', [name, ${bareTable}, ${schema}])).rows.length > 0;`,
    `  const pgIndex = async (db, name) => (await db.raw('select i.indisvalid as valid, exists (select 1 from pg_constraint k where k.conindid = i.indexrelid and k.conrelid = i.indrelid and k.contype = ?) as constrained from pg_index i join pg_class c on c.oid = i.indexrelid join pg_namespace n on n.oid = c.relnamespace where c.relname = ? and n.nspname = coalesce(?, current_schema())', ['u', name, ${schema}])).rows[0];`
  ]

  const steps = []
  for (const check of plan.dropCheckConstraints) {
    steps.push(`if (await pgConstraint(trx, ${quoteJsString(check.name)})) await trx.raw('ALTER TABLE ?? DROP CONSTRAINT ??', [${table}, ${quoteJsString(check.name)}]);`)
  }
  for (const foreignKey of plan.dropForeignKeys) {
    steps.push(`if (await pgConstraint(trx, ${quoteJsString(foreignKey.name)})) await trx.schema.alterTable(${table}, (table) => table.dropForeign(${formatCodeLiteral(foreignKey.columns.map((entry) => entry.name))}, ${quoteJsString(foreignKey.name)}));`)
  }
  for (const index of plan.dropIndexes) {
    steps.push(`if (await pgIndex(trx, ${quoteJsString(index.name)})) await trx.schema.alterTable(${table}, (table) => table.${index.unique ? 'dropUnique' : 'dropIndex'}(${formatCodeLiteral(index.columns)}, ${quoteJsString(index.name)}));`)
  }
  for (const column of plan.dropColumns) {
    steps.push(`if (await pgColumn(trx, ${quoteJsString(column.name)})) await trx.schema.alterTable(${table}, (table) => table.dropColumn(${quoteJsString(column.name)}));`)
  }
  for (const [name, line] of addColumnLines) {
    steps.push(`if (!(await pgColumn(trx, ${quoteJsString(name)}))) await trx.schema.alterTable(${table}, (table) => ${line});`)
  }
  if (alterColumnLines.length > 0) {
    steps.push(`await trx.schema.alterTable(${table}, (table) => {\n${alterColumnLines.map((line) => `  ${line};`).join('\n')}\n});`)
  }
  for (const check of plan.addCheckConstraints) {
    steps.push(`if (!(await pgConstraint(trx, ${quoteJsString(check.name)}))) await trx.raw(${quoteJsString(`alter table ?? add constraint ?? check (${check.clause}) not valid`)}, [${table}, ${quoteJsString(check.name)}]);`)
  }
  if (steps.length > 0) {
    if (lockWait) steps.unshift(setLockWait('trx').trim())
    lines.push(`  await knex.transaction(async (trx) => {\n${steps.join('\n').replace(/^(?=.)/gm, '    ')}\n  });`)
  }

  for (const index of plan.addIndexes) {
    const using = index.indexType ? ` using ${index.indexType.toLowerCase()}` : ''
    const create = `create ${index.unique ? 'unique ' : ''}index concurrently ?? on ??${using} (${placeholders(index.columns)})${index.nullsDistinct === false ? ' nulls not distinct' : ''}`
    lines.push(`  {
    const state = await pgIndex(knex, ${quoteJsString(index.name)});
    if (state && !state.valid) await knex.raw('drop index concurrently ??', [${qualified(index.name)}]);
    if (!state?.valid) await knex.raw(${quoteJsString(create)}, [${quoteJsString(index.name)}, ${table}, ${index.columns.map(quoteJsString).join(', ')}]);${index.unique
      ? `\n    if (!state?.constrained) await ${bounded(`'alter table ?? add constraint ?? unique using index ??', [${table}, ${quoteJsString(index.name)}, ${quoteJsString(index.name)}]`)};`
      : ''}
  }`)
  }
  for (const foreignKey of plan.addForeignKeys) {
    let actions = ''
    for (const [clause, rule] of [['on delete', foreignKey.deleteRule], ['on update', foreignKey.updateRule]]) {
      if (!rule) continue
      actions += ` ${clause} ${rule.toLowerCase()}`
    }
    const add = `alter table ?? add constraint ?? foreign key (${placeholders(foreignKey.columns)}) references ?? (${placeholders(foreignKey.referencedColumns)})${actions} not valid`
    const bindings = [table, quoteJsString(foreignKey.name), ...foreignKey.columns.map(quoteJsString), quoteJsString(foreignKey.referencedTableName), ...foreignKey.referencedColumns.map(quoteJsString)]
    lines.push(`  if (!(await pgConstraint(knex, ${quoteJsString(foreignKey.name)}))) await ${bounded(`${quoteJsString(add)}, [${bindings.join(', ')}]`)};`)
  }
  for (const constraint of [...plan.addForeignKeys, ...plan.addCheckConstraints]) {
    lines.push(`  await knex.raw('alter table ?? validate constraint ??', [${table}, ${quoteJsString(constraint.name)}]);`)
  }
  return `${lines.join('\n')}\n`
}

function collectDestructiveColumnWarnings (currentColumn, desiredColumn, dialect) {
  const warnings = []
  const columnName = desiredColumn.name

  if (currentColumn.nullable === true && desiredColumn.nullable === false) {
    warnings.push(`Column '${columnName}' changes from nullable to not-null and may fail on existing rows.`)
  }

  if (
    currentColumn.maxLength != null &&
    desiredColumn.maxLength != null &&
    desiredColumn.maxLength < currentColumn.maxLength
  ) {
    warnings.push(`Column '${columnName}' reduces maxLength from ${currentColumn.maxLength} to ${desiredColumn.maxLength}.`)
  }

  if (
    currentColumn.numericPrecision != null &&
    desiredColumn.numericPrecision != null &&
    desiredColumn.numericPrecision < currentColumn.numericPrecision
  ) {
    warnings.push(`Column '${columnName}' reduces numeric precision from ${currentColumn.numericPrecision} to ${desiredColumn.numericPrecision}.`)
  }

  if (
    currentColumn.numericScale != null &&
    desiredColumn.numericScale != null &&
    desiredColumn.numericScale < currentColumn.numericScale
  ) {
    warnings.push(`Column '${columnName}' reduces numeric scale from ${currentColumn.numericScale} to ${desiredColumn.numericScale}.`)
  }
  if (currentColumn.datetimePrecision != null && desiredColumn.datetimePrecision != null && desiredColumn.datetimePrecision < currentColumn.datetimePrecision) {
    warnings.push(`Column '${columnName}' reduces temporal precision from ${currentColumn.datetimePrecision} to ${desiredColumn.datetimePrecision}.`)
  }

  if (!valuesEqual(currentColumn.enumValues || [], desiredColumn.enumValues || [])) {
    warnings.push(`Column '${columnName}' changes enum values and may invalidate existing data.`)
  }

  if (!valuesEqual(currentColumn.setValues || [], desiredColumn.setValues || [])) {
    warnings.push(`Column '${columnName}' changes setValues and may invalidate existing data.`)
  }

  if (normalizeText(currentColumn.typeKind) !== normalizeText(desiredColumn.typeKind)) {
    warnings.push(`Column '${columnName}' changes type semantics from '${currentColumn.typeKind}' to '${desiredColumn.typeKind}'.`)
  }
  if (!isSqliteDialectName(dialect) && currentColumn.dataType === 'bigint' && desiredColumn.shape === 'integer') {
    warnings.push(`Column '${columnName}' narrows bigint to integer and may overflow existing values.`)
  }

  return warnings
}

// What an alteration changes: the column type (every attribute but nullability and default), its nullability, its default.
function columnChanges (currentColumn, desiredColumn, options = {}) {
  const currentNumericShape = (() => {
    const dataType = normalizeText(currentColumn.dataType)
    if (dataType === 'decimal' || dataType === 'numeric') return 'decimal'
    if (['float', 'double', 'double precision', 'real'].includes(dataType)) return 'float'
    return ''
  })()
  const compareUnsigned = isMysqlDialect(normalizeText(options.dialect).toLowerCase())
  const sqlite = isSqliteDialectName(options.dialect)

  return {
    type: (
      normalizeText(currentColumn.typeKind) !== normalizeText(desiredColumn.typeKind) ||
      (!sqlite && desiredColumn.typeKind === 'number' && currentNumericShape && currentNumericShape !== normalizeText(desiredColumn.shape)) ||
      (desiredColumn.typeKind === 'integer' && (currentColumn.dataType === 'bigint') !== (desiredColumn.shape === 'bigint')) ||
      (compareUnsigned && Boolean(currentColumn.unsigned) !== Boolean(desiredColumn.unsigned)) ||
      (desiredColumn.shape === 'string' && (currentColumn.maxLength ?? null) !== desiredColumn.maxLength) ||
      // A MySQL binary column that holds less than a blob's maxBytes grows to a type that holds it.
      (compareUnsigned && desiredColumn.definition.type === 'blob' && (mysqlBlobColumnBytes(currentColumn.dataType) ?? Infinity) < desiredColumn.definition.maxBytes) ||
      (!sqlite && desiredColumn.shape === 'decimal' && (currentColumn.numericPrecision ?? null) !== desiredColumn.numericPrecision) ||
      (!sqlite && desiredColumn.shape === 'decimal' && (currentColumn.numericScale ?? null) !== desiredColumn.numericScale) ||
      (!sqlite && ['datetime', 'time'].includes(desiredColumn.shape) && (currentColumn.datetimePrecision ?? null) !== desiredColumn.datetimePrecision) ||
      !valuesEqual(currentColumn.enumValues || [], desiredColumn.enumValues || []) ||
      !valuesEqual(currentColumn.setValues || [], desiredColumn.setValues || [])
    ),
    // A number field is a double; MySQL's float and PostgreSQL's real, which earlier versions created, hold single precision.
    widensFloat: !sqlite && desiredColumn.shape === 'float' && ['float', 'real'].includes(normalizeText(currentColumn.dataType).toLowerCase()),
    nullability: Boolean(currentColumn.nullable) !== Boolean(desiredColumn.nullable),
    default: (
      normalizeSnapshotDefaultValue(currentColumn) !== desiredColumn.defaultValue ||
      Boolean(currentColumn.hasDefault) !== Boolean(desiredColumn.hasDefault)
    )
  }
}

// PostgreSQL's ALTER COLUMN TYPE can rewrite the table and SET NOT NULL reads every row, both under ACCESS EXCLUSIVE:
// Knex emits them only for the parts that change. The other dialects restate the whole column.
function scopedAlterOptions (changes, dialect, primary = false) {
  if (!['pg', 'postgresql'].includes(dialect)) return primary ? { alterNullable: false } : undefined
  return { alterType: changes.type, alterNullable: !primary && changes.nullability }
}

function mapByName (entries = []) {
  return new Map((entries || []).map((entry) => [entry.name, entry]))
}

function createEmptyDiffPlan () {
  return {
    addColumns: [],
    alterColumns: [],
    dropColumns: [],
    addIndexes: [],
    dropIndexes: [],
    addForeignKeys: [],
    dropForeignKeys: [],
    addCheckConstraints: [],
    dropCheckConstraints: [],
    warnings: []
  }
}

export function assertNoTopLevelTableMetadata (schemaLike, helperName) {
  const metadataKeys = ['indexes', 'foreignKeys', 'checkConstraints']

  for (const key of metadataKeys) {
    const value = schemaLike?.[key]
    if (value != null && !(Array.isArray(value) && value.length === 0)) {
      throw new Error(`${helperName} does not accept top-level ${key}. Use createKnexTable(), generateKnexMigration(), or generateKnexMigrationDiff() for table metadata.`)
    }
  }
}

// SQLite cannot add a check without a rebuild; on every dialect the diff leaves existing named checks to the developer.
const CHECK_CONSTRAINT_WARNINGS = {
  add: name => `Skipping check constraint '${name}': SQLite adds a check only by rebuilding the table, which the diff does not do; add it in a reviewed rebuild migration.`,
  removal: name => `Skipping check constraint removal of '${name}': the diff never drops a named check; drop it in a reviewed migration if it should go.`,
  alteration: name => `Skipping check constraint alteration of '${name}': the diff never alters a named check; drop and add it in a reviewed migration.`
}

function isSqliteDialectName (dialect = '') {
  return String(dialect || '').toLowerCase().includes('sqlite')
}

const STRING_CAST_WORDS = new Set(['text', 'varchar', 'bpchar', 'char', 'character', 'varying'])
const MYSQL_STRING_ESCAPES = { 0: '\0', b: '\b', n: '\n', r: '\r', t: '\t', Z: '\x1a' }

// Drops what the database adds when it stores a check: PostgreSQL's string casts on operands
// (`(note)::text <> 'x'::text`) and MySQL/MariaDB's backslash escapes inside literals (`'it\'s'`).
function stripStoredClauseRewrites (tokens, dialect) {
  const mysql = isMysqlDialect(dialect)
  const stripped = []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (token === ':' && tokens[index + 1] === ':' && STRING_CAST_WORDS.has(tokens[index + 2]?.toLowerCase())) {
      index += 2
      while (STRING_CAST_WORDS.has(tokens[index + 1]?.toLowerCase())) index++
      if (tokens[index + 1] === '(' && /^\d+$/.test(tokens[index + 2]) && tokens[index + 3] === ')') index += 3
      continue
    }
    stripped.push(mysql && token.startsWith("'")
      ? `'${token.slice(1, -1).replace(/''|\\(.)/gs, (_match, escaped) => escaped === undefined ? "'" : MYSQL_STRING_ESCAPES[escaped] ?? escaped).replace(/'/g, "''")}'`
      : token)
  }
  // A lone operand the cast left parenthesised, but never a function's argument list.
  const unwrapped = []
  for (let index = 0; index < stripped.length; index++) {
    const previous = unwrapped.at(-1)
    if (stripped[index] === '(' && stripped[index + 2] === ')' && stripped[index + 1] !== '(' && !(previous && /^[\w.]+$/.test(previous))) {
      unwrapped.push(stripped[index + 1])
      index += 2
      continue
    }
    unwrapped.push(stripped[index])
  }
  return unwrapped
}

function normalizeConstraintClause (clause = '', dialect = '') {
  const literal = isMysqlDialect(dialect) ? "'(?:''|\\\\.|[^'\\\\])*'" : "'(?:''|[^'])*'"
  const pattern = new RegExp(`${literal}|\`(?:\`\`|[^\`])*\`|"(?:""|[^"])*"|[\\w.]+|<>|!=|>=|<=|[^\\s]`, 'g')
  const tokens = stripStoredClauseRewrites(normalizeText(clause).match(pattern) || [], dialect)
  while (tokens[0] === '(' && tokens.at(-1) === ')') {
    let depth = 0
    if (tokens.some((token, index) => {
      if (token === '(') depth++
      if (token === ')') depth--
      return depth === 0 && index < tokens.length - 1
    })) break
    tokens.shift()
    tokens.pop()
  }
  return tokens.map(token => {
    if (token.startsWith("'")) return token
    if (token.startsWith('"') || token.startsWith('`')) return token.slice(1, -1)
    return token.toLowerCase()
  }).join(' ')
}

function isInlineEnumCheckConstraint (currentCheck = {}, desiredColumn = {}) {
  if (!desiredColumn.enumValues || desiredColumn.enumValues.length < 1) {
    return false
  }

  const expectedClause = buildEnumCheckClause(desiredColumn.name, desiredColumn.enumValues)
  return normalizeConstraintClause(currentCheck.clause) === normalizeConstraintClause(expectedClause)
}

function buildEnumCheckClause (columnName, enumValues, dialect = '') {
  const values = ['pg', 'postgresql'].includes(dialect)
    ? enumValues.map(quotePostgresString)
    : escapeEnumValues(enumValues, 'pg').map(value => `'${value}'`)
  return `"${columnName.replace(/"/g, '""')}" in (${values.join(', ')})`
}

function planEnumAlteration (plan, tableName, currentColumn, desiredColumn, currentChecks, dialect) {
  if (valuesEqual(currentColumn.enumValues || [], desiredColumn.enumValues)) return true
  if (isSqliteDialectName(dialect)) {
    plan.warnings.push(`Skipping enum alteration for column '${desiredColumn.name}': SQLite requires a table rebuild that replaces the old check constraint. Knex column ALTER retains that check.`)
    return false
  }
  if (['pg', 'postgresql'].includes(dialect)) {
    const previousChecks = currentChecks.filter(check => isInlineEnumCheckConstraint(check, currentColumn))
    plan.dropCheckConstraints.push(...previousChecks)
    if (desiredColumn.enumValues.length > 0) {
      plan.addCheckConstraints.push({
        name: previousChecks[0]?.name || `${tableName.split('.').at(-1)}_${desiredColumn.name}_check`,
        clause: buildEnumCheckClause(desiredColumn.name, desiredColumn.enumValues, dialect)
      })
    }
  }
  return true
}

/**
 * Creates a Knex table from a json-rest-schema definition
 * @param {object} knex - The Knex instance
 * @param {object} schemaInfo - Resource schema metadata
 * @param {object} tableSchemaInstance - A json-rest-schema instance or { structure: fields, ...metadata } object
 * @param {object} [options={}] - Additional options
 * @param {boolean} [options.autoIncrement=true] - Whether to use auto-incrementing IDs
 * @param {boolean} [options.timestamps=false] - Whether to add created_at/updated_at columns
 * @returns {Promise} A promise that resolves when the table is created
 */
export async function createKnexTable (knex, schemaInfo, tableSchemaInstance, options = {}) {
  const { autoIncrement = true, timestamps = false } = options
  const tableName = schemaInfo.tableName
  const dialect = detectKnexDialect(knex)
  const tableSchemaContext = resolveTableSchemaContext(tableSchemaInstance, {
    autoIncrement,
    idProperty: schemaInfo.idProperty,
    storage: schemaInfo.storage,
    tableName,
    dialect
  })
  assertNativeSetSupport(tableSchemaContext, dialect)
  const nullsNotDistinct = tableSchemaContext.indexes.filter(index => index.nullsDistinct === false)
  if (nullsNotDistinct.length > 0) {
    const version = normalizeRows(await knex.raw('select version() as version'))[0]?.version
    assertNullsDistinctSupport(nullsNotDistinct, `of table '${tableName}'`, { dialect, version })
  }

  const creation = knex.schema.createTable(tableName, (table) => {
    if (!tableSchemaContext.hasPrimaryIdField && autoIncrement) {
      table.increments(tableSchemaContext.idColumn).primary()
    }

    for (const [fieldName, definition] of Object.entries(tableSchemaContext.schemaStructure)) {
      if (fieldName === tableSchemaContext.resourceIdField && !tableSchemaContext.hasPrimaryIdField && autoIncrement) {
        continue
      }

      const columnName = getColumnNameForDefinition(tableSchemaContext.tableContext, fieldName)
      const column = mapTypeToKnex(table, columnName, definition, { dialect })
      applyColumnConstraints(column, definition, knex, dialect)
    }

    applyTableMetadata(table, tableSchemaContext, knex)

    if (timestamps) {
      table.timestamps(true, true)
    }
  })
  for (const index of nullsNotDistinct) creation.raw(...nullsNotDistinctStatement(tableName, index))
  return creation
}

export async function addKnexFields (knex, tableName, schema, options = {}) {
  assertNoTopLevelTableMetadata(schema, 'addKnexFields')
  const dialect = detectKnexDialect(knex)
  const tableSchemaContext = resolveTableSchemaContext(schema, {
    storage: options.storage,
    ...options,
    tableName,
    dialect
  })
  assertNativeSetSupport(tableSchemaContext, dialect)

  return knex.schema.alterTable(tableName, (table) => {
    for (const [fieldName, definition] of Object.entries(tableSchemaContext.schemaStructure)) {
      const columnName = getColumnNameForDefinition(tableSchemaContext.tableContext, fieldName)
      const column = mapTypeToKnex(table, columnName, definition, { dialect })
      applyColumnConstraints(column, definition, knex, dialect)
    }
  })
}

async function runSqliteAlteration (knex, execute) {
  const connection = await knex.client.acquireConnection()
  const db = {
    client: knex.client,
    raw: (...args) => knex.raw(...args).connection(connection),
    get schema () { return knex.schema.connection(connection) }
  }
  let foreignKeys
  let result
  const errors = []
  try {
    foreignKeys = (await db.raw('PRAGMA foreign_keys'))[0].foreign_keys
    result = await execute(db)
  } catch (error) {
    errors.push(error)
    try {
      // A rejected rebuild COMMIT can leave its transaction and FK setting active.
      if (connection.inTransaction === true) await db.raw('ROLLBACK')
      if (connection.inTransaction !== false || foreignKeys === undefined) {
        connection.__knex__disposed = error || true
      } else {
        await db.raw(`PRAGMA foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`)
      }
    } catch (cleanupError) {
      connection.__knex__disposed = cleanupError || true
      errors.push(cleanupError)
    }
  }
  try {
    await knex.client.releaseConnection(connection)
  } catch (error) {
    errors.push(error)
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, 'SQLite alteration and connection cleanup failed', { cause: errors[0] })
  }
  if (errors.length) throw errors[0]
  return result
}

// The column whose stored values a column ALTER refused: MySQL's and MariaDB's truncation (a narrower enum, a
// NULL made not-null), PostgreSQL's not-null violation and SQLite's in its rebuild copy.
function refusedStoredColumn (error, dialect) {
  if (isMysqlDialect(dialect) && error?.code === 'WARN_DATA_TRUNCATED') return /for column '((?:''|[^'])+)'/.exec(error.message)?.[1]
  if (['pg', 'postgresql'].includes(dialect) && error?.code === '23502') return error.column || /column "((?:""|[^"])+)"/.exec(error.message)?.[1]
  if (isSqliteDialectName(dialect) && error?.code === 'SQLITE_CONSTRAINT_NOTNULL') return /NOT NULL constraint failed: [^.\s]+\.(\S+)/.exec(error.message)?.[1]
  return undefined
}

function requireLockTimeout (lockTimeout) {
  if (lockTimeout !== undefined && !(Number.isSafeInteger(lockTimeout) && lockTimeout > 0)) {
    throw new TypeError('lockTimeout must be a positive whole number of milliseconds.')
  }
  return lockTimeout
}

// The session setting that bounds each statement's wait for a lock: PostgreSQL's lock_timeout (local to the
// transaction), MySQL's and MariaDB's lock_wait_timeout (whole seconds, the metadata lock an ALTER waits for) and
// SQLite's busy_timeout. `code` builds the same statements for a generated migration.
function lockWaitSetting (dialect, lockTimeout) {
  if (['pg', 'postgresql'].includes(dialect)) {
    const write = "select set_config('lock_timeout', ?, true)"
    return {
      transactional: true,
      oneConnection: true,
      timeout: `${lockTimeout}ms`,
      read: "select current_setting('lock_timeout') as value",
      write: value => [write, [value]],
      code: { read: "(await knex.raw(\"select current_setting('lock_timeout') as value\")).rows[0].value", write: value => `knex.raw(${quoteJsString(write)}, [${value}])` }
    }
  }
  if (isMysqlDialect(dialect)) {
    return {
      transactional: false,
      oneConnection: true,
      timeout: Math.ceil(lockTimeout / 1000),
      read: 'select @@session.lock_wait_timeout as value',
      write: value => ['set session lock_wait_timeout = ?', [value]],
      code: { read: "(await knex.raw('select @@session.lock_wait_timeout as value'))[0][0].value", write: value => `knex.raw('set session lock_wait_timeout = ?', [${value}])` }
    }
  }
  if (isSqliteDialectName(dialect)) {
    // PRAGMA takes no bound values; both values are whole numbers.
    return {
      transactional: false,
      oneConnection: false,
      timeout: lockTimeout,
      read: 'PRAGMA busy_timeout',
      write: value => [`PRAGMA busy_timeout = ${Number(value)}`, []],
      code: { read: "(await knex.raw('PRAGMA busy_timeout'))[0].timeout", write: value => /^\d+$/.test(value) ? `knex.raw('PRAGMA busy_timeout = ${value}')` : `knex.raw('PRAGMA busy_timeout = ' + Number(${value}))` }
    }
  }
  throw new TypeError('lockTimeout needs the target dialect: pass dialect, or diff a snapshot that names it.')
}

// Runs `run` on `db`, one connection, with its lock waits bounded, and puts the session's setting back after it.
async function withLockTimeout (db, dialect, lockTimeout, run) {
  if (lockTimeout === undefined) return run(db)
  const setting = lockWaitSetting(dialect, lockTimeout)
  const previous = Object.values(normalizeRows(await db.raw(setting.read))[0])[0]
  await db.raw(...setting.write(setting.timeout))
  let result
  try {
    result = await run(db)
  } catch (error) {
    // A PostgreSQL rollback undoes the setting; elsewhere the connection keeps it unless it is set back.
    if (!setting.transactional) await db.raw(...setting.write(previous)).catch(() => {})
    throw error
  }
  await db.raw(...setting.write(previous))
  return result
}

// One pooled connection for every statement of `run`, as a session setting needs.
async function onOneConnection (knex, run) {
  const connection = await knex.client.acquireConnection()
  const db = (...args) => knex(...args).connection(connection)
  db.client = knex.client
  db.raw = (...args) => knex.raw(...args).connection(connection)
  Object.defineProperty(db, 'schema', { get: () => knex.schema.connection(connection) })
  try {
    return await run(db)
  } finally {
    await knex.client.releaseConnection(connection)
  }
}

// Helper function to alter multiple fields in an existing table
export async function alterKnexFields (knex, tableName, fields, options = {}) {
  assertNoTopLevelTableMetadata(fields, 'alterKnexFields')
  const lockTimeout = requireLockTimeout(options.lockTimeout)
  const dialect = detectKnexDialect(knex)
  const capabilities = getSchemaCapabilities(dialect)
  const tableSchemaContext = resolveTableSchemaContext(fields, {
    storage: options.storage,
    ...options,
    tableName,
    dialect
  })
  assertNativeSetSupport(tableSchemaContext, dialect)

  const missingColumn = name => new Error(`Cannot alter missing column '${name}' in '${tableName}'; add it with addKnexFields.`)
  // A stored value the new definition refuses fails the statement; the driver's error stays the cause.
  const storedRowsRefused = (column, cause) => new Error(`Stored rows of '${tableName}' hold values of '${column}' that its new definition refuses; update those rows first, then alter the field.`, { cause })
  const alter = async db => {
    const plan = createEmptyDiffPlan()
    const alterOptionsByColumn = new Map()
    const enumColumnByCheck = new Map()
    if (isSqliteDialectName(dialect) || ['pg', 'postgresql'].includes(dialect)) {
      const current = await introspectKnexColumnConstraints(db, tableName)
      for (const [fieldName, definition] of Object.entries(tableSchemaContext.schemaStructure)) {
        const desired = normalizeDesiredColumn(tableSchemaContext.tableContext, fieldName, definition)
        const previous = current.columns.find(column => column.name === desired.name)
        if (!previous) throw missingColumn(desired.name)
        const added = plan.addCheckConstraints.length
        if (!planEnumAlteration(plan, tableName, previous, desired, current.checkConstraints, dialect)) {
          throw new Error(`Cannot change the allowed values of enum column '${desired.name}' in '${tableName}' with alterKnexFields on SQLite: its check constraint can only be replaced by a table rebuild, which a column ALTER does not do. Nothing was changed; write a reviewed rebuild migration instead.`)
        }
        for (const check of plan.addCheckConstraints.slice(added)) enumColumnByCheck.set(check.name, desired.name)
        // A direct alteration states the whole column, so it widens a single-precision float as it always did.
        const changes = columnChanges(previous, desired, { dialect })
        alterOptionsByColumn.set(desired.name, scopedAlterOptions({ ...changes, type: changes.type || changes.widensFloat }, dialect))
      }
    } else if (isMysqlDialect(dialect)) {
      const parts = tableName.split('.')
      const schema = parts.length === 2 ? parts[0] : undefined
      const rows = await db('information_schema.columns').select({ name: 'column_name' })
        .where('table_schema', schema ?? db.raw('database()')).where('table_name', parts.at(-1))
      if (!rows.length) throw missingTableError(parts.at(-1), schema)
      const columns = new Set(rows.map(row => row.name))
      for (const fieldName of Object.keys(tableSchemaContext.schemaStructure)) {
        const name = getColumnNameForDefinition(tableSchemaContext.tableContext, fieldName)
        if (!columns.has(name)) throw missingColumn(name)
      }
    }
    for (const check of plan.dropCheckConstraints) {
      await db.raw('ALTER TABLE ?? DROP CONSTRAINT ??', [tableName, check.name])
    }
    try {
      await db.schema.alterTable(tableName, table => {
        for (const [fieldName, definition] of Object.entries(tableSchemaContext.schemaStructure)) {
          const columnName = getColumnNameForDefinition(tableSchemaContext.tableContext, fieldName)
          const column = mapTypeToKnex(table, columnName, definition, { dialect, alter: true })
          column.alter(alterOptionsByColumn.get(columnName))
          applyColumnConstraints(column, definition, db, dialect)
        }
      })
    } catch (error) {
      const column = refusedStoredColumn(error, dialect)
      if (column) throw storedRowsRefused(column, error)
      throw error
    }
    for (const check of plan.addCheckConstraints) {
      try {
        await db.schema.alterTable(tableName, table => table.check(check.clause, [], db.raw('??', [check.name]).toQuery()))
      } catch (error) {
        // PostgreSQL's check_violation: a stored row holds a value outside the new enum.
        if (error?.code === '23514' && enumColumnByCheck.has(check.name)) throw storedRowsRefused(enumColumnByCheck.get(check.name), error)
        throw error
      }
    }
  }
  const execute = db => withLockTimeout(db, dialect, lockTimeout, alter)
  if (capabilities.fieldAlteration === 'standalone') {
    if (knex.isTransaction) throw new Error('MySQL field alterations cannot run in a caller transaction because DDL implicitly commits it.')
    return lockTimeout === undefined ? execute(knex) : onOneConnection(knex, execute)
  }
  if (capabilities.fieldAlteration === 'sqlite-rebuild') {
    if (knex.isTransaction && (await knex.raw('PRAGMA foreign_keys'))[0].foreign_keys === 1) {
      throw new Error('SQLite field alterations in a caller transaction require foreign_keys=OFF before that transaction starts. A rebuild cannot disable foreign keys inside a transaction.')
    }
    // Keep Knex's rebuild lease until any unfinished transaction is cleaned up.
    return knex.isTransaction ? execute(knex) : runSqliteAlteration(knex, execute)
  }
  // On a transaction Knex creates a savepoint; the caller still owns the outer commit.
  if (knex.isTransaction) return knex.transaction(execute)
  return runOwnedTransaction({
    params: execute,
    context: {},
    helpers: { newTransaction: ownerContext => createKnexTransaction(knex, ownerContext) }
  })
}

/**
 * Generates a Knex migration string from a json-rest-schema definition
 * @param {string} tableName - The name of the table
 * @param {object} schema - A json-rest-schema instance or { structure: fields, ...metadata } object
 * @param {object} [options={}] - Additional options
 * @returns {string} The migration code as a string
 */
export function generateKnexMigration (tableName, schema, options = {}) {
  const { autoIncrement = true, timestamps = false, dialect = '' } = options
  const tableSchemaContext = resolveTableSchemaContext(schema, {
    ...options,
    storage: options.storage,
    tableName
  })

  const lines = []

  if (!tableSchemaContext.hasPrimaryIdField && autoIncrement) {
    lines.push(`table.increments(${quoteJsString(tableSchemaContext.idColumn)}).primary()`)
  }

  for (const [fieldName, definition] of Object.entries(tableSchemaContext.schemaStructure)) {
    if (fieldName === tableSchemaContext.resourceIdField && !tableSchemaContext.hasPrimaryIdField && autoIncrement) {
      continue
    }

    const columnName = getColumnNameForDefinition(tableSchemaContext.tableContext, fieldName)
    lines.push(buildColumnBuilderCode(columnName, definition, {
      dialect
    }))
  }

  for (const index of tableSchemaContext.indexes) {
    if (index.nullsDistinct !== false) lines.push(buildIndexLine(index))
  }

  for (const foreignKey of tableSchemaContext.foreignKeys) {
    lines.push(buildForeignKeyLine(foreignKey))
  }

  for (const checkConstraint of tableSchemaContext.checkConstraints) {
    lines.push(buildCheckConstraintLine(checkConstraint))
  }

  if (timestamps) {
    lines.push('table.timestamps(true, true)')
  }

  return `exports.up = function(knex) {
  return knex.schema.createTable(${quoteJsString(tableName)}, (table) => {
${lines.map((line) => `    ${line};`).join('\n')}
  })${tableSchemaContext.indexes.filter(index => index.nullsDistinct === false).map(index => `.${buildNullsNotDistinctCall(tableName, index)}`).join('')};
};

exports.down = function(knex) {
  return knex.schema.dropTable(${quoteJsString(tableName)});
};`
}

export const MIGRATION_DIFF_OPTIONS = ['autoIncrement', 'timestamps', 'allowDropColumns', 'allowDropIndexes', 'allowDropForeignKeys', 'widenFloatColumns', 'online', 'lockTimeout', 'dialect', 'idProperty', 'storage']

/**
 * Generates a deterministic Knex alter migration by diffing a live table snapshot against a desired schema.
 * @param {string} tableName - The table name being diffed
 * @param {object} currentSnapshot - The normalized table snapshot returned by introspection
 * @param {object} schema - The desired { structure: fields, ...metadata } object
 * @param {object} [options={}] - Diff options
 * @param {boolean} [options.autoIncrement=true] - Whether the resource expects an implicit auto-increment id column
 * @param {boolean} [options.timestamps=false] - Whether the table has the created_at/updated_at columns createKnexTable adds
 * @param {boolean} [options.allowDropColumns=false] - Whether removed columns should be dropped automatically
 * @param {boolean} [options.allowDropIndexes=false] - Whether undeclared indexes should be dropped
 * @param {boolean} [options.allowDropForeignKeys=false] - Whether undeclared foreign keys should be dropped
 * @param {boolean} [options.widenFloatColumns=false] - Whether single-precision float columns behind number fields become double precision
 * @param {boolean} [options.online=false] - On PostgreSQL, build indexes concurrently and validate foreign keys and checks while writes continue
 * @param {number} [options.lockTimeout] - Milliseconds a statement of the migration waits for a lock before it fails; none by default
 * @param {string} [options.dialect=''] - Optional target dialect override
 * @returns {{ migration: string, warnings: string[], plan: object }} Diff result
 */
export function generateKnexMigrationDiff (tableName, currentSnapshot, schema, options = {}) {
  const {
    autoIncrement = true,
    timestamps = false,
    allowDropColumns = false,
    allowDropIndexes = false,
    allowDropForeignKeys = false,
    widenFloatColumns = false,
    online = false,
    lockTimeout,
    dialect = ''
  } = options
  // A misspelled flag would otherwise leave its default in force, which reads as honoured until a warning is read.
  for (const name of Object.keys(options)) {
    if (!MIGRATION_DIFF_OPTIONS.includes(name)) {
      throw new TypeError(`Unknown generateKnexMigrationDiff option '${name}'; use one of ${MIGRATION_DIFF_OPTIONS.join(', ')}.`)
    }
  }
  for (const name of ['allowDropColumns', 'allowDropIndexes', 'allowDropForeignKeys', 'widenFloatColumns', 'online']) {
    if (options[name] !== undefined && typeof options[name] !== 'boolean') {
      throw new TypeError(`${name} must be a boolean.`)
    }
  }
  requireLockTimeout(lockTimeout)
  const resolvedDialect = normalizeText(dialect || currentSnapshot?.dialect).toLowerCase()
  const lockWait = lockTimeout === undefined ? undefined : { ...lockWaitSetting(resolvedDialect, lockTimeout), lockTimeout }
  const tableSchemaContext = resolveTableSchemaContext(schema, {
    ...options,
    storage: options.storage,
    tableName,
    dialect: resolvedDialect
  })
  const desiredColumns = buildDesiredColumnsMap(tableSchemaContext, { autoIncrement })
  const currentColumns = mapByName(currentSnapshot?.columns || [])
  const desiredIndexes = mapByName(tableSchemaContext.indexes)
  const currentIndexes = mapByName(currentSnapshot?.indexes || [])
  const desiredForeignKeys = mapByName(tableSchemaContext.foreignKeys)
  const currentForeignKeys = mapByName(currentSnapshot?.foreignKeys || [])
  const desiredChecks = mapByName(tableSchemaContext.checkConstraints)
  const currentChecks = mapByName(currentSnapshot?.checkConstraints || [])
  const plan = createEmptyDiffPlan()
  const changesByColumn = new Map()
  // Foreign keys MySQL drops and restores around their supporting index: their rows were already checked.
  const restoredForeignKeys = new Set()

  for (const [columnName, desiredColumn] of desiredColumns.entries()) {
    const currentColumn = currentColumns.get(columnName)

    if (!currentColumn) {
      if (desiredColumn.autoIncrement) {
        plan.warnings.push(`Skipping implicit auto-increment id column '${columnName}' because it cannot be added safely to an existing table.`)
        continue
      }

      if (desiredColumn.setValues.length > 0 && !isMysqlDialect(resolvedDialect)) {
        plan.warnings.push(`Skipping setValues column '${columnName}' because it requires a MySQL-compatible ALTER target.`)
        continue
      }

      plan.addColumns.push(desiredColumn)
      if (!desiredColumn.nullable && !desiredColumn.hasDefault) {
        plan.warnings.push(`New not-null column '${columnName}' has no static non-null default. Adding it may fail on existing rows; plan a backfill before enforcing not-null.`)
      }
      continue
    }

    if (desiredColumn.autoIncrement) {
      continue
    }

    const changes = columnChanges(currentColumn, desiredColumn, { dialect: resolvedDialect })
    if (changes.widensFloat && widenFloatColumns) changes.type = true
    if (!changes.type && !changes.nullability && !changes.default) {
      if (changes.widensFloat) plan.warnings.push(singlePrecisionWarning(currentColumn, resolvedDialect))
      continue
    }

    if (desiredColumn.setValues.length > 0 && !isMysqlDialect(resolvedDialect)) {
      plan.warnings.push(`Skipping setValues alteration for column '${columnName}' because it requires a MySQL-compatible ALTER target.`)
      continue
    }

    if (!planEnumAlteration(plan, tableName, currentColumn, desiredColumn, [...currentChecks.values()], resolvedDialect)) continue

    plan.alterColumns.push(desiredColumn)
    changesByColumn.set(columnName, changes)
    plan.warnings.push(...collectDestructiveColumnWarnings(currentColumn, desiredColumn, resolvedDialect))
    if (changes.widensFloat) {
      // Every dialect but PostgreSQL restates the whole column, so its type becomes double whatever else changes.
      plan.warnings.push(changes.type || !['pg', 'postgresql'].includes(resolvedDialect)
        ? `Column '${columnName}' is widened from '${currentColumn.columnType || currentColumn.dataType}' to double precision; existing values keep their single-precision value, so 1.1 then reads 1.100000023841858.`
        : singlePrecisionWarning(currentColumn, resolvedDialect))
    }
  }

  // The columns timestamps adds belong to the table rather than to the schema.
  const timestampColumns = timestamps ? ['created_at', 'updated_at'].filter(name => !desiredColumns.has(name)) : []
  for (const name of timestampColumns) {
    if (!currentColumns.has(name)) {
      plan.warnings.push(`Skipping timestamp column '${name}' because it cannot be added safely to an existing table; add it with table.timestamps(true, true).`)
    }
  }

  for (const currentColumn of currentColumns.values()) {
    if (desiredColumns.has(currentColumn.name) || timestampColumns.includes(currentColumn.name)) {
      continue
    }

    const warning = `Column '${currentColumn.name}' exists in the live table but not in the desired schema.`
    if (allowDropColumns) {
      plan.dropColumns.push(currentColumn)
      plan.warnings.push(`${warning} It will be dropped because allowDropColumns=true.`)
    } else {
      plan.warnings.push(`${warning} Skipping automatic drop.`)
    }
  }

  for (const desiredIndex of desiredIndexes.values()) {
    if (tableSchemaContext.lookupIndexNames.has(desiredIndex.name)) continue
    const currentIndex = currentIndexes.get(desiredIndex.name)
    const currentIndexType = normalizeText(currentIndex?.indexType).toUpperCase()
    const sameIndexType = currentIndexType === desiredIndex.indexType || (!desiredIndex.indexType && currentIndexType === 'BTREE')
    const indexChanged = Boolean(currentIndex) && (
      !valuesEqual(currentIndex.columns, desiredIndex.columns) ||
      Boolean(currentIndex.unique) !== Boolean(desiredIndex.unique) ||
      (currentIndex.nullsDistinct ?? true) !== (desiredIndex.nullsDistinct ?? true) ||
      !sameIndexType
    )

    if (!currentIndex || indexChanged) {
      plan.addIndexes.push(desiredIndex)
      if (indexChanged) {
        plan.dropIndexes.push(currentIndex)
        plan.warnings.push(`Index '${currentIndex.name}' will be dropped and recreated with its changed definition; review uniqueness and query effects.`)
      }
    }
  }

  for (const currentIndex of currentIndexes.values()) {
    if (desiredIndexes.has(currentIndex.name)) continue
    const supportsForeignKey = !currentIndex.unique && isMysqlDialect(resolvedDialect) && [...desiredForeignKeys.values()].some(foreignKey =>
      foreignKey.columns.every((column, index) => currentIndex.columns[index] === column)
    )
    if (supportsForeignKey) continue
    const warning = `Index '${currentIndex.name}' exists in the live table but not in the desired schema.`
    if (allowDropIndexes) {
      plan.dropIndexes.push(currentIndex)
      plan.warnings.push(`${warning} It will be dropped because allowDropIndexes=true; review uniqueness and query effects.`)
    } else {
      plan.warnings.push(`${warning} Skipping automatic drop.`)
    }
  }

  // The indexes the table holds after this migration: the ones it adds and the live ones it keeps.
  const retainedIndexes = () => [
    ...plan.addIndexes,
    ...[...currentIndexes.values()].filter(index => !plan.dropIndexes.some(dropped => dropped.name === index.name))
  ]

  // A lookup index is only ever added: any retained index its columns lead serves the same reads.
  const retainedBeforeLookups = retainedIndexes()
  for (const name of tableSchemaContext.lookupIndexNames) {
    const lookupIndex = desiredIndexes.get(name)
    if (retainedBeforeLookups.some(index => indexLeadsWith(index, lookupIndex.columns))) continue
    if (currentIndexes.has(name)) {
      plan.warnings.push(`Index '${name}' exists on other columns, so no index on (${lookupIndex.columns.join(', ')}) is added; declare one under another name in indexes.`)
      continue
    }
    plan.addIndexes.push(lookupIndex)
  }

  for (const desiredForeignKey of desiredForeignKeys.values()) {
    const currentForeignKey = currentForeignKeys.get(desiredForeignKey.name)
    const sameColumns = valuesEqual(
      (currentForeignKey?.columns || []).map((entry) => entry.name),
      desiredForeignKey.columns
    )
    const sameReferencedColumns = valuesEqual(
      (currentForeignKey?.columns || []).map((entry) => entry.referencedName),
      desiredForeignKey.referencedColumns
    )
    const sameTable = normalizeText(currentForeignKey?.referencedTableName) === desiredForeignKey.referencedTableName
    const defaultRule = isMysqlDialect(resolvedDialect) ? 'RESTRICT' : 'NO ACTION'
    const sameDeleteRule = normalizeText(currentForeignKey?.deleteRule).toUpperCase() === (desiredForeignKey.deleteRule || defaultRule)
    const sameUpdateRule = normalizeText(currentForeignKey?.updateRule).toUpperCase() === (desiredForeignKey.updateRule || defaultRule)

    if (!currentForeignKey || !sameColumns || !sameReferencedColumns || !sameTable || !sameDeleteRule || !sameUpdateRule) {
      plan.addForeignKeys.push(desiredForeignKey)
      if (currentForeignKey) {
        plan.dropForeignKeys.push(currentForeignKey)
        plan.warnings.push(`Foreign key '${currentForeignKey.name}' will be dropped and recreated with its changed definition; review referential actions and existing rows.`)
      }
    }
  }

  for (const currentForeignKey of currentForeignKeys.values()) {
    if (!desiredForeignKeys.has(currentForeignKey.name)) {
      const warning = `Foreign key '${currentForeignKey.name}' exists in the live table but not in the desired schema.`
      if (allowDropForeignKeys) {
        plan.dropForeignKeys.push(currentForeignKey)
        plan.warnings.push(`${warning} It will be dropped because allowDropForeignKeys=true; referential integrity will no longer be enforced by this constraint.`)
        continue
      }
      plan.warnings.push(`${warning} Skipping automatic drop.`)
    }
    if (!isMysqlDialect(resolvedDialect) || plan.dropForeignKeys.some(key => key.name === currentForeignKey.name)) continue
    const dropsSupportingIndex = plan.dropIndexes.some(index =>
      currentForeignKey.columns.every((column, position) => index.columns[position] === column.name)
    )
    if (!dropsSupportingIndex) continue

    // MySQL forbids dropping a supporting index while its foreign key exists.
    plan.dropForeignKeys.push(currentForeignKey)
    restoredForeignKeys.add(currentForeignKey.name)
    plan.addForeignKeys.push(desiredForeignKeys.get(currentForeignKey.name) || {
      ...currentForeignKey,
      columns: currentForeignKey.columns.map(column => column.name),
      referencedColumns: currentForeignKey.columns.map(column => column.referencedName)
    })
    plan.warnings.push(`Foreign key '${currentForeignKey.name}' will be temporarily dropped and restored while replacing its supporting index.`)
  }

  if (plan.dropColumns.length > 0) {
    const retainedForeignKeys = [
      ...plan.addForeignKeys,
      ...[...currentForeignKeys.values()]
        .filter(key => !plan.dropForeignKeys.some(dropped => dropped.name === key.name))
        .map(key => ({
          ...key,
          columns: key.columns.map(column => column.name),
          referencedColumns: key.columns.map(column => column.referencedName)
        }))
    ]
    for (const column of plan.dropColumns) {
      const index = retainedIndexes().find(index => index.columns.includes(column.name))
      const foreignKey = retainedForeignKeys.find(key => key.columns.includes(column.name) ||
        (key.referencedTableName === tableName && key.referencedColumns.includes(column.name)))
      if (!index && !foreignKey) continue
      const dependency = index ? `index '${index.name}'` : `foreign key '${foreignKey.name}'`
      throw new Error(`Cannot drop column '${column.name}' while retaining ${dependency}. Remove that dependency explicitly, using allowDropIndexes or allowDropForeignKeys for undeclared metadata.`)
    }
  }

  for (const desiredCheck of desiredChecks.values()) {
    const currentCheck = currentChecks.get(desiredCheck.name)
    if (currentCheck && normalizeConstraintClause(currentCheck.clause, resolvedDialect) === normalizeConstraintClause(desiredCheck.clause, resolvedDialect)) {
      continue
    }

    if (currentCheck) continue

    if (isSqliteDialectName(resolvedDialect)) {
      plan.warnings.push(CHECK_CONSTRAINT_WARNINGS.add(desiredCheck.name))
      continue
    }

    plan.addCheckConstraints.push(desiredCheck)
  }

  for (const currentCheck of currentChecks.values()) {
    if (plan.dropCheckConstraints.some(check => check.name === currentCheck.name)) continue
    const matchesDesiredEnum = [...desiredColumns.values()].some((desiredColumn) => {
      return isInlineEnumCheckConstraint(currentCheck, desiredColumn)
    })
    if (matchesDesiredEnum) {
      continue
    }

    if (!desiredChecks.has(currentCheck.name)) {
      plan.warnings.push(CHECK_CONSTRAINT_WARNINGS.removal(currentCheck.name))
      continue
    }

    if (normalizeConstraintClause(desiredChecks.get(currentCheck.name)?.clause, resolvedDialect) !== normalizeConstraintClause(currentCheck.clause, resolvedDialect)) {
      plan.warnings.push(CHECK_CONSTRAINT_WARNINGS.alteration(currentCheck.name))
    }
  }

  plan.addColumns.sort(compareByName)
  plan.alterColumns.sort(compareByName)
  plan.dropColumns.sort(compareByName)
  plan.addIndexes.sort(compareByName)
  plan.dropIndexes.sort(compareByName)
  plan.addForeignKeys.sort(compareByName)
  plan.dropForeignKeys.sort(compareByName)
  plan.addCheckConstraints.sort(compareByName)
  plan.dropCheckConstraints.sort(compareByName)
  const pg = ['pg', 'postgresql'].includes(resolvedDialect)
  const onlineSteps = online && pg && plan.addIndexes.length + plan.addForeignKeys.length + plan.addCheckConstraints.length > 0
  if (onlineSteps) {
    for (const index of plan.dropIndexes) {
      if (plan.addIndexes.some(entry => entry.name === index.name)) {
        throw new Error(`online: true cannot replace index '${index.name}' in place: a concurrent build needs a name of its own. Declare the new definition under a new name, and drop the old index in a later migration with allowDropIndexes.`)
      }
    }
    for (const foreignKey of plan.dropForeignKeys) {
      if (plan.addForeignKeys.some(entry => entry.name === foreignKey.name)) {
        throw new Error(`online: true cannot replace foreign key '${foreignKey.name}' in place: rows written between its drop and its validation would go unchecked. Declare the new definition under a new name, and drop the old key in a later migration with allowDropForeignKeys.`)
      }
    }
  }
  const droppedColumns = new Set(plan.dropColumns.map(column => column.name))
  const existsBefore = name => currentColumns.has(name) && !droppedColumns.has(name)
  const checkedFirst = new Set([
    ...plan.addIndexes.filter(index => index.unique && index.columns.every(existsBefore)).map(index => index.name),
    ...plan.addForeignKeys.filter(key => !restoredForeignKeys.has(key.name) && key.columns.every(existsBefore) &&
      (key.referencedTableName !== tableName || key.referencedColumns.every(existsBefore))).map(key => key.name)
  ])
  plan.warnings.push(...collectStepWarnings(plan, { tableName, dialect: resolvedDialect, online, changesByColumn, checkedFirst, restoredForeignKeys }))
  plan.warnings = [...new Set(plan.warnings)]

  const addColumnLines = plan.addColumns.map((column) => [column.name, buildColumnBuilderCode(column.name, column.definition, { dialect: resolvedDialect })])
  const alterColumnLines = plan.alterColumns.map((column) => buildColumnBuilderCode(column.name, column.definition, {
    dialect: resolvedDialect,
    alter: true,
    alterOptions: scopedAlterOptions(changesByColumn.get(column.name), resolvedDialect, column.definition.primary === true),
    includePrimary: false
  }))
  // MySQL commits each DDL statement on its own: a changed index is dropped and added in one statement, so no
  // write lands while neither exists. One whose old columns this migration drops keeps the two steps.
  const replacedInOneStatement = isMysqlDialect(resolvedDialect)
    ? new Set(plan.dropIndexes
      .filter(index => plan.addIndexes.some(entry => entry.name === index.name) && !index.columns.some(column => droppedColumns.has(column)))
      .map(index => index.name))
    : new Set()
  const droppedIndexes = plan.dropIndexes.filter(index => !replacedInOneStatement.has(index.name))
  const addedIndexes = plan.addIndexes.filter(index => !replacedInOneStatement.has(index.name))
  const blocks = []

  for (const check of plan.dropCheckConstraints) {
    blocks.push(`  await knex.raw('ALTER TABLE ?? DROP CONSTRAINT ??', [${quoteJsString(tableName)}, ${quoteJsString(check.name)}]);`)
  }

  const addOrAlterColumnLines = [...addColumnLines.map(([, line]) => line), ...alterColumnLines]

  if (plan.dropForeignKeys.length > 0) {
    blocks.push(`  await knex.schema.alterTable(${quoteJsString(tableName)}, (table) => {
${plan.dropForeignKeys.map((foreignKey) => `    table.dropForeign(${formatCodeLiteral(foreignKey.columns.map((entry) => entry.name))}, ${quoteJsString(foreignKey.name)});`).join('\n')}
  });`)
  }

  if (droppedIndexes.length > 0) {
    blocks.push(`  await knex.schema.alterTable(${quoteJsString(tableName)}, (table) => {
${droppedIndexes.map((index) => {
    if (index.unique) {
      return `    table.dropUnique(${formatCodeLiteral(index.columns)}, ${quoteJsString(index.name)});`
    }
    return `    table.dropIndex(${formatCodeLiteral(index.columns)}, ${quoteJsString(index.name)});`
  }).join('\n')}
  });`)
  }

  if (plan.dropColumns.length > 0) {
    blocks.push(`  await knex.schema.alterTable(${quoteJsString(tableName)}, (table) => {
${plan.dropColumns.map((column) => `    table.dropColumn(${quoteJsString(column.name)});`).join('\n')}
  });`)
  }

  if (addOrAlterColumnLines.length > 0) {
    blocks.push(`  await knex.schema.alterTable(${quoteJsString(tableName)}, (table) => {
${addOrAlterColumnLines.map((line) => `    ${line};`).join('\n')}
  });`)
  }

  for (const index of plan.addIndexes.filter(entry => replacedInOneStatement.has(entry.name))) {
    const indexType = normalizeText(index.indexType).toUpperCase()
    const kind = index.unique ? 'unique ' : ['FULLTEXT', 'SPATIAL'].includes(indexType) ? `${indexType.toLowerCase()} ` : ''
    const using = !index.unique && ['BTREE', 'HASH'].includes(indexType) ? ` using ${indexType.toLowerCase()}` : ''
    const sql = `alter table ?? drop index ??, add ${kind}index ?? (${index.columns.map(() => '??').join(', ')})${using}`
    blocks.push(`  await knex.raw(${quoteJsString(sql)}, [${[tableName, index.name, index.name, ...index.columns].map(quoteJsString).join(', ')}]);`)
  }

  for (const index of addedIndexes.filter(entry => entry.nullsDistinct === false)) {
    blocks.push(`  await knex.${buildNullsNotDistinctCall(tableName, index)};`)
  }

  const addConstraintLines = [
    ...addedIndexes.filter(index => index.nullsDistinct !== false).map((index) => buildIndexLine(index)),
    ...plan.addForeignKeys.map((foreignKey) => buildForeignKeyLine(foreignKey)),
    ...plan.addCheckConstraints.map((constraint) => buildCheckConstraintLine(constraint))
  ]

  if (addConstraintLines.length > 0) {
    blocks.push(`  await knex.schema.alterTable(${quoteJsString(tableName)}, (table) => {
${addConstraintLines.map((line) => `    ${line};`).join('\n')}
  });`)
  }

  const warningComment = plan.warnings.length > 0
    ? `  // Warnings:\n${plan.warnings.flatMap(warning => warning.split(/\r\n|[\r\n\u2028\u2029]/).map(line => `  // - ${line}`)).join('\n')}\n`
    : ''
  const body = onlineSteps
    ? buildPostgresOnlineMigration(plan, tableName, { addColumnLines, alterColumnLines, lockWait })
    : blocks.length > 0 ? `${blocks.join('\n\n')}\n` : ''
  const breakingRowCount = buildBreakingRowCount(plan, tableName, checkedFirst)
  const steps = `${breakingRowCount}${body}`

  return {
    migration: `${onlineSteps ? '// CREATE INDEX CONCURRENTLY cannot run inside a transaction.\nexports.config = { transaction: false };\n\n' : ''}exports.up = async function(knex) {
${warningComment}${steps && lockWait && !onlineSteps ? boundLockWaits(steps, lockWait) : steps || '  return Promise.resolve();\n'}};

exports.down = async function() {
  throw new Error(${quoteJsString(`Down migration was not generated automatically for table '${tableName}'.`)});
};`,
    warnings: plan.warnings,
    plan
  }
}
