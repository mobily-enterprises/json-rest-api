---
title: "Positioning"
chapter: 31
chapter_label: "31"
---

# 31. Positioning

The positioning plugin assigns fractional string keys for custom ordering within
groups, such as sortable lists and drag-and-drop interfaces.

Position allocation is coordinated by the database and participates in the
resource operation's managed transaction. Separate-connection tests cover
concurrent inserts, moves, group changes, rollback and earlier transaction
snapshots on PostgreSQL and MariaDB (MySQL in CI), in both ordinary and
canonical storage.
SQLite reports a busy/snapshot conflict when another connection holds its write
lock; it does not silently allocate the same key.

## Setup

Install `fractional-indexing` alongside the ordinary Knex dependencies. The plugin
is available through its package subpath, rather than the root exports:

```javascript
import { JsonRestApi, RestApiPlugin, RestApiKnexPlugin } from 'json-rest-api'
import { PositioningPlugin } from 'json-rest-api/plugins/core/rest-api-positioning-plugin.js'

// knex is application-owned; use bytewise position-column/database collation.
const api = new JsonRestApi({ name: 'ordered-tasks' })
await api.use(RestApiPlugin)
await api.use(RestApiKnexPlugin, { knex })
await api.use(PositioningPlugin, { filters: ['status'], autoIndex: false })

await api.addResource('tasks', {
  schema: {
    title: { type: 'string', required: true },
    status: { type: 'string', required: true, search: true },
    position: { type: 'string', maxLength: 255, search: true },
    beforeId: { type: 'string', virtual: true }
  },
  // The group fields, then the position: every positioned write reads its neighbours through it.
  indexes: [{ name: 'idx_tasks_positioning', columns: ['status', 'position'] }]
})
await api.resources.tasks.createKnexTable()
```

Declare the position field yourself. The plugin validates its presence; it does
not add the field or migrate an existing database. Each resource not excluded by
configuration must also declare the grouping fields. The plugin may be installed
before or after the resources: installed after them, it checks the resources
already registered (refusing the install as it would refuse their registration,
before it creates its lock table or any index) and builds their index, as it does for each resource registered later.

Validation uses the compiled schema after `schema:enrich`, so a setup hook may
supply the position field. Its final definition must be a string without a setter.

Installation creates the internal `json_rest_api_positioning_locks` table when
it is absent. It stores one coordinator row per physical resource, including
the tenant/resource identity for canonical storage. Provision that table during
deployment if the runtime database account cannot create tables; otherwise
`api.use()` rejects with an error that names the table, carries the database's
refusal as its `cause` and gives this statement:

```javascript
await knex.schema.createTable('json_rest_api_positioning_locks', table => {
  table.string('resource', 64).primary()
})
```

The plugin then needs ordinary read/write access to the table. Keep the table
and its rows while applications are running; removing a live coordinator would
allow writers to use different locks.

## Resource calls

```javascript
const first = await api.resources.tasks.post({
  data: { title: 'First task', status: 'todo' }
})
const last = await api.resources.tasks.post({
  data: { title: 'Last task', status: 'todo', beforeId: null }
})
await api.resources.tasks.post({
  data: { title: 'Middle task', status: 'todo', beforeId: last.id }
})
await api.resources.tasks.patch({
  id: last.id,
  data: { beforeId: first.id }
})
```

`beforeId` identifies another item in the destination group. `null` means the end
of that group, and `'FIRST'` means its beginning. New records without `beforeId`
use `defaultPosition`. Updates within the same group retain their position when
`beforeId` is omitted; changing a grouping field allocates a position in the
destination group using `defaultPosition`. An explicit `beforeId` chooses a
different placement. PUT creates and replacements follow the same rules.

A self-targeted move within the same group keeps its position. Missing targets
and targets outside the destination group fall back to appending. Explicit
targets pass through the resource's normal GET visibility and permission checks;
a permission error rejects the write. Manual position values are ignored.

The plugin supplies position sorting when a query has no explicit sort. Position
keys are strings, not numbers. Use a bytewise collation for the stored position
column so ordinary queries display their intended order: PostgreSQL `C`, MySQL
`utf8mb4_bin`, or SQLite `BINARY`, for example. The allocator compares keys
bytewise. It reads the column's collation once, on the first positioned write:
on a bytewise column it compares the column itself, so the positioning index
serves each neighbour read (one index entry, and on InnoDB one locked row, at any
group size). On any other collation it compares a binary expression, which no
index on the column serves: each positioned write then reads, sorts and, on
InnoDB, locks its whole group, and the plugin logs a warning. Ordinary sorting
and cursor predicates use the column's database collation, so a
case-insensitive collation can also display or paginate the wrong order. Do not substitute arbitrary integer strings for valid fractional keys.
Grouping separates ordering sequences; it does not provide authorization.
Use [row policies](17-row-policies.md) for mandatory visibility restrictions.
A new key is chosen between neighbours among every row of the group, rows the
caller cannot see included. On a tenant-scoped resource, put its ownership
(autofilter) field in `filters`, for example `filters: ['workspace_id']`:
otherwise the key a caller gets back tells it that hidden rows exist in the
group and bounds a hidden neighbour's key.

## HTTP input

The connectors accept JSON:API documents. A request to move an existing task
uses `PATCH /api/tasks/42` with `Content-Type: application/vnd.api+json`:

```json
{
  "data": {
    "type": "tasks",
    "id": "42",
    "attributes": { "beforeId": "17" }
  }
}
```

Plain records belong in programmatic `data` arguments; they are not the
HTTP document contract.

## Configuration and limits

| Option | Default | Behavior |
| --- | --- | --- |
| `field` | `position` | Declared string field holding the ordering key |
| `filters` | `[]` | Fields defining independent position groups; include a tenant-scoped resource's ownership field |
| `excludeResources` | `['system_migrations', 'system_logs']` | Resources exempt from positioning |
| `beforeIdField` | `beforeId` | Request attribute containing the placement target |
| `defaultPosition` | `last` | Default placement for new records; `first` is also supported |
| `strategy` | `fractional` | The implemented strategy; `integer` rejects |
| `autoIndex` | `true` | Declares and builds the positioning index of each ordinary-table resource, and builds the `any_records` index of each canonical one whose fields sit in indexed slots |

Installation refuses an option name outside this table, such as `filter` for
`filters`, and a value of the wrong type (a string for `filters` or
`excludeResources`), naming the option.

Positioned writes read their neighbours by the group fields and the position,
and the default sort orders by position, so each positioned resource needs an
index on `(filters..., position)`, the group fields first in `filters` order:
`idx_<table>_positioning`. With `autoIndex`, the plugin adds that index to the
resource's table metadata unless a declared index already starts with those
columns, so `createKnexTable()` and generated migrations create it with the
table. When registration finds the table already there without such an index,
the plugin builds it: concurrently on PostgreSQL (when the pool has more than
one connection), in place without a lock on MySQL and MariaDB. Writes go on
during those builds; a PostgreSQL pool with a single connection builds without
`CONCURRENTLY` and SQLite builds under its write lock, so there writes wait for
the whole build. Every build reads the whole table and registration
waits for it, so on a large table build the index from a reviewed
[schema migration](21-schema-and-migrations.md) before the deploy. On
PostgreSQL one server builds a table's indexes at a time: a server that finds
another one building them goes on without the index, which the other server is
still building. On MySQL and MariaDB a table whose engine cannot add an index
in place without a lock, such as MyISAM, refuses the build; registration logs a
warning and goes on without the index. An index
already named `idx_<table>_positioning` with other columns, for example after
`filters` changed, is reported in a warning and left in place; replace it through
a migration. Build failures are logged rather than aborting setup, so do not
assume that enabling `autoIndex` created an index. With `autoIndex: false`,
declare the index yourself, as the setup above does.

Canonical (AnyAPI) storage keeps positions in shared slots of `any_records`.
Plain string slots are text and carry no index, so with the position (or a
string group field) in one, each positioned write reads and sorts its whole
group, and with `autoIndex` registration logs a warning. Declare the position
field, and any string group field, `indexed: true` (an [indexed slot](21-schema-and-migrations.md#anyapi-indexed-fields);
`moveAnyApiFieldSlot` moves a stored field). With `autoIndex`, registration then
builds an index of `any_records` on `(tenant_id, resource, group slots...,
position slot)` unless one already starts with those columns, named
`any_records_positioning_<hash of the columns>`, so resources whose fields sit
in the same slots share it. Each neighbour read then reads one index entry at
any group size. Like every index of `any_records`, it adds work to each write
of every resource, and its build reads the whole table, so on a large
`any_records` build it from a reviewed migration before the deploy. On MySQL
and MariaDB an InnoDB key holds at most 3,072 bytes. There `tenant_id` and
`resource` are VARCHAR(64), 256 bytes each in utf8mb4, and each VARCHAR(255)
slot takes 1,020, so the index fits a belongs-to or string group slot beside the
position's slot (2,552 bytes), or one number or date group slot (8 bytes each)
with a few boolean ones (1 byte each) beside that. A longer key, such as two
string group slots, is not built: registration reads the key's size, builds no
index and logs a warning saying so, and each positioned write reads and sorts
its group.

A MySQL or MariaDB `any_records` created before this release keeps
VARCHAR(255) `tenant_id` and `resource` (1,020 bytes each), so a belongs-to or
string group does not fit; its warning names `narrowAnyApiKeyColumns`. Run it
from a migration, then start again, and registration builds the index:

```js
import { narrowAnyApiKeyColumns } from 'json-rest-api'

await narrowAnyApiKeyColumns(knex)
```

It narrows both columns to VARCHAR(64), the layout of new installs, and refuses,
changing nothing and naming them, while a row holds a longer tenant id or
resource name; nothing starting a server runs it. See
[AnyAPI key columns](21-schema-and-migrations.md#anyapi-key-columns) for its
cost.

`api.positioning.getConfig()` returns the configuration, and
`api.positioning.isEnabled(resourceName)` reports whether a registered resource
participates. The old no-op `api.positioning.reorder()` helper has been removed;
use resource PATCH operations with `beforeId` inside one `api.transaction`: one
write per moved row, and the first one holds the resource's coordinator lock
until the transaction ends. Positions are
computed per row against their neighbours, so [many-row writes](27-many-row-writes.md)
refuse to create positioned records, and refuse rows that set the position,
`beforeId` or a grouping field (a row moved to another group needs a position
there). The refusal comes before any row is read, so it applies even when the
value equals the stored one: omit those fields from a many-row patch.
The formerly inert `rebalanceThreshold` option now rejects.

There is no automatic rebalancing. Keys longer than the position field's
`maxLength` (default 255) reject before storage, so a database cannot silently
truncate a newly allocated key. Such a write, and one whose neighbours hold a
key that is not a valid fractional key, fails with
`RestApiPositionMaintenanceError` (`REST_API_POSITION_MAINTENANCE`, HTTP 409,
`details.reason` `key_too_long` or `invalid_key`), whose message tells the
caller "This list needs maintenance (an offline rebalance); try again later";
the plugin logs the repair, naming the field and its `maxLength`, at error
level. The
`rebalancePositions(items, positionField, maxLength = 50)` utility calculates
replacement keys in memory; it does not persist them. It rebalances only when
some key is longer than `maxLength`, and otherwise returns the same `items`
array unchanged; pass `0` to rebalance whatever the key lengths. It numbers the
rows it is given from the start of the key
space, so give it every row of one position group, in position order: a
default `query()` returns one page, and rebalancing a page gives its rows keys
that sort among the rows left out. Read the whole group by following every
page, sorted by position. The resource ignores position values it is sent, so
write the keys in an offline data migration while no positioned writes run.
`getUnpositionedItems()` and `assignInitialPositions()` support offline data
migrations, using actual fractional-key validation. The package root
does not export these utilities; import them from
`json-rest-api/plugins/core/lib/fractional-positioning.js`.

## Concurrency and transaction boundaries

Positioned POST/PUT/PATCH operations lock one coordinator row before processing
the request. All position groups within that resource share the lock. This
deliberately serializes positioned writes to keep empty groups and moves between
groups safe without multiple group locks. The lock lasts until the owning
transaction commits or rolls back, including when the operation borrows an
`api.transaction()` handle. Keep those transactions short.

PostgreSQL and MySQL wait for the earlier writer and then allocate against
current rows. PostgreSQL repeatable-read transactions with an older snapshot
can reject with a serialization conflict; SQLite can reject with a busy/snapshot
conflict. Deadlocks, timeouts and connection failures remain ordinary transaction
failures. No hooks or external effects are replayed automatically. When an
application retries a failed move, it must start a fresh operation/transaction.

The coordination guarantee covers writers using this plugin against the same
database and lock table. Direct SQL imports, manual rebalancing and other writers
must not change positions concurrently. Do not add a setter to the managed
position field or change position/group fields after allocation. The plugin
retains normal resource permissions, validation and commit/rollback handling.

For existing data, plan a separate migration with valid keys, explicit ordering
and database-appropriate collation. Back up data and inspect the result before
enabling the plugin; registration does not convert existing positions or repair
duplicate keys. Existing groups must start with valid, distinct keys.
