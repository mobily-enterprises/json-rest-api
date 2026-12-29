# Many-row writes

Many-row writes change many records with a flat number of statements: each row is validated and authorized in memory, then one statement runs per chunk, all inside one transaction. They exist so programs can import, update or remove large sets without per-row round trips, while keeping the same permission and ownership rules as single writes.

## Sources

- Main: `plugins/core/rest-api-plugin-methods/post-many.js`
- `plugins/core/rest-api-plugin-methods/patch-many.js`
- `plugins/core/rest-api-plugin-methods/delete-many.js`
- `plugins/core/rest-api-plugin-methods/many-row-common.js`
- `plugins/core/rest-api-plugin-methods/common.js`
- `plugins/core/lib/storage/many-row-data-helpers.js`
- `plugins/core/lib/writing/resource-version.js`

## Public contract

- `postMany({ data: [...] | document: { data: [...] }, returning, chunkSize, onConflict, queryParams, format, transaction }, context)` inserts rows. `onConflict: { keys, action: 'ignore' | 'merge', merge }` upserts; keys must include every ownership field, an id key is allowed only without ownership or row policy, and `merge` is refused under a row policy. Merged rows are checked as patches.
- `patchMany({ data: [{ id, ... }] })` applies a different patch per row; `patchWhereIds({ ids, data })` applies one patch to listed ids; `patchWhere({ filters | all: true, data, lockMode })` patches every visible row the filters select. `onlyIf` (stored-field scalars) makes rows conditional. Identity, ownership fields and `lockVersionField` (which needs a `defaultTo` or `required`, so a created row never holds NULL) cannot be changed; raw Knex values are allowed only on stored non-relationship fields.
- `deleteMany({ ids, missing })` and `deleteWhere({ filters | all: true })` delete visible rows and their pivot rows.
- `returning` defaults to `'none'`; also `'minimal'` (identifiers), `'count'` (`{ meta: { count } }`) and `'full'` (records re-read through `query`, not for deletes). `chunkSize` defaults to 500. `missing: 'throw'` (default) or `'skip'` for id lists: invisible or absent ids throw `RestApiRecordsNotFoundError` unless skipped.
- Permission first: each call asks `checkPermissions` once with `stage: 'request'` (`method` `post`, `patch` or `delete`) before it checks options, rows, ids or filters, opens a transaction, or reads or locks a stored row. A merge upsert also asks `patch` at the request stage; when that refuses, rows that only insert still go in, and a row whose keys a stored record holds fails the batch with that refusal, found by a read that takes no lock.
- Every operation is all-or-nothing in one transaction (joined when `params.transaction` is given, otherwise owned and committed). Row errors carry the row index (`data.N.field`; a refusal of the whole row is `data.N`).
- Refusals (`RestApiBulkWriteUnsupportedError`): the storage lacks many-row helpers; the resource has a `versionField` or its writes advance a versioned parent; per-record hooks are registered without `{ batch: true }`; `postMany`/`patchMany` rows set many-to-many or reverse (hasMany) relationships (use single writes or the relationship methods). Rows carrying the resource id in `data.attributes` are refused (`id_in_attributes`). Removed 2.x options (`atomic`, `expectedVersion(s)`, `operations`) throw `RestApiValidationError`. `*Where` methods need filters or `all: true`, not both.
- Batch hooks replace per-record ones: `beforeProcessing{PostMany,PatchMany}`, `beforeDataCall{PostMany,PatchMany,DeleteMany}`, `beforeMergePostMany` (an upsert's merged record ids in `context.mergedIds`, before they are updated), `afterDataCall{PostMany,PatchMany,DeleteMany}`; `checkPermissions` still runs once per row at the record stage (as `post`, `patch` or `delete`) when a `checkPermissions` hook is registered; without one no row's minimal record is built for it.

## Implementation map

- `many-row-common.js` holds input selection, `resolveManyRowReturning`, `refuseUnsupportedResource`, `keepVisible` and `manyRowResponse`.
- `patchWhereIds` and `patchWhere` give every id the same record: a row the `beforeProcessingPatchMany` hooks leave equal to the first but for its id takes the first row's validated record (request contract, relationship planning, schema validation, protected-field refusals), and only its id is checked by itself; setters and storage mapping still run per row. Schema facts (relationship fields by alias, polymorphic and belongs-to fields, a patch's protected field sets) are found once per published schema, in `WeakMap`s keyed by it.
- The delete refusal for a versioned many-to-many owner, and the pivot and link cleanup of deletes, read `manyToManyLinksOf` (`resource-version.js`): per API, the many-to-many relationships linking each resource and the versioned owners targeting it, built on first use and dropped by `inverseVersionsChanged` whenever a schema is published, instead of a scan of every resource per call.
- `visibleRows` / `visibleIdsByFilters` read the caller-visible ids in chunks or keyset pages; with `missing: 'skip'` and no hooks needing rows, the UPDATE/DELETE carries the scope instead.
- `dataUpdateByIds` / `dataDeleteByIds` return the rows each statement wrote (RETURNING on PostgreSQL and SQLite; on MySQL one row's UPDATE count where it counts matched rows, otherwise a locking read first), so a row removed after the unlocked visibility read counts as missing.
- `mergeRows` handles upsert races per database family (PostgreSQL skips key clashes; MySQL reads keys plainly first to avoid gap-lock deadlocks).
