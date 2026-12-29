import { assertKnownSortFields, buildEffectiveSortList } from '../lib/querying/query-field-sort-helpers.js'
import { capabilitiesProvisional } from '../lib/querying-writing/database-capabilities.js'
import { RestApiValidationError } from '../../../lib/rest-api-errors.js'
import { windowIncludeUnsupported } from '../lib/querying/knex-window-queries.js'

export function validateIncludeConfigurations ({ api, context, scopes }) {
  const { scopeName, scopeOptions, schemaInfo } = context
  const maxLimit = scopeOptions.queryMaxLimit !== undefined
    ? scopeOptions.queryMaxLimit
    : scopes[scopeName]?.vars?.queryMaxLimit

  const windowed = []
  for (const [relName, relDef] of Object.entries(schemaInfo.outputRelationships)) {
    const limit = relDef.include?.limit
    // Without a limit no list is cut, so no window query runs.
    if (relDef.include?.strategy === 'window' && limit !== null && limit !== false) windowed.push(`${scopeName}.${relName}`)
    if (limit !== undefined && limit !== null && limit !== false) {
      if (!Number.isInteger(limit) || limit < 0) {
        throw new Error(`Invalid include limit for ${scopeName}.${relName}: expected a non-negative integer, null or false`)
      }
      if (maxLimit && limit > maxLimit) {
        throw new Error(`Invalid include limit for ${scopeName}.${relName}: limit (${limit}) exceeds queryMaxLimit (${maxLimit})`)
      }
    }

    const orderBy = relDef.include?.orderBy
    if (orderBy !== undefined && orderBy !== null) {
      if (!Array.isArray(orderBy)) {
        throw new Error(`Invalid include orderBy for ${scopeName}.${relName}: orderBy must be an array`)
      }
      buildEffectiveSortList(orderBy)
    }
  }

  // Refused only when the database is known to lack window functions. Before it first answers its
  // support is unknown, and a database that turns out to lack them refuses each window include then.
  const capabilities = api?.knex?.capabilities
  if (windowed.length && capabilities?.windowFunctions === false && !capabilitiesProvisional(capabilities)) {
    throw windowIncludeUnsupported(capabilities, windowed[0])
  }
}

/**
 * Checks a relationship's include orderBy against its target's fields, once
 * the target is registered (see validateRelationshipReferences).
 * @param {{ owner: string, relName: string, relDef: any, target: any }} relationship
 */
export function checkIncludeOrder ({ owner, relName, relDef, target }) {
  const orderBy = relDef.include?.orderBy
  if (!Array.isArray(orderBy)) return
  const where = `${owner}.${relName}`
  try {
    buildEffectiveSortList(orderBy, { schemaInfo: target })
  } catch (error) {
    if (!(error instanceof RestApiValidationError)) throw error
    const message = `Invalid include orderBy for ${where}: ${error.message} Sort the included '${relDef.target}' by a public, scalar field.`
    const field = `relationships.${relName}.include.orderBy`
    throw new RestApiValidationError(message, { fields: [field], violations: error.details.violations.map(violation => ({ ...violation, field, message })) })
  }
  assertKnownSortFields(orderBy, target, {
    scopeName: relDef.target,
    option: `relationships.${relName}.include.orderBy`,
    subject: `The include orderBy of ${where}`
  })
}
