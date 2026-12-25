# Changelog

## Unreleased

### Changed

These change behaviour an application may rely on; each was a defect or an unenforced rule.

- Default to-many linkage (reads without an include of the relationship) lists at most the relationship's include
  limit per parent: `include.limit`, else the target's `queryDefaultLimit` (20 by default) capped by `queryMaxLimit`
  and 1,000; `limit: null` or `false` keeps every child. The listed children are the first by id. A cut list carries
  `meta: { hasMore: true, limit }` and `links` in JSON:API, and plain records name it in `_relationshipMeta`.
  `getRelationship` still returns every identifier. Clients that read complete child lists without `include` (such as
  Mercbot) should check `meta.hasMore` / `_relationshipMeta`, then follow `getRelationship` or page `getRelated`, or
  set `include.limit: null` on the relationship. Before, every child of every listed parent was read.
- Express and Fastify: `context.request.ip` and `context.request.protocol` come from the framework (`req.ip`,
  `req.secure` / `request.ip`, `request.protocol`), so `X-Forwarded-For`, `X-Real-IP`, `CF-Connecting-IP` and
  `X-Forwarded-Proto` count only when the host trusts its proxy (Express `trust proxy`, Fastify `trustProxy`). Hosts
  behind a proxy that relied on the old behaviour must set that option.
- On table storage, a duplicate value in a declared `unique: true` field fails with `RestApiUniqueViolationError`
  (code `REST_API_UNIQUE_VIOLATION`, `details.field`), answered 409 with `source.pointer: /data/attributes/<field>`, as
  on AnyAPI storage. Before, it threw the driver error and answered 500. Code that caught the driver error (`23505`,
  `ER_DUP_ENTRY`, `SQLITE_CONSTRAINT_UNIQUE`) for such a field must catch the library error.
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
  changed and migration diffs do not alter them: tables created earlier need a manual `ALTER` to `double` /
  `double precision` to get the fix.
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
- A relationship write naming a resource type that was never registered is refused with `RestApiResourceError`
  (subtype `related_type_not_found`, "Related resource type 'x' not found"), as `getRelated` already was, instead of a
  plain `Error` answered 500.

### Added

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

### Fixed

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
- `patchRelationship` answers an unknown relationship as `relationship_not_found` before running permission hooks.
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

### Documentation, tests and CI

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
