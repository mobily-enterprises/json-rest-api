import { randomUUID } from 'node:crypto'
import { RestApiValidationError, RestApiVersionConflictError } from '../../../../lib/rest-api-errors.js'
import { resourceNotFound } from '../querying-writing/resource-id-normalization.js'
import { applyDatabaseReadOptions, databaseIdentityExpression } from '../querying-writing/database-value-normalizers.js'
import { RELATIONSHIP_WRITE_BATCH_SIZE } from '../querying-writing/knex-constants.js'

export function hasVersionedInverse (api, relDef) {
  const schemaInfo = api.resources[relDef.target]?.vars.schemaInfo
  return Boolean(schemaInfo?.versionField && Object.values(schemaInfo.schemaRelationships).some(inverse =>
    inverse.through === relDef.through && inverse.foreignKey === relDef.otherKey && inverse.otherKey === relDef.foreignKey))
}

export function assertVersionedRelationshipTransaction (api, relDef, transaction) {
  if (hasVersionedInverse(api, relDef) && (!transaction?.isTransaction || transaction.isCompleted())) {
    throw new RestApiValidationError('Versioned relationship writes require an active transaction', { fields: ['transaction'] })
  }
}

export async function invalidateManyToManyVersions (api, relDef, ids, transaction) {
  if (!hasVersionedInverse(api, relDef) || !ids.length) return
  const adapter = api.knex.helpers.getStorageAdapter(relDef.target)
  const idColumn = adapter.getIdColumn()
  const versionColumn = adapter.translateColumn(api.resources[relDef.target].vars.schemaInfo.versionField)
  const values = [...new Set(ids.map(id => adapter.translateFilterValue('id', id)))]
  for (let offset = 0; offset < values.length; offset += RELATIONSHIP_WRITE_BATCH_SIZE) {
    const batch = values.slice(offset, offset + RELATIONSHIP_WRITE_BATCH_SIZE)
    const cases = []
    const bindings = [idColumn]
    for (const id of batch) {
      cases.push('WHEN ? THEN ?')
      bindings.push(id, randomUUID())
    }
    bindings.push(versionColumn)
    const revisions = transaction.raw(`CASE ?? ${cases.join(' ')} ELSE ?? END`, bindings)
    await adapter.buildBaseQuery({ transaction }).whereIn(idColumn, batch).update({ [versionColumn]: revisions })
  }
}

async function readInverseReferences (state, context) {
  const { adapter, fields } = state
  const selectedFields = []
  for (const field of fields) {
    const column = adapter.translateColumn(field)
    selectedFields.push([field, databaseIdentityExpression(context.transaction, column)])
  }
  const selection = Object.fromEntries(selectedFields)
  return applyDatabaseReadOptions(adapter.buildBaseQuery({ transaction: context.transaction })
    .where(adapter.getIdColumn(), adapter.translateFilterValue('id', context.id)).forUpdate().first(selection))
}

// Each API's inverse version references, by the resource whose writes advance them: found once per published schema,
// so a write reads the references to its own resource, not every resource's relationships.
const inverseReferenceIndexes = new WeakMap()

// Each API's many-to-many relationships by the resources they link, found once
// per published schema, so a delete reads its own resource's, not every
// resource's relationships.
const manyToManyIndexes = new WeakMap()

/** A resource's schema was published, or a resource added or removed: the references are found again. */
export function inverseVersionsChanged (api) {
  inverseReferenceIndexes.delete(api)
  manyToManyIndexes.delete(api)
}

/**
 * The many-to-many relationships that link records of scopeName, in registry
 * order: `links`, those it owns or that target it; `versionedOwners`, those of
 * versioned resources that target it, whose revision a delete advances.
 * @returns {{ links: Array<{ ownerType: string, relName: string, relationship: any }>, versionedOwners: Array<{ ownerType: string, relName: string, relationship: any }> }}
 */
export function manyToManyLinksOf (api, scopeName) {
  let index = manyToManyIndexes.get(api)
  if (!index || !index.get(scopeName)?.links.every(link => linkCurrent(api, link))) manyToManyIndexes.set(api, (index = indexManyToMany(api)))
  return index.get(scopeName) || NO_LINKS
}

// A link is listed while its owner is registered with the schema it was found in: an addResource refused after its
// schema was compiled removes the resource, and an index read in between would list it otherwise.
const linkCurrent = (api, { ownerType, relName, relationship }) =>
  Object.hasOwn(api.resources, ownerType) && api.resources[ownerType].vars.schemaInfo?.schemaRelationships?.[relName] === relationship

const NO_LINKS = Object.freeze({ links: Object.freeze([]), versionedOwners: Object.freeze([]) })

/**
 * A `versionedOwners` entry's relationship as read from its target's side: the
 * owner is the target, and the pivot keys swap.
 * @param {{ ownerType: string, relationship: any }} link
 */
export const versionedOwnerInverse = ({ ownerType, relationship }) =>
  ({ target: ownerType, through: relationship.through, foreignKey: relationship.otherKey, otherKey: relationship.foreignKey })

function indexManyToMany (api) {
  const index = new Map()
  const of = type => {
    let entry = index.get(type)
    if (!entry) index.set(type, (entry = { links: [], versionedOwners: [] }))
    return entry
  }
  for (const [ownerType, owner] of Object.entries(api.resources)) {
    const schemaInfo = owner.vars.schemaInfo
    for (const [relName, relationship] of Object.entries(schemaInfo?.schemaRelationships || {})) {
      if (relationship.type !== 'manyToMany') continue
      const link = Object.freeze({ ownerType, relName, relationship })
      of(ownerType).links.push(link)
      if (relationship.target !== ownerType) of(relationship.target).links.push(link)
      if (schemaInfo.versionField) of(relationship.target).versionedOwners.push(link)
    }
  }
  return index
}

function inverseVersionReferences (api, scopeName, scopeSchemaInfo) {
  let index = inverseReferenceIndexes.get(api)
  if (!index) inverseReferenceIndexes.set(api, (index = new Map()))
  const known = index.get(scopeName)
  // As for linkCurrent: each parent a reference was found in is still registered with that schema.
  if (known?.schemaInfo === scopeSchemaInfo && known.parents.every(([type, schemaInfo]) => api.resources[type]?.vars.schemaInfo === schemaInfo)) {
    return known.references
  }
  const references = findInverseVersionReferences(api, scopeName, scopeSchemaInfo)
  const parents = [...new Set(references.map(reference => reference.parentType))].map(type => [type, api.resources[type].vars.schemaInfo])
  index.set(scopeName, { schemaInfo: scopeSchemaInfo, references, parents })
  return references
}

function findInverseVersionReferences (api, scopeName, scopeSchemaInfo) {
  const references = []
  for (const [parentType, parent] of Object.entries(api.resources)) {
    const schemaInfo = parent.vars.schemaInfo
    if (!schemaInfo?.versionField) continue
    for (const relationship of Object.values(schemaInfo.schemaRelationships)) {
      if (!api.anyapi && relationship.type === 'manyToMany' && relationship.through === scopeName) {
        references.push({ parentType, idField: relationship.foreignKey, valueField: relationship.otherKey })
        continue
      }
      if (!['hasMany', 'hasOne'].includes(relationship.type) || relationship.target !== scopeName) continue
      if (relationship.via) {
        const inverse = scopeSchemaInfo.schemaRelationships[relationship.via]?.belongsToPolymorphic
        if (inverse?.types.includes(parentType)) references.push({ parentType, idField: inverse.idField, typeField: inverse.typeField })
      } else if (relationship.foreignKey) references.push({ parentType, idField: relationship.foreignKey })
    }
  }
  return Object.freeze(references.map(reference => Object.freeze(reference)))
}

/**
 * Resource types whose revision a write to scopeName can advance.
 * @returns {Set<string>}
 */
export function inverseVersionTypes (api, scopeName, scopeSchemaInfo) {
  return new Set(inverseVersionReferences(api, scopeName, scopeSchemaInfo).map(reference => reference.parentType))
}

// Capture actual stored references after authorization; hooks/setters may change the input.
export async function captureInverseVersions ({ api, helpers, context, scopeName, isCreate = false }) {
  const references = inverseVersionReferences(api, scopeName, context.schemaInfo)
  if (!references.length) return undefined
  const fields = new Set()
  for (const { idField, typeField, valueField } of references) {
    if (idField) fields.add(idField)
    if (typeField) fields.add(typeField)
    if (valueField) fields.add(valueField)
  }
  const state = { references, fields: [...fields], adapter: helpers.getStorageAdapter(scopeName) }
  state.before = isCreate ? undefined : await readInverseReferences(state, context)
  return state
}

export async function invalidateInverseVersions ({ state, context, helpers, api, isDelete = false }) {
  if (!state) return
  const after = isDelete ? undefined : await readInverseReferences(state, context)
  const targets = new Map()
  for (const { parentType, idField, typeField, valueField } of state.references) {
    const readParentId = record => {
      if (!record) return null
      if (typeField && record[typeField] !== parentType) return null
      return record[idField]
    }
    const oldId = readParentId(state.before)
    const newId = readParentId(after)
    const valueUnchanged = !valueField || state.before?.[valueField] === after?.[valueField]
    if (oldId === newId && valueUnchanged) continue
    for (const id of [oldId, newId]) {
      if (id !== null && id !== undefined) targets.set(JSON.stringify([parentType, id]), { parentType, id })
    }
  }
  // Update parents in a stable order so concurrent writes acquire locks in the same order.
  const orderedTargets = [...targets].sort(([left], [right]) => left.localeCompare(right))
  for (const [, { parentType, id }] of orderedTargets) {
    const adapter = helpers.getStorageAdapter(parentType)
    const field = api.resources[parentType].vars.schemaInfo.versionField
    // An old dangling reference or a parent deleted in this transaction needs no revision.
    await adapter.buildBaseQuery({ transaction: context.transaction })
      .where(adapter.getIdColumn(), adapter.translateFilterValue('id', id))
      .update({ [adapter.translateColumn(field)]: randomUUID() })
  }
}

const expectedVersionRefusal = (rule, message) => new RestApiValidationError(message, {
  fields: ['expectedVersion'], violations: [{ field: 'expectedVersion', rule, message }]
})

/**
 * Refuses an expectedVersion that cannot apply, naming which mistake it is: a
 * resource without a versionField, a create, or a malformed token.
 * @param {{ expectedVersion: unknown, field: string | undefined, scopeName: string, creates?: boolean }} request
 */
function checkExpectedVersion ({ expectedVersion, field, scopeName, creates = false }) {
  if (expectedVersion === undefined) return
  if (!field) {
    throw expectedVersionRefusal('expected_version_unversioned', `Resource '${scopeName}' has no versionField; declare versionField to use expectedVersion`)
  }
  if (creates) {
    throw expectedVersionRefusal('expected_version_create', 'expectedVersion applies only to an existing record; omit it when creating one')
  }
  if (typeof expectedVersion !== 'string' || !expectedVersion.length || expectedVersion.length > 128) {
    throw expectedVersionRefusal('expected_version_token', 'expectedVersion must be a non-empty string of at most 128 characters')
  }
}

// Revision tokens use byte equality, independent of column collation: the condition for each Knex client that has one.
const pgEquals = "convert_to(??, 'UTF8') = convert_to(?, 'UTF8')"
const mysqlEquals = 'CAST(?? AS BINARY) = CAST(? AS BINARY)'
const sqliteEquals = 'CAST(?? AS BLOB) = CAST(? AS BLOB)'
const REVISION_EQUALS = {
  pg: pgEquals, postgresql: pgEquals, mysql2: mysqlEquals, mysql: mysqlEquals, 'better-sqlite3': sqliteEquals, sqlite3: sqliteEquals
}
const REVISION_CLIENTS = Object.keys(REVISION_EQUALS)

/**
 * Refuses a versioned resource on a Knex client with no conditional revision, when the resource is added: the
 * client name is in the Knex configuration, so every expectedVersion write would otherwise fail at request time.
 * @param {{ versionField?: string }} schemaInfo @param {string} scopeName @param {any} knex
 */
export function assertVersionedClient (schemaInfo, scopeName, knex) {
  if (!schemaInfo?.versionField || !knex) return
  const client = knex.client?.config?.client
  if (Object.hasOwn(REVISION_EQUALS, client)) return
  throw new Error(`versionField in '${scopeName}' needs conditional revisions, which json-rest-api implements for the Knex clients ${REVISION_CLIENTS.slice(0, -1).join(', ')} and ${REVISION_CLIENTS.at(-1)}; client '${client}' is unverified. Use one of those clients, or remove versionField.`)
}

// Called after resource authorization, within the transaction containing the write.
export async function advanceResourceVersion ({ scopeName, context, helpers, expectedVersion, nextVersion = randomUUID() }) {
  const field = context.schemaInfo.versionField
  checkExpectedVersion({ expectedVersion, field, scopeName })
  if (!field) return undefined
  if (!context.transaction) throw new Error('Versioned writes require a transaction')

  const adapter = helpers.getStorageAdapter(scopeName)
  const column = adapter.translateColumn(field)
  const query = adapter.buildBaseQuery({ transaction: context.transaction })
    .where(adapter.getIdColumn(), adapter.translateFilterValue('id', context.id))
  if (expectedVersion !== undefined) {
    const client = context.transaction.client.config.client
    if (!Object.hasOwn(REVISION_EQUALS, client)) throw new Error(`Conditional revisions are not implemented for database client '${client}'`)
    query.whereRaw(REVISION_EQUALS[client], [column, expectedVersion])
  }
  const matched = await query.update({ [column]: nextVersion })
  if (!matched) {
    // Without a condition the row can only have gone: a concurrent delete.
    if (expectedVersion === undefined) throw resourceNotFound(scopeName, context.id)
    throw new RestApiVersionConflictError({ resourceType: scopeName, resourceId: context.id })
  }
  return nextVersion
}

export function initializeResourceVersion ({ context, expectedVersion, scopeName = context.scopeName }) {
  const field = context.schemaInfo.versionField
  checkExpectedVersion({ expectedVersion, field, scopeName, creates: context.method === 'post' })
  if (!field) return undefined
  const attributes = context.inputRecord?.data?.attributes
  if (context.method !== 'delete' && attributes && Object.hasOwn(attributes, field)) {
    throw new RestApiValidationError(`'${field}' is managed by the library; leave it out of the write`, { fields: [`data.attributes.${field}`] })
  }
  const state = { field, expectedVersion, nextVersion: randomUUID() }
  const data = context.inputRecord?.data
  if (context.method !== 'delete' && data && typeof data === 'object' && !Array.isArray(data) &&
    (attributes === undefined || (attributes && typeof attributes === 'object' && !Array.isArray(attributes)))) {
    context.inputRecord = { ...context.inputRecord, data: { ...data, attributes: { ...attributes, [field]: state.nextVersion } } }
  }
  return state
}

export async function applyResourceVersion ({ state, context, helpers, scopeName, isCreate = false }) {
  if (!state) return
  if (isCreate) {
    if (state.expectedVersion !== undefined) {
      throw resourceNotFound(scopeName, context.id)
    }
  } else {
    await advanceResourceVersion({ scopeName, context, helpers, expectedVersion: state.expectedVersion, nextVersion: state.nextVersion })
  }
  if (context.method !== 'delete') context.inputRecord.data.attributes[state.field] = state.nextVersion
}
