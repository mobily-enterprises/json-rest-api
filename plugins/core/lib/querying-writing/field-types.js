import { Buffer } from 'node:buffer'
import { addType, addValidator } from 'json-rest-schema'

// A domain with a dot that is neither its first nor its last character. The
// first dot after the domain's first character is the only split tried, so a
// failing value costs one pass, where /@[^\s@]+\.[^\s@]+$/ tries every dot.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/
// RFC 5321's longest path, checked before the pattern runs.
const EMAIL_MAX_LENGTH = 254
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const TEXT_SEARCH_OPERATORS = new Set(['like', 'contains', 'startswith', 'endswith'])

// Partial-match filters search fragments of a value, not whole values.
const isTextSearch = definition => TEXT_SEARCH_OPERATORS.has(String(definition?.filterOperator).toLowerCase())

const formattedStringType = (pattern, format, maxLength) => {
  const type = (context) => {
    if (typeof context.value !== 'string') context.throwTypeError()
    const value = context.definition.noTrim ? context.value : context.value.trim()
    if (!isTextSearch(context.definition) && ((maxLength !== undefined && value.length > maxLength) || !pattern.test(value))) context.throwTypeError()
    return value
  }
  type.toJsonSchema = ({ definition }) => isTextSearch(definition)
    ? { type: 'string' }
    : { type: 'string', format, pattern: pattern.source, ...(maxLength === undefined ? {} : { maxLength }) }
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
  if (text === undefined) context.throwTypeError()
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
  addType('email', formattedStringType(EMAIL_PATTERN, 'email', EMAIL_MAX_LENGTH))
  addType('uuid', formattedStringType(UUID_PATTERN, 'uuid'))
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
 * @param {{ structure: Record<string, any>, types: Record<string, unknown> }} schema
 * @param {string} label
 */
export function assertKnownFieldTypes (schema, label) {
  for (const [fieldName, definition] of Object.entries(schema.structure)) {
    const type = definition?.type
    if (typeof type === 'string' && !Object.hasOwn(schema.types, type)) {
      throw new Error(`Field '${fieldName}' in ${label} has unknown type '${type}'`)
    }
  }
}
