# Autofilter ownership scoping

Multi-tenant and per-user data must never leak across owners, whichever route reads or writes it. Autofilter declares ownership fields per resource, narrows every Knex query to the resolved owner, and stamps or checks those fields on writes.

## Sources

- Main: `plugins/core/rest-api-autofilter-plugin.js`
- `plugins/core/lib/querying/query-constraint.js`
- `plugins/core/lib/querying/storage-adapter-utils.js`
- `lib/system-context.js`

## Public contract

- `AutoFilterPlugin` (name `autofilter`) depends on `rest-api` and either `rest-api-knex` or `rest-api-anyapi-knex`; throws at install without `api.knex.instance`, or when a resource added earlier declares `autofilter` (naming it).
- Options: `resolvers` (name to function; `checkFunctionMap` (`lib/plugin-options.js`) refuses a value that is not an object, or an entry that is not a function, with `RestApiValidationError` "AutoFilterPlugin: resolvers.<name> must be a function (got ...)", `details.fields` naming it) and `presets` (name to filter array or `{ filters }`); a `public` preset with no filters always exists.
- Resource option `autofilter`: a preset name, an array of filters, or `{ preset, filters }`. Each filter has `field` (a persisted schema field), `resolve`/`resolver` (registered name or function), `required` (default true) and `shared` (boolean; shared fields must be nullable and NULL marks a row every owner can read).
- `schema:compiled` stores the compiled config on `schemaInfo.autofilter` and `schemaInfo.ownershipFields`. Unknown fields, resolvers or presets throw; an unknown resolver or preset is named with the resource, the registered ones listed and where to register one.
- `schema:compiled` also refuses a `manyToMany` whose `through` resource has ownership fields, whichever of the three registers last, on either storage: on table storage link writes insert pivot rows with the two keys only and membership reads apply the pivot's filter, so the links would vanish; AnyAPI keeps links in its canonical link table, so the pivot's filter would limit no membership. The linked resources carry the scoping instead.
- `schema:compiled` also logs one warning per field of an owned resource that declares a bare `unique: true` (not `id`, not an ownership field), once per field however often the schema compiles: the key spans every owner; the warning names `indexes: [{ columns: [<owners>, <field>], unique: true }]` and AnyAPI's `unique: { scope }`, and the resource still registers.
- `knexQueryFiltering` adds `WHERE field = owner` (or `IS NULL`) and records the owner for later writes; it runs whatever an earlier filtering handler returns. Shared filters let reads also see NULL rows, but writes, locks and claims see only the owner's rows. System contexts (`createSystemContext`) are not narrowed.
- Writes: POST, PUT and postMany stamp missing owner values; PATCH only checks. A conflicting attribute or relationship value fails with `RestApiValidationError` (rule `autofilter_consistency`), worded in the caller's terms: the relationship or field it sent, the type or record the request is scoped to, and that leaving it out sets (or, on update, keeps) it. A required resolver returning `undefined` or `null` throws `RestApiResourceError` subtype `forbidden`, code `REST_API_AUTOFILTER_CONTEXT` and `statusCode` 403 (HTTP maps only code `REST_API_RESOURCE` by subtype, so the status carries the 403), on reads and writes: HTTP answers 403 with the message and no field, Socket.IO subscribe its code and message. An optional (`required: false`) resolver returning `undefined` leaves reads unnarrowed but throws the same error for every write and lock of that resource outside a system context: `post`, `put`, `patch`, `delete`, the many-row writes and upserts, relationship writes, `lockByIds`, `lockWhere`, `claim` and `scopedQuery` with purpose `bulk-write`, `lock` or `claim`. An ownership field that is the id or type column of a polymorphic belongs-to is checked against `data.relationships.<name>.data.id` or `.type`. Creating a shared (NULL-owner) row, or changing, deleting or relinking one, outside a system context throws `RestApiResourceError` subtype `forbidden`. System-context creates must set every ownership field explicitly (rule `system_ownership_required`).
- `api.autofilter.getConfig()` and `getScopeConfig(scopeName)` report presets, resolvers and per-resource filters.

## Implementation map

- `normalizeFilterDefinition` maps `belongsTo` fields, and the id and type columns of a polymorphic belongs-to (`linkageMember`), to their relationship input path, so ownership is checked on `data.relationships`.
- `recordWriteCondition` (query constraint) carries the owner from a scoped read into the write that follows it; `ANY_OWNER`, recorded by a read whose optional owner did not resolve, keeps shared (NULL) rows out of a later write of the rows it selected.
