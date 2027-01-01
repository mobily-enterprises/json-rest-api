# Subsystems

## `package` Package and tooling

Owns the published package's front door and everything around the library code
that is not runtime behavior. `index.js` re-exports the public plugins, runtime,
errors and helpers as named ESM exports, and `index.d.ts` with `types/` carries
the public TypeScript contract that downstream consumers such as JSKIT compile
against. `scripts/` holds the development tooling: the native database runner
that starts disposable PostgreSQL, MySQL, MariaDB and Redis servers, query-budget
and stress measurements, documentation checks that execute the guides, package
and public-type checks, and the Jekyll documentation build. `examples/`,
`quickTest.js`, `docs/` and `tests/` also live under this root. It depends on
every other subsystem only by re-exporting or exercising them.

### Source
- Directory `.`

### Program
- `genesis/program/package/public-entry.md`
- `genesis/program/package/maintenance-scripts.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `runtime` Runtime and errors

Owns the `JsonRestApi` instance that every plugin installs into: resource
registration, the `api.resources` surface, managed transactions and their
outcome callbacks, logging, and the typed error classes and formatters that
every operation reports failures with, including the classification of
database driver errors (lost races, an unreachable database) into those
classes, and the shared install-time checks of plugin options. It also owns
the system context used for population-wide work such as jobs. Plugins in `resource-api`, `connectors`
and storage build on these seams rather than defining their own.

### Source
- Directory `lib`

### Program
- `genesis/program/runtime/json-rest-api.md`
- `genesis/program/runtime/errors.md`
- `genesis/program/runtime/system-context.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `resource-api` Resource API and plugins

Owns the REST API core and its optional plugins. `RestApiPlugin` compiles
resource schemas and relationships, registers the resource methods (query,
get, related reads, aggregates, scoped reads, single and many-row writes,
relationship writes) and runs their hooks, permissions and transactions. The
two storage plugins persist resources either in ordinary Knex tables or in the
canonical AnyAPI store, through shared storage adapters, query builders and
write helpers under `plugins/core/lib`. Optional plugins add autofilters, row
policies, query projections, labels, positioning, bulk operations, CORS, file
uploads and Socket.IO live updates. HTTP transport belongs to `connectors`,
the AnyAPI registry to `anyapi`, and file storage backends to `file-storage`.
Applications define their tables through their resources; the Knex table
helpers (`createKnexTable`, `generateKnexMigration` and the migration diff)
also give those tables `idx_<table>_<columns>` lookup indexes on the columns
the library reads by, and the AnyAPI registry's tables are created by
`ensureAnyApiSchema` in the application's database. One table belongs here:
`PositioningPlugin`, when installed, creates `json_rest_api_positioning_locks`
(one lock row per positioned resource) and, with `autoIndex`, declares an
`idx_<table>_positioning` index with each positioned application table, or
builds it online at registration on a table that exists already; on AnyAPI
storage it instead builds an `any_records_positioning_<hash>` index on the
`anyapi` subsystem's shared `any_records` (tenant, resource, group slots,
position slot) for each positioned resource none of whose fields sits in a plain
string or JSON slot.
These live in the application's database, which the Stack
declares no resource for, so they are recorded here rather than as owned data.

### Source
- Directory `plugins/core`

### Program
- `genesis/program/resource-api/rest-api-plugin.md`
- `genesis/program/resource-api/reads.md`
- `genesis/program/resource-api/includes.md`
- `genesis/program/resource-api/writes.md`
- `genesis/program/resource-api/many-row-writes.md`
- `genesis/program/resource-api/bulk-operations.md`
- `genesis/program/resource-api/knex-storage.md`
- `genesis/program/resource-api/anyapi-storage.md`
- `genesis/program/resource-api/autofilter.md`
- `genesis/program/resource-api/row-policy.md`
- `genesis/program/resource-api/query-projections.md`
- `genesis/program/resource-api/labels.md`
- `genesis/program/resource-api/positioning.md`
- `genesis/program/resource-api/cors.md`
- `genesis/program/resource-api/file-handling.md`
- `genesis/program/resource-api/socketio.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `connectors` HTTP connectors

Owns the Express (4 and 5) and Fastify connectors that expose resource
methods and custom routes over HTTP: route registration, request and query
parsing, multipart detection, conditional-request validators, transport
schemas and the mapping of library errors to HTTP responses. It works through
the `resource-api` methods, with one exception: a conditional (`If-Match`)
write re-reads the resource through `get` and then calls `resource-api`'s
`lockRelationshipParent`, which runs `UPDATE <table> SET id = id` on the
resource's row through its storage adapter inside the write's transaction.

### Source
- Directory `plugins/core/connectors`

### Program
- `genesis/program/connectors/express.md`
- `genesis/program/connectors/fastify.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `anyapi` AnyAPI registry

Owns the canonical AnyAPI store's registry: stored resource definitions,
field slots and their capacity, schema synchronisation, the canonical link
store for relationships, the canonical relationship reader that loads
includes and default linkage for AnyAPI storage, and `ensureAnyApiSchema`,
which creates the store's tables and their indexes, building a missing index
of an existing table online. It also owns unique fields: the declaration rules, the
`any_unique_keys` mapping it keeps in step with each resource's definition,
and the database trigger that fills `any_records`' key columns on every write,
whoever writes. The same trigger fences schema changes: each write of a field
names the resource's schema version in the nullable `any_records.schema_version`
column, and the trigger refuses a write naming a version the resource's
`any_resource_configs` row has moved past. An online slot move keeps its state
(`slotMove`) in that row's stored definition until it finishes. The AnyAPI
storage plugin in `resource-api` reads and writes through it, turns a broken
key into the library's unique-violation error and a refused version into a
`schema_changed` write conflict it reloads and repeats once.
These tables live in the application's database, which the Stack declares no
resource for, so they are recorded here rather than as owned data.

### Source
- Directory `plugins/core/lib/anyapi`

### Program
- `genesis/program/anyapi/registry.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `file-storage` File storage backends

Owns the storage adapters that the file-handling plugin saves uploaded files
through; the library ships `LocalStorage` for the local disk.

### Source
- Directory `plugins/storage`

### Program
- `genesis/program/file-storage/local-storage.md`

### Data owned
- Nothing.

### Data used
- Nothing.
