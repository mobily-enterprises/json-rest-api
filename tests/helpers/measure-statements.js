/**
 * Runs `work` and returns its result with the statements it sent, from the driver's `query` events:
 * `{ result, statements, sql }`, where `statements` is the count and `sql` the statements' text.
 */
export async function measureStatements (knex, work) {
  const sql = []
  const record = query => sql.push(query.sql)
  knex.on('query', record)
  try {
    const result = await work()
    return { result, statements: sql.length, sql }
  } finally {
    knex.removeListener('query', record)
  }
}
