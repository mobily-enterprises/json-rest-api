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
- Resource methods: `createKnexTable` (non-virtual fields, indexes, foreign keys, check constraints, lookup indexes; scope options `autoIncrement` default true, `timestamps`), `addKnexFields({ fields })`, `alterKnexFields({ fields, options })` (throws without `fields`; both refuse top-level `indexes`, `foreignKeys` and `checkConstraints`), `introspectKnexTableSnapshot`, `generateKnexMigration`, `generateKnexMigrationDiff({ options })` (diffs the live table snapshot against the declared schema). A `number` field gets a double-precision column (`table.double`: `double` on MySQL/MariaDB, `double precision` on PostgreSQL, `float` on SQLite), or `decimal(precision, scale)` when it declares both; a diff warns about a single-precision `float`/`real` column behind a number field and widens it only with option `widenFloatColumns: true` (on MySQL/MariaDB also when another change restates the column with MODIFY, which copies the table; both warned).
- Lookup indexes: `createKnexTable` and `generateKnexMigration` add `idx_<table>_<columns>` for each `indexed: true` field, each `belongsTo`/`references`/foreign-key column and each polymorphic `(typeField, idField)` pair (from the schema's `relationships`), unless the column is the primary key, a declared index already leads with it, the field says `index: false`, or no plain index holds it (JSON, blob, strings over 768 characters); names past 63 characters end in a hash. A diff only ever adds a missing one (any retained index leading with its columns counts) and warns when an index of that name has other columns.
- Migration diffs: PostgreSQL alterations (`alterKnexFields` and diffs) change only the parts of a column that differ, so a default-only change reads no row. `warnings` name each step that checks existing rows or makes writers wait (index builds, unique indexes, foreign keys, checks, NOT NULL and type changes, MySQL table copies); the generated `up` first counts the existing rows breaking each new unique index or foreign key over existing columns and throws naming each with its count before changing anything. `online: true` (PostgreSQL only; elsewhere it warns and changes nothing) writes a migration with `config = { transaction: false }` that builds indexes `CONCURRENTLY`, adds foreign keys and checks `NOT VALID` and then validates them; each step checks whether it was done, so a rerun after a failed validation or interrupted build finishes the work; it refuses a plan replacing an index or foreign key under the same name. On MySQL/MariaDB a changed index is dropped and re-added in one `ALTER TABLE`. These helpers and the migration generators throw for a field `maxLength`, `precision` or `scale` that is not a non-negative integer, and for an index `indexType` other than BTREE, HASH, FULLTEXT, SPATIAL, GIN, GIST, SPGIST or BRIN (any case), before any code or DDL is produced.
- Hooks: `resource:added` `validate-knex-storage-columns` (after `compileResourceSchemas`) rejects field or id names that map to unsupported Knex columns; `knexQueryFiltering` gets `polymorphicFiltersHook`, `crossTableFiltersHook`, `basicFiltersHook` in that order so joins qualify columns before plain filters; `release` destroys the Knex instance.
- Field `storage.column`/`storage.serialize` and resource `storage` naming (`exact` or `snake_case`) map public fields to columns; `storage.serialize` must be synchronous.
- A duplicate on a declared unique key, a `unique: true` field or a `unique: true` entry of `indexes`, makes `post`, `put`, `patch`, `postMany`, `patchMany`, `patchWhereIds` and `patchWhere` throw `RestApiUniqueViolationError` (409; wrapped in `RestApiWriteError` when the write was), as AnyAPI storage does: a one-column key names its field in `details.field` with `value`; a key of several names them in `details.fields`, with no `field`, `value` or pointer. PostgreSQL (`23505`) and SQLite recognise the key by its column set, whatever the index is called; MySQL/MariaDB (errno 1062/1586) only by the name the library's helpers give it (`uq_<table>_<column>` for a field, the entry's `name`, else `uq_<table>_<columns>`), so there a declared key built under another name keeps the driver error. A clash on an index the schema does not declare keeps the driver error (500 over HTTP) on every database.
- Many-row writes refuse cross-table selections without locks, unsupported dialect paths (`RestApiBulkWriteUnsupportedError`), and upsert keys that match stored rows only under database collation.

## Implementation map

- `createStorageAdapterLookup` caches one adapter per scope (keyed by `schemaInfo` identity) and stores it in `vars.storageAdapter`; `createStorageAdapter` returns a table adapter, or a canonical one when the schema has a canonical descriptor.
- `observingCapabilities` wraps every data helper so provisional capabilities are retried through the call's `context.db`. Registration checks that need settled capabilities (the blob `max_allowed_packet` refusal) register with `checkWhenSettled` and run when they settle; a failing one refuses every call from then on.
- `dataQuery` (`ordinary-data-helpers.js`) copies the query right after its `knexQueryFiltering` dispatch, before sort joins, paging and `FOR SHARE`, and a counted offset page counts DISTINCT ids on that copy, as canonical storage does; the filter hooks run once per list.
- `many-row-data-helpers.js` chunks statements by per-dialect placeholder limits and takes a SQLite write lock before key lookups.
