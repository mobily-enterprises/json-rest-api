# Fractional positioning

Ordered lists (boards, playlists) need stable, user-controlled ordering where moving one item does not rewrite the others. The positioning plugin stores a fractional-index string per row and computes it from the item's neighbours on each single write. It is not re-exported from `index.js`; applications import it from its plugin file.

## Sources

- Main: `plugins/core/rest-api-positioning-plugin.js`
- `plugins/core/lib/fractional-positioning.js`
- `plugins/core/lib/storage/storage-adapter.js`
- `plugins/core/lib/dbIntrospection.js`
- `plugins/core/lib/anyapi/schema-utils.js`

## Public contract

- `PositioningPlugin` (name `positioning`) depends on `rest-api` and either `rest-api-knex` or `rest-api-anyapi-knex`; throws without Knex storage. Requires the `fractional-indexing` peer package.
- Options: `field` (default `position`), `filters` (group fields; positions are independent per group), `excludeResources` (default `system_migrations`, `system_logs`), `beforeIdField` (default `beforeId`), `defaultPosition` (`'first'` or `'last'`, default last), `strategy` (only `'fractional'`), `autoIndex` (default true). `rebalanceThreshold` is rejected.
- Install creates the `json_rest_api_positioning_locks` table. Every non-excluded resource must declare a string position field without a setter; unknown group fields throw. With `autoIndex`, table resources get `idx_<table>_positioning` on group columns plus position: it is declared with the table (`schema:compiled`), so `createKnexTable` and generated migrations build it, unless a declared index already leads with those columns; on an existing table registration builds it and waits for the build, concurrently on PostgreSQL (pool above one connection), in place without a lock on MySQL/MariaDB, blocking on SQLite (`ensureIndexes` with `online: true`). Any valid index leading with the same columns counts; one of that name with other columns is reported and left alone; a failed build is logged and registration goes on. AnyAPI resources get none.
- Writes: the client's position value is ignored; `beforeId` (an id, `'FIRST'`, or null for the end) chooses placement. A row write first takes a per-resource lock row for its transaction. Updates that neither move the row nor change its group keep the current position. The target named by `beforeId` must be readable through the resource's `get` and is looked up only inside the destination group; a missing one, or one in another group, places the row at the end.
- Failures: invalid stored keys among neighbours, or a new key longer than the field allows (`RestApiValidationError`); `postMany`, and many-row patches touching position, `beforeId` or a group field in `filters` (an attribute, a relationship or a raw value), throw `RestApiBulkWriteUnsupportedError`.
- Queries with no explicit sort are sorted by the position field. Comparisons use byte-order collation per dialect: on a PostgreSQL or MySQL/MariaDB position column whose collation already orders bytewise (`C`, `POSIX`, `ucs_basic`, `*_bin`, read once per column) the neighbour reads compare the plain column, so the index serves them; on any other collation they compare an expression and the plugin logs a warning that each positioned write reads and sorts its group. A new key may be at most the field's `maxLength` (default 255).
- `api.positioning.getConfig()` and `isEnabled(scopeName)`.
- Offline utilities, not re-exported from `index.js` and imported from `json-rest-api/plugins/core/lib/fractional-positioning.js`, work on in-memory items and persist nothing: `rebalancePositions(items, positionField, maxLength = 50)` returns the items with evenly spaced new keys in current order when any key is longer than `maxLength`, else the items unchanged; `getUnpositionedItems(items, positionField)` returns items without a valid key; `assignInitialPositions(items, positionField, orderByField?)` gives those items keys after the last valid one, ordered by `orderByField` when given.

## Implementation map

- `calculateAndSetPosition` runs on `beforeDataCallPost/Put/Patch`, locks group rows, finds the target and its predecessor, and calls `calculatePosition`.
- `process-beforeid` (`beforeSchemaValidate`) moves `beforeId` into the context and strips position input.
