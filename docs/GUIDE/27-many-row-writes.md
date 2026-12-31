---
title: "Many-row writes"
chapter: 27
chapter_label: "27"
---

# 27. Many-row writes

Every resource, on table or AnyAPI storage, has six methods that write many rows at once:

| Method | Writes |
| --- | --- |
| `postMany({ data })` | one new record per entry |
| `patchMany({ data: [{ id, ... }] })` | each entry's own changes to the record with that id |
| `patchWhereIds({ ids, data })` | the same changes to every listed record |
| `patchWhere({ filters, data })` | the same changes to every record the filters select (or `all: true`) |
| `deleteMany({ ids })` | the listed records |
| `deleteWhere({ filters })` | every record the filters select (or `all: true`) |

Each call is all-or-nothing. It first asks `checkPermissions` once, with
`stage: 'request'` and `method` `'post'`, `'patch'` or `'delete'`, before it
checks any option, row, id or filter, opens a transaction, or reads or locks a
stored record: a caller refused there learns nothing about the batch or the
stored records. Every row then still goes through validation,
ownership stamping (autofilter), setters, relationship checks and
`checkPermissions`, but in memory; the database then sees one statement per
chunk of rows, not one per row. A batch of 10 rows and a batch of 200 run the
same number of statements. Use these methods for imports, mass updates and
jobs; use the single-record methods when each write needs its own hooks.

## Runnable example

Insert the following four JavaScript blocks into the
[starting script](03-running-example.md), after installing table storage and
before declaring other resources, on a fresh database. Many-row writes work on
table storage (`RestApiKnexPlugin`) and on AnyAPI storage, with the
[AnyAPI differences](#anyapi-storage) below.

```javascript
await api.addResource('books', {
  schema: {
    title: { type: 'string', required: true, search: true },
    isbn: { type: 'string', required: true },
    stock: { type: 'integer', defaultTo: 0 }
  },
  indexes: [{ columns: ['isbn'], unique: true }]
})
await api.resources.books.createKnexTable()
```

```javascript
const created = await api.resources.books.postMany({
  data: [
    { title: 'Alpha', isbn: '111', stock: 3 },
    { title: 'Beta', isbn: '222', stock: 0 }
  ],
  format: 'plain',
  returning: 'full'
})
const restocked = await api.resources.books.postMany({
  data: [{ title: 'Alpha', isbn: '111', stock: 9 }, { title: 'Gamma', isbn: '333' }],
  onConflict: { keys: ['isbn'], action: 'merge', merge: ['stock'] },
  returning: 'minimal'
})
console.log(created.data, restocked.data)
```

Rows come back in input order, and `postMany`'s generated ids follow it
whatever fields each row carries (a field a row leaves out gets its column's
default). Many-row writes return nothing unless you ask:
`returning: 'minimal'` gives identifiers, `returning: 'full'` the records,
read back in the write's transaction (on MySQL and MariaDB a patch's with a
locking read, so a row whose stored values it repeated reads as stored, not as
the transaction's first snapshot saw it), and `returning: 'count'` only
`{ meta: { count } }`, the number of rows written, without reading any back.
The second call is an upsert: Alpha's ISBN already exists, so its stock
becomes 9, and Gamma is inserted.

```javascript
const [alpha, beta] = created.data
const updated = await api.resources.books.patchMany({
  data: [{ id: alpha.id, title: 'Alpha, 2nd edition' }, { id: beta.id, stock: 4 }],
  returning: 'minimal'
})
const emptied = await api.resources.books.patchWhere({
  filters: { title: 'Gamma' }, data: { stock: 0 }, returning: 'minimal'
})
console.log(updated.data, emptied.data)
```

`patchMany` takes one change set per id. `patchWhereIds` and `patchWhere` apply
one change set to many records. `filters` are the resource's search filters,
validated exactly as `query` validates them.

```javascript
let invalidRow
try {
  await api.resources.books.postMany({ data: [{ title: 'Delta', isbn: '444' }, { isbn: '555' }] })
} catch (error) { invalidRow = error.cause ?? error }
const deleted = await api.resources.books.deleteMany({ ids: [beta.id], returning: 'minimal' })
const remaining = await api.resources.books.query({ format: 'plain' })
console.log(invalidRow.details.index, deleted.data, remaining.data.map(book => book.title))
```

The second row has no title, so the batch writes nothing and the error names
the row: `details.index` is 1 and the field paths start with `data.1.`. Delta
is not stored. The delete removes Beta; Alpha, 2nd edition and Gamma remain.

## Input

`postMany` and `patchMany` take either plain records as `data: [...]` or
JSON:API resource objects as `document: { data: [...] }`, never both. The
`format` option selects only the output. `patchWhereIds` and `patchWhere` take
one record: `data: { ... }` or `document: { data: { type, attributes } }`.

```js
await api.resources.books.postMany({
  document: { data: [{ type: 'books', attributes: { title: 'Epsilon', isbn: '666' } }] }
})
```

Rows may set belongs-to relationships. The library checks and locks every
target the batch names with one statement per related type, however many rows
name them: a scoped read of the targets' ids that takes their shared lock (see
[relationship locks](13-hooks-and-lifecycle.md#relationship-and-many-row-composition)).
Rows that set
many-to-many or reverse (has-many) relationships are refused; change those
links with single writes or the relationship methods.

`patchMany`, `patchWhereIds` and `patchWhere` refuse:

- the id;
- autofilter (ownership) fields and the relationships that set them;
- the resource's `lockVersionField`, which every update advances by itself.

A row of a resource with a lock version may change no field at all: its UPDATE
then only advances the version, which tells other writers' `onlyIf` the
record has changed.

They accept a `knex.raw(...)` value for a stored, non-relationship field, so a
counter can move inside the statement:

```js
const knex = api.knex.instance
await api.resources.books.patchWhereIds({
  ids: ['1', '2'], data: { stock: knex.raw('?? + 1', ['stock']) }
})
```

A raw expression names stored columns. On AnyAPI storage those are the
field's slot, `api.knex.helpers.getStorageAdapter('books').translateColumn('stock')`.

Only a real Knex raw value counts. An object that merely carries an
`isRawInstance` flag, as JSON input can, is refused with a validation error, so
the HTTP routes never pass SQL through. Batch hooks find the fields that raw
values set in `context.rawFields`, and the file-field and positioning refusals
below apply to them as well.

Every row also goes through the resource's setters, and creates through
`defaultTo` values and autofilter stamping, as single writes do. Rows may omit
different fields. On SQLite, a field that some rows set and others omit is
written as NULL for the rows that omit it, so a column default that the schema
does not declare with `defaultTo` does not apply to them.

## Options

| Option | Methods | Default | Meaning |
| --- | --- | --- | --- |
| `returning` | all | `'none'` | `'minimal'` returns `{ data: [{ type, id }] }`; `'full'` (not for deletes) returns the records; `'count'` returns `{ meta: { count } }` |
| `format` | writes | resource default | Output format of `'full'` records |
| `queryParams` | writes | | `fields` and `include` of `'full'` records |
| `transaction` | all | | A transaction from `api.transaction` to join |
| `chunkSize` | all | 500 | Rows per statement, lowered further to the database's parameter limit |
| `missing` | `patchMany`, `patchWhereIds`, `deleteMany` | `'throw'` | `'skip'` ignores ids the caller cannot see |
| `onlyIf` | patches | | Compare-and-set: change only rows whose stored values equal these |
| `all` | `patchWhere`, `deleteWhere` | | `true` acts on every row the caller can see; needed when there are no `filters` |
| `limit` | `deleteWhere` | | The most rows the selection may hold; a larger one is refused before anything is deleted, below |
| `onConflict` | `postMany` | | Upsert, below |

Any other option is refused with `RestApiValidationError` (rule
`unknown_option`), naming the options the method takes, so a mistyped `onlyIf`
cannot drop its condition and write every row. An empty `data` or `ids` is
refused too (rule `required_array`): skip the call when there is nothing to
write. A `patchWhere` or `deleteWhere` whose selection matches no row refuses
its options, a resource it cannot write and the record it would write as it
would if rows matched.

Ids that do not exist or that the caller cannot see (another owner's rows,
rows a row policy hides) throw `RestApiRecordsNotFoundError` (subtype
`not_found`, HTTP 404) before anything is written. The error gives only a
count, so it does not reveal which ids exist. With `missing: 'skip'` they are
left out. A batch may not name the same id twice.

With `missing: 'skip'`, `patchMany`, `patchWhereIds` and `deleteMany` read
nothing first when the resource has no `checkPermissions` hook and no
`beforeDataCallPatchMany` or `beforeDataCallDeleteMany` hook (those need the
visible rows before the write), except on MySQL and MariaDB. The UPDATE or
DELETE carries the caller's scope, row policy included, as a subquery, and its
changed rows are the answer, returned with `RETURNING` on PostgreSQL and
SQLite. MySQL and MariaDB keep the visibility read for ids from the caller:
InnoDB would lock every listed row before checking the scope, rows the caller
cannot see included, and hold those locks until commit. After that read, a
statement of one row there runs the UPDATE with its ownership conditions and
`onlyIf`, and its row count is the answer. A longer statement locks the rows
that still match and then updates exactly those, and so does a one-row
statement on a connection that disables the drivers' default `FOUND_ROWS`
flag, where MySQL counts the rows an UPDATE changed rather than those it
matched.

`patchWhere` and `deleteWhere` are set operations. They read the ids of the
rows their selection finds, then write those rows with the caller's scope and
the filters inside every UPDATE or DELETE (on MySQL and MariaDB inside a locking
read of the rows, followed by the write of exactly those). A row that another
transaction deletes, moves out of the caller's scope or changes so that it no
longer matches in the meantime is left out. The result lists the rows actually
written, and the methods never throw `RestApiRecordsNotFoundError`; they take no
`missing` option.

One call is one transaction over its whole selection, which is its
all-or-nothing contract: it holds the row lock of every row it writes (on MySQL
and MariaDB also of every row its selection examines) and the undo of every
change until commit, and it keeps every selected id in memory. A call over a
large selection, such as `all: true` on a large table, therefore blocks other
writers of those rows for its whole run. No option splits it; to bound one,
page the ids yourself and write each page with `patchWhereIds` or `deleteMany`
in its own transaction, giving up the single outcome.

`deleteWhere` takes a `limit` that bounds what one call may hold. A selection
of more rows than `limit` is refused with `RestApiValidationError` (rule
`row_limit`, naming the limit) before any row is deleted, and to know it the
selection reads at most `limit + 1` ids, whatever the filters match. The
permission checks of the rows it read come first, so a caller refused one of
them gets that refusal, never the size of the selection. Within the
limit the call deletes as it would without one. A job that deletes on a schedule
can pass the largest batch it is willing to hold locked, and on a refusal
narrow its filters (an older cut-off, say) and try again:

```js
await api.resources.sessions.deleteWhere(
  { filters: { expiresBefore: cutoff }, limit: 5000, returning: 'count' },
  createSystemContext('expire sessions')
)
```

`limit` is not a page size: the call deletes every row of a selection within
it, or none.

On MySQL and MariaDB the selection itself is a locking read, in the write's
lock mode, as `UPDATE … WHERE` is there: a plain read would come from the
transaction's snapshot, which REPEATABLE READ fixes at the transaction's first
plain read, so inside a transaction that had already read it would miss rows
committed since. Like `UPDATE … WHERE`, it locks the rows it examines until
commit, so give the filters an index. PostgreSQL reads the selection plainly:
each statement reads what was committed when it began. With MariaDB's
`innodb_snapshot_isolation` on, a selection that meets a row changed since the
snapshot fails ("Record has changed since last read", errno 1020) instead;
retry the transaction.

The filters are checked on each row as it is once locked, so a selection write
is a compare-and-set on them: of two transactions whose filters matched the
same row, the one that waits for the other's lock finds the row the other
committed, and leaves it out if it no longer matches. PostgreSQL locks the rows
first, so the statement that writes them starts after the wait; MySQL and
MariaDB check the scope and the filters in the locking read itself, which
therefore also locks the rows it joins from other tables. With MariaDB's
`innodb_snapshot_isolation` on, the waiting transaction fails instead ("Record
has changed since last read", errno 1020); retry it. SQLite has one writer:
the second transaction fails rather than write over the first, or, if it starts after the first commits, finds the row the first
committed.

A filter on another table's field (a `searchSchema` field whose `actualField`
names another table) is read through a derived table. PostgreSQL reads it
again after the wait, so it too is a compare-and-set; InnoDB would read it from
the snapshot without locking it, so on MySQL and MariaDB `patchWhere` and
`deleteWhere` refuse filters whose scope joins a derived table (rule
`selection_cross_table`), whatever rows they match. Filter on the row's own
columns instead, for example on the link itself after locking its targets with
`lockByIds` on their resource. A custom `applyFilter` that reads another table
through its own subquery is not detected: MySQL and MariaDB read that subquery
from the snapshot too, so it is no compare-and-set there.

The UPDATE, DELETE and lock statements repeat the caller's ownership
(autofilter) conditions as plain column predicates. A row that another
transaction moves to a different owner between the visibility read and the
write is therefore neither written nor locked, and counts as missing:
`missing: 'throw'` rolls the batch back, `'skip'` leaves the row out of the
result, and with `onlyIf` it is reported unchanged. Single `patch`, `put` and
`delete`, on table and AnyAPI storage, do the same with their one scoped read:
the UPDATE or DELETE carries the owner that read found, and a row that has gone
or moved to another owner since answers `not_found`. The statement's own row
count tells. A DELETE counts the rows it removed, and an UPDATE the rows it
matched on PostgreSQL, SQLite and default MySQL connections. On a MySQL or
MariaDB connection without `FOUND_ROWS`, an UPDATE that changes nothing counts
zero, so a zero count there is checked again with a locking read of the row.
Under READ COMMITTED that re-check leaves a window: a row deleted and created
again with the same id and owner between the UPDATE and the re-check passes
it, and the write is reported done although nothing was written. REPEATABLE
READ, InnoDB's default, closes it: the UPDATE's gap lock holds the new row off
until commit. A proxy that does not pass the `FOUND_ROWS` flag on to its
backend connections makes a no-op `patch` of a resource without a lock version
answer `not_found`.

Row policies are checked by the visibility read only, for single and
many-row writes alike: a row that another transaction moves out of the policy
(for example into a group the caller cannot see) between the read and the
write is still written. The ownership conditions close that window for the
owner. The policy would need a subquery on the written table, which MySQL
refuses in an UPDATE or DELETE, so no database checks it there. To keep a
policy-relevant change from slipping between the read and the write, lock the
row in the writing transaction first (`lockByIds`, which helps only for a
policy on the row's own columns: [it refuses](17-row-policies.md) a policy
that joins other tables), or give a many-row write an `onlyIf` on the policy's
fields. Without a
visibility read (`missing: 'skip'`, above) the policy is checked by the
write's subquery, which reads as of the statement's start.

`patchWhere` and `deleteWhere` need non-empty `filters`. To change or delete
every row the caller can see, pass `all: true` instead (not both); in a
[system context](34-scoped-reads-and-locks.md#system-contexts) that is the whole
table.

`onlyIf` makes a patch conditional. Only the rows whose stored values still
equal the given ones change, and with `returning: 'minimal'` or `'full'` the
result lists only those rows. With a
[`lockVersionField`](34-scoped-reads-and-locks.md#lock-versions) this is
optimistic locking for many rows:

```js
const changed = await api.resources.orders.patchMany({
  data: [{ id: order.id, status: 'shipped' }],
  onlyIf: { lock_version: order.lock_version },
  returning: 'minimal'
})
if (changed.data.length === 0) {
  // Someone else changed the order first.
}
```

## Upserts

`onConflict: { keys, action, merge }` turns `postMany` into an upsert.
`keys` are the stored fields of a unique index. Each row must give them values,
and no two rows may repeat them. A merge's rows may not carry an `id`: the keys
identify the record it updates. An ignore's rows may carry the ids they insert
with, as a table keyed by a random UUID the caller generates needs: a row whose
keys match a stored record is skipped, and that record keeps its own id, while
an id that another record already has, under other keys, fails the batch as a
`RestApiUniqueViolationError` on `id` (409) on every database rather than being
skipped. On a resource with no
autofilter (ownership) fields and no row policy, `keys: ['id']` makes the id
itself the key (the `idProperty` name, such
as `email` for a natural key, means the same); every row then carries its id,
and the primary key is the unique index. There is no other owner whose row the
id could match, so this is the atomic create-if-missing for such tables.
With `action: 'ignore'`, rows that match an existing record are skipped and
only the inserted rows are returned. With `action: 'merge'`, the matching
record is updated: the fields in `merge` that the row supplies, or by
default every stored field the rows supply except the keys, the id, ownership
fields and the lock version. A row supplies the fields the caller sent, its
belongs-to links and the fields a setter adds; schema defaults (`defaultTo`)
apply only to the rows merge inserts, never to the records it updates.

Keys compare exactly. A stored value is first read as its field reads it, so
`true` matches a boolean stored as 1 and `1.5` a decimal stored as `1.50`, but
strings compare as they are, without the column's collation. When the database
finds a record that matches the keys only by its own comparison, for example
`'Urgent'` against `'urgent'` under MySQL's case-insensitive collations, the
batch fails with a `conflict` error (409) instead of guessing, at the row the
database matched it to (`details.index`, `details.path` `data.<index>`, or its
key field for a single key).

Upserts cannot reach another owner's rows:

- `keys` must include every autofilter (ownership) field of the resource. The
  unique index should include them too. The id is a key only on a resource
  with no ownership fields and no row policy.
- `merge` is refused on a resource with a row policy. Insert with `ignore`,
  then `patchMany` the rows the caller may change.
- Only a match on the conflict keys counts. A row that clashes with an existing
  record on any other unique index, the primary key included, fails the batch.
- `merge` and `ignore` need a unique index whose columns are all among the
  keys, and refuse the batch (`RestApiBulkWriteUnsupportedError`) without one.
  Without it the keys could match several records, and the locking read would
  examine, and on MySQL lock, every row of the table. The index on exactly the
  keys is used when there is one. When the only one has fewer columns (the
  keys add an ownership column, say), a row that clashes on it with a stored
  record the keys do not match fails the batch as that index's
  `RestApiUniqueViolationError` (409), naming its field (`'slug' of labels
  already holds this value in another record`), on every database. An
  `ignore`, and a `merge` on PostgreSQL, find that row among the ones the
  insert skipped and name it (`details.index`, `details.path`
  `data.<index>.attributes.slug`); a `merge` elsewhere meets the clash as its
  insert's duplicate key, which names the row when exactly one row gives the
  field. The first upsert on a table reads its indexes once.

`merge` reads the records that match the keys under a row lock, inserts the
other rows with a plain INSERT and updates the matched records by id, a fixed
number of statements per chunk. The records it updates go through a patch's
checks as well as a create's: `checkPermissions` runs with `method: 'patch'`
and the matched record as `minimalRecord`, the resource is refused if a
per-record patch hook without `{ batch: true }` runs for it, and a key that
matches a record the caller cannot see fails the batch as `forbidden`. A merge
also asks `checkPermissions` with `method: 'patch'` and `stage: 'request'`;
when that refuses, rows that only insert still go in, and a row whose keys a
stored record holds fails the batch with that refusal, found by a read that
locks nothing. The
caller's scope is checked on the records as locked: on MySQL and MariaDB, whose
plain reads keep a REPEATABLE READ transaction's first snapshot, that check is
a locking read too, so a matching record another transaction committed after
this one's first read is merged into, not taken for a hidden one. The records a
merge returns with `returning: 'full'`, and the targets of links it clears, are
read the same way, so such a record is returned even when the merge leaves it
unchanged, and its link to a hidden target is kept. [Guide 19](19-managed-transactions.md#writes-beside-other-transactions)
lists every such read. A key that matches a row another transaction has
inserted but not committed waits for that transaction, then merges into the
row if it commits.

With `returning: 'count'` an upsert counts the rows it inserted, and with
`merge` the records it updated as well.

`ignore` runs `INSERT … ON CONFLICT DO NOTHING` on PostgreSQL and SQLite. On
MySQL and MariaDB, whose `ON DUPLICATE KEY` fires on every unique index, it
finds the stored keys first and inserts only the other rows.

On MySQL and MariaDB a locking read of a key no row holds would lock the gap
where the key would go, and two transactions that each did so for new keys in
one gap, then inserted them, would deadlock on each other's gap lock. So there
`ignore` and `merge` read the keys plainly, which locks nothing, lock only the
rows that read finds (by their stored keys, which locks those rows alone), and
insert the other rows with a plain INSERT, which takes no gap lock and waits
only for an uncommitted row with its key. A row the plain read missed, because
it was committed after the transaction's first read or while the INSERT waited
for it, fails that INSERT statement as a duplicate key. The database undoes
that one statement and the transaction goes on: the rows of that statement and
of the ones after it are then read under a row lock, `ignore` skips the ones
found and `merge` merges them, and the rest are inserted. The batch does not
fail for it. That first read is a plain read like any other: when it is the
transaction's first, it fixes the snapshot every later plain read of the
transaction answers from, even after a lock that waited (see
[Guide 19](19-managed-transactions.md#writes-beside-other-transactions)). Take
the locks the transaction decides on before its first upsert, as before its
first plain read.

Two transactions that upsert the same new key at the same time can still fail
with a unique-key error or a deadlock (MySQL 1213); retry the batch. The
unique-key error is `RestApiUniqueViolationError` (409), naming the field when
the key is a declared unique field or a unique entry of `indexes`; the deadlock
is `RestApiWriteConflictError` (409). Either keeps the driver's error (PostgreSQL
23505, MySQL 1213) as its cause. On MySQL and MariaDB a deleted row's key stays in the index until InnoDB
purges it, shortly after the delete commits, and an INSERT of that key in the
meantime checks the deleted entry with a shared lock on it and the gap before
it: upserts that re-create keys deleted moments before can still wait for each
other, or deadlock. InnoDB keeps the locks of every row a locking read examined
until the transaction ends, so keep upserting transactions short.

A single `put` creates a record at the id the caller chose, and is the one
write that tells an id taken by another owner or hidden from the caller
apart from a free one: it
answers `not_found` for the first and creates the second. Where ids must not
leak between owners, let the server choose them: create with `post` or
`postMany` (or upsert on keys that include the owner) and keep `put` for
records the caller already has.

`merge` on every database, and `ignore` on MySQL and MariaDB, lock the rows
that match the conflict keys with a locking read of the bare table (on MySQL and
MariaDB, the rows a plain read of the bare table finds), before the caller's
scope is checked. A matching row the caller cannot see, such as one a
`knexQueryFiltering` hook hides, is therefore locked until commit, and waited
for while another transaction holds it, as `lockByIds` does with a hidden id
(see [scoped reads and locks](34-scoped-reads-and-locks.md)). `merge` then fails
the batch as `forbidden`, and `ignore` skips the row. With `keys: ['id']` that
read locks the listed ids by primary key.

## Transactions

Without a `transaction` the call owns one transaction and commits it at the end,
or rolls everything back on any failure. To combine a many-row write with other
work, pass a transaction from `api.transaction`; the method joins it and never
commits or rolls it back.

```js
await api.transaction(async transaction => {
  const order = await api.resources.orders.post({ data: { number: 'A-1' }, transaction, format: 'plain' })
  await api.resources.order_lines.postMany({
    data: lines.map(line => ({ ...line, order: order.id })), transaction
  })
})
```

A raw Knex transaction, a savepoint or a completed transaction is refused before
anything runs. Errors are `RestApiWriteError`s carrying the
`transactionOutcome`; the original error is their `cause`.

## Hooks and refusals

Many-row methods run batch hooks once per call instead of the per-record write
hooks:

| Method | Batch hooks (in order) | Context |
| --- | --- | --- |
| `postMany` | `beforeProcessingPostMany`, `beforeDataCallPostMany`, `beforeMergePostMany` (upserts that merge rows), `afterDataCallPostMany` | `inputRecords`; `mergedIds` (the stored records a merge updates) from `beforeMergePostMany`; `ids` after the insert |
| `patchMany`, `patchWhereIds`, `patchWhere` | `beforeProcessingPatchMany`, `beforeDataCallPatchMany`, `afterDataCallPatchMany` | `inputRecords`, `rawFields`, `ids` |
| `deleteMany`, `deleteWhere` | `beforeDataCallDeleteMany`, `afterDataCallDeleteMany` | `ids` |

In the `afterDataCall…Many` hooks, `ids` lists only the rows the write
changed, and for patches `inputRecords` lists their inputs in the same order,
so a row that `missing: 'skip'`, `onlyIf` or a selection left out appears in
neither. `afterCommit` and `afterRollback` run once, with `context.method` set
to the many-row method. `checkPermissions` still runs for every row, with
`method` `'post'`, `'patch'` or `'delete'` and the row's position as
`originalContext.bulkIndex`.

A resource whose per-record write hooks would be skipped is refused rather than
written around them. Register a per-record handler with `{ batch: true }` when
a batch hook does its work, or when it does not apply to many-row writes:

```js
await api.customize({
  hooks: {
    afterDataCallPost: { functionName: 'audit-create', batch: true, handler: auditOne },
    afterDataCallPostMany: { functionName: 'audit-create-many', handler: auditMany }
  }
})
```

A plugin passes the same option to the `addHook` argument of its `install`:
`addHook('afterDataCallPost', 'audit-create', { batch: true }, auditOne)`.

The built-in plugins have batch forms. Autofilter stamps every row; Socket.IO
notifies each changed record that matches a subscription; query projections
apply to every row. Some features stay single-row. The methods throw
`RestApiBulkWriteUnsupportedError` (code `REST_API_BULK_WRITE_UNSUPPORTED`,
HTTP 422) before writing when:

- the resource has a `versionField`, or its writes advance another resource's
  version (use single writes with `expectedVersion`, or a `lockVersionField`
  with `onlyIf`);
- a per-record write hook without `{ batch: true }` runs for the resource
  (the error's `details.hooks` names them; HTTP responses leave details out);
- rows set many-to-many or reverse relationships;
- rows set file fields (`FileHandlingPlugin`), directly or with raw values;
- rows create positioned records, or set the position, `beforeId` or one of
  its grouping `filters` (`PositioningPlugin`), directly or with raw values,
  even to the value already stored.

## AnyAPI storage

On AnyAPI storage the methods write the resource's rows of the canonical table,
which holds every tenant's and resource's records: each statement is limited to
the resource's tenant and resource, so a record of another resource or tenant
with the same id is never touched. Statement counts stay flat as on table
storage. The differences:

- A created record without an id takes its canonical row's id as its id. Each
  chunk of such rows runs its INSERT and then one UPDATE that sets those ids
  (MySQL reads the ids back between them, as on table storage). Rows with ids
  are inserted in one statement per chunk.
- The canonical table's only unique key is the record id, so `onConflict` takes
  `keys: ['id']` on a resource without ownership fields or a row policy, and
  refuses other keys with `RestApiBulkWriteUnsupportedError`.
- On MySQL and MariaDB, a `postMany` with `onConflict` on a resource that has a
  `unique` field is refused before any statement, with
  `RestApiBulkWriteUnsupportedError` (422 over HTTP): those databases' upserts
  act on every unique key, so one could update the record another field clashes
  with. Write such rows with `postMany` without `onConflict`, or one at a time.
- A delete also removes the records' many-to-many links, one statement per chunk.
- A raw expression names the field's slot column (see Input).
- Row locks and claims ([chapter 34](34-scoped-reads-and-locks.md)) still need
  table storage.

## HTTP routes

`BulkOperationsPlugin` exposes the methods over HTTP. Install it after the
connector and before declaring resources; installing it after a resource is
declared is refused, naming the resources, since they would get no bulk routes:

```js
import { BulkOperationsPlugin } from 'json-rest-api/plugins/core/bulk-operations-plugin.js'

await api.use(BulkOperationsPlugin, { maxBulkOperations: 1000 })
```

`maxBulkOperations` (default 1,000) is the only option; requests with more
entries fail with 422 before anything runs.

| Request | Body | Runs | Response |
| --- | --- | --- | --- |
| `POST /api/books/bulk` | `{ data: [resource objects] }` | `postMany` | 201, `{ data: [records] }` (`?returning=minimal`: identifiers) |
| `PATCH /api/books/bulk` | `{ data: [resource objects with id] }` | `patchMany` | 200, `{ data: [records] }` (`?returning=minimal`: identifiers) |
| `DELETE /api/books/bulk` | `{ data: [{ type, id }] }` | `deleteMany` | 200, `{ data: [identifiers] }` |

```json
{
  "data": [
    { "type": "books", "id": "1", "attributes": { "title": "Revised" } },
    { "type": "books", "id": "2", "attributes": { "stock": 5 } }
  ]
}
```

Responses are full JSON:API records, which a POST or PATCH reads back after
writing (one query per 1,000 rows). A client that needs only the ids asks for
`?returning=minimal`, as a program passes `returning: 'minimal'` to a write:
the response is the written identifiers in input order, the status stays 201 or
200, and no record is read back.

```http
PATCH /api/books/bulk?returning=minimal
```

```json
{ "data": [{ "type": "books", "id": "1" }, { "type": "books", "id": "2" }] }
```

`returning` takes `full` (the default) or `minimal`; a DELETE answers
identifiers only, so it takes `minimal` alone. Another value, a repeated
`returning` or any other query parameter named with the letters a-z only
(JSON:API's reserved names, such as `atomic`) fails with 400, located at the
parameter (`"source": { "parameter": "returning" }`); other names (`utm_source`,
`_t`) are left to the application. An empty body, or a body
without `data`, fails at `/data`; a repeated identifier fails at its second
entry (`/data/1`). The routes take no
`If-Match`. The request's authenticated context reaches every permission
check. Access is decided first: a caller the request-stage check refuses gets
403 before the query string, the body's shape, its size limit, identifiers or
rows are checked. Ids the caller cannot see give 404, a permission denial 403,
invalid rows and refused resources 422. Nothing is written in any of these cases. The
plugin reserves `/RESOURCE/bulk`, including when the resource accepts opaque
ids. This protocol is not the JSON:API Atomic Operations extension.

Coming from the 2.x `bulkPost`, `bulkPatch` and `bulkDelete`? See
[migrating to v3](35-migrating-to-v3.md#many-row-writes-replace-the-bulk-methods).
