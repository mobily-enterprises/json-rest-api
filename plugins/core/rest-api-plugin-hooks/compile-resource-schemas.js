import { compileSchemas } from '../lib/querying-writing/compile-schemas.js'
import { assertXid8Fields } from '../lib/querying-writing/field-types.js'
import { assertBlobFields } from '../lib/querying-writing/blob-fields.js'
import { checkWhenSettled, databaseFamily } from '../lib/querying-writing/database-capabilities.js'
import { assertVersionedClient, inverseVersionsChanged } from '../lib/writing/resource-version.js'
import { assertDeclaredSorts } from '../lib/querying/query-field-sort-helpers.js'

export default async function compileResourceSchemas ({ api, context, scopes, runHooks }) {
  const scope = scopes[context.scopeName]
  // Pass scopeOptions and vars from context since scope object structure is different
  await compileSchemas({ ...scope, scopeOptions: context.scopeOptions, vars: context.vars }, { context: { scopeName: context.scopeName }, runHooks })
  inverseVersionsChanged(api)
  // AnyAPI resources are checked in anyapi-register-resource, once their stored fields are merged.
  if (!api.anyapi) assertDeclaredSorts(context.vars.schemaInfo, context.scopeOptions, context.scopeName)
  const knex = api.knex?.instance
  assertVersionedClient(context.vars.schemaInfo, context.scopeName, knex)
  assertXid8Fields(context.vars.schemaInfo, context.scopeName, Boolean(knex) && !api.anyapi && databaseFamily(knex) === 'pg')
  const assertBlobs = capabilities => assertBlobFields(context.vars.schemaInfo, context.scopeName, { anyapi: Boolean(api.anyapi), maxAllowedPacket: capabilities?.dbInfo?.maxAllowedPacket })
  assertBlobs(api.knex?.capabilities)
  // Before the database first answers, the packet size is unknown: check it once it is.
  if (api.knex?.capabilities) checkWhenSettled(api.knex.capabilities, `blobs of ${context.scopeName}`, assertBlobs)
}
