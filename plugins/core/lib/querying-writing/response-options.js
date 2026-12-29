// @ts-check
import { RestApiValidationError } from '../../../../lib/rest-api-errors.js'

/** @import { ResourceFormat, WriteReturning } from '../../../../types/representations.js' */

/** @param {unknown} [value] @param {unknown} [fallback] @returns {ResourceFormat} */
export function resolveFormat (value, fallback = 'plain') {
  const format = value === undefined ? fallback : value
  if (format !== 'plain' && format !== 'jsonapi') {
    throw new RestApiValidationError("format must be 'plain' or 'jsonapi'", { fields: ['format'] })
  }
  return format
}

/** @param {unknown} [value] @param {unknown} [fallback] @returns {WriteReturning} */
export function resolveReturning (value, fallback = 'full') {
  const returning = value === undefined ? fallback : value
  if (returning !== 'none' && returning !== 'minimal' && returning !== 'full') {
    throw new RestApiValidationError("returning must be 'none', 'minimal', or 'full'", { fields: ['returning'] })
  }
  return returning
}

// The removed option names; the HTTP query parser refuses the same names in its own words.
export const REMOVED_INPUT_OPTIONS = ['inputRecord', 'inputRecords']
export const REMOVED_RESPONSE_OPTIONS = ['simplified', 'simplifiedApi', 'simplifiedTransport', 'returnFullRecord', 'returnRecordApi', 'returnRecordTransport', 'isTransport']

/** @param {object} options @returns {void} */
export function rejectRemovedOptions (options) {
  const removedInput = REMOVED_INPUT_OPTIONS.filter(name => Object.hasOwn(options, name))
  if (removedInput.length) {
    throw new RestApiValidationError(`Removed input options: ${removedInput.join(', ')}. Use data or document.`, { fields: removedInput })
  }
  const fields = REMOVED_RESPONSE_OPTIONS.filter(name => Object.hasOwn(options, name))
  if (fields.length) {
    throw new RestApiValidationError(`Removed options: ${fields.join(', ')}. Use format and returning.`, { fields })
  }
}

/**
 * Refuses `returning` on a method that answers no written record (a read, a
 * delete, a relationship write), where it would be silently ignored.
 * @param {object} options @param {string} method @returns {void}
 */
export function rejectReturning (options, method) {
  if (Object.hasOwn(options, 'returning') && /** @type {any} */ (options).returning !== undefined) {
    throw new RestApiValidationError(`${method} takes no returning option; remove it`, {
      fields: ['returning'], violations: [{ field: 'returning', rule: 'unsupported_option', message: `${method} takes no returning option; remove it` }]
    })
  }
}
