---
title: "Schema and migrations"
chapter: 21
chapter_label: "21"
---

# 21. Schema and migrations

`RestApiKnexPlugin` exposes a small schema-management surface for table-backed resources.

Use it when you want to:

- create tables directly from resource definitions
- add or alter plain columns on existing tables
- inspect a live table snapshot
- generate a create migration from a resource
- generate an additive diff migration from a live table

This is a Knex/table feature surface. It does not exist for non-table resources.

## Overview

Once a resource is backed by `RestApiKnexPlugin`, these scope methods are available:

- `createKnexTable()`
- `addKnexFields({ fields })`
- `alterKnexFields({ fields })`
- `introspectKnexTableSnapshot()`
- `generateKnexMigration()`
- `generateKnexMigrationDiff()`

Example:

```js
await api.addResource('memberships', {
  schema: {
    id: { type: 'id' },
    workspaceId: { type: 'id', required: true },
    userId: { type: 'id', required: true },
    role: { type: 'string', enum: ['owner', 'member'], required: true, defaultTo: 'member' }
  },

  indexes: [
    {
      name: 'uq_memberships_workspace_user',
      unique: true,
      columns: ['workspaceId', 'userId']
    }
  ],

  foreignKeys: [
    {
      name: 'fk_memberships_workspace_user',
      columns: ['workspaceId', 'userId'],
      referencedTableName: 'workspace_users',
      referencedColumns: ['workspace_id', 'user_id'],
      deleteRule: 'CASCADE',
      updateRule: 'RESTRICT'
    }
  ],

  checkConstraints: [
    {
      name: 'chk_memberships_workspace_positive',
      clause: 'workspace_id > 0'
    }
  ],

  tableName: 'memberships'
})
```

Generated migrations are JavaScript source, so the values they write are
checked first: `maxLength`, `precision` and `scale` must be non-negative
integers (a `number` field declares both `precision` and `scale`, or neither),
a non-unique index's `indexType` one of `BTREE`, `HASH`,
`FULLTEXT`, `SPATIAL` (MySQL) or `GIN`, `GIST`, `SPGIST`, `BRIN` (PostgreSQL),
in any case, and a foreign key's `onDelete`/`onUpdate` (or `deleteRule`/`updateRule`)
one of `CASCADE`, `RESTRICT`, `SET NULL`, `SET DEFAULT` or `NO ACTION`; a field's
`references` names its `table`. `indexes`, `foreignKeys` and `checkConstraints`
are arrays, refused in any other shape when the resource is added. Other values
are refused before any code or DDL is produced.

On table storage, a field's `unique: true` and a unique `indexes` entry are
enforced only by the unique index the database holds: `createKnexTable()` and
generated migrations create it, and the library then reports a duplicate as a
`RestApiUniqueViolationError`. The library does not check its own writes
against them, and registration does not check that the index exists, so on a
table created another way, or whose index was dropped, duplicates are stored.
Create the index in a migration. (AnyAPI storage enforces `unique` itself; see
[AnyAPI unique fields](#anyapi-unique-fields).)

`indexes`, `foreignKeys` and `checkConstraints` are table DDL. AnyAPI storage
keeps every resource in shared tables and would enforce none of them, so on AnyAPI
`addResource` refuses a `unique: true` `indexes` entry, a non-empty `foreignKeys`
and a non-empty `checkConstraints` with `RestApiConfigurationError`, naming the
option and what to declare instead: `unique: { scope: [...] }` (or `unique: true`)
on the key's field, a `belongsTo` field, or the field's own rules (`required`,
`enum`, `min`, `max`, `minLength`, `maxLength`). Non-unique `indexes` entries are
still taken; filters on AnyAPI read [indexed slots](#anyapi-indexed-fields). A
definition an earlier release stored with them still loads from storage, without
them and with a warning naming them.

### NULLs in a unique key

A unique index compares NULLs as distinct values, so rows `(owner: NULL, name:
'gold')` can repeat however unique `(owner, name)` is. On PostgreSQL 15 and
later, a unique `indexes` entry may count NULLs as one value instead:

```js
indexes: [{ columns: ['owner', 'name'], unique: true, nullsDistinct: false }]
```

`createKnexTable()` adds it as `alter table ... add constraint ... unique nulls
not distinct (...)` after creating the table, once it has checked the server
version; `generateKnexMigration()` writes the same statement as a `.raw(...)`
chained after `createTable`, and `generateKnexMigrationDiff()` adds it the same
way (with `online: true`, as `create unique index concurrently ... nulls not
distinct` and then the constraint over it), after counting the existing rows
that repeat a key, NULL members included. The PostgreSQL snapshot reads the
setting back, so a table already holding the index diffs clean, and a changed
`nullsDistinct` drops and recreates the index. A clash is the usual
`RestApiUniqueViolationError` naming the key's fields.

`nullsDistinct: true` is the default and is taken wherever the index is (AnyAPI
refuses a unique `indexes` entry whatever it sets, as above). `nullsDistinct:
false` is refused when the resource is added, naming the index, the option and
why, on SQLite, MySQL and MariaDB (each counts every NULL as distinct in a
unique index), on PostgreSQL before 15, on AnyAPI storage (which builds no
index from `indexes` entries), and on an index without `unique: true`;
`generateKnexMigration()` refuses it for another dialect or with none given.

## Default Column Naming

Table-backed resources keep logical field names in the resource schema and map them to physical columns for Knex operations.

By default, physical columns use snake_case:

- `workspaceId` -> `workspace_id`
- `userId` -> `user_id`
- `createdAt` -> `created_at`

This keeps the API surface expressive without repeating `storage.column` on every camelCase field.

You only need `storage.column` when a field should use a non-standard column name:

```js
await api.addResource('profiles', {
  schema: {
    id: { type: 'id' },
    displayName: { type: 'string', required: true },
    legacyRef: { type: 'string', storage: { column: 'legacy_profile_ref' } }
  },
  tableName: 'profiles'
})
```

If you need physical columns to match the logical field names exactly for a whole resource, opt out explicitly:

```js
await api.addResource('verbatim_profiles', {
  storage: { naming: 'exact' },
  schema: {
    id: { type: 'id' },
    displayName: { type: 'string', required: true }
  },
  tableName: 'verbatim_profiles'
})
```

## Logical IDs and `idProperty`

`idProperty` names the physical primary-key column for table-backed resources. The API contract still uses the logical resource id.

```js
await api.addResource('profiles', {
  idProperty: 'user_id',
  schema: {
    id: { type: 'id', required: true, storage: { column: 'user_id' } },
    displayName: { type: 'string', required: true },
    loginCount: { type: 'number', defaultTo: 0 }
  },
  tableName: 'profiles'
})
```

With this definition:

- writes send the resource id as `id` or `data.id`
- reads return the resource id as `id` or `data.id`
- the primary key is stored in `user_id`
- `displayName` and `loginCount` are stored in `display_name` and `login_count`

The resource id is not part of `attributes`:

```js
await api.resources.profiles.post({
  format: 'jsonapi',
  document: {
    data: {
      type: 'profiles',
      id: '42',
      attributes: {
        displayName: 'Mercury'
      }
    }
  }
})
```

### ID normalization

If your primary keys need canonicalization beyond the default trim-and-stringify behavior, configure `normalizeId`.

```js
await api.use(RestApiPlugin, {
  normalizeId: (value) => {
    if (value === null || value === undefined) return null

    const normalized = String(value).trim()
    return normalized ? normalized.toUpperCase() : null
  }
})
```

You can override that per resource:

```js
await api.addResource('profiles', {
  idProperty: 'user_id',
  normalizeId: (value) => {
    if (value === null || value === undefined) return null

    const normalized = String(value).trim()
    return normalized ? normalized.toLowerCase() : null
  },
  schema: {
    id: { type: 'id', required: true, storage: { column: 'user_id' } },
    displayName: { type: 'string', required: true }
  },
  tableName: 'profiles'
})
```

For table-backed resources, `normalizeId` is applied before:

- reading a record by id
- replacing, patching, or deleting a record
- persisting an explicit `POST` resource id
- validating or writing relationship identifiers that point at the resource

If the normalizer returns an empty value, existing-resource operations fail as `not_found`, while explicit `POST` document ids fail validation on `data.id`.

## Create Tables

Create the table directly from the resource definition:

```js
await api.resources.memberships.createKnexTable()
```

`createKnexTable()` understands:

- storage-mapped column names
- mapped logical id columns
- top-level `indexes`
- top-level `foreignKeys`
- top-level `checkConstraints`
- enum columns
- MySQL-style `setValues`

This is the same table metadata used by migration generation and diffing.

### Indexes the library's reads need

`createKnexTable()` and `generateKnexMigration()` also index the columns the
library itself filters and joins by, as AnyAPI does with its indexed and
belongsTo slots:

| Declaration | Index | Serves |
| --- | --- | --- |
| a field with `indexed: true` | `idx_<table>_<column>` | cross-table filters that name the field |
| a `belongsTo` or `references` field, a top-level `foreignKeys` entry | `idx_<table>_<columns>` | hasMany and many-to-many includes, default linkage, related reads and cascading deletes (`WHERE <fk> IN (...)`) |
| a `belongsToPolymorphic` relationship | `idx_<table>_<typeField>_<idField>` | reverse polymorphic includes and filters (`WHERE type = ? AND id IN (...)`) |

A column gets none when a declared index (`unique: true`, `index: true` or an
`indexes` entry) already starts with it, when it is the primary key, when the
field declares `index: false`, or when no plain index can hold it (JSON, blob
and file columns, and strings longer than 768 characters). Names longer than
63 characters end in a hash of the full name. Because an index serves only the
operators it can order, an equality or `in` filter uses one. A prefix filter
(`startsWith`, sent as `LIKE 'x%'`) uses a plain index only on MySQL and
MariaDB: on PostgreSQL it needs an index built for pattern matching (an operator
class such as `varchar_pattern_ops`, or a column with the `C` collation), and on
SQLite, whose `LIKE` ignores case, a column declared `COLLATE NOCASE`; otherwise
it reads every row too. A `contains` filter (`LIKE '%x%'`) reads every row of
the table however its column is indexed, so on large tables prefer a prefix
match an index serves, or a full-text index.

For a table an earlier version created, `generateKnexMigrationDiff()` proposes
each missing lookup index as an added index, and never drops or rebuilds an
index for it: any index that starts with the same columns, whatever its name,
counts as present. Building an index reads the whole table, and on PostgreSQL
the ordinary build makes writes wait for all of it; on a large table generate
the diff with `online: true`, which builds it concurrently (see
[locks and existing rows](#locks-and-existing-rows)), run the step at a quiet
time, or create it by hand first with `CREATE INDEX CONCURRENTLY` (PostgreSQL)
or `ALGORITHM=INPLACE, LOCK=NONE` (MySQL and MariaDB) under any name, and the
diff then proposes nothing.

## Field-Only Helpers

Two helpers only operate on columns:

```js
await api.resources.memberships.addKnexFields({
  fields: {
    noteCount: { type: 'number', defaultTo: 0, storage: { column: 'note_count' } }
  }
})

await api.resources.memberships.alterKnexFields({
  fields: {
    noteCount: { type: 'number', defaultTo: 7, storage: { column: 'note_count' } }
  }
})
```

Important:

- these helpers are field-only: they reject top-level `indexes`, `foreignKeys`
  and `checkConstraints` passed beside `fields`, before changing the table
- use `createKnexTable()`, `generateKnexMigration()`, or `generateKnexMigrationDiff()` for table metadata
- both refuse a call without a `fields` object, on either storage
- `alterKnexFields` refuses a column the table does not have, on every
  database, before changing any column (add it with `addKnexFields`); when
  stored rows hold a value the new definition refuses (an enum narrowed below
  them, or NULLs in a field made required), it refuses naming the column, with
  the database's error as `cause`,
  and the table keeps its earlier definition

Both regular-table helpers use the resource's `storage.naming` setting and each
supplied field's `storage.column`. For example, with `storage: { naming: 'exact' }`,
adding or altering `loginCount` addresses `loginCount`, not `login_count`.
Supply the complete intended column definition when altering a field, including
its explicit mapping, nullability and default. These regular helpers execute DDL;
keep the resource declaration in app source aligned with the migrated table.
They do not publish a new compiled resource schema as AnyAPI field additions do.

Direct `alterKnexFields` now handles PostgreSQL enum checks separately from the
column type. PostgreSQL alterations run in a transaction; passing a transaction
to the deep helper uses a savepoint and leaves the outer commit to its owner.
An owned PostgreSQL alteration uses the managed completion runner: errors retain
the original cause and `transactionOutcome`, failed completion prevents reuse of
its connection, and COMMIT acknowledged as ROLLBACK rejects. A failed or lost
savepoint RELEASE leaves the outer transaction to its caller; roll back that
owner rather than assuming the failed alteration has already been undone.

An incompatible enum or failed not-null change rolls back the whole field batch.
The column reader does not impose the full resource snapshot's single-column-ID
restriction and preserves unrelated indexes.

On PostgreSQL the helper compares each field with its live column and alters only
what differs, so the time it holds the table's ACCESS EXCLUSIVE lock (which
makes reads and writes wait until the batch commits) does not grow with the rows
unless the change needs it:

- a change of default only sets the default and reads no rows;
- making a column not-null reads every row to check it;
- a type change, an enum change and widening a single-precision `real` behind a
  `number` field to `double precision` may rewrite the table, and an enum change
  checks every row against the new values.

Run those on a large table when a pause is acceptable. On MySQL and MariaDB a
default-only change is instant; a type or nullability change may copy the table
while writes wait.

SQLite uses Knex's transactional table rebuild. Changing an enum's allowed
values, adding an enum to an existing string, or removing an enum throws before
any field in that call changes; supply a reviewed rebuild migration instead.
Changing only its default works. For the deep helper, a borrowed SQLite
transaction must start with `foreign_keys=OFF`, since SQLite cannot disable
foreign keys inside a transaction. The owner must validate `PRAGMA foreign_key_check`
before committing and restore enforcement afterward. Standalone calls let Knex
manage enforcement around its rebuild, preserving referencing rows. The library
holds that connection lease through error cleanup. If the driver reports an
unfinished transaction, cleanup rolls it back and restores the original
foreign-key setting before the connection can be borrowed again. A connection
whose state cannot be verified or whose cleanup fails is marked disposed.
Cleanup failure throws an `AggregateError` with the original error as `cause`
and the original/cleanup errors in order. This does not establish an uncertain
COMMIT's outcome or retry the alteration.

MySQL executes the field batch as one ALTER statement. Passing an existing
transaction to the deep helper throws before DDL, because MySQL would implicitly
commit it. Run schema changes separately from application transactions.

### AnyAPI field additions

AnyAPI allocates canonical slots and refreshes its compiled resource schema:

```js
await api.resources.items.addKnexFields({
  fields: {
    note: { type: 'string', nullable: true, search: true },
    score: { type: 'integer', defaultTo: 0 }
  },
  canonicalFieldsMap: { note: 'string_4' },
  searchSchema: {
    noteContains: { type: 'string', actualField: 'note', filterOperator: 'contains' }
  }
})
```

This optional map may cover a subset of the new stored fields; remaining fields
use the existing allocator. An initial resource map must still cover all stored
fields. Invalid, occupied or unknown slots and existing field names reject the
addition. Computed and virtual fields need no slots and cannot have overrides.
AnyAPI `alterKnexFields` remains explicitly unsupported; change a field's type with
[`migrateField`](#retiring-and-migrating-anyapi-fields).

One call uses one owned metadata transaction. Allocation failure rolls back the
batch and leaves the runtime schema unchanged. Added getters, setters, defaults,
serializers, computed fields and filters use the existing schema compiler;
cached request contracts are refreshed. Ordinary table helpers retain their
separate DDL behavior.

Existing rows are not backfilled: unused slots stay null, and defaults apply to
subsequent writes. Function defaults do not run during allocation. Backfill old
rows explicitly when needed.

Additions are stored with their search schema, so they survive a restart
without being declared again. Persisted JSON cannot hold callbacks: getters,
setters, function defaults, serializers and `compute` functions exist only in the
process that added them. A server that loads such a field without declaring it
in code hides the field and logs a warning instead of serving it without its
callbacks. Declare fields with callbacks in app source on every server; a
declared field always takes precedence over a stored addition of the same name.

Explicit maps now take effect during registration. Repeating `createKnexTable()`
refreshes schema information without replacing field metadata or removing
additions. It ensures the canonical tables through the check the start already
ran, once per registry and slot layout, so it sends no catalog query of its own;
run `ensureAnyApiSchema` to restore tables changed outside the process.

Canonical registration allocates slots from the enriched compiled definitions.
Stored additions that the declaration does not repeat are compiled from their
persisted JSON. Schema/search hooks run once per registration, `addKnexFields`
compilation or reload that changes the field set. Repeated table creation does
not rerun them. Search hook changes therefore survive descriptor refresh.

Registration never moves a stored field: existing fields keep their slots
whatever the declaration order, and new fields take the first free slot. A field
the declaration omits keeps its mapping while the resource has records, because
servers still running older code may use it; this declaration stops publishing
it. Unpopulated omitted fields are released. Changing a populated field's storage
type is still rejected and needs an explicit data migration. See the
[schema enrichment migration steps](33-migrating-to-v2.md#schema-enrichment-and-canonical-registration),
including the consequences for hooks that were previously overwritten.

Registering an unchanged declaration writes nothing. Concurrent schema changes
to one resource queue on its metadata row, and a unique index stops two fields
from sharing a slot. Each committed change increments the resource's
`schema_version`. On MySQL, the registry runs its own transactions at READ
COMMITTED, because REPEATABLE READ makes concurrent creation of different
resources or tenants deadlock. A transaction you pass in keeps its own isolation
level.

### AnyAPI across several servers

Each server compiles resources into memory. When one server adds fields, the
others keep their published schema until they reload it:

```js
await api.use(RestApiAnyapiKnexPlugin, {
  knex,
  tenantId,
  // Runs after each committed change; publish it to the other servers.
  onSchemaChanged: change => notifyServers(change),
  // Safety net for missed notifications.
  schemaCheckInterval: 5000
})

// On a server that receives a notification:
await api.anyapi.handleSchemaChange(change)
```

`handleSchemaChange({ tenant, resource, version })` reloads the resource only when
the version is newer than the published one, and returns whether it did.
`api.anyapi.getSchemaVersion('items')` reads the stored version with one query;
given `{ transaction }` (an `api.transaction`), it reads it there, uncommitted changes included.
`api.resources.items.reloadSchema()` reloads unconditionally and resolves to the
published version. Reloads are read-only: they combine the stored definition
with this server's declaration and never re-register it.

With `schemaCheckInterval`, request methods compare the stored version at most
once per interval; `0` checks on every request. A request rejected by validation
also checks the version once and, if the resource changed, reloads and retries.
A write whose transaction may have committed is never retried. Calls given a
caller transaction skip both checks, because that transaction may hold
uncommitted metadata. A rejected `onSchemaChanged` callback is logged; the
committed change stands.

Every AnyAPI write of a field also names, in `any_records.schema_version`, the
schema version its server planned against, and the `any_records` trigger checks
it against the resource's stored version, on SQLite, PostgreSQL and MySQL or
MariaDB alike, within the write's own statement: no write sends a statement
more for it. A write planned against an older version, by a server that has
not reloaded yet or one that waited while another server's change held the
resource, is refused before it writes anything, so no value lands in a slot
the change moved or retired. The library then reloads the resource and repeats
the call once (never a call whose write already committed, when the refusal
comes from its `afterCommit` hooks); refused a second time, the call fails with
`RestApiWriteConflictError` (`REST_API_WRITE_CONFLICT`, 409, `details.reason`
`schema_changed`), which can be retried. A call given a caller transaction is
not repeated: once that `api.transaction` has rolled back, and before it
rejects, the resource reloads from committed metadata, so the caller's retry of
its transaction, even one made at once, plans against the new schema.
`ensureAnyApiSchema` adds the column to an existing `any_records` (nullable,
without a default, so no database rewrites the table), and the plugin runs it at
start-up unless `ensureSchema: false`, in which case a migration must run it
before servers of this release write. Rows stored before the column, and writes
that do not name it, such as those of a server of an earlier release, are not
checked. A server of an earlier release that starts during the upgrade puts its
own trigger back on PostgreSQL and MySQL, and while it is there no write is
checked; the next start of a server of this release (or `ensureAnyApiSchema`)
replaces it again and clears the versions written meanwhile, so they refuse no
later write. So stop every server of an earlier release before a server of this
release first writes. Reads are not checked: a server that has not reloaded reads the
schema it has until it does.

A server can serve resources it never declared. `await api.anyapi.loadResource('items')`
loads a stored resource, with the resources it relates to, and resolves to it, or to
`null` when none is stored. `api.anyapi.loadResources()` loads every stored resource
of the tenant. A stored resource whose non-field options needed callbacks, such as
`normalizeId`, must be declared in code. To load resources on demand over HTTP,
call `loadResource` from middleware placed before the API router, and only for
names on an allow-list; the request path is chosen by the caller:

```js
// Stored resources this server may serve; any other name is left to the router's 404.
const loadable = new Set(['items', 'contacts'])
app.use('/api', async (req, res, next) => {
  const name = req.path.split('/')[1]
  try {
    if (loadable.has(name)) await api.anyapi.loadResource(name)
    next()
  } catch (error) {
    next(error)
  }
})
app.use(api.http.express.router)
```

A name that is loaded returns at once, but `loadResource` reads the registry on
every call for a name that is not stored yet, since a missing resource is not
cached: each request to an allow-listed name that has not been created costs one
query. Where that matters, keep the names still to be created apart: skip a name
after `loadResource` returns `null`, and try it again once a schema-change
notification for it arrives.

Inside an `api.transaction` callback, resources added with `addResource` or loaded
with `loadResource` and `loadResources`, and reloads (`reloadSchema`,
`handleSchemaChange`), read and store their metadata in that transaction, on its
connection, so a database with a single connection (an on-device PostgreSQL)
serves them. What they publish lasts only if the transaction commits: on a rollback
a resource added or loaded in it is unpublished again (add or load it again
later), a reloaded one gets back the schema it had, and `onSchemaChanged` is told
of a registration only after the commit.

Without the allow-list, any stored resource of the tenant is served on request,
with only the permission hooks that happen to match its name. Loading a resource
also loads the resources it relates to, so give each of them permissions too, and
write permission hooks that refuse a scope they do not know rather than return
early for it.

### Retiring and migrating AnyAPI fields

Slots are never released while records exist, so AnyAPI retires fields instead of
dropping them:

```js
await api.resources.contacts.retireKnexFields(['phone'])
```

A retired field keeps its slot and its values, stays readable, filterable and
sortable, and rejects writes as a [`retired: true`](../API.md#retired-fields) field
does. The mark is stored with the resource definition, so a server that registers
an older declaration still listing the field keeps it retired. Its name stays taken.

`migrateField` changes a field's type by copying its values into a new field:

```js
await api.resources.contacts.migrateField({
  from: 'phone',
  to: { name: 'phoneNumber', type: 'number', nullable: true, search: true },
  transform: (value, { id }) => value === null ? null : Number(value.replace(/\D/g, ''))
})
```

In one transaction it allocates a slot for the new field, converts every record's
value, and retires the old field. Each converted value must pass the new field's
validation; without `transform`, that validation casts the old value directly. A
value it rejects names the record and rolls everything back. The new field must be
a plain stored attribute: add fields with callbacks with `addKnexFields` and
backfill them. Values are written directly, so setters, hooks and record versions
do not run. Records are read 500 at a time in logical ID order, through the
`(tenant_id, resource, logical_id)` unique index, then any records without a
logical ID (rows from before that column, until the next start fills it in) in
row order, and each batch is written with one `UPDATE`, so the statements grow
with the batches, not the records.

The whole copy is still one transaction, and it locks as one: the resource's
configuration row is locked from the allocation to the commit, and every write
to the resource locks that row too, so every write to the resource, not only to
the old field, waits until the migration commits; other resources are not held
up. Every record the copy wrote stays locked until then as well. On a 2-CPU test
machine, converting 100,000 records of one resource in a 200,000-row
`any_records` took about 33 s on PostgreSQL and 50 s on MariaDB, and a write to
that resource issued meanwhile waited for nearly all of it, while a write to
another resource did not wait.
A write that waited then commits with the definition it started with, so a value
it writes to the old field lands in the retired field and does not reach the new
one: run the migration while nothing writes the field.

Both methods bump `schema_version` and call `onSchemaChanged` once after commit.
`AnyapiRegistry.retireFields({ tenant, resource, fields }, { transaction })` is the
deep form of retirement.

### AnyAPI tenant instances

One API instance per tenant stays cheap when the instances share their start-up work.
Pass every instance its tenant's `tenantId`: an instance without one (or with an
empty one) uses the tenant `'default'`, meant for a single-tenant application,
so two instances that both leave it out read and write the same resources and
records.

```js
// In a migration:
await ensureAnyApiSchema(knex, { slots: { string: 60, number: 30, boolean: 20, date: 20, json: 10, belongsTo: 15 } })

// In the application:
const registry = new AnyapiRegistry({ knex, cacheSize: 5000 })
const buildTenantApi = async tenantId => {
  const api = new JsonRestApi()
  await api.use(RestApiPlugin)
  await api.use(RestApiAnyapiKnexPlugin, { knex, tenantId, registry, ensureSchema: false, ownsKnex: false })
  await api.anyapi.loadResources()
  return api
}

// One instance per tenant, built at its first request and kept for the next ones.
const tenantApis = new Map()
const MAX_TENANT_APIS = 500
const tenantApi = tenantId => {
  let api = tenantApis.get(tenantId)
  if (api) {
    tenantApis.delete(tenantId) // most recently used last
  } else {
    api = buildTenantApi(tenantId)
    api.catch(() => tenantApis.delete(tenantId))
    if (tenantApis.size >= MAX_TENANT_APIS) tenantApis.delete(tenantApis.keys().next().value)
  }
  tenantApis.set(tenantId, api)
  return api
}
```

Building an instance costs one descriptor listing and one schema compile per
stored resource of the tenant, so build it once per tenant, never per request:
the map keeps each tenant's instance (its promise, so concurrent first requests
share one build) and drops the least recently used one past its bound, since
each instance holds its compiled schemas.

A shared registry reads database capabilities and the slot layout once, and holds
one descriptor cache, bounded by `cacheSize` (default 100). `ensureSchema: false`
skips table checks and the logical ID backfill at start-up and in `createKnexTable()`,
which otherwise reuses the start's check;
migrations must then run `ensureAnyApiSchema`. `ownsKnex: false` keeps `api.release()`
from destroying the shared Knex instance. A dropped instance needs no other cleanup.

### AnyAPI slot limits

Slot limits belong to the database: every server reads the slot columns that
`any_records` actually has. The defaults are 10 string, 10 number, 5 boolean, 5
date, 5 JSON and 5 belongsTo slots. `ensureAnyApiSchema(knex, { slots })`, or the
plugin's `slots` option when it ensures the schema, adds missing columns. Lower
counts never drop columns. A server whose pool is exhausted rereads the layout
once, so a migration that adds slots takes effect without a restart. Indexed
slots have their own counts; see [AnyAPI indexed fields](#anyapi-indexed-fields).

On PostgreSQL, adding a nullable column without a default does not rewrite the
table. MySQL can add columns instantly from 8.0.29; earlier versions may copy the
table. MySQL limits a row to 65,535 bytes and each belongsTo slot adds two
string columns, so check the row size before raising that pool substantially.

Deep `AnyapiRegistry.allocateField` and `allocateFields` calls persist the field
definitions and their allocation together. `allocateFields` adds a batch under one
version; pass each field's uncompiled `declaration` to store it for other servers. Borrowed transactions own their reads/writes and bypass the
global descriptor cache; the registry does not commit, roll back or publish their
uncommitted descriptors globally. After commit, call
`invalidateDescriptor(tenant, resource)` before an ordinary cached read. Deep
registry calls do not refresh an existing API's compiled schema; use the resource
helper for in-process additions.

Owned registry writes preserve their original rejection when rollback also
fails. The registry passes the original error and secondary `cleanupErrors` to
its error logger with the tenant and resource. It guards that logging call;
these diagnostics do not add fields to a frozen error. Registry writes now reject
with `RestApiWriteError`, preserving that original error as `cause` and carrying
the transaction outcome. The [migration guide](33-migrating-to-v2.md) explains the
error-class change and the outcome contract's current verification status.

A failed owned write invalidates its descriptor cache entry. In particular, a
commit call can reject after the database has completed the transaction; the
registry skips further rollback and reloads metadata on the next uncached read.
Driver completion alone does not prove commit or rollback, so callers must not
assume a rejected operation is safe to retry. Descriptor cache keys distinguish
the full tenant/resource pair, including identifiers containing `::`. This
in-memory cache correction requires no stored-data migration.

Unexpected descriptor read failures retain their original `cause` and context
identifying the tenant, resource (`scopeName`) and `descriptor` phase. Typed
API errors retain their identity on reads and become the cause of
`RestApiWriteError` when propagated through a write. Relationship processing propagates these
failures instead of returning partial linkage or includes. Direct registry
lookups return null for absent metadata; operations requiring that relationship
descriptor reject a missing descriptor. Schema errors and database failures
are distinct from a valid relationship with no matching records.

### AnyAPI indexed fields

All AnyAPI resources share `any_records`, so plain slots have no indexes: a filter
or sort on one reads every record of that tenant's resource. Indexed slots
(`indexed_string_N`, `indexed_number_N`, `indexed_boolean_N`, `indexed_date_N`)
each carry an index on `(tenant_id, resource, slot)`. A field declared
`indexed: true` takes the first free indexed slot of its type:

```js
await api.addResource('contacts', {
  schema: {
    email: { type: 'email', indexed: true, search: true },
    score: { type: 'integer', indexed: true },
    notes: { type: 'string' }
  }
})
```

New tables get 20 string, 10 number and 5 date indexed slots, and no boolean ones;
existing tables gain the missing ones on the next `ensureAnyApiSchema`.
`ensureAnyApiSchema(knex, { indexedSlots: { string: 8, boolean: 2 } })`, or the
plugin's `indexedSlots` option, adds more; JSON slots cannot be indexed. When a
resource has no free indexed slot of a type, registration and `addKnexFields`
fail with an error naming `indexedSlots`. The registry rereads the layout once,
so a migration that adds slots takes effect without a restart. Every index adds
work to each write to `any_records`, whatever the resource, so reserve indexed
slots for fields that large resources filter or sort on.

Indexed string slots are `VARCHAR(255)`, so MySQL can index them whole. A field
whose `maxLength` is larger cannot take one, and longer values fail validation with a
`storage_range` violation on every database. Lengths count characters, not bytes.

Slots never move on their own, so whether a field is indexed is fixed when it is
first stored. A declaration that adds or drops `indexed` on a stored field is
refused at registration with a `RestApiValidationError` (rule `indexed_change`)
that names `moveAnyApiFieldSlot`. Run it from a migration, like
`ensureAnyApiSchema`, before the servers that declare the new setting start:

```js
import { moveAnyApiFieldSlot } from 'json-rest-api'

await moveAnyApiFieldSlot(knex, { tenant: 'default', resource: 'contacts', field: 'phone', indexed: true })
```

In one transaction it moves the field's values into the first free slot of the
other kind (one `UPDATE` over the resource's records), clears the old slot,
updates the field's stored configuration and the unique keys that read it, and
bumps the resource's schema version. `indexed: false` moves it back. A field
already in a slot of that kind is left alone, so a migration can run it again.
It refuses with a `RestApiValidationError` (rule `slot_move`), changing nothing,
when no slot of that kind is free (add slots with `ensureAnyApiSchema` first),
when a stored value is longer than an indexed string slot holds, and for a
relationship field. A write in flight finishes first: the move waits on the
resource's configuration row, which every write locks.

The move then holds that row until it commits, so every write to the resource
waits for the whole move, which takes time in proportion to the resource's
records (one index entry added and one value cleared per record, and its unique
keys recomputed); writes to other resources are not held up. On a 2-CPU test
machine a move over 100,000 records took about 30 s on PostgreSQL and on
MariaDB, and a write to the resource waited for all of it.

A server whose cached definition predates the move cannot write the old slot:
its write names the old schema version, the trigger refuses it, and the library
repeats it against the reloaded definition, in the new slot (see
[AnyAPI across several servers](#anyapi-across-several-servers)). Until it
reloads, though, it reads the old slot, which the move emptied. **Stop every
server of an earlier release that writes the resource before the move**: its
writes name no version and still go to the old slot, where they are lost. Then
run the migration with the move, and start servers whose declaration has the
new `indexed` setting.

To move a field on a big resource without holding its writes, pass
`{ online: true }`:

```js
await moveAnyApiFieldSlot(knex, { tenant: 'default', resource: 'contacts', field: 'phone', indexed: true }, {
  online: true,
  batchSize: 1000, // records per statement, the default
  onProgress: ({ phase, records }) => console.log(phase, records)
})
```

A short transaction first records the move in the resource's stored
definition, which reserves the target slot, and bumps the schema version: from
then on every write of the field, a refused and repeated one included, fills
both slots. The values are then copied `batchSize` records a statement, each
committed alone, so writes go on between them (`onProgress` phase `copy`, with
the records copied so far). A second short transaction points the field at the
new slot and bumps the version again; under the resource's lock it first copies
again any record whose two slots differ (phase `verify`, normally 0), a read of
every record of the resource that the resource's writes wait for. The old slot
is then cleared in batches (phase `clear`) and the reservation released. A move
that stops (a crash, or `onProgress` throwing) leaves the reservation and keeps
both slots in step; running the same call again finishes it, and until then any
other move of the resource is refused (`slot_move`, naming the field), as is the
same move without `online`. Servers of an earlier release still must be stopped:
their writes name no schema version and fill only the old slot. The online form
takes no `transaction`.

To copy a field into a new one instead, for example to change its type, use
`migrateField`:

```js
await api.resources.contacts.migrateField({
  from: 'phone',
  to: { name: 'phoneKey', type: 'string', nullable: true, indexed: true, search: true }
})
```

Belongs-to slots are always indexed by parent ID. A polymorphic relationship's
`idField` takes an indexed slot too, unless it declares `indexed` or no indexed
slot of its type is left after the fields that declare `indexed: true`; one
stored by an earlier release keeps its plain slot until `moveAnyApiFieldSlot`
moves it. `any_links` is indexed by each side's record ID and relationship
(record deletes use the same indexes), and `any_records` by
`(tenant_id, resource, id)` for pages of one resource in `id` order (on MySQL and
SQLite, a table an earlier release created serves those from its
`(tenant_id, resource)` index). So child lookups, reverse polymorphic linkage, includes and many-to-many
reads stay inside the parents' own rows.

`ensureAnyApiSchema` adds missing slot columns and indexes to existing tables too.
MySQL builds indexes in place and PostgreSQL concurrently, so writes continue; on
PostgreSQL one server builds at a time and the others start without waiting. A
PostgreSQL pool with a single connection, or a call inside a transaction (a
Knex migration runs in one unless it exports `config = { transaction: false }`),
builds without `CONCURRENTLY`, which blocks writes; SQLite builds under its
write lock. Either way the build reads the whole table, so for a large
`any_records` run `ensureAnyApiSchema` from a migration before deploying. An
interrupted concurrent build leaves an invalid index, which the next run rebuilds.
The same holds for the `(tenant_id, resource, logical_id)` unique index when a
table lacks it. Records can share a logical ID only while that index is missing,
so before building it `ensureAnyApiSchema` counts them and, if any do, refuses,
naming the first few `tenant_id`, `resource` and `logical_id` values; it changes
no record, since which one keeps the ID is the application's choice. On a 2-CPU
test machine, restoring it on 200,000 rows took about 1 s on PostgreSQL and 3 s
on MariaDB; a write meanwhile waited about 0.15 s and 1 s (the in-place build's
short metadata locks at its start and end).

### AnyAPI key columns

Every `any_records` index starts with `tenant_id` and `resource`, so tenant ids
and resource names are limited to 64 characters (counted as characters, not
bytes) on every database: a longer `tenantId` plugin option is refused at
start, and a longer resource name at registration, each with an error naming
the value and the limit. On MySQL and MariaDB new tables make both columns
VARCHAR(64), so an index over them and two VARCHAR(255) slots (2,552 bytes in
utf8mb4) fits InnoDB's 3,072-byte key; the positioning index over a belongs-to
or string group slot is one ([Positioning](31-positioning.md)). PostgreSQL and
SQLite keep their columns as they were.

A MySQL or MariaDB `any_records` created by an earlier release keeps
VARCHAR(255) columns and works as before, except that such an index does not
fit; `ensureAnyApiSchema` and starting a server leave it alone. To narrow it,
run `narrowAnyApiKeyColumns` from a migration:

```js
import { narrowAnyApiKeyColumns } from 'json-rest-api'

export async function up (knex) {
  await narrowAnyApiKeyColumns(knex)
}
```

It resolves `true` when it narrowed the columns and `false` when there was
nothing to do (already VARCHAR(64), or not MySQL or MariaDB), so it can run
again. While any row holds a longer tenant id or resource name it refuses,
naming the first five, and changes nothing; it alters the table in a strict
session, so no value is ever cut short. Pass the Knex instance, not a
transaction: MySQL commits DDL on its own. MySQL copies the table to narrow a
column, and writes to every resource wait until it finishes, which takes time in
proportion to `any_records`: on a big table run it in a maintenance window.

### AnyAPI unique fields

A stored field declared `unique` refuses a value another live record of the same
tenant's resource already holds. `unique: true` compares the whole resource; the
object form narrows it:

```js
await api.addResource('contacts', {
  schema: {
    obsolete_at: { type: 'dateTime', nullable: true },
    email: { type: 'email', unique: { ignoreCase: true, liveWhenNull: 'obsolete_at' } }
  }
})

await api.addResource('labels', {
  schema: {
    whose: { type: 'string', required: true },
    name: { type: 'string', unique: { scope: ['whose'] } }
  }
})
```

- `scope` lists up to 3 other stored scalar fields (such as the owner); the value
  must be unique only among records sharing them. A null scope value is a scope of
  its own.
- `ignoreCase` (text fields only) compares through `LOWER`. PostgreSQL folds
  through the builtin `pg_c_utf8` collation (PostgreSQL 17+), else ICU's
  `und-x-icu`, whatever the database's locale; a server with neither uses plain
  `lower()`, which follows the database's `LC_CTYPE` and in a `C`-locale database
  folds A-Z only. MySQL and MariaDB fold by the string slots' character set
  (utf8mb4 folds every letter). SQLite folds ASCII letters only, so there "Crème"
  and "CRÈME" differ. When an upgrade gives PostgreSQL a different fold,
  `ensureAnyApiSchema` recomputes the keys of case-insensitive fields, reading
  those resources' rows once; if two live records now share a value it fails with
  `RestApiUniqueViolationError` naming it and changes nothing.
- `liveWhenNull` names another stored field; while it is set (here, a put-away
  timestamp) the record's value is free for others. Clearing it again fails if
  another record took the value meanwhile.

Empty strings and nulls never count. Numbers and dates compare as stored. String,
number, integer, date, dateTime and belongsTo fields can be unique (a unique
belongsTo field makes the link one-to-one, as a `hasOne` on the parent expects);
JSON, boolean, polymorphic, computed and virtual fields, and fields with a getter
or `storage.serialize`, cannot. A resource has at most 5 unique fields. A
`unique: true` an AnyAPI resource declared before this release, which stored
nothing, is enforced from the next start: if two live records already share the
value, the resource refuses to register, naming it. Table (Knex) storage keeps
`unique: true` as a one-column unique index and refuses the object form; declare
`indexes: [{ columns: [...], unique: true }]` there instead.

`any_records` holds the keys in `unique_key_1` to `unique_key_5`, each with a
unique index on `(tenant_id, resource, unique_key_N)`. The `any_unique_keys` table
maps each unique field to its key, and a trigger (a PostgreSQL function, MySQL and
MariaDB `BEFORE` triggers, SQLite `AFTER` triggers) computes the keys from the row,
so a server holding an out-of-date definition still writes them. The trigger takes
a shared lock on the resource's `any_resource_configs` row, so a schema change
waits for writes in flight. `ensureAnyApiSchema` adds the columns, indexes, table
and triggers to existing tables. With binary logging on, MySQL may need
`log_bin_trust_function_creators` or the `TRIGGER` privilege to create triggers.
Registration expects the default READ COMMITTED isolation.

Registration, `addKnexFields`, `migrateField` and field retirement keep the
mapping in sync. Making a populated field unique, or changing its options,
recomputes its keys in the same transaction; if two live records share a value
it fails with `RestApiUniqueViolationError` naming the field and the smallest shared value,
and changes nothing. Clear the duplicates and register again. Writes to that
resource wait while its keys are recomputed, so on a large resource make the
change in a deploy step. Removing `unique`, or retiring the field, frees its key.

Every write method (`post`, `put`, `patch`, `postMany`, `patchMany`,
`patchWhereIds`, `patchWhere`, ...) refuses a clash with
`RestApiUniqueViolationError`, wrapped in a `RestApiWriteError` that copies its
`code`, `subtype` and `details`. It is never retried:

```js
try {
  await api.resources.contacts.patch({ id: '7', data: { email: 'Ann@Example.com' } })
} catch (error) {
  error.code    // 'REST_API_UNIQUE_VIOLATION'
  error.subtype // 'conflict'
  error.details // { resourceType: 'contacts', resourceId: '7', field: 'email', value: 'Ann@Example.com', path: 'data.attributes.email' }
}
```

`value` is the value the write gave the field: for a many-row write, only when
exactly one row names the field; for a write that does not name it, such as
clearing `obsolete_at`, the stored value; otherwise null. `path` is where the
field is in the request: in a many-row write, only when exactly one row names
the field, as `data.<index>.attributes.email`, with that row as `index`; a
belongs-to field's is its linkage, `data.relationships.<relationship>.data`.
HTTP connectors answer 409, pointing at `path`:

```json
{
  "errors": [{
    "status": "409",
    "code": "REST_API_UNIQUE_VIOLATION",
    "title": "Already Used",
    "detail": "'email' of contacts already holds this value in another record",
    "source": { "pointer": "/data/attributes/email" }
  }]
}
```

On MySQL and MariaDB, `postMany` with `onConflict` on a resource with unique
fields is refused with `RestApiBulkWriteUnsupportedError`, because an upsert
there acts on every unique index.

## Live Table Snapshots

Use `introspectKnexTableSnapshot()` to inspect the physical table shape:

```js
const snapshot = await api.resources.memberships.introspectKnexTableSnapshot()
```

Returned shape:

```js
{
  dialect: 'sqlite',
  schemaName: 'main',
  tableName: 'memberships',
  tableCollation: '',
  idColumn: 'id',
  primaryKeyColumns: ['id'],
  hasWorkspaceIdColumn: true,
  hasUserIdColumn: true,
  columns: [...],
  indexes: [...],
  foreignKeys: [...],
  checkConstraints: [...]
}
```

Column entries are normalized and include information such as:

- physical column name
- logical key
- type kind
- nullability
- default value
- precision / scale / datetime precision
- enum values
- set values

Current live introspection support:

- SQLite
- PostgreSQL via `pg` (verified on PostgreSQL 16 and 18)
- MariaDB via `mysql2` (verified on MariaDB 11.4)
- MySQL via `mysql2` (runs in CI on MySQL 8; not proven yet, no MySQL server in the test environment)

MariaDB reports column defaults as SQL (a quoted literal, the word `NULL` for no
default) and stores a `json` column as `longtext` with a `json_valid` column
check; the snapshot reads both as MySQL's forms, so the JSON check is part of
the column type and not a check constraint of its own.

PostgreSQL inspection reads the current schema's
[columns](https://www.postgresql.org/docs/16/infoschema-columns.html),
[indexes](https://www.postgresql.org/docs/16/catalog-pg-index.html) and
[constraints](https://www.postgresql.org/docs/16/catalog-pg-constraint.html).
It recognizes serial/identity allocation, mapped integer/string IDs, native temporal
precision, JSON/binary types and Knex's inline enum checks. Table and schema
names are bound in catalog queries.

A snapshot of a table that does not exist yet is refused with `Table "<name>"
does not exist`, naming `createKnexTable()` and `generateKnexMigration()`; diff
a resource only once its table is created. On PostgreSQL a schema-qualified
`tableName` (`app.memberships`) is snapshotted and diffed in that schema, never
the current one. MySQL, MariaDB and SQLite snapshots read the current schema
only, so there a schema-qualified `tableName` is refused; change such a table
with a hand-written migration. Each refusal of what a snapshot cannot represent
names the table and that same way forward.

The snapshot requires a single, non-null integer or string primary key.
Database allocation/default is optional: application-supplied IDs are supported,
and the snapshot still records the actual `autoIncrement` and default metadata.
PostgreSQL partial/expression indexes, included
index columns, nondefault null uniqueness, invalid indexes, exclusion constraints
and foreign keys into another schema are rejected when they cannot be represented
by this snapshot. Do not interpret that limited snapshot model as a database
limitation. Broader schema capabilities remain under verification.

## Create Migrations

Use `generateKnexMigration()` to emit a Knex migration string from the resource definition:

```js
const migration = await api.resources.memberships.generateKnexMigration()
console.log(migration)
```

This generates `exports.up` and `exports.down` for full table creation/drop.
The generated source is CommonJS: save it with a `.cjs` extension in an ESM
application, and configure Knex's migration loader to include that extension.
Review the generated migration before running it; generation does not execute DDL.

Static defaults retain their value, including empty/quoted/padded strings,
booleans, SQL null and BigInt literals. A function-valued `defaultTo` belongs to
runtime validation: table creation and migration generation do not call it or
freeze its result as a database default.

A `number` field gets a double-precision column (`double` on MySQL and
MariaDB, `double precision` on PostgreSQL, `float` on SQLite), which holds any
JavaScript number; one that declares both `precision` and `scale` gets
`decimal(precision, scale)`.

New dateTime/time columns default to precision 6 unless `temporalPrecision` is
declared. The time declaration explicitly includes its precision because the
Knex PostgreSQL time builder does not apply the precision argument. SQLite's
Knex decimal columns are stored as `float`; native decimal precision/scale
metadata is not available there.

It includes the same table metadata as `createKnexTable()`:

- mapped columns
- mapped id column
- indexes
- foreign keys
- check constraints
- enum columns
- supported MySQL-specific set columns

## Diff Migrations

Use `generateKnexMigrationDiff()` to draft a migration by comparing one resource's
desired schema against its live table snapshot. Review the plan, warnings and
generated code before placing the file in your application's Knex migrations:

```js
const diff = await api.resources.memberships.generateKnexMigrationDiff()
```

Returned shape:

```js
{
  migration,
  warnings,
  plan
}
```

`plan` is normalized into:

- `addColumns`
- `alterColumns`
- `dropColumns`
- `addIndexes`
- `dropIndexes`
- `addForeignKeys`
- `dropForeignKeys`
- `addCheckConstraints`
- `dropCheckConstraints` (PostgreSQL inline-enum replacements)

The generated migration is intentionally additive-first:

- create missing columns
- alter columns when supported
- recreate changed indexes when needed
- add missing foreign keys, or drop and recreate a changed named foreign key
- add supported check constraints

A named check whose declared clause is unchanged produces no warning, even
though the database stores it rewritten (PostgreSQL adds `::text` casts,
MySQL and MariaDB escape a quote inside a literal as `\'`); a check whose clause
did change is warned about and left for a reviewed migration.

Columns, indexes and foreign keys omitted from the resource schema are preserved
by default, with warnings. A resource may describe only part of an application's
database contract. To remove omitted metadata deliberately, pass explicit booleans:

```js
const diff = await api.resources.memberships.generateKnexMigrationDiff({
  options: {
    allowDropColumns: true,
    allowDropIndexes: true,
    allowDropForeignKeys: true
  }
})
```

The method takes only `options`, which takes `allowDropColumns`,
`allowDropIndexes`, `allowDropForeignKeys`, `widenFloatColumns`, `online`,
`lockTimeout`, `autoIncrement` and `timestamps`: a flag passed beside `options`, or a
misspelled one, is refused with a `TypeError` naming it, rather than left at
its default.

A resource declared with `timestamps: true` diffs with the `created_at` and
`updated_at` columns `createKnexTable()` adds: they are neither reported as
undeclared nor dropped. The lower-level `generateKnexMigrationDiff(tableName,
snapshot, schema, options)` takes the same `timestamps` option. When one of them
is missing, the diff warns instead of adding a not-null column to existing rows.
Give that function the resource's `relationships` beside its `structure`: the
lookup index on a polymorphic relationship's `(type, id)` pair comes from them.
Without them the diff does not know that index, and with `allowDropIndexes: true`
it drops the one `createKnexTable()` built. The resource method passes them.

Enable only the removals you have reviewed. These flags cover every omitted item
of that kind in this table, so review each planned removal. A changed definition
under an existing index or foreign-key name is an explicit replacement and adds
a warning without needing a drop flag. Dropping a column while retaining its
index or foreign key rejects generation; remove that dependency explicitly too.
Necessary MySQL indexes supporting declared foreign keys remain preserved.

New not-null columns without a static non-null database default produce a
backfill warning, even when an application hook or function default would supply
values for future writes. Bigint-to-integer changes on native databases warn
about overflow. Generation does not inspect existing row values to prove either
change will succeed.

### Locks and existing rows

Every step that checks the rows already in the table, or makes writers wait
while it works, adds a warning naming it:

- **Unique indexes and foreign keys:** each new one is checked against the
  existing rows. The generated migration first counts the values more than one
  row holds (grouped by the index's columns) and the rows whose key has no
  parent row. If there are any, it refuses before changing anything, naming
  each constraint and its count, for example: `Existing rows of 'memberships'
  break constraints this migration adds; correct them and run it again: unique
  index 'uq_memberships_workspace_user': 2 values of (workspace_id, user_id)
  held by more than one row`. A constraint over columns the same migration
  adds is not counted first; the database refuses it.
- **PostgreSQL:** `CREATE INDEX` makes writes wait for the whole build, and an
  added unique index or check makes reads and writes wait while it reads the
  table. An added foreign key makes writes to both tables wait while it is
  checked. Setting NOT NULL reads every row, and a type change may rewrite the
  table. A change of default only sets the default and reads no rows.
- **MySQL and MariaDB:** secondary and unique indexes are built in place while
  writes continue. Adding a foreign key or a check copies the table while
  writes wait, and so may a MODIFY that changes a type or nullability.

On PostgreSQL, `online: true` writes the online forms instead:

```js
const diff = await api.resources.memberships.generateKnexMigrationDiff({
  options: { online: true }
})
```

The migration exports `config = { transaction: false }`, because
`CREATE INDEX CONCURRENTLY` cannot run in a transaction. Its steps:

1. Drops, column changes and checks added `NOT VALID` run in one short
   transaction.
2. Each index is built concurrently. An interrupted build leaves an invalid
   index, which running the migration again drops and builds again.
3. Each unique index is then attached as the unique constraint `createKnexTable`
   would have made.
4. Each foreign key is added `NOT VALID`, then every new foreign key and check is
   validated while writes continue.

If validation finds a row that breaks the constraint, the migration stops with
the constraint in place but not validated: correct the rows and run it again.
Each step of the rerun first checks whether the first run already did it, so it
finishes what that run began.
`online: true` cannot replace an index or foreign key under the same name, and
refuses such a plan: declare the new definition under a new name and drop the old
one later. On other dialects it changes nothing and says so.

#### Bounding the wait for a lock

A schema change that waits for a lock another transaction holds makes every
writer that comes after it wait too. `lockTimeout` (milliseconds, a positive
whole number; there is none by default) makes such a statement fail instead,
with the driver's lock timeout error (`55P03` on PostgreSQL,
`ER_LOCK_WAIT_TIMEOUT` on MySQL and MariaDB), so the migration can be run again
at a quieter moment:

```js
await api.resources.memberships.alterKnexFields({
  fields: { role: { type: 'string', defaultTo: 'member' } },
  options: { lockTimeout: 2000 }
})
const diff = await api.resources.memberships.generateKnexMigrationDiff({
  options: { lockTimeout: 2000 }
})
```

`alterKnexFields` and the migration the diff writes set the session's own
setting for their statements and put it back afterwards, a caller's transaction
included: PostgreSQL's `lock_timeout` (local to the transaction), MySQL's and
MariaDB's `lock_wait_timeout` (whole seconds, rounded up) and SQLite's
`busy_timeout`. Run outside a transaction, the PostgreSQL and MySQL migration
runs itself in one, which keeps its statements on one connection. With
`online: true` the short transaction and each foreign key added `NOT VALID` or
unique constraint attached to its index are bounded, each in a transaction of its
own; concurrent builds and validations never make writers wait and are not. The
lower-level `generateKnexMigrationDiff` needs the target dialect (`dialect`, or a
snapshot naming it) for `lockTimeout`.

Tables made by versions before number fields became doubles keep a
single-precision column: `float(8,2)` on MySQL and MariaDB, `real` on PostgreSQL.
The diff warns about each one, and alters it to double precision only with
`widenFloatColumns: true`, or on MySQL and MariaDB when another change to the
column restates it with MODIFY, which copies the table (both warned). Existing values keep their single-precision value, so
`1.1` then reads `1.100000023841858`.

The diff compares effective storage declarations, including the default string
length and temporal precision. Native integer/float/binary metadata does not
produce an alteration merely because it reports implicit size information.
Boolean and decimal defaults compare by value; textual defaults retain their
contents. Equivalent check formatting does not propose a duplicate constraint,
and comparison preserves string-literal case.

PostgreSQL enum changes alter the text column and replace its inline check in
separate statements. `plan.dropCheckConstraints` makes those removals visible.
Use the normal transactional Knex migration execution: if existing values violate
the new enum, PostgreSQL can roll back the check removal and column change.
MySQL uses native enum alteration; its rejected narrowing case preserves the
old values and definition, but this does not promise transactional MySQL DDL.

Changing only native datetime/time precision now produces an executable
alteration. Reducing precision adds a data-loss warning. Tests execute increasing
precision and additive changes with existing rows, verify preserved values, then
require an empty second diff. MySQL non-unique indexes needed by retained foreign
keys are kept even when they were created implicitly by the database.

Enum values and static text/JSON/array defaults preserve apostrophes, backslashes
and question marks on the tested drivers. PostgreSQL literals avoid Knex's
parameter-marker rewriting, and MySQL introspection decodes generated JSON
defaults and escaped enum values without proposing another alteration. Quoted
constraint identifiers preserve case and spaces; changing `role` does not remove
a check on PostgreSQL's distinct `Role` column.

Direct table helpers require `schema` to contain `structure: fields`, including
add/alter helpers. Keep table metadata beside `structure`; bare field maps reject
before SQL. A `json-rest-schema` instance already provides `structure`. Public
resource calls retain `addKnexFields({ fields })` and `alterKnexFields({ fields })`.
See [the migration example](33-migrating-to-v2.md#table-helper-schemas-use-an-explicit-structure-wrapper).

Standalone `generateKnexMigration(tableName, schema, options)` calls must supply
`options.dialect` when enum/default values need dialect-specific escaping. The
resource-level generator already obtains it from the configured Knex client.

When a MySQL migration replaces or removes a supporting index, its plan includes
dropping the dependent foreign key first and restoring it after the new indexes
exist. This also allows removing an unwanted unique index while retaining
referential integrity. MySQL may create a replacement non-unique supporting
index. Composite keys retain their declared column order and referential actions.
These migrations use multiple DDL statements: pause application writes during
execution, and account for MySQL's implicit commits when planning recovery.
An index whose definition changes under the same name is dropped and added in
one `ALTER TABLE` statement on MySQL and MariaDB, so no row lands while neither
exists. The exception is an index whose old columns the migration drops.

## Important Limits

This is a schema-vs-live-table diff, not a migration-history engine.

It answers:

- what the table looks like now
- what the resource says it should look like
- what Knex migration changes it can propose for review

It does not answer:

- what changed since a previous migration file
- how to reconstruct migration history
- whether the proposed change is safe for all existing data and application code
- how to synchronize an entire database from a resource schema

Other important limits:

- destructive changes are surfaced as warnings
- omitted columns, indexes and foreign keys are preserved unless their respective
  drop option is explicitly enabled
- partial and expression indexes cannot be represented by the simple SQLite or
  PostgreSQL snapshot and reject introspection instead of producing a false match
- SQLite descending or non-binary-collation indexes, and MySQL expression,
  prefix or descending indexes, also reject full snapshots
- generated columns reject full table snapshots on SQLite, MySQL and PostgreSQL;
  the narrower reader used by direct field alterations remains separate
- SQLite check-constraint add/drop/alter support is warning-only
- changing/removing an existing named check is warning-only on all dialects;
  PostgreSQL inline-enum replacements are handled separately
- changing the allowed enum values on SQLite is warning-only: its native ALTER
  cannot replace the check, and Knex's column rebuild retains the old check.
  Supply a reviewed table-rebuild migration for that change. The generated diff
  leaves the existing enum column unchanged and reports why; it does not claim
  that the new values became valid. Changing only an enum default is supported
- `setValues` diffing is only emitted for MySQL-compatible targets
- diff migrations do not auto-generate a destructive `down`

Passing the real-table suite does not verify every alteration: arbitrary SQL
default expressions, complex dependencies from other tables, native PostgreSQL
enum types and manual SQLite enum rebuilds remain outside its verified surface. Review the
generated SQL and warnings for the actual database. See
[contributing](../contributing.md#real-databases-and-redis) for native test commands.

PostgreSQL index sort direction, operator classes and collation details are not
fully represented by this snapshot. Inspect those definitions separately before
replacing an index; a successful snapshot is not a complete dependency or SQL
feature audit.

## When to Use Which Helper

- `createKnexTable()`
  - bootstrap a table directly from the resource

- `addKnexFields()` / `alterKnexFields()`
  - small column-only local changes

- `introspectKnexTableSnapshot()`
  - inspect the real physical table

- `generateKnexMigration()`
  - emit a full create migration from the current resource definition

- `generateKnexMigrationDiff()`
  - emit an additive migration against the live table
