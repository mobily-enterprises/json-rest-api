import { RestApiUniqueViolationError } from '../../../../lib/rest-api-errors.js'
import { causeChain, keepWriteOutcome } from '../../../../lib/error-context.js'

/**
 * A MySQL or MariaDB duplicate-key error (ER_DUP_ENTRY, ER_DUP_ENTRY_WITH_KEY_NAME):
 * the statement that met it is undone, and the transaction goes on.
 * @param {any} error
 */
export const isDuplicateKeyError = error => error?.errno === 1062 || error?.errno === 1586

const ABSENT = Symbol('absent')

// The value one input record gives `field`: an id beside the attributes in a
// document (among them in plain input), an attribute, or a belongs-to field's
// linkage, which a document sends under its relationship and plain input by
// the relationship's name. ABSENT when the record does not name it.
const givenValue = (entry, field, definition) => {
  if (!entry || typeof entry !== 'object' || field === undefined) return ABSENT
  if (field === 'id') return Object.hasOwn(entry, 'id') ? entry.id : ABSENT
  const attributes = entry.attributes && typeof entry.attributes === 'object' ? entry.attributes : entry
  if (Object.hasOwn(attributes, field)) return attributes[field]
  const relationship = definition?.belongsTo ? definition.as : undefined
  if (relationship === undefined) return ABSENT
  const linkage = entry.relationships?.[relationship]
  if (linkage && typeof linkage === 'object' && Object.hasOwn(linkage, 'data')) return linkage.data?.id ?? null
  if (Object.hasOwn(entry, relationship)) {
    const link = entry[relationship]
    return link && typeof link === 'object' ? link.id ?? null : link
  }
  return ABSENT
}

/**
 * The values a write's input records give `field`, each with its record's
 * position in the input (0 for a single record).
 * @param {any} params
 * @param {string | undefined} field
 * @param {Record<string, any>} [schemaStructure]
 * @returns {Array<{ index: number, value: unknown }>}
 */
export function givenValues (params, field, schemaStructure = {}) {
  const input = params?.document?.data ?? params?.data
  const rows = Array.isArray(input) ? input : input ? [input] : []
  const given = []
  rows.forEach((entry, index) => {
    const value = givenValue(entry, field, field === undefined ? undefined : schemaStructure[field])
    if (value !== ABSENT) given.push({ index, value })
  })
  return given
}

/**
 * Whether a write's input records name `field` (`named`), the value its one
 * record that names it gave (`value`, otherwise null) and, in a many-row
 * write, that record's row (`index`).
 * @param {any} params
 * @param {string | undefined} field
 * @param {Record<string, any>} [schemaStructure]
 * @returns {{ named: boolean, value: unknown, index?: number }}
 */
export function givenUniqueValue (params, field, schemaStructure = {}) {
  const input = params?.document?.data ?? params?.data
  const given = givenValues(params, field, schemaStructure)
  if (!given.length && field === 'id' && params?.id !== undefined) return { named: true, value: params.id }
  const one = given.length === 1 ? given[0] : undefined
  return { named: given.length > 0, value: one ? one.value : null, ...(Array.isArray(input) && one ? { index: one.index } : {}) }
}

/**
 * Where a refusal of a write's unique key points: its fields, less the
 * ownership fields the library fills itself when others remain; the
 * relationship each belongs-to field among them is sent as; and the request
 * member, as a dotted path. A single write points at the one field; a
 * many-row write only at a known row (`index`), at its field or, for a key of
 * several fields, at the row. An unknown row, or an unknown field, has no path.
 * @param {{ fields: string[], schemaInfo?: { schemaStructure?: Record<string, any>, ownershipFields?: string[] }, batch: boolean, index?: number }} key
 * @returns {{ field?: string, fields?: string[], relationships: Record<string, string>, index?: number, path?: string }}
 */
export function locateUniqueViolation ({ fields, schemaInfo = {}, batch, index }) {
  const structure = schemaInfo.schemaStructure || {}
  const owners = new Set(schemaInfo.ownershipFields || [])
  const sent = fields.filter(field => !owners.has(field))
  const key = fields.length > 1 && sent.length ? sent : fields
  const relationships = Object.fromEntries(key.flatMap(field => {
    const definition = structure[field]
    return definition?.belongsTo && typeof definition.as === 'string' ? [[field, definition.as]] : []
  }))
  const row = batch ? (index === undefined ? undefined : `data.${index}`) : 'data'
  const field = key.length === 1 ? key[0] : undefined
  const member = field === undefined
    ? (batch && key.length > 1 ? '' : undefined)
    : field === 'id' ? '.id' : Object.hasOwn(relationships, field) ? `.relationships.${relationships[field]}.data` : `.attributes.${field}`
  const path = row === undefined || member === undefined ? undefined : `${row}${member}`
  return {
    ...(key.length > 1 ? { fields: key } : { field }),
    relationships,
    ...(batch && index !== undefined ? { index } : {}),
    ...(path === undefined ? {} : { path })
  }
}

/**
 * The refusal options of a write's clash on the unique key of `fields`: where
 * it points (see locateUniqueViolation) and, for a key of one field, the
 * value the write gave it.
 * @param {any} params
 * @param {string[]} fields
 * @param {{ resourceType: string, schemaInfo?: { schemaStructure?: Record<string, any>, ownershipFields?: string[] } }} write
 */
export function uniqueViolationOf (params, fields, { resourceType, schemaInfo = {} }) {
  const input = params?.document?.data ?? params?.data
  const batch = Array.isArray(input)
  const key = locateUniqueViolation({ fields, schemaInfo, batch })
  const keyFields = key.fields ?? (key.field === undefined ? [] : [key.field])
  // The row of a many-row write: the one row that names the key's fields.
  const rows = new Set(keyFields.flatMap(field => {
    const given = givenUniqueValue(params, field, schemaInfo.schemaStructure)
    return given.index === undefined ? (given.named ? [-1] : []) : [given.index]
  }))
  const index = batch && rows.size === 1 && !rows.has(-1) ? [...rows][0] : undefined
  const located = batch ? locateUniqueViolation({ fields, schemaInfo, batch, index }) : key
  return {
    resourceType,
    resourceId: params?.id,
    ...located,
    ...(located.field === undefined ? {} : { value: givenUniqueValue(params, located.field, schemaInfo.schemaStructure).value })
  }
}

/**
 * `error` as a RestApiUniqueViolationError for `field` (or the `fields` of a key of
 * several), kept inside a write error when it was one.
 * @param {any} error
 * @param {{ resourceType: string, resourceId?: unknown, field?: string, fields?: string[], value?: unknown }} violation
 */
export function asUniqueViolationError (error, violation) {
  return keepWriteOutcome(error, new RestApiUniqueViolationError(violation))
}

const SQLITE_UNIQUE = /UNIQUE constraint failed: (.+)$/
const PG_KEY = /^Key \((.+?)\)=\(/
const PG_COLUMN = /^(?:"((?:[^"]|"")+)"|([^",()\s]+))$/
const MYSQL_KEY = /for key '(?:([^']*)\.)?([^'.]+)'$/

const sameColumns = (left, right) => left.length === right.length && left.every(column => right.includes(column))

// PostgreSQL lists a key's columns as `a, "B c"`, quoting the names it must.
const pgColumns = list => {
  const columns = []
  for (const part of list.split(', ')) {
    const match = PG_COLUMN.exec(part)
    if (!match) return null
    columns.push(match[1]?.replaceAll('""', '"') ?? match[2])
  }
  return columns
}

/**
 * The unique keys a table resource declares: each `unique: true` field, as the
 * one-column index `uq_<table>_<column>`, and each `unique: true` entry of its
 * `indexes`, named as createKnexTable and the generated migrations name it.
 * @param {{ schemaStructure?: Record<string, any>, indexes?: any[] }} schemaInfo
 * @param {{ getTableName: () => string, translateColumn: (field: string) => string }} adapter
 */
function declaredUniqueKeys (schemaInfo, adapter) {
  const structure = schemaInfo.schemaStructure || {}
  const table = adapter.getTableName()
  const fieldsByColumn = new Map()
  for (const [field, definition] of Object.entries(structure)) {
    if (!definition?.virtual) fieldsByColumn.set(adapter.translateColumn(field), field)
  }
  const keys = []
  for (const [field, definition] of Object.entries(structure)) {
    if (definition?.unique !== true || definition.virtual) continue
    const column = adapter.translateColumn(field)
    keys.push({ name: `uq_${table}_${column}`, columns: [column], fields: [field] })
  }
  for (const index of schemaInfo.indexes || []) {
    if (index?.unique !== true || !Array.isArray(index.columns) || !index.columns.length) continue
    // An index names fields or columns, as createKnexTable takes them.
    const columns = index.columns.map(name => Object.hasOwn(structure, name) ? adapter.translateColumn(name) : name)
    const fields = columns.map(column => fieldsByColumn.get(column) ?? column)
    keys.push({ name: index.name || `uq_${table}_${columns.join('_')}`, columns, fields })
  }
  return keys
}

// The table a MySQL or MariaDB statement writes: MariaDB's duplicate-key
// message names only the index, so the statement says whose it is.
const MYSQL_WRITE_TARGET = /^\s*(?:insert(?:\s+ignore)?\s+into|replace\s+into|update(?:\s+ignore)?)\s+(?:`(?:[^`]|``)+`\.)?`((?:[^`]|``)+)`/i

/**
 * The fields of the unique key of a table resource that a driver's
 * duplicate-key error reports: a declared key's fields, `['id']` for its
 * primary key, and `[]` for another unique index of its table (one the schema
 * does not declare, or a declared one created under another name). Undefined
 * for any other error, and for a clash in another table.
 * PostgreSQL and SQLite name the columns; MySQL and MariaDB name the index.
 * @param {any} error
 * @param {{ schemaStructure?: Record<string, any>, indexes?: any[] }} schemaInfo
 * @param {{ getTableName: () => string, getIdColumn: () => string, translateColumn: (field: string) => string }} adapter
 * @returns {string[] | undefined}
 */
export function violatedUniqueKey (error, schemaInfo, adapter) {
  const keys = declaredUniqueKeys(schemaInfo, adapter)
  const relation = adapter.getTableName().split('.').pop()
  const idColumn = adapter.getIdColumn()
  const byColumns = columns => columns && (sameColumns(columns, [idColumn])
    ? ['id']
    : keys.find(candidate => sameColumns(candidate.columns, columns))?.fields ?? [])
  for (const current of causeChain(error)) {
    if (!current || typeof current !== 'object') break
    const text = String(current.message ?? '')
    if (current.code === '23505' && current.table === relation) {
      return byColumns(pgColumns(PG_KEY.exec(String(current.detail ?? ''))?.[1] ?? '')) ?? []
    } else if (isDuplicateKeyError(current)) {
      const [, table, name] = MYSQL_KEY.exec(text) ?? []
      const target = table ?? MYSQL_WRITE_TARGET.exec(String(current.sql ?? text))?.[1]?.replaceAll('``', '`')
      if (target !== relation) continue
      if (name === 'PRIMARY') return ['id']
      return keys.find(candidate => candidate.name === name)?.fields ?? []
    } else if (/^SQLITE_CONSTRAINT_(?:UNIQUE|PRIMARYKEY)$/.test(String(current.code ?? ''))) {
      const qualified = SQLITE_UNIQUE.exec(text)?.[1]?.split(', ')
      if (!qualified?.every(column => column.startsWith(`${relation}.`))) continue
      return byColumns(qualified.map(column => column.slice(relation.length + 1)))
    }
  }
  return undefined
}
