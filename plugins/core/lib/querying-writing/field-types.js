import { Buffer } from 'node:buffer'
import { addType, addValidator } from 'json-rest-schema'

// A domain of two or more labels, none empty. Each label stops only at a dot,
// which no label holds, so a failing value costs one pass, where
// /@[^\s@]+\.[^\s@]+$/ tries every dot.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/
// RFC 5321's longest path, checked before the pattern runs.
const EMAIL_MAX_LENGTH = 254
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const TEXT_SEARCH_OPERATORS = new Set(['like', 'contains', 'startswith', 'endswith'])

// Partial-match filters search fragments of a value, not whole values.
const isTextSearch = definition => TEXT_SEARCH_OPERATORS.has(String(definition?.filterOperator).toLowerCase())

// json-rest-schema checks minLength and maxLength on 'string' fields only, so these
// types check the declared ones themselves, as their columns are sized by maxLength.
// A value that is not of the format is refused with the cast rule, saying what the format is.
const formattedStringType = (pattern, format, maxLength, expected) => {
  const type = (context) => {
    const refuse = () => context.throwParamError('TYPE_CAST_FAILED', expected, { format })
    if (typeof context.value !== 'string') refuse()
    const { definition } = context
    const value = definition.noTrim ? context.value : context.value.trim()
    if (isTextSearch(definition)) return value
    if ((maxLength !== undefined && value.length > maxLength) || !pattern.test(value)) refuse()
    if (value.length < definition.minLength) {
      context.throwParamError('MIN_LENGTH', `Length must be at least ${definition.minLength} characters.`, { min: definition.minLength, actual: value.length })
    }
    if (value.length > definition.maxLength) {
      context.throwParamError('MAX_LENGTH', `Length must be no more than ${definition.maxLength} characters.`, { max: definition.maxLength, actual: value.length })
    }
    return value
  }
  type.toJsonSchema = ({ definition }) => {
    if (isTextSearch(definition)) return { type: 'string' }
    const longest = Math.min(maxLength ?? Infinity, definition.maxLength ?? Infinity)
    return {
      type: 'string',
      format,
      pattern: pattern.source,
      ...(definition.minLength === undefined ? {} : { minLength: definition.minLength }),
      ...(longest === Infinity ? {} : { maxLength: longest })
    }
  }
  return type
}

const XID8_PATTERN = /^[0-9]{1,20}$/
const XID8_LIMIT = 2n ** 64n

/**
 * PostgreSQL's 64-bit transaction id (xid8) as canonical decimal text, without
 * leading zeros, from 1 to 20 digits below 2^64 or a bigint; undefined for
 * anything else.
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function xid8Text (value) {
  const text = typeof value === 'bigint' ? value.toString() : value
  if (typeof text !== 'string' || !XID8_PATTERN.test(text)) return undefined
  const number = BigInt(text)
  return number < XID8_LIMIT ? number.toString() : undefined
}

/** @param {any} context */
const xid8Type = (context) => {
  const text = xid8Text(context.value)
  if (text === undefined) context.throwParamError('TYPE_CAST_FAILED', 'Must be an xid8: decimal digits below 2^64', { format: 'xid8' })
  return text
}
xid8Type.toJsonSchema = () => ({ type: 'string', format: 'xid8', pattern: XID8_PATTERN.source })

/**
 * A blob's bytes: a Buffer, or a Uint8Array as a Buffer over the same memory.
 * @param {any} context
 */
const blobType = (context) => {
  const { value } = context
  if (!(value instanceof Uint8Array)) context.throwParamError('TYPE_CAST_FAILED', 'A blob is a Buffer or a Uint8Array.')
  return Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength)
}

/** @param {any} context */
const maxBytesValidator = (context) => {
  const { value, parameterValue } = context
  if (value instanceof Uint8Array && value.byteLength > parameterValue) {
    context.throwParamError('MAX_BYTES', `Value must hold at most ${parameterValue} bytes.`, { max: parameterValue, actual: value.byteLength })
  }
}
// JSON carries no bytes, so the limit has no JSON Schema form.
maxBytesValidator.toJsonSchema = () => ({})

let installed = false

/**
 * Register the types json-rest-schema lacks: email and uuid, which every
 * storage keeps in string columns, and xid8, PostgreSQL's transaction id. A
 * blob, which json-rest-schema passes through as any value, takes bytes only,
 * at most its maxBytes of them.
 */
export function installFieldTypes () {
  if (installed) return
  installed = true
  addType('email', formattedStringType(EMAIL_PATTERN, 'email', EMAIL_MAX_LENGTH, `Must be an email address such as name@example.com, at most ${EMAIL_MAX_LENGTH} characters`))
  addType('uuid', formattedStringType(UUID_PATTERN, 'uuid', undefined, 'Must be a UUID such as 123e4567-e89b-12d3-a456-426614174000'))
  addType('xid8', xid8Type)
  addType('blob', blobType)
  addValidator('maxBytes', maxBytesValidator)
}

/**
 * Refuse xid8 fields, and search fields on them, except on Knex storage on
 * PostgreSQL: other databases have no such type, and a text column would
 * compare the values as text. Text search on them is refused everywhere.
 * @param {{ schemaStructure?: Record<string, any>, searchSchemaStructure?: Record<string, any> }} schemaInfo
 * @param {string} scopeName
 * @param {boolean} postgres Knex storage on PostgreSQL
 */
export function assertXid8Fields (schemaInfo, scopeName, postgres) {
  const fields = schemaInfo.schemaStructure || {}
  for (const [name, definition] of [...Object.entries(fields), ...Object.entries(schemaInfo.searchSchemaStructure || {})]) {
    // A search field names its column by actualField, by oneOf, or by its own name.
    const targets = [definition?.actualField ?? name, ...(Array.isArray(definition?.oneOf) ? definition.oneOf : [])]
    if (definition?.type !== 'xid8' && !targets.some(target => fields[target]?.type === 'xid8')) continue
    if (!postgres) {
      throw new Error(`Field '${name}' in resource '${scopeName}' has type 'xid8', PostgreSQL's transaction id, which only Knex storage on PostgreSQL has`)
    }
    if (isTextSearch(definition)) {
      throw new Error(`Search field '${name}' in resource '${scopeName}' searches text in an xid8 field; use =, !=, <, <=, >, >=, between or in`)
    }
  }
}

/**
 * Reject field types no casting function exists for, at registration rather than on the first write.
 * @param {{ structure: Record<string, any>, types: Record<string, unknown> }} schemaInstance
 * @param {string} label
 */
export function assertKnownFieldTypes (schemaInstance, label) {
  for (const [fieldName, definition] of Object.entries(schemaInstance.structure)) {
    const type = definition?.type
    if (typeof type === 'string' && !Object.hasOwn(schemaInstance.types, type)) {
      throw new Error(`Field '${fieldName}' in ${label} has unknown type '${type}'`)
    }
  }
}

const NUMERIC_TYPES = new Set(['number', 'integer', 'epochMilliseconds', 'epochSeconds'])
const LENGTH_TYPES = new Set(['string', 'email', 'uuid'])
const BUILTIN_TYPES = new Set([...NUMERIC_TYPES, ...LENGTH_TYPES, 'none', 'file', 'blob', 'dateTime', 'date', 'time', 'array', 'object', 'serialize', 'boolean', 'id', 'xid8'])
const LENGTH_INSTEAD = { min: 'minLength', max: 'maxLength' }
const BOUND_INSTEAD = { string: LENGTH_INSTEAD, email: LENGTH_INSTEAD, uuid: LENGTH_INSTEAD, array: { min: 'minItems', max: 'maxItems', minLength: 'minItems', maxLength: 'maxItems' } }

/**
 * The bound options of a field definition its type never checks: min and max
 * bound numbers, minLength and maxLength string, email and uuid values.
 * Custom types are left to their own validators.
 * @param {any} definition
 * @returns {string[]}
 */
export function uncheckedBounds (definition) {
  const type = definition?.type
  if (!BUILTIN_TYPES.has(type)) return []
  return ['min', 'max', 'minLength', 'maxLength'].filter(option => definition[option] !== undefined &&
    !(option.endsWith('Length') ? LENGTH_TYPES : NUMERIC_TYPES).has(type))
}

/**
 * Why a file field may not declare `option`, a string-field rule: shared by the
 * schema's bounds check and the file-handling plugin's own registration check.
 * @param {string} fieldName
 * @param {string} label as `resource 'documents'`
 * @param {string} option
 */
export const refusedFileRuleMessage = (fieldName, label, option) =>
  `File field '${fieldName}' in ${label} cannot declare ${option}, a string-field rule no file field enforces: use accepts and maxSize for the upload, and enum, length or validator for its stored URL.`

/**
 * Reject a min, max, minLength or maxLength the field's type never checks, as
 * `max: 100` on a string, which would accept any length.
 * @param {{ structure: Record<string, any> }} schemaInstance
 * @param {string} label
 */
export function assertFieldBounds (schemaInstance, label) {
  for (const [fieldName, definition] of Object.entries(schemaInstance.structure)) {
    const type = definition?.type
    const [option] = uncheckedBounds(definition)
    if (option === undefined) continue
    if (type === 'file') throw new Error(refusedFileRuleMessage(fieldName, label, option))
    const instead = BOUND_INSTEAD[type]?.[option]
    const bounds = option.endsWith('Length') ? 'only string, email and uuid fields' : 'only number, integer, epochMilliseconds and epochSeconds fields'
    throw new Error(`Field '${fieldName}' in ${label} declares ${option}, which bounds ${bounds}, so it would limit nothing on this '${type}' field; ${instead ? `declare ${instead}: ${JSON.stringify(definition[option])} instead` : 'remove it'}`)
  }
}
