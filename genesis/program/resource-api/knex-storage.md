# Knex table storage

Resources need a storage backend that turns the REST core's data calls into SQL. This plugin stores each resource in its own table through a caller-supplied Knex instance, so one code path serves SQLite, PostgreSQL, MySQL and MariaDB.

## Sources

- Main: `plugins/core/rest-api-knex-plugin.js`
- `plugins/core/lib/storage/storage-adapter.js`
- `plugins/core/lib/storage/storage-mapping.js`
- `plugins/core/lib/storage/ordinary-data-helpers.js`
- `plugins/core/lib/storage/many-row-data-helpers.js`
- `plugins/core/lib/storage/unique-violation.js`
- `plugins/core/lib/dbTablesOperations.js`
- `plugins/core/lib/dbIntrospection.js`
- `plugins/core/lib/querying/knex-query-helpers.js`
- `plugins/core/lib/querying-writing/database-capabilities.js`
- `lib/knex-transaction.js`

## Public contract

- `RestApiKnexPlugin` (name `rest-api-knex`, depends on `rest-api`) takes plugin option `knex`; it fails at install when the `knex` peer package cannot be imported, or when the Knex client is Knex's `postgres` or `sqlite` alias or a class (`assertSupportedKnexClient`: the code tells databases apart by client name, and would read those as MySQL).
- Sets `api.knex = { instance, helpers: { getStorageAdapter }, capabilities }`; capabilities (`dbInfo`, `windowFunctions`, insert result mode, temporal and schema capabilities) are detected once at install and re-observed on the next data call if the first detection failed.
- Fills the REST core's storage helpers: `dataGet`, `dataGetScoped`, `dataGetMinimal`, `dataExists`, `dataQuery`, `dataAggregate`, `dataPost`, `dataPut`, `dataPatch`, `dataDelete`, `dataRelatedIdsQuery`, plus many-row helpers (`dataScopedQuery`, `dataVisibleIds`, `dataIdsByKeys`, `dataInsertMany`, `dataUpdateByIds`, `dataDeleteByIds`, `dataLockByIds`, `dataLockWhere`, `dataLockAggregate`, `dataClaim`) and `newTransaction`.
- Resource methods: `createKnexTable` (non-virtual fields, indexes, foreign keys, check constraints; scope options `autoIncrement` default true, `timestamps`), `addKnexFields({ fields })`, `alterKnexFields({ fields, options })` (throws without `fields`; both refuse top-level `indexes`, `foreignKeys` and `checkConstraints`), `introspectKnexTableSnapshot`, `generateKnexMigration`, `generateKnexMigrationDiff({ options })` (diffs the live table snapshot against the declared schema). A `number` field gets a double-precision column (`table.double`: `double` on MySQL/MariaDB, `double precision` on PostgreSQL, `float` on SQLite), or `decimal(precision, scale)` when it declares both; diffs read every floating-point column type as one kind, so they never alter an existing `float`/`real` column to `double`. These helpers and the migration generators throw for a field `maxLength`, `precision` or `scale` that is not a non-negative integer, and for an index `indexType` other than BTREE, HASH, FULLTEXT, SPATIAL, GIN, GIST, SPGIST or BRIN (any case), before any code or DDL is produced.
- Hooks: `resource:added` `validate-knex-storage-columns` (after `compileResourceSchemas`) rejects field or id names that map to unsupported Knex columns; `knexQueryFiltering` gets `polymorphicFiltersHook`, `crossTableFiltersHook`, `basicFiltersHook` in that order so joins qualify columns before plain filters; `release` destroys the Knex instance.
- Field `storage.column`/`storage.serialize` and resource `storage` naming (`exact` or `snake_case`) map public fields to columns; `storage.serialize` must be synchronous.
- A duplicate on a declared `unique: true` field's one-column index (PostgreSQL `23505` by column, SQLite `SQLITE_CONSTRAINT` by column, MySQL/MariaDB errno 1062/1586 by the index name `uq_<table>_<column>`) makes `post`, `put`, `patch`, `postMany`, `patchMany`, `patchWhereIds` and `patchWhere` throw `RestApiUniqueViolationError` naming the field (wrapped in `RestApiWriteError` when the write was), as AnyAPI storage does. Other indexes keep the driver error.
- Many-row writes refuse cross-table selections without locks, unsupported dialect paths (`RestApiBulkWriteUnsupportedError`), and upsert keys that match stored rows only under database collation.

## Implementation map

- `createStorageAdapterLookup` caches one adapter per scope (keyed by `schemaInfo` identity) and stores it in `vars.storageAdapter`; `createStorageAdapter` returns a table adapter, or a canonical one when the schema has a canonical descriptor.
- `observingCapabilities` wraps every data helper so provisional capabilities are retried through the call's `context.db`. Registration checks that need settled capabilities (the blob `max_allowed_packet` refusal) register with `checkWhenSettled` and run when they settle; a failing one refuses every call from then on.
- `many-row-data-helpers.js` chunks statements by per-dialect placeholder limits and takes a SQLite write lock before key lookups.
