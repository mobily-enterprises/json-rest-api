import { RestApiReferencedError, RestApiResourceError } from '../../../../lib/rest-api-errors.js'
import { causeChain, isRestApiError } from '../../../../lib/error-context.js'

// NO ACTION: "is still referenced from table"; RESTRICT: "is referenced from table".
const PG_REFERENCED = /is (?:still )?referenced from table "((?:[^"]|"")+)"/
const PG_MISSING = /^Key \("?([^")]+)"?\)=\((.*)\) is not present in table "((?:[^"]|"")+)"/
const MYSQL_NAME = '`((?:[^`]|``)+)`'
// (`db`.`child`, CONSTRAINT `name` FOREIGN KEY (`column`) REFERENCES `parent` (`id`))
const MYSQL_FOREIGN_KEY = new RegExp(`a foreign key constraint fails \\((?:${MYSQL_NAME}\\.)?${MYSQL_NAME}, CONSTRAINT ${MYSQL_NAME} FOREIGN KEY \\(${MYSQL_NAME}\\) REFERENCES (?:${MYSQL_NAME}\\.)?${MYSQL_NAME}`)
const MYSQL_REFERENCED_ERRNOS = new Set([1217, 1451])
const MYSQL_MISSING_ERRNOS = new Set([1216, 1452])

const unquote = (name, quote) => name?.replaceAll(quote + quote, quote)

/**
 * The foreign key refusal a driver error reports, or undefined for any other
 * error. `referenced`: a row other rows still reference (`table`, the
 * referencing one, when the database names it); `missing`: a link to a row
 * that does not exist (`column` of the linking table, `value`, the referenced
 * `table`, as far as the database names them); `unknown`: a SQLite insert or
 * update, whose refusal names neither.
 * @param {any} error
 * @returns {{ kind: 'referenced' | 'missing' | 'unknown', table?: string, column?: string, value?: string } | undefined}
 */
export function violatedForeignKey (error) {
  try {
    return foreignKeyOf(error)
  } catch { return undefined } // A thrown value may be anything, getters that throw included.
}

/** @param {any} error */
function foreignKeyOf (error) {
  for (const current of causeChain(error)) {
    if (!current || typeof current !== 'object') break
    // A write error copies its cause's code, not the details that name the key.
    if (isRestApiError(current)) continue
    // 23503 foreign_key_violation; 23001 restrict_violation, an ON DELETE RESTRICT key's.
    if (current.code === '23503' || current.code === '23001') {
      const detail = String(current.detail ?? '')
      const referenced = PG_REFERENCED.exec(detail)
      if (referenced) return { kind: 'referenced', table: unquote(referenced[1], '"') }
      const missing = PG_MISSING.exec(detail)
      // A key of several columns names no one link.
      if (missing) return { kind: 'missing', ...(missing[1].includes(',') ? {} : { column: missing[1], value: missing[2] }), table: unquote(missing[3], '"') }
      return { kind: 'unknown' }
    }
    const referenced = MYSQL_REFERENCED_ERRNOS.has(current.errno)
    if (referenced || MYSQL_MISSING_ERRNOS.has(current.errno)) {
      const match = MYSQL_FOREIGN_KEY.exec(String(current.sqlMessage ?? current.message ?? ''))
      if (referenced) return { kind: 'referenced', ...(match ? { table: unquote(match[2], '`') } : {}) }
      return { kind: 'missing', ...(match ? { column: unquote(match[4], '`'), table: unquote(match[6], '`') } : {}) }
    }
    // SQLite names no key. A RESTRICT key's refusal comes as a trigger's, which
    // only removing or rekeying a referenced row fires; a NO ACTION key's names
    // its statement, which Knex puts first in the message: a DELETE removed one.
    const message = String(current.message ?? '')
    if (current.code === 'SQLITE_CONSTRAINT_TRIGGER' && /FOREIGN KEY constraint failed/.test(message)) return { kind: 'referenced' }
    if (current.code === 'SQLITE_CONSTRAINT_FOREIGNKEY') return { kind: /^\s*delete\b/i.test(message) ? 'referenced' : 'unknown' }
  }
  return undefined
}

/**
 * The refusal of a foreign key violation: a delete of a record others still
 * reference fails with RestApiReferencedError naming the referencing resource
 * where the database names its table; a write that links a record that does
 * not exist fails as the link check does (not_found, naming the target type
 * and id as far as they are known; its details name the relationship and it
 * points at the linkage, in a many-row write only when the row is known).
 * @param {ReturnType<typeof violatedForeignKey> & {}} violation
 * @param {{ resourceType: string, resourceId?: unknown, deletes: boolean, batch?: boolean, resourceOfTable: (table: string | undefined) => string | undefined, link: (column: string | undefined, value: unknown) => { type: string, id?: unknown, relationship?: string, index?: number } | undefined }} write
 */
export function foreignKeyRefusal (violation, { resourceType, resourceId, deletes, batch = false, resourceOfTable, link }) {
  const kind = violation.kind === 'unknown' ? (deletes ? 'referenced' : 'missing') : violation.kind
  if (kind === 'referenced') {
    return new RestApiReferencedError({ resourceType, resourceId: resourceId ?? undefined, referencedBy: resourceOfTable(violation.table) })
  }
  const linked = link(violation.column, violation.value ?? undefined)
  const type = linked?.type ?? resourceOfTable(violation.table)
  const id = violation.value ?? linked?.id
  const relationship = linked?.relationship
  const message = type === undefined
    ? 'Cannot create relationship to a non-existent record'
    : `Cannot create relationship to non-existent ${type}${id === undefined || id === null ? '' : ` with id ${id}`}`
  const row = batch ? (linked?.index === undefined ? undefined : `data.${linked.index}`) : 'data'
  return new RestApiResourceError(message, {
    subtype: 'not_found',
    resourceType: type,
    resourceId: id ?? undefined,
    relationship,
    index: batch ? linked?.index : undefined,
    path: relationship === undefined || row === undefined ? undefined : `${row}.relationships.${relationship}.data`
  })
}
