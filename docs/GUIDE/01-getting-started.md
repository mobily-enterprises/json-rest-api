---
title: "Getting started"
chapter: 1
chapter_label: "01"
---

# 01. Getting started

The guide uses a book catalog with countries, publishers, authors, books and
book-author links. Start with countries here; subsequent chapters add the
related resources. The [quickstart](../QUICKSTART.md) provides a complete
Express server with related publishers and authors.

Use Node 24 or newer; development verification runs on Node 24. These examples
use the v3 contract; see the [migration guide](35-migrating-to-v3.md).

## Install and create a resource

```bash
npm init -y
npm pkg set type=module
npm install json-rest-api knex better-sqlite3
```

Save this as `index.js`. The database is in memory, so records disappear when
the process exits. Resource schemas are flat field maps. Related resources are
not declared in this first example because their definitions come later.

```javascript
import { JsonRestApi, RestApiPlugin, RestApiKnexPlugin } from 'json-rest-api'
import knexLib from 'knex'

const knex = knexLib({
  client: 'better-sqlite3',
  connection: { filename: ':memory:' },
  useNullAsDefault: true
})
const api = new JsonRestApi({
  name: 'book-catalog-api',
})

try {
  await api.use(RestApiPlugin)
  await api.use(RestApiKnexPlugin, { knex })
  await api.addResource('countries', {
    schema: {
      name: { type: 'string', required: true, maxLength: 100, search: true },
      code: { type: 'string', maxLength: 2, unique: true, search: true }
    }
  })
  await api.resources.countries.createKnexTable()

  const country = await api.resources.countries.post({
    data: { name: 'United States', code: 'US' }
  })
  const refetched = await api.resources.countries.get({ id: country.id })
  console.log('Country:', refetched)

  const matches = await api.resources.countries.query({
    queryParams: {
      filters: { code: 'US' },
      sort: ['name'],
      page: { number: 1, size: 10 }
    }
  })
  console.log('Matches:', matches.data)

  const changed = await api.resources.countries.patch({
    id: country.id,
    data: { name: 'United States of America' },
    returning: 'minimal'
  })
  console.log('Changed identifier:', changed)

  const document = await api.resources.countries.get({
    id: country.id,
    format: 'jsonapi'
  })
  console.log('JSON:API attributes:', document.data.attributes)
} finally {
  await knex.destroy()
}
```

Run `node index.js`. The first record has name `United States` and code `US`;
the query returns that record. PATCH returns `{ type: 'countries', id: country.id }`.
The final JSON:API read has `data.attributes.name` equal to
`United States of America`.

When adapting later examples to this script, insert their operations inside the
`try` block after resource registration and before the database is destroyed.

## Logging

Logging is silent unless you supply a logger. For example:

```javascript
const api = new JsonRestApi({
  name: 'app',
  logger: { warn: console.warn, error: console.error }
})
```

The logger can supply `trace`, `debug`, `info`, `warn`, `error` and `fatal` methods.
Missing methods are silent. Your logger controls formatting and filtering.
A write or request the library refuses (a 4xx: invalid input, not found, a
unique clash) is logged at `info`; a failure of the server, at `error`. With the
logger above, refusals are not logged.
Resource and connector diagnostics use the library's bounded error formatting;
see the [API reference](../API.md) for diagnostic and error contracts.
The old `log` and `logging` constructor options are rejected.

## Database configuration

`RestApiKnexPlugin` uses the supplied Knex instance. Install the driver for the
selected database. For PostgreSQL, use `npm install pg` and configure:

```javascript
const knex = knexLib({
  client: 'pg',
  connection: {
    host: process.env.DATABASE_HOST,
    user: process.env.DATABASE_USER,
    password: process.env.DATABASE_PASSWORD,
    database: process.env.DATABASE_NAME,
    port: Number(process.env.DATABASE_PORT ?? 5432)
  }
})
```

For MySQL 8, use `npm install mysql2` and configure:

```javascript
const knex = knexLib({
  client: 'mysql2',
  connection: {
    host: process.env.DATABASE_HOST,
    user: process.env.DATABASE_USER,
    password: process.env.DATABASE_PASSWORD,
    database: process.env.DATABASE_NAME,
    port: Number(process.env.DATABASE_PORT ?? 3306)
  }
})
```

Both read the connection settings from environment variables. Set them in the
deployment, or in a local `.env` file that stays out of the repository, rather
than writing a password into source code.

The project's checks prove SQLite through better-sqlite3, PostgreSQL through pg
and MariaDB through mysql2. MySQL 8 through mysql2 is supported in code and has
a CI job, but is not proven yet: the test environment has no MySQL server.
Review the [backend capabilities](30-backend-capabilities.md) before switching:
precision, collation, schema evolution and transaction behavior have
backend-specific limits. Other Knex clients are unverified.

## Method arguments and response options

Call resources through `api.resources.countries`. Methods accept operation
parameters first and optional application context second. Plain write records
go in `data`; JSON:API write documents go in `document`. Supply exactly one of
these keys. The target ID, transaction handle and response options
remain outside the record. Query selection goes in `queryParams`.

| Option | Values | Programmatic default |
| --- | --- | --- |
| `format` | `'plain'`, `'jsonapi'` | `'plain'` |
| `returning` | `'none'`, `'minimal'`, `'full'` | `'full'` |

`format` selects the output representation independently of input. Plain `get`
returns a record; plain `query` returns a collection whose `data` contains
records. JSON:API output is a document with `data`. Either output can be requested
with either input key. Record attributes never become top-level method parameters.

For POST, PUT and PATCH, `returning: 'minimal'` returns `{ type, id }` in plain
format or `{ data: { type, id } }` in JSON:API format. `returning: 'none'` returns
undefined. Full responses run the resource read/enrichment path, including its
visibility rules and selected fields. DELETE and relationship writes return
undefined. `returning` does not change read results.

You can set programmatic defaults when installing `RestApiPlugin`, override
them in a resource definition, and override those defaults for a particular
call. Each setting accepts a single value, not a per-method map or boolean.

```javascript
await api.use(RestApiPlugin, { format: 'plain', returning: 'minimal' })
await api.addResource('countries', {
  returning: 'full',
  schema: { name: { type: 'string', required: true } }
})
const result = await api.resources.countries.post({
  data: { name: 'Canada' },
  returning: 'none'
})
// result is undefined
```

This is an alternative configuration for a fresh API instance; do not install
the plugin or register the same resource twice in the initial script.

PUT creates a missing target or replaces a visible existing record according
to schema requirements, defaults and nullability. PATCH changes supplied fields.
Both accept the target ID as `params.id` or in the input record; conflicting
IDs are rejected. For exact payloads, relationships and pagination, see the
[API reference](../API.md).

## HTTP endpoints

The library provides [Express](../QUICKSTART.md) and
[Fastify](23-fastify.md) connectors. Install the connector before resource
registration. Express exposes `api.http.express.router` and
`api.http.express.notFoundRouter`, which your application mounts with `app.use`.
The quickstart contains the complete setup and shutdown code.

Generated HTTP routes explicitly use JSON:API format and full write responses.
They do not inherit a resource's programmatic plain/minimal defaults. There is
no separate simplified-transport switch.

A mounted resource has no access control of its own: every caller who can
reach the server may use every method on it. Decide who may do what with
[permission hooks](13-hooks-and-lifecycle.md#cache-permission-information-across-hooks)
or [row policies](17-row-policies.md) before anyone else can reach the server.

For a server exposing the countries resource at `/api`, create a country with:

```bash
curl -i -X POST http://localhost:3000/api/countries \
  -H 'Content-Type: application/vnd.api+json' \
  -d '{"data":{"type":"countries","attributes":{"name":"United Kingdom","code":"GB"}}}'
```

Successful POST returns 201 with a JSON:API document. Use its `data.id` in a
subsequent GET, for example `curl http://localhost:3000/api/countries/1` on an
otherwise empty database. Successful PUT/PATCH with a response body return 200;
DELETE returns 204 with no body. A custom endpoint selecting no write result
returns 204; it must not send a JSON body with that status. These describe normal
successful responses; application hooks can reject requests or customize responses.

## Limits and resource configuration

Configure limits through documented plugin/resource options, rather than
mutating compiled resource metadata after registration.

| Option | Default | Purpose |
| --- | --- | --- |
| `queryDefaultLimit` | `20` | Default collection size |
| `queryMaxLimit` | `100` | Maximum requested collection size |
| `includeDepthLimit` | `3` | Maximum nested include depth; a value that is not a positive integer is refused when the plugin or resource is registered |
| `enablePaginationCounts` | `true` | Counts for numbered pagination: each numbered page also counts every matching row; turn it off, or use cursor pages, on large collections |
| `idProperty` | `'id'` | Physical primary-key column for table-backed resources |
| `normalizeId` | Built-in normalizer | Canonical resource identifiers |

Counts do not turn cursor pagination into numbered pagination. Omitted or empty
page options read the first cursor page at the default size; its
`meta.pagination.hasMore` and `links.next` say whether more rows follow.
`sortableFields` and `defaultSort` control resource sorting; see
[pagination and ordering](09-pagination-and-sorting.md) for their contracts.

## Logical IDs and Physical Columns

For table-backed resources, `idProperty` defines the physical primary-key column. The API surface still uses the logical resource id.

- plain writes use `data.id`
- JSON:API writes use `document.data.id`
- responses expose `id` or `data.id`
- the resource id is not part of `attributes`

```javascript
await api.addResource('profiles', {
  idProperty: 'user_id',
  schema: {
    id: { type: 'id', required: true, storage: { column: 'user_id' } },
    displayName: { type: 'string', required: true },
    loginCount: { type: 'number', defaultTo: 0 }
  },
  tableName: 'profiles'
});
```

For table-backed resources, storage columns default to snake_case, so `displayName` maps to `display_name` and `loginCount` maps to `login_count`. Use `storage.column` for a per-field override, or `storage: { naming: 'exact' }` when physical column names should match logical field names exactly.

## ID normalization

`normalizeId` lets you canonicalize resource identifiers before the library reads, writes, validates, or links records.

The default normalizer already handles the common cases:

- trims surrounding whitespace from strings
- converts finite numbers and bigints to strings
- rejects values that normalize to an empty identifier

You only need to provide `normalizeId` when your resource ids need additional canonicalization, such as uppercasing, lowercasing, or removing formatting characters.

```javascript
await api.use(RestApiPlugin, {
  normalizeId: (value) => {
    if (value === null || value === undefined) return null

    const normalized = String(value).trim()
    return normalized ? normalized.toUpperCase() : null
  }
})

await api.addResource('countries', {
  // Override the plugin-wide normalizer for this one resource
  normalizeId: (value) => {
    if (value === null || value === undefined) return null

    const normalized = String(value).trim()
    return normalized ? normalized.toLowerCase() : null
  },
  schema: {
    name: { type: 'string', required: true }
  }
})
```

Normalization is applied consistently to:

- `get`, `put`, `patch`, `delete`, `getRelated`, and `getRelationship` parent ids
- explicit resource ids in `POST`, `PUT`, and `PATCH` documents
- relationship identifiers supplied to `postRelationship`, `patchRelationship`, and `deleteRelationship`

The resource-level `normalizeId` override also applies to relationship identifiers when that resource appears as the related target.

If an id normalizes to an empty value:

- existing-resource operations behave as `not_found`
- explicit `POST` document ids are rejected as validation errors on `data.id`

For full examples of table creation, physical column naming, and migration generation, see [Knex Schema and Migrations](21-schema-and-migrations.md).

## Transactions and database helpers

Use `api.transaction(callback, context?)` for a unit of library writes and pass
its managed handle as each operation's `transaction` parameter. Raw Knex
transactions are available for direct SQL and reads; they are not accepted as
owners of library writes. See [managed transactions](19-managed-transactions.md)
and [transaction outcomes](20-transaction-outcomes.md) before composing operations.

`api.knex.instance` exposes the supplied Knex instance and
`api.knex.capabilities` describes detected backend capabilities. The plugin
observes them as it starts; if the database does not answer then, they read
as unknown (`dbInfo.version` is `'unknown'` and `dbInfo.error` says why) and
the next call that reaches the database observes them again. Table-backed
resources provide `createKnexTable`, `introspectKnexTableSnapshot`,
`generateKnexMigration`, `generateKnexMigrationDiff`, `addKnexFields` and
`alterKnexFields`. These helpers have different applicability to canonical
storage; use the [schema and migration guide](21-schema-and-migrations.md)
for examples and limitations.

Continue with [the starting point](03-running-example.md) or return to
the [guide index](index.md).
