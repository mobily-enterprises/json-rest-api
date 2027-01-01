---
title: "Scoped reads, locks and system work"
chapter: 34
chapter_label: "34"
---

# 34. Scoped reads, locks and system work

Ownership filters ([autofiltering](16-autofiltering.md)) and
[row policies](17-row-policies.md) apply to every resource method. This chapter
covers the tools for work that does not fit a page of records, so that
it does not need hand-written Knex that skips them:

- shared rows that every owner reads;
- `scopedQuery`, a read-only Knex builder already limited to the caller's rows;
- `queryAll`, every matching row in cursor pages;
- window includes, the newest few related rows per parent;
- `lockByIds`, `lockWhere` and `claim`, row locks inside a transaction;
- `lockVersionField`, a counter every update advances;
- system contexts, for jobs that work across every owner.

Together with [many-row writes](27-many-row-writes.md) and
[aggregates](../API.md#aggregate---grouped-totals) they cover reports, imports and
background jobs. Locks and lock versions need table storage
(`RestApiKnexPlugin`). On AnyAPI storage `scopedQuery` builds on the canonical
rows, whose fields live in storage slots, so there it suits counts and id
subqueries rather than reports by field name.

## Runnable example

Insert the following five JavaScript blocks into the
[starting script](03-running-example.md), after installing table storage and
before starting the server, on a fresh database.

```javascript
import { AutoFilterPlugin, createSystemContext } from 'json-rest-api'

await api.use(AutoFilterPlugin, {
  resolvers: { workspace: ({ context }) => context.session?.workspaceId },
  presets: {
    workspace: { filters: [{ field: 'workspace_id', resolver: 'workspace' }] },
    workspaceOrShared: { filters: [{ field: 'workspace_id', resolver: 'workspace', shared: true }] }
  }
})
await api.addResource('categories', {
  schema: {
    name: { type: 'string', required: true },
    workspace_id: { type: 'string', nullable: true }
  },
  autofilter: 'workspaceOrShared'
})
await api.addResource('jobs', {
  schema: {
    title: { type: 'string', required: true, search: true },
    state: { type: 'string', defaultTo: 'queued', search: true },
    priority: { type: 'integer', defaultTo: 0 },
    workspace_id: { type: 'string', required: true },
    lock_version: { type: 'integer', defaultTo: 0 }
  },
  autofilter: 'workspace',
  lockVersionField: 'lock_version',
  // The ownership column, then the claim's equality, then its sort.
  indexes: [{ columns: ['workspace_id', 'state', 'priority'] }]
})
await api.resources.categories.createKnexTable()
await api.resources.jobs.createKnexTable()
const workspace = workspaceId => ({ session: { workspaceId } })
```

```javascript
const seeding = createSystemContext('seed shared categories')
await api.resources.categories.post({ data: { name: 'General', workspace_id: null } }, seeding)
await api.resources.categories.post({ data: { name: 'Acme only' } }, workspace('acme'))
const acmeCategories = await api.resources.categories.query({ format: 'plain' }, workspace('acme'))
const otherCategories = await api.resources.categories.query({ format: 'plain' }, workspace('other'))
const general = acmeCategories.data.find(category => category.name === 'General')
let sharedEdit
try {
  await api.resources.categories.patch({ id: general.id, data: { name: 'Renamed' } }, workspace('acme'))
} catch (error) { sharedEdit = error.cause ?? error }
console.log(acmeCategories.data.map(category => category.name), otherCategories.data.map(category => category.name), sharedEdit.subtype)
```

Acme reads General and Acme only; the other workspace reads only General. An
ordinary context cannot change the shared row, so the patch fails as
`forbidden`.

```javascript
await api.resources.jobs.postMany({
  data: [
    { title: 'Resize images', priority: 5 },
    { title: 'Send digest', priority: 1 },
    { title: 'Rebuild index', priority: 9, state: 'done' }
  ]
}, workspace('acme'))
await api.resources.jobs.post({ data: { title: 'Other workspace job' } }, workspace('other'))

const { query } = await api.resources.jobs.scopedQuery({}, workspace('acme'))
const byState = await query.select('state').count({ total: '*' }).groupBy('state').orderBy('state')
const everyJob = await api.resources.jobs.queryAll({ format: 'plain', pageSize: 2 }, workspace('acme'))
console.log(byState, everyJob.data.map(job => job.title))
```

The scoped query counts only Acme's jobs: one `done` and two `queued`.
`queryAll` reads Acme's three jobs in two pages.

```javascript
const claimed = await api.transaction(async transaction => {
  const taken = await api.resources.jobs.claim({
    filters: { state: 'queued' }, sort: ['-priority'], limit: 1, format: 'plain', transaction
  }, workspace('acme'))
  await api.resources.jobs.patchWhereIds({
    ids: taken.data.map(job => job.id), data: { state: 'running' }, transaction
  }, workspace('acme'))
  return taken.data
})
const locked = await api.transaction(async transaction => {
  const { data } = await api.resources.jobs.lockByIds({ ids: [claimed[0].id], format: 'plain', transaction }, workspace('acme'))
  return data[0]
})
let outsideTransaction
try {
  await api.resources.jobs.lockByIds({ ids: [claimed[0].id] }, workspace('acme'))
} catch (error) { outsideTransaction = error }
console.log(claimed.map(job => job.title), locked.state, locked.lock_version, outsideTransaction.name)
```

The claim takes the queued job with the highest priority, Resize images, and
marks it running in the same transaction. The update advanced its lock version
to 1. Locks need a transaction, so the last call fails with
`RestApiLockOutsideTransactionError`.

```javascript
const nightly = createSystemContext('nightly job report')
const everyOwner = await api.resources.jobs.queryAll({ format: 'plain', rowLimit: 1000 }, nightly)
let forged
try {
  await api.resources.jobs.query({ format: 'plain' }, { system: true })
} catch (error) { forged = error.cause ?? error }
console.log(everyOwner.data.length, forged.code)
```

The system context reads all four jobs; `rowLimit` makes the read fail rather
than load a table that has outgrown a report into memory. A context that only claims
`system: true` fails with `REST_API_SYSTEM_CONTEXT_FORGED`.

## Shared rows

An autofilter filter with `shared: true` marks rows whose field is NULL as
shared: every owner reads them. The field must be `nullable`.

| Operation | Sees |
| --- | --- |
| `query`, `get`, includes, `aggregate`, `scopedQuery` (`purpose: 'report'`) | the owner's rows and shared rows |
| many-row writes, `lockByIds`, `lockWhere`, `claim`, `scopedQuery` with `purpose` `'bulk-write'`, `'lock'` or `'claim'` | only the owner's rows |
| single `patch`, `put`, `delete` of a shared row, and `postRelationship` or `deleteRelationship` on it | refused as `forbidden` outside a system context |
| `post` | stamps the owner; a create that would leave the field NULL is `forbidden` |

A filter with `required: false` may not resolve, for example for a caller
without a workspace. Reads are then not narrowed by it; every write, lock and
claim of that resource, and `scopedQuery` with purpose `'bulk-write'`,
`'lock'` or `'claim'`, is refused with `REST_API_AUTOFILTER_CONTEXT` outside a
system context.

`deleteRelationship` on a many-to-many relationship leaves links to targets
the caller cannot see, as it leaves links to missing targets: when the target
type has ownership filters or a row policy, it reads which targets are visible
first (one read per type).

A read shows a belongs-to link whose target the caller cannot see as
unassigned (`data: null`), so a caller that writes the record back, as a form
sends what it read, sends null for a link it never saw. `patch`, `put` and
the many-row patches therefore keep such a link: a belongs-to (or polymorphic
belongs-to) the write sets to null, whose stored target exists but is hidden
from the writer, stays as stored, and the rest of the write applies. Linking
a visible target, and clearing a link to a visible or missing target, apply as
asked. A write that names a target is checked as before, even when it names
the stored one: accepting a hidden target because it is unchanged would tell
the writer which hidden record the link points to, since any other hidden id
is refused. Only a write that clears a link pays for the check: one read of the
targets' visibility, and one more of the hidden targets' existence. A
many-row patch with such a row reads its rows first.

Create and change shared rows with a [system context](#system-contexts).
`api.autofilter.getScopeConfig(...)` reports `shared` for each filter, and
`schemaInfo.ownershipFields` lists a resource's autofilter fields.

## scopedQuery

`scopedQuery(params, context)` resolves to `{ query }`: a Knex builder over the
resource's rows with the caller's ownership filters, row policy and the given
search `filters` already applied. (It is wrapped in an object because a Knex
builder is thenable and would run if an async method returned it.) Use it for
reports that `aggregate` cannot express, and as a subquery.

The builder selects from a derived table, `(SELECT alias.* FROM table AS alias
WHERE …) AS alias`, so conditions you add, `orWhere` and `whereRaw('a OR b')`
included, can only narrow the scoped rows. Refer to columns as `alias.column`
or by bare name. The derived table carries every column but the blobs, or only
the fields `columns` names: a subquery that reads a few columns (an `EXISTS`
over another table, say) names them, and the database plans the derived table
it reads, which is then that one select list over the table and no wider.

| Parameter | Default | Meaning |
| --- | --- | --- |
| `filters` | | Search filters, validated as `query` validates them |
| `alias` | the table name | Table alias for your column references |
| `purpose` | `'report'` | `'report'` includes shared rows; `'bulk-write'`, `'lock'` and `'claim'` do not. Row policies receive it as `queryPurpose` |
| `columns` | every column but the blobs | The fields the derived table selects: `id` and the resource's stored fields, each once. A name that is not one (a relationship, a virtual or computed field), a field named twice, a blob, or an empty list is refused as a `RestApiValidationError` on `columns` or `columns.<index>`, before any statement |
| `transaction` | | Knex transaction to read in |

```js
const { query } = await api.resources.entries.scopedQuery({ alias: 'e', filters: { status: 'open' } }, context)
const totals = await query
  .join('accounts as a', 'a.id', 'e.account_id')
  .select('a.name')
  .sum({ total: 'e.amount' })
  .groupBy('a.name')

const { query: open } = await api.resources.entries.scopedQuery({ alias: 'e', columns: ['id', 'account_id'], filters: { status: 'open' } }, context)
const withOpenEntries = await knex('accounts as a').whereExists(open.select('e.id').whereColumn('e.account_id', 'a.id'))
```

The caller needs `query` permission on the resource. The builder is
SELECT-only: `insert`, `update`, `delete`, `forUpdate` and the other locking
reads, table changes (`from`, `fromRaw`, `table`), the methods that clear
existing predicates, set operations (`union`, `unionAll`, `intersect`,
`except`), common table expressions (`with`, `withRecursive`,
`withMaterialized`), access to its Knex `client`, replacing or deleting its
statement lists (`_statements`, `_single`) or its statement kind, and defining
properties throw `RestApiScopedQueryReadOnlyError`, on clones too. Read from
outside Knex's own methods, `_statements` is a frozen copy, so it cannot be
changed in place either, and `_single` is a copy, so changing it changes no
query. Each copied statement keeps its kind (a join stays a join), so a plain
Knex builder that takes the read-only one as a subquery (`whereExists`,
`whereIn`, a joined or `from` subquery) compiles its joins too; before 3.1.5
it dropped them, and the subquery ran without the joins' narrowing. The builder
guards against mistakes, not hostile code: code that means to bypass it can use
Knex directly. A table you join is not scoped by the builder; join only what
the caller may see, or scope it with its own `scopedQuery`.
`readOnlyQueryBuilder(builder, { resourceType })` is exported for builders your
own code produces. On MySQL and MariaDB both builders take `forceIndex(...names)`
for the table they read (see the lock section below).

## distinctValues

An activity filter over a large audit trail wants the distinct actors. A
`DISTINCT` reads every event; one query per actor costs a round trip each.
`distinctValues(params, context)` lists the distinct non-null values of one
stored field among the rows the caller may query, ascending, in pages:

```js
const actors = []
let after
let more = true
while (more) {
  const page = await api.resources.events.distinctValues({ field: 'actor', after, limit: 50 }, context)
  actors.push(...page.values)
  after = page.values.at(-1)
  more = page.more
}
```

It applies the ownership filters, the row policy (`queryPurpose` `'report'`)
and `filters` (validated as `query` validates them), and needs `query`
permission. `after` is the last value of the previous page; `limit` defaults to
`queryDefaultLimit` and cannot exceed `queryMaxLimit`. NULL is never listed. A
field that is not a plain stored scalar (a blob, a virtual, computed,
polymorphic or hidden field, one with a getter or storage serializer) is
refused before any statement.

It runs one statement. On PostgreSQL and SQLite each step of a recursive query
reads the scoped rows and takes the first value after the previous one: one
index jump per value, so the cost follows the values returned, not the events
stored. On MySQL and MariaDB it groups by the field and the pinned ownership
columns, read as a loose index scan. Either way it needs an index on the
equality-bound columns followed by the field, such as
`indexes: [{ columns: ['home_id', 'actor'] }]`. On MySQL and MariaDB a row
policy or filter on a column outside that index, or AnyAPI storage (whose
owner slot has no index), makes it read the owner's rows instead: still
correct, still one statement.

## queryAll

`query` returns one page. `queryAll(params, context)` returns every matching
record, reading cursor pages in id order (or the given `queryParams.sort`):

```js
const { data } = await api.resources.entries.queryAll({
  queryParams: { filters: { account: accountId }, include: ['labels'] },
  pageSize: 1000,
  rowLimit: 10000
}, context)
```

| Parameter | Default | Meaning |
| --- | --- | --- |
| `queryParams` | | As for `query`, without `page` |
| `pageSize` | 1,000 | Rows per statement |
| `rowLimit` | none | Throws `RestApiRowLimitError` once more rows than this are read |
| `format`, `transaction` | | As for `query` |

It costs one statement per page plus the page's includes. Use it for id-list
reads, one parent's rows and jobs; for request handlers, set a `rowLimit` and
send larger work to a background job.

## Window includes

A limited to-many include lists up to `limit` related rows per parent, ordered
by `orderBy`, in one query, which is how to read "the newest snapshot of each
booking". The window strategy insists on it:

```js
await api.addResource('bookings', {
  schema: { reference: { type: 'string', required: true } },
  relationships: {
    snapshots: {
      type: 'hasMany',
      target: 'snapshots',
      foreignKey: 'booking_id',
      include: { strategy: 'window', limit: 1, orderBy: ['-revision'] }
    }
  }
})

const page = await api.resources.bookings.query({ queryParams: { include: ['snapshots'] } }, context)
```

The strategy is part of the relationship definition, not of the query. The
included rows pass the target's ownership filters, row policy and permission
check before the window is applied. The database must support window functions
(`api.knex.capabilities.windowFunctions`); SQLite 3.25+, PostgreSQL, MySQL 8
and MariaDB 10.2+ do. Without them a window include is refused, while the
default strategy applies one limit to all included targets. A list the limit
cut carries `meta: { hasMore: true, limit }` (plain records: `_relationshipMeta`);
under one limit over all targets, every parent's list is marked once the set
was cut. AnyAPI storage applies the same rules.

## Row locks

`lockByIds`, `lockWhere` and `claim` lock rows until the transaction ends, and
so does `aggregate` with `lockMode` ([below](#locking-aggregates)), which
returns totals instead of rows. All of them refuse to run outside a transaction
(`RestApiLockOutsideTransactionError`); pass one from `api.transaction`. They return the records as the locking read saw
them, through the read pipeline of `query`: `checkDataPermissions` runs for each
row as for `get`, then `enrichRecord`, computed fields and the `finish` and
`finishQuery` hooks, which see `method: 'query'` and `lock: true`.

The locking read is the lock's first statement on the resource's rows and
carries the caller's ownership and row-policy predicates itself; the library
makes no plain read of those rows before it. On MySQL and MariaDB this matters:
under REPEATABLE READ the first plain read of a transaction fixes its
snapshot, so a plain read before a lock wait would hide from every later read
in the transaction what the lock holder committed while it waited (and with
`innodb_snapshot_isolation=ON` the lock itself would fail with
`ER_CHECKREAD`). After a lock, plain reads in the same transaction see what the
previous holder committed, as long as the transaction made no plain read
before the lock. Some plain reads can still come first or run inside the
statement, and start the snapshot: the subqueries of a `claim`'s row policy
(InnoDB reads a locking read's subqueries without locks, from the snapshot,
unless they lock too, as `lockByIds` and `lockWhere` make them: see
[A lock's row policy reads current rows](#a-locks-row-policy-reads-current-rows)), the scope
subquery of a selection write's locking read on MySQL (`patchWhere`,
`deleteWhere`), a `checkPermissions` or `knexQueryFiltering` hook that queries
the database, and the first `lockWhere` for a MySQL table and set of filtered
columns, which reads the table's indexes (below). Where the snapshot matters, keep those reads out of the lock's
path, or make them before the transaction. For the same reason the query must
stay a plain `SELECT` on the resource's table: a row policy or
`knexQueryFiltering` hook that adds joins, a common table expression or a set
operation, or replaces the source table, is refused for all three (rule
`lock_single_table` or `claim_single_table`), because the database would lock
the joined rows too or lock nothing at all.

`lockByIds({ ids, transaction, missing, format, queryParams: { fields } })`
locks the listed rows the caller can see, in id order, so two transactions that
lock overlapping sets cannot deadlock on each other. It locks 1,000 ids per
statement; longer lists are sorted first (integer ids numerically, other ids
by code unit, the database's order for integer keys and binary collations), so
they too lock in one order. Hidden or missing ids throw
`RestApiRecordsNotFoundError`, or are left out with `missing: 'skip'`. The
locked rows show the latest committed values even when the transaction began
earlier.

On MySQL and MariaDB `lockByIds` reads the primary key (`FORCE INDEX
(PRIMARY)`). InnoDB locks every row its read examines, and for a read whose
columns an index on the ownership columns covers (an index on
`(workspace_id, code)`, and a read of `code`), the optimizer can prefer that
index: it then reads, and locks until commit, every row of the caller's owner
rather than the listed ones. On the primary key the read examines, and holds,
the listed rows alone. One exception remains on MySQL: for a list that names a
large share of a table (999 of a table's 2,400 rows, measured on MySQL 8.4 for 3.3.2
and kept as a todo case of `tests/locked-in-lists.test.js`, which runs only where a
MySQL server does; a list of 300 was read as ranges), MySQL 8.4 reads the whole primary key, which
the hint allows, and holds every row of the table until commit. MariaDB reads
the listed rows. On MySQL, lock a large share of a small table in shorter
lists, or lock the row that governs them.

The lock covers the locked rows; their to-one links are checked for
visibility afterwards, one read per linked table, as for `query`. In
`lockByIds` and `lockWhere` that check sees the targets as last committed, as
the lock sees its rows. On MySQL and MariaDB it is a shared-lock read
(`LOCK IN SHARE MODE`, with the subqueries of the target's row policy locked
too, [below](#a-locks-row-policy-reads-current-rows)): a plain read there
answers from the transaction's snapshot, which starts at its first plain read,
so when that came before the lock (see above) a target another transaction
committed, hid or deleted since would read as it was, and a link to a target
committed since would show as `null`. The shared lock lets other transactions
read the targets and insert rows that reference them, and makes a
transaction that changes one wait until this one ends. That read goes through
the target table's primary key (`FORCE INDEX (PRIMARY)`), as `lockByIds` does,
so it examines, and holds, the linked rows alone: through the planner's choice
it could read the caller's whole range of an index that starts with the
ownership columns, or, on MariaDB with a long list of ids, every row of the
table, and hold them all until commit, other owners' rows too in a full scan. On PostgreSQL the check
stays a plain read, which under READ COMMITTED sees the targets committed when
it starts. On every database it reads again rather than reusing an earlier
check of the same targets in the transaction. `claim`, which never waits for a
lock, checks its links with a plain read. The link values themselves are the
locked rows' latest. When the transaction changes a target, lock it with its
own `lockByIds`.

On MySQL and MariaDB, InnoDB locks each row a locking read examines before it
evaluates the ownership and row-policy predicates, and under REPEATABLE READ
holds that lock until commit. A listed row that the read examines and the
caller cannot see is therefore still locked, and waited for when another
transaction holds it, although it is not returned: its lock is a short denial
of service against the row's owner and its wait a timing signal that the row
exists. So when the table has a visible, non-unique index whose columns are
the caller's ownership columns alone (the id at most after them, for example
`indexes: [{ columns: ['workspace_id'] }]`), `lockByIds` reads through it
(`FORCE INDEX`): InnoDB ends the index with the primary key, so the read is a
range of (owner, id) points that never reaches another owner's rows. The
first call for a table and set of ownership columns reads the table's indexes,
as `lockWhere` does. Without such an index, for a system context and for a
resource without ownership fields, it reads the primary key, and a listed id
of another owner is locked, as `WHERE id = ? AND owner = ? FOR UPDATE` is on
InnoDB. Listed rows of the caller's owner that a row policy hides are locked
either way. Pass `lockByIds` ids from a scoped read or from a route that has
already checked the caller may use them, never a raw list from a request.

`lockWhere({ filters, transaction, format, queryParams: { fields } })` locks
every row the filters select that the caller can see, in id order, waiting for
transactions that hold them, and returns them. A row that starts to match while
it waits is locked and returned too: InnoDB's locking reads see the latest rows,
and on PostgreSQL, whose statements only find rows committed when they began,
`lockWhere` locks again under the locks it holds until no new row appears:
each recheck is one statement that reads the ids alone, and the records and
their linkage are read again only when the ids changed. It
locks at most 1,000 rows and throws `RestApiRowLimitError` when more match. Use
it, not `scopedQuery`, to lock by filter: the scoped builder is a read-only
derived table that cannot lock.

`sort` and `limit` choose the order and the number. `lockWhere({ filters, sort:
['module_key', 'id'], transaction })` locks the rows in `sort` order (stored
fields, `'-'` for descending), then by id, and returns them in it, so
transactions that lock overlapping rows take them in one order and wait for
each other rather than deadlock. `lockWhere({ filters, limit: 1, transaction
})` locks only the first `limit` rows (1 to 1,000) of that order, by id without
a `sort`, and throws no `RestApiRowLimitError`: a check whether any row
matches, or the lock of one row by a unique key other than its id, is then one
statement, as `lockByIds` is, since PostgreSQL reads again only while it holds
fewer rows than the limit. PostgreSQL sorts the rows it finds, then locks them
in that order; a row whose sort columns another transaction changed while the
lock waited is returned with its new values, so it can come out of order, as
PostgreSQL documents for `ORDER BY` with `FOR UPDATE`. An invalid `sort` or
`limit` throws `RestApiValidationError` before any statement.

`after` pages a lock past 1,000 rows. `lockWhere({ filters, limit: 1000, after,
transaction })` locks, in id order, only the rows after the id `after` names;
start with no `after`, pass the last id of each page as the next one's, and
stop at a page shorter than `limit`. It takes no `sort` (the pages follow the
id), and on MySQL and MariaDB it needs the index an id order needs. A locking
read sees the latest committed rows whatever the transaction's snapshot, so this
is the way to read more than 1,000 current rows inside a transaction that has
already read plainly on MySQL or MariaDB, where REPEATABLE READ fixed the
snapshot at that first plain read. The pages are locked one after another:
PostgreSQL does not keep new rows out of a page already locked, so when the
whole set must stay as read until commit, have every writer of those rows lock
one row that governs them (their parent, say) first, and lock it too before
reading.

On MySQL and MariaDB, InnoDB locks every row a locking read examines, and every
gap between them, until commit. Ordering by id could make it walk the primary
key across every owner's rows, so there `lockWhere` forces (`FORCE INDEX`) an
index that keeps the read inside the caller's rows, and without `sort` or
`limit` has no `ORDER BY`: rows come in that index's order. The index's leading columns must be the whole
ownership (autofilter) columns the read is limited to (a prefix index on them
does not count), or, when no ownership condition applies, it must start with a
column the filters compare. Among those, an index whose next column the filters
compare is preferred. Invisible (MySQL) and ignored (MariaDB) indexes cannot be
forced and do not count. With `sort` or `limit`, InnoDB also locks the rows in
the order it reads them, and a sort it cannot read from the index would lock
every match before it sorts, so the index must read them in that order: after
the columns the read fixes to one value (the ownership columns, the filters'
single-value equalities, and list filters given one value, which read that
value's rows in index order as an equality does), it holds the sort's columns, each whole and
ascending, and then the id or nothing (InnoDB ends every secondary index with
the primary key), and the sort's fields go one way, as InnoDB reads an index
forward or backward. Among those, the index that fixes most columns is used. A
unique key that the filters fix whole needs nothing more. Without such an
index `lockWhere` throws `RestApiBulkWriteUnsupportedError` before locking
anything, naming the columns the index needs. The index's search reads the
connection's schema with `SELECT DATABASE()`, which reads no table, once for
each Knex client whose connection settings name a database (each of its
pooled connections uses that one; a `USE` on a pooled connection is not
followed), and at every call for a client that names none, so one pool can
serve several databases with `USE`. The first call for a schema, table, set of
columns and order also reads the table's indexes, in the transaction, and the
index it picks is remembered while the process runs: restart after changing
the indexes of a table that `lockWhere` uses.

No ownership condition applies to a resource without ownership fields, to a
system context, or to a resource that has only a row policy, which is not an
ownership condition. There the forced index starts with a filtered column, so
the read examines and locks every row the filters match, the rows of other
policy owners included, although it returns only the rows the policy shows.
Give such a resource ownership fields, or lock its rows with `lockByIds` on ids
from a scoped read.

On MariaDB an IN list of `in_predicate_conversion_threshold` values or more
(1,000 by default) becomes a join with a table of its values when their type
is the column's (integers against an integer column). A locking read planned
as that join can look its rows up through the leading columns of the index and
lock every row they match: a `lockWhere` of the current revisions of 1,000
records, filtered by record and by revision number under a unique key on
`(workspace_id, record_id, revision_number)`, held every revision of those
records. So on MariaDB every locking read the library sends (`lockByIds`,
`lockWhere`, `claim`, a locking aggregate, a lock's link check and a write's
lock of its targets) sends a longer list as an OR of lists below the server's
threshold, which it reads as it starts, or at the first call that reaches a
database that did not answer then
(`api.knex.capabilities.dbInfo.inPredicateConversionThreshold`): the same
rows, in one statement, read as ranges on the whole key. A list in a SELECT
nested in the conditions (a row policy's subquery) is left as it is, and so is
a locking read of your own Knex: keep their lists below the threshold, in
chunks of 999 at the default. MySQL keeps every list a list.

`claim({ filters, sort, limit, transaction, format, queryParams: { fields } })`
takes up to `limit` matching rows (default 1, at most 1,000) that no other
transaction holds, in `sort` order (stored fields; default `['id']`). Rows other
workers hold are skipped (`SKIP LOCKED`), so several workers can share one
queue. Change the claimed rows in the same transaction, as the example does.
A row policy that joins other tables is refused for `claim`, because the
database would lock the joined rows too.

| Database | `lockByIds` | `lockWhere` | `claim` |
| --- | --- | --- | --- |
| PostgreSQL | `FOR UPDATE` on the visible ids | `FOR UPDATE`, read again until no new row appears (or `limit` rows are held) | `FOR UPDATE SKIP LOCKED` |
| MySQL 8, MariaDB 10.6+ | `FOR UPDATE` on the listed ids of the caller's owner through the ownership index, or, without one, on every listed id, hidden ones included (above) | `FOR UPDATE`, forced onto an index that starts with the ownership or a filtered column, without `ORDER BY` unless `sort` or `limit` asks one the index reads in | with an index that fixes the ownership columns and every filter (each a one-value equality), then holds the sort, as in the example, and no row policy, one `FOR UPDATE SKIP LOCKED` read forced onto it with `LIMIT`; otherwise reads candidates, then locks windows of them by primary key on the bare table with `SKIP LOCKED` (InnoDB locks every row a locking read examines), and reads the held rows again under the lock, by primary key too, to drop any that stopped matching |
| SQLite | the write lock, then a scoped read | the write lock, then a scoped read | the write lock, then a scoped read |

InnoDB holds the lock of every row a locking read examines until commit,
whether the row matches or not, and another worker's `SKIP LOCKED` then skips
it. The single read examines only matching rows because its index fixes every
condition; a filter on another column or a row policy would make it hold rows
it turns away, so then `claim` reads candidates. A filtering hook of your own
that adds conditions is outside the index too, and `claim` cannot see it:
express such conditions as a row policy or as filters the index holds. Without
the single read, the candidate read
of `claim` is a plain read, the only way to choose rows in sort order without
locking every row the sort examines, so it starts the transaction's snapshot. `claim` never waits for a lock, so that
snapshot misses only what commits during the claim itself; with
`innodb_snapshot_isolation=ON` a candidate that another transaction changes
between the two reads makes the claim fail with `RestApiWriteConflictError`
(`REST_API_WRITE_CONFLICT`, the driver's `ER_CHECKREAD` as its cause), and the
caller retries.

A claim's statements do not grow with the free rows that match it. On
PostgreSQL, and on MySQL and MariaDB through the single read, they do not grow
with the rows other workers hold either. Otherwise each window of candidates
others hold costs one more lock statement,
and each page of `max(2 × limit, 20)` candidates one more read, so a claim
behind many held rows (a large `limit` held by slow workers) costs about
`held / limit + held / page` extra statements; keep `limit` close to what one
worker takes, and let workers commit their claims promptly.

SQLite allows one writer at a time, but a transaction that has only read holds a
shared lock, which does not keep another connection from writing, and its own
later write could then fail with `SQLITE_BUSY` halfway through the work. So on
SQLite each lock first runs a write that changes nothing
(`UPDATE … SET id = id WHERE 0 = 1`), which takes the database's write lock for
the rest of the transaction, once per transaction, and then reads the rows. The
caller's transaction can stay a deferred `BEGIN`. Because the lock is a write,
it fails with `SQLITE_READONLY` on a read-only connection. In WAL mode, a
transaction that has already read keeps that snapshot, and if another
connection has written since, taking the write lock fails with
`RestApiWriteConflictError` (`SQLITE_BUSY_SNAPSHOT` as its cause); roll back
and run the transaction again.

### Locking aggregates

A save that may go ahead only while a count or a sum stays as it was read (no
more than ten open orders, an exposure under its limit) reads the totals with
`aggregate` and `lockMode` inside its transaction. The totals come back as one
row, read with that row lock on the rows they read, which stays until the
transaction ends; no row is read into the application, and there is no 1,000-row
limit, as there is for `lockWhere`:

```js
import { RestApiResourceError } from 'json-rest-api'

await api.transaction(async transaction => {
  const { data: [totals] } = await api.resources.orders.aggregate({
    measures: { open: { count: '*' }, exposure: { sum: 'amount' } },
    queryParams: { filters: { status: 'open' } },
    lockMode: 'share',
    transaction
  }, context)
  if (totals.open >= 10) {
    throw new RestApiResourceError('Ten orders are already open; close one before placing another', { subtype: 'conflict', resourceType: 'orders' })
  }
  await api.resources.orders.post({ data: order, transaction }, context)
})
```

Refuse with a library error, as here: over HTTP a `conflict` resource error
answers 409 with its message, where a plain `Error` answers 500 `An unexpected
error occurred` and the caller never learns why.

The read is scoped as a lock is: permissions are checked as a `query`, hooks
see `lock: true`, row policies and autofilters see `queryPurpose: 'lock'`, an
optional owner's shared rows are left out ([Shared rows](#shared-rows)), the
policy's subqueries take a shared lock ([below](#a-locks-row-policy-reads-current-rows)),
and a filter or policy that joins another table is refused (rule
`lock_single_table`). `lockMode` takes the lock modes of `lockWhere`:
`'share'` for a check, which other transactions' shared checks pass while an
update or delete of the rows waits; `'update'` or `'noKeyUpdate'` to hold them
exclusively. Refused before any statement, each naming its fix: no
transaction; `groupBy` (rule `lock_aggregate_group`), since a locking
aggregate is one row of totals: total each group with a measure's `where`, as
`open` does in the [aggregate reference](../API.md#conditional-measures), or
lock the rows themselves with `lockWhere`; an unknown lock mode (rule
`lock_mode`); AnyAPI storage (`RestApiBulkWriteUnsupportedError`).

What the lock holds depends on the database:

| Database | Statement | An update or delete of a counted row | An insert of a row the filters select |
| --- | --- | --- | --- |
| PostgreSQL | `SELECT … FROM (SELECT id, the measured columns … FOR SHARE) AS t`, since PostgreSQL refuses a lock clause beside aggregate functions; read again under the locks it holds until its row count stops growing | waits | does not wait: `FOR SHARE` holds the rows that exist |
| MySQL 8, MariaDB 10.6+ | `SELECT count(*) … FORCE INDEX (…) LOCK IN SHARE MODE`, one statement, on the index `lockWhere` would force | waits, unless the read found the row in an index that holds every column it reads and the update changes none of them (it then changes no total) | waits under REPEATABLE READ, the default: InnoDB locks the gaps of the index range it read; not under READ COMMITTED |
| SQLite | the write lock, then a plain aggregate | waits (one writer) | waits (one writer) |

On PostgreSQL a statement finds only the rows committed when it began, so a
row that started to match while the read waited for a lock would be missing
from the totals; as `lockWhere` does, the read runs again under the locks it
already holds until its row count stops growing. The held rows cannot change
or leave meanwhile, so an equal count is an equal set: with nothing committed
in between, that is two statements. On MySQL and MariaDB the read examines,
and locks, every row of the index range it reads, the caller's rows its row
policy hides included, as `lockWhere` does, and without an index that keeps it
inside the caller's rows it is refused with the same
`RestApiBulkWriteUnsupportedError`, naming the index to add.

Two transactions that each check the totals and then insert are not kept
apart by shared locks alone. On PostgreSQL both inserts go through. On MySQL
and MariaDB each insert waits for the other transaction's lock on the range,
and the database fails one of them as a deadlock
(`RestApiWriteConflictError`, `details.reason` `deadlock`), to be retried. When such
saves must take turns, have each lock one row that governs the set first (the
account or workspace the rows belong to, with `lockByIds`), then read the
totals: the second save waits for the first to commit, and its totals include
the first save's row.

### A lock's row policy reads current rows

A row policy usually decides visibility through other tables: a `whereExists`
over the caller's membership, a `whereIn` over grants. In `lockByIds` and
`lockWhere`, every SELECT nested in the locking read's conditions takes a
shared lock of its own: `FOR SHARE` on PostgreSQL, `LOCK IN SHARE MODE` on
MySQL and MariaDB, whatever the lock's `lockMode`. That covers the row policy's
subqueries at any depth, written as callbacks, over builders, over read-only
builders, inside a `where` group, or over another resource's `scopedQuery`
(the derived table and the read of it), and any subquery a filter or another
`knexQueryFiltering` hook adds, and the SELECTs in the join conditions of a
subquery that joins (`onExists`, an `onIn` over a subquery, one inside an `on`
group, a raw clause's bound subquery) and its joined derived tables. Existing
policies need no change.

One shape is left out: the members of a set operation. A subquery written as
`union`, `unionAll`, `intersect` or `except` cannot take a lock clause on
PostgreSQL, so each member SELECT stays a plain read; the SELECTs nested inside
a member still lock. On PostgreSQL a plain SELECT in a locking read's
conditions already reads the latest committed rows at READ COMMITTED. On MySQL
and MariaDB under REPEATABLE READ a member's own rows are read from the
transaction's snapshot and are not kept locked, so a deciding row a member reads
directly can change before commit. Where that matters there, write the policy
as separate `whereExists`/`whereIn` subqueries joined with `orWhere` instead of
a `union`.

```js
// The policy is unchanged. In a lock its subquery takes FOR SHARE (LOCK IN SHARE MODE on MySQL and MariaDB).
await api.use(RowPolicyPlugin, {
  policies: {
    member: ({ query, context, column }) => {
      query.whereExists(function () {
        this.select(1).from('memberships')
          .whereColumn('memberships.workspace_id', column('workspace_id'))
          .where('memberships.user_id', context.userId)
      })
      return true
    }
  }
})
```

A locking read reads the latest committed rows, so the lock decides from the
membership and grant rows as they are now. A plain subquery inside a locking
read does not: under REPEATABLE READ on MySQL and MariaDB it answers from the
snapshot of the transaction's first plain read, so before 3.1.10 a member
removed since that read still locked and read the rows, and a grant added,
revoked or moved since was ignored. The shared lock also waits for a
transaction that is changing a deciding row, and keeps those rows unchanged
until this transaction ends, so the decision holds as long as the lock does.

The lock is shared on purpose. A shared lock is enough to read the deciding
rows as last committed and to keep their writers out until commit. An exclusive
one (`FOR UPDATE`) would also make every other lock that reads the same
membership or grant row wait, so the locks of one workspace's members would run
one at a time. With the shared lock, two locks that decide from the same rows
run at once, a transaction that changes one of those rows waits until they
commit, and a lock waits for a transaction that has changed one and not yet
committed. As with any shared lock, two transactions that each lock through the
policy and then write the same deciding row deadlock, and the database fails
one of them: change a membership or grant in a transaction that does not lock
through it, or retry.

The deciding rows are therefore locked until commit, and a change to a
membership or grant waits for the locks that read it. On MySQL and MariaDB a
locking subquery locks every row it examines, and the gaps between them, so
give the policy's subqueries an index that finds the deciding rows directly
(the membership's workspace and user, the grant's user and project); a
subquery over a whole table, such as a `scopedQuery` of a resource without
ownership, locks all of its rows. The rows a subquery examines are those its
plan walks, not those it returns: a subquery that reads through another
owner's table by a link (a module's definition by its id, say) and filters by
the owner after the walk locks the rows of every owner its index range
crosses, and the planner may scan a nested table whole when the caller's owner
holds most of its rows. Write such a policy so each nested read uses an index
that leads with the owner, or keep the walk out of the lock: lock the rows,
then check the linked rows with a read of their own. On MySQL and MariaDB a
read-only builder (a `scopedQuery`, or `readOnlyQueryBuilder`'s) can name that
index itself: `forceIndex(...names)` makes the table it reads, inside its
derived table for a `scopedQuery`, use the named indexes, so the nested read
examines only the owner's range, as in
`query.whereIn(column('id'), paths.forceIndex('idx_paths_workspace').select('p.unit_id'))`.
It takes plain index names only and sets the hint once; PostgreSQL and SQLite
have no index hints, and there it throws a `TypeError`. With MariaDB's `innodb_snapshot_isolation`
on, a deciding row written since the transaction's snapshot may fail the lock
with errno 1020 (`ER_CHECKREAD`) rather than be read as committed, and on
PostgreSQL at REPEATABLE READ or SERIALIZABLE a deciding row changed or
deleted since the snapshot fails it as a serialization failure (`40001`); both
reach the caller as `RestApiWriteConflictError`, the driver's error as its
cause: retry the transaction.

PostgreSQL's default READ COMMITTED gives each statement the rows committed
when it began, so there a plain subquery missed a change only when the lock
waited: a writer that held the row and also revoked its grant committed during
the wait, and PostgreSQL rechecked the row against the grant as it was. With
the lock, the subquery waits for that writer and reads what it committed. A
PostgreSQL statement still finds no row committed after it began, so a grant
added, or moved onto a row, while the lock waits is not seen by that
statement: `lockWhere` reads again under its locks until no new row appears
and finds it; `lockByIds` answers as of its statement and leaves that row out.

A SELECT the database refuses a lock clause on stays a plain read, and the
SELECTs nested in it still lock: on PostgreSQL one with `DISTINCT`,
`GROUP BY`, `HAVING`, an aggregate, an outer join or a set operation; on MySQL
and MariaDB one with a set operation. A subquery written as raw SQL text
(`whereRaw('exists (select …)')`) keeps its text, so write a policy's
subqueries with the builder (`whereRaw('exists ?', [builder])` locks the
builder). SQLite takes no row locks, and nothing changes there. `claim` never
waits for a lock, so its subqueries stay plain reads, as do those of every
read that takes no lock, a selection write's scope (`patchWhere`,
`deleteWhere`) and a `scopedQuery` with `purpose: 'lock'` included.

### Lock mode

`FOR UPDATE` on PostgreSQL also blocks the foreign key checks of other
transactions: inserting a row that references a locked row, or changing a
reference to point at it, waits until the lock is released. When the
transaction will not change the locked rows' primary key, or any unique column
a foreign key references, pass `lockMode: 'noKeyUpdate'` to `lockByIds`,
`lockWhere`, `claim` or `patchWhere`. PostgreSQL then takes `FOR NO KEY UPDATE`
(`FOR NO KEY UPDATE SKIP LOCKED` for `claim`). Other transactions still cannot
update, delete or lock those rows, but they can insert and change rows that
reference them, also through this library, whose writes check a belongs-to
parent with `FOR KEY SHARE` on PostgreSQL. A many-to-many link to a locked row
still waits. The default, `'update'`, keeps
`FOR UPDATE`. MySQL, MariaDB and SQLite have no such mode and take the locks in
the table above for either value.

```js
await api.transaction(async transaction => {
  // Child rows that reference these accounts can still be inserted meanwhile.
  await api.resources.accounts.lockByIds({ ids, lockMode: 'noKeyUpdate', transaction }, context)
  await api.resources.accounts.patchWhere({ filters: { status: 'open' }, data: { balance_checked_at: new Date() }, lockMode: 'noKeyUpdate', transaction }, context)
})
```

A check that only reads rows and needs them unchanged until the transaction
ends (a membership that must stay active while a document is filed under it)
passes `lockMode: 'share'` to `lockByIds` or `lockWhere`, or to `aggregate`
for their totals. PostgreSQL takes
`FOR SHARE`, and MySQL and MariaDB `LOCK IN SHARE MODE`: other transactions
still read the rows and take shared locks on them, so concurrent checks do not
queue behind each other, but an update, a delete or an exclusive lock of the
rows waits until the transaction ends. A shared lock is for reading only: never
update or delete a row in the transaction that holds it shared. When two
transactions hold the same row shared and each then writes it, each waits for
the other, and the database ends the deadlock by failing one of them. Lock a
row you will write with `'update'` from the start. On SQLite a shared lock
takes the write lock, as the other modes do. `claim` and `patchWhere` refuse
`'share'`, since a claimed row is taken to be worked on and `patchWhere` writes
its rows. Any other value fails with `RestApiValidationError` before a
statement runs.

```js
await api.transaction(async transaction => {
  // Other filings may check the same membership at once; a change to it waits until this commits.
  await api.resources.memberships.lockByIds({ ids: [membershipId], lockMode: 'share', transaction }, context)
  await api.resources.filings.post({ data: filing, transaction }, context)
})
```

## Lock versions

`lockVersionField` names a stored, non-nullable integer field with a `defaultTo`
(or `required`, so every create sets it) that the library advances on every update: single `patch` and `put`, every many-row patch and
upsert merge set it to `column + 1` in the UPDATE itself. Callers cannot set it,
and a `put` need not repeat it.

```js
await api.addResource('orders', {
  schema: {
    status: { type: 'string', required: true },
    lock_version: { type: 'integer', defaultTo: 0 }
  },
  lockVersionField: 'lock_version'
})
```

Combine it with `onlyIf` for compare-and-set updates (see
[many-row writes](27-many-row-writes.md#options)). It is separate from
`versionField`, the revision token of [HTTP validators](22-version-field-migrations.md):
the field may not be the id, the `versionField`, a relationship, or have
getters, setters or a storage serializer. AnyAPI storage refuses it.

## System contexts

Some work legitimately spans every owner: nightly reports, imports, cleanup
jobs. Give it a system context instead of a context with forged scope values.
One write under a system context would cover every owner's rows in one
transaction that holds all their locks until it commits, so a job uses the
system context to find its units of work and then runs each under that owner's
context, one transaction each:

```js
import { createSystemContext, isSystemContext } from 'json-rest-api'

const finder = createSystemContext('close the month: find workspaces with open entries', { jobId })
const workspaceIds = []
for (let number = 1, hasMore = true; hasMore; number++) {
  const { data, meta } = await api.resources.entries.aggregate({
    groupBy: ['workspace_id'],
    measures: { open: { count: '*' } },
    queryParams: { filters: { status: 'open' }, page: { size: 100, number } }
  }, finder)
  workspaceIds.push(...data.map(group => group.workspace_id))
  hasMore = meta.page.hasMore
}
for (const workspaceId of workspaceIds) {
  await api.resources.entries.patchWhere({
    filters: { status: 'open' }, data: { status: 'closed' }
  }, { session: { workspaceId } })
}
```

The groups are paged (at most `queryMaxLimit` per page; a larger `page.size` is
capped, as `query` caps it), so the job reads every
page before it writes: closing a workspace's entries would otherwise remove its
group and shift the pages after it. Each `patchWhere` owns its transaction and
changes one workspace's rows in the same few statements however many there are.

`createSystemContext(reason, values)` returns a context marked with a private
symbol. Object spread keeps the marker, so contexts the library derives from it
stay system contexts; serialization drops it, so request input can never carry
it. `reason` is required and appears in diagnostics.

With a system context:

- autofilter applies no ownership filters, and creates must set every ownership
  field explicitly (NULL creates a shared row);
- row policies receive `system: true` and decide what it means for them;
- permission checks run as usual; `isSystemContext(context)` lets them tell;
- a response's to-one links are read for visibility, one read per linked type,
  as for any context, except a link to a table resource with no row policy and
  no `knexQueryFiltering` hook of the app's own (on that resource or the whole
  API) whose column a declared foreign key protects (`references` on the field,
  or the resource's `foreignKeys`): the context sees every row of the target,
  and the key keeps the link from pointing at a missing one, so it needs no
  read. Any context sees every row of such a target that has no ownership
  fields either, so its links need no read in any context (since 3.1.8);
  outside a system context an owned target's links are still read. SQLite
  enforces foreign keys only on connections that turn them on, so there every
  link is read;
- a write's belongs-to link to such a target is not checked with a read either:
  the foreign key checks the target, and locks it, when the write stores the
  link, and a missing target fails with the foreign key's refusal, which the
  library answers as the check would: `not_found`, `Cannot create relationship
  to non-existent <type> with id <id>` (the id where one record gave it). A target whose resource has a `checkPermissions` hook, and a
  parent whose revision the write advances, are still read (and on SQLite every
  link is);
- `aggregate` may group by, and count distinct, a hidden ownership field, so a
  job can find its units of work, then run each under a context for that owner,
  as the example above does.

A context with `system: true` but no marker throws
`REST_API_SYSTEM_CONTEXT_FORGED`. Create system contexts only in server code
that has already decided the work may see every owner's rows; never from
request input.
