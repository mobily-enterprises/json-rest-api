# Many-row writes

Many-row writes change many records with a flat number of statements: each row is validated and authorized in memory, then one statement runs per chunk, all inside one transaction. They exist so programs can import, update or remove large sets without per-row round trips, while keeping the same permission and ownership rules as single writes.

## Sources

- Main: `plugins/core/rest-api-plugin-methods/post-many.js`
- `plugins/core/rest-api-plugin-methods/patch-many.js`
- `plugins/core/rest-api-plugin-methods/delete-many.js`
- `plugins/core/rest-api-plugin-methods/many-row-common.js`
- `plugins/core/rest-api-plugin-methods/common.js`
- `plugins/core/lib/storage/many-row-data-helpers.js`

## Public contract

- `postMany({ data: [...] | document: { data: [...] }, returning, chunkSize, onConflict, queryParams, format, transaction }, context)` inserts rows. `onConflict: { keys, action: 'ignore' | 'merge', merge }` upserts; keys must include every ownership field, an id key is allowed only without ownership or row policy, and `merge` is refused under a row policy. Merged rows are checked as patches.
- `patchMany({ data: [{ id, ... }] })` applies a different patch per row; `patchWhereIds({ ids, data })` applies one patch to listed ids; `patchWhere({ filters | all: true, data, lockMode })` patches every visible row the filters select. `onlyIf` (stored-field scalars) makes rows conditional. Identity, ownership fields and `lockVersionField` cannot be changed; raw Knex values are allowed only on stored non-relationship fields.
- `deleteMany({ ids, missing })` and `deleteWhere({ filters | all: true })` delete visible rows and their pivot rows.
- `returning` defaults to `'none'`; also `'minimal'` (identifiers), `'count'` (`{ meta: { count } }`) and `'full'` (records re-read through `query`, not for deletes). `chunkSize` defaults to 500. `missing: 'throw'` (default) or `'skip'` for id lists: invisible or absent ids throw `RestApiRecordsNotFoundError` unless skipped.
- Every operation is all-or-nothing in one transaction (joined when `params.transaction` is given, otherwise owned and committed). Row errors carry the row index (`data.N.field`).
- Refusals (`RestApiBulkWriteUnsupportedError`): the storage lacks many-row helpers; the resource has a `versionField` or its writes advance a versioned parent; per-record hooks are registered without `{ batch: true }`. Removed 2.x options (`atomic`, `expectedVersion(s)`, `operations`) throw `RestApiValidationError`. `*Where` methods need filters or `all: true`, not both.
- Batch hooks replace per-record ones: `beforeProcessing{PostMany,PatchMany}`, `beforeDataCall{PostMany,PatchMany,DeleteMany}`, `afterDataCall{PostMany,PatchMany,DeleteMany}`; `checkPermissions` still runs once per row.

## Implementation map

- `many-row-common.js` holds input selection, `resolveManyRowReturning`, `refuseUnsupportedResource`, `keepVisible` and `manyRowResponse`.
- `visibleRows` / `visibleIdsByFilters` read the caller-visible ids in chunks or keyset pages; with `missing: 'skip'` and no hooks needing rows, the UPDATE/DELETE carries the scope instead.
- `mergeRows` handles upsert races per database family (PostgreSQL skips key clashes; MySQL reads keys plainly first to avoid gap-lock deadlocks).
