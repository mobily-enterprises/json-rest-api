---
title: "API reference"
---

# JSON REST API - Complete API Reference

This reference provides comprehensive documentation for all methods, parameters, and features available in the json-rest-api library.

## Current contract

This reference describes the v3 API. See the migration guides
([to v2](GUIDE/33-migrating-to-v2.md), [to v3](GUIDE/35-migrating-to-v3.md)) and
[backend limits](GUIDE/30-backend-capabilities.md) before upgrading.

Pass method controls in the first `params` object and application information in
the optional second context object. POST/PUT/PATCH accept exactly one input key:
`data` for plain resource values, or `document` for a JSON:API document. Both keys
together are rejected, even if one value is undefined. Direct attribute shorthand
and the removed `inputRecord` parameter are rejected. A plain field named `data`
belongs inside the `data` argument and does not select JSON:API input.

`format: 'plain' | 'jsonapi'` selects only the output representation.
Programmatic calls default to `plain`. POST/PUT/PATCH use
`returning: 'none' | 'minimal' | 'full'`, defaulting to `full`. `full` adds a
GET of the written record after the write, inside its transaction, with that
GET's hooks, permission checks and statements (see
[the hook order](#complete-hook-execution-order)); `minimal` and `none` skip
that GET, so choose one of them where the caller does not read the answer. Per-call options
override configured resource/plugin defaults. The built-in HTTP connectors
select JSON:API with full write responses independently of these defaults;
resource deletion and relationship mutations return no content.
Boolean representation/return aliases are removed and rejected.

The input key and output format are independent:

```javascript
// Plain input and a plain result: an ordinary repository needs no JSON:API types.
async function renameArticle (id, title, context) {
  return api.resources.articles.patch({ id, data: { title } }, context)
}

// Plain input with a JSON:API response.
const wireResponse = await api.resources.articles.patch({
  id: '42', data: { title: 'Revised' }, format: 'jsonapi'
})

// JSON:API input with a plain response.
const plainResult = await api.resources.articles.patch({
  id: '42',
  document: { data: { type: 'articles', id: '42', attributes: { title: 'Revised' } } },
  format: 'plain'
})
```

All combinations use the same permissions, validation, hooks, storage and
transaction lifecycle. Full-response preparation still runs before a write
commits. The HTTP connectors pass JSON:API request bodies as `document` and
select JSON:API output; there is no separate programmatic CRUD implementation.

Write documents may contain object-valued top-level `meta`, `links` and `jsonapi`
members. Hooks can inspect them on the normalized `context.inputRecord`; they
are not stored attributes. `errors` and `included` are rejected for writes:
compound writes and JSON:API extensions are not enabled by accepting a document.

On a resource configured with `versionField`, PUT/PATCH/DELETE and relationship
writes accept an `expectedVersion` string; unconditional writes may omit it.
POST does not accept that condition. See [version-field migrations](GUIDE/22-version-field-migrations.md)
for version-field configuration and the separate opt-in
[HTTP validators](#http-validators). Many-row writes refuse versioned resources; a
[`lockVersionField`](GUIDE/34-scoped-reads-and-locks.md#lock-versions) with
`onlyIf` gives them compare-and-set instead.

Read calls can borrow raw Knex transactions. Library writes must use the handle
from `api.transaction` when grouping operations; they reject unmanaged raw
transactions. Context is application-owned but enriched during each call, so use
a separate context for each enlisted operation. See [transaction support](#transaction-support).

## Table of Contents

1. [API setup and runtime](#api-setup-and-runtime)
2. [Core API Methods](#core-api-methods)
   - [QUERY - Retrieve Collections](#query---retrieve-collections)
   - [GET - Retrieve Single Resource](#get---retrieve-single-resource)
   - [POST - Create Resource](#post---create-resource)
   - [PUT - Replace Resource](#put---replace-resource)
   - [PATCH - Update Resource](#patch---update-resource)
   - [DELETE - Remove Resource](#delete---remove-resource)
   - [AGGREGATE - Grouped Totals](#aggregate---grouped-totals)
3. [Data-Access Methods](#data-access-methods)
   - [scopedQuery - Scoped Read-Only Builder](#scopedquery---scoped-read-only-builder)
   - [distinctValues - Distinct Values by Index Skip](#distinctvalues---distinct-values-by-index-skip)
   - [queryAll - Every Matching Record](#queryall---every-matching-record)
   - [Many-Row Writes](#many-row-writes)
   - [lockByIds, lockWhere and claim - Row Locks](#lockbyids-lockwhere-and-claim---row-locks)
   - [System Contexts](#system-contexts)
4. [Relationship Methods](#relationship-methods)
   - [getRelated - Retrieve Related Resources](#getrelated---retrieve-related-resources)
   - [getRelationship - Retrieve Relationship Identifiers](#getrelationship---retrieve-relationship-identifiers)
   - [postRelationship - Add to Relationship](#postrelationship---add-to-relationship)
   - [patchRelationship - Replace Relationship](#patchrelationship---replace-relationship)
   - [deleteRelationship - Remove from Relationship](#deleterelationship---remove-from-relationships)
5. [Hook System](#hook-system)
   - [Complete Hook Execution Order](#complete-hook-execution-order)
   - [Hook Context Objects](#hook-context-objects)
6. [Query Features](#query-features)
   - [Filtering](#filtering)
   - [Sorting](#sorting)
   - [Pagination](#pagination)
   - [Sparse Fieldsets](#sparse-fieldsets)
   - [Including Related Resources](#including-related-resources)
7. [Configuration Options](#configuration-options)
   - [HTTP validators](#http-validators)
8. [Schema Configuration](#schema-configuration)
9. [Error Handling](#error-handling)
10. [Advanced Features](#advanced-features)

---

## API setup and runtime

Import `JsonRestApi` from `json-rest-api`. Create an instance, await each plugin
installation, then register resources before accepting requests.

```js
const api = new JsonRestApi({ name: 'catalog', logger: applicationLogger })
await api.use(RestApiPlugin)
await api.use(RestApiKnexPlugin, { knex })
await api.addResource('books', bookOptions)
```

The [quickstart](QUICKSTART.md) supplies a complete setup with imports and schemas.
`name` and `logger` are optional. The logger accepts `trace`, `debug`, `info`,
`warn`, `error` and `fatal` methods; omitted methods are silent. Configure log
formatting and filtering in your logger. A failed write (`Error in <METHOD> method`)
and a connector's failed request (`HTTP request error`, `Fastify request error`)
are logged at `info` when the library refused the caller, a `RestApi…Error`
answered with a 4xx (validation, not found, forbidden, a conflict, a unique
violation, a record still referenced, a failed precondition); anything else, a
500 or 503, a database or other foreign error (even one carrying a 4xx status),
is logged at `error`. A logger without `info` drops the refusals. Old `log` and `logging` options reject,
and so does any other option, with a `TypeError` naming it.

Install `RestApiPlugin` and the storage plugin before the first `addResource`:
a resource added earlier never gets its schema compiled or its storage set up,
so installing either plugin after it throws, naming the resources already added.

| Member | Contract |
| --- | --- |
| `api.use(plugin, options?)` | Installs a named plugin after checking dependencies; resolves to the API. `options` must be an object when given: `null`, a string or an array is refused with `RestApiValidationError` (`RestApiPlugin: options must be an object (got null)`) |
| `api.addResource(name, options?)` | Registers a unique resource, runs setup hooks and resolves to that resource |
| `api.resources[name]` | The registered resource object and its methods |
| `api.customize({ hooks, methods, vars, helpers })` | Adds global hooks, shared resource methods and API defaults; resolves to the API |
| `api.runHooks(event, context?)` | Runs global handlers sequentially; resolves to `false` if one stops the list, otherwise `true`. A handler registered with `guard: true` runs even after an earlier one stopped the list. For security lists `false` never stops the list: `knexQueryFiltering` and `subscriptionFilters` run every handler, and permission and `transport:request` lists refuse with a forbidden `RestApiResourceError` ([return values](GUIDE/13-hooks-and-lifecycle.md#return-values)) |
| `api.vars`, `api.helpers` | Defaults inherited by resource vars and helpers |
| `api.release()` | Available after `RestApiPlugin`. Runs the `release` hook, in which the storage plugin destroys its Knex instance, and resolves to nothing. With `RestApiAnyapiKnexPlugin`'s `ownsKnex: false` (default `true`) the Knex instance is left open for the host to close |

Resource options include schemas and plugin configuration, plus local `hooks`,
`methods`, `vars` and `helpers`. Resource methods receive the runtime argument
object, not positional data arguments; see [writing plugins](GUIDE/29-writing-plugins.md).
Global setup hooks run before resource-local operation hooks are registered.

Shared resource methods require their resource as the receiver. Keep calls such
as `api.resources.books.get(params, context)` intact, or bind the resource when
passing a method as a callback. Local vars/helpers override inherited defaults;
`Object.keys` lists local entries only. Shared method replacements apply to
resources without their own local override.

Await setup sequentially. Setup failure is not rolled back; discard that instance
and correct its configuration before starting again. Registration and
`customize()` do not migrate stored data or rebuild arbitrary schema mutations.

`RestApiPlugin`, `ExpressPlugin`, `FastifyPlugin`, `CorsPlugin`, `LabelPlugin`,
`PositioningPlugin`, `BulkOperationsPlugin` and `SocketIOPlugin` check their
options when installed: an option name the plugin does not take is refused with
the names it takes (the first six also suggest the likely one meant), and a
known option with a wrong type or range is refused naming the option and what
it takes. The storage plugins check the `knex` instance (and on AnyAPI
`tenantId`, `registry`, `onSchemaChanged` and `schemaCheckInterval`), and
`AutoFilterPlugin` and `RowPolicyPlugin` that their resolvers and policies are
functions; these four do not refuse other names. AnyAPI's `tenantId` defaults to
`'default'` (an empty one too), which is for a single-tenant application: every
API on the same canonical tables that leaves it out shares that tenant's
resources and records, so give each tenant's API its own `tenantId`. In TypeScript, `api.use` takes
the options type of the eight plugins above and of the two storage plugins by
the plugin's name, so a misspelt or wrongly typed option of theirs is a compile
error. A missing dependency names the plugin to install first, for example
`install RestApiKnexPlugin or RestApiAnyapiKnexPlugin first`. Plugins whose
behaviour is set while a resource is declared refuse to install after one:
`RestApiPlugin`, the storage plugins, `BulkOperationsPlugin` and `LabelPlugin`
after any resource, `AutoFilterPlugin` and `RowPolicyPlugin` after one that
declares `autofilter` or `rowPolicy`, and `FileHandlingPlugin` after
`ExpressPlugin` with uploads on; `PositioningPlugin` installed late checks the
resources already added as it checks later ones.

### Connector options

| Option | Connector | Default | Behavior |
| --- | --- | --- | --- |
| `app` | Fastify | required | The Fastify instance the routes are registered on |
| `mountPath` | both | `''` | Path prefix of every API route; starts with `/` |
| `publicBaseUrl` | both | `''` | Public URL prefix for generated links ([URL management](GUIDE/25-url-management.md)) |
| `strictContentType` | both | `true` | Refuse write bodies that are not JSON:API or JSON with 415 |
| `handle404` | both | `true` | Answer unknown paths under `mountPath` with a JSON:API 404 |
| `httpValidators` | both | `false` | ETag and If-Match support |
| `requestSizeLimit` | Express | `'1mb'` | JSON body limit: a byte count or a size such as `'500kb'` (Fastify: `fastify({ bodyLimit })`) |
| `enableFileUploads`, `fileParser`, `fileParserOptions` | Express | on with `FileHandlingPlugin`, `'busboy'` | Multipart uploads ([file uploads](GUIDE/26-file-uploads.md)) |
| `router` | Express | its own | An Express router of the host's to carry the API routes |
| `middleware.beforeAll` | Express | none | Middleware functions run on API paths before the request hooks and body parsing |

`api.http.express.mount(app, path?)` mounts the routes on an Express app; a
plugin can add middleware that runs after the routes and before the 404 answer
with `api.http.express.beforeNotFound(middleware)`.

### TypeScript resources and hooks

The existing registration call infers ordinary attribute types on its returned
resource. Install the REST/storage plugins first, as in JavaScript:

```ts
const books = await api.addResource('books', {
  schema: {
    title: { type: 'string', required: true },
    pages: { type: 'number', nullable: true }
  }
})

await books.patch({ id: '1', data: { pages: 412 } })
// Type error: pages is numeric, not a string.
// await books.patch({ id: '1', data: { pages: 'long' } })

const book = await books.get({ id: '1' })
// title: string | undefined; visibility and sparse fieldsets can omit it.
const title = book.title
```

`ResourceSchema` describes built-in field declarations. For reusable schemas,
retain literal options with `as const satisfies ResourceSchema`.
`InferInput<typeof schema>` and `InferOutput<typeof schema>` can replace manually
duplicated attribute interfaces. Input properties remain optional: defaults and
hooks can supply required persisted fields. Computed fields are excluded from
input, and hidden fields from inferred output. Resource result types keep output
properties optional for permissions and projections. The public resource ID is
always `id`; inferred registration also omits a declared physical `idProperty`.
An ID property known only as a dynamic string needs an explicit resource model.
Optional stored fields without `required: true` or `nullable: false` also include
SQL `null` in their output type. Input `null` still requires `nullable: true`.

```ts
import type { ResourceSchema, InferInput, InferOutput } from 'json-rest-api'

const schema = {
  title: { type: 'string', required: true },
  pages: { type: 'number' }
} as const satisfies ResourceSchema

type BookInput = InferInput<typeof schema>
type BookFields = InferOutput<typeof schema>
```

Inference describes built-in CRUD with the standard API defaults (`plain`,
`full`). Literal resource-level `format` and `returning` options are inferred,
as are per-call overrides. Arbitrary plugin installations, API-level defaults,
`vars` mutations and replaced methods are not inferred. Keep an explicit resource
map when using those features, dynamic schema enrichment, relationship fields or
custom transformations:

```ts
import { JsonRestApi } from 'json-rest-api'
import type { ResourceCoreMethods } from 'json-rest-api'

interface BookFields { title: string; displayTitle: string }
interface BookInput { title?: string }
type Books = ResourceCoreMethods<BookFields, BookInput, 'books', 'jsonapi'>
const api = new JsonRestApi<{ books: Books }>()
```

The explicit map remains authoritative for both returned handles and
`api.resources`. Awaited registration does not grow the static type of an existing
`api.resources` registry. Without an explicit map, keep the inferred returned
handle. Resource-local method overrides use the general runtime declarations
instead of pretending the overridden methods still perform built-in CRUD.

Attribute inference omits inline belongs-to backing fields; it does not generate
relationship result trees. Use the existing `RelationshipMethods` and explicit
input/output fields for relationships, separately declared polymorphic backing
fields and managed version-field input restrictions. Callback/serializer output
is `unknown` unless supplied explicitly. Inferred values describe public
representations, not every accepted coercion or every database constraint.
Nested object schemas use existing schema instances, not a new nested-schema DSL.

`RuntimeResourceOptions` describes built-in resource settings. Plugin extensions
can declare an intersection with their own option interface and pass that typed
configuration, retaining a precise resource map where the plugin changes fields
or methods. This does not require a runtime wrapper.

Known hooks receive phase-specific editor guidance, including library-owned
read-only fields and permission/enrichment context references. Use
`RuntimeCustomization<AppContext>` or the optional second `JsonRestApi` type
argument to describe custom application state. `HookHandler<Event, AppContext>`
types an individual known hook; `RuntimeHook<PluginContext>` describes a custom
plugin hook. These declarations do not freeze context or replace runtime
validation. See the [hook recipes and editor guidance](GUIDE/13-hooks-and-lifecycle.md).

## Core API Methods

### QUERY - Retrieve Collections

Retrieves a collection of resources with support for filtering, sorting, pagination, and relationship inclusion.

#### Method Signature
```javascript
const result = await api.resources[resourceType].query(params, context)
```

#### Parameters

All parameters are passed within a single `params` object:

```javascript
{
  queryParams: {
    include: Array,      // Relationship paths to include
    fields: Object,      // Sparse fieldsets
    filters: Object,     // Filter conditions
    sort: Array,         // Sort fields
    page: Object         // Pagination parameters
  },
  format: String,          // 'plain' (default) or 'jsonapi'
  transaction: Object,   // Database transaction object
  pageSizeLimit: Number  // Server code only: this call's largest page size
}
```

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `queryParams` | Object | No | Query parameters container |
| `queryParams.include` | Array | No | Relationship paths to include (e.g., `['author', 'comments.user']`) |
| `queryParams.fields` | Object | No | Sparse fieldsets - keys are resource types, values are comma-separated field names |
| `queryParams.filters` | Object | No | Filter conditions based on searchSchema configuration |
| `queryParams.sort` | Array | No | Sort fields, prefix with '-' for DESC (e.g., `['title', '-created-at']`) |
| `queryParams.page` | Object | No | Pagination parameters |
| `queryParams.page.number` | Number | No | Page number (1-based, offset pagination) |
| `queryParams.page.size` | Number | No | Items per page |
| `queryParams.page.after` | String | No | Cursor for forward pagination |
| `queryParams.page.before` | String | No | Cursor for backward pagination |
| `format` | String | No | `'plain'` or `'jsonapi'`; uses the configured default when omitted |
| `transaction` | Object | No | Database transaction object |
| `pageSizeLimit` | Number | No | A positive integer replacing the resource's `queryMaxLimit` for this call, so server code reading every row can use larger pages. HTTP and Socket.IO never pass it, so their page sizes stay capped |

#### Return Value

**JSON:API Mode (format: 'jsonapi'):**
```javascript
{
  data: [
    {
      type: 'articles',
      id: '1',
      attributes: {
        title: 'First Article',
        content: 'Article content...'
      },
      relationships: {
        author: {
          data: { type: 'users', id: '10' }
        }
      }
    }
  ],
  included: [
    {
      type: 'users',
      id: '10',
      attributes: {
        name: 'John Doe'
      }
    }
  ],
  meta: {
    pagination: {
      page: 1,
      pageSize: 10,
      pageCount: 5,
      total: 50,
      hasMore: true
    }
  },
  links: {
    self: '/articles?page[number]=1',
    next: '/articles?page[number]=2',
    last: '/articles?page[number]=5'
  }
}
```

**Plain Mode (format: 'plain' - default):** linked records are embedded only
along the requested include paths, to their depth; every other link is `{ id }`
(with `_type` when polymorphic), as in JSON:API linkage.
```javascript
{
  data: [
    {
      id: '1',
      title: 'First Article',
      content: 'Article content...',
      author: {
        id: '10',
        name: 'John Doe'
      }
    }
  ],
  meta: {
    pagination: {
      page: 1,
      pageSize: 10,
      pageCount: 5,
      total: 50,
      hasMore: true
    }
  }
}
```

#### HTTP Equivalent

```http
GET /articles?include=author&fields[articles]=title,content&fields[users]=name&filter[status]=published&sort=-created-at&page[number]=1&page[size]=10
Accept: application/vnd.api+json
```

#### Examples

**Basic Query:**
```javascript
// The first page of articles: at most queryDefaultLimit (20) rows.
// meta.pagination.hasMore and links.next say whether more follow;
// server code that needs every row calls queryAll instead.
const result = await api.resources.articles.query({});

// HTTP equivalent
// GET /articles
```

**Query with Filtering:**
```javascript
// Get published articles by a specific author
const result = await api.resources.articles.query({
  queryParams: {
    filters: {
      status: 'published',
      author: '10'
    }
  }
});

// HTTP equivalent
// GET /articles?filter[status]=published&filter[author]=10
```

**Query with Sorting and Pagination:**
```javascript
// Get articles sorted by creation date (newest first), page 2
const result = await api.resources.articles.query({
  queryParams: {
    sort: ['-created-at', 'title'],
    page: {
      number: 2,
      size: 20
    }
  }
});

// HTTP equivalent
// GET /articles?sort=-created-at,title&page[number]=2&page[size]=20
```

**Query with Includes and Sparse Fields:**
```javascript
// Get articles with author and comments, only specific fields
const result = await api.resources.articles.query({
  queryParams: {
    include: ['author', 'comments.user'],
    fields: {
      articles: 'title,summary',
      users: 'name,avatar',
      comments: 'content,created-at'
    }
  }
});

// HTTP equivalent
// GET /articles?include=author,comments.user&fields[articles]=title,summary&fields[users]=name,avatar&fields[comments]=content,created-at
```

**JSON:API Mode Query:**
```javascript
// Force JSON:API response format
const result = await api.resources.articles.query({
  queryParams: {
    filters: { status: 'published' },
    include: ['author']
  },
  format: 'jsonapi'
});

// Returns full JSON:API structure with type, id, attributes, relationships
```

**Cursor-based Pagination:**
```javascript
const firstPage = await api.resources.articles.query({
  queryParams: { page: { size: 10 } }
});
const cursor = firstPage.meta.pagination.cursor?.next;
if (cursor) {
  const nextPage = await api.resources.articles.query({
    queryParams: { page: { after: cursor, size: 10 } }
  });
}
```

---

### GET - Retrieve Single Resource

Retrieves a single resource by its ID with optional relationship inclusion.

#### Method Signature
```javascript
const result = await api.resources[resourceType].get(params, context)
```

#### Parameters

```javascript
{
  id: String|Number,     // Required: The unique ID of the resource
  queryParams: {
    include: Array,      // Relationship paths to include
    fields: Object       // Sparse fieldsets
  },
  format: String,          // 'plain' (default) or 'jsonapi'
  transaction: Object    // Database transaction object
}
```

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | String\|Number | Yes | The unique ID of the resource |
| `queryParams` | Object | No | Query parameters |
| `queryParams.include` | Array | No | Relationship paths to include |
| `queryParams.fields` | Object | No | Sparse fieldsets for specific resource types |
| `format` | String | No | `'plain'` or `'jsonapi'`; uses the configured default when omitted |
| `transaction` | Object | No | Database transaction object |

`id` is normalized with the effective `normalizeId` function before validation and lookup. If it normalizes to an empty value, the operation fails as `REST_API_RESOURCE` with subtype `not_found`.

#### Return Value

**JSON:API Mode (format: 'jsonapi'):**
```javascript
{
  data: {
    type: 'articles',
    id: '1',
    attributes: {
      title: 'Article Title',
      content: 'Full article content...'
    },
    relationships: {
      author: {
        data: { type: 'users', id: '10' }
      }
    }
  },
  included: [
    {
      type: 'users',
      id: '10',
      attributes: {
        name: 'John Doe'
      }
    }
  ]
}
```

**Plain Mode (format: 'plain' - default):** a linked record is embedded only
along a requested include path (here `author`); every other link is `{ id }`.
```javascript
{
  id: '1',
  title: 'Article Title',
  content: 'Full article content...',
  author: {
    id: '10',
    name: 'John Doe'
  }
}
```

#### HTTP Equivalent

```http
GET /articles/1?include=author&fields[articles]=title,content
Accept: application/vnd.api+json
```

#### Examples

**Basic Get:**
```javascript
// Get article by ID (plain mode by default)
const result = await api.resources.articles.get({
  id: '1'
});

// HTTP equivalent
// GET /articles/1
```

**Get with Relationships:**
```javascript
// Get article with author and comments
const result = await api.resources.articles.get({
  id: '1',
  queryParams: {
    include: ['author', 'comments']
  }
});

// HTTP equivalent
// GET /articles/1?include=author,comments
```

**Get with Sparse Fields:**
```javascript
// Get article with only specific fields
const result = await api.resources.articles.get({
  id: '1',
  queryParams: {
    include: ['author'],
    fields: {
      articles: 'title,summary',
      users: 'name'
    }
  }
});

// HTTP equivalent
// GET /articles/1?include=author&fields[articles]=title,summary&fields[users]=name
```

**JSON:API Mode Get:**
```javascript
// Get in JSON:API format
const result = await api.resources.articles.get({
  id: '1',
  queryParams: {
    include: ['author', 'tags']
  },
  format: 'jsonapi'
});

// Returns full JSON:API document structure
```

---

### POST - Create Resource

Creates a new resource with attributes and optional relationships.

#### Method Signature
```javascript
const result = await api.resources[resourceType].post(params, context)
```

#### Parameters

```javascript
{
  data: Object,            // Plain resource values; choose data OR document
  document: Object,        // JSON:API document; never supply both
  queryParams: {
    include: Array,         // For response formatting
    fields: Object          // For response formatting
  },
  format: String,          // 'plain' (default) or 'jsonapi'
  transaction: Object,      // Database transaction object
  returning: String         // 'none', 'minimal' or 'full' (default)
}
```

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `data` | Object | One input key required | Resource data to create as plain values; excludes `document` |
| `document` | Object | One input key required | JSON:API input document; excludes `data` |
| `data.id` | String | No (plain) | Optional explicit logical resource ID |
| `document.data` | Object | Yes (JSON:API) | Resource data container |
| `document.data.id` | String | No (JSON:API) | Optional explicit logical resource ID |
| `document.data.type` | String | Yes (JSON:API) | Resource type |
| `document.data.attributes` | Object | No | Resource attributes, subject to schema requirements/defaults |
| `document.data.relationships` | Object | No | Related resources |
| `queryParams` | Object | No | For includes/fields in response |
| `format` | String | No | `'plain'` or `'jsonapi'`; uses the configured default when omitted |
| `transaction` | Object | No | Database transaction object |
| `returning` | String | No | `'none'`, `'minimal'` or `'full'`; booleans are rejected |

When an explicit resource id is provided, `normalizeId` runs before persistence and before any follow-up record fetch used for the return payload. If the normalized id is empty, the request fails as `REST_API_VALIDATION` on `data.id`.

#### Return Value Behavior

POST/PUT/PATCH use the selected `returning` mode:

| Mode | Plain output | JSON:API output |
| --- | --- | --- |
| `none` | `undefined` | `undefined` |
| `minimal` | `{ type, id }` | `{ data: { type, id } }` |
| `full` | Resource object | Resource document |

Full responses honor requested fieldsets/includes and visibility; they do not
promise every declared field. Programmatic calls default to `full`. HTTP
connectors choose their response behavior explicitly and map no-content writes
to 204. A POST with a response body uses 201; PUT/PATCH with a body use 200.

#### HTTP Equivalent

```http
POST /articles
Content-Type: application/vnd.api+json
Accept: application/vnd.api+json

{
  "data": {
    "type": "articles",
    "attributes": {
      "title": "New Article",
      "content": "Article content..."
    },
    "relationships": {
      "author": {
        "data": { "type": "users", "id": "10" }
      }
    }
  }
}
```

#### Examples

**Basic Create (Plain Mode):**
```javascript
// Create article with plain input (default mode)
const result = await api.resources.articles.post({
  data: {
    title: 'New Article',
    content: 'Article content...',
    status: 'draft',
    author: '10'
  }
});

// Returns full record by default for API calls
```

**Create with JSON:API Format:**
```javascript
// Create article with JSON:API format
const result = await api.resources.articles.post({
  document: {
    data: {
      type: 'articles',
      attributes: {
        title: 'New Article',
        content: 'Article content...',
        status: 'draft'
      },
      relationships: {
        author: {
          data: { type: 'users', id: '10' }
        }
      }
    }
  },
  format: 'jsonapi'
});
```

**Create with Explicit ID and Normalization:**
```javascript
// With normalizeId configured to trim and uppercase ids,
// this record is stored as ARTICLE-42
const result = await api.resources.articles.post({
  document: {
    data: {
      type: 'articles',
      id: '  article-42  ',
      attributes: {
        title: 'Canonical ID Example',
        content: 'Stored under the normalized id'
      }
    }
  },
  format: 'jsonapi'
});
```

**Create with Multiple Relationships:**
```javascript
// Create article with author and tags (plain)
const result = await api.resources.articles.post({
  data: {
    title: 'New Article',
    content: 'Article content...',
    author: '10',
    tags: ['1', '2', '3']
  },
  queryParams: {
    include: ['author', 'tags']
  }
});
```

**Create with Minimal Return:**
```javascript
// Create and return only ID
const result = await api.resources.articles.post({
  data: {
    title: 'New Article',
    content: 'Article content...'
  },
  returning: 'minimal'
});

// Returns (plain mode):
// {
//   type: 'articles',
//   id: '123'
// }
```

**Create with No Return:**
```javascript
// Create without returning data to this programmatic caller
const result = await api.resources.articles.post({
  data: {
    title: 'New Article',
    content: 'Article content...'
  },
  returning: 'none'
});

// Returns: undefined
```

---

### PUT - Replace Resource

Creates a missing target at the supplied ID or replaces a visible existing
resource. Replacement applies schema required/default/nullability rules and the
method's relationship-omission semantics. See [PUT and PATCH](GUIDE/10-put-and-patch.md).
Target visibility checks still apply.

#### Method Signature
```javascript
const result = await api.resources[resourceType].put(params, context)
```

#### Parameters

```javascript
{
  id: String|Number|BigInt, // Target ID; may instead be supplied in data.id or document.data.id
  data: Object,            // Complete plain resource values; choose data OR document
  document: Object,        // Complete JSON:API resource document
  queryParams: {
    include: Array,         // For response formatting
    fields: Object          // For response formatting
  },
  format: String,          // 'plain' (default) or 'jsonapi'
  transaction: Object,      // Database transaction object
  returning: String         // 'none', 'minimal' or 'full' (default)
}
```

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `data` | Object | One input key required | Complete resource data as plain values; excludes `document` |
| `document` | Object | One input key required | JSON:API input document; excludes `data` |
| `id` | String\|Number\|BigInt | Conditional | Target ID; required if the input document does not supply one |
| `data.id` | String\|Number | Conditional (plain) | Target ID when top-level `id` is omitted |
| `document.data.id` | String\|Number | Conditional (JSON:API) | Target ID when top-level `id` is omitted |
| `document.data.type` | String | Yes (JSON:API) | Resource type |
| `document.data.attributes` | Object | Yes (JSON:API) | All resource attributes |
| `document.data.relationships` | Object | No | All relationships (missing ones are nulled) |
| `queryParams` | Object | No | For response formatting |
| `format` | String | No | `'plain'` or `'jsonapi'`; uses the configured default when omitted |
| `transaction` | Object | No | Database transaction object |
| `returning` | String | No | `'none'`, `'minimal'` or `'full'`; booleans are rejected |

`data.id` and `document.data.id` always refer to the logical resource id. `idProperty` and storage mapping affect the backing column name, not the API field name, and the resource id is not part of `attributes`.

If both the URL id and body id are present, both are normalized before the equality check. If either id normalizes to an empty value, the operation fails before storage is touched.

#### Return Value

Returns according to `returning`: `none`, `minimal` or `full`. See the POST return-value table.

#### HTTP Equivalent

```http
PUT /articles/1
Content-Type: application/vnd.api+json
Accept: application/vnd.api+json

{
  "data": {
    "type": "articles",
    "id": "1",
    "attributes": {
      "title": "Updated Title",
      "content": "New content...",
      "status": "published"
    },
    "relationships": {
      "author": {
        "data": { "type": "users", "id": "10" }
      }
    }
  }
}
```

#### Examples

**Basic Replace (Plain):**
```javascript
// Replace entire article (plain mode)
const result = await api.resources.articles.put({
  data: {
    id: '1',
    title: 'Completely New Title',
    content: 'Entirely new content',
    status: 'published',
    author: '10'
    // Note: All attributes must be provided
  }
});
```

**Replace with JSON:API Format:**
```javascript
// Replace article with JSON:API format
const result = await api.resources.articles.put({
  document: {
    data: {
      type: 'articles',
      id: '1',
      attributes: {
        title: 'Updated Article',
        content: 'Updated content',
        status: 'published'
      },
      relationships: {
        author: {
          data: { type: 'users', id: '20' } // Changed author
        },
        tags: {
          data: [] // Remove all tags
        }
      }
    }
  },
  format: 'jsonapi'
});
```

**Replace and Remove Relationships:**
```javascript
// Replace and explicitly remove relationships
const result = await api.resources.articles.put({
  data: {
    id: '1',
    title: 'Article Without Author',
    content: 'Content...',
    status: 'draft',
    author: null,  // Remove author
    tags: []       // Remove all tags
  }
});
```

---

### PATCH - Update Resource

Partially updates an existing resource. Only provided attributes and relationships are modified.

#### Method Signature
```javascript
const result = await api.resources[resourceType].patch(params, context)
```

#### Parameters

```javascript
{
  id: String|Number|BigInt, // Target ID; may instead be supplied in data.id or document.data.id
  data: Object,            // Partial plain resource values; choose data OR document
  document: Object,        // Partial JSON:API resource document
  queryParams: {
    include: Array,         // For response formatting
    fields: Object          // For response formatting
  },
  format: String,          // 'plain' (default) or 'jsonapi'
  transaction: Object,      // Database transaction object
  returning: String         // 'none', 'minimal' or 'full' (default)
}
```

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `data` | Object | One input key required | Partial resource data as plain values; excludes `document` |
| `document` | Object | One input key required | JSON:API input document; excludes `data` |
| `id` | String\|Number\|BigInt | Conditional | Target ID; required if the input document does not supply one |
| `data.id` | String\|Number | Conditional (plain) | Target ID when top-level `id` is omitted |
| `document.data.id` | String\|Number | Conditional (JSON:API) | Target ID when top-level `id` is omitted |
| `document.data.type` | String | Yes (JSON:API) | Resource type |
| `document.data.attributes` | Object | No | Attributes to update |
| `document.data.relationships` | Object | No | Relationships to update |
| `queryParams` | Object | No | For response formatting |
| `format` | String | No | `'plain'` or `'jsonapi'`; uses the configured default when omitted |
| `transaction` | Object | No | Database transaction object |
| `returning` | String | No | `'none'`, `'minimal'` or `'full'`; booleans are rejected |

If both the URL id and body id are present, both are normalized before the equality check. If either id normalizes to an empty value, the operation fails before storage is touched.

#### Return Value

Returns according to `returning`: `none`, `minimal` or `full`. See the POST return-value table.

#### HTTP Equivalent

```http
PATCH /articles/1
Content-Type: application/vnd.api+json
Accept: application/vnd.api+json

{
  "data": {
    "type": "articles",
    "id": "1",
    "attributes": {
      "status": "published"
    }
  }
}
```

#### Examples

**Basic Update (Plain):**
```javascript
// Update only the status (plain mode)
const result = await api.resources.articles.patch({
  data: {
    id: '1',
    status: 'published'
  }
});

// Only status is updated, other fields remain unchanged
```

**Update Multiple Attributes:**
```javascript
// Update title and content
const result = await api.resources.articles.patch({
  data: {
    id: '1',
    title: 'Updated Title',
    content: 'Updated content only',
    updated_at: new Date().toISOString()
  }
});
```

**Update with JSON:API Format:**
```javascript
// Update with JSON:API format
const result = await api.resources.articles.patch({
  document: {
    data: {
      type: 'articles',
      id: '1',
      attributes: {
        status: 'published',
        published_at: new Date().toISOString()
      },
      relationships: {
        author: {
          data: { type: 'users', id: '30' }
        }
      }
    }
  },
  format: 'jsonapi'
});
```

**Update Relationships Only:**
```javascript
// Change author and add tags (plain)
const result = await api.resources.articles.patch({
  data: {
    id: '1',
    author: '30',
    tags: ['3', '4', '5']
  }
});
```

**Remove Optional Relationship:**
```javascript
// Set featured_image to null
const result = await api.resources.articles.patch({
  data: {
    id: '1',
    featured_image: null // the relationship name, not the featured_image_id column
  }
});
```

---

### DELETE - Remove Resource

Permanently deletes a resource from the system.

#### Method Signature
```javascript
const result = await api.resources[resourceType].delete(params, context)
```

#### Parameters

```javascript
{
  id: String|Number,    // Required: ID of resource to delete
  transaction: Object   // Database transaction object
}
```

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | String\|Number | Yes | ID of resource to delete |
| `transaction` | Object | No | Database transaction object |

`id` is normalized with the effective `normalizeId` function before validation and lookup. If it normalizes to an empty value, the operation fails as `REST_API_RESOURCE` with subtype `not_found`.

#### Return Value

Returns `undefined` (204 No Content)

#### HTTP Equivalent

```http
DELETE /articles/1
Accept: application/vnd.api+json
```

#### Examples

**Basic Delete:**
```javascript
// Delete article by ID
await api.resources.articles.delete({
  id: '1'
});

// Returns undefined (no content)

// HTTP equivalent
// DELETE /articles/1
```

**Delete with Transaction:**
```javascript
await api.transaction(async transaction => {
  // Delete article
  await api.resources.articles.delete({
    id: '1',
    transaction
  });
  
  // Delete related comments
  await api.resources.comments.delete({
    id: '10',
    transaction
  });
  
});
```

**Note on Transaction Auto-commit:**
Writes without a transaction own their completion. To compose writes, pass the
handle supplied by `api.transaction`; the helper awaits the callback, commits and
then runs completion hooks, or rolls back when the unit fails. Raw transactions and
savepoints cannot own library writes.

---

### AGGREGATE - Grouped Totals

Groups the records a collection query would select and computes measures for
each group, on ordinary and AnyAPI storage alike.

#### Method Signature

```javascript
await api.resources.sales.aggregate(params, context)
```

#### Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `groupBy` | (string \| object)[] | Fields to group by, or date buckets `{ field, bucket, timezone, as }`. Omit for one row over all selected records. |
| `measures` | object | Output names mapped to `{ count \| countDistinct \| sum \| avg \| min \| max: field, where? }`. Only `count` accepts `'*'`; `sum` and `avg` also accept a [product of fields](#products-of-fields) `{ multiply: [field, field, ...] }`. |
| `queryParams.filters` | object | Search schema filters, validated as for `query`. |
| `queryParams.sort` | string[] | Grouped field or measure names, `-` for descending. Grouped fields break ties. |
| `queryParams.page` | object | `size` and `number`, for grouped results only. `size` defaults to `queryDefaultLimit` and is capped at `queryMaxLimit`, as `query` caps it; `meta.page.size` reports the size applied. |
| `transaction` | Knex transaction | Optional transaction to read in; required with `lockMode`. |
| `lockMode` | `'share'` \| `'update'` \| `'noKeyUpdate'` | Read the totals with this row lock on the rows they read, held until the transaction ends: a [locking aggregate](#locking-aggregates). Table storage only; refuses `groupBy`. |

`sum` and `avg` take numeric fields; `min` and `max` also take strings, dates and
times. Grouping and counting accept any scalar stored field, including belongs-to
foreign keys. Fields that are `hidden`, virtual, computed, or that have a getter or
`storage.serialize` are rejected, because SQL would group or sum values other than
the ones clients read. The exception is a `date` or `dateTime` field with
`storage.serialize`: it may be bucketed and take `min` and `max`, whose results
are read back as that field's values. `normallyHidden` fields are allowed.
In a [system context](GUIDE/34-scoped-reads-and-locks.md#system-contexts), a
hidden ownership (autofilter) field may also be grouped and take
`countDistinct`, so a job can find which owners have rows; other callers are
refused it, since one whose optional owner filter does not resolve would see
every owner.

#### Conditional measures

A measure's `where` limits the rows it counts or adds up, so one call can
return "this week" next to "this month". Every entry must hold:

```javascript
measures: {
  open: { count: '*', where: { status: 'open' } },
  bigOpen: { sum: 'amount', where: { status: 'open', amount: { gte: 1000 } } },
  late: { count: '*', where: { status: ['overdue', 'disputed'] } },
  unassigned: { count: '*', where: { owner_id: null } }
}
```

A condition is a value, an array (IN), `null`, or an object of `eq`, `ne`,
`gt`, `gte`, `lt`, `lte`, `in` and `notIn`. Fields may be any stored scalar field
aggregates accept; values are translated as filter values are. The SQL is
`fn(CASE WHEN … THEN value END)`, so conditional and plain measures share one
statement.

#### Products of fields

`sum` and `avg` take, in place of a field, `{ multiply: [field, field, ...] }`:
two or more numeric fields multiplied row by row in the same statement, so the
database adds up `quantity * cost` however many rows it reads:

```javascript
measures: {
  stockValue: { sum: { multiply: ['quantity', 'cost'] } },
  meanLine: { avg: { multiply: ['quantity', 'cost'] } },
  openValue: { sum: { multiply: ['quantity', 'cost'] }, where: { status: 'open' } }
}
```

Each field is checked as a summed field is (stored, not hidden, no getter or
`storage.serialize`, numeric), on table and AnyAPI storage alike. A row with a
null factor has a null product, which SQL leaves out of the sum and of the
average's count, so `avg` divides by the rows whose factors are all present.
Fewer than two fields, a non-numeric field, and a product given to `count`,
`countDistinct`, `min` or `max` are refused with `RestApiValidationError`.

#### Date buckets

A `groupBy` entry `{ field, bucket, timezone, as }` groups a `date` or
`dateTime` field by `'day'`, `'week'`, `'month'` or `'year'`. The group value
is the `'YYYY-MM-DD'` of the bucket's first day; weeks start on Monday. The
output name is `as`, default the field name.

```javascript
await api.resources.sales.aggregate({
  groupBy: [{ field: 'closedAt', bucket: 'month', timezone: 'Europe/Rome', as: 'month' }],
  measures: { total: { sum: 'amount' } },
  queryParams: { sort: ['month'] }
}, context)
// { data: [{ month: '2026-01-01', total: 1250 }, ...] }
```

`timezone` is `'UTC'` (default), a fixed offset such as `'-09:00'`, or an IANA
name. PostgreSQL has zone data; MySQL and MariaDB need their time zone tables
loaded (checked once per name); SQLite takes offsets only. `date` fields have
no time of day and take no time zone. Buckets need table storage; AnyAPI
resources refuse them.

#### Locking aggregates

Totals that must stay as read until the transaction ends (a count checked
before a save adds a row) take `lockMode` inside a transaction. The totals are
read with that row lock on the rows they read, in the scope of a lock read
(row policies and autofilters see `queryPurpose: 'lock'`, an optional owner's
shared rows are left out, and a query that joins another table is refused),
and no row is read into the application, however many there are:

```javascript
import { RestApiValidationError } from 'json-rest-api';

await api.transaction(async transaction => {
  const { data: [totals] } = await api.resources.sales.aggregate({
    measures: { open: { count: '*' }, exposure: { sum: 'amount' } },
    queryParams: { filters: { status: 'open' } },
    lockMode: 'share',
    transaction
  }, context)
  if (totals.exposure + order.amount > limit) {
    throw new RestApiValidationError('Order exceeds the credit limit', {
      fields: ['data.attributes.amount'],
      violations: [{ field: 'data.attributes.amount', rule: 'credit_limit', message: `Open orders may total at most ${limit}` }]
    });
  }
  await api.resources.sales.post({ data: order, transaction }, context)
})
```

The refusal is a library error, so over HTTP it answers 422 at
`/data/attributes/amount` with its message; a plain `Error` would answer 500
`An unexpected error occurred`.

`'share'` lets other transactions read and share-lock the rows while an update
or delete of them waits; `'update'` and `'noKeyUpdate'` lock them as
`lockWhere` does. MySQL, MariaDB and SQLite run one statement; PostgreSQL,
which refuses a lock clause beside aggregate functions, locks the rows in a
derived table and reads again until no new row appears. Whether an insert of a
new matching row waits depends on the database: see
[Locking aggregates](GUIDE/34-scoped-reads-and-locks.md#locking-aggregates).
Refusals, before any statement: no transaction
(`RestApiLockOutsideTransactionError`), `groupBy` (`RestApiValidationError`,
rule `lock_aggregate_group`; total each group with a measure's `where`), an
unknown lock mode (rule `lock_mode`), a join (rule `lock_single_table`), AnyAPI
storage, and on MySQL and MariaDB a read with no index to keep it inside the
caller's rows (`RestApiBulkWriteUnsupportedError`, as `lockWhere`).

#### Return Value

```javascript
{
  data: [{ salesperson: 'Ann', total: 150.5, count: 2 }],
  meta: { page: { size: 20, number: 1, hasMore: false } } // grouped results only
}
```

Both formats return these plain rows. Group values and `min`/`max` use the
field's public representation; counts are numbers, and `sum`/`avg` are numbers
except on decimal fields (`precision` and `scale`), which keep the driver's value.
A product keeps the driver's value too when one of its fields is decimal and
none is a floating-point `number`, since the database multiplies those exactly
(PostgreSQL, MySQL and MariaDB return a string); any other product is a number.
NULL sorts as the lowest value on every database.

#### Security

`aggregate` checks permissions as a `query` (`method: 'query'`, with
`originalContext.method === 'aggregate'`). Row policies, autofilters and other
`knexQueryFiltering` hooks run with `queryPurpose: 'aggregate'`. The aggregate
groups the rows the filtered query selects, read as that query reads them
(through the filters' indexes), so its cost follows those rows, not the table.
When filters or policies join other tables, which could repeat a row, it groups
the table's rows whose IDs the filtered query selects, so no record counts
twice.

#### Examples

```javascript
const totals = await api.resources.sales.aggregate({
  groupBy: ['salesperson'],
  measures: { total: { sum: 'amount' }, count: { count: '*' }, avg: { avg: 'amount' } },
  queryParams: { filters: { closed: true }, sort: ['-total'], page: { size: 10 } }
}, { subject })
```

---

## Data-Access Methods

Methods for work that does not fit one page or one record: reports, imports and
jobs. They keep the caller's ownership filters (autofilter) and row policies.
The guides have the details:
[many-row writes](GUIDE/27-many-row-writes.md) and
[scoped reads, locks and system work](GUIDE/34-scoped-reads-and-locks.md).
Many-row writes work on table and AnyAPI storage; on AnyAPI, `onConflict` takes
only `keys: ['id']`, and on MySQL and MariaDB a resource with
[unique fields](GUIDE/21-schema-and-migrations.md#anyapi-unique-fields) refuses
it. Row locks and claims need table storage
(`RestApiKnexPlugin`); AnyAPI resources refuse them with
`RestApiBulkWriteUnsupportedError`. `queryAll` and
`scopedQuery` work on both storages; on AnyAPI the scoped builder reads the
canonical rows, whose fields live in storage slots.

### scopedQuery - Scoped Read-Only Builder

```javascript
const { query } = await api.resources.entries.scopedQuery(
  { filters, alias, purpose, columns, transaction }, context)
```

Resolves to `{ query }`, a Knex builder over a derived table of the resource's
rows with ownership filters, row policy and the search `filters` applied, so
conditions the caller adds (`orWhere` included) only narrow them. It is wrapped
because a builder is thenable. `purpose` is `'report'` (default; includes
shared rows), `'bulk-write'`, `'lock'` or `'claim'`; row policies receive it as
`queryPurpose`. The derived table carries every column but the blobs, or only
the fields `columns` names (`id` and stored fields, each once): a name that is
no stored field, a field named twice, a blob or an empty list is a
`RestApiValidationError` before any statement. Outside a system context the
derived table also leaves out `hidden: true` fields, and naming one in
`columns` is refused the same way. The caller needs `query`
permission. The builder refuses
writes, locking reads, table changes, clearing predicates, set operations,
common table expressions and access to its Knex client, on clones too
(`RestApiScopedQueryReadOnlyError`); joined tables are not scoped. It guards
against mistakes, not hostile code.

On MySQL and MariaDB, `query.forceIndex(...names)` makes the resource's table
inside the derived table read through the named indexes (`FORCE INDEX`), so a
lock read that nests the builder in its conditions locks only the rows that
index reaches. Every builder `readOnlyQueryBuilder` returns has it, and on a
builder over a table it hints that table. It takes plain index names
(letters, digits, `_` and `$`, at most 64), sets the hint once, changes no
clone or builder it reads from, and throws a `TypeError` on PostgreSQL and
SQLite, which have no index hints.

### distinctValues - Distinct Values by Index Skip

```javascript
const { values, more } = await api.resources.events.distinctValues(
  { field, after, limit, filters, transaction }, context)
```

Resolves to the distinct non-null values of one stored field among the rows
the caller may query (ownership filters, row policy with `queryPurpose`
`'report'`, and the search `filters`, validated as `query` validates them),
in ascending order, strictly after `after`, at most `limit` of them. `more` is
true when another value follows; NULL is never listed. It lists the actors of a
large audit trail, say, for an activity filter, without a `DISTINCT` that reads
every event and without one query per value.

| Parameter | Default | Meaning |
| --- | --- | --- |
| `field` | | The stored field whose values are listed |
| `after` | | The last value of the previous page; a string, number or boolean |
| `limit` | `queryDefaultLimit` | Values per call, an integer from 1 to `queryMaxLimit` |
| `filters` | | Search filters, validated as `query` validates them |
| `transaction` | | Knex transaction to read in |

The caller needs `query` permission (`checkPermissions` runs with method
`'query'`; its `originalContext` has `distinctValues: true`). Before any
statement it refuses, as a `RestApiValidationError`, unknown options, a `limit`
out of range, an `after` that is not a string, number or boolean, and a `field`
that is unknown, a blob, virtual, computed, polymorphic, hidden, of a
non-scalar type, or has a getter or a storage serializer.

```javascript
const actors = []
let after
let more = true
while (more) {
  const page = await api.resources.events.distinctValues(
    { field: 'actor', after, limit: 50 }, context)
  actors.push(...page.values)
  after = page.values.at(-1)
  more = page.more
}
```

It runs one statement. On PostgreSQL and SQLite it is a recursive query whose
first step and every repeated step read the scoped rows (through the scoped
builder, never a hand-named table) and take the first value after the previous
one (`> previous ORDER BY field LIMIT 1`): one index jump per value, so its cost
follows the values returned, not the history stored. On MySQL and MariaDB it
groups by the field, plus the ownership columns the autofilter pins to one
owner: these leave the groups unchanged but let the server read the index they
lead as a loose index scan (`Using index for group-by`).

It needs an index whose columns are the equality-bound columns (the ownership
column, equality filters) followed by the field:

```javascript
indexes: [{ columns: ['home_id', 'actor'] }]
```

Limits:

- On MySQL and MariaDB the loose index scan needs every condition on index
  columns. A row policy or filter on another column makes the read scan the
  owner's rows; it is still correct and still one statement.
- A shared-rows autofilter (owner or NULL) pins no single owner, so it is not
  grouped by.
- On AnyAPI storage declare the field `indexed: true`, which gives it an
  indexed slot. With MySQL or MariaDB the owner lives in an unindexed slot,
  so the cost follows the owner's rows. PostgreSQL and SQLite still jump along
  AnyAPI's `(tenant_id, resource, slot)` index, each step passing over other
  owners' rows of the same tenant and resource that sit between two values.

### queryAll - Every Matching Record

```javascript
const { data, included } = await api.resources.entries.queryAll(
  { queryParams, pageSize, rowLimit, format, transaction }, context)
```

Reads every record `query` would select, in cursor pages of `pageSize` rows
(default 1,000) in id order or `queryParams.sort`. `queryParams` takes
`filters`, `sort`, `fields` and `include`, but not `page`. Past `rowLimit` rows
it throws `RestApiRowLimitError`; with no `rowLimit` there is no limit and every
matching row is held in memory, so request handlers should set one. Works on
both storages.

### Many-Row Writes

```javascript
await resource.postMany({ data | document, onConflict, returning, format, queryParams, chunkSize, transaction }, context)
await resource.patchMany({ data | document, onlyIf, missing, returning, format, queryParams, chunkSize, transaction }, context)
await resource.patchWhereIds({ ids, data | document, onlyIf, missing, returning, format, queryParams, chunkSize, transaction }, context)
await resource.patchWhere({ filters | all: true, data | document, onlyIf, lockMode, returning, format, queryParams, chunkSize, transaction }, context)
await resource.deleteMany({ ids, missing, returning, chunkSize, transaction }, context)
await resource.deleteWhere({ filters | all: true, limit, returning, chunkSize, transaction }, context)
```

| Parameter | Description |
| --- | --- |
| `data` / `document` | `postMany`, `patchMany`: an array of plain records, or `{ data: [resource objects] }`; `patchMany` rows carry `id`. `patchWhereIds`, `patchWhere`: one record of changes. |
| `ids` / `filters` / `all` | The records to change: listed ids, or non-empty search filters validated as `query` validates them, or `all: true` for every row the caller can see. |
| `returning` | `'none'` (default), `'minimal'` (`{ data: [{ type, id }] }`), `'full'` (`{ data: [records] }`, not for deletes) or `'count'` (`{ meta: { count } }`, the number of rows written, with no row data). |
| `format`, `queryParams` | Output format, `fields` and `include` of full records. |
| `onConflict` | Upsert: `{ keys, action: 'ignore' \| 'merge', merge? }`. `keys` must include every ownership field, and a unique index must cover them; rows may not repeat keys, and a merge's rows carry no `id`. An ignore's rows may carry the ids they insert with: a row whose keys match keeps the stored record and its id, and an id another record has, under other keys, fails as a duplicate. On a resource with no ownership fields and no row policy, `keys: ['id']` (or the `idProperty`) keys the upsert on the id, and every row carries one; keys compare exactly (a match only by collation fails with 409); only a match on the keys counts, and a clash on another unique index fails the batch. `merge` updates only the fields each row supplies (never `defaultTo` values), runs the patch checks (`checkPermissions` with `method: 'patch'`) on the records it updates and is refused under a row policy. |
| `onlyIf` | Compare-and-set: only rows whose stored values equal these change and are returned. |
| `missing` | Id lists only: `'throw'` (default; `RestApiRecordsNotFoundError`, 404) or `'skip'` for ids the caller cannot see. `patchWhere` and `deleteWhere` refuse it: they write the rows their selection finds, with the scope and filters inside each write, and return only the rows written. |
| `chunkSize` | Rows per statement (default 500), lowered to the database's parameter limit. |
| `limit` | `deleteWhere` only, opt-in: the most rows its selection may hold, a positive integer. A larger selection is refused with `RestApiValidationError` (422, rule `row_limit`, "deleteWhere selects more than N rows (its limit); nothing was deleted...") before any row is deleted, and after the permission checks of the rows it read, so a caller refused a row gets that refusal; the selection then reads at most `limit + 1` ids. Within the limit it deletes as without it. Any other value is refused (rule `many_row_input`) before any statement. |
| `lockMode` | `patchWhere` only: the row lock its selection takes before the write, as for the lock reads below. On MySQL and MariaDB the selection of `patchWhere` and `deleteWhere` is itself a locking read in that mode (`deleteWhere`: `FOR UPDATE`), which sees the rows committed since the transaction's first plain read, as `UPDATE … WHERE` does. |
| `transaction` | A transaction from `api.transaction` to join; otherwise the call owns one. |

Each call is all-or-nothing. Every row is validated, stamped, passed through
setters and authorized with `checkPermissions` (`method` `post`, `patch` or
`delete`, `originalContext.bulkIndex` the row's position); belongs-to targets
are checked and share-locked with one read of their ids per related type; then
one statement runs per chunk.
Patches refuse the id, ownership fields (also through a polymorphic
relationship) and the `lockVersionField`, and accept real `knex.raw()` values
for stored, non-relationship fields. The UPDATE, DELETE and lock statements
repeat the caller's ownership conditions, so a row that moved to another owner
after the visibility read is left alone and counts as missing. Deletes remove
the records' many-to-many links (pivot rows, or AnyAPI's links). Batch hooks run once per call:
`beforeProcessingPostMany`, `beforeDataCallPostMany`, `afterDataCallPostMany`,
the `PatchMany` trio and `beforeDataCallDeleteMany` / `afterDataCallDeleteMany`.

`RestApiBulkWriteUnsupportedError` (422) is thrown before writing for
versioned resources (and those whose writes advance a version),
per-record write hooks not registered with `{ batch: true }`, rows that set
many-to-many or reverse relationships, file fields, or positions.
`BulkOperationsPlugin` exposes `postMany`, `patchMany` and `deleteMany` as
`POST`, `PATCH` and `DELETE /RESOURCE/bulk`. POST and PATCH answer full records
by default; `?returning=minimal` answers the written identifiers without reading
the records back (DELETE always answers identifiers). Any other value, or another
query parameter named with the letters a-z only (JSON:API's reserved names), is
refused with 400 at that parameter; other names (`utm_source`, `_t`) are left to
the application ([guide](GUIDE/27-many-row-writes.md#http-routes)).

### lockByIds, lockWhere and claim - Row Locks

```javascript
await api.transaction(async transaction => {
  const { data: locked } = await resource.lockByIds({ ids, transaction, missing, lockMode, format, queryParams: { fields } }, context)
  const { data: matching } = await resource.lockWhere({ filters, sort, limit, after, transaction, lockMode, format, queryParams: { fields } }, context)
  const { data: taken } = await resource.claim({ filters, sort, limit, transaction, lockMode, format, queryParams: { fields } }, context)
})
```

To lock the totals of the rows rather than read the rows, pass `lockMode` to
`aggregate` ([locking aggregates](#locking-aggregates)).

Any other option (`returning`, a mistyped `limit`, …) is refused with
`RestApiValidationError` (rule `unknown_option`), naming the options the method
takes, before anything is checked or locked.

All three need a transaction (`RestApiLockOutsideTransactionError` otherwise)
and return the records as the locking read saw them, through the read hooks of
`query` (`enrichRecord`, `finish`, `finishQuery`) and `checkDataPermissions`
for each row. The locking read is the first statement and applies the scope
itself, so plain reads later in the transaction see what a previous lock holder
committed. `lockByIds` locks the visible rows among `ids` in id order
(`FOR UPDATE`), sorting lists longer than its 1,000-id statements first; hidden
or missing ids throw `RestApiRecordsNotFoundError` unless `missing: 'skip'`. On
MySQL and MariaDB, where InnoDB locks each row a read examines before it tests
the scope, it reads through an index whose columns are the caller's ownership
columns alone (the id at most after them), forced, when the table has one: it
examines, and locks, the caller's listed rows alone, never another owner's.
Otherwise it reads the primary key (`FORCE INDEX (PRIMARY)`), which locks the
listed rows alone but every listed id, hidden ones too, until commit. Listed
rows of the caller's owner that a row policy hides are locked either way, so
pass ids from a scoped read, never a raw request list. `lockWhere` locks the
visible rows the filters select in id order, waiting for other transactions and
including rows that start to match meanwhile; more than 1,000 throw
`RestApiRowLimitError`. With `sort` (stored fields, `'-'` for descending) it
locks and returns them in that order, then by id, and with `limit` (1 to 1,000)
it locks only the first `limit` of them, by id without a `sort`, and throws no
`RestApiRowLimitError`. `after` (an id; no `sort`) locks only the rows after
it, in id order, so a caller pages past 1,000 rows by passing each page's
last id to the next. On MySQL and MariaDB it forces an index that starts
with the whole ownership columns (or, without ownership conditions, a filtered
column), with no `ORDER BY` unless `sort`, `limit` or `after` asks for one, when the
index must read the rows in that order, and throws
`RestApiBulkWriteUnsupportedError` when the table has no such index.
`claim` takes up to `limit` (default 1, at most 1,000) matching rows that no
other transaction holds (`SKIP LOCKED`), in `sort` order (stored fields, default
`['id']`). On MySQL and MariaDB it is one locking read forced onto an index that
fixes the ownership and every filter (each a one-value equality) and then reads
that order, when the table has one and the resource no row policy; otherwise it
locks candidates in windows by primary key, so it never holds a row it does not
claim. A row policy that joins tables is refused for all three. In
`lockByIds` and `lockWhere`, every SELECT nested in the read's conditions (a
row policy's `whereExists` or `whereIn`, a filter's, and those in a joining
subquery's join conditions) takes a shared lock,
`FOR SHARE` on PostgreSQL and `LOCK IN SHARE MODE` on MySQL and MariaDB,
whatever `lockMode`: the lock decides from those rows as last committed rather
than from the transaction's snapshot, waits for a transaction changing them,
and keeps them unchanged until commit. The locked rows' to-one links are then
checked as last committed too: a shared-lock read on MySQL and MariaDB, through
the target's primary key (`FORCE INDEX (PRIMARY)`) so it holds the linked rows
alone, a plain read on PostgreSQL, never an earlier check reused. `claim` keeps its subqueries
and its link checks plain. On SQLite,
which has one writer, they take the database's write lock with a write that
changes nothing, then read. On MariaDB a locking read sends an IN list of
`in_predicate_conversion_threshold` values or more (1,000 by default), a list
filter's or its ids, as an OR of shorter lists, so the server does not plan it
as a join that locks rows the list does not name
([Scoped reads and locks](GUIDE/34-scoped-reads-and-locks.md)).

`lockMode` picks the row lock: `'update'` (default) takes `FOR UPDATE`, and
`'noKeyUpdate'` takes `FOR NO KEY UPDATE` on PostgreSQL, which still excludes
other writers of the rows but lets other transactions insert or change rows
whose foreign keys reference them. Use it when the transaction will not change
the locked rows' primary key or the unique columns foreign keys reference.
MySQL, MariaDB and SQLite take their usual lock for either mode. `lockByIds`
and `lockWhere` also take `'share'`: `FOR SHARE` on PostgreSQL and `LOCK IN
SHARE MODE` on MySQL and MariaDB, which other reads and shared locks pass and
writes, deletes and exclusive locks wait for, for a check whose rows must not
change until the transaction ends. Never write a row the transaction holds
shared: two transactions that each hold it shared and then write it deadlock.
`claim` and `patchWhere` refuse `'share'`, and any other mode is a
`RestApiValidationError` (rule `lock_mode`) before any statement.

A resource option `lockVersionField: 'lock_version'` names a stored integer
that every update (single, many-row and upsert merge) sets to `column + 1`.
Callers cannot set it; use it with `onlyIf`. The field needs a `defaultTo` (or
`required: true`) and must not be `nullable`: a row created without a value
would hold NULL, which `column + 1` leaves NULL, and `addResource` refuses it.

### System Contexts

```javascript
import { createSystemContext, isSystemContext, readOnlyQueryBuilder } from 'json-rest-api'

const context = createSystemContext('nightly report', { jobId })
```

A system context skips autofilter ownership predicates; creates must set every
ownership field explicitly. Row policies receive `system: true`. The marker is
a private symbol that object spread keeps and serialization drops; a context
with `system: true` but no marker throws a `RestApiError` with code
`REST_API_SYSTEM_CONTEXT_FORGED`.
Autofilter filters may be `shared: true` (on a nullable field): reads include
rows whose field is NULL, while many-row writes, locks and single writes stay
on the owner's rows. On table storage a unique index that includes the shared
field does not constrain shared rows, since NULLs never clash in a unique index;
see [unique values within an owner](GUIDE/16-autofiltering.md#unique-values-within-an-owner).

---

## Relationship Methods

Resources may be added in any order. Each relationship is checked against the
resources it names once both are registered, and the `addResource` call that
completes the pair fails with a `RestApiConfigurationError` naming the
relationship, its option and the fix: a `hasMany` or `hasOne` `foreignKey`
the target does not declare, a `via` that names no `belongsToPolymorphic`
relationship of the target listing the parent among its types, or a
`manyToMany` pivot missing its `foreignKey` or `otherKey` field. A relationship
`type` other than `hasMany`, `hasOne` or `manyToMany` (a `belongsTo` is
declared on its foreign key field, a polymorphic one with
`belongsToPolymorphic`) is refused when its resource registers. A resource a
relationship names that is never registered is found by the first call that
needs it, which fails with the same error class (HTTP 500,
`REST_API_CONFIGURATION`), the same wording on every path.

### getRelated - Retrieve Related Resources

Retrieves the actual related resources with full data, not just identifiers.

#### Method Signature
```javascript
const result = await api.resources[resourceType].getRelated(params, context)
```

#### Parameters

```javascript
{
  id: String|Number,           // Required: Parent resource ID
  relationshipName: String,    // Required: Name of the relationship
  format: String,             // plain or jsonapi
  queryParams: Object,         // Selection; collection filters/sort/page for to-many
  transaction: Object          // Database transaction object
}
```

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | String\|Number | Yes | Parent resource ID |
| `relationshipName` | String | Yes | Name of the relationship |
| `format` | String | No | plain or jsonapi; uses the configured default |
| `queryParams` | Object | No | Selection options; collection filters/sort/page only for to-many |
| `transaction` | Object | No | Database transaction object |

`id` is normalized with the effective `normalizeId` function before validation and lookup. If it normalizes to an empty value, the operation fails as `REST_API_RESOURCE` with subtype `not_found`.

#### Return Value

Uses the selected `format` (default `plain`). A to-one relationship returns one
resource or null; a to-many relationship returns a collection envelope. JSON:API
wraps either cardinality under `data`. Collection filters/sort/page apply to
to-many related resources; to-one reads accept selection options.

#### HTTP Equivalent

```http
GET /articles/1/author
GET /articles/1/comments?page[size]=10&sort=-created-at
Accept: application/vnd.api+json
```

#### Examples

**Get Related To-One:**
```javascript
// Get author of article
const result = await api.resources.articles.getRelated({
  id: '1',
  relationshipName: 'author'
});

// Returns single resource (plain mode by default):
// {
//   id: '10',
//   name: 'John Doe',
//   email: 'john@example.com'
// }

// HTTP equivalent
// GET /articles/1/author
```

**Get Related To-Many with Pagination:**
```javascript
// Get comments with pagination
const result = await api.resources.articles.getRelated({
  id: '1',
  relationshipName: 'comments',
  queryParams: {
    page: { size: 5, number: 1 },
    sort: ['-created-at']
  }
});

// Returns paginated collection

// HTTP equivalent
// GET /articles/1/comments?page[size]=5&page[number]=1&sort=-created-at
```

---

### getRelationship - Retrieve Relationship Identifiers

Retrieves only the resource identifiers for a relationship, not the full resource data.

#### Method Signature
```javascript
const result = await api.resources[resourceType].getRelationship(params, context)
```

#### Parameters

```javascript
{
  id: String|Number,           // Required: Parent resource ID
  relationshipName: String,    // Required: Name of the relationship
  transaction: Object          // Database transaction object
}
```

`id` is normalized with the effective `normalizeId` function before validation and lookup. If it normalizes to an empty value, the operation fails as `REST_API_RESOURCE` with subtype `not_found`.

#### Return Value

JSON:API relationship document with resource identifiers only

#### HTTP Equivalent

```http
GET /articles/1/relationships/author
GET /articles/1/relationships/tags
Accept: application/vnd.api+json
```

#### Examples

**Get To-One Relationship:**
```javascript
// Get author relationship
const result = await api.resources.articles.getRelationship({
  id: '1',
  relationshipName: 'author'
});

// Returns:
// {
//   data: { type: 'users', id: '10' }
// }

// HTTP equivalent
// GET /articles/1/relationships/author
```

**Get To-Many Relationship:**
```javascript
// Get tags relationship
const result = await api.resources.articles.getRelationship({
  id: '1',
  relationshipName: 'tags'
});

// Returns:
// {
//   data: [
//     { type: 'tags', id: '1' },
//     { type: 'tags', id: '2' },
//     { type: 'tags', id: '3' }
//   ]
// }

// HTTP equivalent
// GET /articles/1/relationships/tags
```

---

### postRelationship - Add to Relationship

Adds new members to a to-many relationship without affecting existing members.

#### Method Signature
```javascript
const result = await api.resources[resourceType].postRelationship(params, context)
```

#### Parameters

```javascript
{
  id: String|Number,           // Required: Parent resource ID
  relationshipName: String,    // Required: Name of the relationship
  relationshipData: Array,     // Required: Array of resource identifiers
  transaction: Object          // Database transaction object
}
```

The parent `id` is normalized with the parent resource's normalizer. Each `relationshipData[*].id` is normalized with the related target resource's normalizer before validation and persistence.

#### Return Value

Returns `undefined` (204 No Content)

#### HTTP Equivalent

```http
POST /articles/1/relationships/tags
Content-Type: application/vnd.api+json

{
  "data": [
    { "type": "tags", "id": "4" },
    { "type": "tags", "id": "5" }
  ]
}
```

#### Examples

**Add Tags to Article:**
```javascript
// Add new tags without removing existing ones
await api.resources.articles.postRelationship({
  id: '1',
  relationshipName: 'tags',
  relationshipData: [
    { type: 'tags', id: '4' },
    { type: 'tags', id: '5' }
  ]
});

// Existing tags remain, new tags are added
```

If `normalizeId` is configured, both the parent id and each relationship identifier are normalized before the relationship is written.

---

### patchRelationship - Replace Relationship

Completely replaces a relationship. For to-one relationships, sets the new related resource. For to-many relationships, replaces all members.

#### Method Signature
```javascript
const result = await api.resources[resourceType].patchRelationship(params, context)
```

#### Parameters

```javascript
{
  id: String|Number,                    // Required: Parent resource ID
  relationshipName: String,             // Required: Name of the relationship
  relationshipData: Object|Array|null,  // Required: New relationship data
  transaction: Object                   // Database transaction object
}
```

The parent `id` is normalized with the parent resource's normalizer. Each relationship identifier inside `relationshipData` is normalized with the related target resource's normalizer before validation and persistence.

#### Return Value

Returns `undefined` (204 No Content)

#### HTTP Equivalent

```http
PATCH /articles/1/relationships/author
Content-Type: application/vnd.api+json

{
  "data": { "type": "users", "id": "20" }
}
```

#### Examples

**Replace To-One Relationship:**
```javascript
// Change article author
await api.resources.articles.patchRelationship({
  id: '1',
  relationshipName: 'author',
  relationshipData: { type: 'users', id: '20' }
});
```

**Replace To-Many Relationship:**
```javascript
// Replace all tags
await api.resources.articles.patchRelationship({
  id: '1',
  relationshipName: 'tags',
  relationshipData: [
    { type: 'tags', id: '1' },
    { type: 'tags', id: '2' }
  ]
});

// All previous tags are removed, only specified tags remain
```

**Clear Relationship:**
```javascript
// Remove all tags
await api.resources.articles.patchRelationship({
  id: '1',
  relationshipName: 'tags',
  relationshipData: []
});

// Remove author
await api.resources.articles.patchRelationship({
  id: '1',
  relationshipName: 'author',
  relationshipData: null
});
```

---

### deleteRelationship - Remove from Relationships

Removes specific members from a to-many relationship.

#### Method Signature
```javascript
const result = await api.resources[resourceType].deleteRelationship(params, context)
```

#### Parameters

```javascript
{
  id: String|Number,           // Required: Parent resource ID
  relationshipName: String,    // Required: Name of the relationship
  relationshipData: Array,     // Required: Array of resource identifiers to remove
  transaction: Object          // Database transaction object
}
```

The parent `id` is normalized with the parent resource's normalizer. Each `relationshipData[*].id` is normalized with the related target resource's normalizer before validation and persistence.

#### Return Value

Returns `undefined` (204 No Content)

#### HTTP Equivalent

```http
DELETE /articles/1/relationships/tags
Content-Type: application/vnd.api+json

{
  "data": [
    { "type": "tags", "id": "2" },
    { "type": "tags", "id": "3" }
  ]
}
```

#### Examples

**Remove Specific Tags:**
```javascript
// Remove specific tags from article
await api.resources.articles.deleteRelationship({
  id: '1',
  relationshipName: 'tags',
  relationshipData: [
    { type: 'tags', id: '2' },
    { type: 'tags', id: '3' }
  ]
});

// Only specified tags are removed, others remain
```

---

## Hook System

Register hooks with `api.customize({ hooks })`, or for one resource with the
`hooks` option of `api.addResource(name, { hooks })`. Handlers receive an injected argument object containing
`context`; they do not receive that context as the entire first argument.
The library does not provide the `api.resource(...).hook(...)` API used by older
examples in this reference.

```javascript
await api.customize({
  hooks: {
    beforeSchemaValidatePost: {
      functionName: 'trim-article-title',
      handler: ({ context }) => {
        if (context.scopeName !== 'articles') return;
        const attributes = context.inputRecord.data.attributes;
        if (typeof attributes?.title === 'string') attributes.title = attributes.title.trim();
      }
    }
  }
});
```

### Complete Hook Execution Order

POST, PUT and PATCH retain their method-specific behavior within this sequence:

1. Set up the transaction and response options; decide the method-level
   permission (`checkPermissions`, `stage: 'request'`) before the input is read;
   run `beforeProcessing`, then the method-specific processing hook.
2. Validate the request/relationships and perform the method's existence checks
   (a PUT that creates also needs the `post` permission, decided before the
   targets are read). Run `beforeSchemaValidate`, then its method-specific hook;
   validate attributes; run method-specific `afterSchemaValidate`, then
   `afterSchemaValidate`.
3. Authorize the record (`stage: 'record'`; a PUT that creates as `put` and
   `post`); run `beforeDataCall`, then its method-specific hook.
4. Lock the required records, apply setters and perform the storage operation.
5. Run method-specific `afterDataCall`, then `afterDataCall`; update relationships
   and refresh minimal stored data.
6. Prepare the selected response; run `finish`, then its method-specific hook.
7. An owning operation commits and awaits `afterCommit`. Managed participants
   defer completion to their owner.

`returning: 'full'` performs a nested GET during response preparation. Its GET
hooks observe `method: 'get'`, while outer write hooks retain their write method.
The nested read keeps authentication and transaction identity. After a PATCH,
or a PUT that replaces a record, it reads the record, which the write holds
locked, with a locking read on MySQL and MariaDB, as does the refresh of
`minimalRecord` for finish hooks: their plain reads answer the transaction's
first snapshot, and an update that stores the values the row already holds
leaves a version another transaction committed after that snapshot in place.
None/minimal
responses do not imply that validation, setters or finish hooks are skipped.

GET and QUERY run `beforeData` and their method-specific hook before reading.
They run enrichment and finish hooks over the internal JSON:API record before
final output conversion. GET additionally runs data-permission checks and
`enrichRecordWithRelationships`. DELETE and relationship writes have their own
sequences; use the [hook and lifecycle guide](GUIDE/13-hooks-and-lifecycle.md)
for those contracts rather than extrapolating POST's stages.

### Hook Context Objects

Ordinary operation hooks share the caller's mutable context. They may add custom
properties for later hooks and change documented write values at the appropriate
stage. Mutations remain visible to the caller after completion. Use a separate
context for every independent operation, especially concurrent calls.

Ordinary CRUD permission hooks receive a wrapper whose `originalContext` points
to that operation context. The wrapper's `stage` is `'request'` for the
method-level check made before any validation or stored read, and `'record'` for
a later check that sees validated input or the stored record. Relationship permission hooks receive the operation
directly. Read-enrichment wrappers expose the read context as `parentContext`.
Library-created nested calls generally use a shallow copy: top-level replacements
are local to the child, while referenced application objects and caches remain
shared. This is not deep isolation. See the [complete hook contract](GUIDE/13-hooks-and-lifecycle.md)
for precise hook arguments, inheritance and reserved fields.

Context availability is stage-specific:

| Stage | Fields and use |
| --- | --- |
| Write processing/schema validation | `method`, `scopeName`, `inputRecord`, `format`, `returning`, `queryParams`, `schemaInfo`, `transaction`, `db`; either public input becomes the normalized JSON:API `context.inputRecord`. Modify `context.inputRecord.data.attributes` before validation when preparing input. |
| After attribute validation | `context.inputRecord.data.attributes` contains validated values; setters run later. `originalInputAttributes` retains the pre-validation attribute snapshot. |
| After storage write | POST has assigned its storage ID; after-data hooks see transformed input attributes. Method-specific PUT/PATCH behavior remains visible. |
| Read enrichment/finish | `record` is the internal JSON:API document. Final normalization/field filtering and plain conversion happen after finish. |
| Write finish | `responseRecord` holds the selected output; minimal stored data is separately available. A full response may already have run nested GET hooks. |
| Completion | `afterCommit` follows acknowledged commit; `afterRollback` follows acknowledged rollback. A managed participant finishes its data work before its owner's completion hooks. |

Application authentication is not defined by the library. Pass trusted
application context from the caller/transport; do not infer it from payload data.
Use [row policies](GUIDE/17-row-policies.md) for mandatory row visibility.
Do not treat a single GET permission hook as a universal query/relationship guard.

An ordinary failure stops later stages. A post-commit failure cannot undo the
write; unknown outcomes require reconciliation. Original and secondary diagnostics
remain subject to the [transaction/error contract](#transaction-support).

#### knexQueryFiltering

Query customization operates on native builders with explicit storage mapping.
Use the [query hook migration contract](GUIDE/33-migrating-to-v2.md#native-query-builders-and-explicit-custom-filter-translation)
for aliases, logical/physical fields and canonical tenant/resource scoping.
Keep mandatory predicates in the supported policy/filtering mechanisms. A raw
query fragment is not automatically translated or made tenant-safe.

## Query Features

### Filtering

The library supports flexible filtering through the `filters` parameter in query operations.

#### Basic Filtering

```javascript
// Simple equality filter
const result = await api.resources.articles.query({
  queryParams: {
    filters: {
      status: 'published',
      author: '10'
    }
  }
});

// HTTP equivalent
// GET /articles?filter[status]=published&filter[author]=10
```

#### Operator-based Filtering

Name filters explicitly in `searchSchema`, selecting the underlying field and
operator. Field type names and `filterOperator` values follow their actual
contracts; an arbitrary `operators` array does not register filter aliases.

```javascript
searchSchema: {
  publishedAfter: { type: 'dateTime', actualField: 'published_at', filterOperator: '>=' },
  titleContains: { type: 'string', actualField: 'title', filterOperator: 'contains' },
  above: { type: 'number', actualField: 'view_count', filterOperator: '>' },
  articleIds: { type: 'array', actualField: 'id', filterOperator: 'in' }
}
```

With those declarations:

```javascript
const result = await api.resources.articles.query({
  queryParams: { filters: { titleContains: 'javascript', above: 100 } }
});
```

The text operators (`like`, `contains`, `startsWith`, `endsWith`) match the
value as written on every database: `%`, `_` and `\` in it are ordinary
characters, so `titleContains: '50%'` finds titles containing `50%`. A filter
that needs LIKE patterns of its own uses `applyFilter`.

#### Array Filters (IN operator)

```javascript
const result = await api.resources.articles.query({
  queryParams: { filters: { articleIds: ['1', '2', '3'] } }
});
```

Over HTTP, send a null, array or object filter value as JSON with the `[json]`
suffix: `filter[articleIds][json]=["1","2","3"]` (URL-encoded),
`filter[author][json]=null`, `filter[articleIds][json]=[]`. Plain
`filter[name]=null` searches for the text `null`, and malformed JSON is refused
with 400 at that parameter. Generated pagination links use this form; follow
them rather than rebuilding the query. Declared field equality/search
capabilities and mandatory row policies still apply.

#### Custom Filter Logic

Declare custom filters in the resource's `searchSchema`. `applyFilter` receives
the native builder, validated filter input and explicit mapping helpers:

```javascript
searchSchema: {
  minimumRank: {
    type: 'number',
    applyFilter(query, input, { column, value }) {
      query.where(column('rank'), '>=', value('rank', input));
    }
  }
}
```

Here `rank` must be a declared stored field. Mapping helpers resolve the active
alias and storage representation in either storage mode. Callbacks run
synchronously and must mutate the supplied builder. Raw SQL and extra joins
remain responsible for their own physical columns and visibility semantics.
See [custom-filter migration](GUIDE/33-migrating-to-v2.md#native-query-builders-and-explicit-custom-filter-translation).

### Sorting

Control the order of results using the `sort` parameter.

#### Basic Sorting

```javascript
// Sort by single field (ascending)
const result = await api.resources.articles.query({
  queryParams: {
    sort: ['title']
  }
});

// Sort by single field (descending)
const result = await api.resources.articles.query({
  queryParams: {
    sort: ['-created_at']
  }
});

// HTTP equivalent
// GET /articles?sort=title
// GET /articles?sort=-created_at
```

#### Multi-field Sorting

```javascript
// Sort by multiple fields
const result = await api.resources.articles.query({
  queryParams: {
    sort: ['-featured', '-created_at', 'title']
  }
});

// HTTP equivalent (comma-separated)
// GET /articles?sort=-featured,-created_at,title
```

#### Sorting on Related Fields

A sort names the resource's own fields, never a dotted path into another
resource. A belongs-to link sorts by its relationship name or its foreign key
field (`sort: ['author']` orders by the author's id). To sort by a related
attribute, declare a query field that selects it and sort by that name; see
[query projections](GUIDE/15-query-projections.md#sorting-and-cursor-pagination).

Registration refuses a `sortableFields` or `defaultSort` entry that names no
stored field, field alias, query field or search alias, and a `defaultSort`
entry missing from `sortableFields`; the error names the entry and the names it
can use. A relationship's `include.orderBy` is checked against its target's
fields once both resources are registered. On AnyAPI storage a name may be a
field only the stored descriptor has (one another server added), as it may for a
relationship's keys and a joined search path, and the check runs before the
registry stores the declaration, so a refused start stores nothing; resources
loaded from storage are not checked again.

### Pagination

| `queryParams.page` | Behavior |
| --- | --- |
| Omitted or `{}` | First cursor page at the default size: `meta.pagination` has `pageSize` and `hasMore`, and `links.next` follows when more rows match |
| `{ number: 2, size: 20 }` | Offset page 2 |
| `{ size: 20 }` | First cursor page |
| `{ after: cursor, size: 20 }` | Forward cursor page |
| `{ before: cursor, size: 20 }` | Backward cursor page |

Use one of `number`, `after` or `before`. Sizes/numbers must be positive integers;
empty or malformed cursors reject. Any other page member (`offset`, `limit`,
`cursor`) is refused rather than ignored. Each refusal names the member at fault,
as `queryParams.page.size` in `details.fields` and `"source": { "parameter": "page[size]" }`
over HTTP, with a detail such as `page[size] must be a whole number of at least 1.`;
a cursor that is malformed or was made for another sort says to use the
previous page's `meta.pagination.cursor.next` or `links.next`. A numbered page
past the end links `prev` to the last page that holds rows, and an empty cursor
page still links `first`. Treat cursors as opaque and follow generated
links to preserve the resource, selection, filters, sort and effective size.
Do not construct base64 cursor payloads yourself.

#### Offset Pagination

```javascript
const result = await api.resources.articles.query({
  queryParams: { page: { number: 2, size: 20 } }
});
// With counts enabled and 150 matching records:
// result.meta.pagination = { page: 2, pageSize: 20, pageCount: 8, total: 150, hasMore: true }
```

Pagination metadata is under `meta.pagination`. With counts disabled, it includes
`page`, `pageSize` and `hasMore`, without totals: the page reads one extra row
instead of running a count query, so it is one statement and links to `first`,
`prev` and `next` but not `last`. The library supplies pagination links appropriate
to the available count/boundary information.

#### Cursor Pagination

```javascript
const firstPage = await api.resources.articles.query({
  queryParams: { page: { size: 20 } }
});
// Follow firstPage.links.next through the HTTP client, or use the returned
// cursor with the same query configuration for a programmatic next-page call.
```

Cursor pages use an extra row for `hasMore`; they never issue an offset count
query. A numbered page (`page[number]`) with `enablePaginationCounts` (the
default) also sends a count of every row the filters and policies
match, with each page request: its cost grows with the matching rows, not the
page size, so a page of 20 over a million matching rows counts the million. On
large or often-paged collections set `enablePaginationCounts: false` (the page
then reads one extra row for `hasMore`) or use cursor pages. See [pagination and ordering](GUIDE/09-pagination-and-sorting.md)
for cursor metadata, link traversal and ordering guarantees.

#### Pagination Configuration

```javascript
await api.use(RestApiPlugin, {
  queryDefaultLimit: 20,
  queryMaxLimit: 100,
  enablePaginationCounts: true
});
```

### Sparse Fieldsets

Request only specific fields to reduce payload size:

```javascript
// Request specific fields for articles
const result = await api.resources.articles.query({
  queryParams: {
    fields: {
      articles: 'title,summary,published_at'
    }
  }
});

// With includes - specify fields for each type
const result = await api.resources.articles.query({
  queryParams: {
    include: ['author', 'category'],
    fields: {
      articles: 'title,summary',
      users: 'name,avatar',
      categories: 'name,slug'
    }
  }
});

// HTTP equivalent
// GET /articles?fields[articles]=title,summary&fields[users]=name,avatar
```

An unknown field raises `RestApiFieldsetError` with the stable code
`REST_API_FIELDSET_INVALID` and HTTP status `400`. The same error is preserved
for primary resources and included relationships, so transports can classify it
without parsing error messages.

### Including Related Resources

Load related resources in a single request:

#### Basic Includes

```javascript
// Include single relationship
const result = await api.resources.articles.query({
  queryParams: {
    include: ['author']
  }
});

// Include multiple relationships
const result = await api.resources.articles.query({
  queryParams: {
    include: ['author', 'category', 'tags']
  }
});

// HTTP equivalent
// GET /articles?include=author,category,tags
```

#### Nested Includes

```javascript
// Include nested relationships
const result = await api.resources.articles.query({
  queryParams: {
    include: ['author.profile', 'comments.user', 'category.parent']
  }
});

// Deep nesting: at most includeDepthLimit levels (default 3). A deeper path,
// such as 'comments.user.profile.avatar', is refused unless includeDepthLimit is raised
const result = await api.resources.articles.query({
  queryParams: {
    include: ['comments.user.profile']
  }
});

// HTTP equivalent
// GET /articles?include=comments.user.profile
```

#### Include with Filtering

Use target-resource policies and supported query/filter configuration to control
which related records are visible. Filtering `included` after fetching does not
remove corresponding linkage, authorize the target rows, or establish correct
per-parent limits. The library does not provide an `afterDataQuery` hook for that
purpose. See [row policies](GUIDE/17-row-policies.md),
[include configuration](GUIDE/33-migrating-to-v2.md#include-configuration-is-validated-before-publication)
and the query hook contract above.

#### Per-Parent Limits (Window Includes)

A to-many relationship can include only the first few related records of each
parent, such as the newest snapshot per booking. Configure it on the
relationship, not in the query:

```javascript
relationships: {
  snapshots: {
    type: 'hasMany', target: 'snapshots', foreignKey: 'booking_id',
    include: { strategy: 'window', limit: 1, orderBy: ['-revision'] }
  }
}
```

`include: ['snapshots']` then returns at most `limit` visible snapshots per
booking, ordered by `orderBy`, in one query. The default (`standard`) strategy
limits each parent the same way on a database with window functions; without
them it applies one limit to the whole included set. A configured `limit` is
used as given; it is checked against the declaring resource's `queryMaxLimit`
when the resource is registered. Without one, an include returns at most the
target's `queryDefaultLimit` rows per parent, capped by its `queryMaxLimit` and 1000.
A list the limit cut says so, as default linkage does: the relationship object
carries `meta: { hasMore: true, limit }`, and a plain record names it in
`_relationshipMeta`. When one limit over the whole set cut it, every parent's
list is marked, since any of them may be incomplete. Window includes need
database window functions (`api.knex.capabilities.windowFunctions`): on a
database without them, registering a resource whose relationship declares
`strategy: 'window'` with a limit fails with a `RestApiConfigurationError`
naming the relationship (with `limit: null` or `false` no list is cut). A resource registered before the database first answers is
accepted; if the database then lacks window functions, each request including
that relationship fails with the same error (HTTP 500, `REST_API_CONFIGURATION`). The
include `orderBy` is checked against the target's fields once both resources
are registered: a hidden, structured or unknown field fails
the registration that completes the pair. See
[window includes](GUIDE/34-scoped-reads-and-locks.md#window-includes).

#### Default To-Many Linkage

Without an include, a read lists each `hasMany` and `manyToMany` relationship's
identifiers, at most that same include limit per parent (whatever the
strategy; `limit: null` or `false` lists all), first by id. It reads them in one
query per relationship with a per-parent `ROW_NUMBER` window. A database without
window functions reads every row instead and the list is cut the same way. A
cut list gets `meta: { hasMore: true, limit }` and `links` (`self`, `related`); in the plain
format the record gets `_relationshipMeta: { <relationship>: { hasMore: true, limit } }`.
`getRelationship` is never cut, and `hasOne` linkage is one identifier or `null`. See
[has-many linkage](GUIDE/06-has-many.md).

A `hasOne` whose parent several target rows name (nothing makes its foreign key
unique unless the field declares `unique: true`) lists the one with the highest
id, in its linkage, its include and `getRelationship` alike. Each reads that one
row per parent in one query (a `ROW_NUMBER` window, or the highest id per parent
without window functions), however many rows name the parent. Table storage
logs one warning per include that found such parents.

## Configuration Options

### Plugin Configuration

```javascript
await api.use(RestApiPlugin, {
  format: 'plain',
  returning: 'full',
  queryDefaultLimit: 20,
  queryMaxLimit: 100,
  includeDepthLimit: 3,
  enablePaginationCounts: true,
  normalizeId: value => {
    if (value === null || value === undefined) return null;
    const normalized = String(value).trim();
    return normalized ? normalized.toUpperCase() : null;
  }
});
```

### HTTP validators

`httpValidators` is an option of both connectors, `ExpressPlugin` and
`FastifyPlugin`; install the connector with it before registering resources:

```js
await api.use(ExpressPlugin, { mountPath: '/api', httpValidators: true });
```

| | |
| --- | --- |
| Default | `false`: no `ETag` is sent and `If-Match` is ignored. Anything but a boolean is refused when the connector is installed |
| `ETag` | A strong tag on each successful GET/HEAD with a body, computed over the exact bytes sent (the connector serializes that body itself, so framework JSON settings and serializers do not touch it). No tag after a PUT: read again for the new one |
| `If-Match` | Accepted on GET and HEAD and on PUT, PATCH and DELETE of a single resource; the write runs only if the tag still matches what a GET with the same query would return. `*` checks only that the record exists and is visible |
| 412 | `REST_API_PRECONDITION_FAILED`, `source.header` `If-Match`: the tag no longer matches (on a read too, and when a concurrent write with the same tag won), or a conditional PUT names a missing record. Read again before resubmitting |
| 422 | `source.header` `If-Match`: the header is malformed, or sent to a route that does not take it (collection POST, relationship routes, bulk routes) |

Validation and permission refusals come before the comparison; a stored
`expectedVersion` conflict stays a 409.

A conditional write costs more than a plain one. With a strong tag it sends
every statement of the GET it compares (the same query, so each include,
computed field and response hook of the selected representation runs again)
and one statement locking the record, on top of the plain write's own, in a
SERIALIZABLE transaction on PostgreSQL and MySQL (SQLite runs one writer at a
time). `If-Match: *` reads the record without the request's query instead.
Under SERIALIZABLE, concurrent writes to the same rows fail more often; a
strong-tag write that loses answers 412 and is not retried, and an `If-Match: *`
write is started once more only when SQLite refuses its stale snapshot. Keep
conditional requests to the representation the client edits, without includes
it does not compare. For cross-origin clients, allow
`If-Match` and expose `ETag` in `CorsPlugin`. The full contract, a client
example and the speculative read a conditional write performs are in
[opt-in HTTP representation conditions](GUIDE/33-migrating-to-v2.md#opt-in-http-representation-conditions).

---

## Schema Configuration

### Resource Schema Structure

Pass the resource name separately from its options. `schema` is the field map;
relationships and search configuration are sibling resource options.

```javascript
await api.addResource('articles', {
  tableName: 'articles',
  sortableFields: ['id', 'title'],
  schema: {
    id: { type: 'id' },
    title: { type: 'string', required: true, maxLength: 200, search: true },
    content: { type: 'string', required: true },
    published_at: { type: 'dateTime', nullable: true },
    metadata: { type: 'object', nullable: true },
    internal_notes: { type: 'string', hidden: true },
    preview: { type: 'boolean', virtual: true },
    word_count: {
      type: 'number', computed: true, dependencies: ['content'],
      compute: ({ attributes }) => attributes.content.trim().split(/\s+/).filter(Boolean).length
    }
  },
  searchSchema: {
    titleContains: { type: 'string', actualField: 'title', filterOperator: 'contains' }
  }
});
await api.resources.articles.createKnexTable();
```

Stored belongs-to fields declare `belongsTo: 'users'` and `as: 'author'` on their
schema field. Reverse and many-to-many relationships live in the sibling
`relationships` map, for example `{ type: 'hasMany', target: 'comments',
foreignKey: 'article_id' }`. A many-to-many definition specifies `through`,
`foreignKey` and `otherKey`, and `target` when the related resource's name differs
from the relationship name (without it, the name is the target); register its
target and pivot resources.
Use the [relationship guides](GUIDE/02-resources-and-relationships.md) for complete
related declarations, nullability and cardinality rules.

Schema compilation snapshots declarations. Install enrichment hooks before
registration; changing an earlier declaration object does not recompile a live
resource. See [schema compilation](GUIDE/33-migrating-to-v2.md#schema-compilation-snapshots-declarations)
and [table/schema helper contracts](GUIDE/21-schema-and-migrations.md).

### Important Schema Features

#### ID Property Configuration
```javascript
// Physical primary key column: user_id
await api.addResource('users', {
  idProperty: 'user_id',
  schema: {
    id: { type: 'id', required: true, storage: { column: 'user_id' } },
    email: { type: 'string', required: true },
    displayName: { type: 'string' }
  }
});
```

`idProperty` names the physical primary-key column for table-backed resources. At the API layer, the resource id remains `id`, so writes use `data.id` or `document.data.id`, reads return `id` or `data.id`, and the resource id is not part of `attributes`.

#### Resource ID Normalization

`normalizeId` canonicalizes resource identifiers before the library reads, writes, validates, or links records.

The default normalizer:

- trims surrounding whitespace from strings
- converts finite numbers and bigints to strings
- rejects values that normalize to an empty identifier

Provide a custom normalizer when your ids need additional canonicalization:

```javascript
await api.use(RestApiPlugin, {
  normalizeId: (value) => {
    if (value === null || value === undefined) {
      return null
    }

    const normalized = String(value).trim()
    return normalized ? normalized.toUpperCase() : null
  }
});
```

Resource-level overrides take precedence over the plugin-level default:

```javascript
await api.addResource('countries', {
  normalizeId: (value) => {
    if (value === null || value === undefined) {
      return null
    }

    const normalized = String(value).trim()
    return normalized ? normalized.toLowerCase() : null
  },
  schema: {
    name: { type: 'string', required: true }
  }
});
```

Normalization is applied to:

- parent ids used by `get`, `put`, `patch`, `delete`, `getRelated`, and `getRelationship`
- explicit `POST`, `PUT`, and `PATCH` document ids
- relationship identifiers used by `postRelationship`, `patchRelationship`, and `deleteRelationship`

Relationship identifiers use the normalizer of the related target resource, not the parent resource.

If an id normalizes to an empty value:

- existing-resource operations fail as `REST_API_RESOURCE` with subtype `not_found`
- explicit `POST` document ids fail as `REST_API_VALIDATION` on `data.id`

#### Blob Fields

A `blob` field holds bytes the process reads and writes whole, on table storage
(AnyAPI storage keeps no bytes and refuses one). It needs `maxBytes`, the most
bytes a value holds:

```javascript
await api.addResource('scans', {
  schema: {
    id: { type: 'id' },
    title: { type: 'string', required: true },
    image: { type: 'blob', maxBytes: 2 * 1024 * 1024, nullable: true }
  }
});
await api.resources.scans.post({ document: { data: { type: 'scans', attributes: { title: 'Receipt', image: buffer } } } });
const { data } = await api.resources.scans.get({ id, queryParams: { fields: { scans: 'image' } } });
```

- **Registration** refuses a blob without `maxBytes` (a whole number from 1),
  with `search`, `unique`, `index`, `indexed`, `primary`, `belongsTo` or a
  default, a search field over it, and `maxBytes` on any other type. On MySQL
  and MariaDB, which receive a written blob as hex text, it also refuses blobs
  whose `2 × maxBytes` plus 1 MiB exceed the server's `max_allowed_packet`.
  When the API started before the database answered, that check runs when its
  capabilities settle: then the settling call, and every later one, is refused
  with the same message.
- **Writes** take a `Buffer` or a `Uint8Array` (stored as a `Buffer`), or null
  when the field is nullable. Anything else fails validation (rule
  `TYPE_CAST_FAILED`, or `single_value` for an object or array), and more than
  `maxBytes` with rule `MAX_BYTES`, before any statement. A many-row write puts at most 16 MiB of blobs, by their
  `maxBytes`, in one statement (on MySQL and MariaDB, at most what
  `max_allowed_packet` holds).
- **Reads** answer a blob, as a `Buffer`, only where sparse fieldsets name it;
  default reads, includes, minimal reads and the `scopedQuery` derived table
  carry no blob column. A read naming blobs holds at most 16 MiB of them, or one
  record's: a `query` page, `lockByIds` ids, a `claim` limit, `lockWhere` (up
  to 1,001 rows) and a many-row write's full answer are refused (rule
  `blob_read`) past `max(1, floor(16 MiB / sum of the named maxBytes))`
  records. `queryAll`, which keeps every matching row, an included resource's
  blob, and any blob in an HTTP response (JSON carries no bytes) are refused
  too; serve bytes from a route of your own that reads them with `get`. A blob is never
  sorted or filtered.
- **Columns**: `createKnexTable` gives a blob a binary column (`bytea` on
  PostgreSQL); on MySQL and MariaDB the smallest of `tinyblob`, `blob`,
  `mediumblob` and `longblob` that holds `maxBytes`, and the migration diff
  grows a column that holds less.

#### Storage Column Naming

Table-backed resources use snake_case physical columns by default. For example, `displayName` maps to `display_name`.

Use `storage.column` when a field needs a specific column name:

```javascript
await api.addResource('profiles', {
  schema: {
    id: { type: 'id' },
    displayName: { type: 'string', required: true },
    legacyRef: { type: 'string', storage: { column: 'legacy_profile_ref' } }
  }
});
```

If physical columns should match logical field names exactly for an entire resource, use `storage: { naming: 'exact' }`.

#### Virtual Fields

Mark an individual schema field with `virtual: true`, for example
`preview: { type: 'boolean', virtual: true }`. It is validated but omitted from
database writes; it is not a persisted UI-state field. Use a setter when a
virtual input needs to prepare other stored attributes. A `virtualFields` array
is not the resource declaration contract. See [virtual-field behavior](GUIDE/12-field-transformations.md).

#### Email and UUID Fields

`type: 'email'` and `type: 'uuid'` store trimmed strings and reject values that
are not an email address or a UUID. An email has at most 254 characters, RFC
5321's limit, checked before its pattern, and a domain of two or more labels,
none empty: `a@.b.c`, `a@b..c` and `a@b.c.` are refused. Filters with a text operator (`like`,
`contains`, `startsWith`, `endsWith`) accept fragments. Registration rejects any
type json-rest-schema cannot cast, so a misspelt type fails at `addResource`
rather than on the first write.

#### Transaction ID Fields (PostgreSQL)

`type: 'xid8'` is PostgreSQL's 64-bit transaction id, the value
`pg_current_xact_id()` returns, for a column a table stamps with the
transaction that last wrote each row. Values are decimal text below 2^64 (a
`bigint` is accepted too) and are stored and returned as canonical text,
without leading zeros; anything else fails with `RestApiValidationError`
before a statement runs, in writes and in filters. Filters compare in the
database as xid8: `=`, `!=`, `<`, `<=`, `>`, `>=`, and `in` or `between` through
an array search field whose `actualField` is the xid8 field; text search
operators are refused at registration. `aggregate` takes `min` and `max` of it,
not `sum` or `avg`. `createKnexTable` makes an `xid8` column. Only Knex storage
on PostgreSQL has the type: registration refuses an xid8 field, or a search
field on one, on any other database and on AnyAPI storage.

```javascript
await api.addResource('messages', {
  schema: {
    body: { type: 'string', required: true },
    changed: { type: 'xid8' } // DEFAULT pg_current_xact_id(), set again by an UPDATE trigger
  },
  searchSchema: {
    changedSince: { type: 'xid8', actualField: 'changed', filterOperator: '>=' }
  }
})
```

#### Retired Fields

`retired: true` keeps a stored field readable, filterable and sortable while
rejecting every value written to it, including `null`, with the `retired_field`
rule. `required` and `defaultTo` no longer apply, and PUT leaves its stored value
alone. Only stored attributes can be retired, not belongs-to fields. AnyAPI
resources can retire fields at run time with
[`retireKnexFields`](GUIDE/21-schema-and-migrations.md#retiring-and-migrating-anyapi-fields).

#### Length and Range Bounds

`minLength` and `maxLength` bound the length of a `string`, `email` or `uuid`
field, and `maxLength` also sizes its table column (255 without it). `min` and `max` bound the value of
`number`, `integer`, `epochMilliseconds` and `epochSeconds` fields; `minItems`
and `maxItems` bound an array. A bound on a type that never checks it, such as
`max: 100` on a string, would accept any value, so `addResource` refuses it and
names the option to declare instead. A value past a bound fails with
`RestApiValidationError` (422), rule `MAX_LENGTH`, `MIN_LENGTH`, `MAX_VALUE` or
`MIN_VALUE`, naming the field and the limit.

#### Unique Fields

On table storage `unique: true` gives the column a one-column unique index; use
`indexes: [{ columns: [...], unique: true }]` for anything wider. On AnyAPI
storage `unique: true` refuses a value another live record of the tenant's
resource holds, and the object form `unique: { scope, ignoreCase, liveWhenNull }`
narrows it to records sharing up to 3 `scope` fields, compares text case-folded,
or frees the value while the `liveWhenNull` field is set. AnyAPI refuses a `unique: true`
`indexes` entry (and `foreignKeys` and `checkConstraints`), which it would not
enforce, naming the field form to declare. Empty strings and nulls
never count; a resource has at most 5 unique fields. In both storage modes a
clash on a declared unique field fails with `RestApiUniqueViolationError` (409,
code `REST_API_UNIQUE_VIOLATION`, `details.field` naming the field). On table
storage that covers the index `unique: true` creates (`uq_<table>_<column>`) and
every `unique: true` entry of the resource's `indexes` (`uq_<table>_<columns>`
unless it has a `name`). A clash on a key of several fields names them all in
`details.fields`, with no `details.field`; its message names a belongs-to field
by its relationship (`'holder' and 'badge' of badge_holders already hold these
values in another record`), and leaves out the ownership (autofilter) fields the
library fills in while others remain, so a name unique within its workspace
clashes as `'name'`, with `details.field` `name`, on both storages. A unique
belongs-to field is named by its relationship too, with `details.relationship`.
`details.path` is the request member the clash is at, which HTTP answers as
`source.pointer`: `data.attributes.<field>`, `data.id` for the id, or
`data.relationships.<relationship>.data` for a belongs-to field. A many-row
write points at a row (`data.<index>.attributes.<field>`, or `data.<index>` for
a key of several fields, with `details.index`) only when exactly one of its rows
gives the key's fields; otherwise the clash has no path. A key of several fields
in a single write has none either. A client-chosen
id another record of the resource has fails the same way with `details.field`
`id` and the message `<resource> already has a record with this id; choose
another id` (on AnyAPI storage too, and for each row of a `postMany`; two rows
of one `postMany` with the same id are refused first, as `Identifier <id>
appears twice in the batch` at `data.<index>.id`). A clash on another unique
index of the table, one the schema does not declare or a declared key whose
index has another name on MySQL and MariaDB, fails the same way naming no
field: `A unique field of <resource> already holds this value in another
record`, with no `source.pointer`. A
bare `unique: true` spans every owner of an autofiltered resource; see
[unique values within an owner](GUIDE/16-autofiltering.md#unique-values-within-an-owner). See
[AnyAPI unique fields](GUIDE/21-schema-and-migrations.md#anyapi-unique-fields).

A unique index lets any number of rows share a key with a NULL member, since
each NULL counts as distinct. On table storage on PostgreSQL 15 and later, an
`indexes` entry with `unique: true` may set `nullsDistinct: false` to count NULLs as
one value (`NULLS NOT DISTINCT`), so a second label with `owner` NULL and the
same name clashes like any duplicate:

```javascript
indexes: [{ columns: ['owner', 'name'], unique: true, nullsDistinct: false }]
```

`addResource` refuses `nullsDistinct: false` on SQLite, MySQL, MariaDB,
PostgreSQL before 15 and AnyAPI storage, none of which can hold it, and on an
index without `unique: true`, naming the index, the option and why; see
[NULLs in a unique key](GUIDE/21-schema-and-migrations.md#nulls-in-a-unique-key).

#### Field Transformations

Getters and setters receive a value and an injected context. Computed fields
receive the context object with `attributes`, not a bare record positional
argument. Declare dependencies when another field's value is needed.

```javascript
schema: {
  temperature_c: { type: 'number' },
  temperature_f: {
    type: 'number', computed: true, dependencies: ['temperature_c'],
    compute: ({ attributes }) => attributes.temperature_c * 9 / 5 + 32
  },
  settings: { type: 'object', nullable: true }
}
```

Object/array storage already serializes and decodes JSON; do not add
JSON.stringify/JSON.parse callbacks solely to duplicate that conversion.
Use a synchronous `storage.serialize` when writes and filter comparisons need
a custom storage representation. Getters/setters may be asynchronous; their
failures propagate under the documented error contract. See
[field transformations](GUIDE/12-field-transformations.md) and
[serializer migration](GUIDE/33-migrating-to-v2.md#temporal-values-and-storage-serializers).

## Error Handling

The library uses standard JSON:API error format:

### Error Response Format

HTTP connectors return JSON:API `errors` arrays. Every error object of a
library error carries that error's `code`, the one a programmatic caller reads,
so a client branches on `code` rather than on `detail`. A validation
violation also carries its rule as `meta.rule` (`REQUIRED`, `MAX_LENGTH`,
`storage_range`, `not_a_document`, ...), and a resource error its subtype as
`meta.subtype` (`not_found`, `forbidden`, `conflict`, ...), the
`RestApiResourceError` subclasses with codes of their own included (a unique
violation `conflict`, a precondition failure `precondition_failed`, a
configuration error `related_type_not_found`, for example). Errors that are not
the library's (a database driver's, a framework's, a plain `Error`) carry no
`code`. The refusals the connectors and CORS answer before any resource method
runs carry codes of their own (the type `RestApiTransportErrorCode`):
`REST_API_NOT_ACCEPTABLE` (406, an `Accept` without the JSON:API media type),
`REST_API_ROUTE_NOT_FOUND` (404, no route at that method and path under
`mountPath`), `REST_API_UNSUPPORTED_MEDIA_TYPE` (415, a `Content-Type` the
route does not take) and `REST_API_CORS_ORIGIN` (403, a preflight from an origin
CORS does not allow). For example, `GET /api/articles/999` for a missing article answers:

```javascript
{
  errors: [{ status: '404', code: 'REST_API_RESOURCE', title: 'Not Found', detail: "articles '999' not found", meta: { subtype: 'not_found' } }]
}
```

### Common Error Types

| Programmatic error/code | Default HTTP status |
| --- | --- |
| `RestApiValidationError` / `REST_API_VALIDATION` | 422 |
| `RestApiResourceError`, subtype `not_found` | 404 |
| `RestApiResourceError`, subtype `relationship_not_found` (unknown relationship name) | 404 |
| `RestApiResourceError`, subtype `forbidden` | 403 |
| `RestApiResourceError`, subtype `conflict` | 409 |
| Other resource/relationship subtypes | 400 |
| `RestApiPayloadError` | its `statusCode` when that is a 4xx status (413 for a size rejection), otherwise 400 |
| `REST_API_FIELDSET_INVALID`, `REST_API_INCLUDE_INVALID` | 400 |
| `REST_API_VERSION_CONFLICT` | 409 |
| `RestApiReferencedError` / `REST_API_REFERENCED` (subtype `conflict`): a delete of a record a foreign key still references, or a write that removes rows (a relationship's links) other rows still reference | 409, title `Still Referenced` |
| `RestApiWriteConflictError` / `REST_API_WRITE_CONFLICT`: a serialization failure, deadlock, lock timeout, busy SQLite database, or an AnyAPI write planned against a resource schema that changed (`details.reason` `schema_changed`) | 409, title `Write Conflict` |
| `RestApiPositionMaintenanceError` / `REST_API_POSITION_MAINTENANCE`: a positioned write found a new key longer than the position field's `maxLength` (`details.reason` `key_too_long`) or a neighbour's stored key invalid (`invalid_key`); the detail tells the caller to try again later, and the plugin logs the offline repair at error level | 409, title `Positions Need Maintenance`, no `source` |
| `RestApiDatabaseUnavailableError` / `REST_API_DATABASE_UNAVAILABLE`: the database refused or dropped the connection, or the pool or a statement timed out (a connection lost during COMMIT stays the driver's error, `transactionOutcome` `unknown`: the write may have been saved) | 503, with `Retry-After: 1` |
| `RestApiTransactionRolledBackError` / `REST_API_TRANSACTION_ROLLED_BACK`: PostgreSQL answered COMMIT with ROLLBACK | 500 |
| `RestApiUniqueViolationError` / `REST_API_UNIQUE_VIOLATION` (subtype `conflict`) | 409, title `Already Used`, `source.pointer` at `details.path` (see [Unique Fields](#unique-fields)) |
| `REST_API_PRECONDITION_FAILED` | 412, `source.header` `If-Match` |
| `RestApiRecordsNotFoundError` (subtype `not_found`) | 404 |
| `RestApiBulkWriteUnsupportedError` / `REST_API_BULK_WRITE_UNSUPPORTED` | 422 |
| `RestApiConfigurationError` / `REST_API_CONFIGURATION` (a `RestApiResourceError` whose declaration the library cannot follow: a relationship naming a resource that is not registered, a pivot never registered on table storage, a window include on a database without window functions, a search path no request can follow) | 500, title `Server Configuration Error`, `code` and the message naming the declaration |
| `RestApiLockOutsideTransactionError` (a validation error) | 422 |
| `RestApiBulkInsertIdsError` / `REST_API_BULK_INSERT_IDS`: MySQL could not confirm a many-row insert's new ids; the write was rolled back | 503, with `Retry-After: 1` |
| `RestApiScopedQueryReadOnlyError` / `REST_API_SCOPED_QUERY_READ_ONLY` | programmatic only |
| `RestApiRowLimitError` / `REST_API_ROW_LIMIT` | 500 |
| `REST_API_SYSTEM_CONTEXT_FORGED` | 500 |
| Unexpected or temporal output failure | 500 |

The library translates the database errors that are not a fault of the
request's code: a unique key's or foreign key's refusal (on table storage; a
write that links a missing record fails as the link check's `not_found`), a
write that lost to another transaction, and a database that cannot be reached
(`details.reason`: `unreachable` or `timeout`). The lost race and the
unreachable database keep the driver's error as their `cause`, so code that
matched the driver's code (`40001`, `ER_LOCK_DEADLOCK`, `SQLITE_BUSY`,
`ECONNREFUSED`) finds it there, and are worth retrying as a new transaction. A
unique or foreign key refusal carries no driver error: its message, fields and
`details.path` say what clashed, and retrying the same write fails the same way.

A 500 answer carries the error's message only for the library's own
`RestApi…Error` classes. Any other error, a database error or a plain `Error`
thrown by a hook, answers with the detail `An unexpected error occurred`: a
database error's message repeats the SQL and its values. The connector's
`HTTP request error` or `Fastify request error` log entry records only the
`name` and `code` of a database error.

Another error that carries a 4xx `status` or `statusCode`, such as an HTTP
client's error thrown by a hook, answers with that status and the status's
generic text as both `title` and `detail` (`Not Found` for 404), never its own
message. The library's own errors and the HTTP framework's refusals of a
request body (Express body-parser's, Fastify's `FST_ERR_…`) keep their message,
except a body over the size limit: both connectors answer it 413 with
`The request body is larger than this API accepts (<limit> bytes); send a smaller body`.
A refusal sent before the body was read (a request hook's or permission
refusal, a 415, a 413 for a declared length over the limit), or after a parser
gave up on it, reads at most 64 KiB more of the body. A declared
`Content-Length` past 64 KiB gets `Connection: close` on the refusal; a body
that passes 64 KiB as it streams in closes the connection once the refusal is
sent. A smaller body is read to its end and the connection stays open.
A 415 says why the media type was refused: a JSON:API media type with a
parameter other than `profile` (`charset`, `ext`) names the parameter, and a
`multipart/form-data` body sent where no file uploads are accepted (the Fastify
connector, or Express without file handling) says so.

If sending the error response itself fails, for example because a
`transport:response` hook put a value JSON cannot serialize into the body, the
connector answers 500 `An unexpected error occurred` instead.

Validation violations produce individual HTTP errors with their message and
location: a document member as a JSON Pointer
(`"source": { "pointer": "/data/attributes/name" }`), a query value as its
parameter (`"source": { "parameter": "page[size]" }`, `filter[name]`, `sort`,
`include`, or a removed parameter such as `simplified`), and a request header as
its name (`"source": { "header": "If-Match" }`); an unknown sparse field is a
400 at `fields[<type>]`. A query
parameter family named with the letters a-z only (JSON:API's reserved names)
that the API does not read, such as `filters[status]` or `includes`, or a
family without its bracketed name (`filter=x`, `fields[]=x`), is refused with
400 at that parameter, naming the supported `include`, `sort`, `filter[...]`,
`fields[...]` and `page[...]`; other names (`utm_source`, `_t`) are left to the
application. A removed parameter (`simplified`, `inputRecord`) and a page member
other than `size`, `number`, `after` and `before` (`page[offset]`) are 400 at
that parameter too, each saying what to send instead.
A write body without `data` whose members are not a document's (plain record
data such as `{ "name": "Spain" }`) is refused once, at `/data`, with rule
`not_a_document`, saying what a JSON:API document looks like.
A write document's refusal points at the member it refuses: an unknown
top-level member (`/name`, `/document`) or an invalid one (`/meta` for a `meta`
that is not an object), `/included` and `/errors`
(one error each), `/data`, `/data/attributes/title` or the linkage
`/data/relationships/author/data`; a relationship route's linkage is its body's
`/data`. A body that is not an object is refused at the whole document
(`"pointer": ""`). A validation error without violations is located by its
first field; one naming none carries no `source`. A many-row write's refusal of
one row points into that row (`/data/1/attributes/title`) and carries
`details.index`. A resource error that carries `details.path` points at it too:
a link to a missing or hidden target (404) at its linkage, with
`details.relationship` (`/data/relationships/tag/data`, `/data/2/relationships/tag/data`
in a many-row write, `/data/relationships/tags/data/1` for an entry of a
to-many linkage, `/data/0` on a relationship route); an upsert's conflict at the
row it is about.
An application's
`RestApiValidationError` is located the same way, so name each of its `fields`
and `violations[].field` by its input path: `data.attributes.<name>` (any
`data.…` path) becomes a pointer, `queryParams.<name>` a parameter and
`headers.<name>` a header, while a bare field name such as `title` carries no
`source`.
Relationship validation/access failures follow their actual typed classification,
not a universal `INVALID_RELATIONSHIP` code. Write errors additionally carry
transaction outcome metadata as described below.

### Custom Error Handling

Typed API errors thrown by getters, setters, computed fields, file detectors, or upload adapters retain their original code and details. For example, throwing `new RestApiResourceError('Upload forbidden', { subtype: 'forbidden' })` from an upload adapter produces a 403 response and still runs temporary-file cleanup.

Unexpected setter/getter/computed failures reject the operation with their
original `cause` and `context: { scopeName, fieldName, phase }`; on writes, this
diagnostic error is the outer `RestApiWriteError`'s cause. HTTP connectors
return 500. Getters no longer retain an untransformed value after failure, and
computed fields no longer substitute null. Use `RestApiValidationError` for
intentional validation rejection (422). Full write-response enrichment fails
before owned commit; borrowed transactions remain the owner's responsibility.
See the [callback migration guide](GUIDE/33-migrating-to-v2.md#setter-getter-and-computed-field-failures)
for examples and intentional fallback handling.

Resource, relationship, many-row and canonical registry write failures use the root
export `RestApiWriteError`. Its immutable `transactionOutcome` is `none`,
`pending`, `committed`, `rolledBack` or `unknown`. Its `cause` preserves the
original thrown value, including frozen errors, while classification fields
such as `code`, `subtype` and `details` remain directly readable. Read errors
retain their existing contract.

HTTP JSON:API write errors include `meta.transactionOutcome`. A failed call can represent a
committed write when a later hook rejects. Retrying that call can duplicate its
effects; neither an HTTP status nor an unknown outcome authorizes automatic
replay. See the [transaction migration guide](GUIDE/33-migrating-to-v2.md#transactions-and-errors)
for all five meanings and cause-chain handling. If acknowledgement is lost,
`unknown` requires application reconciliation before replay or file deletion;
see [commit uncertainty](GUIDE/20-transaction-outcomes.md#when-commit-acknowledgement-is-lost).
Consumer migration remains separate.

```javascript
import { RestApiValidationError } from 'json-rest-api';

await api.customize({
  hooks: {
    beforeSchemaValidatePost: {
      functionName: 'validate-article-title',
      handler: ({ context }) => {
        if (context.scopeName !== 'articles') return;
        const title = context.inputRecord.data.attributes?.title;
        if (typeof title === 'string' && title.length < 10) {
          throw new RestApiValidationError('Title too short', { fields: ['data.attributes.title'] });
        }
      }
    }
  }
});
```

For HTTP customization use the documented transport response/error hooks.
There is no library-wide `api.hook('errorTransform', ...)` API. Preserve typed
error classification, original causes and write outcomes when customizing output.

---

## Advanced Features

### Transaction Support

`api.transaction(callback, context = {})` owns one top-level transaction and
awaits completion hooks before returning the callback value unchanged. The
callback receives a real Knex transaction for library operations and raw SQL.
Await every operation and use a separate context object per enlisted operation.
With AnyAPI storage, a resource added, loaded or reloaded while the callback runs
(`addResource`, `loadResource`, `loadResources`, `reloadSchema`,
`handleSchemaChange`, `createKnexTable`) stores and reads its metadata in this
transaction, on its connection, and is forgotten again (unpublished, or its earlier
schema restored) unless the transaction commits.

```javascript
// Automatic transaction (recommended)
const result = await api.resources.articles.post({
  data: {
    title: 'New Article',
    content: 'Content...'
  }
  // No transaction provided - library creates and auto-commits
});

// Several writes in one managed unit
const article = await api.transaction(async transaction => {
  // Create article
  const article = await api.resources.articles.post({
    data: {
      title: 'New Article',
      content: 'Content...'
    },
    format: 'plain',
    transaction
  });
  
  // Create related comments: one statement per chunk, however many there are
  await api.resources.comments.postMany({
    data: comments.map(commentData => ({
      content: commentData.content,
      article: article.id // the relationship name, not the article_id column
    })),
    transaction
  });
  
  return article;
});
```

Return normally to commit; throw to roll back. A caught participating write or
observed SQL failure still aborts the unit. Do not call `commit()` or `rollback()`
inside the callback. Another `api.transaction()` call creates an independent
top-level unit; compose work by forwarding the existing handle. Raw Knex
transactions remain available for direct SQL and read-only API calls.

See the [managed contract](GUIDE/19-managed-transactions.md)
and [migration guide](GUIDE/33-migrating-to-v2.md#transactions-and-errors).

### Knex Schema Helpers

When a resource is backed by `RestApiKnexPlugin`, its scope also exposes table-management helpers:

```javascript
await api.resources.articles.createKnexTable()

const snapshot = await api.resources.articles.introspectKnexTableSnapshot()
const createMigration = await api.resources.articles.generateKnexMigration()
const diff = await api.resources.articles.generateKnexMigrationDiff()
```

Available helpers:

- `createKnexTable()`
- `addKnexFields({ fields })`
- `alterKnexFields({ fields })`
- `introspectKnexTableSnapshot()`
- `generateKnexMigration()`
- `generateKnexMigrationDiff()`

`generateKnexMigrationDiff()` returns:

```javascript
{
  migration,
  warnings,
  plan
}
```

Important boundaries:

- this is a live-table snapshot diff, not migration-history reconstruction
- `addKnexFields()` and `alterKnexFields()` are field-only helpers
- indexes, foreign keys, and check constraints belong on the full table schema surface

Generated migrations are drafts for review. By default, the diff preserves
undeclared columns, indexes and foreign keys and reports them in `warnings`.
Intentional removals require the corresponding boolean under `options`:
`allowDropColumns`, `allowDropIndexes` or `allowDropForeignKeys`.

Each step that checks the existing rows or makes writers wait is named in
`warnings`. Before changing anything, the migration counts the existing rows that
break a new unique index or foreign key, and refuses if there are any.
`online: true` writes PostgreSQL's online forms: indexes built concurrently, and
foreign keys and checks added `NOT VALID` and then validated. `lockTimeout`
(milliseconds, no default), under `options` of both `alterKnexFields()` and
`generateKnexMigrationDiff()`, makes a statement that waits longer for a lock
fail instead of making later writers queue behind it (PostgreSQL `lock_timeout`,
MySQL and MariaDB `lock_wait_timeout` in whole seconds, SQLite `busy_timeout`);
the session's setting is put back afterwards. Single-precision
float columns behind number fields are reported, and widened to double precision
only with `widenFloatColumns: true` (on MySQL and MariaDB also when another change
to the column restates it). Changing an
explicitly named index or foreign key can still replace it; inspect `plan` and
`warnings` before execution. A column drop cannot retain a dependent index or
foreign key. Full snapshots reject generated columns and SQLite partial or
expression indexes; the guide lists further dialect restrictions. Diff migrations do not generate a working
`down`; write the recovery steps as part of the migration review.

For full examples and dialect notes, see [Knex Schema and Migrations](GUIDE/21-schema-and-migrations.md).

### Batch Operations

Write many records with the [many-row methods](#many-row-writes): one statement
per chunk, all-or-nothing, with the same validation and permissions as single
writes. Group them with other calls in `api.transaction`:

```javascript
await api.transaction(async transaction => {
  await api.resources.articles.postMany({ data: articlesData, transaction })
  await api.resources.articles.patchWhereIds({ ids: staleIds, data: { status: 'archived' }, transaction })
})
```

When each record needs its own hooks (or the resource refuses many-row writes),
call the single-record methods in a loop inside one `api.transaction`.

### Computed Fields

Declare computed fields in `schema`, with `computed: true`, `dependencies` and
`compute: ({ id, attributes, context }) => value`. Computed values are not stored
columns. Callbacks can return promises; requested fieldsets determine which
computed values and their dependencies are evaluated. Dependencies establish
read preparation/order, not a persistent reactive cache. `compute` runs once
per returned and included record, so one that queries storage sends one query
per record of a collection read; derive values from other rows with a query
projection or a resource's `enrichRecord` hook, which reads once per response
(see [storage and failure boundaries](GUIDE/12-field-transformations.md#storage-and-failure-boundaries)).

The resource schema example above declares `word_count`. Request it through
`queryParams.fields`, for example `{ articles: 'title,word_count' }`. See
[field transformations](GUIDE/12-field-transformations.md) for hidden
dependencies, getter ordering and callback context.

### Polymorphic Relationships

Declare a polymorphic belongs-to relationship under the resource's sibling
`relationships` option:

```javascript
relationships: {
  commentable: {
    belongsToPolymorphic: {
      types: ['articles', 'videos', 'photos'],
      typeField: 'commentable_type',
      idField: 'commentable_id'
    }
  }
}
```

For a JSON:API write, send the selected target as relationship linkage,
for example `relationships: { commentable: { data: { type: 'articles', id: '1' } } }`
inside the document's `data`. The target type must be declared and the referenced
record must satisfy visibility/validation rules. Reverse polymorphic relationships
use their declared `via` relationship. See the [polymorphic guide](GUIDE/07-polymorphic-relationships.md)
for complete schemas and reverse declarations.

### Soft Deletes

Soft deletion is an application policy, not a built-in `softDelete` resource
option. Declare a nullable timestamp/marker and explicitly PATCH it when archiving.
Changing `context.method` during DELETE does not change the executing method into
PATCH. Apply a row policy for normal visibility and design a separate authorized
restore path; an arbitrary `include_deleted` filter does not enable bypassing that
policy. See [row policies](GUIDE/17-row-policies.md) and the transaction
contract when archiving must update related records.

### Field-Level Permissions

Declare `hidden` or `normallyHidden` output fields according to their intended
visibility. Output omission is not write authorization. Use trusted application
context and the appropriate validation/permission hook to reject unauthorized
attribute changes before storage. Global customizations must restrict themselves
to the intended `context.scopeName`; write attributes at schema-validation stages
are in `context.inputRecord.data.attributes`.

See [field transformations and visibility](GUIDE/12-field-transformations.md)
and [row policies](GUIDE/17-row-policies.md). Computed values must obey the
selected fieldset and the application's authorization rules too.

### Cross-Table Search

Prefer declared cross-resource search paths so the library can prepare aliases
and apply target-resource visibility. A native join in a custom filtering hook
does not automatically gain those permission checks. Custom SQL must use the
active `context.knexQuery` builder/alias and explicit storage mappings, with
bindings for values. See [native query builders](GUIDE/33-migrating-to-v2.md#native-query-builders-and-explicit-custom-filter-translation)
and [query projections](GUIDE/15-query-projections.md).

### Database-Specific Features

Both Knex plugins expose the detected window-function capability as
`api.knex.capabilities.windowFunctions`. Per-parent include limits require that
capability; the library rejects those limits when detection reports no support.
Detection runs as the plugin starts; if the database does not answer then, the
next storage call detects again, and so on until one succeeds, with concurrent
calls sharing one attempt.
The operation's `context.db` is a Knex connection or transaction. It does not
provide `supportsWindowFunctions` or `supportsJsonb` flags.

Use declared scalar JSON-key query fields for structured-value filtering,
sorting and cursors. Whole object/array fields are not generic query keys;
custom raw SQL remains specific to its actual driver and physical storage.
See the [query projection guide](GUIDE/15-query-projections.md) and
[backend capabilities](GUIDE/30-backend-capabilities.md) for supported
operations, tests and limitations. A dialect branch in a helper is not evidence
that every server version or storage combination has been verified.
