---
title: "Row policies"
chapter: 17
chapter_label: "17"
---

# 17. Row policies

`RowPolicyPlugin` is the server-side visibility seam for resources whose readable rows depend on more than a fixed equality filter.

Use it when the database must decide which rows are visible **before** it sorts, counts, or paginates them. Typical examples are:

- a user may see records assigned directly to them or to one of their teams
- a manager may see an organisation unit and all of its descendants
- access is granted through a membership or permission table
- several domain packages contribute different ways to make a row visible

A row policy is not a client filter and is not post-processing. It changes the SQL query that selects the resource.

## The problem it solves

This is unsafe and paginates the wrong dataset:

```js
const page = await api.resources.organisation_units.query({
  queryParams: { page: { number: 1, size: 20 } },
  format: 'jsonapi'
}, context)

page.data = page.data.filter((unit) => canSeeUnit(context, unit))
```

The database chose 20 rows before `canSeeUnit()` ran. If only two of those rows are visible, the caller receives a two-row page even when later matching rows exist. Counts, cursors, relationship data, and included children can also disagree with the filtered result.

With a row policy, visibility is part of the database query:

```js
await api.use(RowPolicyPlugin, {
  policies: {
    organisationUnitsVisible: organisationUnitVisibilityPolicy
  }
})

await api.addResource('organisation_units', {
  schema: organisationUnitSchema,
  rowPolicy: 'organisationUnitsVisible'
})
```

The effective order is:

```text
request context
      │
      ▼
client filters + mandatory row policy
      │
      ▼
sorting
      │
      ▼
pagination / count
      │
      ▼
JSON:API response
```

The page size and count now describe the visible dataset.

## Choosing the right mechanism

| Requirement | Use |
| --- | --- |
| The caller asks to filter by a public search field | Normal `queryParams.filters` / `searchSchema` |
| Every row must match one or more context-derived persisted fields, and those fields should be stamped on writes | [`AutoFilterPlugin`](16-autofiltering.md) |
| Visibility needs `OR`, `EXISTS`, joins, hierarchy traversal, or domain-composed SQL | `RowPolicyPlugin` |
| The caller may perform an action such as update, approve, or delete | Permission hooks, usually in addition to a row policy |
| A response-only field must be calculated | Computed fields or query projections |

`AutoFilterPlugin` and `RowPolicyPlugin` can be installed together. Their predicates are combined with the other query filters. Autofilter remains the better choice for simple workspace ownership because it also stamps and validates writes. A row policy is deliberately read-oriented and does not stamp `POST` data.

## Installation

Install the REST plugin, one supported Knex storage plugin, and then the row-policy plugin. Install `RowPolicyPlugin` before adding resources that declare `rowPolicy`; installing it after such a resource throws, naming the resource. Resources without `rowPolicy` may be added before it.

The following example starts with an `api` that already has `RestApiPlugin` and
one of `RestApiKnexPlugin` or `RestApiAnyapiKnexPlugin` installed, as described in
[initial setup](01-getting-started.md). Use a fresh database for this example.
The policy code is the same for both storage modes:

```javascript
import { RowPolicyPlugin } from 'json-rest-api'

await api.use(RowPolicyPlugin, {
  policies: {
    workspaceMember: ({ query, context, column, value }) => {
      const workspaceId = context.session?.workspaceId
      if (!workspaceId) return false

      query.where(
        column('workspace_id'),
        value('workspace_id', workspaceId)
      )
      return true
    }
  }
})
```

`column()` and `value()` translate logical schema fields and values through the
active storage adapter, including canonical slots.

## Resource configuration

### Registered policy

Registered policies are preferred for shared or package-owned behavior:

```javascript
await api.addResource('documents', {
  schema: {
    id: { type: 'id' },
    title: { type: 'string', required: true },
    workspace_id: { type: 'string', required: true }
  },
  rowPolicy: 'workspaceMember',
  tableName: 'documents'
})
await api.resources.documents.createKnexTable()
```

The string must match a function in `RowPolicyPlugin`'s `policies` option. Unknown names fail while the resource is being added.

Create two documents in one workspace and one in another. Supply trusted
application context separately from the call parameters:

```javascript
const acmeContext = { session: { workspaceId: 'acme' } }
const otherContext = { session: { workspaceId: 'other' } }
for (const title of ['Alpha', 'Beta']) {
  await api.resources.documents.post({
    data: { title, workspace_id: 'acme' }, returning: 'none'
  }, acmeContext)
}
await api.resources.documents.post({
  data: { title: 'Other workspace', workspace_id: 'other' }, returning: 'none'
}, otherContext)

const acmePage = await api.resources.documents.query({
  format: 'jsonapi',
  queryParams: { sort: 'title', page: { number: 1, size: 1 } }
}, acmeContext)
const otherPage = await api.resources.documents.query({}, otherContext)
const deniedPage = await api.resources.documents.query({})

console.log(acmePage.data[0].attributes.title) // Alpha
console.log(acmePage.meta.pagination.total) // 2, before the page limit
console.log(otherPage.data.map(document => document.title)) // ['Other workspace']
console.log(deniedPage.data) // []: no workspace in the caller context
```

These inserts explicitly supply `workspace_id`. This policy does not stamp or
validate ownership on writes; use autofilter and write permissions for that
contract. The example demonstrates read visibility, counts and missing-context
denial.

### Inline policy

An inline function is supported for a policy that belongs to one resource:

```js
await api.addResource('personal_notes', {
  schema: {
    id: { type: 'id' },
    body: { type: 'string', required: true },
    owner_id: { type: 'string', required: true }
  },
  rowPolicy: ({ query, context, column, value }) => {
    const subjectId = context.subject?.id
    if (!subjectId) return false

    query.where(column('owner_id'), value('owner_id', subjectId))
    return true
  }
})
```

Omitting `rowPolicy`, or setting it to `false`, leaves that resource unrestricted by this plugin.

Every read of the resource runs its policy's filter, so index the columns a policy
filters by (`workspace_id` and `owner_id` above), as for
[autofilter fields](16-autofiltering.md#indexes); the plugin creates no index.

## The policy contract

A policy receives one object:

| Property | Meaning |
| --- | --- |
| `query` | The active query builder. Add the mandatory visibility predicate to this builder. |
| `context` | The original operation context, including application-owned identity/session values. |
| `scopeName` | The resource currently being selected. For includes, this is the child resource. |
| `tableName` | The table name or active query alias for this selection. |
| `queryPurpose` | Why the selection is running; see the table below. |
| `system` | `true` for a context made by `createSystemContext`. The policy decides whether system work sees every row. |
| `db` | The active Knex connection or transaction. Use it to build subqueries. |
| `isAnyApi` | `true` when the AnyAPI storage path is active. |
| `column(field, options?)` | Translate and qualify a logical field. |
| `value(field, rawValue, options?)` | Translate a value for a logical field. |
| `storageAdapter` | The current resource's storage adapter. Prefer `column()` and `value()` for normal policy code. |
| `api` | The API instance. This is mainly useful for AnyAPI descriptor lookup in storage-specific subqueries. |

`column()` accepts an optional object:

```js
column('owner_id')
column('id', { scopeName: 'users', alias: 'visible_users' })
column('status', { alias: null }) // translated but deliberately unqualified
```

The active resource's default qualifier and storage adapter are fixed when the policy hook begins. Calling `column()` later from a Knex grouping callback therefore still targets the table or alias of that query, even after the surrounding hook has returned. This applies to normal Knex and AnyAPI queries. A `scopeName` option translates the field through that resource's storage adapter, and qualifies the column with the scope name, not that resource's table (its `tableName`, or `any_records` on AnyAPI storage). When the policy reads another resource in a subquery, give that subquery the scope name as its alias, or pass the alias it uses with the `alias` option.

`value()` accepts the same `scopeName` option:

```js
value('owner_id', context.subject.id)
value('status', 'active', { scopeName: 'projects' })
```

### Required return value

Every invocation must make an explicit decision:

- return `true` after applying the intended predicate
- return `false` to deny all rows
- throw when the request context itself is invalid and the request should fail

Any other return value is a `REST_API_ROW_POLICY_CONTRACT` error and the query does not run. This makes a missing `return`, an unfinished branch, or a mistakenly omitted decision fail closed.

This is the policy function's contract, not a hook's. A `knexQueryFiltering` handler's `false` denies nothing and does not skip the policy: every filtering handler runs. A `checkPermissions` handler's `false` refuses the operation as forbidden. See [hook return values](13-hooks-and-lifecycle.md#return-values).

```js
function assignedTeamPolicy ({ query, context, column, value }) {
  const teamIds = context.subject?.teamIds

  if (!Array.isArray(teamIds) || teamIds.length === 0) {
    return false
  }

  query.whereIn(
    column('team_id'),
    teamIds.map((id) => value('team_id', id))
  )

  return true
}
```

Do not return the Knex builder. Knex builders are thenable; returning one from an async policy can execute it accidentally. Mutate `query`, then return the boolean decision.

### Group `OR` branches

Client filters, autofilters, and row policies share one query. Group a policy that contains `OR` so it cannot change the meaning of earlier predicates:

```js
function documentVisibilityPolicy ({ query, context, column, value }) {
  const subjectId = context.subject?.id
  const teamIds = context.subject?.teamIds || []
  if (!subjectId) return false

  query.where(function documentVisibilityGroup () {
    this.where(column('owner_id'), value('owner_id', subjectId))

    if (teamIds.length > 0) {
      this.orWhereIn(
        column('team_id'),
        teamIds.map((id) => value('team_id', id))
      )
    }
  })

  return true
}
```

Do not add an ungrouped top-level `orWhere()` from a mandatory policy.

## Query purposes and lifecycle coverage

Policies are reused for the resource selections that define externally visible data:

| `queryPurpose` | Selection |
| --- | --- |
| `collection` | Top-level collection query, before sorting and pagination. In both storage modes a counted numbered page copies this filtered builder for its count, so the policy runs once per page and the total counts the rows it allows. |
| `aggregate` | The records a resource `aggregate()` call groups and measures (a locking aggregate, with `lockMode`, uses `lock`). |
| `single` | Minimal lookup used by `get`, and by existing-record preflights for `put`, `patch`, and `delete`. |
| `include` | A target resource loaded into JSON:API `included` data. |
| `search-join` | A related resource used by a cross-resource or polymorphic search, reference filter, or reference sort, including intermediate search path segments. |
| `relationship-identifiers` | Child identifiers attached to a relationship, including has-many and AnyAPI many-to-many links. |
| `relationship-validation` | The targets of one type a write payload links to, by their IDs (the read that also locks the to-one targets the write stores), or a scoped lookup retaining database ID equality. |
| `relationship-parent` | The parent of a relationship route such as `getRelated`. |
| `report` | A `scopedQuery()` builder with the default purpose. |
| `bulk-write` | The visible ids a many-row patch or delete may change, and `scopedQuery({ purpose: 'bulk-write' })`. |
| `lock` | The rows `lockByIds()` and `lockWhere()` lock, and the rows a locking `aggregate({ lockMode })` totals, in the locking read itself. A policy that joins other tables is refused here, as for `claim`. Each subquery the policy adds takes a shared lock (`FOR SHARE`, `LOCK IN SHARE MODE` on MySQL and MariaDB), so the lock decides from the rows it reads as last committed and keeps them until the transaction ends: see [A lock's row policy reads current rows](34-scoped-reads-and-locks.md#a-locks-row-policy-reads-current-rows). |
| `claim` | The candidate rows `claim()` takes. A policy that joins other tables is refused here, because the database would lock the joined rows too. |
| `unspecified` | A custom call to the lower-level query-filtering seam did not provide a purpose. |

The important invariant is not the label. It is that the predicate is attached before any limit, offset, cursor boundary, per-parent include limit, or count is evaluated.

A row policy cannot see the row an upsert merges into, so `postMany` refuses
`onConflict: { action: 'merge' }` on a resource with a row policy.

Treat `queryPurpose` as diagnostic context, not as permission to weaken a policy. A policy should normally add the same visibility predicate for every purpose. If an advanced policy uses a purpose-specific SQL shape, each branch must enforce equivalent visibility and must be tested independently; never skip a predicate for counts, includes, identifiers, or relationship validation.

Relationship identifier visibility is part of the statement that reads the
linkage, with the target's query permissions and filtering hooks applied to it.
Default linkage, cut at the include limit, takes one statement per relationship
for the parents a read returns. Three reads are batched instead. An uncapped
to-many list (every `getRelationship`, and default linkage with `limit: null`)
is read 1,000 identifiers a statement, in pages by a key unique per row. On
AnyAPI an uncapped many-to-many list reads its link rows per 100 parents, 1,000
rows a statement. In both storage modes, a many-to-many collection include that
is not cut per parent (it has no limit, or the database has no window
functions) maps its targets back to their parents 1,000 pairs a statement. The
reads of one request that do not depend on each other (each relationship's
linkage, and a page's count beside the page) go out together, at most 4 at
once, each on a pool connection of its own; inside a transaction they run one
after another, in order, on its connection. The hooks run for each statement, with the caller's
authorization and transaction context. Always attach the complete predicate to
the supplied builder; a request-level "already applied" flag must not skip
later queries. Keep ordering, pagination and include limits in their
operation/resource settings. Visibility hooks add row predicates and retain the
query's selected ID and mandatory constraints. Their invocation count is not a
per-request or per-record contract.

Regular and polymorphic belongs-to includes load each target type's records
in one query, however many there are, with target permission and filtering
hooks applied under `queryPurpose: 'include'`. A long id list is bound as one
parameter on PostgreSQL and SQLite, so it stays within their parameter limits;
MySQL and MariaDB have none. SQL projection callbacks run for each query.
Nested collection includes run after all targets have been collected, so a
global collection limit applies to the complete set.

Relationship validation reads each target type's IDs in one query, bound the
same way. Its query context has no individual `id` and no parent client
filters. Retain the selected ID and scope predicates; filtering supplies an ID
subquery, and the outer read selects the targets' IDs, locking the to-one
targets the write stores. For a target resource with a `checkPermissions` hook
it selects complete minimal records instead, and the hook receives each
target's ID and minimal record, once per distinct identifier. Link writers do
not run target response GET hooks. See the [migration steps](33-migrating-to-v2.md#relationship-target-validation).

A long ID list in a collection, include or linkage read is bound in one
statement rather than split: PostgreSQL uses an array predicate and SQLite a
JSON1 ID subquery; their policies and projections still run before the original
sort and limit. MySQL and MariaDB send the list as a plain `IN (...)` written
into the statement text, so the only bound on its length is the server's
`max_allowed_packet` (64 MiB by default on MySQL 8, 16 MiB on MariaDB): a
statement over it fails. Where requests can carry very long ID lists (the
linkage of a write body, for one), bound them in the application. The batched reads above are the exception. A to-many
`getRelationship` lists the whole membership in one response, without paging,
however many statements read it.
Apply predicates using the supplied query/context rather than assuming the
internal ID constraint is always a Knex `whereIn` value array.

The identifier selection uses `DISTINCT` so predicate joins do not multiply its
returned ID rows. The library retains the input linkage order and occurrences
after visibility filtering. A permission or filter failure in a later batch
rejects the read rather than returning a partial set. No visibility results are
shared between calls, resource types or tenant APIs.

### Collections and counts

Offset pagination applies the same mandatory policy to the data query and its count. This remains true when the caller supplies no `filters` object.

Cursor predicates are added after the row policy, so the cursor moves through visible rows rather than through a page that will later be filtered.

Related search rows are filtered inside each joined selection. A hidden related
name cannot match a search or contribute to its count. A visible primary record
can still match its own attributes in an OR search when its related row is hidden
or absent. These selections check the target's `query` permission and use the
caller's authorization and transaction context, without inheriting the primary
resource's client filters. Explicit permission or query-hook failures reject the
query. Keep mandatory policy predicates active for `search-join` too.

Built-in filters on a belongs-to foreign key, its relationship alias, or a
polymorphic ID/type pair also require a visible target. A hidden or missing
reference behaves as null when evaluating the declared filter operator. This
applies to `actualField`, `oneOf` and joined target fields as well as direct
filters. Comparisons retain the stored column's type and collation. Custom
`applyFilter` callbacks still own the visibility of any related SQL they write;
the library cannot infer relationships from arbitrary custom predicates.

Built-in sorting on these reference fields and their aliases uses the same
visibility boundary, including `defaultSort`. Hidden and absent references
share a null sort value; later fields and the primary ID resolve ties. Ordering,
cursor comparisons and cursor values all use the same visible value, so a
hidden target's ID cannot appear in pagination metadata or links. Visible values
retain their storage column's type and collation. Target lookup predicates use
`search-join`, the current caller and the caller's transaction.

For HTTP null filters, send `filter[field][json]=null`; plain
`filter[field]=null` is the literal string. Generated links preserve typed nulls
and arrays using this explicit JSON form.

### Single records and writes

An existing row outside the policy behaves as not found for `get`, `patch`, and `delete`. Existing-record `put` authorization uses the same scoped minimal lookup.

The policy does not stamp or validate new `POST` attributes. Use schema validation, write hooks, and `AutoFilterPlugin` for write ownership. A row policy also does not replace action permissions: being able to see a record does not necessarily mean the caller may edit or delete it.

A caller may therefore create a record the policy then hides from them (a viewer of `group-a` creating a task with `access_group: 'group-b'`). With `returning: 'minimal'` the record is stored and the answer carries only its type and id; with `returning: 'none'` it is stored and nothing is returned. With `returning: 'full'` the write reads the record back through the policy, finds nothing and fails with a `not_found` `RestApiResourceError` (404 over HTTP), and the record is not stored. A write is stored exactly when it answers without an error.

### Includes and relationship data

The target resource's policy is used when the framework loads:

- included belongs-to, has-one, has-many, many-to-many, and polymorphic targets
- has-many, has-one and many-to-many relationship identifiers
- nested includes
- per-parent windowed include queries
- a relationship target during write validation

These secondary reads also check the target resource's `query` action permission.
A permission denial rejects the read, whereas a row policy filters individual
rows. Default relationship identifiers are subject to the same permission check
as requested includes. The target permission context retains caller auth and
transaction, with target scope/schema and no inherited parent ID or filters.

Regular-storage many-to-many reads also apply the pivot resource's permission and
policy to membership before standard/windowed include limits and linkage. AnyAPI
uses tenant-scoped canonical links for these associations, not pivot rows, so a
pivot's row policy could not limit membership there: on AnyAPI, registering a
many-to-many relationship whose `through` resource declares `rowPolicy`, before
or after the resources that link through it, throws. Leave the pivot without a
row policy and put policies on the two linked resources, whose visibility
canonical membership reads already apply. Pivot query permission hooks are not
applied to canonical links either.

Both storage backends apply include ordering and limits after target visibility.
`include: { strategy: 'window', limit: 2, orderBy: ['name'] }` selects up to two
visible children for each parent. The default/`standard` strategy does the same
on a database with window functions; without them it applies a global limit to
the included target set, where a shared many-to-many child counts once and
remains linked to every selected parent it belongs to. Duplicate physical links
do not consume extra slots, and hidden children never count toward a limit.
Sparse fields and SQL query projections retain the configured strategy. Reverse
polymorphic collections follow the same rules. Included linkage lists the
selected subset, and a list the limit cut carries `meta: { hasMore: true, limit }`
(plain records: `_relationshipMeta`); use the relationship/related endpoint
to read or paginate the full visible membership.

Filtering the parent resource does not automatically define child visibility. Put `rowPolicy` on every child resource that has its own visibility rule.

Relationship routes preserve the caller's trusted context when they invoke the target resource. Filters, sorting, and pagination supplied for a related-resource request are applied to that target query; they are deliberately withheld from the preliminary parent-visibility lookup. This keeps a target-only filter from being misinterpreted as a parent field while still enforcing the parent's policy.

## Hierarchies and recursive CTEs

A recursive common table expression (recursive CTE) is a temporary query result that can refer to itself. For a tree, it starts with one or more roots and repeatedly follows `parent_id` until no more children are found.

Conceptually:

```text
manager's unit
    ├── child
    │     └── grandchild
    └── child
```

The CTE produces the set `{ manager's unit, child, grandchild, child }`. The outer resource query then keeps rows whose id is in that set. The recursion happens in SQL before pagination; it is not recursive JavaScript and it does not load the whole tree into memory.

### Normal-table Knex example

```js
function organisationUnitVisibilityPolicy ({
  query,
  context,
  db,
  column,
  value,
  isAnyApi,
  storageAdapter
}) {
  const rootUnitId = context.subject?.managedOrganisationUnitId
  if (!rootUnitId) return false

  if (isAnyApi) {
    return applyAnyApiOrganisationUnitPolicy({
      query,
      context,
      db,
      column,
      value,
      storageAdapter
    })
  }

  const visibleUnitIds = db
    .withRecursive('visible_units', ['unit_id'], (cte) => {
      cte
        .select('id as unit_id')
        .from('organisation_units')
        .where('id', value('id', rootUnitId))
        .unionAll(function descendantUnits () {
          this
            .select('child.id as unit_id')
            .from('organisation_units as child')
            .join('visible_units as visible', 'child.parent_id', 'visible.unit_id')
        })
    })
    .select('unit_id')
    .from('visible_units')

  query.whereIn(column('id'), visibleUnitIds)
  return true
}
```

This example assumes an acyclic organisation-unit tree. Enforce the tree invariant in writes and add the indexes described below.

### AnyAPI hierarchy branch

Simple policies need no backend branch. A raw recursive CTE does, because AnyAPI stores logical fields in canonical slots and multiple resources share the canonical table.

The policy constrains every CTE leg by tenant and resource through the resource's storage adapter, which already holds its physical table, slots and scope, so building the query reads nothing:

```js
function applyAnyApiOrganisationUnitPolicy ({
  query,
  context,
  db,
  column,
  value,
  storageAdapter
}) {
  const rootUnitId = context.subject?.managedOrganisationUnitId
  if (!rootUnitId) return false

  const table = storageAdapter.getTableName()
  const idColumn = storageAdapter.translateColumn('id')
  const parentColumn = storageAdapter.translateColumn('parent_id')

  const visibleUnitIds = db
    .withRecursive('visible_units', ['unit_id'], (cte) => {
      const root = cte
        .select(`root.${idColumn} as unit_id`)
        .from({ root: table })
        .where(`root.${idColumn}`, value('id', rootUnitId))
      storageAdapter.applyResourceScope(root, 'root')
      root.unionAll(function descendantUnits () {
        this
          .select(`child.${idColumn} as unit_id`)
          .from({ child: table })
          .join('visible_units as visible', `child.${parentColumn}`, 'visible.unit_id')
        storageAdapter.applyResourceScope(this, 'child')
      })
    })
    .select('unit_id')
    .from('visible_units')

  query.whereIn(column('id'), visibleUnitIds)
  return true
}
```

Pass `storageAdapter` from the outer policy call if you split the implementation into helpers. Do not reuse normal-table names or assume a particular AnyAPI slot: resolve AnyAPI's physical table and slot names from the storage adapter at query construction time. Avoid `api.anyapi.registry.getDescriptor` in a policy: the policy runs for every filtered statement (the collection, its count, each include and each batch of linkage ids), and each call copies the whole descriptor from the registry's cache, or reads the registry tables once more than `cacheSize` resources across tenants share it, and makes the policy asynchronous.

For very large or frequently queried trees, a closure table can be a better model. A closure table stores ancestor/descendant pairs explicitly, turning traversal into an indexed `EXISTS` or join at the cost of more complex writes.

Recommended indexes for an adjacency-list tree are:

- the resource primary key
- `parent_id`
- every membership or permission-table foreign key used by the policy

Each level of the recursion joins the children on `parent_id`; without an index there, each level reads every record of the resource, about depth × rows in all. On table storage, declare `parent_id` with `indexed: true`. On AnyAPI, a plain slot has no index and the scan covers every record of that tenant's resource: declare the field as a belongs-to (`parent_id: { type: 'id', belongsTo: 'organisation_units' }`), whose slot is always indexed, or with `indexed: true` (see [AnyAPI indexed fields](21-schema-and-migrations.md#anyapi-indexed-fields)); a field already stored in a plain slot moves to an indexed one with `moveAnyApiFieldSlot`.

Inspect the query plan on the production database; recursive queries that are fast on a small fixture can still need database-specific tuning.

## Composing visibility without package cycles

`RowPolicyPlugin` deliberately owns query timing and logical-field translation. It does not know which domain package grants access.

When several packages can grant visibility, the package that owns the resource can own a small contributor registry:

```js
const contributors = new Map()

export function registerOrganisationUnitVisibility ({ id, apply }) {
  if (!id || typeof apply !== 'function') {
    throw new Error('Visibility contributors require an id and apply function')
  }
  if (contributors.has(id)) {
    throw new Error(`Duplicate organisation-unit visibility contributor '${id}'`)
  }
  contributors.set(id, apply)
}

export function organisationUnitVisibilityPolicy (policyContext) {
  if (contributors.size === 0) return false

  policyContext.query.where(function visibilityContributors () {
    for (const [id, apply] of contributors) {
      this.orWhere(function oneVisibilityGrant () {
        const result = apply({ ...policyContext, query: this })

        if (result === false) {
          this.whereRaw('1 = 0')
        } else if (result !== true) {
          throw new Error(
            `Visibility contributor '${id}' must return true or false`
          )
        }
      })
    }
  })

  return true
}
```

Each contributor synchronously adds one grouped SQL grant and returns `true`, or returns `false` when it grants nothing for this request. A `false` contributor becomes an always-false branch; an omitted return fails the request. Do not return a promise from a Knex grouping callback.

The package ownership is then:

```text
organisation-units package
  owns the resource
  owns the contributor registry
  sets rowPolicy: 'organisationUnitsVisible'

safety package
  depends on organisation-units
  registers the safety-manager descendant grant

organisation-units package does not import safety
```

For example, the safety package can register at application boot:

```js
registerOrganisationUnitVisibility({
  id: 'safety-manager-descendants',
  apply: ({ query, context, db, column }) => {
    const subjectId = context.subject?.id
    if (!subjectId) return false

    query.whereExists(function safetyManagerGrant () {
      this
        .select(db.raw('1'))
        .from('safety_manager_visible_units as visible')
        .where('visible.user_id', subjectId)
        .whereColumn('visible.organisation_unit_id', column('id'))
    })

    return true
  }
})
```

Here `safety_manager_visible_units` may be a normal table, a view, or a query backed by a recursive CTE. The important part is that the grant becomes SQL on the organisation-unit query before pagination.

This registry is an application/domain composition pattern, not a second filtering engine. Register contributors during boot, reject duplicate ids, and do not mutate the registry while requests are running.

## Inspection

The plugin exposes compiled configuration without exposing function source:

```js
api.rowPolicies.getConfig()
// { policies: ['workspaceMember', 'organisationUnitsVisible'] }

api.rowPolicies.getScopeConfig('organisation_units')
// { policy: 'organisationUnitsVisible', source: 'registry' }

api.rowPolicies.getScopeConfig('public_settings')
// null
```

Inline policies report `policy: '<inline>'` and `source: 'inline'`.

## Security rules

1. Derive identity and scope values from trusted context, not unverified filter/query parameters.
2. Return `false` from the policy, or throw, when required identity is missing. Never silently skip the predicate.
3. Group every policy-owned `OR` expression.
4. Use `column()` and `value()` for logical fields.
5. Constrain tenant and resource columns in every raw AnyAPI subquery or CTE leg.
6. Put policies on child resources too; a parent policy does not imply child visibility.
7. Keep action authorization in permission hooks. Row visibility alone is not permission to mutate.
8. Test allowed and denied rows in an interleaved order so post-pagination filtering cannot accidentally pass.
9. Test counts, subsequent pages, cursors, includes, relationship identifiers, and relationship writes.
10. Treat a policy error as a request failure. Do not catch it and retry without the policy.
11. Decide from `context`, not from database session state, in a policy that must hold inside one transaction. Within
    an `api.transaction`, a link check (a write's check of a row it links to, or a response's check of a to-one link) is
    answered from the transaction's earlier check of the same row when it would send the same statement. A `SET`, a
    `RESET`, any statement that calls `set_config` (such as `select set_config('app.user_id', '7', true)`, which a
    PostgreSQL row security policy or a policy's raw SQL may read) and any statement that assigns a MySQL or MariaDB
    user variable (`select @app_user := 7`, `select ... into @app_user`) make the next check read again. Session state
    that a function or procedure the statement calls changes is not seen, nor is a table the policy reads only through
    a view or a function. A transaction that changes state of that kind must not count on a later link check to refuse
    a row it has already linked. See
    [Link checks within a transaction](35-migrating-to-v3.md#link-checks-within-a-transaction-316).

## Testing recipe

A useful regression fixture inserts rows in this order:

```text
allowed 1
denied 1
allowed 2
denied 2
allowed 3
```

Then request page size 2 and assert:

- page 1 is `allowed 1`, `allowed 2`
- page 2 is `allowed 3`
- total is 3
- a cursor from page 1 reaches only `allowed 3`
- direct `get`, `patch`, and `delete` of `denied 1` behave as not found
- included children and relationship identifiers omit denied targets
- a relationship write cannot reference a denied target
- missing identity returns no rows or the documented context error
- the same suite passes with `RestApiKnexPlugin` and `RestApiAnyapiKnexPlugin`

Do not seed all allowed rows together and all denied rows together. That arrangement can hide the exact paginate-then-filter bug this feature is meant to prevent.

## Migration checklist

When replacing post-query filtering:

1. Identify the resource that owns the list query.
2. Move the visibility decision into a named row policy.
3. Keep the public resource/filter definition unchanged unless it truly needs a new client-facing filter.
4. Delete the in-memory filter only after pagination, count, include, and relationship tests pass.
5. Add the policy to dynamically loaded child resources with independent visibility rules.
6. Run the suite once with normal Knex storage and once with AnyAPI.
7. Inspect production query plans and add hierarchy/membership indexes.
8. Keep permission hooks for create/update/delete actions.

The end state is one resource-owned visibility contract, applied consistently by the storage layer before pagination.
