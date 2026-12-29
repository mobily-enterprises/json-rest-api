import { randomUUID } from 'node:crypto'

// One-off migration example: stop writers first; the caller owns the transaction.
// Each page of 100 rows costs one read and, when it holds NULL versions, one
// UPDATE that writes all of them.
export async function backfillResourceVersions (transaction, { tableName, idColumn, versionColumn, scope }) {
  if (!transaction?.isTransaction || transaction.isCompleted()) throw new Error('An active caller-owned Knex transaction is required')
  if (![tableName, idColumn, versionColumn].every(name => typeof name === 'string' && name.length) || idColumn === versionColumn) {
    throw new Error('Specify the physical table, unique ID column and distinct version column')
  }
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) || Object.values(scope).some(value => value === undefined)) {
    throw new Error('Specify an explicit scope object; use {} only for a dedicated resource table')
  }
  if (tableName === 'any_records' && (!scope.tenant_id || !scope.resource)) {
    throw new Error('Canonical backfills require both tenant_id and resource')
  }
  const base = () => transaction(tableName).where(scope)
  let cursor
  let scanned = 0
  let initialized = 0
  while (true) {
    const query = base().select(idColumn, versionColumn).orderBy(idColumn).limit(100)
    if (cursor !== undefined) query.where(idColumn, '>', cursor)
    const rows = await query
    if (!rows.length) break
    const missing = []
    for (const row of rows) {
      const token = row[versionColumn]
      if (token === null) missing.push(row[idColumn])
      else if (typeof token !== 'string' || !token.length || token.length > 128) {
        const found = typeof token !== 'string' ? `is a ${typeof token}` : token.length ? `has ${token.length} characters` : 'is empty'
        throw new Error(`Existing version in ${tableName}.${versionColumn} for ${idColumn} ${row[idColumn]} ${found}; a version is a non-empty string of at most 128 characters: set it to NULL (the backfill then generates one) or to a valid token, and run the backfill again`)
      }
    }
    if (missing.length) {
      let sql = 'case ??'
      const bindings = [idColumn]
      for (const id of missing) {
        sql += ' when ? then ?'
        bindings.push(id, randomUUID())
      }
      const changed = await base().whereIn(idColumn, missing).whereNull(versionColumn)
        .update({ [versionColumn]: transaction.raw(`${sql} else ?? end`, [...bindings, versionColumn]) })
      if (changed !== missing.length) throw new Error('Backfill target changed; stop writers before migration')
      initialized += missing.length
    }
    scanned += rows.length
    cursor = rows.at(-1)[idColumn]
  }
  return { scanned, initialized }
}
