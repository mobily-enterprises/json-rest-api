import { RestApiUniqueViolationError, RestApiWriteError } from '../../../../lib/rest-api-errors.js'
import { causeChain } from '../../../../lib/error-context.js'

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
 * `error` as a RestApiUniqueViolationError for `field`, kept inside a write error when it was one.
 * @param {any} error
 * @param {{ resourceType: string, resourceId?: unknown, field?: string, value?: unknown }} violation
 */
export function asUniqueViolationError (error, violation) {
  const refusal = new RestApiUniqueViolationError(violation)
  if (!(error instanceof RestApiWriteError)) return refusal
  return new RestApiWriteError(refusal.message, { cause: refusal, transactionOutcome: error.transactionOutcome })
}

const SQLITE_UNIQUE = /UNIQUE constraint failed: ([^,]+)$/
const PG_KEY = /^Key \((?:"((?:[^"]|"")+)"|([^",()\s]+))\)=\(/
const MYSQL_KEY = /for key '(?:[^']*\.)?([^'.]+)'$/

/**
 * The declared `unique: true` field of a table resource whose one-column index a
 * driver's duplicate-key error reports, or undefined for any other error or index.
 * PostgreSQL and SQLite name the column; MySQL and MariaDB name the index, which
 * createKnexTable and the generated migrations call `uq_<table>_<column>`.
 * @param {any} error
 * @param {{ schemaStructure?: Record<string, any> }} schemaInfo
 * @param {{ getTableName: () => string, translateColumn: (field: string) => string }} adapter
 */
export function violatedUniqueField (error, schemaInfo, adapter) {
  const fieldsByColumn = new Map()
  for (const [field, definition] of Object.entries(schemaInfo.schemaStructure || {})) {
    if (definition?.unique === true && !definition.virtual) fieldsByColumn.set(adapter.translateColumn(field), field)
  }
  if (!fieldsByColumn.size) return undefined
  const table = adapter.getTableName()
  const relation = table.split('.').pop()
  for (const current of causeChain(error)) {
    const text = String(current.message ?? '')
    let column
    if (current.code === '23505' && current.table === relation) {
      const match = PG_KEY.exec(String(current.detail ?? ''))
      column = match && (match[1]?.replaceAll('""', '"') ?? match[2])
    } else if (current.errno === 1062 || current.errno === 1586) {
      const key = MYSQL_KEY.exec(text)?.[1]
      column = [...fieldsByColumn.keys()].find(candidate => key === `uq_${table}_${candidate}`)
    } else if (String(current.code ?? '').startsWith('SQLITE_CONSTRAINT')) {
      const qualified = SQLITE_UNIQUE.exec(text)?.[1]
      if (qualified?.startsWith(`${relation}.`)) column = qualified.slice(relation.length + 1)
    }
    if (column && fieldsByColumn.has(column)) return fieldsByColumn.get(column)
  }
  return undefined
}
