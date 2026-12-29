// @ts-check

// Statements one request keeps in flight at once for reads that do not depend
// on each other: each holds a pool connection, so a request takes no more of
// the pool than this.
export const INDEPENDENT_READS_IN_FLIGHT = 4

/**
 * Runs reads that do not depend on each other at the same time, at most
 * INDEPENDENT_READS_IN_FLIGHT at once, so their round trips overlap instead of
 * adding up. Starts each in the given order and none after one fails; throws
 * the failure of the first read, in the given order, that failed, as running
 * them one after another would, once every started read has ended.
 * On a transaction (`db`) they run one after another, in order: its one
 * connection sends one statement at a time anyway, and interleaved, an earlier
 * read's later statement could meet the abort a PostgreSQL failure leaves and
 * be reported in the failure's place.
 * @template T
 * @param {Array<() => T>} reads
 * @param {{ isTransaction?: boolean } | undefined} db The connection the reads use
 * @returns {Promise<Array<Awaited<T>>>} Each read's result, in the given order
 */
export async function readTogether (reads, db) {
  if (reads.length <= 1) return Promise.all(reads.map(read => read()))
  /** @type {Array<Awaited<T>>} */
  const results = new Array(reads.length)
  /** @type {Array<{ error: unknown } | undefined>} */
  const failures = new Array(reads.length)
  let next = 0
  let failed = false
  const worker = async () => {
    while (next < reads.length && !failed) {
      const index = next++
      try {
        results[index] = await /** @type {() => T} */ (reads[index])()
      } catch (error) {
        failures[index] = { error }
        failed = true
      }
    }
  }
  const workers = db?.isTransaction ? 1 : Math.min(INDEPENDENT_READS_IN_FLIGHT, reads.length)
  await Promise.all(Array.from({ length: workers }, worker))
  const failure = failures.find(Boolean)
  if (failure) throw failure.error
  return results
}
