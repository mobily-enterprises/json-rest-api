import { assertScalarQueryField } from '../querying-writing/field-utils.js'
import { RestApiConfigurationError, RestApiValidationError } from '../../../../lib/rest-api-errors.js'
import { getOperationDiagnosticContext } from '../../../../lib/error-context.js'
import { logLevelWrites } from '../../../../lib/log-levels.js'
// Cross-table search helper functions that enable filtering across related database tables

/**
 * Validates that a field exists and is indexed for cross-table search
 *
 * @async
 * @param {Object} scopes - All registered resources containing schema and relationship definitions
 * @param {Object} log - Logger instance for debug and trace output
 * @param {string} targetScopeName - The scope containing the field to validate
 * @param {string} fieldName - The field name to check
 * @param {Set<string>} [searchedScopes=new Set()] - Internal parameter to prevent circular references
 * @returns {Promise<void>}
 * @throws {Error} If scope not found, field not found, field not indexed, or circular reference detected
   */
const pathError = message => new RestApiConfigurationError(message, { subtype: 'invalid_search_path' })

export const validateCrossTableField = async (scopes, log, targetScopeName, fieldName, searchedScopes = new Set(), { path, from } = {}) => {
  if (logLevelWrites(log, 'trace')) log.trace('[VALIDATE] Starting validateCrossTableField:', { targetScopeName, fieldName, searchedScopes: Array.from(searchedScopes) })

  if (searchedScopes.has(targetScopeName)) {
    throw pathError(`Circular cross-table path${path ? ` '${path}' from '${from}'` : ''}: ${[...searchedScopes, targetScopeName].join(' -> ')} returns to a resource it has passed. ` +
      `Filter on the field of '${targetScopeName}' directly or name a path that visits each resource once.`)
  }

  log.trace('[VALIDATE] Getting target schema for:', targetScopeName)
  let targetSchemaInstance
  try {
    targetSchemaInstance = scopes[targetScopeName].vars.schemaInfo.schemaInstance
    if (logLevelWrites(log, 'trace')) log.trace('[VALIDATE] Got target schema:', { scopeName: targetScopeName, schemaKeys: Object.keys(targetSchemaInstance || {}) })
  } catch (error) {
    throw Object.assign(pathError(`Target scope '${targetScopeName}' not found`), { cause: error })
  }

  if (!targetSchemaInstance) {
    log.trace('[VALIDATE] Target schema is null/undefined')
    throw pathError(`Target scope '${targetScopeName}' has no schema`)
  }

  const fieldDef = targetSchemaInstance.structure[fieldName]
  log.trace('[VALIDATE] Field lookup result:', { fieldName, fieldExists: !!fieldDef })
  if (!fieldDef) {
    throw pathError(`Field '${fieldName}' not found in scope '${targetScopeName}'`)
  }

  assertScalarQueryField(fieldDef, `${targetScopeName}.${fieldName}`, 'filter')

  log.trace('[VALIDATE] Checking indexed status:', { fieldName, indexed: fieldDef.indexed })
  if (!fieldDef.indexed) {
    throw pathError(`Field '${targetScopeName}.${fieldName}' is not indexed. Add 'indexed: true' to allow cross-table search`)
  }

  log.trace('[VALIDATE] Validation successful for field:', `${targetScopeName}.${fieldName}`)
}

// A join chain depends only on the schemas of the resources it passes through, so each is kept with the
// schemaInfo objects it read and reused while every one of them is still its resource's: compiling a
// resource again replaces its schemaInfo. Refusals are not kept: each call refuses, and logs, again.
const joinChains = new WeakMap()
const schemaInfoOf = (scopes, scopeName) => scopes[scopeName]?.vars?.schemaInfo
const freezeDeep = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const entry of Object.values(value)) freezeDeep(entry)
  }
  return value
}

/**
 * Builds a chain of SQL JOINs to reach a field in a related table
 *
 * @async
 * @param {Object} scopes - All registered resources containing schema and relationship definitions
 * @param {Object} log - Logger instance for debug and trace output
 * @param {string} fromScopeName - Starting scope (e.g., 'articles')
 * @param {string} targetPath - Dot-separated path to target field (e.g., 'author.company.name')
 * @param {Set<string>} [searchedScopes=new Set()] - Internal parameter to prevent circular references
 * @returns {Promise<Object>} JOIN information for query builder
 * @throws {Error} If path is invalid or relationships not properly configured
   */
export const buildJoinChain = async (scopes, log, fromScopeName, targetPath, searchedScopes) => {
  log.trace('[BUILD-JOIN] Starting buildJoinChain:', { fromScopeName, targetPath })
  if (searchedScopes || !targetPath.includes('.')) return composeJoinChain(scopes, log, fromScopeName, targetPath, searchedScopes || new Set())

  const fromSchemaInfo = schemaInfoOf(scopes, fromScopeName)
  const chains = fromSchemaInfo && typeof fromSchemaInfo === 'object' ? joinChains.get(fromSchemaInfo) : undefined
  const known = chains?.get(targetPath)
  if (known && known.reads.every(([scopeName, schemaInfo]) => schemaInfoOf(scopes, scopeName) === schemaInfo)) {
    log.trace('[BUILD-JOIN] Reusing the join chain built from these schemas:', { fromScopeName, targetPath })
    return known.joinInfo
  }

  const reads = new Set([fromScopeName])
  const joinInfo = freezeDeep(await composeJoinChain(scopes, log, fromScopeName, targetPath, new Set(), reads))
  if (fromSchemaInfo && typeof fromSchemaInfo === 'object') {
    if (!chains) joinChains.set(fromSchemaInfo, new Map())
    joinChains.get(fromSchemaInfo).set(targetPath, { reads: [...reads].map(scopeName => [scopeName, schemaInfoOf(scopes, scopeName)]), joinInfo })
  }
  return joinInfo
}

const composeJoinChain = async (scopes, log, fromScopeName, targetPath, searchedScopes, reads = new Set()) => {
  const pathSegments = targetPath.split('.')
  if (pathSegments.length < 2) {
    throw pathError(`Invalid cross-table path '${targetPath}'. Must contain at least 'scope.field'`)
  }

  const targetFieldName = pathSegments[pathSegments.length - 1]
  const relationshipPath = pathSegments.slice(0, -1)

  log.trace('[BUILD-JOIN] Parsed path:', { relationshipPath, targetFieldName })

  const joinChain = []
  let currentScope = fromScopeName

  for (let i = 0; i < relationshipPath.length; i++) {
    const targetScope = relationshipPath[i]

    log.trace('[BUILD-JOIN] Looking for direct relationship:', { from: currentScope, to: targetScope })

    if (searchedScopes.has(currentScope)) {
      throw pathError(`Circular cross-table path '${targetPath}' from '${fromScopeName}': ${[...searchedScopes, currentScope].join(' -> ')} returns to a resource it has passed. ` +
        'Name a path that visits each resource once.')
    }
    searchedScopes.add(currentScope)
    reads.add(targetScope)
    if (!scopes[targetScope]?.vars?.schemaInfo) {
      throw pathError(`Cross-table path '${targetPath}' from '${fromScopeName}' passes through '${targetScope}', which is not a registered resource. Add resource '${targetScope}' or correct the path.`)
    }

    const schemaInfo = scopes[currentScope].vars.schemaInfo
    const currentSchema = schemaInfo.schemaInstance
    const currentRelationships = schemaInfo.schemaRelationships

    let foundRelationship = null
    let relationshipType = null
    let relationshipField = null

    const hasEstablishedPath = Object.values(currentRelationships || {}).some(rel => rel.type === 'hasMany' && rel.target === targetScope) ||
      Object.values(currentSchema.structure).some(field => field.belongsTo === targetScope)

    // A hasMany to the segment's resource, or a manyToMany when no hasMany or belongsTo reaches it.
    const joinsTarget = (relName, relDef) => (relDef.type === 'hasMany' && relDef.target === targetScope) ||
      (relDef.type === 'manyToMany' && (relDef.target || relName) === targetScope && !hasEstablishedPath)

    // Path segments name resources, so a resource reached two ways cannot say which one to join.
    const candidates = [
      ...Object.entries(currentRelationships || {}).filter(([relName, relDef]) => joinsTarget(relName, relDef)).map(([relName]) => relName),
      ...Object.entries(currentSchema.structure).filter(([, field]) => field.belongsTo === targetScope).map(([fieldName]) => fieldName)
    ]
    if (candidates.length > 1) {
      throw pathError(`Ambiguous cross-table path '${targetPath}' from '${currentScope}': ${candidates.join(', ')} reach '${targetScope}'`)
    }

    if (currentRelationships) {
      for (const [relName, relDef] of Object.entries(currentRelationships)) {
        if (joinsTarget(relName, relDef)) {
          if (relDef.via) {
            const targetRelationships = scopes[targetScope].vars.schemaInfo.schemaRelationships
            const viaRel = targetRelationships?.[relDef.via]

            if (viaRel?.belongsToPolymorphic) {
              const { typeField, idField } = viaRel.belongsToPolymorphic
              foundRelationship = targetScope
              relationshipType = 'hasManyPolymorphic'
              relationshipField = { typeField, idField, via: relDef.via }
              log.trace('[BUILD-JOIN] Found polymorphic hasMany relationship:', {
                relName, targetScope, via: relDef.via, typeField, idField
              })
              break
            }
          }

          if (relDef.through) {
            foundRelationship = targetScope
            relationshipType = 'manyToMany'
            relationshipField = {
              relationshipName: relName,
              through: relDef.through,
              foreignKey: relDef.foreignKey,
              otherKey: relDef.otherKey
            }
            log.trace('[BUILD-JOIN] Found many-to-many relationship:', {
              relName,
              targetScope,
              through: relDef.through,
              foreignKey: relDef.foreignKey,
              otherKey: relDef.otherKey
            })
            break
          }

          foundRelationship = targetScope
          relationshipType = 'hasMany'
          relationshipField = relDef.foreignKey
          if (!relationshipField) {
            const error = pathError(`Missing foreignKey in hasMany relationship '${relName}' for scope '${currentScope}'`)
            try {
              await log.error('[BUILD-JOIN] Missing foreignKey in hasMany relationship:', {
                ...getOperationDiagnosticContext({}, { phase: 'crossTableJoin', method: 'buildJoinChain', scopeName: currentScope }), relName, error
              })
            } catch { /* The configuration error remains primary. */ }
            throw error
          }
          log.trace('[BUILD-JOIN] Found hasMany relationship:', { relName, targetScope, foreignKey: relationshipField })
          break
        }
      }
    }

    if (!foundRelationship) {
      for (const [fieldName, fieldDef] of Object.entries(currentSchema.structure)) {
        if (fieldDef.belongsTo === targetScope) {
          foundRelationship = targetScope
          relationshipType = 'belongsTo'
          relationshipField = fieldName
          log.trace('[BUILD-JOIN] Found belongsTo relationship:', { fieldName, targetScope })
          break
        }
      }
    }

    if (!foundRelationship) {
      throw pathError(
        `No searchable relationship from '${currentScope}' to '${targetScope}' in path '${targetPath}'. ` +
        `Declare a belongsTo field of '${currentScope}' naming '${targetScope}', or a hasMany or manyToMany relationship to it.`
      )
    }

    const sourceTableName = scopes[currentScope].vars.schemaInfo.tableName
    const targetTableName = scopes[targetScope].vars.schemaInfo.tableName

    if (relationshipType === 'manyToMany') {
      const { relationshipName, through, foreignKey, otherKey } = relationshipField
      reads.add(through)
      if (!scopes[through]?.vars?.schemaInfo) {
        throw pathError(`Cross-table path '${targetPath}' from '${fromScopeName}' goes through '${through}', which is not a registered resource. Add resource '${through}' or correct the relationship's through.`)
      }
      const pivotTableName = scopes[through].vars.schemaInfo.tableName || through
      const previousAlias = i === 0 ? sourceTableName : joinChain.at(-1).joinAlias

      const pivotAlias = `${currentScope}_to_${through}_${through}`
      const pivotJoinCondition = `${previousAlias}.id = ${pivotAlias}.${foreignKey}`

      joinChain.push({
        targetTableName: pivotTableName,
        joinAlias: pivotAlias,
        joinCondition: pivotJoinCondition,
        isOneToMany: true,
        isPolymorphic: false,
        relationshipField: foreignKey,
        relationshipType: 'manyToMany_pivot',
        sourceScopeName: currentScope,
        relationshipName,
        foreignKey,
        otherKey,
        targetScopeName: through
      })

      const targetAlias = `${through}_to_${targetScope}_${targetScope}`
      const targetJoinCondition = `${pivotAlias}.${otherKey} = ${targetAlias}.id`

      joinChain.push({
        targetTableName,
        joinAlias: targetAlias,
        joinCondition: targetJoinCondition,
        isOneToMany: false,
        isPolymorphic: false,
        relationshipField: otherKey,
        relationshipType: 'manyToMany_target',
        targetScopeName: targetScope
      })
    } else {
      const joinAlias = `${currentScope}_to_${targetScope}_${targetScope}`

      let joinCondition
      if (relationshipType === 'hasManyPolymorphic') {
        const { typeField, idField } = relationshipField
        const previousAlias = i === 0 ? sourceTableName : joinChain.at(-1).joinAlias
        joinCondition = `${joinAlias}.${typeField} = '${currentScope}' AND ${joinAlias}.${idField} = ${previousAlias}.id`
      } else if (relationshipType === 'hasMany') {
        const previousAlias = i === 0 ? sourceTableName : joinChain.at(-1).joinAlias
        joinCondition = `${previousAlias}.id = ${joinAlias}.${relationshipField}`
      } else {
        const previousAlias = i === 0 ? sourceTableName : joinChain.at(-1).joinAlias
        joinCondition = `${previousAlias}.${relationshipField} = ${joinAlias}.id`
      }

      joinChain.push({
        targetTableName,
        joinAlias,
        joinCondition,
        isOneToMany: relationshipType === 'hasMany' || relationshipType === 'hasManyPolymorphic',
        isPolymorphic: relationshipType === 'hasManyPolymorphic',
        relationshipField,
        relationshipType,
        targetScopeName: targetScope
      })
    }

    currentScope = targetScope
  }

  const finalScope = relationshipPath[relationshipPath.length - 1]
  await validateCrossTableField(scopes, log, finalScope, targetFieldName, searchedScopes, { path: targetPath, from: fromScopeName })

  if (joinChain.length === 0) {
    throw pathError(`Invalid path '${targetPath}': no relationships to traverse`)
  }

  const lastJoin = joinChain[joinChain.length - 1]

  if (joinChain.length > 1) {
    return {
      targetTableName: lastJoin.targetTableName,
      joinAlias: lastJoin.joinAlias,
      joinCondition: joinChain.map(j => j.joinCondition).join(' AND '),
      targetField: targetFieldName,
      isOneToMany: joinChain.some(j => j.isOneToMany),
      isMultiLevel: true,
      joinChain,
      targetScopeName: finalScope
    }
  } else {
    return {
      joinAlias: lastJoin.joinAlias,
      targetTableName: lastJoin.targetTableName,
      sourceField: lastJoin.relationshipField,
      targetField: targetFieldName,
      joinCondition: lastJoin.joinCondition,
      isOneToMany: lastJoin.isOneToMany,
      isPolymorphic: lastJoin.isPolymorphic,
      targetScopeName: lastJoin.targetScopeName || finalScope
    }
  }
}

// Search paths waiting for a resource they pass through, per resource collection, by that resource's name.
const pendingPaths = new WeakMap()
const quietLog = { trace () {}, debug () {}, info () {}, warn () {}, error () {} }
const searchPaths = schemaInfo => Object.entries(schemaInfo?.searchSchemaStructure || {}).flatMap(([alias, definition]) =>
  !definition || typeof definition !== 'object' || definition.polymorphicField
    ? []
    : [definition.actualField, ...(Array.isArray(definition.oneOf) ? definition.oneOf : [])]
        .filter(path => typeof path === 'string' && path.includes('.'))
        .map(path => ({ alias, path })))

/**
 * Builds each dotted search path (`actualField`, `oneOf`) of the resource met
 * once every resource it passes through is registered, and refuses a path no
 * request could follow, naming its filter. A path through a resource not yet
 * registered waits for it; resources register in any order.
 * @param {Record<string, any>} resources - the registered resources, the new one compiled
 * @param {string} scopeName - the resource being registered
 */
export async function validateSearchPaths (resources, scopeName) {
  if (!pendingPaths.has(resources)) pendingPaths.set(resources, new Map())
  const pending = pendingPaths.get(resources)
  // Kept until every check passes: a refused registration leaves them for its next attempt.
  const waiting = pending.get(scopeName) || []
  const schemaInfo = resources[scopeName]?.vars?.schemaInfo
  // A wait is kept only while its resource still declares that path (storage may republish the schema).
  const declares = ({ owner, alias, path }) => searchPaths(resources[owner]?.vars?.schemaInfo).some(entry => entry.alias === alias && entry.path === path)
  const checks = [
    ...searchPaths(schemaInfo).map(entry => ({ ...entry, owner: scopeName })),
    ...waiting.filter(declares)
  ]
  for (const check of checks) {
    let missing
    // The resources the walk looks up that are not registered: the path waits for the first.
    const lookups = new Proxy(resources, {
      get (target, name) {
        if (typeof name === 'string' && !target[name]?.vars?.schemaInfo) missing ??= name
        return target[name]
      }
    })
    try {
      await buildJoinChain(lookups, quietLog, check.owner, check.path)
    } catch (error) {
      if (missing !== undefined) {
        if (!pending.has(missing)) pending.set(missing, [])
        pending.get(missing).push(check)
        continue
      }
      const prefix = `Search filter '${check.owner}.${check.alias}' (path '${check.path}'): `
      const option = `searchSchema.${check.alias}`
      if (error instanceof RestApiValidationError) {
        throw new RestApiValidationError(prefix + error.message, {
          fields: [option],
          violations: error.details.violations.map(violation => ({ ...violation, field: option, message: prefix + violation.message }))
        })
      }
      if (error instanceof RestApiConfigurationError) {
        throw new RestApiConfigurationError(prefix + error.message, { subtype: error.subtype, resourceType: check.owner, option })
      }
      throw error
    }
  }
  pending.delete(scopeName)
}
