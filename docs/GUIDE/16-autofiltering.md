---
title: "Autofiltering"
chapter: 16
chapter_label: "16"
---

# 16. Autofiltering

The `AutoFilterPlugin` provides declarative dataset scoping for `json-rest-api`.

It does one job:

- resolve scope values from request/runtime context
- apply those values as automatic filters
- stamp scoped fields on create
- preserve scoped fields on replace
- reject inconsistent scoped-field updates

It does **not** define authentication, roles, or permissions.

## Overview

Autofiltering is useful whenever a resource should be constrained by one or more persisted fields:

- `workspace_id`
- `user_id`
- `workspace_id + user_id`
- any other application-defined scope field

The plugin is generic. It does not assume:

- `context.auth`
- `authenticated`
- `admin`
- JWTs
- sessions

Your application decides where scope values come from. The plugin only consumes configured resolver functions.

## Runnable workspace example

Insert these three blocks into the [starting script](03-running-example.md)
after installing storage and before starting the server, on a fresh database.
They also work with canonical storage after its normal initialization. The
remaining examples below are configuration alternatives and fragments.

```javascript
import { AutoFilterPlugin } from 'json-rest-api'

await api.use(AutoFilterPlugin, {
  resolvers: { workspace: ({ context }) => context.session?.workspaceId },
  presets: { workspace: { filters: [{ field: 'workspace_id', resolver: 'workspace' }] } }
})
await api.addResource('projects', {
  schema: {
    name: { type: 'string', required: true },
    workspace_id: { type: 'string', required: true, indexed: true }
  },
  autofilter: 'workspace'
})
await api.resources.projects.createKnexTable()
const workspaceContext = workspaceId => ({ session: { workspaceId } })
```

Supply trusted application context as the second argument. Here the workspace
values are illustrative; a server should derive them from its authenticated
request context.

```javascript
const acmeProject = await api.resources.projects.post({
  data: { name: 'Roadmap' }, format: 'plain'
}, workspaceContext('acme'))
await api.resources.projects.post({
  data: { name: 'Other workspace' }, format: 'plain'
}, workspaceContext('other'))
const acmePage = await api.resources.projects.query({
  format: 'jsonapi', queryParams: { page: { number: 1, size: 10 } }
}, workspaceContext('acme'))
console.log(acmeProject.workspace_id, acmePage.data, acmePage.meta.pagination.total)
```

The created record has `workspace_id: 'acme'`. The page contains only Roadmap
and its total is 1, even though another workspace has a stored project.

```javascript
const replacedProject = await api.resources.projects.put({
  id: acmeProject.id, data: { name: 'Updated roadmap' }, format: 'plain'
}, workspaceContext('acme'))
const otherPage = await api.resources.projects.query({ format: 'plain' }, workspaceContext('other'))
console.log(replacedProject.workspace_id, otherPage.data.map(project => project.name))
```

PUT supplies the complete writable record, with the scoped workspace field
injected by the plugin. The record remains in acme, and the other workspace
still sees only its own project. Explicitly submitting a different workspace
value rejects; omitting required application scope context also rejects.

## Installation

```js
import { JsonRestApi } from 'json-rest-api'
import {
  RestApiPlugin,
  RestApiKnexPlugin,
  AutoFilterPlugin
} from 'json-rest-api'

const api = new JsonRestApi({ name: 'scoped-api' })

await api.use(RestApiPlugin)
await api.use(RestApiKnexPlugin, { knex })

await api.use(AutoFilterPlugin, {
  resolvers: {
    workspace: ({ context }) => context.session?.workspaceId,
    user: ({ context }) => context.subject?.id,
  },

  presets: {
    public: { filters: [] },

    workspace: {
      filters: [
        { field: 'workspace_id', resolver: 'workspace' }
      ]
    },

    user: {
      filters: [
        { field: 'user_id', resolver: 'user' }
      ]
    },

    workspace_user: {
      filters: [
        { field: 'workspace_id', resolver: 'workspace' },
        { field: 'user_id', resolver: 'user' }
      ]
    }
  }
})
```

Install `AutoFilterPlugin` before adding resources that declare `autofilter`:
installing it after such a resource throws, naming the resource, because that
resource's scoping would never be compiled.

## Storage Backends

`AutoFilterPlugin` works with either database storage plugin:

- `RestApiKnexPlugin` for resources backed by normal database tables
- `RestApiAnyapiKnexPlugin` for logical resources backed by AnyAPI canonical storage

A `JsonRestApi` instance has one storage engine. Install either storage plugin, then install `AutoFilterPlugin`. If an application keeps core resources in normal tables and user-defined resources in AnyAPI, create one `JsonRestApi` instance for each storage engine. Each instance owns its resources and autofilter configuration.

Autofilter definitions always use logical schema field names. The selected storage plugin translates those fields to normal table columns or AnyAPI canonical slots.

### Workspace Scoping with AnyAPI

AnyAPI's `tenantId` is fixed when `RestApiAnyapiKnexPlugin` is installed. It identifies the metadata and canonical-storage namespace; it is not a per-request workspace value. For one AnyAPI instance serving multiple application workspaces, use a stable internal `tenantId` and persist `workspace_id` on every workspace-scoped resource:

```js
import { JsonRestApi } from 'json-rest-api'
import {
  RestApiPlugin,
  RestApiAnyapiKnexPlugin,
  AutoFilterPlugin
} from 'json-rest-api'

const api = new JsonRestApi({ name: 'form-data-api' })

await api.use(RestApiPlugin)
await api.use(RestApiAnyapiKnexPlugin, {
  knex,
  tenantId: 'application'
})

await api.use(AutoFilterPlugin, {
  resolvers: {
    workspace: ({ context }) => context.session?.workspaceId
  },
  presets: {
    workspace: {
      filters: [
        { field: 'workspace_id', resolver: 'workspace' }
      ]
    }
  }
})

await api.addResource('form_123', {
  schema: {
    id: { type: 'id' },
    workspace_id: { type: 'string', required: true, indexed: true },
    customer_name: { type: 'string', required: true },
    subscribed: { type: 'boolean' }
  },
  autofilter: 'workspace'
})
```

In this arrangement:

- `tenantId: 'application'` selects one fixed AnyAPI metadata and canonical-storage namespace. Do not derive it from request context.
- `workspace_id` isolates application workspaces. `AutoFilterPlugin` stamps it on writes and filters by it on reads. `indexed: true` gives it an indexed slot, so a workspace's reads seek its own records instead of reading every workspace's (see [indexes](#indexes)).
- A trusted resolver supplies the current workspace. Do not resolve it directly from an unverified request field.
- User-defined forms with different schemas need distinct resource names within the AnyAPI namespace, such as `form_123` and `form_456`. Put the workspace autofilter on each resource.
- Workspaces may use the same logical resource when they share its schema; `workspace_id` still keeps their records separate.

## Resource Configuration

Apply a preset by name:

```js
await api.addResource('projects', {
  schema: {
    id: { type: 'id' },
    name: { type: 'string', required: true },
    workspace_id: { type: 'string', required: true },
    user_id: { type: 'number', required: true }
  },
  autofilter: 'workspace_user'
})
```

Use a preset with extra filters:

```js
await api.addResource('documents', {
  schema: {
    id: { type: 'id' },
    workspace_id: { type: 'string', required: true },
    user_id: { type: 'number', required: true },
    locale: { type: 'string', required: true }
  },
  autofilter: {
    preset: 'workspace_user',
    filters: [
      {
        field: 'locale',
        resolve: ({ context }) => context.requestState?.locale
      }
    ]
  }
})
```

Use inline filters with no preset:

```js
await api.addResource('reports', {
  schema: {
    id: { type: 'id' },
    account_id: { type: 'string', required: true }
  },
  autofilter: {
    filters: [
      {
        field: 'account_id',
        resolve: ({ context }) => context.scopeValues?.accountId
      }
    ]
  }
})
```

Declare a public resource explicitly:

```js
await api.addResource('system_settings', {
  schema: {
    id: { type: 'id' },
    key: { type: 'string', required: true },
    value: { type: 'string', required: true }
  },
  autofilter: 'public'
})
```

If a resource has no `autofilter` setting, the plugin does nothing for that resource.

## Shared Rows

Reference data that every owner reads, such as default categories, can live in
the same table as owned rows. Mark the filter `shared: true`; a NULL value in
its field then marks a shared row. The field must be `nullable`.

```js
await api.use(AutoFilterPlugin, {
  resolvers: { workspace: ({ context }) => context.session?.workspaceId },
  presets: {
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
```

- Reads (`query`, `get`, includes, `aggregate`, `scopedQuery`) see the owner's
  rows and the shared rows.
- Many-row writes, `lockByIds`, `lockWhere`, `claim` and `scopedQuery` with purpose
  `'bulk-write'`, `'lock'` or `'claim'` see only the owner's rows.
- Single `patch`, `put` and `delete` of a shared row fail as `forbidden`, and so
  does a create whose optional owner value resolves to NULL.
- Shared rows are created and changed with a system context (below).

`shared` must be `true` or `false` (the default).

## Unique Values Within an Owner

A bare `unique: true` compares the rows of every owner. On table storage it is a
one-column index, so a workspace creating a name another workspace holds is
refused, and the refusal tells it that another record holds the value. As this
is rarely what an owned resource means, `addResource` logs a warning for each
such field (never for the ownership field itself), naming both owner-scoped
forms, and registers the resource as declared. For a value unique within each
owner, put the ownership field in the key:

```js
// Table storage: a unique index on the owner and the value.
await api.addResource('projects', {
  schema: {
    name: { type: 'string', required: true },
    workspace_id: { type: 'string', required: true }
  },
  autofilter: 'workspace',
  indexes: [{ columns: ['workspace_id', 'name'], unique: true }]
})

// AnyAPI storage: a unique key scoped by the owner.
await api.addResource('projects', {
  schema: {
    name: { type: 'string', required: true, unique: { scope: ['workspace_id'] } },
    workspace_id: { type: 'string', required: true }
  },
  autofilter: 'workspace'
})
```

A second `Roadmap` in one workspace fails with `RestApiUniqueViolationError`
(409): on table storage `details.fields` names `workspace_id` and `name`, on AnyAPI
`details.field` names `name`. Another workspace's `Roadmap` is stored.

Shared rows hold NULL in the ownership field. SQLite, PostgreSQL, MySQL and
MariaDB treat NULLs in a unique index as distinct, so on table storage such an
index constrains owned rows only: two shared rows may hold one name, unless,
on PostgreSQL 15 and later, the index sets `nullsDistinct: false` (see
[NULLs in a unique key](21-schema-and-migrations.md#nulls-in-a-unique-key)). On
AnyAPI a NULL scope value is a scope of its own, so shared rows are unique among
themselves.

## System Contexts

Work that legitimately spans every owner, such as nightly reports or imports,
uses a context from `createSystemContext(reason, values)`:

```js
import { createSystemContext } from 'json-rest-api'

const context = createSystemContext('rebuild search index')
const everyProject = await api.resources.projects.queryAll({}, context)
await api.resources.categories.post({ data: { name: 'General', workspace_id: null } }, context)
```

For a system context the plugin applies no ownership filters, and creates
must set every autofilter field explicitly (NULL creates a shared row on a
`shared` filter; a missing value fails with `system_ownership_required`). The
context carries a private marker that request input cannot produce. A context
that sets `system: true` without it throws `REST_API_SYSTEM_CONTEXT_FORGED`.
See [system contexts](34-scoped-reads-and-locks.md#system-contexts).

## Runtime Behavior

### Query Scoping

Collection queries automatically receive all configured filters.

For a `workspace_user` resource:

```js
await api.resources.projects.query(
  { format: 'jsonapi' },
  {
    session: { workspaceId: 'acme' },
    subject: { id: 101 }
  }
)
```

behaves like:

```sql
SELECT * FROM projects
WHERE workspace_id = 'acme'
  AND user_id = 101
```

### Indexes

`AutoFilterPlugin` creates no index. Every scoped query, count, single-record
read, many-row write and lock filters by the autofilter fields, so without an
index each one reads every owner's rows of the resource, a cost that grows with
the other owners' data:

- On AnyAPI storage, declare each autofilter field `indexed: true`. It then
  takes an indexed slot, whose `(tenant_id, resource, slot)` index serves the
  filter. A field stored without it keeps its plain slot until
  `moveAnyApiFieldSlot` moves it (see
  [AnyAPI indexed fields](21-schema-and-migrations.md#anyapi-indexed-fields)).
- On table storage, declare an index whose columns are the autofilter fields in
  the order the filters use them, then the default sort column, such as
  `indexes: [{ columns: ['workspace_id', 'user_id', 'id'] }]` for
  `workspace_user` in the default `id` order (put the resource's `defaultSort`
  columns in place of `id`). With the sort column last, a page of 20 reads about
  20 index entries in either direction; without it, the database reads and
  sorts every row the owner has before cutting the page.

### Single-Record Scoping

`get`, `put`, `patch`, and `delete` operate on the already-scoped dataset.

If a record is outside the current scope, it behaves as not found.

### Create-Time Stamping

On `POST`, scoped fields are injected automatically when missing.

Example:

```js
await api.resources.projects.post({
  document: {
    data: {
      type: 'projects',
      attributes: {
        name: 'Roadmap'
      }
    }
  },
  format: 'jsonapi'
}, {
  session: { workspaceId: 'acme' },
  subject: { id: 101 }
})
```

Stored attributes:

```js
{
  name: 'Roadmap',
  workspace_id: 'acme',
  user_id: 101
}
```

### Replace/Update Consistency

On `PUT`:

- missing scoped fields are injected so replacement stays consistent
- mismatched scoped fields are rejected

On `PATCH`:

- omitted scoped fields stay omitted
- explicitly provided mismatched scoped fields are rejected

## Relationship-Aware Scoping

Autofiltering also affects relationship validation: a write checks the related
resources it links to with one scoped read per target type, whatever the number
of targets, and that read applies the target's own filters (see
[hooks and lifecycle](13-hooks-and-lifecycle.md#relationship-and-many-row-composition)).

So this will fail if the referenced project is outside scope:

```js
await api.resources.tasks.post({
  document: {
    data: {
      type: 'tasks',
      attributes: { title: 'Cross-scope task' },
      relationships: {
        project: {
          data: { type: 'projects', id: '123' }
        }
      }
    }
  },
  format: 'jsonapi'
}, {
  session: { workspaceId: 'workspace-a' },
  subject: { id: 101 }
})
```

### Many-to-Many Pivots

The pivot resource of a `manyToMany` relationship (its `through`) cannot have
ownership fields; registering one, before or after the resources that link
through it, throws on either storage. On table storage, link writes insert
pivot rows with the two keys only, so the owner value would be missing, and
the pivot's own filter would then hide those links from relationship reads and
includes. Canonical (AnyAPI) storage keeps links in its own link table, not as
pivot rows, so the pivot's filter would limit no membership at all. Put
`autofilter` on the two linked resources instead: relationship reads and writes
check the linked records through their own filters, so a caller cannot link or
see a record outside its scope. A pivot with `autofilter: 'public'` (no
filters) is allowed.

## Missing Scope Values

By default, each filter is required, which is the safe setting for a tenant or
owner field:

```js
{
  field: 'workspace_id',
  resolver: 'workspace',
  required: true // the default; a caller with no workspace is refused
}
```

If a resolver of a required filter returns `undefined` or `null`, the plugin
refuses the call, on reads and writes alike, with a `RestApiResourceError` of
subtype `forbidden` and code `REST_API_AUTOFILTER_CONTEXT`. `null` is no owner:
it would match, and stamp, ownerless rows. Over HTTP the refusal answers 403
with its message, its code and `meta.subtype: 'forbidden'`, and no field (a
write's error also carries `meta.transactionOutcome`); a Socket.IO
subscription answers its code and message.

```text
'projects' records belong to an owner, and none was found for this caller (autofilter resolver 'workspace')
```

To make a filter optional, set `required: false`. When the resolver then returns
`undefined`, reads skip that filter, and skipping it does not narrow anything:
on a tenant field such as `workspace_id`, a caller with no workspace reads every
workspace's rows. Every write of that resource throws the same error instead:
`post`, `put`, `patch`, `delete`, many-row writes and upserts, relationship
writes, `lockByIds`, `lockWhere`, `claim` and `scopedQuery` with purpose
`'bulk-write'`, `'lock'` or `'claim'`. A system context still writes, naming
the owner explicitly. A many-row write throws it before it checks its rows,
ids or filters, so a malformed batch gets this error, not field errors.

With `required: false`, a resolver returning `null` is the owner value NULL:
reads and writes see only rows whose field is NULL. On a `shared` filter those
are the shared rows, which such a caller reads and cannot write.

```js
{
  field: 'workspace_id',
  resolver: 'workspace',
  required: false // no workspace: read every workspace, write none
}
```

Keep tenant and owner filters required. Use `required: false` only for a filter
whose absence is meant to show every row, and refuse callers without the value
in a `checkPermissions` hook when they must not see them all.

## BelongsTo Foreign Keys

If the scoped field is a `belongsTo` foreign key with an alias, the plugin works through the JSON:API relationship shape.

Example:

```js
user_id: {
  type: 'number',
  belongsTo: 'users',
  as: 'user'
}
```

The plugin will stamp or validate:

```js
data.relationships.user.data.id
```

instead of treating it as a direct client-owned attribute.

When the scoped field is the id field of a `belongsToPolymorphic`, the plugin checks
`data.relationships.<name>.data.id`, and the row stays scoped by that id; the linked
type is not pinned. Scope the polymorphic type field too when the owner's type must
also come from the context, and the plugin checks `data.relationships.<name>.data.type`.

## Storage Mapping

Autofiltering uses the compiled storage adapter automatically.

So this works correctly:

```js
workspace_id: {
  type: 'string',
  storage: { column: 'workspace_key' }
}
```

The plugin scopes using the logical field name, while Knex filtering uses the mapped storage column.

## Introspection Helpers

The plugin exposes light runtime inspection helpers:

```js
api.autofilter.getConfig()
api.autofilter.getScopeConfig('projects')
```

Example:

```js
api.autofilter.getScopeConfig('projects')
// {
//   preset: 'workspace_user',
//   filters: [
//     { field: 'workspace_id', resolver: 'workspace', required: true, shared: false },
//     { field: 'user_id', resolver: 'user', required: true, shared: false }
//   ]
// }
```

## Design Boundary

`AutoFilterPlugin` is intentionally narrower than an auth plugin.

It owns:

- dataset scoping
- scoped-field stamping
- scoped-field consistency

It does **not** own:

- authentication meaning
- role policy
- admission checks
- permissions like `authenticated` or `owns`

That logic belongs in higher layers or custom `checkPermissions` hooks.
