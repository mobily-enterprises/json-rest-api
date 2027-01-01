# Testing json-rest-api

Use Node 24 (`nvm use`); the library requires Node 24+, and the development/CI
matrix tests Node 24 only. Install with `npm ci`. The
[contributing guide](../docs/contributing.md) covers clean-checkout
prerequisites, including Ruby/Bundler for documentation.

## Choosing checks

| Command | Scope |
| --- | --- |
| `npm test` | Complete default SQLite suite: every `tests/*.test.js` and the disposable-database check |
| `npm run test:anyapi` | The suite's storage-dependent files with canonical storage selected (files that pin their storage or never read it ran in `npm test`) |
| `npm run verify` | Internal and packed public types, query budgets in both modes, `npm test`, `npm run test:anyapi`, Express 4 in both modes, lint and documentation; every part runs even after one fails, then the failed parts are named |
| `npm run test:doc-examples` | Every documentation-example check below, side by side, naming each one that failed; its own Stack Verification part, not in `verify` |
| `npm run typecheck` | `tsc` over the files `tsconfig.json` includes; a JavaScript file is checked only with its own `// @ts-check`. `tests/types/*` are compiled, never run: each `@ts-expect-error` there names the code it expects (`// @ts-expect-error TS2554 why`), and `scripts/check-type-contracts.js` then requires exactly that error on the next line and none elsewhere |
| `npm run test:public-types` | Strict consumer compilation against an extracted npm tarball, runtime/type export agreement, negative public-import checks, and that packed docs link to and import (`json-rest-api/<path>`) only shipped files; shares installed dependency files |
| `npm run test:clean-package` | Installs the actual tarball into a fresh temporary consumer without shared dependencies; checks optional-peer-free imports, missing Express diagnostics and SQLite CRUD in both storage modes |
| `npm run test:api-reference` | Executes selected literal API-reference schema/hook examples and checks their CRUD, computed-field, filter, pagination and error behavior in both SQLite storage modes |
| `npm run test:quickstart` | Executes the literal quickstart setup, calls and Express server on an allocated port; checks SQLite results and HTTP reads/writes; also runs the README quick start and refuses any Knex warning |
| `npm run test:setup-guide` | Executes the initial setup SQLite example and response-default overrides from the guide |
| `npm run test:relationship-guides` | Executes belongsTo, hasMany and polymorphic guides in both SQLite modes and the direct-pivot many-to-many guide in ordinary storage; checks includes, filters, membership and pivot metadata |
| `npm run test:tutorial-guides` | Executes searching, pagination, PUT/PATCH, many-row write, scoped read and lock, relationship-endpoint, transformation, temporal, projection, hook, autofilter, row-policy, plugin and Fastify injection examples in both SQLite storage modes, the CORS chapter's Express server (preflight headers and the 403 document) and the positioning chapter's setup and calls (the many-row and scoped-read chapters in table storage only); custom service methods without storage |
| `npm run test:tutorial-guides:databases` | Runs the same executable tutorial assertions on SQLite/PostgreSQL/MySQL and both storage modes using isolated databases; requires the native database setup |
| `npm run test:server-examples` | Runs the URL override example and quickTest as child servers; checks HTTP responses with ordinary SQLite/Express |
| `npm run test:file-guide` | Executes the file guide's actual setup with ordinary SQLite and Express 5/4; verifies multipart, served bytes and rejection cleanup in temporary directories |
| `npm run test:socket-guide` | Executes the Socket.IO guide's actual public server setup on Express 5/4 and checks the documented subscription protocol with a real client |
| `npm run test:migration-guide` / `npm run test:migration-guide:databases` | Executes selected After snippets of the v2 migration guide and every After block of the v3 guide (a block count guards them), with result, relationship and transaction assertions, plus the schema guide's mapped-ID example and generated table migration; SQLite by default or SQLite/PostgreSQL/MySQL |
| `npm run test:migration-guide:package` | The same migration-guide examples against an extracted tarball, reporting its hash; reuses local test dependencies |
| `npm run test:conformance` | Shared conformance suites in both storage modes |
| `npm run test:queries`, `test:authorization`, `test:temporal`, `test:id-contracts`, `test:socketio`, `test:multipart` | Named selections of `tests/*.test.js` in both storage modes; each file is also in `npm test`, and in `npm run test:anyapi` when its work depends on the storage mode |
| `npm run test:connectors` | Express 5, Express 4, Fastify, multipart, CORS, HTTP validators/conditional client, bulk routes and Socket.IO selections in both modes |
| `npm run test:query-budgets` | Enforced query-count and behavior budgets: the basic shapes compared at 10 and 200 books and held to exact counts, many-row writes at 101 and 1,000 rows (each further 500-row chunk adds only its write statements, and on MySQL and MariaDB a patch's or delete's locking read); elapsed time and heap readings are informational |
| `npm run test:stress` | Bounded repeated authorized relationship reads and owned/managed commit/rollback workloads in both SQLite storage modes; read costs compared at 10 rows and the configured size, per-operation SQL ceilings as a backstop, result/completion checks and observational timing/memory reports; see [stress configuration](../docs/contributing.md#resource-stress-checks) |
| `npm run test:databases` | Disposable SQLite, PostgreSQL and MySQL servers in both modes; with no files, the query-budget script, `tests/integration/database-environment.test.js` and every test that reaches a database through `createTestDatabase` or `createConformanceFixture` (directly or through a fixture), so driver-specific cases run |
| `npm run test:databases:proven` | The declared native check: PostgreSQL and MariaDB in both modes. MySQL is not proven yet: the test environment has no MySQL server, and the MySQL job refuses MariaDB by design |
| `npm run test:databases:sqlite`, `:pg`, `:mysql`, `:mariadb` | The same runner with one client |
| `npm run test:redis` | Separate real Redis/Socket.IO integration selection |
| `npm run lint` | Maintained runtime, tests and scripts |
| `npm run docs` | Build the documentation site |

`npm run verify` does not run the native database or Redis jobs, the
documentation-example checks (`npm run test:doc-examples`; run it when a change
touches docs/API.md, a guide, the quickstart or the examples it executes),
package-install checks, or downstream application checks. Run the relevant
additional jobs for the changed boundary. Native services require local binaries;
use the [database and Redis setup](../docs/contributing.md#real-databases-and-redis) instructions.

Every Node test script takes files and then runs only those; `--list` prints the
files a run would take and runs no test:

```sh
npm test -- tests/conformance-write-diagnostics.test.js
npm run test:anyapi -- tests/conformance-write-diagnostics.test.js
npm run test:connectors:express4 -- tests/cors-transport.test.js
npm run test:databases:pg -- tests/conformance-write-diagnostics.test.js
npm run test:databases:mysql -- tests/conformance-write-diagnostics.test.js
```

How the runs work, all set in [scripts/test-config.js](../scripts/test-config.js):
files run side by side within the machine's test budget (`V64_TEST_CONCURRENCY`,
otherwise half the CPUs); each test has a 30-second limit, and a test that needs
more carries a written exception with its measured time (`git grep -n "Time-limit exception"`),
never a raised limit to make a slow test pass; every storage mode runs even after
one fails; and each run ends with its slowest tests. The Express 4 selection picks
tests by title and fails for a file, or a title pattern, that selects none.
A new test file needs no listing: `npm test` finds it, and `npm run test:anyapi`
takes it when it reads the storage mode through the test helpers.

Native Windows is not part of the verified development matrix.

## Writing a suite

Create `tests/feature-name.test.js`. Reuse the factories in the modules under
[fixtures/](fixtures/) (most in [api-configs.js](fixtures/api-configs.js); the
data-access, lock-policy, locked-link and runtime fixtures have modules of their
own); add resource declarations to an appropriate factory there, never directly
in a test file. Compile-only type contracts under [types/](types/) declare
resources on purpose and are exempt. Instantiate once
in `before`, reset data in `beforeEach`, and close resources in `after`. Data a
describe only reads is seeded once: `const seeding = fixture.seedOnce(seedFn)`
and `await seeding.ensure()` first in each test, which resets and reseeds only after
a change: any statement that may write, sent on the fixture's connection by the
API, a raw query or the fixture itself, marks it changed. Declarations a test expects to be
refused share one database per describe: `const database = useRefusalDatabase()`
([helpers/test-database.js](helpers/test-database.js)) at the describe's top level,
then the API factory on `database.knex` inside `assert.rejects`.

Shared helpers, so files do not rebuild their own:

- refusals: `refusedAt(field, { rule, message, type })` for `assert.rejects`, and
  `refusalOf(error, type)` for the refusal of a class anywhere in the cause chain
  ([helpers/test-utils.js](helpers/test-utils.js)), never a one-level `error.cause ?? error`;
- HTTP: `createConnectorApp(connector)` and `connectorClient(app, connector).send(method, url, { body, headers })`
  ([helpers/http.js](helpers/http.js)), which keep the Express 4 selection's swap working;
- Socket.IO: `connectSocket(server, { token, auth, transport, expectError })` and `closeSockets()`
  ([helpers/socketio.js](helpers/socketio.js));
- a describe that pins its storage: `describe(title, storageMode.only('knex', reason), fn)`,
  so it runs in one invocation and is skipped, with its reason, in the other.

For driver-aware coverage, use
[createConformanceFixture](fixtures/conformance.js). Its `reset()` delegates to
`cleanTables`, its `seed()` writes through the public API, and `close()` releases
the database and registry state. It verifies the selected storage mode. Pass all
physical tables owned by a custom fixture in its `tables` mapping. Suites using
`createTestDatabase` also honor the selected database. On SQLite, a database without
`concurrent: true` is one in-memory connection whatever `maxConnections` asks
for, since each connection to `:memory:` would open an empty database of its own;
`maxConnections` sizes the pool of a native server or a `concurrent` SQLite file. A test that constructs
SQLite directly remains a SQLite test when launched by the native runner.

For a shared driver-aware example, see
[conformance-write-diagnostics.test.js](conformance-write-diagnostics.test.js).
Use the assertion and document helpers in
[helpers/test-utils.js](helpers/test-utils.js) for consistent JSON:API checks.
Seed through the API, with `postMany` for many rows; inspect raw storage only when the assertion specifically
concerns persistence, mappings, migrations or transaction visibility. Explain
that boundary in the test rather than comparing raw rows to API representations.
Volume and lock fixtures may seed raw rows in bulk (`seedStorageAdapterRecords`, 500 rows per statement) where
thousands of rows through the API would be most of the test's time.

## Current request contract

Use `format: 'jsonapi'` by default in tests. Explicitly test `format: 'plain'`
when plain responses are the subject. The removed `simplified` and
`returnFullRecord` options belong only in rejection/migration regressions.
Writes use `returning: 'none'`, `'minimal'` or `'full'`; request `'full'` when
asserting returned attributes. Context remains the second method argument.

```javascript
const created = await api.resources.books.post({
  document: createJsonApiDocument('books', { title: 'My Book' }, {
    country: createRelationship(resourceIdentifier('countries', countryId))
  }),
  format: 'jsonapi',
  returning: 'full'
}, context)
assertResourceAttributes(created.data, { title: 'My Book' })
```

Use JSON:API relationships for foreign keys, and string resource identifiers.
Configure searchable/sortable fields in the fixture before exercising queries.
Pass filters, sorting and pagination through `queryParams`, matching existing
conformance cases. Do not assume native row IDs or driver result shapes are
public representations.

## Evidence and cleanup

For a bug fix, first demonstrate the regression against the failing source where
practical, then check the corrected behavior and relevant failure interactions.
Use real independent connections for concurrency claims. Keep generated seeds
and replay details when using generated cases: `tests/conformance-generated.test.js`
and `tests/conformance-model.test.js` read `FC_SEED`, `FC_RUNS` and `FC_PATH`
(and `FC_REPLAY_PATH` for the model's command sequence), all printed by a failing
case. Replay one case in its own file and test, with the storage mode it failed in:

```sh
JSON_REST_API_STORAGE=anyapi FC_SEED=<seed> FC_PATH=<path> FC_RUNS=1 \
  node --test --test-name-pattern='round-trips generated field values' tests/conformance-generated.test.js
```

Test rollback, original error
identity and external side effects when those are affected.

A successful job must exit zero. Inspect final pass/fail/cancel/skip counts;
expected error logs are not themselves failures. Explain material skips and
fixed-backend fixtures. Close database pools, HTTP servers, sockets, timers and
temporary services in teardown, including setup-failure paths.

Run `npm test` before each push and the full gate plus affected integrations for
changes spanning shared boundaries. Record commands, Node/driver versions and
source state in the pull request or release notes.
Consumer verification is separately scoped: the package-check script requires
an explicit consumer path and command, and passing library tests does not prove
an application migration. Follow the migration guides ([to 2.0](../docs/GUIDE/33-migrating-to-v2.md),
[to 3.0](../docs/GUIDE/35-migrating-to-v3.md)) when adapting application code.
