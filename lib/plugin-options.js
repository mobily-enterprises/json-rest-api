import { RestApiValidationError } from './rest-api-errors.js'

/** How a refused option value is shown: strings quoted, objects by kind, never their contents. */
export function describeOptionValue (value) {
  if (typeof value === 'string') return `'${value}'`
  if (typeof value === 'function') return 'a function'
  if (Array.isArray(value)) return 'an array'
  if (value instanceof RegExp) return String(value)
  if (value !== null && typeof value === 'object') return 'an object'
  return typeof value === 'bigint' ? `${value}n` : String(value)
}

const distance = (a, b) => {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    previous = current
  }
  return previous[b.length]
}

/**
 * The known option an unknown name most likely meant: one differing only in case, or by at most two letters.
 * @param {string} name @param {readonly string[]} known @returns {string | undefined}
 */
export const closestOption = (name, known) => known.find(candidate => candidate.toLowerCase() === name.toLowerCase()) ||
  known.find(candidate => Math.min(candidate.length, name.length) > 3 && distance(candidate.toLowerCase(), name.toLowerCase()) <= 2)

/**
 * What to do about a name a resource gives that a plugin's registry lacks (a row policy, an
 * autofilter resolver or preset): the registered names, and where to register one.
 * @param {string} kind @param {string[]} names @param {string} plugin @param {string} option
 */
export const registeredNames = (kind, names, plugin, option) =>
  `${names.length ? `Registered ${kind}: ${names.join(', ')}.` : `No ${kind} are registered.`} Register it in ${plugin}'s ${option} option, or use one of these.`

/**
 * Refuses option names a plugin does not take, at install. An option set to undefined configures nothing and passes.
 * hints: name -> what to do instead, for a name the plugin knowingly does not take.
 * @param {string} plugin @param {object} options @param {string[]} known @param {Record<string, string>} [hints]
 */
export function rejectUnknownOptions (plugin, options, known, hints = {}) {
  const unknown = Object.keys(options).filter(name => !known.includes(name) && options[name] !== undefined)
  if (!unknown.length) return
  const explained = unknown.map(name => {
    if (Object.hasOwn(hints, name)) return `'${name}' (${hints[name]})`
    const suggestion = closestOption(name, known)
    return suggestion ? `'${name}' (did you mean '${suggestion}'?)` : `'${name}'`
  })
  throw new RestApiValidationError(
    `${plugin}: unknown option${unknown.length > 1 ? 's' : ''} ${explained.join(', ')}. It takes: ${known.join(', ')}`,
    { fields: unknown }
  )
}

/**
 * Refuses a known option whose value is wrong, naming what it got and what it takes. undefined means not given.
 * @param {string} plugin @param {string} name @param {unknown} value @param {(value: any) => boolean} valid @param {string} takes
 */
export function checkOption (plugin, name, value, valid, takes) {
  if (value === undefined || valid(value)) return
  throw refusedOption(plugin, name, value, takes)
}

const refusedOption = (plugin, name, value, takes) =>
  new RestApiValidationError(`${plugin}: ${name} must be ${takes} (got ${describeOptionValue(value)})`, { fields: [name] })

/**
 * Refuses a registry option (functions by name, such as resolvers or policies) that is not an object, and each
 * entry that is not a function, naming it as `<name>.<entry>`. null, like undefined, registers none.
 * @param {string} plugin @param {string} name @param {unknown} value @param {string} kind
 */
export function checkFunctionMap (plugin, name, value, kind) {
  if (value === undefined || value === null) return
  if (typeof value !== 'object' || Array.isArray(value)) throw refusedOption(plugin, name, value, `an object of ${kind} functions by name`)
  for (const [entry, fn] of Object.entries(value)) {
    if (!isFunction(fn)) throw refusedOption(plugin, `${name}.${entry}`, fn, 'a function')
  }
}

/** The options given a value: one set to undefined keeps the plugin's default, as the checks above take it. */
export const givenOptions = options => Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined))

export const isBoolean = value => typeof value === 'boolean'
export const isFunction = value => typeof value === 'function'
export const isPositiveSafeInteger = value => Number.isSafeInteger(value) && value > 0
export const isStringArray = value => Array.isArray(value) && value.every(item => typeof item === 'string')
export const isNonEmptyString = value => typeof value === 'string' && value.trim() !== ''
