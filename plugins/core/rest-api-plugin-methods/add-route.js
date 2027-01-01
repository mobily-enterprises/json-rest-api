// @ts-check
import { RestApiValidationError } from '../../../lib/rest-api-errors.js'
import { describeOptionValue } from '../../../lib/plugin-options.js'

/** Names the route by the members it has, so the refusal says which one is missing or wrong. */
const refuse = (/** @type {string[]} */ named, /** @type {string} */ member, /** @type {string} */ takes, /** @type {unknown} */ value) => {
  throw new RestApiValidationError(`Route ${named.join(' ')} requires a ${member}, ${takes} (got ${describeOptionValue(value)})`, { fields: [member] })
}

/**
 * addRoute
 * Registers a new route with the transport layer
 */
/** @param {import('../../../types/runtime.js').RuntimeArguments} args */
export async function addRouteMethod ({ params, context, runHooks }) {
  const { method, path, handler } = params

  const validMethod = typeof method === 'string' && /^[A-Za-z]+$/.test(method)
  // The connectors' match-all path ('*') is the one path without a leading '/'.
  const validPath = typeof path === 'string' && (path.startsWith('/') || path === '*')
  const named = [validMethod ? method : undefined, validPath ? path : undefined].filter(part => part !== undefined)
  if (!validMethod) refuse(named, 'method', 'an HTTP method name such as GET', method)
  if (!validPath) refuse(named, 'path', "a string starting with '/'", path)
  if (typeof handler !== 'function') refuse(named, 'handler', 'a function', handler)

  Object.assign(context, params)

  await runHooks('addRoute')

  return { registered: true, method, path }
}
