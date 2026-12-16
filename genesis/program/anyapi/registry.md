# AnyAPI registry and canonical schema

AnyAPI resources share fixed tables instead of owning one each, so something must record which slot column holds which field, keep that mapping stable across servers and tenants, and create the shared tables. The registry owns that metadata; `ensureAnyApiSchema` owns the tables.

## Sources

- Main: `plugins/core/lib/anyapi/anyapi-registry.js`
- `plugins/core/lib/anyapi/schema-utils.js`
- `plugins/core/lib/anyapi/stored-definition.js`
- `plugins/core/lib/anyapi/canonical-link-store.js`

## Public contract

- `ensureAnyApiSchema(knex, { slots, indexedSlots })` creates `any_records`, `any_links`, `any_resource_configs`, `any_field_configs`, `any_relationship_configs` if missing and adds missing slot columns; it never drops columns. Default slots: string 10, number 10, boolean 5, date 5, json 5, belongsTo 5 (`rel_N_id`/`rel_N_type`); indexed slots: string 5 (VARCHAR 255), number 3, date 2. Concurrent DDL by another server counts as success. It refuses to upgrade layouts needing data migration (date slot precision, slots shared by several fields).
- `new AnyapiRegistry({ knex, log, cacheSize })` throws without `knex` or with a non-positive-integer `cacheSize`. One registry can serve every tenant on a Knex instance; schema setup, capabilities and slot layout are read once.
- `ensureSchema`, `getCapabilities`, `getSlotPools({ db, refresh })`.
- `register({ tenant, resource, schema, relationships, canonicalFieldMap, idProperty, declaration })` returns `{ descriptor, changed }`; `registerResource` returns only the descriptor. Registration validates names, assigns slots (honouring `canonicalFieldMap`), stores the JSON-safe declaration with paths of callbacks it could not store, bumps `schema_version`, and throws if a populated field would be removed or remapped. Fields omitted by the declaration but populated or added at run time keep their slots.
- `allocateField` / `allocateFields({ tenant, resource, fields, searchSchema })` add fields under one row lock and one version bump; `retireFields({ tenant, resource, fields })` marks stored, non-relationship fields retired. All accept `{ transaction }`.
- `getDescriptor(tenant, resource, { transaction, bypassCache })` (LRU cache, cloned results), `getSchemaVersion`, `listResources(tenant)`, `invalidateDescriptor`.
- Failures: unknown types or exhausted pools, slots already in use or out of range, `indexed` fields whose type has no indexed pool or whose `max` exceeds 255, and a concurrent version change (`RestApiResourceError` subtype `conflict`).

## Implementation map

- `#changeResource` locks the `any_resource_configs` row `FOR UPDATE`, applies a change and bumps the version with an optimistic check.
- `#withSlotPools` re-reads the slot layout once when allocation finds pools exhausted, since a migration may have added columns.
- `toStoredJson` keeps only JSON values; `composeResourceOptions` later hides fields whose callbacks are missing.
- The canonical link store writes many-to-many links to `any_links`, ordering each pair by relationship key so inverse relationships share one row.
