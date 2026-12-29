# Package entry and public types

Consumers import everything from the package root. This boundary fixes what that root offers, at runtime and in TypeScript, so plugins, helpers and errors can move inside the library without changing imports.

## Sources

- Main: `index.js`
- `index.d.ts`
- `types/anyapi.d.ts`
- `types/runtime.d.ts`
- `package.json`

## Public contract

- ESM only (`"type": "module"`, `main: index.js`, `types: index.d.ts`) with named exports only; there is no default export.
- Runtime: `JsonRestApi`; core plugins `RestApiPlugin`, `AutoFilterPlugin`, `RowPolicyPlugin`, `QueryProjectionsPlugin`, `FileHandlingPlugin`, `CorsPlugin`, `LabelPlugin`, `SocketIOPlugin`; storage plugins `RestApiKnexPlugin`, `RestApiAnyapiKnexPlugin` with `AnyapiRegistry`, `moveAnyApiFieldSlot`, `ensureAnyApiSchema` and `narrowAnyApiKeyColumns`; connectors `ExpressPlugin`, `FastifyPlugin`; file storage `LocalStorage`.
- Every error class and code constant from `lib/rest-api-errors.js` (`runtime/errors.md`), among them `RestApiWriteConflictError`, `RestApiDatabaseUnavailableError`, `RestApiTransactionRolledBackError`, `RestApiReferencedError`, `RestApiConfigurationError`, `RestApiPositionMaintenanceError`, `RestApiStructuredDataError` and `REST_API_STRUCTURED_DATA_ERROR_CODE`, declared in `types/errors.d.ts`.
- Helpers: `createSystemContext`, `isSystemContext`, `readOnlyQueryBuilder` (SELECT-only wrapper used by scoped queries) and `getUrlPrefix`.
- Plugins not re-exported (e.g. the bulk operations plugin) are imported by their path under `plugins/`.
- `index.d.ts` declares the same value exports, each plugin typed as `LibraryPlugin<'name'>`, and re-exports the declaration files in `types/` (runtime, resource methods and schema, representations, relationships, data access, transactions, plugin options, hook context, row policy, autofilter, AnyAPI, file storage and detectors, Fastify options, errors). `api.use(plugin, options)` takes, for ten built-in plugins (`RestApiPlugin`, both storage plugins, both connectors, `CorsPlugin`, `BulkOperationsPlugin`, `PositioningPlugin`, `LabelPlugin` and `SocketIOPlugin`), its own options type by the plugin's literal name (`PluginOptionsByName` in `types/runtime.d.ts`, among them the published `ExpressPluginOptions` and `PositioningPluginOptions`), so a misspelt or wrongly typed option fails to compile; the autofilter, row-policy, file-handling and query-projection plugins, and a plugin of the application's own, take any object. `PageParams` takes `size` with one of `number`, `after` or `before`, as the runtime does.
- The published tarball contains only `index.*`, `lib/`, `plugins/`, `types/` code and declarations, licences and selected docs (`package.json` `files`). `scripts/check-public-types.js` asserts that declared and runtime exports agree.
