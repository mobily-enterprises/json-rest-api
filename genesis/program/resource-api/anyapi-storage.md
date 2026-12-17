# AnyAPI canonical storage

Some deployments need resources whose schema is defined or extended at run time, per tenant, without DDL for every resource. This plugin stores every resource's records in shared canonical tables (`any_records`, `any_links`) through slot columns described by the AnyAPI registry, and keeps each server's published schema in step with stored metadata.

## Sources

- Main: `plugins/core/rest-api-anyapi-knex-plugin.js`
- `plugins/core/lib/anyapi/anyapi-registry.js`
- `plugins/core/lib/anyapi/stored-definition.js`
- `plugins/core/lib/anyapi/canonical-link-store.js`
- `plugins/core/lib/anyapi/canonical-relationship-reader.js`
- `plugins/core/lib/storage/canonical-data-helpers.js`
- `plugins/core/lib/storage/canonical-storage-mapping.js`
- `plugins/core/lib/storage/many-row-data-helpers.js`

## Public contract

- `RestApiAnyapiKnexPlugin` (name `rest-api-anyapi-knex`, depends on `rest-api`). Options: `knex` (required), `tenantId` (default `'default'`), `registry` (an `AnyapiRegistry` on the same Knex), `ensureSchema` (default true; creates or extends canonical tables with `slots`/`indexedSlots`), `ownsKnex` (default true; `release` destroys Knex), `onSchemaChanged({ tenant, resource, version })`, `schemaCheckInterval` (ms, non-negative). Invalid values throw at install.
- Sets `api.knex` (instance, `getStorageAdapter`, registry capabilities) and `api.anyapi` with `registry`, `tenantId`, `links` (many-to-many methods `attachMany`, `syncMany`, `removeMany`, `listMany`, `fetchManyToManyRows`), `loadResource(name)`, `loadResources()`, `getSchemaVersion(resource)`, `handleSchemaChange({ tenant, resource, version })`.
- On `resource:added` registers the declaration with the registry (or reuses the stored descriptor for resources loaded from storage) and publishes the compiled schema; `lockVersionField` is rejected (table storage only).
- Storage helpers: canonical `dataGet`/`dataQuery`/`dataPost`/`dataPut`/`dataPatch`/`dataDelete`/`dataAggregate`/`dataExists`/`dataGetMinimal`/`dataScopedQuery`, plus table storage's `dataVisibleIds`, `dataIdsByKeys`, `dataInsertMany`, `dataUpdateByIds`, `dataDeleteByIds` on canonical rows. Row locks and claims are not provided.
- Resource methods: `createKnexTable` (ensures schema, republishes), `reloadSchema`, `addKnexFields({ fields, searchSchema, canonicalFieldsMap })` (allocates slots in a transaction), `retireKnexFields([names])` (stored attributes only; values stay, writes stop), `migrateField({ from, to: { name, ...definition }, transform })` (copies values in batches of 500 into a new slot, validating each, then retires the source), and `alterKnexFields` which always throws.
- With `schemaCheckInterval` set, request methods check the stored schema version before running and retry once after a validation rejection that a newer schema may explain (never for writes that may have committed, nor inside a caller transaction).
- Stored fields whose callbacks this server lacks are hidden with a warning; declared `indexed` fields stored in unindexed slots also warn (registration itself refuses adding or dropping `indexed` on a stored field).
- Moved slots: a write the database refuses because a field moved out of the slot this server's definition names (`AnyAPI slot moved`) is retried once after reloading the definition, when the write owns its transaction; inside a caller transaction it fails.
- Unique fields: every request method turns a unique-key violation into `RestApiUniqueViolationError` (wrapped in `RestApiWriteError` when the write was), with `field` from `any_unique_keys` and `value` the value the write gave it (for a many-row write only when exactly one row names it; for a single-record write that did not name it, the stored value; else null). `migrateField` into a unique target throws it for the first clashing record. On MySQL/MariaDB `postMany` with `onConflict` on a resource with unique fields throws `RestApiBulkWriteUnsupportedError`. Table storage (`rest-api-knex-plugin`) keeps `unique: true` and refuses the object form.

## Implementation map

- `publish` recompiles a resource only when its field-set signature changes; `reload` serialises per resource so an older read never wins.
- `loadResource` registers stored resources in relationship order via `relatedResources` and rolls back a half-registered resource on failure.
- `composeResourceOptions` merges declared, stored and locally added options.
