import assert from 'node:assert/strict'
import { storageMode } from './storage-mode.js'
import { RestApiValidationError, RestApiWriteConflictError, RestApiWriteError } from '../../lib/rest-api-errors.js'

export function assertWriteFailure (error, options = {}) {
  assert.ok(error instanceof RestApiWriteError)
  if (options.outcome !== undefined) assert.equal(error.transactionOutcome, options.outcome)
  let cause = error
  while (cause instanceof RestApiWriteError) cause = cause.cause
  if (Object.hasOwn(options, 'cause')) assert.equal(cause, options.cause)
  if (options.type) assert.ok(cause instanceof options.type)
  // The refusal a caller reads: its exact message (a string, or a RegExp) and the fields it names.
  if (options.message !== undefined) {
    if (options.message instanceof RegExp) assert.match(cause.message, options.message)
    else assert.equal(cause.message, options.message)
  }
  if (options.fields !== undefined) assert.deepEqual(cause.details?.fields, options.fields)
  return true
}

/** `error` and each error it was caused by, in order, stopping before a repeat. */
export function causesOf (error) {
  const chain = []
  for (let current = error; current && !chain.includes(current); current = current.cause) chain.push(current)
  return chain
}

/**
 * `error` and each value its own `cause` property holds in turn, down to a thrown non-error (`undefined`,
 * a string) included, stopping before a repeat: for tests whose original failure need not be an Error.
 */
export function causeChainOf (error) {
  const chain = [error]
  for (let current = error; current && typeof current === 'object' && Object.hasOwn(current, 'cause') && !chain.includes(current.cause); current = current.cause) chain.push(current.cause)
  return chain
}

/** The last value of `error`'s cause chain (see causeChainOf): what was first thrown. */
export function rootCauseOf (error) {
  return causeChainOf(error).at(-1)
}

/** The first error of `type` in `error`'s causes, or undefined: the shared form of `error?.cause ?? error`. */
export function refusalOf (error, type) {
  return causesOf(error).find(reason => reason instanceof type)
}

/** An `assert.rejects` check: an error of `type` among the error's causes, holding what `holds` checks when given. */
export const isA = (type, holds = () => true) => error => causesOf(error).some(reason => reason instanceof type && holds(reason))

/**
 * An `assert.rejects` check that the database refused a statement for another
 * transaction (REST_API_WRITE_CONFLICT, a RestApiWriteConflictError for `reason`)
 * and that the driver error it keeps as a cause has one of `codes`.
 * @param {string[]} codes @param {string} [reason]
 */
export const writeConflict = (codes, reason) => error => {
  const chain = causesOf(error)
  const described = chain.map(current => `${current?.name} ${current?.code}: ${current?.message}`).join(' <- ')
  assert.equal(error?.code, 'REST_API_WRITE_CONFLICT', described)
  const refusal = refusalOf(error, RestApiWriteConflictError)
  assert.ok(refusal, described)
  assert.equal(refusal.message, 'Another transaction changed or locked the same records at the same moment, so the database refused this one; retry it')
  if (reason !== undefined) assert.equal(refusal.details.reason, reason)
  assert.ok(chain.some(current => codes.includes(current?.code)), described)
  return true
}

/**
 * An `assert.rejects` check that the refusal is the named rule's: a
 * RestApiValidationError (or `type`) in the error's causes whose
 * `details.fields` holds `field`, with a violation of `rule` on it and a
 * message matching `message` when given. A bare class check would also pass
 * for a later, different refusal.
 * @param {string} field
 * @param {{ rule?: string, message?: RegExp, type?: Function }} [options]
 */
export function refusedAt (field, { rule, message, type = RestApiValidationError } = {}) {
  return error => {
    const failure = refusalOf(error, type)
    assert.ok(failure, `expected a ${type.name}, got ${error?.name}: ${error?.message}`)
    const { fields = [], violations = [] } = failure.details || {}
    assert.ok(fields.includes(field), `expected details.fields to hold ${field}, got ${JSON.stringify(fields)}: ${failure.message}`)
    if (rule) {
      assert.ok(violations.some(violation => violation.field === field && violation.rule === rule),
        `expected a ${rule} violation on ${field}, got ${JSON.stringify(violations)}`)
    }
    if (message) assert.match(failure.message, message)
    return true
  }
}

/**
 * Validates that a response follows JSON:API structure
 */
export function validateJsonApiStructure (response, isCollection = false) {
  assert(response, 'Response should exist')

  if (isCollection) {
    assert(Array.isArray(response.data), 'Response data should be an array for collections')
  } else {
    assert(response.data && typeof response.data === 'object', 'Response data should be an object')
    assert(!Array.isArray(response.data), 'Response data should not be an array for single resources')
  }

  // Validate each resource object
  const resources = isCollection ? response.data : [response.data]
  resources.forEach(resource => {
    assert(resource.type, 'Resource should have a type')
    assert(resource.id, 'Resource should have an id')
    assert(resource.attributes && typeof resource.attributes === 'object', 'Resource should have attributes object')

    if (resource.relationships) {
      assert(typeof resource.relationships === 'object', 'Relationships should be an object')
      Object.values(resource.relationships).forEach(rel => {
        assert(rel.data !== undefined || rel.links !== undefined || rel.meta !== undefined,
          'Relationship should have data, links, or meta')
      })
    }
  })

  if (response.included) {
    assert(Array.isArray(response.included), 'Included should be an array')
    response.included.forEach(resource => {
      assert(resource.type && resource.id, 'Included resources should have type and id')
    })
  }

  const identities = new Set()
  for (const resource of [...resources, ...(response.included || [])]) {
    const identity = JSON.stringify([resource.type, resource.id])
    assert(!identities.has(identity), `Duplicate resource in compound document: ${identity}`)
    identities.add(identity)
  }
}

/**
 * Creates a resource identifier for JSON:API relationships
 */
export function resourceIdentifier (type, id) {
  return { type, id: String(id) }
}

/**
 * Cleans all records from the given tables
 */
export async function cleanTables (knex, tableNames, { storage = storageMode.mode } = {}) {
  if (storage === 'anyapi') {
    const resourceGroups = new Map()

    for (const table of tableNames) {
      const resource = storageMode.getResourceForTable(knex, table)
      if (!resource) continue
      const tenantId = storageMode.getTenantForTable(knex, table)
      const key = `${tenantId}::${resource}`
      if (!resourceGroups.has(key)) {
        resourceGroups.set(key, { resource, tenantId })
      }
    }

    for (const { resource, tenantId } of resourceGroups.values()) {
      await knex('any_records')
        .where({ tenant_id: tenantId, resource })
        .delete()
    }

    for (const table of tableNames) {
      const linkInfo = storageMode.getLinkInfo(knex, table)
      if (linkInfo) await anyApiLinkRows(knex, table).delete()
      if (await knex.schema.hasTable(table)) {
        await knex(table).delete()
      } else if (!storageMode.getResourceForTable(knex, table) && !linkInfo) {
        throw new Error(`Cannot clean unregistered fixture table '${table}'`)
      }
    }
  } else {
    for (const table of tableNames) {
      await knex(table).delete()
    }
  }
}

/**
 * The AnyAPI links a registered link table stands for: its tenant's rows stored
 * under its relationship key or its inverse's, either way round. cleanTables,
 * countRecords and tests that read links directly share this one predicate.
 * @returns {import('knex').Knex.QueryBuilder}
 */
export function anyApiLinkRows (knex, tableName) {
  const linkInfo = storageMode.getLinkInfo(knex, tableName)
  if (!linkInfo) throw new Error(`'${tableName}' is not a registered AnyAPI link table`)
  const tenantId = linkInfo.tenantId || storageMode.defaultTenant
  const keys = [
    linkInfo.relationshipKey || `${tenantId}:${linkInfo.ownerResource}:${linkInfo.relationshipName}`,
    linkInfo.inverseRelationshipKey
  ].filter(Boolean)
  return knex('any_links').where({ tenant_id: tenantId })
    .andWhere(builder => builder.whereIn('relationship', keys).orWhereIn('inverse_relationship', keys))
}

/**
 * Counts records in a table
 */
export async function countRecords (knex, tableName, { storage = storageMode.mode } = {}) {
  if (storage === 'anyapi') {
    const resource = storageMode.getResourceForTable(knex, tableName)
    const linkInfo = storageMode.getLinkInfo(knex, tableName)
    const tenantId = storageMode.getTenantForTable(knex, tableName)
    if (linkInfo) {
      const result = await anyApiLinkRows(knex, tableName).count('* as count').first()
      return parseInt(result?.count ?? 0, 10)
    }
    if (resource) {
      const result = await knex('any_records')
        .where({
          tenant_id: tenantId,
          resource,
        })
        .count('* as count')
        .first()
      return parseInt(result.count)
    }
    const result = await knex(tableName).count('* as count').first()
    return parseInt(result?.count || 0)
  }

  const result = await knex(tableName).count('* as count').first()
  return parseInt(result.count)
}

/**
 * Helper to create a JSON:API document for POST/PUT/PATCH
 */
export function createJsonApiDocument (type, attributes, relationships = {}) {
  const doc = {
    data: {
      type,
      attributes
    }
  }

  if (Object.keys(relationships).length > 0) {
    doc.data.relationships = relationships
  }

  return doc
}

/**
 * Helper to create a relationship object
 */
export function createRelationship (resourceIdentifier) {
  return {
    data: resourceIdentifier
  }
}

/**
 * Helper to create a to-many relationship object
 */
export function createToManyRelationship (resourceIdentifiers) {
  return {
    data: resourceIdentifiers
  }
}

/**
 * Asserts that a resource has specific attributes
 */
export function assertResourceAttributes (resource, expectedAttributes) {
  Object.entries(expectedAttributes).forEach(([key, value]) => {
    assert.deepEqual(resource.attributes[key], value,
      `Attribute ${key} should equal ${JSON.stringify(value)}`)
  })
}

/**
 * Asserts that a resource has a specific relationship
 */
export function assertResourceRelationship (resource, relationshipName, expectedIdentifier) {
  assert(resource.relationships, 'Resource should have relationships')
  assert(resource.relationships[relationshipName], `Resource should have ${relationshipName} relationship`)
  assert.deepEqual(
    resource.relationships[relationshipName].data,
    expectedIdentifier,
    `Relationship ${relationshipName} should match expected identifier`
  )
}

// Counts, per property, the reads of the named resources' schemaInfo while
// `work` runs: { schemaRelationships: 3, versionField: 2, ... }. Every
// property counts, so a scan of every resource through any of them shows.
export async function relationshipReads (api, names, work) {
  const reads = {}
  const published = names.map(name => [name, api.resources[name].vars.schemaInfo])
  for (const [name, schemaInfo] of published) {
    api.resources[name].vars.schemaInfo = new Proxy(schemaInfo, {
      get (target, property, receiver) {
        reads[String(property)] = (reads[String(property)] ?? 0) + 1
        return Reflect.get(target, property, receiver)
      }
    })
  }
  try {
    await work()
  } finally {
    for (const [name, schemaInfo] of published) api.resources[name].vars.schemaInfo = schemaInfo
  }
  return reads
}
