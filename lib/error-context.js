// @ts-check
/** @import { OwnedTransaction, TransactionOutcome } from './transaction-types.js' */
/** @import { TransactionContext, TransactionState, TransactionFactory, TransactionCallback, CompletionHook, CleanupDiagnostic, WriteRequest } from './transaction-types.js' */
import { finishKnexTransactionConnection } from './knex-transaction.js'
import { RestApiConfigurationError, RestApiDatabaseUnavailableError, RestApiError, RestApiTransactionRolledBackError, RestApiValidationError, RestApiWriteError } from './rest-api-errors.js'
import { asDatabaseRefusal } from './database-errors.js'
import { types } from 'node:util'
import { AsyncLocalStorage } from 'node:async_hooks'

/** @type {WeakSet<OwnedTransaction>} */
const commitRollbacks = new WeakSet()
/** @type {WeakMap<OwnedTransaction, TransactionState>} */
const managedTransactions = new WeakMap()
/** @type {WeakMap<TransactionContext, TransactionState>} */
const activeContexts = new WeakMap()
/** @type {AsyncLocalStorage<OwnedTransaction>} */
const callbackTransactions = new AsyncLocalStorage()

/**
 * @param {unknown} value
 * @param {object} prototype
 * @returns {boolean}
 */
function hasPrototype (value, prototype) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false
  /** @type {object | null} */
  let current = value
  try {
    while (current !== null) {
      // Ordinary prototype chains cannot cycle; proxies can invent their next link.
      if (types.isProxy(current)) return false
      current = Object.getPrototypeOf(current)
      if (current === prototype) return true
    }
  } catch { /* Unreadable prototypes do not establish identity. */ }
  return false
}

/** @param {unknown} error @returns {error is Error} */
export function isErrorObject (error) {
  return types.isNativeError(error) || hasPrototype(error, Error.prototype)
}

/**
 * @param {unknown} error
 * @returns {error is RestApiError}
 */
export function isRestApiError (error) {
  return hasPrototype(error, RestApiError.prototype)
}

/**
 * What a write error wraps, through every enclosing write: a write error copies
 * the message of what failed, so the origin decides whether a client may read it.
 * @param {unknown} error
 */
export function writeErrorOrigin (error) {
  let origin = error
  const seen = new Set()
  while (isRestApiError(origin) && origin instanceof RestApiWriteError && !seen.has(origin)) {
    seen.add(origin)
    origin = origin.cause
  }
  return origin
}

/**
 * `error`, then each error it was caused by, ten links at most.
 * @param {any} error
 * @returns {Generator<any>}
 */
export function * causeChain (error) {
  for (let current = error, depth = 0; current && depth < 10; current = current.cause, depth++) yield current
}

/**
 * @template {WriteRequest} Request
 * @template Result
 * @param {(request: Request) => Result | Promise<Result>} handler
 * @returns {(request: Request) => Promise<Result>}
 */
export function withWriteOutcome (handler) {
  return async request => {
    try {
      assertContextAvailable(request.context)
    } catch (error) {
      throw wrapWriteError(error, { transaction: activeContexts.get(request.context)?.transaction })
    }
    Object.assign(request.context, {
      error: undefined,
      cleanupErrors: undefined,
      transaction: undefined,
      transactionOutcome: undefined,
      transactionCommitted: false,
      shouldCommit: false
    })
    try {
      return await handler(request)
    } catch (caught) {
      const context = request.context
      const error = explainDatabaseError(caught, context)
      const transaction = context.transaction || request.params?.transaction
      const state = transaction ? managedTransactions.get(transaction) : undefined
      const participant = state?.participants.find(operation => operation.context === context)
      if (participant) participant.failed = true
      const ownsTransaction = state ? state.owner === context : context.shouldCommit
      if (ownsTransaction && state?.phase !== 'finished') {
        await rollbackAfterError(error, context, context.transaction)
      }
      throw wrapWriteError(error, context, context.transaction || request.params?.transaction)
    } finally {
      endWriteOperation(request.context)
    }
  }
}

/**
 * @template {{ context: TransactionContext }} Request
 * @template Result
 * @param {(request: Request) => Result} handler
 * @returns {(request: Request) => Result}
 */
export function withAvailableContext (handler) {
  return request => {
    assertContextAvailable(request.context)
    const result = handler(request)
    // A scoped query returns its query builder, which must not be awaited here.
    return types.isPromise(result)
      ? /** @type {Result} */ (/** @type {unknown} */ (result.catch(error => { throw asDatabaseRefusal(error) ?? error })))
      : result
  }
}

/**
 * `error` as the library's refusal when the database refused for another
 * transaction or could not be reached (see asDatabaseRefusal); never once the
 * write committed, when the failure is no longer the write's. A connection
 * lost while the outcome is unknown (during COMMIT) is no refusal either: the
 * write may have been saved, and "retry shortly" could save it twice.
 * @param {unknown} error
 * @param {TransactionContext} context
 */
function explainDatabaseError (error, context) {
  if (context.transactionOutcome === 'committed') return error
  const refusal = asDatabaseRefusal(error)
  if (!refusal || (context.transactionOutcome === 'unknown' && refusal instanceof RestApiDatabaseUnavailableError)) return error
  return refusal
}

/**
 * @param {TransactionContext} context
 */
function assertContextAvailable (context) {
  const state = activeContexts.get(context)
  if (!state) return
  const error = new RestApiValidationError('Context is still in use by a transaction; use a separate context for each operation', { fields: ['context'] })
  failTransaction(state, error)
  throw error
}

/**
 * @param {TransactionState | undefined} state
 * @param {unknown} error
 */
function failTransaction (state, error) {
  if (!state || state.phase !== 'pending' || state.failed) return
  state.failed = true
  state.error = error
}

/**
 * A failed statement the library expects and handles leaves the transaction
 * usable: on MySQL and MariaDB an upsert's INSERT that meets a duplicate key
 * undoes that statement only, and the upsert goes on (see post-many.js). The
 * transaction's query-error listener marked it failed; this clears that mark
 * when `error` is the one that set it.
 * @param {OwnedTransaction | undefined} transaction
 * @param {unknown} error
 */
export function handledQueryError (transaction, error) {
  const state = transactionState(transaction)
  if (state?.phase !== 'pending' || !state.failed || state.error !== error) return
  state.failed = false
  state.error = undefined
}

/**
 * @param {OwnedTransaction | undefined} transaction
 */
function transactionState (transaction) {
  for (let current = transaction; current; current = current.parentTransaction) {
    const state = managedTransactions.get(current)
    if (state) return state
  }
}

/**
 * @param {TransactionContext} context
 * @param {OwnedTransaction | null | undefined} transaction
 * @param {TransactionFactory | undefined} createTransaction
 * @param {CompletionHook} [runHooks]
 */
export async function beginWriteTransaction (context, transaction, createTransaction, runHooks) {
  /** @type {TransactionState | undefined} */
  let state
  if (transaction) {
    state = managedTransactions.get(transaction)
    if (!state || state.phase !== 'pending' || transaction.isCompleted()) {
      throw new RestApiValidationError('transaction must be an active transaction from api.transaction; raw transactions and savepoints cannot own library writes', { fields: ['transaction'] })
    }
    if (state.failed) throw state.error
    context.transaction = transaction
    context.shouldCommit = false
  } else {
    // A setup fault, not the caller's input: answered as a server error.
    if (typeof createTransaction !== 'function') {
      throw new RestApiConfigurationError('No transaction factory is installed (helpers.newTransaction): install RestApiKnexPlugin or RestApiAnyapiKnexPlugin, or a storage plugin that provides one', { subtype: 'missing_storage' })
    }
    transaction = context.transaction = await createTransaction(context)
    if (managedTransactions.has(transaction)) {
      throw new RestApiValidationError('A transaction factory must create a new transaction, not return an existing owner', { fields: ['transaction'] })
    }
    context.shouldCommit = !!transaction
    if (!transaction || transaction.parentTransaction) {
      throw new RestApiValidationError('Owned transactions must be top-level; use api.transaction to compose library writes', { fields: ['transaction'] })
    }
    state = {
      transaction,
      owner: context,
      phase: 'pending',
      failed: false,
      participants: [],
      contexts: new Set(),
      finalizers: [],
      inFlight: new Map()
    }
    managedTransactions.set(transaction, state)
    state.onQueryError = error => failTransaction(state, error)
    transaction.on('query-error', state.onQueryError)
  }
  state.contexts.add(context)
  state.inFlight.set(context, Promise.withResolvers())
  activeContexts.set(context, state)
  if (runHooks) state.participants.push({ context, runHooks, operationIndex: state.participants.length })
  return transaction
}

/**
 * @param {TransactionContext} context
 */
export function endWriteOperation (context) {
  const state = context.transaction ? managedTransactions.get(context.transaction) : undefined
  state?.inFlight.get(context)?.resolve()
  state?.inFlight.delete(context)
}

/**
 * @param {TransactionContext} context
 */
export function isTransactionOwner (context) {
  return activeContexts.get(context)?.owner === context
}

/**
 * @param {TransactionState | undefined} state
 * @param {TransactionContext} context
 */
async function awaitOtherOperations (state, context) {
  if (!state) return
  const pending = []
  for (const [operation, completion] of state.inFlight) {
    if (operation !== context) pending.push(completion.promise)
  }
  await Promise.all(pending)
}

/**
 * @template Result
 * @param {{ params: TransactionCallback<Result>, context: TransactionContext, helpers: { newTransaction?: TransactionFactory } }} request
 */
export async function transactionMethod ({ params: callback, context, helpers }) {
  if (typeof callback !== 'function') throw new RestApiValidationError('transaction requires a callback', { fields: ['callback'] })
  const transaction = await beginWriteTransaction(context, null, helpers.newTransaction)
  const value = await callbackTransactions.run(transaction, () => callback(transaction))
  await commitTransaction(transaction, context)
  return value
}

/**
 * The api.transaction whose callback is running, while it is still open (failed
 * or not): resources added or loaded in the callback read and write in it.
 * @returns {OwnedTransaction | undefined}
 */
export function callbackTransaction () {
  const transaction = callbackTransactions.getStore()
  const state = transaction && managedTransactions.get(transaction)
  return state && state.phase === 'pending' && !transaction.isCompleted() ? transaction : undefined
}

/**
 * Runs `fn` outside any api.transaction callback, so work it starts (such as a
 * reload of committed metadata after the caller's transaction failed) reads on
 * a connection of its own.
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function outsideTransaction (fn) {
  return callbackTransactions.exit(fn)
}

/**
 * Whether `transaction` is one api.transaction (or a write's own) opened, still
 * open and not failed: the only kind whose checks the library remembers (see
 * transaction-checks.js). A raw Knex transaction or savepoint is not.
 * @param {unknown} transaction
 */
export function isOpenManagedTransaction (transaction) {
  const state = managedTransactions.get(/** @type {OwnedTransaction} */ (transaction))
  return Boolean(state && state.phase === 'pending' && !state.failed && !state.transaction.isCompleted())
}

/**
 * Runs `callback` with the transaction's outcome once it finished.
 * @param {OwnedTransaction} transaction
 * @param {(outcome: TransactionOutcome) => unknown | Promise<unknown>} callback
 */
export function onTransactionFinished (transaction, callback) {
  const state = managedTransactions.get(transaction)
  if (state && state.phase !== 'finished') state.finalizers.push(callback)
}

/**
 * @param {TransactionState | undefined} state
 * @param {TransactionContext} context
 */
async function finishTransaction (state, context) {
  if (state?.phase === 'finished') return
  if (!state) {
    try {
      await finishKnexTransactionConnection(context.transaction, context.transactionOutcome, context.error)
    } catch (error) {
      (context.cleanupErrors ||= []).push({ phase: 'connectionRelease', error })
    }
    return
  }
  state.phase = 'finishing'
  const outcome = context.transactionOutcome
  /** @type {'afterCommit' | 'afterRollback' | null} */
  let hook = null
  if (outcome === 'committed') {
    hook = 'afterCommit'
  } else if (outcome === 'rolledBack') {
    hook = 'afterRollback'
  }
  let failed = false
  let primary
  /** @param {unknown} error
   * @param {Omit<CleanupDiagnostic, "error">} details
   */
  const retainFailure = (error, details) => {
    if (outcome === 'committed' && !failed) {
      failed = true
      primary = error
    } else {
      (context.cleanupErrors ||= []).push({ ...details, error })
    }
  }
  try {
    try {
      await finishKnexTransactionConnection(state.transaction, outcome, context.error)
    } catch (error) {
      retainFailure(error, { phase: 'connectionRelease' })
    }
    for (const operation of state.contexts) {
      operation.transactionOutcome = outcome || 'unknown'
      operation.transactionCommitted = outcome === 'committed'
    }
    const participants = outcome === 'rolledBack' ? [...state.participants].reverse() : state.participants
    for (const { context: operation, runHooks, operationIndex, failed: operationFailed } of participants) {
      if (!hook) continue
      if (hook === 'afterRollback' && !operationFailed) operation.error = context.error
      try {
        await runHooks(hook)
      } catch (error) {
        if (hook === 'afterCommit') operation.error = error
        retainFailure(error, { phase: hook, operationIndex, scopeName: operation.scopeName, method: operation.method })
      }
    }
    for (const [finalizerIndex, finalize] of state.finalizers.entries()) {
      try {
        await finalize(outcome || 'unknown')
      } catch (error) {
        retainFailure(error, { phase: 'finalization', finalizerIndex })
      }
    }
  } finally {
    state.phase = 'finished'
    if (state.onQueryError) state.transaction.off('query-error', state.onQueryError)
    for (const operation of state.contexts) activeContexts.delete(operation)
    state.contexts.clear()
    state.participants.length = 0
    state.finalizers.length = 0
    state.inFlight.clear()
  }
  if (failed) throw primary
}

/**
 * @param {unknown} error
 * @param {TransactionContext} context
 * @param {OwnedTransaction} [transaction]
 */
export function wrapWriteError (error, context, transaction = context.transaction) {
  error = explainDatabaseError(error, context)
  context.error = error
  const wrapped = new RestApiWriteError(errorMessage(error), { cause: error, transactionOutcome: getWriteOutcome(context) })
  failTransaction(transactionState(transaction), wrapped)
  return wrapped
}

/**
 * `refusal`, the library's explanation of `error`, kept inside a write error
 * when `error` was one, with that error's transaction outcome.
 * @param {unknown} error
 * @param {Error} refusal
 */
export function keepWriteOutcome (error, refusal) {
  if (!(isRestApiError(error) && error instanceof RestApiWriteError)) return refusal
  // RestApiWriteError defines transactionOutcome in its constructor, out of the checker's sight.
  return new RestApiWriteError(refusal.message, { cause: refusal, transactionOutcome: /** @type {any} */ (error).transactionOutcome })
}

/**
 * @param {TransactionContext} context
 * @returns {TransactionOutcome}
 */
export function getWriteOutcome (context) {
  if (context.transactionOutcome) return context.transactionOutcome
  if (!context.transaction) return 'none'
  if (context.transaction.isCompleted?.()) return 'unknown'
  return 'pending'
}

/**
 * @param {TransactionContext & { db?: { client?: { config?: { client?: unknown } } } }} context
 * @param {{ phase: string, method?: string, scopeName?: string, backend?: unknown }} options
 */
export function getOperationDiagnosticContext (context, {
  phase,
  method = context.method,
  scopeName = context.scopeName,
  backend = context.db?.client?.config?.client
}) {
  return {
    method: method ?? null,
    scopeName: scopeName ?? null,
    phase,
    backend: typeof backend === 'string' ? backend : null,
    transactionOutcome: getWriteOutcome(context)
  }
}

/**
 * @param {OwnedTransaction} transaction
 * @param {TransactionContext} context
 */
export async function commitTransaction (transaction, context) {
  if (transaction.parentTransaction) {
    throw new RestApiValidationError('Owned transactions must be top-level; use api.transaction to compose library writes', { fields: ['transaction'] })
  }
  const state = managedTransactions.get(transaction)
  if (state && state.owner !== context) throw new RestApiValidationError('Only the transaction owner can complete it', { fields: ['transaction'] })
  if (state?.failed) throw state.error
  if (state && [...state.inFlight.keys()].some(operation => operation !== context)) {
    state.phase = 'completing'
    await awaitOtherOperations(state, context)
    throw new RestApiValidationError('Await every library operation before returning from the transaction callback', { fields: ['callback'] })
  }
  if (transaction.isCompleted()) throw new RestApiValidationError('Transaction was completed outside its owner', { fields: ['transaction'] })
  if (state) state.phase = 'completing'
  context.transactionOutcome = 'unknown'
  const result = /** @type {unknown} */ (await transaction.commit())
  const response = result && typeof result === 'object' && 'response' in result ? result.response : undefined
  const rolledBack = !!response && typeof response === 'object' && 'command' in response && response.command === 'ROLLBACK'
  if (rolledBack) {
    commitRollbacks.add(transaction)
    context.transactionOutcome = 'rolledBack'
  }
  await transaction.executionPromise
  if (rolledBack) throw new RestApiTransactionRolledBackError()
  context.transactionOutcome = 'committed'
  context.transactionCommitted = true
  await finishTransaction(state, context)
}

/**
 * @param {unknown} error
 * @param {TransactionContext} context
 * @param {OwnedTransaction | undefined} transaction
 */
export async function rollbackAfterError (error, context, transaction) {
  context.error = error
  context.cleanupErrors ||= []
  if (!transaction) return false
  const state = managedTransactions.get(transaction)
  if (state && state.owner !== context) return false
  if (state?.phase === 'finished') return false
  const participant = state?.participants.find(operation => operation.context === context)
  if (participant) participant.failed = true
  if (state) state.phase = 'completing'
  await awaitOtherOperations(state, context)

  try {
    // PostgreSQL can acknowledge COMMIT with ROLLBACK after a caught SQL error.
    if (commitRollbacks.delete(transaction)) {
      context.transactionOutcome = 'rolledBack'
      await finishTransaction(state, context)
      return true
    }
    if (transaction.isCompleted?.()) {
      await finishTransaction(state, context)
      return false
    }
    context.transactionOutcome = 'unknown'
    await transaction.rollback()
    await transaction.executionPromise
    context.transactionOutcome = 'rolledBack'
    await finishTransaction(state, context)
    return true
  } catch (error) {
    context.cleanupErrors.push({ phase: 'rollback', error })
    await finishTransaction(state, context)
    return false
  }
}

/**
 * Add operational context to unexpected failures without erasing typed API
 * errors that callers and transports need to classify.
 *
 * @param {unknown} error
 * @param {{ message?: string, context?: unknown }} [options]
 */
export function wrapUnexpectedError (error, { message, context } = {}) {
  if (isRestApiError(error)) {
    return error
  }

  const wrappedError = new Error(`${message}: ${errorMessage(error)}`, {
    cause: error
  })
  return Object.assign(wrappedError, { context })
}

/**
 * @param {unknown} error
 */
export function errorMessage (error) {
  try {
    if (getBinaryDiagnostic(error)) return 'Binary value thrown'
    const message = /** @type {unknown} */ (Reflect.get(Object(error), 'message'))
    return typeof message === 'string' ? message : String(error)
  } catch {
    return 'Non-Error value thrown'
  }
}

/** @param {unknown} value */
export function getBinaryDiagnostic (value) {
  if (ArrayBuffer.isView(value)) {
    const type = hasPrototype(value, Buffer.prototype) ? 'Buffer' : 'ArrayBufferView'
    return { type, byteLength: value.byteLength }
  }
  if (types.isSharedArrayBuffer(value)) return { type: 'SharedArrayBuffer', byteLength: value.byteLength }
  if (types.isAnyArrayBuffer(value)) return { type: 'ArrayBuffer', byteLength: value.byteLength }
}

/**
 * Places a refusal at row `index` of a many-row write: prefixes a validation
 * error's paths, or the `details.path` a located resource error carries, with
 * the row, and records it as `details.index`. Other errors pass unchanged.
 * @param {unknown} error @param {number} index
 * @returns {unknown}
 */
export function atIndex (error, index) {
  const refusal = /** @type {any} */ (error)
  const located = error instanceof RestApiError && !(error instanceof RestApiValidationError) &&
    typeof refusal.details?.path === 'string' && refusal.details.index === undefined
  if (!(error instanceof RestApiValidationError) && !located) return error
  // `data` itself is the row: data.N, not data.N.data.
  /** @param {unknown} path */
  const prefix = path => typeof path !== 'string' ? path : path === 'data' ? `data.${index}` : path.replace(/^(data\.)?/, `data.${index}.`)
  const details = refusal.details || {}
  if (located) {
    details.path = prefix(details.path)
  } else {
    if (Array.isArray(details.fields)) details.fields = details.fields.map(prefix)
    if (Array.isArray(details.violations)) details.violations = details.violations.map((/** @type {any} */ violation) => ({ ...violation, field: prefix(violation.field) }))
  }
  details.index = index
  refusal.details = details
  return error
}

/**
 * Places a validation refusal of one query value at the parameter that carried
 * it (`filters.<filter>`, `queryParams.page.after`): storage names the value by
 * its field, which a filter over another field does not share. Other errors
 * pass unchanged.
 * @param {unknown} error @param {string} field
 * @returns {unknown}
 */
export function atParameter (error, field) {
  if (!(error instanceof RestApiValidationError)) return error
  const refusal = /** @type {any} */ (error)
  const details = refusal.details || {}
  details.fields = [field]
  if (Array.isArray(details.violations)) details.violations = details.violations.map((/** @type {any} */ violation) => ({ ...violation, field }))
  refusal.details = details
  return error
}
