import { compileSchemas } from '../lib/querying-writing/compile-schemas.js'
import { assertXid8Fields } from '../lib/querying-writing/field-types.js'
import { assertBlobFields } from '../lib/querying-writing/blob-fields.js'
import { checkWhenSettled, databaseFamily } from '../lib/querying-writing/database-capabilities.js'
import { inverseVersionsChanged } from '../lib/writing/resource-version.js'

export default async function compileResourceSchemas ({ api, context, scopes, runHooks }) {
  const scope = scopes[context.scopeName]
  // Pass scopeOptions and vars from context since scope object structure is different
  await compileSchemas({ ...scope, scopeOptions: context.scopeOptions, vars: context.vars }, { context: { scopeName: context.scopeName }, runHooks })
  inverseVersionsChanged(api)
  const knex = api.knex?.instance
  assertXid8Fields(context.vars.schemaInfo, context.scopeName, Boolean(knex) && !api.anyapi && databaseFamily(knex) === 'pg')
  const assertBlobs = capabilities => assertBlobFields(context.vars.schemaInfo, context.scopeName, { anyapi: Boolean(api.anyapi), maxAllowedPacket: capabilities?.dbInfo?.maxAllowedPacket })
  assertBlobs(api.knex?.capabilities)
  // Before the database first answers, the packet size is unknown: check it once it is.
  if (api.knex?.capabilities) checkWhenSettled(api.knex.capabilities, `blobs of ${context.scopeName}`, assertBlobs)
}
