import { RestApiValidationError } from '../../../../lib/rest-api-errors.js'
import { relationshipReferences } from '../querying-writing/schema-helpers.js'

const keyedReverse = relationship => ['hasMany', 'hasOne'].includes(relationship?.type) &&
  !relationship.via && typeof relationship.target === 'string' && typeof relationship.foreignKey === 'string'

const keyedReverseReferences = relationshipReferences(relationship => keyedReverse(relationship) ? relationship.target : undefined)

const refuse = ({ owner, relName, relationship, belongsTo, field }) => {
  const message = `${relationship.type} relationship '${owner}.${relName}' cannot use foreignKey '${relationship.foreignKey}' on AnyAPI storage: ` +
    `'${relationship.target}.${relationship.foreignKey}' belongs to '${belongsTo}', and AnyAPI links a belongsTo to the type it names, ` +
    `so the relationship would never find a '${relationship.target}'. Key it by a field of '${relationship.target}' that belongs to '${owner}'.`
  return new RestApiValidationError(message, {
    fields: [field],
    violations: [{ field, rule: 'reverse_relationship_key', message }]
  })
}

/**
 * Refuse a hasMany/hasOne keyed by a belongsTo field naming another type, in either registration order.
 * @param {Record<string, any>} resources - api.resources, including the one being registered
 * @param {string} scopeName - the resource being registered
 */
export function validateReverseRelationshipKeys (resources, scopeName) {
  const schemaOf = name => resources[name]?.vars?.schemaInfo
  const check = (owner, relName, relationship, field) => {
    const belongsTo = schemaOf(relationship.target)?.schemaStructure?.[relationship.foreignKey]?.belongsTo
    if (typeof belongsTo === 'string' && belongsTo !== owner) throw refuse({ owner, relName, relationship, belongsTo, field })
  }
  for (const [relName, relationship] of Object.entries(schemaOf(scopeName)?.schemaRelationships || {})) {
    if (keyedReverse(relationship)) check(scopeName, relName, relationship, relName)
  }
  for (const { owner, relName, relDef } of keyedReverseReferences(resources, scopeName, schemaOf(scopeName)?.schemaRelationships)) {
    check(owner, relName, relDef, relDef.foreignKey)
  }
}
