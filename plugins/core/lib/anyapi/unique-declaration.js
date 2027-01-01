import { RestApiConfigurationError, RestApiValidationError } from '../../../../lib/rest-api-errors.js'
import { TYPE_TO_POOL } from './schema-utils.js'
import { UNIQUE_KEY_COUNT, UNIQUE_SCOPE_SLOTS } from './unique-keys.js'

const OPTION_KEYS = new Set(['scope', 'ignoreCase', 'liveWhenNull'])
// A belongsTo field's key is its parent id, which makes the link one-to-one.
const UNIQUE_POOLS = new Set(['string', 'number', 'date', 'belongsTo'])
const SCOPE_POOLS = new Set(['string', 'number', 'boolean', 'date', 'belongsTo'])

const refuse = (resource, fieldName, reason) => {
  const message = `Field '${resource}.${fieldName}' ${reason}`
  return new RestApiValidationError(message, {
    fields: [fieldName],
    violations: [{ field: fieldName, rule: 'unique_declaration', message }]
  })
}

// The slot pool a field is stored in, or null when it has no slot of its own.
const storedPoolOf = definition => {
  if (!definition || typeof definition !== 'object') return null
  if (definition.computed || definition.virtual === true || definition.belongsToPolymorphic) return null
  if (definition.belongsTo) return 'belongsTo'
  if (definition.type === 'id') return null
  return TYPE_TO_POOL.get(definition.type) ?? null
}

const kindOf = definition => ['belongsTo', 'belongsToPolymorphic', 'computed', 'virtual'].find(key => definition?.[key]) || `type '${definition?.type}'`

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Validate the AnyAPI `unique` declarations of a resource's fields.
 * @param {Record<string, any>} schema
 * @param {string} resource
 * @returns {Record<string, { scope: string[], ignoreCase: boolean, liveWhenNull: string | null }>}
 */
export function validateUniqueDeclarations (schema, resource) {
  const declarations = {}
  if (!isPlainObject(schema)) return declarations
  for (const [fieldName, definition] of Object.entries(schema)) {
    const unique = definition?.unique
    if (unique === undefined || unique === false) continue
    if (unique !== true && !isPlainObject(unique)) {
      throw refuse(resource, fieldName, 'declares unique as neither true nor { scope, ignoreCase, liveWhenNull }')
    }
    const options = unique === true ? {} : unique
    const unknown = Object.keys(options).filter(key => !OPTION_KEYS.has(key))
    if (unknown.length) throw refuse(resource, fieldName, `declares unknown unique options: ${unknown.join(', ')}`)

    const pool = storedPoolOf(definition)
    if (!UNIQUE_POOLS.has(pool)) {
      throw refuse(resource, fieldName, `cannot be unique: only stored string, number, integer, date, dateTime and belongsTo fields can, not ${kindOf(definition)}`)
    }
    if (definition.getter || definition.storage?.serialize) {
      throw refuse(resource, fieldName, 'cannot be unique: a getter or storage.serialize makes its stored value differ from the one compared')
    }

    const { scope = [], ignoreCase = false, liveWhenNull = null } = options
    if (typeof ignoreCase !== 'boolean') throw refuse(resource, fieldName, 'declares unique.ignoreCase, which must be a boolean')
    if (ignoreCase && pool !== 'string') throw refuse(resource, fieldName, 'declares unique.ignoreCase, which only text fields take')

    if (!Array.isArray(scope)) throw refuse(resource, fieldName, 'declares unique.scope, which must be an array of field names')
    for (const target of scope) {
      if (typeof target !== 'string' || target === fieldName || !SCOPE_POOLS.has(storedPoolOf(schema[target]))) {
        throw refuse(resource, fieldName, `declares unique.scope '${target}', which is not another stored scalar field of '${resource}'`)
      }
    }
    if (new Set(scope).size !== scope.length) throw refuse(resource, fieldName, 'declares unique.scope with a field listed twice')
    if (scope.length > UNIQUE_SCOPE_SLOTS) throw refuse(resource, fieldName, `declares unique.scope with more than ${UNIQUE_SCOPE_SLOTS} fields`)

    if (liveWhenNull !== null) {
      const pool = typeof liveWhenNull === 'string' && liveWhenNull !== fieldName && Object.hasOwn(schema, liveWhenNull) ? storedPoolOf(schema[liveWhenNull]) : null
      if (!pool || pool === 'json') {
        throw refuse(resource, fieldName, `declares unique.liveWhenNull '${liveWhenNull}', which is not another stored field of '${resource}'`)
      }
    }

    if (Object.keys(declarations).length === UNIQUE_KEY_COUNT) {
      throw refuse(resource, fieldName, `cannot be unique: a resource has at most ${UNIQUE_KEY_COUNT} unique fields`)
    }
    declarations[fieldName] = { scope: [...scope], ignoreCase, liveWhenNull }
  }
  return declarations
}

/**
 * Table storage takes `unique: true` as a one-column unique index; scoped or
 * case-insensitive keys are AnyAPI declarations a table expresses as indexes.
 * @param {Record<string, any> | undefined} schemaStructure
 * @param {string} scopeName
 */
export function assertTableUniqueOptions (schemaStructure, scopeName) {
  for (const [fieldName, definition] of Object.entries(schemaStructure || {})) {
    const unique = definition?.unique
    if (unique === undefined || typeof unique === 'boolean') continue
    throw refuse(scopeName, fieldName, `declares unique as ${JSON.stringify(unique)}, which only AnyAPI storage takes; on table storage declare indexes: [{ columns: [...], unique: true }] in the resource options instead`)
  }
}

const quoted = names => names.map(name => `'${name}'`).join(', ')
// An indexes entry names one column as a string or several in an array, as table storage takes them.
const indexColumns = index => [index.columns ?? []].flat().map(String)

/**
 * Unique indexes, foreign keys and check constraints are table DDL; AnyAPI stores records in shared tables and would
 * keep them as unenforced metadata, so addResource refuses them. Non-unique indexes stay hints AnyAPI may ignore.
 * @param {Record<string, unknown>} scopeOptions @param {string} scopeName
 */
export function assertAnyApiTableConstraints (scopeOptions, scopeName) {
  const refuse = (option, reason) => {
    throw new RestApiConfigurationError(`AnyAPI resource '${scopeName}' declares ${reason}`, { resourceType: scopeName, option })
  }
  const indexes = Array.isArray(scopeOptions.indexes) ? scopeOptions.indexes : []
  const unique = indexes.find(index => index?.unique === true)
  if (unique) {
    const columns = indexColumns(unique)
    const last = columns.at(-1)
    const instead = columns.length > 1
      ? `unique: { scope: [${quoted(columns.slice(0, -1))}] } on '${last}'`
      : `unique: true on '${last}'`
    refuse('indexes', `a unique indexes entry (${columns.join(', ')}), which AnyAPI storage does not enforce: declare ${instead} in its schema instead`)
  }
  if (Array.isArray(scopeOptions.foreignKeys) && scopeOptions.foreignKeys.length) {
    refuse('foreignKeys', 'foreignKeys, which AnyAPI storage does not enforce: declare the link as a belongsTo field instead (table storage creates the foreign key)')
  }
  if (Array.isArray(scopeOptions.checkConstraints) && scopeOptions.checkConstraints.length) {
    refuse('checkConstraints', 'checkConstraints, which AnyAPI storage does not enforce: declare the rule on the field instead (required, enum, min, max, minLength, maxLength)')
  }
}

/**
 * A stored definition without what assertAnyApiTableConstraints refuses, and the labels of what it left out: earlier
 * releases stored them and enforced none, so a server loading such a definition, which it cannot change, drops them.
 * @param {Record<string, any>} scopeOptions
 * @returns {{ options: Record<string, any>, dropped: string[] }}
 */
export function withoutTableConstraints (scopeOptions) {
  const options = { ...scopeOptions }
  const dropped = []
  if (Array.isArray(options.indexes) && options.indexes.some(index => index?.unique === true)) {
    for (const index of options.indexes) {
      if (index?.unique === true) dropped.push(`indexes (${indexColumns(index).join(', ')})`)
    }
    options.indexes = options.indexes.filter(index => index?.unique !== true)
  }
  for (const option of ['foreignKeys', 'checkConstraints']) {
    if (Array.isArray(options[option]) && options[option].length) {
      delete options[option]
      dropped.push(option)
    }
  }
  return { options, dropped }
}
