// @ts-check

/**
 * The key of a logger's own answer to whether a call at a level reaches a
 * writer: the API's logger answers it from the logger it was given, at the
 * time of the call, and an enhanced logger from the logger it wraps. A symbol,
 * so no logger the application passes in gains or loses a method.
 */
export const LOG_LEVEL_WRITES = Symbol.for('json-rest-api.logLevelWrites')

/**
 * Whether a call to `log[level]` can write anything. Diagnostics that cost a
 * walk over rows to build are built only when it can; a logger that does not
 * answer is assumed to write.
 * @param {unknown} log
 * @param {string} level
 * @returns {boolean}
 */
export function logLevelWrites (log, level) {
  const writes = log == null ? undefined : /** @type {Record<symbol, unknown>} */ (log)[LOG_LEVEL_WRITES]
  return typeof writes !== 'function' || writes(level) === true
}
