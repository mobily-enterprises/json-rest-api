# AnyAPI registry and canonical schema

AnyAPI resources share fixed tables instead of owning one each, so something must record which slot column holds which field, keep that mapping stable across servers and tenants, and create the shared tables. The registry owns that metadata; `ensureAnyApiSchema` owns the tables.

## Sources

- Main: `plugins/core/lib/anyapi/anyapi-registry.js`
- `plugins/core/lib/anyapi/schema-utils.js`
- `plugins/core/lib/anyapi/stored-definition.js`
- `plugins/core/lib/anyapi/canonical-link-store.js`
- `plugins/core/lib/anyapi/unique-declaration.js`
- `plugins/core/lib/anyapi/unique-keys.js`

## Public contract

- `ensureAnyApiSchema(knex, { slots, indexedSlots })` creates `any_records`, `any_links`, `any_resource_configs`, `any_field_configs`, `any_relationship_configs`, `any_unique_keys` if missing, adds missing slot columns, indexes and the unique-key columns `unique_key_1..5` (each `UNIQUE (tenant_id, resource, unique_key_N)`), and installs the unique-key trigger; it never drops columns. Default slots: string 10, number 10, boolean 5, date 5, json 5, belongsTo 5 (`rel_N_id`/`rel_N_type`); indexed slots: string 20 (VARCHAR 255), number 10, date 5. Concurrent DDL by another server counts as success. It refuses to upgrade layouts needing data migration (date slot precision, slots shared by several fields).
- `new AnyapiRegistry({ knex, log, cacheSize })` throws without `knex` or with a non-positive-integer `cacheSize`. One registry can serve every tenant on a Knex instance; schema setup, capabilities and slot layout are read once.
- `ensureSchema`, `getCapabilities`, `getSlotPools({ db, refresh })`.
- `register({ tenant, resource, schema, relationships, canonicalFieldMap, idProperty, declaration })` returns `{ descriptor, changed }`; `registerResource` returns only the descriptor. Registration validates names, assigns slots (honouring `canonicalFieldMap`), stores the JSON-safe declaration with paths of callbacks it could not store, bumps `schema_version`, and throws if a populated field would be removed or remapped. Fields omitted by the declaration but populated or added at run time keep their slots. A stored field's slot never moves, so a declaration that adds or drops `indexed` on it throws `RestApiValidationError` (rule `indexed_change`) naming `moveAnyApiFieldSlot`.
- `moveAnyApiFieldSlot(knex, { tenant, resource, field, indexed })` (and `AnyapiRegistry#moveFieldSlot`) moves a stored field into the first free slot of the other kind in one transaction, under the resource row's lock: field config, the unique-key mappings that read the slot, one set-based `UPDATE` copying the values, the stored declaration's `indexed` flag, and a version bump. The old slot keeps its values and is listed in `any_moved_slots`; the `any_records` trigger refuses any write that sets or changes a listed slot (error text starting `AnyAPI slot moved`), and the AnyAPI plugin reloads and retries such a write once outside a caller transaction. Allocation takes moved slots last; a moved slot a field takes again is cleared and unlisted. Already in that kind: no change. Refuses with `RestApiValidationError` (rule `slot_move`), changing nothing, with no free slot of the kind, a string value over 255 characters for an indexed slot, a `belongsTo` field or an unknown field.
- Unique fields: `unique: true` or `{ scope (at most 3 other stored scalar fields), ignoreCase (text only), liveWhenNull (another stored field; while set the value is free) }` on stored string, number, date and belongsTo (one-to-one link) fields; at most 5 per resource; a `unique: true` stored before unique keys existed is synced, and enforced, at the next registration; invalid declarations throw `RestApiValidationError` (rule `unique_declaration`). Empty string and NULL never count; a NULL scope value is a scope of its own; case folding uses the database's `LOWER` (SQLite folds ASCII only). Registration, `allocateFields` and `retireFields` keep `any_unique_keys` in sync in the same transaction: a new or changed mapping recomputes that key for the resource's records, and two live records sharing a value throw `RestApiUniqueViolationError` (field and one shared value) with nothing changed; dropping `unique` or retiring the field frees its key.
- `allocateField` / `allocateFields({ tenant, resource, fields, searchSchema })` add fields under one row lock and one version bump; `retireFields({ tenant, resource, fields })` marks stored, non-relationship fields retired. All accept `{ transaction }`.
- `getDescriptor(tenant, resource, { transaction, bypassCache })` (LRU cache, cloned results), `getSchemaVersion`, `listResources(tenant)`, `invalidateDescriptor`.
- Failures: unknown types or exhausted pools, slots already in use or out of range, `indexed` fields whose type has no indexed pool or whose `max` exceeds 255, and a concurrent version change (`RestApiResourceError` subtype `conflict`).

## Implementation map

- `#changeResource` locks the `any_resource_configs` row `FOR UPDATE`, applies a change and bumps the version with an optimistic check.
- `#syncUniqueKeys` diffs the wanted mappings against `any_unique_keys`, rewrites changed rows and nulls the changed key columns in a savepoint so the trigger recomputes them; `findDuplicateValue` names the shared value after a refusal.
- The trigger (PostgreSQL function `any_records_unique_keys`; MySQL/MariaDB `BEFORE INSERT/UPDATE`; SQLite `AFTER` triggers updating the row) builds each key from the row and the mapping, so a server with an out-of-date definition writes the keys anyway, and takes a shared lock on the resource's `any_resource_configs` row so a schema change waits for writes in flight. MySQL with binary logging may need `log_bin_trust_function_creators` or `TRIGGER` privilege; registration expects READ COMMITTED.
- `#withSlotPools` re-reads the slot layout once when allocation finds pools exhausted, since a migration may have added columns.
- `toStoredJson` keeps only JSON values; `composeResourceOptions` later hides fields whose callbacks are missing.
- The canonical link store writes many-to-many links to `any_links`, ordering each pair by relationship key so inverse relationships share one row.
