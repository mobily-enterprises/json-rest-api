---
title: "Backend capabilities and limits"
chapter: 30
chapter_label: "30"
---

# 30. Backend capabilities and limits

This reference describes the v3 storage contracts. Follow the migration guides
([to v2](33-migrating-to-v2.md), [to v3](35-migrating-to-v3.md)) before
upgrading an application.
Node 24 or later is required; verification runs on Node 24 only.

## Database and storage choices

| Combination | Verification and limits |
| --- | --- |
| SQLite through `better-sqlite3` | Verified with the SQLite that the locked `better-sqlite3` bundles (3.53.4 in 13.0.3). Ordering helpers require SQLite 3.30 or later. Concurrent writers can fail with busy/snapshot conflicts; the library does not make SQLite a multi-writer database. |
| PostgreSQL through `pg` | Verified by `npm run test:databases:proven` on PostgreSQL 18 and in CI on PostgreSQL 16. Native precision, constraints, transaction visibility and failure paths have dedicated checks. |
| MariaDB through `mysql2` | Verified by `npm run test:databases:proven` on MariaDB 11.4. DDL can implicitly commit and is not treated as an atomic rollbackable migration. |
| MySQL through `mysql2` | Supported in code and run by a CI job on MySQL 8, but not proven yet: the test environment has no MySQL server. It shares MariaDB's code paths except the `insertId` read-back below. DDL can implicitly commit. |
| MSSQL, Oracle and other Knex clients | Unverified, including dialects with branches in capability helpers. Those branches are not a support guarantee. |
| Knex's `postgres` and `sqlite` aliases, or a client given as a class | Refused when the storage plugin is installed: name the client `pg` or `sqlite3` (the library tells databases apart by the client name). |

The library does not ship a generic remote-service or NoSQL CRUD backend. See
[custom data sources](14-custom-resource-methods.md) for the distinction between
custom service methods and a complete storage integration.

The SQL matrix exercises ordinary resource tables and canonical AnyAPI storage.
Canonical storage uses shared tables with tenant/resource predicates and opaque
logical IDs; those IDs sort lexically. Ordinary numeric IDs sort numerically.
Neither storage choice changes the database's transaction or collation behavior.
Dedicated collation tests cover selected cases, not arbitrary database collations.
Other server versions and Windows remain unverified.

A resource with `versionField` needs a Knex client whose revision tokens the
library compares byte for byte: `pg`, `mysql2` or `better-sqlite3` (or the names
`postgresql`, `mysql`, `sqlite3`). On any other client it is refused when the
resource is added, naming the client, since every `expectedVersion` write would
fail.

Per-parent include limits require window-function capability. Capability detection
does not establish support for every query on an otherwise unverified dialect.
See [contributing](../contributing.md#real-databases-and-redis) for native
database verification commands. A passing SQLite suite is not native PostgreSQL/MySQL
evidence, even when launched with a different storage-mode environment variable.

## Column values

Only `object` and `array` fields store a structure, as JSON. Every other stored
field takes a single value: a string, number, boolean, bigint, `Date`, `Buffer`
or `Uint8Array`, or null. A write, filter or cursor that gives such a field an
object or array, which a `none` or `blob` field accepts from JSON, fails with
`RestApiValidationError` (rule `single_value`) naming the field, before any SQL
runs. MySQL drivers that format queries on the client (mysql2 before 3.17, and
mysql) would otherwise expand a plain object into `column = value` pairs, so a
value for one column could set others. Declare structured fields as `object` or
`array`, or convert the value with a synchronous `storage.serialize` function,
whose result is stored as it is.

## Temporal values

Public date/dateTime inputs are strings; time inputs remain strings too. Built-in
dateTime writes pass through JavaScript Date and support millisecond precision.
They reject nonzero submillisecond digits. Declaring precision 6 does not enable
microsecond writes through that conversion. Database string reads can retain
microseconds; library PostgreSQL/MySQL queries request temporal strings to avoid
loss through driver Date conversion. Caller-owned raw queries retain their own
driver parsing behavior.

Native PostgreSQL/MySQL time/dateTime columns accept declared precision 0–6.
A `time` value with more than 6 fractional digits is refused there
(`storage_precision`); SQLite and AnyAPI storage keep temporal values as text and
store it as given. Keep `time` values to 6 digits when a resource may change storage.
New columns default to precision 6; existing columns require a reviewed migration.
MySQL native DATE/DATETIME writes reject years below 1000. Custom text mappings
and synchronous serializers can support different storage representations, but
must satisfy the chosen column, driver and read-normalization contracts.
See [temporal migration details](33-migrating-to-v2.md#temporal-values-and-storage-serializers)
for calendar ranges, UTC normalization, time formatting and old canonical slots.

## Schema changes

Generated diffs describe the declared schema versus the live table; they are not
a migration-history engine. Review warnings and generated SQL. Unsupported
changes can be omitted with warnings, and destructive `down` migrations are not
generated automatically. SQLite check/enum changes can require a reviewed table
rebuild. Native SET fields require an explicit MySQL target.

AnyAPI field additions persist slot metadata and their definitions;
`alterKnexFields` is unsupported. Registration keeps stored fields in their slots
and keeps the mapping of populated fields a declaration omits; changing a populated
field's storage type needs an explicit data migration. Servers sharing a database
see each other's additions after a reload, notification or schema check, and slot
limits follow the columns the database has. Plain slots have no indexes; fields
declared `indexed: true` take [indexed slots](21-schema-and-migrations.md#anyapi-indexed-fields),
and belongs-to slots are always indexed. Old canonical temporal storage needs
the documented data migration, not just a package update. See
[table helpers and migration limits](21-schema-and-migrations.md#anyapi-across-several-servers).

## Many-row writes, locks and aggregates

[Many-row writes](27-many-row-writes.md) work on both storages; on AnyAPI their
upserts take only the id as key ([AnyAPI storage](27-many-row-writes.md#anyapi-storage)).
Row locks, claims and `lockVersionField` ([chapter 34](34-scoped-reads-and-locks.md))
need table storage (`RestApiKnexPlugin`). On AnyAPI storage a lock or claim is
refused with `RestApiBulkWriteUnsupportedError` when it is called, and a
`lockVersionField` already when the resource is added (`addResource` throws,
naming the resource and saying it needs table storage). `queryAll`, `aggregate` without date
buckets, shared rows and system contexts work on both storages; so does
`scopedQuery`, though on AnyAPI it reads canonical rows whose fields live in
storage slots.

| | PostgreSQL | MySQL 8 / MariaDB | SQLite |
| --- | --- | --- | --- |
| Ids of inserted rows | `RETURNING` | `RETURNING` on MariaDB 10.5+; on MySQL the first `insertId` and `auto_increment_increment`, read back and verified (`RestApiBulkInsertIdsError` on a mismatch) | `RETURNING` |
| Upsert | `ON CONFLICT` | `ON DUPLICATE KEY UPDATE`; a conflict on another unique index fails the batch; on AnyAPI refused for a resource with a `unique` field | `ON CONFLICT` |
| `lockByIds` | `FOR UPDATE` | `FOR UPDATE` | write lock, then a scoped read |
| `lockWhere` | `FOR UPDATE`, read again until no new row appears (or `limit` rows are held) | `FOR UPDATE`; with `sort` or `limit`, on an index that reads in that order | write lock, then a scoped read |
| A locking read's long IN list | as given | on MariaDB an OR of lists below `in_predicate_conversion_threshold` (999 values at its default; `dbInfo.inPredicateConversionThreshold`), so it stays ranges on the key; on MySQL as given | as given |
| `claim` | `FOR UPDATE SKIP LOCKED` | candidates first, then `SKIP LOCKED` windows by primary key (MySQL 8.0.1+, MariaDB 10.6+) | write lock, then a scoped read |
| Date buckets | named zones and offsets; dateTime columns must be `timestamptz`, as `createKnexTable` creates them | offsets; named zones need loaded time zone tables | offsets only; dates stored as epoch milliseconds or ISO text |

Rows per statement are capped by `chunkSize` (default 500) and by the
database's bound-parameter limit, so statement counts grow with the number of
chunks, not rows. The 3.0 features are verified on SQLite (`better-sqlite3`
13), PostgreSQL 18 and MariaDB 11.4. No MySQL server was available for 3.0;
its `insertId` path was exercised against MariaDB, and the other MySQL paths
share MariaDB's code.

## Transaction ownership and failures

Use `api.transaction` to group library writes and raw SQL. Its callback receives
a real Knex transaction, but the library owns completion and deferred hooks.
Pass that handle to each participating operation and await each call. Unmanaged
raw Knex transactions and child savepoints are rejected by library write methods.
Raw transactions remain usable for direct SQL, low-level helpers and read-only
API calls; each low-level schema/registry helper retains its documented contract.

A rejected write can already be committed. Inspect the recorded transaction
outcome; an unknown outcome requires reconciliation rather than blind replay or
upload deletion. The library does not automatically retry conflicts. See
[transactions and errors](33-migrating-to-v2.md#transactions-and-errors) for ownership,
completion-hook behavior and migration examples.

## Files, notifications and known gaps

`LocalStorage` writes real files. Remote storage uses application-provided
adapters implementing `upload` and `delete`. File cleanup is best effort; failures remain in
diagnostic context for reconciliation. See [file storage and cleanup](26-file-uploads.md).

Socket.IO has real WebSocket/polling and Redis integration checks. These are
resource invalidations, not a durable event log or exactly-once delivery system;
see the [Socket.IO contract](28-socketio.md).

[Positioning](31-positioning.md) uses transaction-owned coordinator rows and has
separate-connection insertion/move/rollback coverage on PostgreSQL and MariaDB
(and MySQL in CI) in both storage modes. Writes to one positioned resource are serialized. SQLite
busy conflicts and stale PostgreSQL snapshots can still require an application
retry; column collation and offline imports remain application responsibilities.
