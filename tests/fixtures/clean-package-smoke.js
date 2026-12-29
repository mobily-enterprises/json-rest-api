import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { JsonRestApi } from 'json-rest-api'
import * as library from 'json-rest-api'

const require = createRequire(import.meta.url)
for (const peer of ['express', 'socket.io', 'redis', 'formidable', 'busboy', 'fractional-indexing']) {
  assert.throws(() => require.resolve(peer), { code: 'MODULE_NOT_FOUND' })
}
// The package's runtime exports, by name: a new one is added here on purpose, never by accident.
assert.deepEqual(Object.keys(library).sort(), [
  'AnyapiRegistry', 'AutoFilterPlugin', 'CorsPlugin', 'ExpressPlugin', 'FastifyPlugin', 'FileHandlingPlugin',
  'JsonRestApi', 'LabelPlugin', 'LocalStorage', 'QueryProjectionsPlugin', 'REST_API_FIELDSET_ERROR_CODE',
  'REST_API_INCLUDE_ERROR_CODE', 'REST_API_TEMPORAL_DATA_ERROR_CODE', 'RestApiAnyapiKnexPlugin',
  'RestApiBulkInsertIdsError', 'RestApiBulkWriteUnsupportedError', 'RestApiConfigurationError',
  'RestApiDatabaseUnavailableError', 'RestApiError', 'RestApiFieldsetError', 'RestApiIncludeError',
  'RestApiKnexPlugin', 'RestApiLockOutsideTransactionError', 'RestApiPayloadError', 'RestApiPlugin',
  'RestApiPreconditionFailedError', 'RestApiRecordsNotFoundError', 'RestApiReferencedError', 'RestApiResourceError',
  'RestApiRowLimitError', 'RestApiScopedQueryReadOnlyError', 'RestApiTemporalDataError',
  'RestApiTransactionRolledBackError', 'RestApiUniqueViolationError', 'RestApiValidationError',
  'RestApiVersionConflictError', 'RestApiWriteConflictError', 'RestApiWriteError', 'RowPolicyPlugin',
  'SocketIOPlugin', 'createSystemContext', 'ensureAnyApiSchema',
  'getUrlPrefix', 'isSystemContext', 'moveAnyApiFieldSlot', 'narrowAnyApiKeyColumns', 'readOnlyQueryBuilder'
])
assert.equal((await import('json-rest-api/plugins/core/connectors/express-plugin.js')).ExpressPlugin, library.ExpressPlugin)
assert.equal((await import('json-rest-api/plugins/storage/local-storage.js')).LocalStorage, library.LocalStorage)
// Each module that needs a missing optional peer refuses with the install hint, naming the plugin and the peer.
await assert.rejects(import('json-rest-api/plugins/core/rest-api-positioning-plugin.js'),
  { message: /^Plugin 'positioning' requires 'fractional-indexing'\. Install it with npm install fractional-indexing\./ })
await assert.rejects(import('json-rest-api/plugins/core/connectors/lib/busboy-detector.js'),
  { message: /^Plugin 'express' requires 'busboy'\. Install it with npm install busboy\./ })
await assert.rejects(import('json-rest-api/plugins/core/connectors/lib/formidable-detector.js'),
  { message: /^Plugin 'express' requires 'formidable'\. Install it with npm install formidable\./ })

if (process.argv[2] === 'core') {
  assert.throws(() => require.resolve('knex'), { code: 'MODULE_NOT_FOUND' })
  const api = new JsonRestApi({ name: 'clean-core' })
  await api.use(library.RestApiPlugin)
  await assert.rejects(api.use(library.ExpressPlugin), {
    message: "Plugin 'express' requires 'express'. Install it with npm install express. Express.js is required for HTTP server functionality. This is a peer dependency."
  })
  // Uploads load their parser on import; without the optional peer the import names the package to install.
  for (const [file, peer, name] of [['busboy-detector.js', 'busboy', 'Busboy'], ['formidable-detector.js', 'formidable', 'Formidable']]) {
    await assert.rejects(import(`json-rest-api/plugins/core/connectors/lib/${file}`), {
      message: `Plugin 'express' requires '${peer}'. Install it with npm install ${peer}. ${name} parses multipart uploads (fileParser: '${peer}').`
    })
  }
  // Storage and sockets load their peer when installed; without it the install names the package.
  await assert.rejects(api.use(library.RestApiKnexPlugin, {}), {
    message: "Plugin 'rest-api-knex' requires 'knex'. Install it with npm install knex. Knex.js is required for database operations. This is a peer dependency that allows you to control the version."
  })
  await assert.rejects(api.use(library.SocketIOPlugin), {
    message: "Plugin 'socketio' requires 'socket.io'. Install it with npm install socket.io. Socket.IO is required for WebSocket support. This is a peer dependency."
  })
  console.log('Clean core import and missing optional Express, busboy, formidable, knex and socket.io checks passed')
} else {
  const { default: knexFactory } = await import('knex')
  for (const mode of ['knex', 'anyapi']) {
    const knex = knexFactory({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
    try {
      const api = new JsonRestApi({ name: `clean-${mode}` })
      await api.use(library.RestApiPlugin, { format: 'jsonapi', returning: 'full' })
      if (mode === 'anyapi') {
        const { ensureAnyApiSchema } = await import('json-rest-api/plugins/core/lib/anyapi/schema-utils.js')
        assert.equal(library.ensureAnyApiSchema, ensureAnyApiSchema)
        await library.ensureAnyApiSchema(knex)
        await api.use(library.RestApiAnyapiKnexPlugin, { knex, tenantId: 'clean_package' })
      } else await api.use(library.RestApiKnexPlugin, { knex })
      await api.addResource('items', { schema: { name: { type: 'string', required: true } }, tableName: 'package_items' })
      await api.resources.items.createKnexTable()
      const created = await api.resources.items.post({ document: { data: { type: 'items', attributes: { name: 'Created' } } } })
      const id = created.data.id
      assert.equal(created.data.attributes.name, 'Created')
      assert.equal((await api.resources.items.get({ id, format: 'plain' })).name, 'Created')
      await api.resources.items.patch({ id, format: 'plain', returning: 'none', data: { name: 'Updated' } })
      assert.equal((await api.resources.items.query()).data[0].attributes.name, 'Updated')
      await api.resources.items.delete({ id })
      assert.deepEqual((await api.resources.items.query()).data, [])
      console.log(`Clean ${mode} CRUD passed`)
    } finally { await knex.destroy() }
  }
}
