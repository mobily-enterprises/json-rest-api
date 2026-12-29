// @ts-check
import { isOpenManagedTransaction, onTransactionFinished } from '../../../../lib/error-context.js'
import { databaseFamily } from './database-capabilities.js'

// A write checks each row it links to, and a read each to-one link it answers,
// with a scoped read of the rows' ids. One transaction often checks the same row
// many times: a setup writing many rows that each name the same user, or a row
// it has just checked and linked again. Inside a transaction from
// api.transaction, a check is answered from the transaction's own earlier
// check of the same row when nothing it sent since could have changed the
// answer, so each row is read once per transaction instead of once per write.
//
// A check is remembered under its statement: the table, the scope the context
// gave it (ownership, row policy, any filter hook) and their bound values, as
// SQL with the id list left out. Two checks share an answer only when they would
// send the same statement for the row, so another workspace, user or policy
// outcome never reads another's answer; the hooks still run for every check, as
// before. Only rows found are remembered; a row not found is read again.
//
// A remembered row also keeps the lock its read took: a later check needing the
// same or a weaker lock reuses it, a stronger one reads again. A locked answer
// also answers a later plain read of the row, as of the moment it was locked.
// An answer holds for the rest of the transaction as of its first check: under
// REPEATABLE READ the database would answer the same from the transaction's
// snapshot or locks; under READ COMMITTED a later read could see another
// transaction's commit, and the remembered answer does not.
//
// The memo watches every statement the transaction sends, the library's and any
// sent on it by hand:
// - a SELECT changes nothing, unless it changes session state a PostgreSQL row
//   security policy or a policy's SQL may read: a set_config call, or a MySQL
//   or MariaDB user variable assigned with := or INTO @;
// - an INSERT or UPDATE of a table forgets every check whose statement names that
//   table, its policy's subqueries included, except a check of one partition of a
//   table shared by several resources (AnyAPI's any_records, partitioned by its
//   resource column) that names the table only for its own rows, when the
//   statement plainly writes rows of other partitions alone: every inserted row's
//   value, or a top-level AND of the UPDATE's WHERE, binds the column to another
//   value (see partitionValues);
// - an UPDATE that sets a column any remembered check names (an ownership column
//   such as workspace_id, an id) forgets everything, since another table's
//   foreign key may cascade it, unless the only such checks are of a partition
//   the UPDATE's rows are outside of, which read no other table;
// - a SAVEPOINT, or its RELEASE, changes nothing: it changes no row, and the
//   locks taken inside a released savepoint stay with the transaction;
// - a DELETE (whose foreign key actions reach other tables), an upsert, a
//   rollback to a savepoint (which undoes rows and locks checked since),
//   several statements sent as one, a SET or RESET, any statement calling
//   set_config or assigning a user variable, and any other statement forget
//   everything.
// It cannot see what the database does by itself: a trigger's writes, a cascade
// from a key column no remembered check names, a policy that reads a table only
// through a view or a function, or session state a function or procedure the
// statement calls changes.
//
// The memo belongs to the transaction object and ends with it: never shared
// with another transaction, and none outside a transaction.

/** Lock strengths, weakest first: a row held at one strength answers a check needing it or less. */
export const LOCK_STRENGTH = Object.freeze({ none: 0, keyShare: 1, share: 2, update: 3 })

// The most rows one transaction remembers; past it, checks still read.
const MAX_REMEMBERED_ROWS = 10000

/**
 * @typedef {{ table: string, column: string, value: unknown }} Partition
 * @typedef {{ key: string, words: Set<string>, partition?: Partition }} CheckScope
 * @typedef {{ words: Set<string>, rows: Map<string, number>, partition?: Partition }} RememberedCheck
 * @typedef {{
 *   scopeOf: (query: any, idPredicate: unknown, idColumn: string, partition?: Partition) => CheckScope | undefined,
 *   known: (scope: CheckScope, ids: Iterable<string>, strength: number) => Set<string>,
 *   started: () => number,
 *   remember: (scope: CheckScope, ids: Iterable<string>, strength: number, started: number) => void
 * }} TransactionChecks
 */

/** @type {WeakMap<object, TransactionChecks>} */
const memos = new WeakMap()

/**
 * The lock strength a check read with `lock` takes, as lockTargetRows takes it.
 * @param {{ exclusive?: boolean, keyShare?: boolean } | undefined} lock
 * @param {import('knex').Knex} db
 */
export function lockStrength (lock, db) {
  if (!lock) return LOCK_STRENGTH.none
  if (lock.exclusive) return LOCK_STRENGTH.update
  return lock.keyShare && databaseFamily(db) === 'pg' ? LOCK_STRENGTH.keyShare : LOCK_STRENGTH.share
}

/**
 * The checks `db` remembers when it is an open transaction from api.transaction;
 * undefined otherwise.
 * @param {unknown} db
 * @returns {TransactionChecks | undefined}
 */
export function transactionChecks (db) {
  if (!db || !isOpenManagedTransaction(db)) return undefined
  const transaction = /** @type {import('knex').Knex.Transaction} */ (db)
  let memo = memos.get(transaction)
  if (!memo) {
    memo = createTransactionChecks(transaction)
    memos.set(transaction, memo)
  }
  return memo
}

/** @param {import('knex').Knex.Transaction} transaction @returns {TransactionChecks} */
function createTransactionChecks (transaction) {
  /** @type {Map<string, RememberedCheck>} */
  const checks = new Map()
  let rows = 0
  let writes = 0
  const forgetAll = () => {
    checks.clear()
    rows = 0
  }
  /** @param {(check: RememberedCheck) => boolean} matches */
  const forget = matches => {
    for (const [key, check] of checks) {
      if (!matches(check)) continue
      rows -= check.rows.size
      checks.delete(key)
    }
  }
  /** @param {{ sql?: unknown, bindings?: unknown }} query */
  const onQuery = ({ sql, bindings }) => {
    const text = String(sql ?? '')
    const statement = classifyStatement(text)
    if (statement.reads) return
    writes += 1
    if (statement.table === undefined) return forgetAll()
    const table = statement.table
    /** @type {Map<string, Set<unknown> | undefined>} */
    const written = new Map()
    // A check of one partition of the table, which reads no other table, that
    // the statement's rows are all outside of.
    /** @param {RememberedCheck} check */
    const otherPartition = ({ partition }) => {
      if (partition?.table !== table) return false
      if (!written.has(partition.column)) written.set(partition.column, partitionValues(text, Array.isArray(bindings) ? bindings : [], partition.column))
      const values = written.get(partition.column)
      return values !== undefined && !values.has(partition.value)
    }
    const columns = statement.columns || []
    if (columns.some(column => [...checks.values()].some(check => check.words.has(column) && !otherPartition(check)))) return forgetAll()
    forget(check => check.words.has(table) && !otherPartition(check))
  }
  transaction.on('query', onQuery)
  onTransactionFinished(transaction, () => {
    transaction.off('query', onQuery)
    forgetAll()
    memos.delete(transaction)
  })

  return {
    scopeOf: checkScope,
    known (scope, ids, strength) {
      const remembered = checks.get(scope.key)?.rows
      const known = new Set()
      if (!remembered) return known
      for (const id of ids) {
        if ((remembered.get(id) ?? -1) >= strength) known.add(id)
      }
      return known
    },
    started: () => writes,
    remember (scope, ids, strength, started) {
      // A statement sent while the check ran may have changed its answer.
      if (started !== writes) return
      let check = checks.get(scope.key)
      for (const id of ids) {
        if (!check) {
          check = { words: scope.words, rows: new Map(), partition: scope.partition }
          checks.set(scope.key, check)
        }
        const held = check.rows.get(id)
        if (held === undefined) {
          if (rows >= MAX_REMEMBERED_ROWS) return
          rows += 1
        }
        check.rows.set(id, Math.max(held ?? -1, strength))
      }
    }
  }
}

// Builder parts that make a check's answer for one row depend on the other rows it reads.
const ROW_SET_GROUPINGS = new Set(['group', 'having', 'union'])

/**
 * The scope a check read applies to its rows: `query` without its id list
 * (`idPredicate`, the where statement that names the ids) and without its select
 * list, order and lock, compiled with its bindings. Undefined when the query is
 * not a plain filter of the rows by id (a limit, a grouping, a union, the id
 * predicate missing or repeated) or a binding has no exact text form; such a
 * check is not remembered. `partition`, the shared table's partition the
 * storage adapter scopes its rows to, is kept only when the query provably
 * reads that partition's rows alone (see readsPartitionAlone).
 * @param {any} query
 * @param {unknown} idPredicate
 * @param {string} idColumn
 * @param {Partition} [partition]
 * @returns {CheckScope | undefined}
 */
function checkScope (query, idPredicate, idColumn, partition) {
  /** @type {Array<{ grouping?: string }> | undefined} */
  const statements = query?._statements
  if (!Array.isArray(statements) || statements.filter(statement => statement === idPredicate).length !== 1) return undefined
  if (statements.some(statement => ROW_SET_GROUPINGS.has(String(statement.grouping)))) return undefined
  if (query._single?.limit !== undefined || query._single?.offset !== undefined) return undefined
  const probe = query.clone()
  probe._statements = statements.filter(statement => statement !== idPredicate && statement.grouping !== 'columns' && statement.grouping !== 'order')
  const { lock: _lock, lockTables: _lockTables, waitMode: _waitMode, ...single } = probe._single
  probe._single = single
  const { sql, bindings } = probe.toSQL()
  const values = []
  for (const binding of bindings || []) {
    const value = bindingText(binding)
    if (value === undefined) return undefined
    values.push(value)
  }
  const words = new Set(String(sql).toLowerCase().match(/[a-z_][\w$]*/g) || [])
  words.add(idColumn.split('.').pop()?.toLowerCase() ?? idColumn)
  // JSON keeps each value whole, whatever characters the values hold.
  const scope = { key: JSON.stringify([sql, values]), words }
  return partition && readsPartitionAlone(probe, partition) ? { ...scope, partition: { table: unqualified(partition.table), column: unqualified(partition.column), value: partition.value } } : scope
}

const PLAIN_WHERE = new Set(['whereBasic', 'whereIn', 'whereNull', 'whereBetween', 'whereRaw'])

/**
 * Whether `probe` (a check's query without its id list, select list and order)
 * reads the rows of `partition` alone: it reads the partition's table directly,
 * an AND of its conditions binds the partition column to the partition's value,
 * no condition at the top is an OR, and every condition reads its row alone
 * (see readsRowAlone).
 * @param {any} probe
 * @param {Partition} partition
 */
function readsPartitionAlone (probe, partition) {
  const table = unqualified(partition.table)
  if (typeof probe._single?.table !== 'string' || unqualified(probe._single.table) !== table) return false
  let pinned = false
  for (const statement of probe._statements) {
    if (statement.bool !== 'and' || !readsRowAlone(statement, table, probe.client)) return false
    if (statement.type === 'whereBasic' && !statement.not && !statement.asColumn && statement.operator === '=' &&
      unqualified(statement.column) === unqualified(partition.column) && statement.value === partition.value) pinned = true
  }
  return pinned
}

/**
 * Whether a where condition of a check reads only the row it tests: a column
 * compared with values, a raw condition that does not name `table`, or a group
 * of such conditions joined by AND or OR (a row policy's grants), whose
 * callback is run on a builder of its own as Knex runs it to compile the group.
 * A subquery, an EXISTS, a join or a raw condition naming the table may read
 * other rows.
 * @param {any} statement
 * @param {string} table
 * @param {any} client
 * @returns {boolean}
 */
function readsRowAlone (statement, table, client) {
  if (statement.grouping !== 'where') return false
  if (statement.type === 'whereWrapped') {
    if (typeof statement.value !== 'function') return false
    const group = client.queryBuilder()
    statement.value.call(group, group)
    return group._statements.every((/** @type {any} */ inner) => readsRowAlone(inner, table, client))
  }
  if (!PLAIN_WHERE.has(statement.type)) return false
  if (statement.type === 'whereRaw') {
    const raw = statement.value
    if (typeof raw?.sql !== 'string') return false
    // Bindings in a list or by name. An identifier binding (?? or :name:) names
    // the table itself when its last part is the table; `table.column` names a
    // column of the row.
    /** @type {unknown[]} */
    const given = Array.isArray(raw.bindings) ? raw.bindings : Object.values(raw.bindings ?? {})
    return given.every(plainValue) && !given.flat().some(value => typeof value === 'string' && unqualified(value) === table) &&
      !(raw.sql.toLowerCase().match(/[a-z_][\w$]*/g) || []).includes(table)
  }
  return typeof statement.column === 'string' && plainValue(statement.value)
}

/** @param {unknown} value */
const plainValue = value => Array.isArray(value) ? value.every(plainValue) : bindingText(value) !== undefined

/**
 * A binding's exact text, by type, or undefined when it has none.
 * @param {unknown} value
 * @returns {string | undefined}
 */
function bindingText (value) {
  if (value === null || value === undefined) return 'n'
  switch (typeof value) {
    case 'string': return `s${value}`
    case 'number': return `d${value}`
    case 'bigint': return `b${value}`
    case 'boolean': return value ? 't' : 'f'
  }
  if (value instanceof Date) return `D${value.getTime()}`
  if (Buffer.isBuffer(value)) return `x${value.toString('hex')}`
  if (Array.isArray(value)) {
    const items = value.map(bindingText)
    return items.every(item => item !== undefined) ? `[${items.map(item => JSON.stringify(item)).join(',')}]` : undefined
  }
  return undefined
}

/** @typedef {{ reads?: true, table?: string, columns?: string[] }} StatementEffect */

const READS = /** @type {StatementEffect} */ (Object.freeze({ reads: true }))
const FORGETS_ALL = /** @type {StatementEffect} */ (Object.freeze({}))
// A table name, optionally qualified and quoted.
const TABLE = String.raw`((?:[\`"]?[\w$]+[\`"]?\s*\.\s*)*[\`"]?[\w$]+[\`"]?)`
const INSERT_INTO = new RegExp(String.raw`^insert\s+(?:ignore\s+)?into\s+${TABLE}`, 'i')
const UPDATE_SET = new RegExp(String.raw`^update\s+${TABLE}\s+set\s`, 'i')
const ASSIGNED_COLUMN = new RegExp(String.raw`^\s*${TABLE}\s*=`, 'i')
// The clause that ends an UPDATE's SET list, at a given position.
const AFTER_SET = /\s(?:where|returning|from|order\s+by|limit)\b/iy
// A call of PostgreSQL's set_config, schema-qualified or quoted.
const SET_CONFIG_CALL = /\bset_config["`]?\s*\(/i
// A MySQL or MariaDB user variable assignment (`@x := 1`, `select ... into @x`),
// looked for outside string literals and quoted names.
const VARIABLE_ASSIGNMENT = /:=|\binto\s+@/i
const QUOTED = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`[^`]*`/gs
// A savepoint taken or released (not rolled back to), by a plain or quoted name.
const SAVEPOINT_OR_RELEASE = /^(?:savepoint|release(?:\s+savepoint)?)\s+(?:[\w$]+|"[^"]+"|`[^`]+`)\s*;?\s*$/i

/** @param {string} name */
const unqualified = name => (name.split('.').pop() || name).replace(/[`"\s]/g, '').toLowerCase()

/**
 * What a statement the transaction sends may change: nothing (a read), one
 * table's rows (`table`, and the `columns` an UPDATE sets), or anything.
 * @param {string} sql
 * @returns {StatementEffect}
 */
export function classifyStatement (sql) {
  const text = sql.trimStart().replace(/^\(+\s*/, '')
  // Several statements in one (PostgreSQL runs them when nothing is bound).
  if (/;\s*\S/.test(text)) return FORGETS_ALL
  // Session state a policy may read, changed by any statement.
  if (SET_CONFIG_CALL.test(text) || VARIABLE_ASSIGNMENT.test(text.replace(QUOTED, "''"))) return FORGETS_ALL
  const head = /^[a-z]+/i.exec(text)?.[0].toLowerCase()
  if (head === 'select' || SAVEPOINT_OR_RELEASE.test(text)) return READS
  if (head === 'with') return /\b(?:insert|update|delete|merge)\b/i.test(text) ? FORGETS_ALL : READS
  if (head === 'insert') {
    if (/\bon\s+duplicate\s+key\s+update\b|\bdo\s+update\b/i.test(text)) return FORGETS_ALL
    const table = INSERT_INTO.exec(text)?.[1]
    return table ? { table: unqualified(table) } : FORGETS_ALL
  }
  if (head === 'update') {
    const match = UPDATE_SET.exec(text)
    const columns = match && assignedColumns(text.slice(match[0].length))
    return match?.[1] && columns ? { table: unqualified(match[1]), columns } : FORGETS_ALL
  }
  return FORGETS_ALL
}

/**
 * The columns an UPDATE's SET list assigns, from the text after SET, or
 * undefined when an assignment does not start with a column name.
 * @param {string} text
 * @returns {string[] | undefined}
 */
function assignedColumns (text) {
  const assignments = []
  let depth = 0
  let quote = ''
  let start = 0
  for (let index = 0; index <= text.length; index++) {
    const char = text[index]
    if (quote) {
      if (char === quote) quote = ''
      continue
    }
    AFTER_SET.lastIndex = index
    if (char === "'" || char === '"' || char === '`') quote = char
    else if (char === '(') depth++
    else if (char === ')') depth--
    else if (depth === 0 && (char === ',' || char === undefined || (/\s/.test(char) && AFTER_SET.test(text)))) {
      assignments.push(text.slice(start, index))
      if (char !== ',') break
      start = index + 1
    }
  }
  const columns = []
  for (const assignment of assignments) {
    const column = ASSIGNED_COLUMN.exec(assignment)?.[1]
    if (!column) return undefined
    columns.push(unqualified(column))
  }
  return columns
}

const PLACEHOLDER = String.raw`(?:\?|\$\d+)`
const INSERT_COLUMNS = new RegExp(String.raw`^insert\s+(?:ignore\s+)?into\s+${TABLE}\s*\(([^()]*)\)\s*`, 'i')
const TUPLE = String.raw`\(\s*${PLACEHOLDER}(?:\s*,\s*${PLACEHOLDER})*\s*\)`
const SELECTED = String.raw`${PLACEHOLDER}\s+as\s+(?:\`[^\`]*\`|"[^"]*"|[\w$]+)`
const ROWS = String.raw`select\s+${SELECTED}(?:\s*,\s*${SELECTED})*`
// Every inserted value a placeholder: a VALUES list, or SQLite's SELECT ... UNION ALL form.
const INSERTED_ROWS = new RegExp(String.raw`^(?:values\s*${TUPLE}(?:\s*,\s*${TUPLE})*|${ROWS}(?:\s+union\s+all\s+${ROWS})*)(?:\s+(?:where\s+true\s+)?(?:returning|on\s+conflict)\b[^?$]*)?\s*$`, 'i')
const PINNED = new RegExp(String.raw`^\s*${TABLE}\s*=\s*(${PLACEHOLDER})\s*$`, 'i')
// The clause that ends an UPDATE's WHERE, at a given position.
const AFTER_WHERE = /\s(?:returning|order\s+by|limit)\b/iy

/**
 * The placeholders of `sql` outside string literals and quoted names, in order,
 * each with its position and the index of its binding.
 * @param {string} sql
 */
function placeholdersOf (sql) {
  const masked = sql.replace(QUOTED, match => ' '.repeat(match.length))
  const numbered = /\$\d/.test(masked)
  return [...masked.matchAll(numbered ? /\$(\d+)/g : /\?/g)].map((match, position) => ({
    at: /** @type {number} */ (match.index),
    binding: numbered ? Number(match[1]) - 1 : position
  }))
}

/**
 * The values of `column` in the rows an INSERT or UPDATE writes, read from its
 * text and bindings, or undefined when the statement does not plainly say: an
 * INSERT whose every value is a placeholder and which names the column; an
 * UPDATE whose WHERE is an AND of conditions, one of which binds the column of
 * its own table to a placeholder.
 * @param {string} sql
 * @param {unknown[]} bindings
 * @param {string} column
 * @returns {Set<unknown> | undefined}
 */
export function partitionValues (sql, bindings, column) {
  const text = sql.trim()
  const placeholders = placeholdersOf(text)
  if (placeholders.some(({ binding }) => binding >= bindings.length)) return undefined
  const insert = INSERT_COLUMNS.exec(text)
  if (insert) {
    const columns = /** @type {string} */ (insert[2]).split(',').map(unqualified)
    const position = columns.indexOf(column)
    if (position < 0 || !INSERTED_ROWS.test(text.slice(insert[0].length))) return undefined
    if (!placeholders.length || placeholders.length % columns.length) return undefined
    const values = new Set()
    for (let row = 0; row < placeholders.length; row += columns.length) values.add(bindings[/** @type {{ binding: number }} */ (placeholders[row + position]).binding])
    return values
  }
  const update = UPDATE_SET.exec(text)
  if (!update) return undefined
  // An UPDATE that moves rows between partitions writes both.
  if (assignedColumns(text.slice(update[0].length))?.includes(column) ?? true) return undefined
  const table = unqualified(/** @type {string} */ (update[1]))
  const masked = text.replace(QUOTED, match => ' '.repeat(match.length))
  // The WHERE starts at the first top-level clause after the SET list.
  let depth = 0
  let start = -1
  for (let index = update[0].length; index < masked.length; index++) {
    const char = masked[index]
    if (char === '(') depth++
    else if (char === ')') depth--
    else if (depth === 0 && /\s/.test(/** @type {string} */ (char))) {
      AFTER_SET.lastIndex = index
      const clause = AFTER_SET.exec(masked)
      if (!clause) continue
      if (!/^\swhere$/i.test(clause[0])) return undefined
      start = index + clause[0].length
      break
    }
  }
  if (start < 0) return undefined
  /** @type {Array<[number, number]>} */
  const conditions = []
  let from = start
  depth = 0
  for (let index = start; index <= masked.length; index++) {
    const char = masked[index]
    if (char === '(') depth++
    else if (char === ')') depth--
    if (depth !== 0) continue
    AFTER_WHERE.lastIndex = index
    if (char === undefined || AFTER_WHERE.test(masked)) {
      conditions.push([from, index])
      break
    }
    const keyword = /\s(and|or)\s/iy
    keyword.lastIndex = index
    const joined = keyword.exec(masked)
    if (!joined) continue
    if (/** @type {string} */ (joined[1]).toLowerCase() === 'or') return undefined
    conditions.push([from, index])
    from = index + joined[0].length
    index = from - 1
  }
  const values = new Set()
  for (const [begin, end] of conditions) {
    const pinned = PINNED.exec(text.slice(begin, end))
    if (!pinned) continue
    const name = /** @type {string} */ (pinned[1]).split('.').map(part => part.replace(/[`"\s]/g, '').toLowerCase())
    if (name.at(-1) !== column || (name.length > 1 && name.at(-2) !== table)) continue
    const at = begin + /** @type {number} */ (pinned.index) + pinned[0].lastIndexOf(/** @type {string} */ (pinned[2]))
    const placeholder = placeholders.find(entry => entry.at === at)
    if (!placeholder) return undefined
    values.add(bindings[placeholder.binding])
  }
  return values.size ? values : undefined
}
