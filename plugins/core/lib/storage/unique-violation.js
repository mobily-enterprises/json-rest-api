import { RestApiUniqueViolationError, RestApiWriteError } from '../../../../lib/rest-api-errors.js'
import { causeChain } from '../../../../lib/error-context.js'

/**
 * A MySQL or MariaDB duplicate-key error (ER_DUP_ENTRY, ER_DUP_ENTRY_WITH_KEY_NAME):
 * the statement that met it is undone, and the transaction goes on.
 * @param {any} error
 */
export const isDuplicateKeyError = error => error?.errno === 1062 || error?.errno === 1586

/**
 * Whether a write's input records name `field` (`named`), and the value its
 * one record that names it gave (`value`), otherwise null.
 * @param {any} params
 * @param {string | undefined} field
 */
export function givenUniqueValue (params, field) {
  const input = params?.document?.data ?? params?.data
  const given = (Array.isArray(input) ? input : input ? [input] : [])
    .map(entry => entry?.attributes ?? entry)
    .filter(attributes => attributes && typeof attributes === 'object' && field !== undefined && Object.hasOwn(attributes, field))
  return { named: given.length > 0, value: given.length === 1 ? given[0][field] : null }
}

/**
 * `error` as a RestApiUniqueViolationError for `field` (or the `fields` of a key of
 * several), kept inside a write error when it was one.
 * @param {any} error
 * @param {{ resourceType: string, resourceId?: unknown, field?: string, fields?: string[], value?: unknown }} violation
 */
export function asUniqueViolationError (error, violation) {
  const refusal = new RestApiUniqueViolationError(violation)
  if (!(error instanceof RestApiWriteError)) return refusal
  return new RestApiWriteError(refusal.message, { cause: refusal, transactionOutcome: error.transactionOutcome })
}

const SQLITE_UNIQUE = /UNIQUE constraint failed: (.+)$/
const PG_KEY = /^Key \((.+?)\)=\(/
const PG_COLUMN = /^(?:"((?:[^"]|"")+)"|([^",()\s]+))$/
const MYSQL_KEY = /for key '(?:[^']*\.)?([^'.]+)'$/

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

/**
 * The fields of the declared unique key of a table resource that a driver's
 * duplicate-key error reports, or undefined for any other error or index.
 * PostgreSQL and SQLite name the columns; MySQL and MariaDB name the index.
 * @param {any} error
 * @param {{ schemaStructure?: Record<string, any>, indexes?: any[] }} schemaInfo
 * @param {{ getTableName: () => string, translateColumn: (field: string) => string }} adapter
 * @returns {string[] | undefined}
 */
export function violatedUniqueKey (error, schemaInfo, adapter) {
  const keys = declaredUniqueKeys(schemaInfo, adapter)
  if (!keys.length) return undefined
  const relation = adapter.getTableName().split('.').pop()
  for (const current of causeChain(error)) {
    const text = String(current.message ?? '')
    let key
    if (current.code === '23505' && current.table === relation) {
      const columns = pgColumns(PG_KEY.exec(String(current.detail ?? ''))?.[1] ?? '')
      key = columns && keys.find(candidate => sameColumns(candidate.columns, columns))
    } else if (isDuplicateKeyError(current)) {
      const name = MYSQL_KEY.exec(text)?.[1]
      key = keys.find(candidate => candidate.name === name)
    } else if (String(current.code ?? '').startsWith('SQLITE_CONSTRAINT')) {
      const qualified = SQLITE_UNIQUE.exec(text)?.[1]?.split(', ')
      const columns = qualified?.every(column => column.startsWith(`${relation}.`)) ? qualified.map(column => column.slice(relation.length + 1)) : null
      key = columns && keys.find(candidate => sameColumns(candidate.columns, columns))
    }
    if (key) return key.fields
  }
  return undefined
}
