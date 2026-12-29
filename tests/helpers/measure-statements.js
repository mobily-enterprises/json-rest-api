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

/**
 * Runs `work` and returns its result with `peak`, the most statements the
 * driver held at once. Each statement waits, before it is sent, until
 * `together` statements are waiting or `holdMs` passes: statements the work
 * sends together are then all seen in flight on any pool, and statements sent
 * one after another one at a time. Needs a pool of at least `together`
 * connections (a native server, or a `concurrent` SQLite database). Counts the
 * statements of every client of the dialect, its transactions' too.
 * @param {import('knex').Knex} knex
 * @param {number} together
 * @param {() => Promise<any>} work
 */
export async function measureInFlight (knex, together, work, { holdMs = 500 } = {}) {
  // A transaction's client inherits from the dialect's prototype, not from knex.client.
  const client = Object.hasOwn(knex.client, '_query') ? knex.client : Object.getPrototypeOf(knex.client)
  const send = client._query
  const own = Object.hasOwn(client, '_query')
  const waiting = new Set()
  let active = 0
  let peak = 0
  const hold = () => new Promise(resolve => {
    const release = () => { clearTimeout(timer); waiting.delete(release); resolve() }
    const timer = setTimeout(release, holdMs)
    waiting.add(release)
    if (waiting.size >= together) for (const waiter of [...waiting]) waiter()
  })
  client._query = async function (connection, query) {
    active++
    peak = Math.max(peak, active)
    try {
      await hold()
      return await send.call(this, connection, query)
    } finally { active-- }
  }
  try {
    return { result: await work(), peak }
  } finally {
    if (own) client._query = send
    else delete client._query
  }
}
