const TABLE_NAME_PATTERN = /^[A-Za-z0-9_]+$/
const MYSQL_BOOLEAN_TINYINT_PATTERN = /^tinyint\(1\)/i

function normalizeText (value) {
  if (value == null) return ''
  return String(value).trim()
}

function toCamelCase (value) {
  const source = normalizeText(value)
  if (!source) return ''

  return source.replace(/[_-]([a-z0-9])/gi, (_match, next) => next.toUpperCase())
}

function requireKnexRaw (knex) {
  if (!knex || typeof knex.raw !== 'function') {
    throw new TypeError('introspectKnexTableSnapshot requires knex with raw().')
  }
}

// PostgreSQL snapshots bind the schema of a schema.table name; MySQL and SQLite read the current schema only.
function requireTableName (value, dialect) {
  const tableName = normalizeText(value)
  if (!tableName) {
    throw new TypeError('introspectKnexTableSnapshot requires tableName.')
  }
  const qualified = /^([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)$/.exec(tableName)
  if (qualified && dialect === 'pg') return { schemaName: qualified[1], tableName: qualified[2] }
  if (qualified) {
    throw new Error(`Table snapshots read the current schema only, and "${tableName}" names a schema; generateKnexMigrationDiff cannot diff it, so change this table with a hand-written migration.`)
  }
  if (!TABLE_NAME_PATTERN.test(tableName)) {
    throw new Error(`Invalid table name "${tableName}". Use letters, numbers, and underscore only.`)
  }

  return { tableName }
}

function detectDialect (knex) {
  const clientName = normalizeText(
    knex?.client?.config?.client ||
    knex?.client?.dialect ||
    knex?.client?.driverName
  ).toLowerCase()

  if (clientName.includes('sqlite')) {
    return 'sqlite'
  }
  if (clientName.includes('mysql')) {
    return 'mysql2'
  }
  if (clientName === 'pg' || clientName === 'postgresql') {
    return 'pg'
  }

  throw new Error(`Unsupported knex client "${clientName || 'unknown'}" for introspectKnexTableSnapshot.`)
}

export function normalizeRows (rawResult) {
  if (Array.isArray(rawResult)) {
    if (rawResult.length > 0 && Array.isArray(rawResult[0])) {
      return rawResult[0]
    }
    return rawResult
  }
  if (rawResult && typeof rawResult === 'object' && Array.isArray(rawResult.rows)) {
    return rawResult.rows
  }
  return []
}

function toNullableNumber (value) {
  if (value == null) return null
  const parsed = Number.parseInt(String(value), 10)
  return Number.isFinite(parsed) ? parsed : null
}

function normalizeColumnDefault (value, literal = false) {
  if (value == null) {
    return null
  }
  if (literal) return value

  if (typeof value === 'string') {
    const text = value.trim()
    if (!text || text.toLowerCase() === 'null') {
      return null
    }
    if (text.startsWith("'") && text.endsWith("'")) {
      return text.slice(1, -1).replace(/''/g, "'").replace(/\\'/g, "'")
    }
    if (text.startsWith('"') && text.endsWith('"')) {
      return text.slice(1, -1).replace(/""/g, '"')
    }
    return text
  }

  return value
}

function decodeMysqlStringEscapes (value) {
  const escapes = { 0: '\0', b: '\b', n: '\n', r: '\r', t: '\t', Z: '\x1a' }
  return value.replace(/\\(.)/gs, (_match, char) => escapes[char] ?? char)
}

function parseEnumLikeValues (columnType = '', typeName = 'enum', backslashEscapes = false) {
  const source = normalizeText(columnType)
  const normalizedType = `${String(typeName || '').toLowerCase()}(`
  if (!source.toLowerCase().startsWith(normalizedType) || !source.endsWith(')')) {
    return []
  }

  const body = source.slice(normalizedType.length, -1)
  const values = []
  const pattern = backslashEscapes ? /'((?:''|\\.|[^'\\])*)'/gs : /'((?:''|[^'])*)'/g
  let match = null
  while ((match = pattern.exec(body)) != null) {
    const value = match[1].replace(/''/g, "'")
    values.push(backslashEscapes ? decodeMysqlStringEscapes(value) : value)
  }

  return values
}

// MariaDB (10.2.7+) writes COLUMN_DEFAULT as SQL: a literal is quoted, NULL is
// the word NULL and an expression is bare, where MySQL gives the bare literal.
function normalizeMariadbDefault (value) {
  if (typeof value !== 'string') return value
  if (value === 'NULL') return null
  return /^'(?:''|\\.|[^'\\])*'$/s.test(value) ? parseEnumLikeValues(`enum(${value})`, 'enum', true)[0] : value
}

function normalizeMysqlDefault (row, mariadb) {
  const value = Object.hasOwn(row, 'columnDefault') ? row.columnDefault : row.column_default
  if (mariadb) return normalizeMariadbDefault(value)
  if (row.dataType !== 'json' || typeof value !== 'string') return value
  let expression = value.trim()
  if (expression.startsWith('(') && expression.endsWith(')')) expression = expression.slice(1, -1).trim()
  // MySQL escapes a generated default expression once more in COLUMN_DEFAULT.
  if (/^(?:_[a-z0-9]+)?\\'/i.test(expression)) expression = decodeMysqlStringEscapes(expression)
  const literal = /^(?:_[a-z0-9]+)?('(?:''|\\.|[^'\\])*')$/is.exec(expression)
  return literal ? parseEnumLikeValues(`enum(${literal[1]})`, 'enum', true)[0] : value
}

// What a table holding something the snapshot cannot describe can still do.
const HAND_WRITTEN = 'change this table with a hand-written migration'

/** The refusal for a table that is not there, where a caller would otherwise read "could not introspect". */
export function missingTableError (tableName, schemaName) {
  return new Error(`Table "${tableName}"${schemaName ? ` does not exist in schema "${schemaName}"` : ' does not exist'}; create it with createKnexTable() or the migration generateKnexMigration() writes.`)
}

function resolveTypeKind ({ name = '', dataType = '', columnType = '', tableName = '' } = {}) {
  const normalizedType = normalizeText(dataType).toLowerCase()
  const normalizedColumnType = normalizeText(columnType).toLowerCase()

  if (
    normalizedType === 'varchar' ||
    normalizedType === 'character varying' ||
    normalizedType === 'character' ||
    normalizedType === 'char' ||
    normalizedType === 'text' ||
    normalizedType === 'tinytext' ||
    normalizedType === 'mediumtext' ||
    normalizedType === 'longtext' ||
    normalizedType === 'enum' ||
    normalizedType === 'set'
  ) {
    return 'string'
  }

  if (
    normalizedType === 'int' ||
    normalizedType === 'integer' ||
    normalizedType === 'smallint' ||
    normalizedType === 'mediumint' ||
    normalizedType === 'bigint'
  ) {
    return 'integer'
  }

  if (normalizedType === 'tinyint') {
    if (MYSQL_BOOLEAN_TINYINT_PATTERN.test(normalizedColumnType)) {
      return 'boolean'
    }
    return 'integer'
  }

  if (
    normalizedType === 'decimal' ||
    normalizedType === 'numeric' ||
    normalizedType === 'float' ||
    normalizedType === 'double' ||
    normalizedType === 'double precision' ||
    normalizedType === 'real'
  ) {
    return 'number'
  }

  if (normalizedType === 'boolean' || normalizedType === 'bool') {
    return 'boolean'
  }

  if (normalizedType === 'xid8') {
    return 'xid8'
  }

  if (['datetime', 'timestamp', 'timestamp with time zone', 'timestamp without time zone'].includes(normalizedType)) {
    return 'datetime'
  }
  if (normalizedType === 'date') {
    return 'date'
  }
  if (['time', 'time without time zone'].includes(normalizedType)) {
    return 'time'
  }
  if (normalizedType === 'json' || normalizedType === 'jsonb') {
    return 'json'
  }
  if (['tinyblob', 'blob', 'mediumblob', 'longblob', 'bytea', 'binary', 'varbinary'].includes(normalizedType)) {
    return 'binary'
  }

  throw new Error(`Column "${name}"${tableName ? ` of table "${tableName}"` : ''} has the type "${normalizedType}", which a table snapshot cannot represent; ${HAND_WRITTEN}.`)
}

function buildColumnSnapshot ({
  name = '',
  dataType = '',
  columnType = '',
  nullable = false,
  defaultValue = null,
  defaultIsLiteral = false,
  extra = '',
  autoIncrement = false,
  unsigned = false,
  maxLength = null,
  numericPrecision = null,
  numericScale = null,
  datetimePrecision = null,
  characterSetName = '',
  collationName = '',
  ordinalPosition = null,
  enumValues = null,
  setValues = null,
  tableName = ''
} = {}) {
  const normalizedName = normalizeText(name)
  const normalizedDataType = normalizeText(dataType).toLowerCase()
  const normalizedColumnType = normalizeText(columnType)
  const normalizedDefaultValue = normalizeColumnDefault(defaultValue, defaultIsLiteral)

  return {
    name: normalizedName,
    key: toCamelCase(normalizedName),
    dataType: normalizedDataType,
    columnType: normalizedColumnType,
    extra: normalizeText(extra).toLowerCase(),
    typeKind: resolveTypeKind({
      tableName,
      name: normalizedName,
      dataType: normalizedDataType,
      columnType: normalizedColumnType
    }),
    nullable: Boolean(nullable),
    defaultValue: normalizedDefaultValue,
    hasDefault: normalizedDefaultValue != null,
    autoIncrement: Boolean(autoIncrement),
    unsigned: Boolean(unsigned),
    maxLength: toNullableNumber(maxLength),
    numericPrecision: toNullableNumber(numericPrecision),
    numericScale: toNullableNumber(numericScale),
    datetimePrecision: toNullableNumber(datetimePrecision),
    characterSetName: normalizeText(characterSetName),
    collationName: normalizeText(collationName),
    ordinalPosition: toNullableNumber(ordinalPosition),
    enumValues: Array.isArray(enumValues) ? enumValues : parseEnumLikeValues(normalizedColumnType, 'enum', true),
    setValues: Array.isArray(setValues) ? setValues : parseEnumLikeValues(normalizedColumnType, 'set', true)
  }
}

function normalizePrimaryKeyColumns (rows = []) {
  return rows
    .map((row) => normalizeText(row.columnName || row.column_name || row.name))
    .filter(Boolean)
}

function normalizeIndexes (rows = []) {
  const byName = new Map()

  for (const row of Array.isArray(rows) ? rows : []) {
    const indexName = normalizeText(row.indexName || row.index_name || row.name)
    const columnName = normalizeText(row.columnName || row.column_name || row.name)
    if (!indexName || !columnName) {
      continue
    }

    const seqInIndex = toNullableNumber(row.seqInIndex ?? row.seq_in_index ?? row.seqno) || 0
    const nonUnique = Number(row.nonUnique ?? row.non_unique) === 1
    const existing = byName.get(indexName) || {
      name: indexName,
      unique: !nonUnique,
      indexType: normalizeText(row.indexType || row.index_type).toUpperCase(),
      nullsNotDistinct: row.nullsNotDistinct === true,
      columns: []
    }

    existing.columns.push({
      name: columnName,
      order: seqInIndex
    })
    byName.set(indexName, existing)
  }

  return [...byName.values()]
    .map((index) => ({
      name: index.name,
      unique: index.unique,
      indexType: index.indexType,
      columns: index.columns
        .sort((left, right) => left.order - right.order)
        .map((column) => column.name),
      ...(index.nullsNotDistinct ? { nullsDistinct: false } : {})
    }))
    .sort((left, right) => left.name.localeCompare(right.name))
}

function normalizeForeignKeys (rows = [], parsedForeignKeys = [], tableName = '') {
  const grouped = new Map()

  for (const row of Array.isArray(rows) ? rows : []) {
    const groupId = normalizeText(row.groupId ?? row.id ?? row.constraintName ?? row.constraint_name)
    const columnName = normalizeText(row.columnName || row.column_name || row.from)
    const referencedTableName = normalizeText(row.referencedTableName || row.referenced_table_name || row.table)
    const referencedColumnName = normalizeText(row.referencedColumnName || row.referenced_column_name || row.to)
    if (!groupId || !columnName || !referencedTableName || !referencedColumnName) {
      continue
    }

    const ordinalPosition = toNullableNumber(row.ordinalPosition ?? row.ordinal_position ?? row.seq) || 0
    const existing = grouped.get(groupId) || {
      groupId,
      name: normalizeText(row.constraintName || row.constraint_name),
      referencedTableName,
      updateRule: normalizeText(row.updateRule || row.update_rule || row.on_update).toUpperCase(),
      deleteRule: normalizeText(row.deleteRule || row.delete_rule || row.on_delete).toUpperCase(),
      columns: []
    }

    existing.columns.push({
      name: columnName,
      referencedName: referencedColumnName,
      order: ordinalPosition
    })
    grouped.set(groupId, existing)
  }

  const entries = [...grouped.values()]
    .sort((left, right) => String(left.groupId).localeCompare(String(right.groupId), undefined, { numeric: true }))
    .map((foreignKey, index) => {
      const normalizedColumns = foreignKey.columns
        .sort((left, right) => left.order - right.order)
        .map((column) => ({
          name: column.name,
          referencedName: column.referencedName
        }))

      const parsedMatch = parsedForeignKeys.find((parsed, parsedIndex) => {
        if (parsed._used) return false
        if (normalizeText(parsed.referencedTableName) !== foreignKey.referencedTableName) return false
        if ((parsed.columns || []).length !== normalizedColumns.length) return false

        return parsed.columns.every((column, columnIndex) => {
          const target = normalizedColumns[columnIndex]
          return target &&
            normalizeText(column.name) === target.name &&
            normalizeText(column.referencedName) === target.referencedName
        })
      }) || parsedForeignKeys[index] || null

      if (parsedMatch) {
        parsedMatch._used = true
      }

      return {
        name: normalizeText(parsedMatch?.name) || normalizeText(foreignKey.name) || `${tableName}_foreign_${index + 1}`,
        referencedTableName: foreignKey.referencedTableName,
        updateRule: foreignKey.updateRule,
        deleteRule: foreignKey.deleteRule,
        columns: normalizedColumns
      }
    })

  return entries.sort((left, right) => left.name.localeCompare(right.name))
}

function normalizeCheckConstraints (constraints = [], tableName = '') {
  return constraints
    .map((constraint, index) => {
      const name = normalizeText(constraint.name)
      const clause = normalizeText(constraint.clause)
      if (!clause) return null

      return {
        name: name || `${tableName}_check_${index + 1}`,
        clause
      }
    })
    .filter(Boolean)
    .sort((left, right) => left.name.localeCompare(right.name))
}

function requireIdColumn (columns, idColumn, tableName) {
  const normalizedIdColumn = normalizeText(idColumn) || 'id'
  const idSpec = columns.find((column) => column.name === normalizedIdColumn) || null
  if (!idSpec) {
    throw new Error(`Could not find id column "${normalizedIdColumn}" in table "${tableName}"; set the resource's idProperty to the column holding its ids.`)
  }
  if (!['integer', 'string'].includes(idSpec.typeKind)) {
    throw new Error(`Id column "${normalizedIdColumn}" must use an integer or string type.`)
  }
  if (idSpec.nullable) {
    throw new Error(`Id column "${normalizedIdColumn}" must be not-null.`)
  }
  return normalizedIdColumn
}

function requirePrimaryKeyContainsId (primaryKeyColumns, idColumn) {
  if (!Array.isArray(primaryKeyColumns) || !primaryKeyColumns.includes(idColumn)) {
    throw new Error(`Primary key must include id column "${idColumn}".`)
  }
  if (primaryKeyColumns.length !== 1 || primaryKeyColumns[0] !== idColumn) {
    throw new Error(`Composite primary keys are not supported. Primary key must be only "${idColumn}".`)
  }
}

function quoteSqliteIdentifier (identifier) {
  return `"${String(identifier || '').replace(/"/g, '""')}"`
}

function extractParenthesizedContent (source = '', openIndex = -1) {
  if (openIndex < 0 || source[openIndex] !== '(') {
    return null
  }

  let depth = 0
  let inSingleQuote = false
  let inDoubleQuote = false
  let inBacktick = false

  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index]
    const next = source[index + 1]

    if (inSingleQuote) {
      if (char === "'" && next === "'") {
        index += 1
        continue
      }
      if (char === "'") inSingleQuote = false
      continue
    }
    if (inDoubleQuote) {
      if (char === '"' && next === '"') {
        index += 1
        continue
      }
      if (char === '"') inDoubleQuote = false
      continue
    }
    if (inBacktick) {
      if (char === '`') inBacktick = false
      continue
    }

    if (char === "'") {
      inSingleQuote = true
      continue
    }
    if (char === '"') {
      inDoubleQuote = true
      continue
    }
    if (char === '`') {
      inBacktick = true
      continue
    }

    if (char === '(') {
      depth += 1
      continue
    }
    if (char === ')') {
      depth -= 1
      if (depth === 0) {
        return {
          content: source.slice(openIndex + 1, index),
          endIndex: index
        }
      }
    }
  }

  return null
}

function splitTopLevelSqlList (source = '') {
  const entries = []
  let buffer = ''
  let depth = 0
  let inSingleQuote = false
  let inDoubleQuote = false
  let inBacktick = false

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    const next = source[index + 1]

    if (inSingleQuote) {
      buffer += char
      if (char === "'" && next === "'") {
        buffer += next
        index += 1
        continue
      }
      if (char === "'") inSingleQuote = false
      continue
    }
    if (inDoubleQuote) {
      buffer += char
      if (char === '"' && next === '"') {
        buffer += next
        index += 1
        continue
      }
      if (char === '"') inDoubleQuote = false
      continue
    }
    if (inBacktick) {
      buffer += char
      if (char === '`') inBacktick = false
      continue
    }

    if (char === "'") {
      inSingleQuote = true
      buffer += char
      continue
    }
    if (char === '"') {
      inDoubleQuote = true
      buffer += char
      continue
    }
    if (char === '`') {
      inBacktick = true
      buffer += char
      continue
    }

    if (char === '(') {
      depth += 1
      buffer += char
      continue
    }
    if (char === ')') {
      depth -= 1
      buffer += char
      continue
    }

    if (char === ',' && depth === 0) {
      const entry = buffer.trim()
      if (entry) entries.push(entry)
      buffer = ''
      continue
    }

    buffer += char
  }

  const finalEntry = buffer.trim()
  if (finalEntry) entries.push(finalEntry)

  return entries
}

function extractCreateTableEntries (tableSql = '') {
  const source = normalizeText(tableSql)
  const openIndex = source.indexOf('(')
  if (openIndex < 0) return []

  const body = extractParenthesizedContent(source, openIndex)
  if (!body?.content) return []

  return splitTopLevelSqlList(body.content)
}

function unquoteSqlIdentifier (value = '') {
  const source = normalizeText(value)
  if (!source) return ''
  if (
    (source.startsWith('"') && source.endsWith('"')) ||
    (source.startsWith('`') && source.endsWith('`')) ||
    (source.startsWith('[') && source.endsWith(']'))
  ) {
    return source.slice(1, -1)
  }

  return source
}

function parseIdentifierList (source = '') {
  return splitTopLevelSqlList(source)
    .map((entry) => unquoteSqlIdentifier(entry))
    .filter(Boolean)
}

function readLeadingIdentifier (entry = '') {
  const match = String(entry).match(/^\s*("([^"]|"")*"|`[^`]+`|\[[^\]]+\]|[A-Za-z0-9_]+)/)
  if (!match) return ''
  return unquoteSqlIdentifier(match[1])
}

function extractConstraintName (entry = '') {
  const match = String(entry).match(/^\s*CONSTRAINT\s+("([^"]|"")*"|`[^`]+`|\[[^\]]+\]|[A-Za-z0-9_]+)/i)
  if (!match) return ''
  return unquoteSqlIdentifier(match[1])
}

function extractFkAction (entry = '', action = 'UPDATE') {
  const pattern = new RegExp(`ON\\s+${action}\\s+(SET\\s+NULL|SET\\s+DEFAULT|NO\\s+ACTION|CASCADE|RESTRICT)`, 'i')
  const match = String(entry).match(pattern)
  return match ? normalizeText(match[1]).replace(/\s+/g, ' ').toUpperCase() : ''
}

function parseSqliteForeignKeyEntry (entry = '') {
  const constraintName = extractConstraintName(entry)
  const trimmed = String(entry).trim()
  const working = constraintName
    ? trimmed.replace(/^\s*CONSTRAINT\s+("([^"]|"")*"|`[^`]+`|\[[^\]]+\]|[A-Za-z0-9_]+)\s+/i, '')
    : trimmed

  const upper = working.toUpperCase()

  if (upper.startsWith('FOREIGN KEY')) {
    const columnsStart = working.indexOf('(')
    const sourceColumns = extractParenthesizedContent(working, columnsStart)
    if (!sourceColumns) return null

    const afterColumns = working.slice(sourceColumns.endIndex + 1)
    const refMatch = afterColumns.match(/REFERENCES\s+("([^"]|"")*"|`[^`]+`|\[[^\]]+\]|[A-Za-z0-9_]+)\s*/i)
    if (!refMatch) return null

    const referencedTableName = unquoteSqlIdentifier(refMatch[1])
    const refOpenIndex = afterColumns.indexOf('(', refMatch.index + refMatch[0].length - 1)
    const referencedColumns = extractParenthesizedContent(afterColumns, refOpenIndex)
    if (!referencedColumns) return null

    const columns = parseIdentifierList(sourceColumns.content)
    const referencedNames = parseIdentifierList(referencedColumns.content)

    return {
      name: constraintName,
      referencedTableName,
      updateRule: extractFkAction(working, 'UPDATE'),
      deleteRule: extractFkAction(working, 'DELETE'),
      columns: columns.map((columnName, index) => ({
        name: columnName,
        referencedName: referencedNames[index] || ''
      }))
    }
  }

  if (!/\bREFERENCES\b/i.test(working)) {
    return null
  }

  const columnName = readLeadingIdentifier(working)
  const refMatch = working.match(/REFERENCES\s+("([^"]|"")*"|`[^`]+`|\[[^\]]+\]|[A-Za-z0-9_]+)\s*/i)
  if (!columnName || !refMatch) return null

  const referencedTableName = unquoteSqlIdentifier(refMatch[1])
  const refOpenIndex = working.indexOf('(', refMatch.index + refMatch[0].length - 1)
  const referencedColumns = extractParenthesizedContent(working, refOpenIndex)
  const referencedNames = referencedColumns ? parseIdentifierList(referencedColumns.content) : ['id']

  return {
    name: constraintName,
    referencedTableName,
    updateRule: extractFkAction(working, 'UPDATE'),
    deleteRule: extractFkAction(working, 'DELETE'),
    columns: [{
      name: columnName,
      referencedName: referencedNames[0] || 'id'
    }]
  }
}

// The `(` opening each CHECK clause of a table entry, skipping quoted
// identifiers and string literals, so a column named `checksum` is no check.
function findSqliteCheckOpenings (entry = '') {
  const openings = []
  const keyword = /CHECK\s*\(/iy
  let quote = null
  for (let index = 0; index < entry.length; index += 1) {
    const char = entry[index]
    if (quote) {
      if (char === quote) {
        if (entry[index + 1] === quote) index += 1
        else quote = null
      }
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char
      continue
    }
    if (char === '[') {
      quote = ']'
      continue
    }
    keyword.lastIndex = index
    if (!/[\w$]/.test(entry[index - 1] || '') && keyword.test(entry)) {
      openings.push(keyword.lastIndex - 1)
      index = keyword.lastIndex - 1
    }
  }
  return openings
}

function parseSqliteCheckEntry (entry = '') {
  const [openIndex] = findSqliteCheckOpenings(entry)
  if (openIndex === undefined) return null

  const clause = extractParenthesizedContent(entry, openIndex)
  if (!clause?.content) return null

  return {
    name: extractConstraintName(entry),
    clause: clause.content.trim()
  }
}

function parseSqliteInlineEnumValues (entry = '', columnName = '') {
  const normalizedColumnName = normalizeText(columnName)
  if (!normalizedColumnName) return []

  const escapedColumnName = normalizedColumnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const head = new RegExp(`^\\s*(?:"${escapedColumnName}"|\`${escapedColumnName}\`|\\[${escapedColumnName}\\]|${escapedColumnName})\\s+in\\s*(?=\\()`, 'i')
  const source = String(entry)
  for (const openIndex of findSqliteCheckOpenings(source)) {
    const clause = extractParenthesizedContent(source, openIndex)?.content || ''
    const match = clause.match(head)
    if (!match) continue
    // The IN list is read quote-aware, so a value may hold a parenthesis.
    const list = extractParenthesizedContent(clause, match[0].length)
    if (list && !clause.slice(list.endIndex + 1).trim()) return parseEnumLikeValues(`enum(${list.content})`, 'enum')
  }
  return []
}

function parseSqliteConstraintMetadata (entries = []) {
  const foreignKeys = []
  const checks = []

  for (const entry of entries) {
    const foreignKey = parseSqliteForeignKeyEntry(entry)
    if (foreignKey) {
      foreignKeys.push(foreignKey)
    }

    const checkConstraint = parseSqliteCheckEntry(entry)
    if (checkConstraint) {
      checks.push(checkConstraint)
    }
  }

  return {
    foreignKeys,
    checkConstraints: checks
  }
}

function parseSqliteDeclaredType (columnType = '') {
  const source = normalizeText(columnType)
  const match = source.match(/^([A-Za-z0-9_]+)\s*(?:\((.*)\))?/i)
  return {
    dataType: normalizeText(match?.[1]).toLowerCase(),
    args: normalizeText(match?.[2]),
    columnType: source,
    unsigned: /\bunsigned\b/i.test(source)
  }
}

function deriveSqliteColumnNumbers (dataType, args = '') {
  if (!args) {
    return {
      maxLength: null,
      numericPrecision: null,
      numericScale: null,
      datetimePrecision: null
    }
  }

  const parts = args.split(',').map((entry) => normalizeText(entry))
  if (dataType === 'varchar' || dataType === 'char') {
    return {
      maxLength: toNullableNumber(parts[0]),
      numericPrecision: null,
      numericScale: null,
      datetimePrecision: null
    }
  }

  if (dataType === 'decimal' || dataType === 'numeric') {
    return {
      maxLength: null,
      numericPrecision: toNullableNumber(parts[0]),
      numericScale: toNullableNumber(parts[1]),
      datetimePrecision: null
    }
  }

  if (dataType === 'datetime' || dataType === 'timestamp' || dataType === 'time') {
    return {
      maxLength: null,
      numericPrecision: null,
      numericScale: null,
      datetimePrecision: toNullableNumber(parts[0])
    }
  }

  return {
    maxLength: null,
    numericPrecision: null,
    numericScale: null,
    datetimePrecision: null
  }
}

async function introspectSqliteColumns (knex, tableName) {
  const quotedTableName = quoteSqliteIdentifier(tableName)
  const tableRows = normalizeRows(await knex.raw(
    'SELECT name, sql FROM sqlite_master WHERE type = \'table\' AND name = ? LIMIT 1',
    [tableName]
  ))
  const firstTableRow = Array.isArray(tableRows) ? tableRows[0] : null
  if (!firstTableRow?.sql) {
    throw missingTableError(tableName)
  }

  const tableSql = String(firstTableRow.sql)
  const tableEntries = extractCreateTableEntries(tableSql)
  const parsedConstraints = parseSqliteConstraintMetadata(tableEntries)
  const tableEntriesByLeadingIdentifier = new Map(
    tableEntries.map((entry) => [readLeadingIdentifier(entry), entry])
  )

  const allColumnRows = normalizeRows(await knex.raw(`PRAGMA table_xinfo(${quotedTableName})`))
  const columnRows = allColumnRows.filter((row) => Number(row.hidden || 0) === 0)
  if (columnRows.length < 1) {
    throw new Error(`Could not introspect table "${tableName}": it has no visible columns.`)
  }

  const columns = columnRows
    .sort((left, right) => Number(left.cid) - Number(right.cid))
    .map((row) => {
      const declared = parseSqliteDeclaredType(row.type)
      const derived = deriveSqliteColumnNumbers(declared.dataType, declared.args)
      const upperEntry = tableEntriesByLeadingIdentifier.get(normalizeText(row.name)) || ''
      const inlineEnumValues = declared.dataType === 'text'
        ? parseSqliteInlineEnumValues(upperEntry, row.name)
        : []
      const autoIncrement = Number(row.pk) > 0 &&
        declared.dataType === 'integer' &&
        /\bPRIMARY\s+KEY\b/i.test(upperEntry)

      return buildColumnSnapshot({
        tableName,
        name: row.name,
        dataType: declared.dataType,
        columnType: declared.columnType,
        nullable: Number(row.pk) > 0 ? false : Number(row.notnull) !== 1,
        defaultValue: row.dflt_value,
        extra: autoIncrement ? 'auto_increment' : '',
        autoIncrement,
        unsigned: declared.unsigned,
        maxLength: derived.maxLength,
        numericPrecision: derived.numericPrecision,
        numericScale: derived.numericScale,
        datetimePrecision: derived.datetimePrecision,
        ordinalPosition: Number(row.cid) + 1,
        enumValues: inlineEnumValues
      })
    })

  const primaryKeyColumns = columnRows
    .filter((row) => Number(row.pk) > 0)
    .sort((left, right) => Number(left.pk) - Number(right.pk))
    .map((row) => normalizeText(row.name))

  return { columns, primaryKeyColumns, parsedConstraints, hiddenColumns: allColumnRows.filter(row => Number(row.hidden || 0) !== 0) }
}

async function introspectSqliteTableSnapshot (knex, { tableName, idColumn }) {
  const { columns, primaryKeyColumns, parsedConstraints, hiddenColumns } = await introspectSqliteColumns(knex, tableName)
  if (hiddenColumns.length) throw new Error(`Column '${hiddenColumns[0].name}' of table "${tableName}" is generated or hidden and cannot be represented by this table snapshot; ${HAND_WRITTEN}.`)
  const quotedTableName = quoteSqliteIdentifier(tableName)

  const indexListRows = normalizeRows(await knex.raw(`PRAGMA index_list(${quotedTableName})`))
  const indexRows = []
  for (const row of indexListRows) {
    if (normalizeText(row.origin).toLowerCase() === 'pk') {
      continue
    }

    const indexName = normalizeText(row.name)
    const quotedIndexName = quoteSqliteIdentifier(indexName)
    const columnsForIndex = normalizeRows(await knex.raw(`PRAGMA index_xinfo(${quotedIndexName})`))
      .filter(column => Number(column.key) === 1)
    if (Number(row.partial) === 1 || columnsForIndex.some(column => Number(column.cid) < 0 || !column.name || Number(column.desc) === 1 || (column.coll && column.coll !== 'BINARY'))) {
      throw new Error(`Index '${indexName}' of table "${tableName}" cannot be represented by a simple column-index snapshot; ${HAND_WRITTEN}.`)
    }

    for (const columnRow of columnsForIndex) {
      indexRows.push({
        indexName,
        nonUnique: Number(row.unique) === 1 ? 0 : 1,
        indexType: '',
        columnName: normalizeText(columnRow.name),
        seqInIndex: Number(columnRow.seqno) + 1
      })
    }
  }

  const foreignKeyRows = normalizeRows(await knex.raw(`PRAGMA foreign_key_list(${quotedTableName})`))
    .map((row) => ({
      groupId: row.id,
      columnName: row.from,
      referencedTableName: row.table,
      referencedColumnName: row.to,
      ordinalPosition: Number(row.seq) + 1,
      updateRule: row.on_update,
      deleteRule: row.on_delete
    }))

  const resolvedIdColumn = requireIdColumn(columns, idColumn, tableName)
  requirePrimaryKeyContainsId(primaryKeyColumns, resolvedIdColumn)

  return {
    dialect: 'sqlite',
    schemaName: 'main',
    tableName,
    tableCollation: '',
    idColumn: resolvedIdColumn,
    primaryKeyColumns,
    hasWorkspaceIdColumn: columns.some((column) => column.name === 'workspace_id'),
    hasUserIdColumn: columns.some((column) => column.name === 'user_id'),
    columns,
    indexes: normalizeIndexes(indexRows),
    foreignKeys: normalizeForeignKeys(foreignKeyRows, parsedConstraints.foreignKeys, tableName),
    checkConstraints: normalizeCheckConstraints(parsedConstraints.checkConstraints, tableName)
  }
}

function normalizeDbSchemaName (rows = []) {
  const firstRow = Array.isArray(rows) ? rows[0] : null
  const schemaName = normalizeText(firstRow?.schemaName || firstRow?.schema_name)
  if (!schemaName) {
    throw new Error('Could not resolve current database schema name.')
  }

  return schemaName
}

async function introspectMysqlTableSnapshot (knex, { tableName, idColumn }) {
  const schemaRows = normalizeRows(await knex.raw('SELECT DATABASE() AS schemaName, VERSION() AS version'))
  const schemaName = normalizeDbSchemaName(schemaRows)
  const mariadb = /mariadb/i.test(normalizeText(schemaRows[0]?.version))

  const tableRows = normalizeRows(
    await knex.raw(
      `
        SELECT
          t.table_collation AS tableCollation
        FROM information_schema.tables t
        WHERE t.table_schema = ?
          AND t.table_name = ?
        LIMIT 1
      `,
      [schemaName, tableName]
    )
  )

  const columnRows = normalizeRows(
    await knex.raw(
      `
        SELECT
          c.column_name AS columnName,
          c.data_type AS dataType,
          c.column_type AS columnType,
          c.is_nullable AS isNullable,
          c.column_default AS columnDefault,
          c.extra AS extra,
          c.character_maximum_length AS characterMaximumLength,
          c.character_set_name AS characterSetName,
          c.collation_name AS collationName,
          c.numeric_precision AS numericPrecision,
          c.numeric_scale AS numericScale,
          c.datetime_precision AS datetimePrecision,
          c.ordinal_position AS ordinalPosition
        FROM information_schema.columns c
        WHERE c.table_schema = ?
          AND c.table_name = ?
        ORDER BY c.ordinal_position ASC
      `,
      [schemaName, tableName]
    )
  )
  if (columnRows.length < 1) {
    throw missingTableError(tableName, schemaName)
  }
  const generatedColumn = columnRows.find(row => /\b(?:virtual|stored) generated\b/i.test(row.extra || ''))
  if (generatedColumn) throw new Error(`Column '${generatedColumn.columnName}' of table "${tableName}" is generated and cannot be represented by this table snapshot; ${HAND_WRITTEN}.`)

  const primaryRows = normalizeRows(
    await knex.raw(
      `
        SELECT
          k.column_name AS columnName,
          k.ordinal_position AS ordinalPosition
        FROM information_schema.table_constraints t
        JOIN information_schema.key_column_usage k
          ON k.constraint_name = t.constraint_name
         AND k.table_schema = t.table_schema
         AND k.table_name = t.table_name
        WHERE t.table_schema = ?
          AND t.table_name = ?
          AND t.constraint_type = 'PRIMARY KEY'
        ORDER BY k.ordinal_position ASC
      `,
      [schemaName, tableName]
    )
  )

  const indexRows = normalizeRows(
    await knex.raw(
      `
        SELECT
          s.index_name AS indexName,
          s.non_unique AS nonUnique,
          s.index_type AS indexType,
          s.column_name AS columnName,
          s.sub_part AS subPart,
          s.collation AS collation,
          s.seq_in_index AS seqInIndex
        FROM information_schema.statistics s
        WHERE s.table_schema = ?
          AND s.table_name = ?
          AND s.index_name <> 'PRIMARY'
        ORDER BY s.index_name ASC, s.seq_in_index ASC
      `,
      [schemaName, tableName]
    )
  )

  const unsupportedIndex = indexRows.find(row => !row.columnName || row.subPart != null || (row.collation && row.collation !== 'A'))
  if (unsupportedIndex) throw new Error(`Index '${unsupportedIndex.indexName}' of table "${tableName}" cannot be represented by a simple column-index snapshot; ${HAND_WRITTEN}.`)

  const foreignKeyRows = normalizeRows(
    await knex.raw(
      `
        SELECT
          rc.constraint_name AS constraintName,
          k.column_name AS columnName,
          k.referenced_table_name AS referencedTableName,
          k.referenced_column_name AS referencedColumnName,
          k.ordinal_position AS ordinalPosition,
          rc.update_rule AS updateRule,
          rc.delete_rule AS deleteRule
        FROM information_schema.referential_constraints rc
        JOIN information_schema.key_column_usage k
          ON k.constraint_name = rc.constraint_name
         AND k.constraint_schema = rc.constraint_schema
         AND k.table_name = rc.table_name
        WHERE rc.constraint_schema = ?
          AND rc.table_name = ?
        ORDER BY rc.constraint_name ASC, k.ordinal_position ASC
      `,
      [schemaName, tableName]
    )
  )

  const checkConstraintRows = normalizeRows(
    await knex.raw(
      `
        SELECT
          tc.constraint_name AS constraintName,
          cc.check_clause AS checkClause
        FROM information_schema.table_constraints tc
        JOIN information_schema.check_constraints cc
          ON cc.constraint_schema = tc.constraint_schema
         AND cc.constraint_name = tc.constraint_name
        WHERE tc.table_schema = ?
          AND tc.table_name = ?
          AND tc.constraint_type = 'CHECK'
        ORDER BY tc.constraint_name ASC
      `,
      [schemaName, tableName]
    )
  )

  // MariaDB stores JSON as LONGTEXT with a column check json_valid(`column`):
  // that pair is a JSON column, and its check is part of the type.
  const jsonCheck = (/** @type {any} */ row) => mariadb && /^json_valid\(`((?:``|[^`])+)`\)$/i.exec(normalizeText(row.checkClause))?.[1].replace(/``/g, '`')
  const jsonColumns = new Set(checkConstraintRows.map(jsonCheck).filter(Boolean))
  const columns = columnRows.map((row) => buildColumnSnapshot({
    tableName,
    name: row.columnName,
    ...(jsonColumns.has(row.columnName) && normalizeText(row.dataType).toLowerCase() === 'longtext'
      ? { dataType: 'json', columnType: 'json' }
      : { dataType: row.dataType, columnType: row.columnType }),
    nullable: normalizeText(row.isNullable).toUpperCase() === 'YES',
    defaultValue: normalizeMysqlDefault(row, mariadb),
    defaultIsLiteral: true,
    extra: row.extra,
    autoIncrement: normalizeText(row.extra).toLowerCase().includes('auto_increment'),
    unsigned: normalizeText(row.columnType).toLowerCase().includes('unsigned'),
    maxLength: row.characterMaximumLength,
    numericPrecision: row.numericPrecision,
    numericScale: row.numericScale,
    datetimePrecision: row.datetimePrecision,
    characterSetName: row.characterSetName,
    collationName: row.collationName,
    ordinalPosition: row.ordinalPosition
  }))

  const resolvedIdColumn = requireIdColumn(columns, idColumn, tableName)
  const primaryKeyColumns = normalizePrimaryKeyColumns(primaryRows)
  requirePrimaryKeyContainsId(primaryKeyColumns, resolvedIdColumn)

  return {
    dialect: 'mysql2',
    schemaName,
    tableName,
    tableCollation: normalizeText((Array.isArray(tableRows) ? tableRows[0] : null)?.tableCollation),
    idColumn: resolvedIdColumn,
    primaryKeyColumns,
    hasWorkspaceIdColumn: columns.some((column) => column.name === 'workspace_id'),
    hasUserIdColumn: columns.some((column) => column.name === 'user_id'),
    columns,
    indexes: normalizeIndexes(indexRows),
    foreignKeys: normalizeForeignKeys(foreignKeyRows, [], tableName),
    checkConstraints: normalizeCheckConstraints(
      checkConstraintRows.filter(row => !jsonColumns.has(jsonCheck(row))).map((row) => ({
        name: row.constraintName,
        clause: row.checkClause
      })),
      tableName
    )
  }
}

async function introspectPostgresColumns (knex, tableName, explicitSchema) {
  const schemaName = explicitSchema || normalizeDbSchemaName(normalizeRows(await knex.raw('SELECT current_schema() AS "schemaName"')))
  const columnRows = normalizeRows(await knex.raw(`
    SELECT c.*, pg_catalog.format_type(a.atttypid, a.atttypmod) AS column_type
    FROM information_schema.columns c
    JOIN pg_catalog.pg_namespace n ON n.nspname = c.table_schema
    JOIN pg_catalog.pg_class t ON t.relnamespace = n.oid AND t.relname = c.table_name
    JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attname = c.column_name
    WHERE c.table_schema = ? AND c.table_name = ?
    ORDER BY c.ordinal_position
  `, [schemaName, tableName]))
  if (columnRows.length < 1) throw missingTableError(tableName, schemaName)

  const columns = columnRows.map(row => {
    const autoIncrement = row.is_identity === 'YES' || /^nextval\(/.test(row.column_default || '')
    // Decode quoted SQL constants without evaluating default expressions.
    const constant = /^'((?:''|[^'])*)'::[a-z ]+(?:\(\d+(?:,\d+)?\))?$/.exec(row.column_default || '')
    const defaultValue = constant ? constant[1].replace(/''/g, "'") : /^NULL(?:::.*)?$/i.test(row.column_default || '') ? null : row.column_default
    return buildColumnSnapshot({
      tableName,
      name: row.column_name,
      dataType: row.data_type,
      columnType: row.column_type,
      nullable: row.is_nullable === 'YES',
      defaultValue,
      defaultIsLiteral: Boolean(constant),
      autoIncrement,
      extra: autoIncrement ? 'auto_increment' : '',
      maxLength: row.character_maximum_length,
      numericPrecision: row.numeric_precision,
      numericScale: row.numeric_scale,
      datetimePrecision: row.datetime_precision,
      characterSetName: row.character_set_name,
      collationName: row.collation_name,
      ordinalPosition: row.ordinal_position
    })
  })
  const constraints = normalizeRows(await knex.raw(`
    SELECT c.conname, c.contype, c.confupdtype, c.confdeltype,
      parent.relname AS referenced_table, parent_ns.nspname AS referenced_schema,
      pg_catalog.pg_get_expr(c.conbin, c.conrelid) AS clause,
      ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY AS k(num, position)
        JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.num
        ORDER BY k.position) AS columns,
      ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY AS k(num, position)
        JOIN pg_catalog.pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.num
        ORDER BY k.position) AS referenced_columns
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    LEFT JOIN pg_catalog.pg_class parent ON parent.oid = c.confrelid
    LEFT JOIN pg_catalog.pg_namespace parent_ns ON parent_ns.oid = parent.relnamespace
    WHERE n.nspname = ? AND t.relname = ?
    ORDER BY c.conname
  `, [schemaName, tableName]))
  for (const constraint of constraints) {
    if (constraint.contype !== 'c' || constraint.columns.length !== 1) continue
    const match = /^\((?:"((?:""|[^"])*)"|([\w]+)) = ANY \(ARRAY\[(.*)\]\)\)$/.exec(constraint.clause || '')
    const column = columns.find(column => column.name === constraint.columns[0])
    if (!match || column?.dataType !== 'text' || (match[1]?.replace(/""/g, '"') || match[2]) !== column.name) continue
    const literalPattern = /'((?:''|[^'])*)'::text/g
    const literals = [...match[3].matchAll(literalPattern)]
    if (!literals.length || match[3].replace(literalPattern, '').replace(/[,\s]/g, '')) continue
    column.enumValues = literals.map(literal => literal[1].replace(/''/g, "'"))
    // PostgreSQL rewrites Knex's inline IN check to ANY; retain its logical form.
    constraint.clause = `"${column.name.replace(/"/g, '""')}" in (${literals.map(literal => `'${literal[1]}'`).join(', ')})`
  }
  return { schemaName, columns, constraints, generatedColumns: columnRows.filter(row => row.is_generated === 'ALWAYS') }
}

async function introspectPostgresTableSnapshot (knex, { tableName, schemaName: explicitSchema, idColumn }) {
  const { schemaName, columns, constraints, generatedColumns } = await introspectPostgresColumns(knex, tableName, explicitSchema)
  if (generatedColumns.length) throw new Error(`Column '${generatedColumns[0].column_name}' of table "${tableName}" is generated and cannot be represented by this table snapshot; ${HAND_WRITTEN}.`)
  const indexRows = normalizeRows(await knex.raw(`
    SELECT idx.relname AS "indexName", CASE WHEN i.indisunique THEN 0 ELSE 1 END AS "nonUnique",
      am.amname AS "indexType", a.attname AS "columnName", k.position AS "seqInIndex",
      i.indnullsnotdistinct AS "nullsNotDistinct",
      i.indexprs IS NOT NULL OR i.indpred IS NOT NULL OR i.indnatts <> i.indnkeyatts
        OR NOT i.indisvalid AS unsupported
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
    JOIN pg_catalog.pg_am am ON am.oid = idx.relam
    CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(num, position)
    LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.num
    WHERE n.nspname = ? AND t.relname = ? AND NOT i.indisprimary
    ORDER BY idx.relname, k.position
  `, [schemaName, tableName]))
  const unsupportedIndex = indexRows.find(row => row.unsupported)
  if (unsupportedIndex) throw new Error(`Index '${unsupportedIndex.indexName}' of table "${tableName}" cannot be represented by a simple column-index snapshot; ${HAND_WRITTEN}.`)
  const unsupportedConstraint = constraints.find(row => row.contype === 'x' || (row.contype === 'f' && row.referenced_schema !== schemaName))
  if (unsupportedConstraint) throw new Error(`Constraint '${unsupportedConstraint.conname}' of table "${tableName}" cannot be represented by this table snapshot; ${HAND_WRITTEN}.`)

  const primaryKeyColumns = constraints.find(row => row.contype === 'p')?.columns || []
  const resolvedIdColumn = requireIdColumn(columns, idColumn, tableName)
  requirePrimaryKeyContainsId(primaryKeyColumns, resolvedIdColumn)
  const actions = { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' }
  // A table named in its schema names its parents in that schema too, as its declaration does.
  const foreignKeyRows = constraints.filter(row => row.contype === 'f').flatMap(row => row.columns.map((column, index) => ({
    constraintName: row.conname,
    columnName: column,
    referencedTableName: explicitSchema ? `${schemaName}.${row.referenced_table}` : row.referenced_table,
    referencedColumnName: row.referenced_columns[index],
    ordinalPosition: index + 1,
    updateRule: actions[row.confupdtype],
    deleteRule: actions[row.confdeltype]
  })))
  return {
    dialect: 'pg',
    schemaName,
    tableName,
    tableCollation: '',
    idColumn: resolvedIdColumn,
    primaryKeyColumns,
    hasWorkspaceIdColumn: columns.some(column => column.name === 'workspace_id'),
    hasUserIdColumn: columns.some(column => column.name === 'user_id'),
    columns,
    indexes: normalizeIndexes(indexRows),
    foreignKeys: normalizeForeignKeys(foreignKeyRows, [], tableName),
    checkConstraints: normalizeCheckConstraints(constraints.filter(row => row.contype === 'c').map(row => ({ name: row.conname, clause: row.clause })), tableName)
  }
}

/**
 * The columns of the named tables in the current schema, with one statement: each
 * existing table maps its column names to their datetime precision (null on SQLite).
 * @param {any} knex
 * @param {string[]} tableNames
 * @returns {Promise<Map<string, Map<string, number | null>>>}
 */
export async function listKnexTableColumns (knex, tableNames) {
  const client = knex.client.config.client
  let rows
  if (['sqlite3', 'better-sqlite3'].includes(client)) {
    rows = normalizeRows(await knex.raw(`select m.name as "table", p.name as "column", null as "precision"
      from sqlite_master m join pragma_table_info(m.name) p
      where m.type = 'table' and m.name in (${tableNames.map(() => '?').join(', ')})`, tableNames))
  } else if (['mysql', 'mysql2', 'pg', 'postgresql'].includes(client)) {
    rows = await knex('information_schema.columns')
      .select({ table: 'table_name', column: 'column_name', precision: 'datetime_precision' })
      .where('table_schema', knex.raw(['pg', 'postgresql'].includes(client) ? 'current_schema()' : 'database()'))
      .whereIn('table_name', tableNames)
  } else {
    throw new Error(`Unsupported knex client '${client}' for listKnexTableColumns`)
  }
  const tables = new Map()
  for (const { table, column, precision } of rows) {
    if (!tables.has(table)) tables.set(table, new Map())
    tables.get(table).set(column, precision === null || precision === undefined ? null : Number(precision))
  }
  return tables
}

export async function hasKnexTableIndex (knex, tableName, indexName) {
  const client = knex.client.config.client
  if (['sqlite3', 'better-sqlite3'].includes(client)) {
    const rows = normalizeRows(await knex.raw('PRAGMA index_list(??)', [tableName]))
    return rows.some(row => row.name === indexName)
  }
  if (['mysql', 'mysql2'].includes(client)) {
    return Boolean(await knex('information_schema.statistics').first('INDEX_NAME').where({
      TABLE_SCHEMA: knex.raw('DATABASE()'), TABLE_NAME: tableName, INDEX_NAME: indexName
    }))
  }
  if (['pg', 'postgresql'].includes(client)) {
    return Boolean(await knex('pg_indexes').first('indexname').where({
      schemaname: knex.raw('current_schema()'), tablename: tableName, indexname: indexName
    }))
  }
  throw new Error(`Unsupported knex client '${client}' for hasKnexTableIndex`)
}

/**
 * Index names of one table. On PostgreSQL an interrupted concurrent build leaves
 * an invalid index; `building` tells it from one another session is building.
 * @returns {Promise<Map<string, { valid: boolean, building: boolean }>>}
 */
export async function listKnexTableIndexes (knex, tableName) {
  const client = knex.client.config.client
  let rows
  if (['sqlite3', 'better-sqlite3'].includes(client)) {
    rows = normalizeRows(await knex.raw('PRAGMA index_list(??)', [tableName])).map(row => ({ name: row.name }))
  } else if (['mysql', 'mysql2'].includes(client)) {
    rows = (await knex('information_schema.statistics').distinct({ name: 'INDEX_NAME' })
      .where({ TABLE_SCHEMA: knex.raw('DATABASE()'), TABLE_NAME: tableName }))
  } else if (['pg', 'postgresql'].includes(client)) {
    rows = normalizeRows(await knex.raw(`
      select c.relname as name, i.indisvalid as valid,
        exists (select 1 from pg_stat_progress_create_index p where p.index_relid = i.indexrelid) as building
      from pg_index i
      join pg_class c on c.oid = i.indexrelid
      join pg_class t on t.oid = i.indrelid
      join pg_namespace n on n.oid = t.relnamespace
      where t.relname = ? and n.nspname = current_schema()`, [tableName]))
  } else {
    throw new Error(`Unsupported knex client '${client}' for listKnexTableIndexes`)
  }
  return new Map(rows.map(row => [row.name, { valid: row.valid !== false, building: row.building === true }]))
}

// The schema a Knex client's connections use, by the client's connection
// settings: the client and every transaction it opens share that object, each
// connection its pool opens connects to the database it names, and a new
// client (a test's own database) or a connection provider's refresh brings a
// new object, which reads the schema again.
const mysqlSchemas = new WeakMap()

/**
 * The schema a MySQL or MariaDB connection is using, from `database()`, a
 * statement that reads no table. A client whose connection settings name a
 * database reads it once and keeps it: its pooled connections stay on that
 * database (a `USE` on one is not supported). Without one it reads every time.
 * @param {any} knex
 * @returns {Promise<string>}
 */
export async function currentKnexMysqlSchema (knex) {
  const settings = knex?.client?.connectionSettings
  const kept = typeof settings?.database === 'string' && settings.database !== ''
  if (kept && mysqlSchemas.has(settings)) return mysqlSchemas.get(settings)
  const name = normalizeRows(await knex.raw('select database() as name'))[0]?.name
  if (kept && name) mysqlSchemas.set(settings, name)
  return name
}

/**
 * The indexes of a MySQL or MariaDB table that the optimizer may use, unique
 * or not (`unique`), the primary key included: each with its columns in key
 * order, the length of a column prefix (`prefix`, null for the whole column),
 * and whether the index keeps the column in ascending order (`ascending`: not a
 * descending key part, nor an index that keeps no order, such as FULLTEXT). A column list
 * ends before its first functional key part, which names no column. Invisible
 * (MySQL) and ignored (MariaDB) indexes are left out.
 * @param {any} knex
 * @param {string} schema
 * @param {string} tableName
 * @returns {Promise<Array<{ name: string, unique: boolean, columns: Array<{ name: string, prefix: number | null, ascending: boolean }> }>>}
 */
export async function listKnexMysqlIndexes (knex, schema, tableName) {
  const rows = normalizeRows(await knex.raw(`
    select * from information_schema.statistics
    where table_schema = ? and table_name = ?
    order by index_name, seq_in_index`, [schema, tableName]))
  const byIndex = new Map()
  const unique = new Set()
  for (const raw of rows) {
    const row = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key.toLowerCase(), value]))
    if (row.is_visible === 'NO' || row.ignored === 'YES') continue
    if (!byIndex.has(row.index_name)) byIndex.set(row.index_name, [])
    if (Number(row.non_unique) === 0) unique.add(row.index_name)
    byIndex.get(row.index_name).push(row.column_name == null
      ? null
      : { name: row.column_name, prefix: row.sub_part == null ? null : Number(row.sub_part), ascending: row.collation === 'A' })
  }
  return [...byIndex].map(([name, columns]) => ({ name, unique: unique.has(name), columns: columns.includes(null) ? columns.slice(0, columns.indexOf(null)) : columns }))
}

/**
 * The character columns among these columns of a MySQL or MariaDB table: each
 * maps to its length in characters and in bytes, and its collation. The bytes
 * are what a column takes of an InnoDB index key; any other column takes at
 * most 8 (a double, datetime(6) or bigint 8, a boolean 1).
 * @param {any} knex
 * @param {string} tableName
 * @param {string[]} columns
 * @returns {Promise<Map<string, { length: number, bytes: number, collation: string }>>}
 */
export async function readKnexMysqlCharacterColumns (knex, tableName, columns) {
  const rows = normalizeRows(await knex.raw(`
    select column_name, character_maximum_length, character_octet_length, collation_name from information_schema.columns
    where table_schema = database() and table_name = ? and column_name in (${columns.map(() => '?').join(', ')})
    and character_octet_length is not null`, [tableName, ...columns]))
  return new Map(rows.map(raw => {
    const row = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key.toLowerCase(), value]))
    return [row.column_name, { length: Number(row.character_maximum_length), bytes: Number(row.character_octet_length), collation: row.collation_name }]
  }))
}

/**
 * The column lists of a table's unique indexes and constraints, primary key
 * included, that guarantee uniqueness for every row: partial, expression and
 * invalid indexes are left out.
 * @param {any} knex
 * @param {string} tableName
 * @returns {Promise<string[][]>}
 */
export async function listKnexUniqueKeyColumns (knex, tableName) {
  const dialect = detectDialect(knex)
  if (dialect === 'sqlite') {
    const keys = []
    for (const index of normalizeRows(await knex.raw('PRAGMA index_list(??)', [tableName]))) {
      if (Number(index.unique) !== 1 || Number(index.partial) === 1) continue
      const columns = normalizeRows(await knex.raw('PRAGMA index_info(??)', [index.name]))
      if (columns.length && columns.every(column => column.name)) keys.push(columns.sort((a, b) => a.seqno - b.seqno).map(column => column.name))
    }
    // An INTEGER PRIMARY KEY is the rowid and has no index entry.
    const primary = normalizeRows(await knex.raw('PRAGMA table_info(??)', [tableName])).filter(column => Number(column.pk) > 0)
    if (primary.length) keys.push(primary.sort((a, b) => a.pk - b.pk).map(column => column.name))
    return keys
  }
  const rows = dialect === 'mysql2'
    ? normalizeRows(await knex.raw(`
      select index_name as indexName, column_name as columnName, seq_in_index as position
      from information_schema.statistics
      where table_schema = database() and table_name = ? and non_unique = 0
      order by index_name, seq_in_index`, [tableName]))
    : normalizeRows(await knex.raw(`
      select c.relname as "indexName", a.attname as "columnName", k.position
      from pg_index i
      join pg_class t on t.oid = i.indrelid
      join pg_namespace n on n.oid = t.relnamespace
      join pg_class c on c.oid = i.indexrelid
      cross join lateral unnest(i.indkey) with ordinality as k(num, position)
      left join pg_attribute a on a.attrelid = t.oid and a.attnum = k.num
      where t.relname = ? and n.nspname = current_schema() and i.indisunique and i.indisvalid
        and i.indimmediate and i.indpred is null and i.indexprs is null and k.position <= i.indnkeyatts
      order by c.relname, k.position`, [tableName]))
  const byIndex = new Map()
  for (const row of rows) {
    const name = row.indexName ?? row.INDEX_NAME
    if (!byIndex.has(name)) byIndex.set(name, [])
    byIndex.get(name).push(row.columnName ?? row.COLUMN_NAME ?? null)
  }
  // A functional index (MySQL) has no column name.
  return [...byIndex.values()].filter(columns => columns.every(Boolean))
}

// Column-only ALTER must not impose the resource snapshot's ID or index restrictions.
export async function introspectKnexColumnConstraints (knex, tableName) {
  requireKnexRaw(knex)
  const resolvedTableName = normalizeText(tableName)
  if (!resolvedTableName) throw new TypeError('Column introspection requires tableName.')
  const dialect = detectDialect(knex)
  if (dialect === 'sqlite') {
    const { columns, parsedConstraints } = await introspectSqliteColumns(knex, resolvedTableName)
    return { columns, checkConstraints: normalizeCheckConstraints(parsedConstraints.checkConstraints, resolvedTableName) }
  }
  if (dialect === 'pg') {
    const parts = resolvedTableName.split('.')
    if (parts.length > 2 || parts.some(part => !part)) throw new Error('Expected a table name or schema.table for column introspection.')
    const { columns, constraints } = await introspectPostgresColumns(knex, parts.at(-1), parts.length === 2 ? parts[0] : undefined)
    return {
      columns,
      checkConstraints: normalizeCheckConstraints(constraints.filter(row => row.contype === 'c').map(row => ({ name: row.conname, clause: row.clause })), resolvedTableName)
    }
  }
  throw new Error('Column check introspection is not required for native MySQL enum alterations.')
}

export async function introspectKnexTableSnapshot (knex, { tableName = '', idColumn = 'id' } = {}) {
  requireKnexRaw(knex)
  const dialect = detectDialect(knex)
  const { tableName: resolvedTableName, schemaName } = requireTableName(tableName, dialect)

  if (dialect === 'sqlite') {
    return introspectSqliteTableSnapshot(knex, {
      tableName: resolvedTableName,
      idColumn
    })
  }

  if (dialect === 'mysql2') {
    return introspectMysqlTableSnapshot(knex, {
      tableName: resolvedTableName,
      idColumn
    })
  }
  if (dialect === 'pg') {
    return introspectPostgresTableSnapshot(knex, { tableName: resolvedTableName, schemaName, idColumn })
  }

  throw new Error(`Unsupported dialect "${dialect}" for introspectKnexTableSnapshot.`)
}

/**
 * The indexes of one table with their key columns in order. A column list ends
 * before the first key part that is not a whole column (an expression, or a
 * MySQL prefix). `valid` is false for an index the planner cannot use for every
 * row: a partial one, or an invalid or still-building PostgreSQL one.
 * @param {any} knex
 * @param {string} tableName
 * @returns {Promise<Array<{ name: string, valid: boolean, columns: string[] }>>}
 */
export async function listKnexIndexKeyColumns (knex, tableName) {
  const dialect = detectDialect(knex)
  const untilGap = columns => columns.includes(null) ? columns.slice(0, columns.indexOf(null)) : columns
  if (dialect === 'sqlite') {
    const indexes = []
    for (const index of normalizeRows(await knex.raw('PRAGMA index_list(??)', [tableName]))) {
      const columns = normalizeRows(await knex.raw('PRAGMA index_info(??)', [index.name])).sort((a, b) => a.seqno - b.seqno)
      indexes.push({ name: index.name, valid: Number(index.partial) !== 1, columns: untilGap(columns.map(column => column.name ?? null)) })
    }
    return indexes
  }
  if (dialect === 'mysql2') {
    const indexes = await listKnexMysqlIndexes(knex, await currentKnexMysqlSchema(knex), tableName)
    return indexes.map(({ name, columns }) => ({
      name, valid: true, columns: untilGap(columns.map(column => column.prefix === null ? column.name : null))
    }))
  }
  const rows = normalizeRows(await knex.raw(`
    select x.indexname as "indexName", i.indisvalid and i.indpred is null as valid, a.attname as "columnName"
    from pg_indexes x
    join pg_namespace n on n.nspname = x.schemaname
    join pg_class c on c.relname = x.indexname and c.relnamespace = n.oid
    join pg_index i on i.indexrelid = c.oid
    cross join lateral unnest(i.indkey) with ordinality as k(num, position)
    left join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.num
    where x.schemaname = current_schema() and x.tablename = ? and k.position <= i.indnkeyatts
    order by x.indexname, k.position`, [tableName]))
  const byIndex = new Map()
  for (const row of rows) {
    if (!byIndex.has(row.indexName)) byIndex.set(row.indexName, { name: row.indexName, valid: row.valid === true, columns: [] })
    byIndex.get(row.indexName).columns.push(row.columnName ?? null)
  }
  return [...byIndex.values()].map(index => ({ ...index, columns: untilGap(index.columns) }))
}

const BYTEWISE_COLLATIONS = new Set(['C', 'POSIX', 'ucs_basic'])

/**
 * The collation a text column compares with, and whether it orders by bytes (code
 * points), the order a binary comparison gives: PostgreSQL `C`, `POSIX`,
 * `ucs_basic` or the builtin provider, given on the column or as the database
 * default; MySQL and MariaDB `*_bin` collations and binary types. An index on such a
 * column serves a plain comparison and sort in that order. Resolves null when the
 * column is not found. SQLite is not read: its default collation is BINARY.
 * @param {any} knex
 * @param {string} tableName
 * @param {string} columnName
 * @returns {Promise<{ collation: string, bytewise: boolean } | null>}
 */
export async function readKnexColumnCollation (knex, tableName, columnName) {
  const dialect = detectDialect(knex)
  if (dialect === 'sqlite') throw new Error('readKnexColumnCollation reads PostgreSQL, MySQL and MariaDB columns')
  if (dialect === 'mysql2') {
    const raw = normalizeRows(await knex.raw(`
      select collation_name, data_type from information_schema.columns
      where table_schema = database() and table_name = ? and column_name = ?`, [tableName, columnName]))[0]
    if (!raw) return null
    const row = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key.toLowerCase(), value]))
    const collation = row.collation_name ?? 'binary'
    const binaryType = row.collation_name == null && /binary|blob/i.test(String(row.data_type))
    return { collation, bytewise: binaryType || collation === 'binary' || /_bin$/i.test(collation) }
  }
  // datlocprovider exists from PostgreSQL 15; earlier servers use libc only.
  const row = normalizeRows(await knex.raw(`
    select co.collname as collation, co.collprovider as provider, d.datcollate as "databaseCollation",
      to_jsonb(d) ->> 'datlocprovider' as "databaseProvider"
    from pg_catalog.pg_attribute a
    join pg_catalog.pg_class c on c.oid = a.attrelid
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    join pg_catalog.pg_database d on d.datname = current_database()
    left join pg_catalog.pg_collation co on co.oid = a.attcollation
    where n.nspname = current_schema() and c.relname = ? and a.attname = ? and not a.attisdropped`, [tableName, columnName]))[0]
  if (!row) return null
  if (row.collation && row.collation !== 'default') {
    return { collation: row.collation, bytewise: row.provider === 'b' || BYTEWISE_COLLATIONS.has(row.collation) }
  }
  const provider = row.databaseProvider ?? 'c'
  return {
    collation: `default (${row.databaseCollation})`,
    bytewise: provider === 'b' || (provider === 'c' && BYTEWISE_COLLATIONS.has(row.databaseCollation))
  }
}
