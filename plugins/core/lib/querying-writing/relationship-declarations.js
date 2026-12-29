import { RestApiConfigurationError } from '../../../../lib/rest-api-errors.js'
import { relationshipReferences } from './schema-helpers.js'

/**
 * Relationship declarations that name another resource, checked once both are
 * registered, in either order, and the one wording a call uses for a
 * relationship whose resource never was.
 */

const label = (owner, relName) => relName === undefined ? `A relationship of '${owner}'` : `Relationship '${owner}.${relName}'`

/**
 * A relationship naming a resource that is not registered; `option` is the relationship option that names it.
 * @param {string | undefined} name
 * @param {{ owner?: string, relName?: string, option?: string }} [where]
 * @returns {RestApiConfigurationError}
 */
export function unregisteredResource (name, { owner, relName, option = 'target' } = {}) {
  const message = owner === undefined
    ? `Related resource type '${name}' is not registered. Add resource '${name}' or correct the relationship that names it.`
    : `${label(owner, relName)} names '${name}' as its ${option}, but no resource '${name}' is registered. Add resource '${name}' or correct ${option}.`
  return new RestApiConfigurationError(message, { subtype: option === 'through' ? 'missing_pivot_resource' : 'related_type_not_found', resourceType: owner, relationship: relName, option })
}

/** The relationship option that names its related resource. */
export const relationshipOption = relDef => relDef?.belongsToPolymorphic ? 'types' : relDef?.belongsTo ? 'belongsTo' : 'target'

/** The registered resource `name`, or the refusal naming the relationship that needs it. */
export function requireRelatedResource (scopes, name, where = {}) {
  const resource = typeof name === 'string' && Object.hasOwn(scopes || {}, name) ? scopes[name] : undefined
  if (!resource?.vars?.schemaInfo) throw unregisteredResource(name, where)
  return resource
}

/**
 * The belongsToPolymorphic of `target` that a reverse relationship's `via` names, which must list `owner`.
 * @param {{ owner: string, relName?: string, target: string, via: string, targetRelationships: Record<string, any> | undefined }} relationship
 * @returns {{ types: string[], typeField: string, idField: string }}
 */
export function viaInverse ({ owner, relName, target, via, targetRelationships }) {
  const inverse = targetRelationships?.[via]?.belongsToPolymorphic
  if (inverse?.types?.includes(owner)) return inverse
  const polymorphic = Object.entries(targetRelationships || {}).filter(([, definition]) => definition?.belongsToPolymorphic).map(([name]) => name)
  const message = inverse
    ? `${label(owner, relName)} has via '${via}', but '${target}.${via}' does not list '${owner}' in its types (${inverse.types.join(', ')}). Add '${owner}' to its types or correct via.`
    : `${label(owner, relName)} has via '${via}', but '${target}' has no belongsToPolymorphic relationship '${via}' (it has: ${polymorphic.join(', ') || 'none'}). Name one of them in via, or declare '${via}' in the relationships of '${target}'.`
  throw new RestApiConfigurationError(message, { subtype: 'invalid_via_relationship', resourceType: owner, relationship: relName, option: 'via' })
}

export function invalidForeignKey ({ owner, relName, target, foreignKey }) {
  return new RestApiConfigurationError(
    `${label(owner, relName)} has foreignKey '${foreignKey}', but '${target}' has no field '${foreignKey}'. Declare '${foreignKey}' on '${target}' (belongsTo: '${owner}') or correct foreignKey.`,
    { subtype: 'invalid_foreign_key', resourceType: owner, relationship: relName, option: 'foreignKey' })
}

function invalidPivotKey ({ owner, relName, through, key, option }) {
  return new RestApiConfigurationError(
    `${label(owner, relName)} goes through '${through}', but '${through}' has no field '${key}' (its ${option}). Declare '${key}' on '${through}' or correct ${option}.`,
    { subtype: 'invalid_foreign_key', resourceType: owner, relationship: relName, option })
}

const keyed = relDef => relDef?.type === 'hasMany' || relDef?.type === 'hasOne'
const namedTarget = relDef => (keyed(relDef) || relDef?.type === 'manyToMany') && typeof relDef.target === 'string' ? relDef.target : undefined
const namedPivot = relDef => relDef?.type === 'manyToMany' && typeof relDef.through === 'string' ? relDef.through : undefined
const targetReferences = relationshipReferences(namedTarget)
const pivotReferences = relationshipReferences(namedPivot)

/**
 * Checks one relationship against the resources it names that are compiled;
 * the others are checked when they register.
 * @param {(name: string) => any} schemaOf - a registered resource's schema info
 * @param {(relationship: { owner: string, relName: string, relDef: any, target: any }) => void} [checkTarget] - further checks against the target
 */
function checkRelationship (schemaOf, owner, relName, relDef, checkTarget) {
  const target = namedTarget(relDef) && schemaOf(relDef.target)
  if (target && keyed(relDef)) {
    if (relDef.via) {
      viaInverse({ owner, relName, target: relDef.target, via: relDef.via, targetRelationships: target.schemaRelationships })
    } else if (typeof relDef.foreignKey === 'string' && !Object.hasOwn(target.schemaStructure || {}, relDef.foreignKey)) {
      throw invalidForeignKey({ owner, relName, target: relDef.target, foreignKey: relDef.foreignKey })
    }
  }
  const pivot = namedPivot(relDef) && schemaOf(relDef.through)
  if (pivot) {
    for (const option of ['foreignKey', 'otherKey']) {
      if (!Object.hasOwn(pivot.schemaStructure || {}, relDef[option])) {
        throw invalidPivotKey({ owner, relName, through: relDef.through, key: relDef[option], option })
      }
    }
  }
  if (target && checkTarget) checkTarget({ owner, relName, relDef, target })
}

/**
 * Refuses a relationship whose `via`, `foreignKey` or pivot keys the resource it
 * names cannot follow, when the later of the two registers: the new resource's
 * own relationships, and those of registered resources that name it.
 * @param {Record<string, any>} resources - the registered resources, the new one compiled
 * @param {string} scopeName - the resource being registered
 * @param {(relationship: { owner: string, relName: string, relDef: any, target: any }) => void} [checkTarget]
 */
export function validateRelationshipReferences (resources, scopeName, checkTarget) {
  const schemaOf = name => Object.hasOwn(resources, name) ? resources[name]?.vars?.schemaInfo : undefined
  const relationships = schemaOf(scopeName)?.schemaRelationships
  for (const [relName, relDef] of Object.entries(relationships || {})) {
    checkRelationship(schemaOf, scopeName, relName, relDef, checkTarget)
  }
  const seen = new Set()
  for (const { owner, relName, relDef } of [...targetReferences(resources, scopeName, relationships), ...pivotReferences(resources, scopeName, relationships)]) {
    const key = `${owner}\0${relName}`
    if (seen.has(key)) continue
    seen.add(key)
    checkRelationship(schemaOf, owner, relName, relDef, checkTarget)
  }
}
