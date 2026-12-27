# REST API plugin installation

RestApiPlugin turns a hooked-api instance into a resource API: it compiles every resource's schema and relationships when the resource is added, registers the resource methods every other plugin builds on, and declares the HTTP routes that transport plugins mount. Storage is left to a separate storage plugin.

## Sources

- Main: `plugins/core/rest-api-plugin.js`
- `plugins/core/rest-api-plugin-hooks/compile-resource-schemas.js`
- `plugins/core/rest-api-plugin-hooks/validate-include-configurations.js`
- `plugins/core/rest-api-plugin-hooks/turn-scope-init-into-vars.js`
- `plugins/core/rest-api-plugin-hooks/register-scope-routes.js`
- `plugins/core/rest-api-plugin-hooks/register-relationship-routes.js`
- `plugins/core/rest-api-plugin-methods/add-route.js`
- `plugins/core/rest-api-plugin-methods/check-permissions.js`
- `plugins/core/rest-api-plugin-methods/release.js`
- `plugins/core/lib/querying-writing/compile-schemas.js`
- `plugins/core/lib/querying-writing/field-types.js`
- `plugins/core/lib/querying-writing/scope-validations.js`
- `plugins/core/lib/querying-writing/response-options.js`
- `plugins/core/lib/querying-writing/default-data-helpers.js`
- `lib/error-context.js`

## Public contract

- Plugin options (API-wide defaults): `queryDefaultLimit`, `queryMaxLimit`, `includeDepthLimit` (default 3; any value other than a positive safe integer throws `RestApiValidationError`, at install or, per resource, at registration), `enablePaginationCounts` (default true), `format` (`'plain'` default or `'jsonapi'`), `returning` (`'full'` default, `'minimal'`, `'none'`), `idProperty` (default `'id'`) and `normalizeId`. Each may be overridden per resource in its scope options. Removed options (`inputRecord`, `simplified`, `returnFullRecord`, `isTransport` and similar) throw `RestApiValidationError`.
- On `resource:added`, in order: polymorphic relationships are validated (`validateRelationships`); the schema is compiled into `vars.schemaInfo` (computed fields, search schema, query fields, relationships, storage mapping, `versionField`, field types), running the `schema:enrich`, `searchSchema:enrich`, `computedSchema:enrich` and `schema:compiled` hooks; scope options become resource vars, and `queryDefaultLimit > queryMaxLimit` throws `RestApiValidationError` naming both fields. Misconfiguration (missing `as` on `belongsTo`, a computed field without a type, a bad include `limit`/`orderBy`, a bound the field's type never checks) throws at registration, not at request time; a configured include `limit` is then applied as given at query time.
- Bounds: `min`/`max` bound `number`, `integer`, `epochMilliseconds` and `epochSeconds` fields; `minLength`/`maxLength` bound `string`, `email` and `uuid` fields (`email` and `uuid` check them in their own type: 422 `MIN_LENGTH`/`MAX_LENGTH`, published in their JSON Schema). `addResource` refuses any other of these four on a built-in type, in the schema or search schema, with a plain `Error` naming the option to declare instead (`maxLength`, `maxItems`) or telling to remove it (`assertFieldBounds`); custom types are left to their own validators. AnyAPI storage drops such bounds from a stored definition with a warning instead (`anyapi-storage.md`).
- Routes, declared through `api.addRoute` for each resource: `GET/POST /{scope}`, `GET/PUT/PATCH/DELETE /{scope}/:id`, and `GET /{scope}/:id/{rel}` plus `GET/POST/PATCH/DELETE /{scope}/:id/relationships/{rel}`, under `vars.transport.mountPath`. Handlers parse the query string with the connectors query parser and always call methods with `format: 'jsonapi'` and, for writes, `document: body` and `returning: 'full'`; a transaction or write precondition comes only from the connector.
- `api.addRoute({ method, path, handler, routeMeta })` requires method, path and handler (else `RestApiValidationError`), runs the `addRoute` hook (transports listen to it) and returns `{ registered: true, method, path }`.
- API methods: `api.transaction(callback)` opens a managed transaction, passes it to the callback and commits it; `api.release()` runs the `release` hook.
- Resource methods: reads (`query`, `get`, `aggregate`, `getRelated`, `getRelationship`, `queryAll`, `scopedQuery`, `distinctValues`, `lockByIds`, `lockWhere`, `claim`), writes (`post`, `put`, `patch`, `delete`, the relationship writes, and the many-row writes), and the internal `enrichAttributes`, `checkPermissions` and `applyQueryFilters`. Every method takes `(params, context)`; a context still in use by an open transaction is refused.
- `scope.checkPermissions({ method, originalContext, stage })` runs the `checkPermissions` hook with a wrapper holding those values; `stage` is `'request'` for the method-level decision every method makes before it validates its input or reads stored data (no validated input, id or `minimalRecord` yet), or `'record'` (the default, also for `null`/`undefined`) for a later check that sees them; any other stage throws a `TypeError`. Authorization plugins throw from the hook, or return `false`, to deny (`forbidden`, 403).
- Until a storage plugin is installed, the `data*` helpers throw "No storage implementation"; `helpers.getLocation` builds resource URLs.

## Implementation map

- Write methods are wrapped by `withWriteOutcome` (resets transaction state on the context, rolls back an owned transaction and wraps the error); reads by `withAvailableContext`.
- `compileSchemas` snapshots raw configuration so later mutation of scope options does not change the published `schemaInfo`.
