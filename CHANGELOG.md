# Changelog

## Unreleased

### Changed

These change behaviour an application may rely on; each was a defect or an unenforced rule.

- Deep imports: the modules under `plugins/core/rest-api-plugin-hooks/` and `plugins/core/rest-api-plugin-methods/` export named functions only (their 22 default exports are gone; `release.js` exports `releaseMethod`, `add-route.js` `addRouteMethod`). The package entry is unchanged; code that default-imported one of these files directly needs a named import.
- `api.release()` resolves to `undefined`, as its type (`Promise<void>`) says; before, it resolved to `{}`. Its
  contract and `ownsKnex` are now in `docs/API.md`.
- File handling: **Newly refused**: a file field's wildcard `accepts` (`image/*`) no longer admits `image/svg+xml`:
  an SVG upload answers 422 (rule `file_type`, "Expected image/*, got image/svg+xml: an SVG is accepted only by a
  field that lists image/svg+xml"), since an SVG can carry script. A field that should take SVG lists
  `image/svg+xml` in `accepts` (or uses `['*']`). Before, `image/*` stored it.
- AnyAPI storage: **Newly refused.** `addResource` on AnyAPI storage refuses a `unique: true` entry of `indexes`,
  a non-empty `foreignKeys` and a non-empty `checkConstraints` with `RestApiConfigurationError` (`details.option`
  naming the option), "AnyAPI storage does not enforce" it, and names what to declare instead: `unique: { scope:
  [...] }` (or `unique: true`) on the key's field, a `belongsTo` field, or the field's own rules (`required`, `enum`,
  `min`, `max`, `minLength`, `maxLength`). Before, AnyAPI kept them and enforced none, so a declared unique pair
  stored duplicates. Non-unique `indexes` entries are still taken. A definition an earlier release stored with them
  still loads (`loadResource`, `loadResources`), without them and with a warning naming them, enforcing none as before.
- **Newly refused:** `api.use(Plugin, options)` with options that are not an object (`null`, a string, a number, an
  array) throws `RestApiValidationError` `<Plugin>: options must be an object (got null)` before the plugin installs.
  Before, `RestApiPlugin` took `null` as no options and other plugins met each value their own way (`CorsPlugin` and
  `RowPolicyPlugin` threw a raw `TypeError` on `null`).
- **Status change:** over HTTP, `RestApiBulkInsertIdsError` (`REST_API_BULK_INSERT_IDS`, a MySQL many-row
  insert whose new ids could not be confirmed, rolled back) answers 503 `Service Unavailable` with `Retry-After: 1`;
  it answered 500, though the write can be retried.
- **Newly refused.** An include path through a polymorphic relationship that reaches a belongs-to whose target was
  never registered (`include=subject.writer` where one subject type's `writer` names an unregistered resource) left
  that linkage out (table storage logged "[INCLUDE] Target scope not found", AnyAPI said nothing); it now fails with the shared `RestApiConfigurationError`
  (`related_type_not_found`, 500) naming the relationship, in both storage modes, as every other path does.
- Default to-many linkage (reads without an include of the relationship) lists at most the relationship's include
  limit per parent: `include.limit`, else the target's `queryDefaultLimit` (20 by default) capped by `queryMaxLimit`
  and 1,000; `limit: null` or `false` keeps every child. The listed children are the first by id. A cut list carries
  `meta: { hasMore: true, limit }` and `links` in JSON:API, and plain records name it in `_relationshipMeta`.
  `getRelationship` still returns every identifier, read 1,000 a statement (see Fixed). Clients that read complete
  child lists without `include`
  should check `meta.hasMore` / `_relationshipMeta`, then follow `getRelationship` or page `getRelated`, or
  set `include.limit: null` on the relationship. Before, every child of every listed parent was read.
- Express and Fastify: `context.request.ip` and `context.request.protocol` come from the framework (`req.ip`,
  `req.secure` / `request.ip`, `request.protocol`), so `X-Forwarded-For`, `X-Real-IP`, `CF-Connecting-IP` and
  `X-Forwarded-Proto` count only when the host trusts its proxy (Express `trust proxy`, Fastify `trustProxy`). Hosts
  behind a proxy that relied on the old behaviour must set that option.
- On table storage, a duplicate value in a declared unique key, a `unique: true` field or a `unique: true` entry of
  the resource's `indexes`, fails with `RestApiUniqueViolationError` (code `REST_API_UNIQUE_VIOLATION`), answered 409,
  as on AnyAPI storage. A one-column key names its field in `details.field` with `value`, and HTTP points at
  `/data/attributes/<field>`; a key of several columns names them all in `details.fields`, with no `field`, `value` or
  `source.pointer`. PostgreSQL and SQLite recognise a declared key by its columns; MySQL and MariaDB only by the name
  the library's helpers give its index (`uq_<table>_<column>` for a field, the entry's `name`, else
  `uq_<table>_<columns>`), so there a declared key whose index was created under another name, and on every database
  an index the schema does not declare, fails with the same error naming no field (409, no `source`; see the Quality
  pass's storage lines below). Before, every clash threw the driver error and answered 500. Code that caught the
  driver error (`23505`, `ER_DUP_ENTRY`, `SQLITE_CONSTRAINT_UNIQUE`) for a declared key must catch the library error.
- On table storage, registering a `manyToMany` whose `through` (pivot) resource has autofilter ownership fields throws.
  Link writes never filled the owner column, so the pivot's own filter hid the links they wrote. Scope the two linked
  resources instead. AnyAPI storage is unaffected.
- `lockVersionField` must name a field with a `defaultTo` (or `required: true`) that is not `nullable`; rows created
  without a value held NULL, which no update advanced. Such declarations throw at `addResource`.
- A `put` that omits a stored polymorphic belongs-to relationship is refused with `RestApiValidationError`, as an
  omitted ordinary belongs-to already was. Before, the link was kept silently.
- A cross-table filter path whose resource is reached through two relationships or foreign keys is refused as
  ambiguous. Before, it joined through the first one.
- Ordinary table storage returns `hasOne` linkage without an include, as AnyAPI storage already did.
- Included resources leave out reverse relationships no include path loaded, instead of showing `{ data: [] }` /
  `{ data: null }` (plain: `[]` / `null`).
- HTTP: an unknown relationship name in a relationship URL answers 404 instead of 400; a 413 for an oversized body is
  titled `Content Too Large`; 422 errors give `source.pointer` as a JSON Pointer (`/data/attributes/name`) and errors
  in a query value give `source.parameter` (`page[size]`, `filter[name]`, `sort`).
- HTTP: with `httpValidators`, when two PUT/PATCH/DELETE requests send the same strong `If-Match` tag at once, the one
  the database refuses answers 412 `REST_API_PRECONDITION_FAILED`, not 500.
- Express: responses no longer carry Express's own weak `ETag`, and a matching `If-None-Match` is no longer answered
  304; with `httpValidators`, GET/HEAD 200 responses carry the strong validator only.
- Express: with file uploads off, a multipart write fails validation (422) instead of being turned into an empty
  document.
- The storage plugins refuse Knex's `postgres` and `sqlite` client aliases and client classes at install (use `pg` or
  `sqlite3`); they were treated as MySQL.
- `AutoFilterPlugin` and `RowPolicyPlugin` throw at install when an earlier resource declares `autofilter` or
  `rowPolicy` (it was silently not enforced). `RowPolicyPlugin`'s API-level registry var is now `vars.rowPolicies`.
- A resource whose `queryDefaultLimit` exceeds its `queryMaxLimit` is refused with `RestApiValidationError` instead of
  a plain `Error`.
- `api.resources.x.addKnexFields()` and `alterKnexFields()` reject top-level `indexes`, `foreignKeys` and
  `checkConstraints` instead of silently ignoring them.
- File fields with a `maxSize` that does not parse, or an `accepts` that is not an array of strings, are refused when
  the resource is added.
- On AnyAPI storage, a `hasMany`/`hasOne` whose `foreignKey` is a belongs-to naming a type other than the owner is
  refused at registration (`reverse_relationship_key`); it returned nothing before. A stored definition with one is
  refused when loaded. Table storage is unchanged.
- On PostgreSQL, upserts no longer pick a deferrable unique constraint as their arbiter; when no other unique index
  covers the keys they refuse with `RestApiBulkWriteUnsupportedError` instead of a raw `ON CONFLICT` error.
- On Knex table storage, a `type: 'number'` field without `precision`/`scale` gets a double-precision column (`double`
  on MySQL/MariaDB, `double precision` on PostgreSQL), as on SQLite and AnyAPI storage, and generated migrations emit
  `table.double(...)`. Before, MySQL and MariaDB used `float(8,2)`, which refused values of 1000000 or more and rounded
  to two decimals, and PostgreSQL used `real`, which kept about 7 significant digits. Existing columns are not
  changed: `generateKnexMigrationDiff` warns about each such column and alters it to double precision only with the
  new `widenFloatColumns: true` (see Added), or on MySQL and MariaDB when another change to the column restates it
  with MODIFY (also warned). Existing values keep their single-precision value.
- On AnyAPI storage, an included resource no longer carries to-many or `hasOne` linkage no include path asked for
  (for example `books` on an author included through `books.authors`); as on table storage it carries belongs-to
  linkage plus what the include path loads.
- HTTP: write-document refusals point at the member they refuse: an unknown or invalid top-level member (such as a
  `meta` that is not an object) at `/<member>` (before, no `source`, or `pointer: ""` for a member named `document`),
  `errors` and `included` with one error each, and a relationship route's linkage at its body's `/data`. Programmatic
  violations name such a top-level member `document.<member>`.
- HTTP: a 422 without per-field violations gives a `source.pointer` (or `source.parameter`) for its field instead of
  copying the error's `details` (`{ fields, violations }`) into `source`. A bulk DELETE with a bad identifier names it
  `data.<index>` in `details.fields` (before, `data[<index>]`) and points at `/data/<index>`.
- A many-row write that refuses a whole row names it `data.N` in `details.fields` and violations, not `data.N.data`.
- A relationship write naming a resource type that was never registered is refused with `RestApiConfigurationError`
  (a `RestApiResourceError`, code `REST_API_CONFIGURATION`, subtype `related_type_not_found`, "Related resource type
  'x' is not registered. ..."), as `getRelated` is, answered 500 with that code and message, instead of a plain
  `Error` answered 500 "An unexpected error occurred".
- Security: a `knexQueryFiltering` or Socket.IO `subscriptionFilters` handler returning `false` no longer stops its
  list. Row policies, autofilters and every later filtering handler always apply, on reads and many-row writes, and
  every `subscriptionFilters` handler's filters and context apply to the subscription; throw to refuse one. Before, a
  handler returning `false` skipped the handlers after it.
- Security: `false` from a `checkPermissions`, `checkPermissionsGetRelationship`, `checkPermissionsGetRelated`,
  `checkPermissionsPostRelationship`, `checkPermissionsPatchRelationship`, `checkPermissionsDeleteRelationship`,
  `checkDataPermissions`, `checkDataPermissionsGet` or `transport:request` handler refuses the operation with
  `RestApiResourceError` (subtype `forbidden`, "<method> on '<resource>' is not permitted for this caller", naming
  the method the caller called, `patchWhere` say, even where a many-row write asks as a patch; HTTP 403) instead of allowing it and skipping later handlers. Return nothing to allow; use `context.reject()` to end an
  HTTP request with your own status. Other events keep "`false` stops the list".
- Security: autofilter checks the type and id fields of a polymorphic belongs-to used as an ownership field on `post`,
  `put`, `patch` and `postMany`, refusing a linkage to another owner with `RestApiValidationError` (rule
  `autofilter_consistency`, field `data.relationships.<name>.data.id` or `.type`). Before, a single write could move a
  row to another owner through `relationships`.
- Security: on AnyAPI storage, registering a `manyToMany` whose `through` (pivot) resource declares `rowPolicy` throws
  (code `REST_API_ROW_POLICY_CONTRACT`), whichever of the two is registered first. AnyAPI keeps links in its canonical
  link table, so the pivot's policy never limited membership. Put row policies on the two linked resources instead.
  Table storage is unaffected.
- Security: `aggregate` `groupBy`, measures and measure `where` conditions read a belongs-to or polymorphic link to a
  record the caller cannot see as `null`, as reads, filters and sorts do, on table, AnyAPI and locking aggregates.
  Before, they grouped, counted and matched the hidden record's stored id.
- Security: HTTP: an error from code other than the library that carries a 4xx `status` or `statusCode` answers with
  that status and the status's generic text as `title` and `detail` (for example `Not Found`), no longer with its own
  message. Library errors and the HTTP framework's own body refusals (Express body-parser `type` values, Fastify
  `FST_ERR_` codes) keep their message. The titles of these answers follow the status instead of always reading
  `Bad Request`; 413 and 415 keep theirs, and an unknown status keeps `Bad Request`. Hooks that told the client why
  through such an error should throw a `RestApiResourceError` or `RestApiValidationError`, or call `context.reject`.
- Security: `LocalStorage` keeps a client file extension only when it is a dot and 1 to 10 ASCII letters or digits
  (lower-cased). Any other extension (such as `.ht ml` or `.<svg>`) is dropped, and the file is stored without one;
  with `allowedExtensions` set, such a file is refused (`File extension '' is not allowed`).
- Security: writes (`post`, `put`, `patch`, `postMany`, `patchMany`) refuse the resource id inside `data.attributes`
  with `RestApiValidationError` ("The resource id cannot be set in attributes", rule `id_in_attributes`, field
  `data.attributes.id`; HTTP 422). Before, a JSON:API POST with `attributes.id` created the record under that id
  without the resource's `normalizeId`. Send the id as `data.id`; plain-format input is unaffected.
- Security: the Formidable parser refuses a multipart text field over 64 KiB, or over `maxFieldsSize` when that is
  set, with 413 (`RestApiPayloadError`, "Multipart limit exceeded: <field>"), as Busboy does. Before, it limited only
  the fields' total.
- Security: Socket.IO answers `SUBSCRIPTION_LIMIT` to a subscribe on a socket at its `maxPerSocket` limit before
  validating filters or running the `subscriptionFilters` hook and permission check, and `restore-subscriptions`
  refuses each entry past the limit with `SUBSCRIPTION_LIMIT` without that work and without logging a diagnostic for
  it. Entries are still answered one by one.
- Security: the `email` type refuses values over 254 characters, and its exported JSON Schema carries `maxLength: 254`.
  Its pattern now refuses a long malformed value in linear time; every address up to 254 characters that it accepted
  before is still accepted.
- Security: a numbered page whose offset `(number - 1) * size` is past `Number.MAX_SAFE_INTEGER` is refused before any
  query with `RestApiValidationError` ("Page number is too large", field `page.number`, rule `max_value`), and an
  aggregate page with such an offset is refused ("queryParams.page.number is too large"). Before, such a page
  answered rows.
- Security: `aggregate` refuses the measure names and bucket `as` names `__proto__`, `constructor` and `prototype`
  ("Measure name '<name>' is reserved", "as '<name>' is reserved"). Before, the aggregate answered a row with that
  value dropped.
- Security: `includeDepthLimit`, on `RestApiPlugin` or a resource, must be a positive safe integer; any other value is
  refused at registration with `RestApiValidationError` ("includeDepthLimit must be a positive safe integer"). Before,
  such a value switched the include depth check off, and `0` at plugin level fell back to 3. Leaving it out keeps the
  default of 3.
- Security: `generateKnexMigration`, `generateKnexMigrationDiff` and the Knex table helpers (`createKnexTable`,
  `addKnexFields`, `alterKnexFields`) throw for a field `maxLength`, `precision` or `scale` that is not a non-negative
  integer, and for an index `indexType` other than BTREE, HASH, FULLTEXT, SPATIAL, GIN, GIST, SPGIST or BRIN (in any
  case). Before, these values went unchecked into the generated migration code and the DDL.
- Security: every resource method decides the caller's method-level permission before it validates or reads anything.
  `checkPermissions` runs first with `stage: 'request'` (no validated input, id or `minimalRecord` yet), then, where it
  did before, with `stage: 'record'`; `scope.checkPermissions` takes `stage: 'request' | 'record'` (default
  `'record'`), hooks see it as `context.stage`, and any other value is refused. A permission rule that needs the stored
  record, the id or validated attributes returns early on `'request'`; a hook now runs twice per call. A refused caller
  gets 403 and learns no field, filter, sort field, relationship name, linkage rule, limit or row from a validation
  error or a `not_found`, and nothing is read, locked, uploaded or written first. This covers:
  - single-record writes (`post`, `put`, `patch`, `delete`), before validation, target reads and locks, processing
    hooks, and id or `expectedVersion` checks;
  - many-row writes (`postMany`, `patchMany`, `patchWhereIds`, `patchWhere`, `deleteMany`, `deleteWhere`) and the
    `/bulk` routes, before options, rows, ids, filters, `maxBulkOperations`, transactions and locks; a merge upsert also
    asks `patch` at the request stage and finds a refused row's match with a read that takes no lock;
  - reads (`query`, `get`, `aggregate`, `distinctValues`, `scopedQuery`, `queryAll`, `lockByIds`, `lockWhere`,
    `claim`); `get` of a hidden or missing id answers a refused caller with the refusal, not `not_found`;
  - relationship reads and writes (`getRelated`, `getRelationship`, `postRelationship`, `patchRelationship`,
    `deleteRelationship`), whose permission hooks now run before the relationship name and linkage are checked, also
    for an unknown name. In `getRelated` and `getRelationship` they also run before the id is checked, so their
    `context.id` is the normalized id, or `undefined` for a malformed one; the relationship writes still answer a
    malformed id with 404 first.
- Types: the `checkPermissionsGetRelated` and `checkPermissionsGetRelationship` hook contexts, and the
  `checkPermissions` context of those two methods (`RelationshipReadPermissionHookContext`), type `id` as
  `DirectResourceId | undefined`, as the permission-first order passes it; `PermissionHookContext`'s wrapper carries
  `stage: 'request' | 'record'`. TypeScript hooks that used that id as always set must check it first.
- Security: a PUT that creates also needs the create permission (`checkPermissions` with `method: 'post'`, at the
  request stage once the PUT knows it creates, and at the record stage beside `put`). A caller allowed only to update
  can no longer create records through PUT.
- Security: `patchRelationship` on a parent the caller cannot see answers not found before it reads or locks any target,
  as `postRelationship` and `deleteRelationship` do; it costs one parent read per call.
- Security: file uploads ask `checkPermissions` (stage `'request'`) before a multipart body is parsed, and store files
  only after attribute validation and the record-stage check pass (in `beforeDataCall`), so a refused write parses,
  stores and leaves no file. Until then a file attribute holds a `pending-file:<uuid>` marker: validation hooks, the
  record-stage permission hook and `beforeDataCall` hooks registered before the plugin see the marker; method-specific
  `beforeDataCall` hooks, setters and the response see the URL.
- Security: Express and Fastify run `transport:request` hooks before their 415, malformed-JSON 400 and body-size 413
  answers (Fastify in `onRequest`; `context.transport.request.body` is undefined then), and Fastify no longer validates
  write bodies in its route validation step: the resource method does, as on Express. `context.request.tokenSource`
  (`'header'`, `'cookie'` or `undefined`) says where `context.request.token` came from; guide 24 uses it for CSRF
  protection of cookie-authenticated writes.
- Security: CorsPlugin `credentials` defaults to `false`, so the default `origin: '*'` answers the literal `*` without
  `Access-Control-Allow-Credentials`. `credentials: true` with `origin: '*'` (or `'*'` in an origin array) throws at
  install; name the allowed origins instead, and a `'*'` set later in `api.vars.cors` with credentials on allows no
  origin. `Origin: null` is echoed only when `'null'` is listed literally. An application whose browser pages on other
  origins send cookies must now set `credentials: true` and list those origins.
- Security: Socket.IO allows no cross-origin client by default: without `cors` only same-origin pages and clients that
  send no `Origin` connect, others are refused `Origin not allowed`, and the WebSocket transport checks `Origin` too. A
  malformed `Origin` is always refused; list the other allowed origins in `cors.origin` (a `startSocketServer`
  option, or `transport.cors`). `auth.requireAuth` defaults to true (`Authentication required`); set
  `requireAuth: false` to admit anonymous sockets. `subscribe`, `restore-subscriptions`, `unsubscribe` and handshake
  refusals carry the code and message only of library errors; any other error answers a generic one (`SUBSCRIBE_ERROR`
  / `Subscription failed`, `UNSUBSCRIBE_ERROR`, `RESTORE_ERROR`, `Authentication failed`). Subscribe and each restored
  entry check query permission before validating filters, and a subscription its context cannot query is refused at
  subscribe.
- Security: plain output (`format: 'plain'`) expands a linked record only along a requested include path, to that path's
  depth; any other link reads as `{ id }` (with `_type` when polymorphic). Before, every link to a record anywhere in
  the response was expanded, which a few mutually linked rows could grow exponentially. Clients reading nested fields
  of a linked record without including it must add that path to `include`. JSON:API output is unchanged.
- Security: autofilter refuses a required owner that resolves to `null`, like a missing one
  (`REST_API_AUTOFILTER_CONTEXT`). An optional (`required: false`) owner that does not resolve refuses every write and
  lock (`post`, `put`, `patch`, `delete`, the many-row writes, relationship writes, `lockByIds`, `lockWhere`, `claim`,
  and `scopedQuery` for writes or locks); reads stay unnarrowed. Before, such a caller could write into, or delete
  from, every owner's rows. On AnyAPI storage too, a `manyToMany` whose pivot has autofilter ownership fields throws at
  registration.
- Security: a read asks the query permission (stage `'request'`) of every other resource type its sparse fieldsets or
  include paths name, once per type per request and with no read, before it looks up a field or relationship of that
  type (`query`, `get`, `getRelated`, `queryAll`, `lockByIds`, `lockWhere`, `claim` and a many-row write's read-back).
  A caller refused for that type gets the refusal instead of an "Unknown sparse field" or "Unsupported include path"
  error naming its fields and relationships.
- Security: a hook handler registered with `{ guard: true }` runs even after an earlier handler of its list returned
  `false`. The autofilter's write checks (owner stamping and checking on POST, PUT, PATCH and `postMany`, and the
  shared-row refusals) and the many-row refusals of file fields and positions are guards. Before, a handler placed
  before them that returned `false` let a write store, or move a row to, another owner, or write positions and file
  fields through `postMany` and `patchMany`.
- Security: many-row writes (`postMany` with or without `onConflict`, `patchMany`, `patchWhereIds`, `patchWhere`,
  `deleteMany`, `deleteWhere`) and the bulk routes refuse a caller whose autofilter owner does not resolve
  (`REST_API_AUTOFILTER_CONTEXT`) right after the request permission check, before they check options, rows, ids or
  filters and before a transaction opens. Before, such a caller got field, filter or shape errors.
- Security: replacing a many-to-many set (PATCH and PUT with `relationships`, a PUT whose `relationships` omit the
  set, and `patchRelationship`) no longer removes links to targets the caller cannot see, as `deleteRelationship` and
  to-one writes already keep them; a target that refuses the caller its query refuses the write, and a system context
  still replaces every link. It costs one visibility read (and one existence read when a hidden target is found) per
  1,000 stored links removed; the removal stays one statement.
- Security: table storage writes only the id and declared, persisted fields, as AnyAPI does. A key a hook or plugin
  adds to `data.attributes` without a declared field is no longer written to the column of that name, including one
  that names another field's `storage.column`.
- Security: the library error classes' `toJSON()` no longer include `stack`, so an application that sends a caught
  error to a client no longer sends the server's call stack; `formatError` and the logger still record it, and the
  `SerializedError` type no longer declares `stack`.
- Security: on MySQL and MariaDB, `lockByIds` reads through an index whose columns are the caller's ownership columns
  alone (the id at most after them), when the table has one, so a listed id of another owner is never locked. Without
  such an index it reads the primary key as before; rows of the caller's own owner that a row policy hides are still
  locked when listed, so pass ids from a scoped read.
- Security: Socket.IO runs filter validation, hooks, permission checks and the admission query for at most
  `subscriptions.maxPerSocket` entries of one `restore-subscriptions` message, failed ones included; each later entry
  answers `SUBSCRIPTION_LIMIT`. A `RestApiWriteError` wrapping a non-library error is answered generically, as HTTP
  answers it. `startSocketServer(server, { auth })` reads its options by the plugin's rules: only `requireAuth: false`
  admits anonymous sockets, and only `allowClientProvidedAuth: true` trusts the handshake identity.
- Security: declaring `maxLength`, `minLength` or `pattern` on a `type: 'file'` field throws when the resource is
  added, naming the field and option; these were silently not enforced. Use `accepts` and `maxSize` for the upload,
  and `enum`, `length` or a `validator` for its stored URL.

- Security: Socket.IO caps subscriptions per user and, optionally, per server: `subscriptions.maxPerUser` (default
  500) counts the subscriptions of every socket on this server with the same `auth.userId`, and
  `subscriptions.maxTotal` (unset by default) every subscription on this server. Both answer `SUBSCRIPTION_LIMIT`
  (`Subscription limit reached for this user` / `... for this server`) before any hook or permission check, restored
  entries included, and give the slot back on unsubscribe and disconnect. A socket without a user id is limited per
  socket and by the total only; with the Redis adapter each server counts its own sockets. The three limits must be
  positive safe integers and unknown `subscriptions` keys are refused when the plugin installs, so a value such as
  `maxPerSocket: 'many'`, which silently disabled the per-socket cap, now fails `api.use`.
- Security: inside an `api.transaction`, a statement that calls `set_config` (for example
  `select set_config('app.user_id', '7', true)`) or assigns a MySQL or MariaDB user variable (`select @app_user := 7`,
  `select ... into @app_user`) now forgets the transaction's remembered link checks, so a later link check reads again
  under a PostgreSQL row security policy or row policy SQL that reads that state. Before, such a `SELECT` counted as
  changing nothing and a row the new state hides could still be linked. `SET` and `RESET` already forgot them. Session
  state that a called function or procedure changes is still not seen; see the row-policy guide's security rules.
- Security: a caller whose autofilter owner does not resolve (`REST_API_AUTOFILTER_CONTEXT`) is refused with a
  `RestApiResourceError` of subtype `forbidden` (same code and message, `statusCode` 403): over HTTP single and
  many-row writes, the bulk routes and reads answer 403 with the message and no field, and a Socket.IO subscription
  answers the code and message. Before, it was a plain `Error`: HTTP answered 500 "An unexpected error occurred" and
  Socket.IO `SUBSCRIBE_ERROR`.

- A query without page parameters is the first cursor page: it answers `meta.pagination` (`pageSize`, `hasMore`, and
  `cursor.next` when more rows follow) with `links.first`, and `links.next` when more rows follow, in both formats and
  both storage modes, reading one row past the page and no count; `links.self` is unchanged. Before, it answered the
  first `queryDefaultLimit` rows with no pagination metadata, so a client could not tell the list was cut. Clients that
  took such an answer as every row should follow `links.next` or use `queryAll`.
- A limited to-many include (`strategy: 'standard'`, the default) lists up to its limit per parent on a database with
  window functions, as `strategy: 'window'` does; without them one limit still covers every parent of the level. A
  list the limit cut carries `meta: { hasMore: true, limit }` (plain records: `_relationshipMeta[<relationship>]`), as
  default linkage does. Before, the limit applied to all parents together, so later parents showed fewer children or
  none, with no sign they were cut. With window functions, a limited standard many-to-many include no longer reads its
  parent pairs separately.
- `addResource` refuses a bound the field's type never checks: `min`/`max` on a field that is not `number`, `integer`,
  `epochMilliseconds` or `epochSeconds`, and `minLength`/`maxLength` on one that is not `string`, `email` or `uuid`,
  in the schema or search schema; the message names the bound to declare instead (`maxLength`, `maxItems`). Before,
  such a bound was accepted and checked nothing (`max: 100` on a string accepted any length). `email` and `uuid` fields
  now check their declared `minLength`/`maxLength` (422 `MIN_LENGTH`/`MAX_LENGTH`) and publish them in their JSON
  Schema. A stored AnyAPI definition saved by an earlier release still loads: such bounds are dropped with a warning
  (and a stored `email`/`uuid` length bound is now checked). The positioning plugin reads the position field's
  `maxLength` only.
- AnyAPI: an `indexed` string field declared in code with `maxLength` over 255 is refused at registration ("allows N
  characters, but indexed string slots hold at most 255"). Earlier releases read `max` there and accepted it while the
  slot held only 255 characters. Set `maxLength` to 255 or less, or drop `indexed`; a definition loaded from storage is
  not re-registered and still loads.
- `createKnexTable()` and `generateKnexMigration()` add a lookup index `idx_<table>_<columns>` for each `indexed: true`
  field, each `belongsTo`, `references` or foreign-key column and each polymorphic `(type, id)` pair, unless a declared
  index already leads with the column, the column is the primary key or holds no plain index (JSON, blob, strings
  over 768 characters), or the field says `index: false` (see Added). `generateKnexMigrationDiff()` proposes a missing
  one as an added index and never drops or rebuilds an index for it; on a large existing table generate it with
  `online: true` or build the index first. Before, only declared indexes were created, so includes, default linkage
  and cross-table filters read whole tables.
- Generated diff migrations count the existing rows that break each new unique index or foreign key over existing
  columns, and throw before changing anything, naming each constraint and its count; `warnings` now name every step
  that checks existing rows or makes writers wait (index builds, unique indexes, foreign keys, checks, NOT NULL and
  type changes, MySQL table copies). Before, the migration failed part-way in the database.
- AnyAPI: `ensureAnyApiSchema` adds `any_links (tenant_id, left_id, relationship)` and
  `(tenant_id, right_id, inverse_relationship)`, and `any_records (tenant_id, resource, id)` (on MySQL, MariaDB and
  SQLite only where no older `(tenant_id, resource)` index serves), built online at the next start: on a large table
  run `ensureAnyApiSchema` from a migration before deploying. New tables no longer get `any_records
  (tenant_id, resource)` or `any_links` `(tenant_id, left_id)`, `(tenant_id, right_id)`, `(relationship)` and
  `(inverse_relationship)`; existing tables keep theirs.
- AnyAPI: a new `belongsToPolymorphic` relationship's `idField` takes an indexed slot unless it declares `indexed`, its
  `maxLength` exceeds 255, or no indexed slot is left after the fields declaring `indexed: true`; fields stored earlier
  keep their slots (`moveAnyApiFieldSlot` indexes them).
- On MySQL and MariaDB, reverse polymorphic reads compare parent ids as text where the id field is text (AnyAPI
  linkage, and table storage includes through a `string` id field), as AnyAPI includes already did: a polymorphic id
  stored in another numeric spelling (`'07'` for `7`) no longer matches. Store ids in the parent's own spelling.
- Positioning: with `autoIndex`, `idx_<table>_positioning` (group fields, then position) is declared with the
  resource's table, so `createKnexTable()` and generated migrations build it. On an existing table registration builds
  it and waits for the build, concurrently on PostgreSQL (with a pool of more than one connection), in place without
  a lock on MySQL and MariaDB; a failed build is logged and registration goes on. Any valid index leading with the
  same columns counts, and an index of that name with other columns is reported and left alone. On a bytewise position
  column (PostgreSQL `C`, MySQL `utf8mb4_bin`) the neighbour reads compare the column itself, so the index serves
  them; other collations keep binary comparisons and log a warning. Before, the index was built at registration by a
  blocking `CREATE INDEX`, and the neighbour reads compared an expression no index served.
- `LocalStorage`: an occupied `original` or custom file name gets `_1`, and from the third copy an underscore and
  eight random hex digits (`avatar_3f9c01ab.png`) instead of `_2`, `_3` and so on, shortening the base so the name
  stays within `maxFilenameLength`. Choosing a name costs at most two existence checks however many copies exist.
  Code that predicted the next stored name must read it from the returned URL.
- Positioning on AnyAPI storage: with `autoIndex`, registering a positioned resource whose position and group fields
  sit in no plain string or JSON slot builds an `any_records` index on (tenant_id, resource, group slots..., position
  slot), named `any_records_positioning_<hash>` and shared by resources using the same slots, so a positioned write
  reads one index entry at any group size. Like every `any_records` index it adds work to each write of every resource,
  and its build reads the whole table: on a large `any_records` build it from a migration before deploying. A position
  or string group field in a plain slot logs a warning instead (declare it `indexed: true`). On MySQL and MariaDB a key
  over InnoDB's 3,072 bytes (two string group slots, or any belongs-to or string group on an older table, see below)
  is not built: registration reads the key's size, sends no index build and logs one warning; a key that fits is built.
  Before, canonical resources got no positioning index.
- AnyAPI tenant ids and resource names hold at most 64 characters on every database: a longer `tenantId` plugin option
  is refused at start and a longer resource name at registration, naming the value. On MySQL and MariaDB a new
  `any_records` makes `tenant_id` and `resource` VARCHAR(64), so the positioning index with a belongs-to or string
  group slot fits an InnoDB key (2,552 bytes); PostgreSQL and SQLite keep their columns. **Existing MySQL and MariaDB
  installs** keep VARCHAR(255) columns and work as before, except that such a positioning index is not built and its
  warning names the fix. To get it, from a migration run `await narrowAnyApiKeyColumns(knex)` (exported; pass the Knex
  instance, not a transaction), then start again. It refuses, changing nothing and naming them, while a row holds a
  longer tenant id or resource name; otherwise MySQL copies `any_records`, holding writes to every resource until it
  finishes, so run it in a maintenance window on a big table. Nothing runs it at start. Applications whose tenant id
  or resource name is longer than 64 characters must rename it before upgrading, on every database.
- AnyAPI: `createKnexTable()` reuses the start's canonical schema check (one per registry and slot layout) instead of
  running `ensureAnyApiSchema` on every call, and still rereads and republishes the descriptor. It no longer restores a
  canonical table or index changed or dropped outside the process after start-up; run `ensureAnyApiSchema` for that.
- Reads of one request that do not depend on each other go out together, at most 4 in flight: each to-many
  relationship's default linkage, and a counted page's count beside its page. Outside a transaction each takes a pool
  connection of its own, so one request may hold up to 4; inside one they share its connection and run one after
  another, in order. Statements and hook calls are unchanged.
- `getRelationship` reads a to-one target (belongsTo, polymorphic, `hasOne`) for its identifier only: the target's
  getters and computed fields no longer run for linkage.
- Query projections: **Newly refused.** A write (`post`, `put`, `patch`, `postMany`, `patchMany`, `patchWhereIds`,
  `patchWhere`) whose attributes name a query projection field fails with `RestApiValidationError`, rule
  `FIELD_NOT_ALLOWED` at `data.attributes.<field>` (`data.<row>.attributes.<field>` in a many-row write), message
  "'full_name' is computed by authors and cannot be written; leave it out", as computed-field input is; HTTP answers
  422 with the pointer `/data/attributes/<field>`. Nothing is stored. Before, the field was dropped, the write
  succeeded and only the server log said so ("Query projection input fields ignored", now gone). Clients must leave
  projection fields out of write bodies.
- On table storage, a counted numbered page (`enablePaginationCounts`) calls the `knexQueryFiltering` hooks once per
  list, as AnyAPI storage already did: the count is a copy of the filtered page query, taken before sorting and
  paging, so autofilter resolvers, row policies, application filter hooks and the `search-join` hooks of a
  cross-table filter run once instead of twice, and the total counts the same rows. Filter hooks and row policies no
  longer see `queryPurpose: 'count'` in either storage mode: a page and its count share the one `'collection'` call.
  A hook that set up its count through the `'count'` call must add the same predicate on the `'collection'` call
  (which a policy should already do for every purpose).

- `LocalStorage` now declares `acceptsStream: true`, so its `upload()` receives `file.stream` instead of `file.data`.
  A subclass whose own `upload()` reads `file.data` or `file.filepath` must set `acceptsStream = false` to keep
  receiving the buffered file (see Added).

Quality pass: errors and storage. These change the status or class a caller sees; code that matched driver codes,
messages or the old status must follow.

- Errors: **Status 500 → 409.** A lost race on any write, read or lock (serialization failure, deadlock, lock wait
  timeout or NOWAIT, busy SQLite) fails with the new `RestApiWriteConflictError` (`REST_API_WRITE_CONFLICT`, title
  `Write Conflict`, `details.reason` `serialization`, `deadlock`, `lock_timeout` or `busy`), the driver error as
  `cause`; retry it. Code that matched `40001`, `40P01`, `ER_LOCK_DEADLOCK`, `55P03` or `SQLITE_BUSY` on the error
  must match the library code or read `cause`. A conditional (`If-Match`) write that loses its race still answers 412.
- Errors: **Status 500 → 503.** A database that refuses or drops the connection, or does not answer in time (pool
  acquire or statement timeout), fails with the new `RestApiDatabaseUnavailableError`
  (`REST_API_DATABASE_UNAVAILABLE`, `details.reason` `unreachable` or `timeout`), the driver error as `cause`; a
  connection lost during COMMIT stays the driver's error with outcome `unknown`, since the write may have been saved.
- Errors: a COMMIT that PostgreSQL answers with ROLLBACK throws the new `RestApiTransactionRolledBackError`
  (`REST_API_TRANSACTION_ROLLED_BACK`, still 500) instead of a plain `Error`.
- Storage: **Status 500 → 409.** A client-chosen id another record has (a `post`, a `postMany` row, an ignore upsert)
  fails with `RestApiUniqueViolationError` on `id` ("<resource> already has a record with this id; choose another id",
  `source.pointer` `/data/id`) on table and AnyAPI storage; **newly refused**: two `postMany` rows with one id, with
  `RestApiValidationError` (422, "Identifier <id> appears twice in the batch") at `data.<n>.id`, before any statement,
  unless the upsert keys on `id`.
- Storage: **Status 500 → 409.** On table storage, a clash on a unique index the schema does not declare, and on MySQL
  and MariaDB on a declared key whose index has another name, fails with `RestApiUniqueViolationError` naming no
  field, with no `source`.
- Storage: **Status 500 → 409.** On table storage, deleting a record that a RESTRICT or NO ACTION foreign key still
  references fails with the new `RestApiReferencedError` (`REST_API_REFERENCED`, title `Still Referenced`,
  `details.referencedBy`), as does a write that removes rows other rows still reference (a relationship write's links),
  on SQLite too.
- Storage: **Status 500 → 404.** In a system context, a link to a missing target that a foreign key refuses is the
  link check's `not_found` on every database, instead of PostgreSQL's `23503` or MariaDB's `1452`.
- Storage: a corrupt stored `object` or `array` value fails its read with the new `RestApiStructuredDataError`
  (`REST_API_STRUCTURED_DATA_INVALID`, 500, `details.field`), not a plain `Error`.
- Refusals point at what they refuse: a unique clash at `/data/id` for the id (was `/data/attributes/id`), at
  `/data/relationships/<relationship>/data` for a belongs-to field, which it names by its relationship, and in a
  many-row write at `/data/<n>/…` with `details.index` when exactly one row gives the key (else no pointer); on table
  storage a key widened by ownership fields names only the fields the caller sends, as on AnyAPI. A link to a missing
  or hidden target (404) points at its linkage with `details.relationship` (and `details.index` in a many-row write).
- Many-row writes: an upsert row that clashes with a stored record on a unique index narrower than its keys fails with
  that index's `RestApiUniqueViolationError` (409) at its row on every database and action; before, ignore (and merge
  on PostgreSQL) answered a codeless `RestApiResourceError` conflict. Storage-conversion refusals (indexed slot
  length, date range) and the collation-only key match carry `details.index` and point into their row.

Quality pass: HTTP.

- HTTP: every error object of a library error carries its `code` on every status, violations `meta.rule` and errors
  of `RestApiResourceError` or a subclass (unique, version, referenced, precondition, configuration) `meta.subtype`;
  other errors carry no code. A `RestApiPayloadError` with a 4xx `statusCode` answers that status (was 400 for any
  but 413).
- HTTP: a 413 reads the same on Express and Fastify, naming the limit ("The request body is larger than this API
  accepts (N bytes); send a smaller body"); a 415 names a refused JSON:API media type parameter, or says the API takes
  no file uploads.
- HTTP: a 412 names the resource and id and says to GET it again (or, for a conditional PUT of a missing record, to
  send it without `If-Match`), with `source.header: 'If-Match'`, as the 422 `If-Match` refusals now have;
  `RestApiPreconditionFailedError` takes `reason` (`'stale'` or `'missing'`).
- HTTP: **Status 422 → 500.** A `routeMeta.kind: 'resource'` handler that never calls its `precondition` callback
  answers 500 "An unexpected error occurred" (still rolled back; the log names the fix).
- HTTP: an error response that cannot be sent (a hook's unserializable body) answers 500 JSON:API on Express and
  Fastify, instead of an unhandled rejection or Fastify's own body.
- HTTP: a write body without `data` whose members are not a document's is refused once at `/data` (rule
  `not_a_document`), saying what a JSON:API document looks like (was a `Field not allowed` per member and `Field is
  required`); `included` and `errors` are refused by name. A resource removed after its routes were registered answers
  404 "Resource 'x' not found" (was "Scope 'x' not found").
- HTTP queries: **Newly refused.** A parameter named with the letters a-z only that the API does not read
  (`filters[status]`, `includes`, `returning` on a resource route), a family without its bracketed name (`filter=x`,
  `fields[]=x`, `page=2`) and `include` or `sort` with brackets answer 400 `REST_API_PAYLOAD` at `source.parameter`;
  before, they were ignored and the request answered 200. Other names (`utm_source`, `_t`) stay the application's.
- HTTP queries: **Status 422 → 400.** A removed parameter (`simplified`, `inputRecord`, …) answers 400
  `REST_API_PAYLOAD` at its `source.parameter`, in HTTP words ("Query parameter 'simplified' was removed: HTTP
  responses are always JSON:API documents; remove it"), as any parameter the API does not read; it was 422
  `REST_API_VALIDATION` ("Removed options: simplified. Use format and returning."). Programmatic calls keep their 422.
- Queries: **Newly refused.** `page[offset]`, `page[limit]`, `page[cursor]` and any page key but `size`, `number`,
  `after` and `before` are refused, saying which to use; they were ignored. Over HTTP the answer is 400
  `REST_API_PAYLOAD` at `source.parameter: page[<key>]`, as any query parameter the API does not read; a programmatic
  call gets 422 `UNKNOWN_PAGE_PARAMETER` at `queryParams.page.<key>`. Types: `PageParams` takes only `size` with one of `number`, `after` or `before`, so TypeScript code passing
  another member no longer compiles.
- Queries: page, cursor, between, fieldset and hidden-sort refusals name the member they refuse and say what to send:
  `details.fields` read `queryParams.page.<member>`, `queryParams.filters.<name>`, `queryParams.fields.<type>` or
  `sort` (JavaScript callers reading `page.number`, `page.after`, `queryParams.page` or `queryParams.fields` see the
  new paths), HTTP adds `source.parameter` (`page[size]`, `page[after]`, `filter[range]`, `fields[countries]`), and a
  refused cursor says where a valid one comes from.
- Queries: **Newly refused before SQL.** A `between` filter without two bounds is 422 at `filter[<name>]` (rule
  `BETWEEN_BOUNDS`), and a Socket.IO subscription with one is refused `INVALID_FILTERS` (it was accepted).
- Includes: **Status 422 → 400.** An include path deeper than `includeDepthLimit` fails with `RestApiIncludeError`
  (`REST_API_INCLUDE_INVALID`, `details.maxDepth`, `source.parameter: include`), as an unknown path does, and says
  what to request instead; it was a codeless `RestApiValidationError`. A lone path string is read as a one-path list;
  where no request contract runs first (`getRelated` of a to-one relationship), an `include` that is not a list of
  strings is refused at `queryParams.include` (rule `include_paths`).
- Aggregate: a page size above `queryMaxLimit` is lowered to it, as `query` lowers it (`meta.page.size` reports the
  size used); it was refused with 422.
- Bulk routes: **Status 422 → 400.** An unknown query parameter named with the letters a-z only, another
  `returning` value or a repeated `returning` answers 400 at `source.parameter` (`atomic`, `returning`). **Newly
  accepted:** another name (`utm_source`, `_t`) is left to the application, as on resource routes; it was refused. Body refusals stay 422 at `/data` and say what to send,
  and a repeated id in a bulk `DELETE` points at its entry (`/data/<n>`).
- Express: **Newly refused (415).** Multipart is accepted only by POST, PUT and PATCH of a resource with file fields;
  every other write route of the API (a resource without file fields, relationship and bulk routes) answers 415 under
  `strictContentType` (the default), for a resource without file fields "multipart/form-data is not accepted:
  '<resource>' has no file fields; send application/vnd.api+json or application/json". Before, the form was dropped
  unread and the write ran without it, or failed 422 at `/data`. Custom routes (no route metadata) keep their handling.

Quality pass: writes and reads.

- A missing record is answered one way on every method (`get`, `patch`, `put`, `delete`, the relationship methods):
  "<type> '<id>' not found", with `details.resourceType` and `resourceId` (was "Resource not found", or "Resource not
  found: <type>/<id>" without details).
- Relationships: **Status 404 → 422.** A blank id in relationship linkage is refused as `invalid_resource_id` at its
  member.
- Versions: a versioned write without `expectedVersion` whose row another transaction deletes answers not found (was
  409 `REST_API_VERSION_CONFLICT`); the version conflict names the record and says to read it again and retry;
  `expectedVersion` refusals name their cause (rules `expected_version_unversioned`, `expected_version_create`,
  `expected_version_token`); version refusals no longer tell HTTP clients to use `expectedVersion`.
- Options: **Newly refused.** `delete`, `get`, `query`, `getRelated`, `getRelationship`, `postRelationship`,
  `patchRelationship` and `deleteRelationship` refuse a `returning` option (422, rule `unsupported_option`, "delete
  takes no returning option; remove it") before any statement; it was ignored.
- Many-row writes: **Newly refused.** An unknown option (`onlyif`, `chunksize`, …) is 422 naming the options the
  method takes, with a near-miss suggestion (rule `unknown_option`); it was ignored, so a mistyped `onlyIf` wrote
  every row unconditionally.
- Row locks: **Newly refused.** `lockByIds`, `lockWhere` and `claim` refuse an option they do not take (`returning`,
  `limt`, …) the same way, before any statement; it was ignored.
- Many-row writes: an empty `data` or `ids` is refused one way everywhere (422, rule `required_array`, "...; skip the
  call when there is nothing to write"). **Newly refused on an empty selection:** a `patchWhere` or `deleteWhere` that
  matches no row refuses what it would refuse if rows matched (an unsupported resource, bad options, a bad shared
  record); it succeeded.
- Plain input: a foreign key, or a polymorphic type or id field, in plain attributes is refused with rule
  `foreign_key_in_attributes` at `data.attributes.<field>` (was `deprecated_foreign_key` at `<field>` for belongs-to
  keys), naming the plain relationship member to send.
- Aggregates: **Newly refused.** A measure `where` value its field's type cannot read (`gt: 'abc'` on a number) is 422
  at `measures.<name>.where.<field>` (`.<operator>` added for an operator such as `gt`); it reached the database.
- Wording: these refusals now say why and what to send, codes, rules and statuses unchanged: `FIELD_NOT_ALLOWED`
  (computed field, unknown attribute, unknown filter listing the resource's filters), an incomplete PUT (naming the
  fields), autofilter consistency and missing owner, unknown row policy, resolver or preset (listing the registered
  ones), `lockWhere`'s 1,000-row limit, malformed `email`, `uuid` and `xid8` values, DELETE on a to-one, a replacement
  over hidden members, temporal and xid8 storage limits (at the filter sent, `filter[<name>]`, even one over another
  field, and at a cursor's `page[after]` or `page[before]`), `RestApiBulkInsertIdsError` (rolled back, can be retried)
  and a permission handler's `false` ("<method> on '<resource>' is not permitted for this caller").

Quality pass: registration and install. Each refusal below throws when the plugin is installed or the resource is
added, naming the option, resource or order.

- Runtime: **Newly refused.** `new JsonRestApi()` throws a `TypeError` for an option other than `name` and `logger`
  (`api.options` is always empty), and a hook registration names an unknown option and the supported ones.
- Plugins: **Install order now refused.** `RestApiPlugin`, `RestApiKnexPlugin`, `RestApiAnyapiKnexPlugin`,
  `BulkOperationsPlugin` and `LabelPlugin` installed after `addResource`, and `FileHandlingPlugin` after
  `ExpressPlugin` with uploads on, throw naming the resources or the order to use; `ExpressPlugin` with
  `enableFileUploads: true` and no `FileHandlingPlugin` throws.
- Plugins: **Newly refused at install.** Unknown option names and wrongly typed values of `RestApiPlugin`,
  `ExpressPlugin`, `FastifyPlugin` (which names the Express-only options and what to do instead), `CorsPlugin`,
  `PositioningPlugin`, `LabelPlugin`, `SocketIOPlugin` and `startSocketServer` throw `RestApiValidationError` naming the
  option, with a near-miss suggestion (`SocketIOPlugin` and `startSocketServer` list the supported names instead).
  `BulkOperationsPlugin` refuses any option but `maxBulkOperations`; the storage, autofilter, row-policy, file-handling
  and query-projection plugins still ignore names they do not read. Applications passing extra keys must remove them. A
  misspelt CORS `origin` no longer falls back to `'*'`, an Express `mountPath` must start with `/` and
  `requestSizeLimit` be a size body-parser reads, and a Socket.IO `allowClientProvidedAuth: 'false'` is refused, not
  ignored. A non-boolean connector `httpValidators` throws that `RestApiValidationError` ("ExpressPlugin:
  httpValidators must be true or false (got 'yes')"), not a `TypeError`; so do an `AutoFilterPlugin` `resolvers` and a
  `RowPolicyPlugin` `policies` that is not an object, or an entry of one that is not a function ("RowPolicyPlugin:
  policies.owner must be a function (got 'owner')"), not a plain `Error` (was "Row policy 'owner' must be a function.",
  code `REST_API_ROW_POLICY_CONTRACT`).
- RestApiPlugin: **Newly refused.** A `queryDefaultLimit` or `queryMaxLimit` that is not a positive safe integer, on
  the plugin (at install) or a resource (at `addResource`), and a plugin `queryDefaultLimit` above its `queryMaxLimit`
  (a side not given taking its default), at install. Before, `0` meant the default and other values failed every
  collection read as the caller's `page[size]`.
- Positioning: **Late install now checked (breaking for late installs).** `PositioningPlugin` installed after its
  resources checks every resource already registered as it checks a later one, and with `autoIndex` declares and
  builds their `idx_<table>_positioning`. A late install over a resource without a position field (or with a setter on
  it, or an unknown group field) now throws; list such resources in `excludeResources`. Before, a late install skipped
  every check and index.
- Positioning: **Status 422 → 409.** A new key longer than the position field's `maxLength`, or a stored key that is
  not a fractional key, fails with the new `RestApiPositionMaintenanceError` (`REST_API_POSITION_MAINTENANCE`, title
  `Positions Need Maintenance`, `details.reason` `key_too_long` or `invalid_key`, no `source`; "This list needs
  maintenance (an offline rebalance); try again later"); the repair goes to the error log. A lock table install cannot
  create rejects naming the table and its provisioning statement (driver error as `cause`); the many-row refusal names
  the fields sent and says to omit them, even unchanged.
- Storage plugins: **Status 422 → 500 for writes.** A built-in method called without a storage plugin fails with the
  new `RestApiConfigurationError` (`REST_API_CONFIGURATION`, subtype `missing_storage`, HTTP 500 `Server Configuration
  Error` with its message) naming `RestApiKnexPlugin` and `RestApiAnyapiKnexPlugin`; before, a read failed with a
  TypeError and a write with a 422.
- Relationships: **Status 400 or 422 → 500.** A relationship to a resource never registered fails with
  `RestApiConfigurationError` on every path, worded one way and naming the relationship (was "Related resource 'x' not
  found", "Pivot table resource 'x' not found", "Via relationship ... not found or not polymorphic" and others). An
  include of such a relationship is one of those paths (was `RestApiIncludeError` "Unsupported include path", 400); an
  include naming no relationship stays that 400.
- Relationships: **Newly refused at registration**, once both resources exist, in either order: a `hasMany`/`hasOne`
  `foreignKey` the target does not declare, a `via` naming no belongsToPolymorphic of the target that lists the
  parent, a pivot missing its `foreignKey` or `otherKey` field, an include `orderBy` naming a hidden, structured or
  unknown target field; also a relationship `type` other than `hasOne`, `hasMany` or `manyToMany` (without
  `belongsToPolymorphic`) and a definition that is not an object. On AnyAPI a field another server added counts.
- Includes: **Newly refused at registration.** `include.strategy: 'window'` with a limit (`limit: null` or `false`
  cuts nothing and registers) on a database whose settled capabilities lack window functions; after a provisional start, a request including it answers 500 `REST_API_CONFIGURATION` (was
  400).
- Sorting: **Newly refused at registration**, on both storages: a `sortableFields` or `defaultSort` entry naming no
  field (rule `unknown_sort_field`; on AnyAPI before the registry stores the declaration) and a `defaultSort` entry
  the sort contract refuses (`unsortable_default_sort`); before, `?sort=` on such a name answered 500.
- Search: **Newly refused at registration.** A dotted `actualField`/`oneOf` path no request could follow (ambiguous,
  unindexed, structured target, no relationship), once every resource on it is registered, and a `polymorphicField`
  that is not a belongsToPolymorphic of the resource; before, the first request using it answered 500 or 422. On
  AnyAPI a field another server added counts.
  Circular-path messages list the walk in order.
- Versions: **Newly refused at registration.** A `versionField` resource on a Knex client other than `pg`,
  `postgresql`, `mysql2`, `mysql`, `better-sqlite3` or `sqlite3` (it was refused at each write with
  `expectedVersion`); `versionField` and `lockVersionField` refusals name the rule broken.
- Knex tables: **Newly refused before any SQL.** An unknown foreign-key `onDelete`/`onUpdate` rule, a `references`
  without `table`, `indexes`, `foreignKeys` or `checkConstraints` that are not arrays (also at `addResource`), and a
  `number` with `precision` or `scale` alone; `generateKnexMigrationDiff` refuses unknown options and the resource
  method options beside `options`.
- Knex tables: `alterKnexFields` gives one refusal per condition on every database: a missing column (on MySQL and
  MariaDB too, before any change), SQLite's enum rebuild, and stored rows the new definition refuses (NULLs under
  `required` included, driver error as `cause`); snapshots and diffs say when a table does not exist and how to create
  it and refuse schema-qualified names clearly; `addKnexFields()` and `alterKnexFields()` without `fields` refuse
  alike on both storages.
- AnyAPI: refusals name the field and the next step: slot exhaustion (`ensureAnyApiSchema`), unsupported types,
  declaring `unique` over records that share a value, the migration-required refusal (what would move), and
  `alterKnexFields` (naming `migrateField`, `moveAnyApiFieldSlot`, `retireKnexFields`); direct registry calls see
  their own option names (`canonicalFieldMap`, `canonicalField`).
- Socket.IO: a refused filter names the filter and reason with `details.fields` and `violations`, and library refusals
  carry their `subtype`. A refused connection's `connect_error.data` carries its `code` (`AUTHENTICATION_REQUIRED`, the
  library error's code, or `AUTHENTICATION_FAILED`), and a library error's `subtype` and field `details`. A Redis
  failure at start names the `redis` option, the driver error as `cause`. Without an acknowledgement, `unsubscribe`
  emits `unsubscribe.error` and `restore-subscriptions` emits `restore-subscriptions.error` or `subscriptions.restored`;
  their failures keep a library error's code (was `UNSUBSCRIBE_ERROR` / `RESTORE_ERROR`).
- Files: upload refusals (MIME, size, unknown file field) point at `/data/attributes/<field>` with rules `file_type`,
  `file_size` and `FIELD_NOT_ALLOWED`, and size refusals give both sides in bytes. **Status 500 → 422:** an extension
  outside `LocalStorage`'s `allowedExtensions` (`RestApiValidationError`, rule `file_extension`), an upload to a field
  whose storage has no `upload()` (`file_upload`) and an adapter's own `RestApiValidationError`, each at the field.
  **Newly refused at `addResource`:** a storage `upload` or `delete` that is not a function.
- LocalStorage: **Newly refused.** `new LocalStorage(options)` throws a `TypeError` naming an unknown option, an
  unknown `nameStrategy`, `custom` without `nameGenerator`, an empty `directory` or `fileBaseUrl`, a non-boolean
  `preserveExtension`, a malformed `allowedExtensions` entry or a `maxFilenameLength` that is not a positive integer
  (`0` meant 255). It counts `maxFilenameLength` in UTF-8 bytes, keeps the letters, marks and digits of any script in
  `original` names, percent-encodes the name in the URL it returns, and gives a file with no client name its MIME
  extension.
- Multipart: Busboy and Formidable refuse in the same words, naming the limit and pointing at
  `/data/attributes/<part>` for a part's own limit; Formidable reads files and their types as Busboy does; a file
  input left empty (no file name, no bytes) sends no file on either parser, so the stored file is kept.
- Peers and runtime: an optional peer that is installed but fails to load is reported with its own error ("Plugin 'x'
  could not load 'y': ..."), the import error as `cause`; a missing plugin dependency names the export to install
  first; a forged `context.system` throws a `RestApiError` (`REST_API_SYSTEM_CONTEXT_FORGED`) naming
  `createSystemContext(reason)`; `api.addRoute` names the member it refuses and refuses a handler that is not a
  function.
- Logging: **Level changed**: a write the library refuses (validation, not found, forbidden, a version or write conflict, a unique violation, a record still referenced, a failed precondition: a `RestApi…Error` answered with a 4xx) is logged at `info` instead of `error`, both as `Error in <METHOD> method` and as the connectors' `HTTP request error` / `Fastify request error` (reads included: a 404 GET is an `info` entry too). Unexpected failures (500, 503, database and other foreign errors, a framework's body refusal) stay at `error`, so applications watching error logs see fewer entries; a logger without `info` no longer records refusals. The write log now names the refusal's code (`REST_API_UNIQUE_VIOLATION`, not the driver's `SQLITE_CONSTRAINT_UNIQUE`), as the storage's wording of a duplicate or foreign key now happens before the log.
- AnyAPI: **Newly refused:** a write planned against a resource schema another server changed since (a server that
  has not reloaded yet, or a write that waited while `migrateField`, `retireKnexFields`, `addKnexFields`, a changed
  registration or `moveAnyApiFieldSlot` held the resource) is refused by the `any_records` trigger before it writes,
  on SQLite, PostgreSQL and MySQL/MariaDB. Outside a caller transaction the library reloads the resource and repeats
  the call once (never a call whose write committed, refused from its `afterCommit` hooks); refused again, or inside
  a caller transaction, the call fails with `RestApiWriteConflictError`
  (`REST_API_WRITE_CONFLICT`, 409, `details.reason` `schema_changed`) to retry. Before, it wrote the slots its old
  descriptor named, so a value could land in a slot the change had moved or retired. On MySQL/MariaDB a
  REPEATABLE READ writer that started before a field became unique now gets this conflict rather than
  `RestApiUniqueViolationError`. `ensureAnyApiSchema` adds the nullable `any_records.schema_version` column (no
  table rewrite; the plugin runs it at start unless `ensureSchema: false`, when a migration must run it before this
  release writes) and replaces the triggers; rows stored before it, and writes of earlier releases, are not
  checked. A server of an earlier release that starts meanwhile puts its unchecking trigger back on PostgreSQL and
  MySQL/MariaDB; the next start of this release replaces it and clears the versions written in between, but until
  then no write's schema version is checked. Upgrading: stop every server of an earlier release before a server of
  this release first writes. No write sends an extra statement.

### Added

- Many-row writes: `deleteWhere` takes an opt-in `limit` (a positive integer). A selection of more rows is refused
  with `RestApiValidationError` (422, rule `row_limit`, "deleteWhere selects more than N rows (its limit); nothing was
  deleted...") before any row is deleted, in both storage modes, and after the permission checks of the rows it read,
  so a caller refused a row gets that refusal, not the selection's size; the selection reads at most `limit + 1` ids. Within
  the limit it deletes as before, and without `limit` nothing changes. A `limit` that is not a positive integer is
  refused (rule `many_row_input`) before any statement.
- Table storage: an `indexes` entry with `unique: true` may set `nullsDistinct: false` on PostgreSQL 15 and later, counting NULLs in the key as one value (`NULLS NOT DISTINCT`): `createKnexTable`, `generateKnexMigration` and `generateKnexMigrationDiff` (online too) write it, and the PostgreSQL snapshot reads it back, so the diff stays clean. **Newly refused** at `addResource`: `nullsDistinct: false` on SQLite, MySQL, MariaDB, PostgreSQL before 15 (once the server has given its version; a provisional start checks when it settles) and AnyAPI storage, or on a non-unique index, and a non-boolean `nullsDistinct`, each naming the index, the option and why. Before, the option was ignored and rows repeating a key with a NULL member were stored.
- AnyAPI: `moveAnyApiFieldSlot(knex, params, { online: true, batchSize, onProgress })` moves a field between plain and
  indexed slots while the resource's writes go on: writes fill both slots during a batched copy (fenced by the
  schema version, so a server that planned before is refused and repeats its write), a short switch under the
  resource's lock re-copies any record whose slots differ and repoints the field, and the old slot is cleared in
  batches. A stopped move keeps its slot reservation and is finished by the same call; other moves of the resource
  are refused meanwhile. Without `online` the move is unchanged (one transaction that holds the resource's writes).
- Socket.IO: an `unsubscribe` sent without an acknowledgement emits `subscription.removed` with `{ subscriptionId }`
  when it succeeds, as `subscribe` emits `subscription.created`. Before, success sent nothing.
- Migrations: `alterKnexFields` and `generateKnexMigrationDiff` take an opt-in `lockTimeout` (milliseconds, no
  default) under `options`: a statement that waits longer for a lock fails with the driver's lock timeout error
  instead of making later writers queue behind it (PostgreSQL `lock_timeout`, MySQL and MariaDB `lock_wait_timeout`
  in whole seconds, SQLite `busy_timeout`), and the session's setting is put back afterwards. A value that is not a
  positive whole number is refused with a `TypeError`. `MIGRATION_DIFF_OPTIONS` and the unknown-option messages
  list it.
- PostgreSQL: `introspectKnexTableSnapshot` and `generateKnexMigrationDiff` read a schema-qualified `tableName`
  (`app.memberships`) in that schema (newly accepted input), naming each foreign key's parent table in that schema
  too (`app.members`), as the declaration does. Before, it was refused as "names a schema"; MySQL,
  MariaDB and SQLite still refuse it.
- Express, Fastify and CORS: the fixed refusals carry stable codes: `REST_API_NOT_ACCEPTABLE` (406),
  `REST_API_ROUTE_NOT_FOUND` (404 for an unknown route), `REST_API_UNSUPPORTED_MEDIA_TYPE` (415) and
  `REST_API_CORS_ORIGIN` (the CORS 403); the type `RestApiTransportErrorCode` names them.
- Express and Fastify: every 503 carries `Retry-After: 1`: the one for an unreachable or timed-out database
  (`REST_API_DATABASE_UNAVAILABLE`) and the bulk insert ids one (`REST_API_BULK_INSERT_IDS`); no other refusal, the
  409s included, carries the header.
- An autofiltered resource that declares a bare `unique: true` on a field other than its ownership fields logs a
  warning at `addResource`: the value is unique across every owner, and the warning names the owner-scoped forms
  (`indexes: [{ columns: [<owner>, <field>], unique: true }]`, AnyAPI `unique: { scope: [<owner>] }`). Nothing is refused.
- File uploads: a storage adapter that declares `acceptsStream: true` receives `file.stream` (a `Readable`, closed by
  the plugin once `upload()` settles) with `filename`, `mimetype` and `size`, and no `data`, `filepath` or `cleanup`.
  For such a field Busboy writes the part to a temporary file beneath its new `uploadDir` option (default: the OS
  temp directory) and Formidable keeps the file it wrote, so neither holds the file in memory: a 2 MiB and a 20 MiB
  upload both leave 0 bytes of it in the parse result, read in 64 KiB chunks, where a buffered adapter is still
  handed the whole file. `maxSize` (still refused with the whole size), `accepts`, temporary-file removal and the
  rollback's `delete(url)` apply as before. Adapters without the flag, or with `false`, get the parsed file as
  before; any other value fails `addResource`. `LocalStorage` declares it and writes streams; a subclass whose own
  `upload()` reads `file.data` sets `acceptsStream = false`. Types: `FileStorage.acceptsStream`,
  `StreamUploadFile`. See guide 26.
- `aggregate` `sum` and `avg` take a product of numeric fields in place of a field,
  `{ sum: { multiply: ['quantity', 'cost'] } }`, computed in the same statement (also inside a
  measure's `where`), on table and AnyAPI storage. Each field passes the checks a summed field does;
  a row with a null factor is left out, as SQL does. A product with a decimal field and no
  floating-point field keeps the database's exact value, as a decimal sum does.
- A batch hook, `beforeMergePostMany`, runs before a `postMany` upsert updates its matched rows, with their ids in
  `context.mergedIds`; Socket.IO uses it to report merged rows as `resource.updated`.
- Socket.IO: a `redisAdapter` option (plugin or `startSocketServer` options, the latter winning) is passed to
  `@socket.io/redis-adapter`'s `createAdapter`. Its `key` gives a server its own channel prefix, so applications can
  share one Redis server without receiving each other's broadcasts; without it the adapter keeps its default
  `socket.io`.

- Field option `index: false` keeps the table helpers' lookup index (see Changed) off a column.
- `generateKnexMigrationDiff` option `online: true` (PostgreSQL): indexes are built concurrently, and foreign keys and
  checks added `NOT VALID` and then validated while writes continue, in a migration exporting
  `config = { transaction: false }`. Each step first checks whether it was done, so a migration that stopped (an
  interrupted build, a validation that found rows) can be run again and finishes what it began. It refuses to replace
  an index or foreign key under the same name; on other dialects it changes nothing and says so.
- `generateKnexMigrationDiff` option `widenFloatColumns: true` alters single-precision `float(M,D)`/`real` columns
  behind number fields, made by earlier versions, to double precision.
- AnyAPI: `narrowAnyApiKeyColumns(knex)` narrows an older MySQL or MariaDB `any_records.tenant_id` and `resource` to
  VARCHAR(64) (see Changed); it resolves whether it changed them and does nothing elsewhere.
- AnyAPI: `AnyapiRegistry#listDescriptors(tenant)` returns every stored descriptor of a tenant, read with one statement
  per registry table; `api.anyapi.loadResources()` uses it instead of one read per resource.
- Hooks accept `recordBlind: true`, or a function of the resource, for a handler that never reads or changes the
  operation's records; such a handler adds no stored-row read to single patches and deletes, no read after a write and
  no copy of a read's records. `hookNames(event, scope, { seesRecord: true })` lists the other handlers. Any other
  `recordBlind` value throws a `TypeError`.
- Bulk HTTP routes: `POST` and `PATCH /RESOURCE/bulk?returning=minimal` answer the written identifiers,
  `{ data: [{ type, id }] }`, without reading the records back; the default stays full records.
  `DELETE /RESOURCE/bulk` takes `returning=minimal`, its only answer. Another `returning` value, a repeated one or
  another query parameter named with a-z only is refused with 400 at `source.parameter` (see the Quality pass's lines
  under Changed).

- Errors (Quality pass): new exported classes, typed in `types/errors.d.ts`: `RestApiWriteConflictError`
  (`REST_API_WRITE_CONFLICT`, 409), `RestApiDatabaseUnavailableError` (`REST_API_DATABASE_UNAVAILABLE`, 503),
  `RestApiTransactionRolledBackError` (`REST_API_TRANSACTION_ROLLED_BACK`, 500), `RestApiReferencedError`
  (`REST_API_REFERENCED`, 409), `RestApiConfigurationError` (a `RestApiResourceError`, `REST_API_CONFIGURATION`, 500),
  `RestApiPositionMaintenanceError` (`REST_API_POSITION_MAINTENANCE`, 409) and `RestApiStructuredDataError`
  (`REST_API_STRUCTURED_DATA_INVALID`, 500, constant `REST_API_STRUCTURED_DATA_ERROR_CODE`).
  `RestApiUniqueViolationError` takes an optional `message`, `RestApiPreconditionFailedError` a `reason`, and
  `RestApiResourceError` details may carry `relationship`, `index` and `path` (type `RefusalLocation`).
- Types (Quality pass): `ExpressPluginOptions` and `PositioningPluginOptions` are exported, and `api.use` checks the
  options of every built-in plugin but `AutoFilterPlugin` and `RowPolicyPlugin` by the plugin's name at compile time
  (file handling and query projections take none); `knex-constants.d.ts` declares `ROW_COUNT_KEY`,
  `LINKAGE_READ_PAGE_SIZE` and `LINK_VISIBILITY_BATCH_SIZE`.

### Fixed

- A thrown value whose prototype cannot be read (a Proxy whose `getPrototypeOf` trap throws) now reaches the caller
  as the failure, as it did elsewhere: an AnyAPI write's `schema_changed` check, a many-row write's row placement
  and `patchWhere`'s placeholder-id check tested it with `instanceof`, so the trap's own error replaced it.
- AnyAPI: an `api.transaction` whose write was refused as `schema_changed` now rejects only after the resource
  reloaded from committed metadata, so retrying the transaction at once plans against the new schema. Before, the
  reload ran unawaited beside it, so an immediate retry was planned against the old schema and refused again.
- AnyAPI: inside an `api.transaction` callback, resources added (`addResource`), loaded (`loadResource`,
  `loadResources`) or reloaded (`reloadSchema`, `handleSchemaChange`, `createKnexTable`) store and read their metadata
  in that transaction, on its connection. Before, each took a second pool connection, so on a pool of one (an
  on-device PostgreSQL) it waited for the acquire timeout and failed. What they publish now lasts only if the
  transaction commits: on a rollback a resource added or loaded in it is unpublished, and a reloaded one gets back
  the schema it had; `onSchemaChanged` for a registration in it runs after the commit. A request made in the callback
  without `transaction` still checks and reloads its schema outside the transaction, on committed metadata.
- AnyAPI: a unique clash names its field from the published descriptor, which now carries the key mapping
  (`uniqueKeys`, read with the descriptor for a resource with unique fields), not from a read after the failure. In
  a PostgreSQL caller transaction the field was read on a second connection, and on a pool of one the error named no
  field after the acquire timeout. **Changed:** there, a single-record write that did not name the field (bringing a
  record back) reports no stored value, since the aborted transaction takes no read.
- AnyAPI: a write that waited on a schema change (`moveAnyApiFieldSlot`, `migrateField`, `retireKnexFields`) no
  longer commits into the slot the change emptied or retired, where its value was lost or hidden: it is refused,
  and repeated against the new slot (see Changed).
- `postMany` stores rows that carry different fields (one alone sets an optional field, say) in request order, in
  both storage modes and on every database, so generated ids follow the request; before, rows were inserted grouped
  by their field set, the odd row after the others. A field a row leaves out still gets its column's default. Rows
  that name their own id are still inserted apart from rows that do not.
- `generateKnexMigrationDiff` no longer warns "Skipping check constraint alteration" for an unchanged named check
  comparing a string, such as `note <> 'forbidden'`: PostgreSQL's stored `::text` casts and MySQL/MariaDB's `\'`
  escapes inside literals are undone before the clauses are compared.
- `LocalStorage`: a `filepath` source swapped for a symbolic link or a hard link between its check and its rename
  into place is refused ("The upload source changed while it was moved into place; nothing was stored") and the
  moved link removed. Before, the link was stored, and the stored file's mode was set on the file it pointed to.
  The moved file is checked and given its mode through one handle opened without following links, so a link put at
  the destination after the move is refused the same way instead of having its target's mode set.
- Express: a multipart write to any route of a resource with file fields other than its upload routes (`POST /api/<type>`,
  `PUT`/`PATCH /api/<type>/{id}`; so its relationship, bulk and DELETE routes) answers its 415 with
  "multipart/form-data is not accepted: this route takes no file uploads; upload through POST /api/<type> or
  PUT/PATCH /api/<type>/{id}, and send this route application/vnd.api+json or application/json" (the API's own mount
  path). Before, it read "Content-Type must be application/vnd.api+json or application/json". Status unchanged.
- Express multipart (Busboy and Formidable): after a refused part (a parser limit, a malformed body, a repeated file)
  the parser reads at most 64 KiB more of the body; a client that keeps sending gets the 413 or 400 and then the
  connection closes (`Connection: close` when the refusal's headers are still unsent). Formidable refuses a file over
  `maxFileSize` as soon as it passes the limit, with the same 413. Before, the rest of the body was read and thrown
  away, however long it was.
- Express and Fastify: a refusal answered before the body is read (a request hook's or permission refusal, such as a
  refused upload, a 406 or 415, a 413 for a declared length over the limit) or after a parser gave up on it (a body
  found over the limit while reading) reads at most 64 KiB more of the body, then closes the connection, with
  `Connection: close` when the declared length is past 64 KiB. Express answers a JSON body without a content encoding
  whose declared length is over `requestSizeLimit` with its 413 before reading any of it. Status and body unchanged; a smaller refused body
  keeps the connection. Before, the server read the rest of a refused body (Node, Express's body-parser) before
  answering or after, however long it was, keeping the connection.
- `email` fields: **Newly refused.** A domain with an empty label (`a@.b.c`, `a@b..c`, a trailing dot as in
  `a.b@c.d.`) is 422 `TYPE_CAST_FAILED`, on writes and equality filters and in the published JSON Schema pattern;
  before, it was stored. The check still runs in one pass.
- `claim` on MySQL and MariaDB: with an index that fixes the owner and every filter (each a one-value equality) and
  then reads the rows in `sort` order, on a resource without a row policy, a claim is one `FOR UPDATE SKIP LOCKED`
  read forced onto it with `LIMIT`, whatever other transactions hold; before, it read candidates and paid a lock
  statement per window of held rows (13 statements past 40 held rows for a claim of 5, now 1). Every row such a read
  examines matches, so it holds only the rows it claims. Otherwise (another filter, a row policy, no such index) it
  claims in windows as before, since InnoDB would hold every row the read examined and the claim's filters turn
  away, and another worker would skip them.
- `scopedQuery`: **Newly refused.** Outside a system context, a `hidden: true` field named in `columns` is 422 at
  `columns.<n>` (rule `scoped_read`), and the default derived table leaves hidden fields out; before, both returned
  them (`columns: ['id', 'password_hash']` returned the hashes). A system context reads them as before.
- Many-row writes: **Newly refused on an empty selection.** A `patchWhere` that matches no row, on a resource whose
  `normalizeId` throws a `RestApiValidationError` naming no field, is refused as a matching one is; before, only a
  refusal naming the placeholder id `data.0.id` was meant to pass, but one naming no field passed too.
- In table storage, the `links` of a relationship read through `include` (`GET /api/books/1?include=author`) left out
  the connector's `mountPath` or `publicBaseUrl` (`/books/1/relationships/author`); they are now built like every
  other link, under the API prefix.
- AnyAPI: a reload of a resource whose stored definition is gone (`RestApiResourceError`, subtype `not_found`, "Resource
  '<name>' is not registered in AnyAPI storage") names the resource in `details.resourceType` and leaves
  `details.resourceId` undefined; before, it said `resourceType: 'scope'` with the name as `resourceId`. **Changed details.**
- AnyAPI: resources reloaded at the same moment (schema notices, schema checks, `reloadSchema()`) read their stored
  settings together, one statement per registry table, instead of three statements per resource (20 resources: as
  many statements as 2, instead of 60). `registry.listDescriptors(tenant, { resources })` reads only the named resources.
- AnyAPI: a registration that changes nothing (every unchanged server start) reads the stored definition without a
  row lock and writes nothing, so it no longer queues behind, or deadlocks (`40P01`) with, the shared lock each record
  write takes on the resource's `any_resource_configs` row. A changing registration still locks the row, then plans
  from what is stored under the lock; in a caller's REPEATABLE READ transaction on MySQL/MariaDB it reads the stored
  fields with a locking read, so it no longer plans from a snapshot older than the row it locked.
- AnyAPI: `api.anyapi.getSchemaVersion(resource, { transaction })` and `registry.listDescriptors(tenant, { transaction })`
  read in the given transaction (and `listDescriptors` then caches nothing). Before, both ignored it and took a second
  connection from the pool, which waits for ever when the transaction holds the only one (a single-session database
  such as PGlite). `listDescriptors` is now declared in `types/anyapi.d.ts`.
- AnyAPI: `register()` / `registerResource()` given `{ transaction }` (an `api.transaction`) survive another server
  creating the same new resource at the same moment: the insert that meets the other's row is undone alone (a
  savepoint on PostgreSQL) and the registration goes on as an update of that row, so the caller's transaction and its
  other writes commit. Before, it failed the whole transaction with the driver's unique error (`23505` on
  `any_resource_configs_tenant_id_resource_unique`), so a host had to register on a second connection first. On
  SQLite a transaction that read before the other server wrote is still refused as a write conflict, to retry whole.
- An `addResource` refused by a `resource:added` hook that runs after the schema is compiled could leave the
  refused resource in the many-to-many and inverse-version indexes, when a request read them while it was being added:
  a later delete of a linked resource then cleaned the refused resource's pivot too. The indexes now rebuild when a
  resource they list is no longer registered.
- A `hasOne` whose parent holds several children read the highest with `ROW_NUMBER()` on databases with window
  functions and with `MAX ... GROUP BY` without them; it now has one form, the GROUP BY, everywhere, with the same rows
  and statements.
- On PostgreSQL table storage, a polymorphic id kept as text that names integer ids was compared as
  `cast(id as text) = text_id` alone, so a read from the polymorphic side could not seek the target's primary key (a
  filter on the id read every target row). The comparison now also matches the text, when it is an integer's own decimal
  text, as a bigint, with the same matches; guide 07 says to declare the id field with the target ids' type.
- A cross-table filter through a `hasMany`, a reverse polymorphic `hasMany` or a many-to-many read the parents with
  `SELECT DISTINCT` over every column of the row, joined to the children; it now keeps the row as it is and reads the
  matching parents' ids in one subquery (`id IN (SELECT ...)`), with the same rows, page and count, and the statements
  sent do not grow with the children. Locks, claims and MySQL selection writes still refuse such a filter, as a join.
- On PostgreSQL table storage, a cross-table filter through a polymorphic belongs-to whose id field is text and whose
  targets have integer ids failed with `operator does not exist: character varying = integer`; the join now compares
  the ids as the other polymorphic comparisons do.
- A `cors` RegExp origin changed in place with `RegExp.prototype.compile()` is answered as it now stands; before, the
  changed pattern was refused and the old one still admitted.
- `LocalStorage` moves a temporary source file into place only when its owner and group match those its stored file
  would get, and copies it otherwise, so a stored file keeps the uploads folder's group.
- Transaction checks (`api.transaction`) now forget a remembered check when a raw condition names the table through
  `??` or `:name:` bindings, and named bindings no longer throw a `TypeError`.

- The `validator` field option (a synchronous `(value, object, context) => message | undefined`, already in the public
  types) works. Before, it made every post, put and patch of the resource fail with a JSON Schema export error, and
  Fastify failed to register the resource's write routes. A message it returns refuses the write with 422
  (`CUSTOM_VALIDATOR_FAILED`).
- File uploads: a file field's own rules (`enum`, `length`, a `validator`) apply to the stored URL right after the
  upload; while the field holds its pending-file marker they are skipped, so a valid upload is no longer refused or
  stored without its file under a truncated marker. A URL the rules refuse fails the write with 422 and the file is
  deleted on rollback; a string the client sends for a file field is validated as before.
- AnyAPI: `postMany` rows created without an id no longer fail the batch with a unique-constraint error when a client
  already chose one of their row numbers as an id; they get ids one past the resource's largest integer id, as single
  creates do.
- A PUT that creates a record and links existing positioned children no longer moves those children to the end of
  their list, and every write (`post`, `put`, `patch`, `delete` and the relationship writes) starts without the
  operation state (id, input, `minimalRecord`, `originalMinimalRecord`, `exists`, `isCreate`, `isUpdate`) left on a
  reused context or on the copy a nested child write receives.
- AnyAPI `unique: { ignoreCase: true }` on PostgreSQL folds case through the `pg_c_utf8` collation
  (PostgreSQL 17+), else ICU's `und-x-icu`, so "Crème" and "CRÈME" clash whatever the database's
  locale; plain `lower()` follows `LC_CTYPE` and in a `C`-locale database folded A-Z only. A server
  with neither collation keeps `lower()`. When the fold changes, `ensureAnyApiSchema` recomputes the
  keys of case-insensitive fields in the same transaction (one pass over those resources' rows; on a
  large `any_records` run it from a migration before deploying) and, if two live records now share
  a value, fails with `RestApiUniqueViolationError` naming it, changing nothing. MySQL and MariaDB
  already folded non-ASCII letters (utf8mb4); SQLite still folds ASCII only.
- `hasOne` includes load their nested includes once for all parents, instead of once per parent.
- `getRelationship` reads and permission-checks only the requested relationship.
- A configured include `limit` above 1000, or above the target's `queryMaxLimit`, is no longer silently cut.
- A `manyToMany` declared without `target` targets the resource of its own name everywhere: versioned parents advance
  their revision on link writes and member deletes, many-row deletes of members of a versioned owner are refused, and
  member deletes remove their pivot rows. Plain-format writes to a `manyToMany` whose `target` differs from its name are
  no longer refused, and plain input refuses a non-list value for a to-many relationship.
- `expectedVersion` works on PostgreSQL configured with Knex `client: 'postgresql'`, and text search there casts
  non-text columns.
- Inside a transaction on MySQL/MariaDB, a write's `returning: 'full'` response no longer shows a to-one link as `null`
  when its target was committed after the transaction's first read.
- `id` is always sortable, listed in `sortableFields` or not, so `queryAll` without a sort and many-row writes with
  `returning: 'full'` no longer fail with "Field 'id' is not sortable".
- `query`, `post`, `put` and `patch` no longer change the `queryParams` object the caller passes in.
- `patchMany`/`patchWhereIds`/`patchWhere` no longer spend CPU that grows with the square of the rows when permission
  hooks are installed; `patchMany`/`patchWhereIds`/`deleteMany` on resources without autofilter owners report a row
  deleted after the visibility read as not found instead of as written (on MySQL/MariaDB with one more locking read
  per chunk).
- Many-row patches of a positioned resource that change a grouping field are refused instead of keeping the old
  position key in the new group.
- `claim` on MySQL/MariaDB no longer keeps rows it did not take locked, which could leave other workers with nothing.
- Socket.IO subscriptions with equal filters, auth and context share one query before and after each write, and an
  upsert's merged rows are announced as updates, including one the merge moves out of a filter.
- Relationship writes naming targets in another ID spelling match them in one query per target type (per 200 IDs)
  instead of one per ID.
- `patchRelationship` answers an unknown relationship as `relationship_not_found`, after its permission hooks (see the
  permission-first entry above), and writes nothing.
- A failed `api.addResource` no longer leaves the resource registered.
- `formatError` and `formatErrorSummary` render a thrown string, number, bigint or symbol as the message.
- `LocalStorage` applies `allowedExtensions` to extensions taken from the MIME type (and the `.bin` fallback), and the
  `original` strategy no longer keeps an upper-case extension in the name (`Photo.JPG` is stored as `Photo.jpg`). A file
  without a MIME type fails a typed field with a 422 instead of a TypeError.
- `RowPolicyPlugin` no longer breaks resources without `rowPolicy` added before it; lock reads also lock SELECTs nested
  in a row policy subquery's set-operation members.
- `modify()` callbacks on a read-only `scopedQuery` view can no longer reach the Knex client or replace the source
  table.
- HTTP: a 500 from a write nested in a transaction (every `If-Match` write) no longer shows the database or hook
  message.
- Express: `middleware.beforeAll` runs once per API request, only under `mountPath`. Express and Fastify: a `mountPath`
  with a trailing slash serves routes at `/api/...`. Fastify: CorsPlugin's preflight route answers only under
  `mountPath`, and `context.transport.request.path` no longer includes the query string.
- On MySQL/MariaDB, a blob resource registered before the database answered is checked against
  `max_allowed_packet` once capabilities settle.
- The xid8 text-search refusal also covers `oneOf` search fields and search fields named after the xid8 field.
- AnyAPI: `scopedQuery` and `distinctValues` check for a newer stored schema like the other request methods;
  `loadResource` also loads `hasOne` targets and belongsTo fields added at run time; `ensureAnyApiSchema` fills missing
  logical IDs once, when it adds the column, instead of scanning `any_records` on every start; a record created without
  an ID no longer fails when a client already chose its row number; retiring a field another unique field uses as
  `scope` or `liveWhenNull` is refused naming both; an include whose `foreignKey` or `via` names nothing stored is
  refused before any read; a hidden stored field leaves `sortableFields`, and a search filter named after it is hidden
  too; `moveAnyApiFieldSlot` to a pool with no indexed slots names the setting that adds them;
  `getDescriptor().belongsTo[alias].field` names the stored field.
- `generateKnexMigrationDiff` treats a `primary: true` ID as not null and alters primary columns without dropping NOT
  NULL; for a resource with `timestamps: true` it no longer reports `created_at`/`updated_at` as undeclared (nor drops
  them with `allowDropColumns`), and the exported function takes the same `timestamps` option; SQLite snapshots no
  longer invent check constraints from identifiers containing "check" and read enum values containing parentheses.
- Types: `RestApiLockOutsideTransactionError.type`, plugin `addHook`'s `{ batch: true }`, `JsonRestApi#addRoute`,
  `AnyapiRegistry`'s public methods, `query-constraint.d.ts`'s exports, a `manyToMany`'s optional `target`, and
  declarations for the `BulkOperationsPlugin` and `PositioningPlugin` path imports.
- The AnyAPI temporal migration example adds `clearAnyApiTemporalSourceSlots`, and guide 33 adds the step that empties
  the old date slots once the copy is verified.
- Fastify: a write document carrying `included` or `errors` is refused with the same 422 message as on Express ("Write
  documents do not support errors or included resources") instead of "Field not allowed".
- A `hasOne` with several matching rows links the row whose target id sorts last, with and without `include`, on
  table and AnyAPI storage: the highest number for a numeric id column; AnyAPI storage keeps ids as text, so there
  `'9'` sorts after `'10'`, as in its `sort=id`. Before, the choice depended on the database's plan.
- HTTP with `httpValidators` on SQLite: an `If-Match: *` PUT, PATCH or DELETE whose target another connection
  deleted after its existence read answers 412 (PUT) or 404, as on PostgreSQL and MariaDB, instead of 500. A wildcard
  write that SQLite refuses for a stale snapshot (`SQLITE_BUSY_SNAPSHOT`) runs once more from the committed state.
- On PostgreSQL, filters, sorts and visibility checks through a `belongsToPolymorphic` link, or through its reverse
  (`via`), no longer fail with `operator does not exist` when the id field and the id it names are stored one as text
  and one as a number: a `string` id field naming table storage's integer ids, or a numeric id field naming AnyAPI's
  text ids. The numeric side is compared as text only when the two columns' stored types differ (on AnyAPI the id and
  `id`, `string` and belongsTo fields are text; in a table, `string` fields).
- On MySQL and MariaDB, a `postMany` with `onConflict` `ignore` whose row clashes, on a unique index narrower than the
  keys, with a stored row the keys do not match is refused as a `conflict`, as on PostgreSQL and SQLite, instead of
  failing with a raw duplicate-key error.
- AnyAPI: unique fields on MySQL and MariaDB no longer fail every write with "Illegal mix of collations ... 'nullif'"
  when the database's collation differs from the connection's (for example MariaDB's default `utf8mb4_general_ci`
  with mysql2's `utf8mb4_unicode_ci`); the unique-key trigger compares slot text in `utf8mb4_bin` and is reinstalled
  at the next start.
- AnyAPI: a resource loaded from storage lists, in its "hides stored fields" warning, the filters it hid because they
  read a field whose callbacks this server lacks (before, `filters: []`).
- Removing many-to-many links reads target visibility as the caller whenever the target's reads can hide rows (an app
  `knexQueryFiltering` or `checkPermissions` hook too, not only autofilter owners and a row policy). Links to targets
  the caller cannot see stay, and a target whose permission hook refuses the caller's query refuses the removal.
  Before, such links were removed.
- AnyAPI: `api.anyapi.links.fetchManyToManyRows` returns only links to targets the given context can see. Before, it
  also returned links to targets the row policy, autofilter or the app's hooks hide.
- Include and relationship scope filtering refuses a resource it cannot filter with `RestApiResourceError` (subtype
  `related_type_not_found`) instead of reading it unfiltered, on table and AnyAPI storage.
- Relationship `links` built for included relationships percent-encode the record id, as other resource links do.
- `LocalStorage`'s `original` naming strategy replaces line breaks, tabs and other whitespace except the space with
  `_`.
- AnyAPI: a record created without an ID no longer does work proportional to a run of client-chosen IDs that match
  the next row numbers. When the row number is already taken, the generated ID is one past the resource's largest
  integer ID, found in a single read. Before, each taken number cost a read, a delete and an insert.
- Inside one transaction, the remembered link and visibility checks keep each bound value whole in their key, so two
  different value lists can no longer share one remembered answer.

- `hasOne` includes, default linkage and `getRelationship` read one row per parent, the highest target id as before,
  in one query with or without window functions, instead of every child row; table storage logs one "Multiple records
  found for hasOne relationship" warning per include instead of one per extra row.
- `getRelationship` on a to-many relationship, and default linkage with `include.limit: null`, read the identifiers
  1,000 per statement instead of in one unbounded statement; every identifier is still listed, in id order (table
  many-to-many: pivot row order).
- PostgreSQL column alterations from `alterKnexFields` and generated diffs change only what differs from the live
  column: a default-only change no longer reads every row under an ACCESS EXCLUSIVE lock.
- On MySQL and MariaDB a changed index is replaced in one `ALTER TABLE` statement, so no duplicate can land between
  its drop and re-creation.
- AnyAPI: a generated id that other writers took first, including ids committed after a transaction's snapshot began
  (MySQL/MariaDB REPEATABLE READ), no longer fails the `post` or `postMany` with the logical-id unique index's error:
  the losing write takes the ids past each refusal until one is free. On PostgreSQL each try runs in a savepoint sent
  on the caller's transaction, so a write on an `api.transaction` while the caller holds a savepoint of it
  (`transaction.transaction(...)`) no longer hangs; await the operations of one transaction one at a time, since a
  statement sent concurrently on it while such a savepoint is open is undone with it.
- Checks remembered within `api.transaction` are kept across a savepoint taken or released (a rollback to a savepoint
  still forgets them), and on AnyAPI storage writing one resource no longer forgets the link checks of other
  resources: creating many notes that link the same person checks that person once per transaction, as on table
  storage.
- AnyAPI: `migrateField` writes each 500-record page with one `UPDATE` (in logical-id order) instead of one per
  record; every write to the resource waits until it commits, about 33 s (PostgreSQL) and 50 s (MariaDB) per 100,000
  records.
- AnyAPI: `ensureAnyApiSchema` restores a missing `any_records_tenant_resource_logical_id_unique` without blocking
  writes (concurrently on PostgreSQL, in place on MySQL and MariaDB), refusing, by name, records that share a logical
  id instead of failing with a driver error, and rebuilds that index, and `any_field_configs_resource_slot_unique`,
  when an interrupted PostgreSQL build left them invalid.
- AnyAPI: attaching many-to-many links pairs ids stored in another spelling, and repairs links stored before their
  inverse was declared, in one statement per batch of 100 instead of one per link; `fetchManyToManyRows` filters links
  to hidden targets in its link statements (result unchanged); added fields are stored with one insert per registry
  table.
- With CorsPlugin installed, single patches and deletes are one scoped statement again, writes skip the post-write
  refresh read and reads no longer deep-copy their records.
- On MySQL and MariaDB, an aggregate grouped by a named time zone checks the server's zone data once per zone name and
  connection configuration, not on every call.
- Socket.IO subscription matches and admission queries read only ids: no linkage, getters or computed fields.
- With Socket.IO or FileHandling installed, single writes no longer read their row before and after the write, and
  reads no longer copy their records; the same holds for Positioning on resources it does not position, and for file
  handling on resources without file fields.
- Socket.IO: after a commit, the notices of a many-row write or of a transaction share one `fetchSockets` per resource
  instead of one per changed row, so with the Redis adapter a 300-row `patchMany` no longer waits for 300 cross-server
  round trips. Notice order, per-notice permission checks and failure reporting are unchanged.
- Socket.IO: with the default in-memory adapter, a write to a resource nobody subscribes to no longer fetches its
  room (`fetchSockets`) inside its transaction; the adapter's room index, kept on subscribe, unsubscribe, reconnect
  and disconnect, answers instead. A transaction of 300 single patches made 300 fetches with no subscriber, now 0. With
  subscribers, the fetches, delivery, permission checks and notice order are unchanged. With the Redis adapter every
  write still fetches, since another server's subscribers cannot be known reliably without asking (guide 28).
- A hook run walks only the handlers of its own resource and the global ones; its cost no longer grows with the number
  of resources that declare the same event.
- Express: route lookup tests only the routes of the request's first path segment after the mount path, so it no longer
  grows with the number of resources (OPTIONS still tries every route, for Express's `Allow` header; a router passed in
  keeps every route). CORS compiles a RegExp origin once instead of on every request.
- Uploads: a file larger than its field's `maxSize` is no longer kept in memory (Busboy) or read back from disk
  (Formidable) while it is parsed; it is refused as before. `LocalStorage` renames a temporary source file (`filepath`)
  into place instead of copying it, when it is a plain file on the same file system.
- Reads translate each response row from storage once, convert each distinct belongs-to include target once, and find
  fieldset and enrichment plans and to-one link checks once per request and type instead of once per row. AnyAPI
  minimal reads (permission and relationship checks, write preparation) select the resource's own columns instead of
  every column of `any_records`. Diagnostics at a level the logger lacks are neither formatted nor built; a logger
  method added later, or a writer put in place of `api.log`'s own or of a plugin `log`'s, is still used.
- Filtered queries look up polymorphic references, `as` names, cross-table search fields, join chains and
  reference-sort column names once per compiled schema instead of reading the whole schema for every filter.
- Many-row writes spend less CPU per row: `patchWhereIds` and `patchWhere` validate their shared record once instead of
  once per id (5,000 rows on SQLite: 267 to 175 ms on table storage, 337 to 230 ms on AnyAPI), `postMany` copies a row
  for its permission check only when a `checkPermissions` hook is registered, and schema facts are read once per
  schema. `delete`, `deleteMany` and `deleteWhere` no longer scan every registered resource's relationships.
- Registering a resource no longer reads every registered resource's relationships for the autofilter and row-policy
  pivot checks or AnyAPI's reverse-key check. AnyAPI: a warm start sends one statement fewer (the `any_records` index
  catalog is read once), and an unchanged registration one fewer per resource.
- AnyAPI uncapped many-to-many linkage reads its link rows 1,000 per statement, where it read 101; in both storage
  modes a many-to-many include that is not cut per parent maps its targets to parents 1,000 pairs per statement.
- PostgreSQL `lockWhere` rechecks with one statement that reads ids only; the records and their linkage are read again
  only when new rows matched.
- AnyAPI: a create without a chosen id sends one statement fewer (2 instead of 3, or 4 instead of 5 on PostgreSQL inside
  a transaction). Inside a transaction, a check behind a row policy's grants (conditions joined by OR) is no longer read
  again after writes to other resources, so a reverse hasMany removal reads its parent once instead of once per child
  (40 children: 43 reads, was 82).

- `queryAll`, `lockByIds`, `lockWhere` and `claim` read `queryParams: null` as no parameters, as `query` does; they
  threw a `TypeError`.
- Links and `Location` no longer get `//` from a trailing slash on `urlPrefixOverride` or the URL prefix.
- A numbered page past the end links `prev` to the last page with rows (with counts), and an empty cursor page reached
  through `page[after]` or `page[before]` links `first`.
- `splitBy` search terms are trimmed, so `Gamma , special` matches a note that is exactly `special`.
- AnyAPI `migrateField` copies records without a logical ID (rows from before that column, until the next start fills
  it in) after the others, paged by row id. A page that ended on such a record was read again forever, and on
  PostgreSQL, where they sort last, they were skipped.
- AnyAPI on PostgreSQL: a `post` without an id reads its row number from the sequence and writes it as the id in its
  INSERT, 2 statements instead of an INSERT plus a savepoint, an UPDATE and its release (4). The ids are the same.

### Documentation, tests and CI

- The version backfill example (`examples/migrations/resource-versions.js`, guide 22) has a per-page form,
  `backfillResourceVersionsByPage(knex, plan)`, that commits each page of 100 rows in its own transaction and resumes
  on a rerun; the one-transaction form stays the default.
- `docs/contributing.md` has a Conventions section: code style, test patterns, commits and pull requests.
- Contract notes: table-storage `unique: true` is enforced only by the unique index the table holds, which
  registration does not check (guide 21, `ResourceFieldOptions.unique`); stored files are never deleted on
  PATCH/PUT replacement or DELETE, so reclaiming storage is the application's job (guide 26); AnyAPI's `tenantId`
  default `'default'` is for single-tenant use, and APIs that omit it share one tenant's records (API reference,
  guide 21, `RestApiAnyapiKnexPluginOptions.tenantId`).
- Cost notes: one `patchWhere`/`deleteWhere` holds every selected row's lock and undo until commit (guide 27); MySQL
  and MariaDB ID lists are bounded only by `max_allowed_packet` (guide 17); a counted numbered page counts every
  matching row, so turn counts off or use cursors on large collections (API reference, guides 01 and 09); a to-many
  `getRelationship` reads 1,000 identifiers a statement and returns them all in one body (guides 06 and 11);
  `returning: 'full'` adds a GET after the write (API reference).
- Guides corrected: the operations of one `api.transaction` are to run one at a time (guide 19); a PostgreSQL server
  that finds another building a table's positioning index goes on without it, and a MySQL/MariaDB engine that cannot
  build in place (MyISAM) only logs a warning (guide 31); a later note in the v3 guide on link checks kept across
  savepoints and other AnyAPI resources' writes (guide 35); what a viewer gets back after creating a row its policy
  hides (guide 17); relationship permission hooks may see an unknown `relationshipName` (guide 13); Socket.IO
  `maxTotal` is the server-wide bound on subscription memory (guide 28); the v2 guide's count-query sentence notes
  that both storage modes now clone the filtered query (guide 33).
- API.md (HTTP validators) and guide 33 say what a conditional (`If-Match`) write costs: with a strong tag, the GET
  it compares, one locking statement and a SERIALIZABLE transaction on PostgreSQL and MySQL (`If-Match: *` reads the
  record alone and is not SERIALIZABLE); a test compares its statements with a
  plain write's on every database.
- Guides: batch hooks register through `api.customize({ hooks })`; the README quick start runs without a Knex warning
  and is executed by `npm run test:quickstart`; the v3 migration guide covers 3.5.0's AnyAPI refusals; the guides name
  the databases actually proven (SQLite, PostgreSQL, MariaDB); API reference examples corrected; guide 30 states that
  AnyAPI and SQLite keep `time` values with more than 6 fractional digits that native columns refuse; making a field
  unique on AnyAPI makes writes to that resource wait while its keys are recomputed; guide 34 states that in a lock
  read a row policy's `union` members read from the snapshot on MySQL/MariaDB, and what a MySQL/MariaDB `claim` costs
  behind rows other workers hold; the v3 guide's 3.1.6 notes say that under AnyAPI storage any resource write forgets
  remembered link checks; the row-policies guide says `column(field, { scopeName })` qualifies with the scope name;
  the positioning guide gives the import path of its offline utilities.
- `npm run test:public-types` checks that every `json-rest-api/<path>` import in the packed docs names a shipped file.
- The native database runner runs every test that opens a database (`--list` prints the selection); CI runs the native
  job on MariaDB 11.4 too and an `examples` job for every documentation and example check; the Publish workflow refuses
  a commit whose Verify run has not passed.
- Repository: `.env` files are git-ignored; historical agent instruction files under `old/` no longer load as current.
- Guides: the backend capabilities and v2 migration guides name the SQLite engine the locked `better-sqlite3` bundles
  (3.53.4, not 3.49.2); the Socket.IO, scoped-reads, v2 migration, version-field and Fastify guides state native
  coverage as the runs prove it (PostgreSQL and MariaDB through `test:databases:proven`, MySQL only in CI's MySQL job,
  the Fastify parity suite on SQLite only); the contributing guide lists every documentation-example check, says
  `verify` runs none of them, and writes stress reports to a fresh temporary directory.
- Test runs: `npm test`, `npm run test:anyapi` and the other Node test scripts take test files and run only those
  (`--list` prints them), limit each test to 30 seconds and print the slowest tests; `test:anyapi` runs only the files
  whose work depends on the storage mode; `npm run verify` runs every part even after one fails and names each failed
  part; the native database runner runs every client and storage mode, names each failed one and gives tests a
  test-only environment; the Redis test files run side by side, each with its own adapter key
  (`test-databases.js --list` prints how many run side by side); `npm run test:doc-examples` runs every
  documentation-example check, now including the v3 migration guide and the CORS and positioning chapters.
- `npm run typecheck` requires each negative type contract in `tests/types/` to fail with the diagnostic code its
  `@ts-expect-error` comment names, and nothing else to fail; `npm run test:clean-package` checks the missing-peer
  messages of the positioning plugin, both multipart parsers, Knex and Socket.IO.
- Code: unreachable checks removed (the `calculatePaginationMeta` page guards, the time-column precision check, the
  relationship validators' `foreignKey`/`otherKey` type checks, which registration's field-name check already makes,
  and Socket.IO's `FILTERING_NOT_ENABLED` subscription refusal: every compiled resource has a search schema, so a
  filter on a resource without search fields is `INVALID_FILTERS`, as before); behaviour unchanged.
- Guides: the quick starts (README, QUICKSTART, guides 01 and 03) warn that a mounted API allows every method to every
  caller until permission hooks or row policies are added; guide 01's database examples read credentials from
  environment variables; guide 13's edit-permission recipe refuses PUT, DELETE and relationship writes, not only
  PATCH; guide 14's custom method refuses with `RestApiResourceError` (403) and `RestApiValidationError` (422) instead
  of a plain `Error` (500); guide 16 warns that `required: false` on a tenant autofilter lets a caller with no value
  read every tenant's rows; guide 21 loads AnyAPI resources on request only from an allow-list.
- Guides: guide 24 documents that `context.request.token` may come from the Auth.js session cookie, and that
  cookie-authenticated writes need CSRF protection; the file uploads guide serves stored uploads with
  `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`, and states that `accepts` checks the
  client's claimed MIME type, not the content, and that `image/*` admits SVG; guide 28 documents Socket.IO's origin
  check (same-origin by default), `requireAuth`, the generic error answers and how to allow other origins.
- Guides: hooks and lifecycle (13) describe the `'request'` and `'record'` permission stages in the write and read
  order and which hook lists treat `false` as a refusal; the CORS (24), Fastify (23), file uploads (26), many-row
  writes (27), autofiltering (16), scoped reads (34) and migration (33, 35) guides and the API reference follow the
  changed defaults and orders above, and guide 35 adds "Plain output follows the include tree".
- Guides (Data pass): which declaration creates which index, and that `contains` filters read every row; guide 09
  names PostgreSQL's `DESC NULLS LAST` index; guides index autofilter and row-policy owner fields and the index
  `distinctValues` needs; the migration guides name each helper step's locks, `online: true`, `widenFloatColumns`, the
  AnyAPI index builds that block writes and the lock windows of `migrateField` and `moveAnyApiFieldSlot` (about 30 s
  per 100,000 records); the relationship guides state how linkage reads are batched; an unset `queryAll` `rowLimit`
  means no limit; projection sorts, per-record callbacks, autofilter relationship checks (one read per target type),
  reverse membership per-child cost and a lost strong conditional write (412) are documented; the guides use
  `patchWhere`/`postMany` instead of single-record loops, and the system-context job closes each workspace in its own
  transaction.
- Examples: the version-field backfill and the AnyAPI temporal migration write each page of 100 rows in one UPDATE,
  and `clearAnyApiTemporalSourceSlots` clears 100 records per UPDATE.
- Query budgets (`npm run test:query-budgets`) compare the basic shapes at two sizes with exact counts, and many-row
  writes past one 500-row chunk; the stress run compares each read at two sizes before its workload.
- Release: the Publish workflow pins npm 11.21.3 and passes `dry_run` through the environment.
- Development and peer test dependencies updated in the lockfile within their ranges; `npm audit` reports 0
  vulnerabilities (was 23 in the dev and peer test install; production was already 0).
- Guides (Speed pass): which filters read every row and where a prefix filter uses an index (04, 06, 08, 21); default
  linkage cost without window functions (06); one resource's hooks registered with that resource, and what a global
  record-seeing hook costs every resource, with `recordBlind` (12, 13, 29); a querying `compute` runs once per record
  (API reference); the AnyAPI hierarchy policy builds its query from the storage adapter and indexes `parent_id` (17);
  the tenant-instance recipe builds each tenant's API once in a bounded map, `loadResource`'s cost for names not
  stored yet and `createKnexTable`'s reused check (21); the autofilter index ends with the sort column (16); upload
  memory at the default limits (26); the adapter fetch a write makes before its data call, none for an unsubscribed
  resource with the in-memory adapter, and its Redis cost (28); the AnyAPI positioning index (31); the `lockWhere`
  recheck's cost (34).
- `scripts/measure-write-lifecycles.js` fails when a reverse child costs more than its PATCH and the read its pipeline
  runs; MySQL and MariaDB lock-wait detection in tests reads `SHOW ENGINE INNODB STATUS`, not the cached `innodb_trx`
  (test-only).
- Guides and API reference (Quality pass): an `httpValidators` entry (default, `ETag`, `If-Match` routes, 412 and
  422); which plugin options and install orders are refused at install, and the Express options `requestSizeLimit`,
  `router`, `middleware` and `beforeNotFound`; which error `fields` paths become `source.pointer`, `source.parameter`
  or `source.header`; examples refuse with library errors that keep their status and pointer; corrected statements on
  the Fastify route schema (published, not applied), `lockVersionField` on AnyAPI (refused at `addResource`), the
  MySQL/MariaDB AnyAPI upsert refusal, date storage per database, `api.vars.cors` (change it in place), an oversized
  `page[size]` (lowered to `queryMaxLimit`) and `LocalStorage` imported from the package root; the version-backfill
  and AnyAPI temporal migration examples name the row or move they refuse.
- Development (Quality pass): scripts refuse bad arguments and settings with the message and usage, without a stack
  trace (`scripts/refuse.js`), and `npm run docs` says when Ruby or Bundler is missing; the database runner names the
  variable to set when a server program is missing and says which storage mode it skips; test harness refusals list
  the accepted values and the runner command, and `FC_SEED`/`FC_RUNS` must be decimal integers when set; the
  conformance fixture moves PostgreSQL id sequences past seeded ids; the connector test client gives Fastify requests
  Express's deadline; the Verify workflow's Verification job names each job that did not succeed.

## 3.7.1

### Fixed

- Making a populated AnyAPI field unique, when several values are shared, now names the smallest
  shared value on every database. MySQL returned whichever group it read first, so the value named
  could differ between databases and runs.
- Releases are published by the new Publish workflow (`.github/workflows/publish.yml`) through npm
  trusted publishing with provenance; see the contributing guide.

## 3.7.0

### Changed

- Reverts 3.6.0's moved-slot guard: `any_moved_slots`, the trigger's refusal of writes to a moved
  slot, and the storage plugin's reload-and-retry. `moveAnyApiFieldSlot` stays and again empties the
  old slot. It is a migration step with a precondition: stop every server that writes the resource,
  run the move, then start servers with the new `indexed` declaration; a server with the pre-move
  definition reads and writes the emptied slot, and what it writes there is lost. The `indexed_change`
  refusal says so.
- On the next `ensureAnyApiSchema`, a database that ran 3.6.0 clears the old values of every slot
  listed in `any_moved_slots` (so a new field taking the slot starts empty), drops SQLite's triggers
  that read it and drops the table; PostgreSQL's and MySQL/MariaDB's triggers are replaced.

## 3.6.0

### Added

- `moveAnyApiFieldSlot(knex, { tenant, resource, field, indexed })` (also `AnyapiRegistry#moveFieldSlot`):
  moves a stored AnyAPI field into a free indexed or plain slot, so its `indexed` setting can change.
  One transaction copies its values with one `UPDATE` over the resource's records and updates the
  field's configuration, the unique keys that read it and the stored declaration. String fields that
  hold another record's id (such as an app's link fields) move like any string field; a `belongsTo`
  field is refused, its slot being always indexed. It also refuses, changing nothing, when no slot of
  that kind is free or a value is too long for an indexed string slot; a field already in that kind
  is left alone. Run it from a migration. Proven on SQLite, PostgreSQL and MariaDB; MySQL is not
  proven yet.
- Writers with a definition older than a move cannot lose a value: the old slot keeps its values for
  their reads, and the `any_records` trigger refuses any write that sets or changes it (listed in the
  new `any_moved_slots` table). This version reloads the definition and retries the write once, so
  the value lands in the new slot; inside a caller's transaction, and from older versions, the write
  fails with an error starting `AnyAPI slot moved`. New fields take a moved slot last, which then
  stops refusing writes and is cleared. Existing tables gain `any_moved_slots` and the updated
  trigger on the next `ensureAnyApiSchema`.

### Changed

- The `indexed_change` refusal now names `moveAnyApiFieldSlot` as the fix.

## 3.5.0

### Added

- AnyAPI unique fields: `unique: true`, or `unique: { scope, ignoreCase, liveWhenNull }` to compare
  only among records sharing up to 3 other fields (such as the owner), case-folded (text only), or to
  free the value while another field (such as a put-away timestamp) is set. Empty strings and nulls
  never count; a resource has at most 5. Keys live in `any_records.unique_key_1..5` with unique
  indexes, filled by a trigger from the `any_unique_keys` mapping, so a server with an out-of-date
  definition still writes them. Making a populated field unique checks the stored records and fails,
  changing nothing, if two share a value. On MySQL and MariaDB, `postMany` with `onConflict` on such a
  resource is refused with `RestApiBulkWriteUnsupportedError`. Table storage keeps `unique: true` and
  refuses the object form. See guide 21. Unique keys are proven on SQLite, PostgreSQL and MariaDB;
  MySQL is not proven yet (no MySQL server in the test environment).
- `RestApiUniqueViolationError` (`REST_API_UNIQUE_VIOLATION`, subtype `conflict`, details
  `{ resourceType, resourceId, field, value }`), thrown by AnyAPI writes that clash with a unique field
  (wrapped in `RestApiWriteError`, which copies its `code`, `subtype` and `details`) and never
  retried. HTTP connectors answer 409 with title `Already Used` and `source.pointer` at the field.

### Changed

- AnyAPI indexed slots now default to 20 string, 10 number and 5 date (were 5, 3 and 2).
- Breaking for AnyAPI: adding or dropping `indexed` on a stored field is refused at registration with
  a `RestApiValidationError` (rule `indexed_change`) instead of keeping the old slot with a warning.
  Copy the field into a new one with `migrateField` instead.
- Breaking for AnyAPI: `unique: true`, which AnyAPI storage used to accept and ignore, is now
  enforced, `belongsTo` fields included (a one-to-one link). A resource whose live records already
  share a value refuses to register with `RestApiUniqueViolationError` naming it; clear the
  duplicates first. More than 5 unique fields, or `unique` on a JSON, boolean, polymorphic, computed or
  virtual field, is refused.
- Existing AnyAPI tables gain the new indexed slot columns and indexes, the unique key columns and
  indexes, the `any_unique_keys` table and its triggers on the next `ensureAnyApiSchema`. With binary
  logging, MySQL may need `log_bin_trust_function_creators` or the `TRIGGER` privilege to create them.

## 3.4.0

### Added

- `distinctValues({ field, after, limit, filters, transaction })` on every resource: the distinct
  non-null values of one stored field among the rows the caller may query, ascending, after a cursor,
  at most `limit` (within the query page limits), with `more` when another value follows. It is one
  statement whose every step reads the resource through the scoped builder (ownership, row policy and
  filters) and jumps along the field's index, so listing the actors of a long audit trail costs the
  values returned, not the history stored: a recursive query on PostgreSQL and SQLite, a loose index
  scan (GROUP BY the pinned owner and the field) on MySQL and MariaDB. Permissions are checked as a
  query. See the API reference and guide 34.
