---
title: "Contributing"
---

# Contributing

Use **Node 24** for development and verification. The library requires Node 24 or
newer; `.nvmrc` pins the version used by this repository and CI. Do not add a
second Node-version matrix without a concrete compatibility requirement.

## Setup

```sh
nvm install
nvm use
npm ci
```

SQLite fixtures need no external database or credentials. If the native SQLite
driver compiles from source, install Python 3, make and a C/C++ compiler.
Documentation uses Ruby 3.2 and Bundler 2.6.9. Install Bundler and run `npm run docs`;
the script installs missing gems into `docs/vendor/bundle` before building.
`npm run docs:dev -- --no-open` serves the site without opening a browser.

## Repository layout

| Path | Purpose |
| --- | --- |
| `index.js`, `index.d.ts` | Public exports |
| `lib/` | Runtime, errors, diagnostics and transaction ownership |
| `plugins/` | Resource operations, storage and optional integrations |
| `types/` | Public TypeScript contracts |
| `tests/fixtures/`, `tests/helpers/` | Resource factories and test infrastructure |
| `tests/*.test.js` | Library regression suites |
| `examples/` | Maintained runnable examples and data migration utilities |
| `scripts/` | Documentation, package and verification tools |
| `docs/GUIDE/` | User guides and the application migration guide |
| `old/` | Inactive history; excluded from packaging and automated discovery |

[Architecture](architecture.md) explains the main execution boundaries.
`tests/README.md` in a source checkout contains fixture conventions and the command matrix.

## Conventions

Code:

- ESM only (`"type": "module"`). Export named symbols; add no `default` export.
- Two-space indentation. Keep the existing spacing of JSON fixtures and migration files.
- Runtime files are named in lower-kebab case (`rest-api-knex-plugin.js`), and tests
  mirror them (`bulk-operations.test.js`).
- Reuse or extend the helpers and error types in `lib/` before adding a utility
  elsewhere; a new public plugin or helper is exported from `index.js`.
- Comments are brief and kept for decisions the code does not make obvious.

Tests:

- Create the API once per suite with `createConformanceFixture` from
  `tests/fixtures/conformance.js`, and reset state in `beforeEach` (its `reset()` calls
  `cleanTables()`).
- Declare resources through the factory modules in `tests/fixtures/` (mostly
  `api-configs.js`), never with `api.addResource` in test code; the compile-only type
  contracts in `tests/types/` are exempt. Seed data through the public API or the
  fixture's `seed()`.
- Use `format: 'jsonapi'` unless the test is about `format: 'plain'`, and `returning`
  to choose a write's response. Removed options appear only in rejection and migration
  tests.
- Check responses with the shared helpers in `tests/helpers/test-utils.js`.

Commits and pull requests:

- Subjects are short and capitalised, naming the affected area first (`Access rules
  tightened`); related changes are grouped per commit.
- A pull request gives a short summary, the linked issue, the plugins or resources it
  affects, and the `npm test` output or why it was skipped. Externally visible changes
  come with sample payloads, and configuration changes are documented in `docs/`.
- Secrets stay in local `.env` files, which git ignores.

## Verification

Run focused suites for changed behavior. Reserve the comprehensive gate for
changes that need it and release preparation:

```sh
npm run verify
```

This runs checked JavaScript/types, packed public declarations and imports,
query budgets, the complete SQLite suite and its storage-dependent files again
with AnyAPI storage, Express 4 checks, lint and the documentation build. It runs
every part even after one fails, then names each failed part. A storage-specific
test may be skipped in one mode and executed in the other; inspect both results
before calling it untested.

`npm test`, `npm run test:anyapi` and the other Node test scripts take test files
(`npm test -- tests/cors.test.js` runs that file alone) and add `--list` to print
the files a run would take. `scripts/test-config.js` holds each part's files, the
per-test time limit and its written exceptions, and the concurrency: each test
has 30 seconds (a test that needs more carries a written exception with its measured
time), each storage-mode run of the SQLite parts 10 minutes, and files run side by side
within `V64_TEST_CONCURRENCY`, otherwise half the CPUs.

`npm run test:clean-package` installs the actual tarball in a fresh temporary
consumer and checks optional dependencies plus ordinary/canonical CRUD.
`test:api-reference`, `test:quickstart`, `test:setup-guide`, `test:relationship-guides`,
`test:tutorial-guides`, `test:server-examples`, `test:migration-guide`,
`test:migration-guide:package`, `test:socket-guide` and `test:file-guide` execute
maintained documentation examples on SQLite; `npm run test:doc-examples` runs all of
them side by side and names each one that failed. CI's `examples` job runs it on every
push and pull request; `npm run verify` runs none of them, so run it when a change
touches what the examples show. The native variants `test:tutorial-guides:databases` and
`test:migration-guide:databases` run only when launched, and need the native database setup.
`npm run test:migration-guide:package` executes the migration guide's selected
examples against an extracted tarball and reports its hash. It reuses local test
dependencies; the separate clean-package check verifies fresh installation.

Tests and package tools use temporary directories and dispose of their databases,
servers and sockets. They do not operate on application databases. Consumer checks
require an explicit path and command; library verification does not establish an
application migration.

## Resource stress checks

For smaller repeatable measurements, `node scripts/measure-write-lifecycles.js`
records SQL counts and checks child-hook order for reverse-relationship
writes, and fails when a reverse child costs more than its PATCH and the reads
its pipeline runs: the counts at 1, 10 and 40 children must differ by exactly
that per child. No package script runs it; run it after changing
reverse-relationship writes. It supports both storage modes and the database
runner.
`node scripts/measure-diagnostics.js` reports bounded logger formatting cost;
its local timings are observations, not pass/fail performance thresholds.

`npm run test:stress` runs a bounded workload in both SQLite storage modes,
separately from the full suite. It repeats authorized, paginated `tasks` and
`shared_tasks` relationship reads with polymorphic `subject` includes. The
fixture contains equal visible, policy-hidden and foreign-workspace groups;
every response must contain exactly the expected visible records and includes.

Four sequential write scenarios check owned and managed commit/rollback,
persisted values and exact completion-hook counts. SQL is attributed to each
operation with `AsyncLocalStorage`; zero runtime metadata lookups are enforced.
Before the workload, each read scenario must cost the same statements for a page
of 5 of 10 rows as for a page of the configured size of the configured rows
(reported as `sizeComparison`), so per-row work fails the run at any size; fixed
per-operation query ceilings remain a backstop. SQL attribution failures fail
the run.

To save one JSON report directly:

```sh
out=$(mktemp -d)
node scripts/stress-resources.js > "$out/knex.json"
JSON_REST_API_STORAGE=anyapi node scripts/stress-resources.js > "$out/anyapi.json"
```

Store reports outside the tracked source tree. The report includes configuration,
environment, per-scenario query counts, latency p50/p95/p99, throughput and memory
samples. Timing includes correctness checks; writes include a persisted-state
read. There are no machine-dependent latency or memory pass thresholds.

| Environment variable | Default | Allowed values |
| --- | ---: | --- |
| `JSON_REST_API_STRESS_ROWS` | 100 | 1–1000 per visibility group |
| `JSON_REST_API_STRESS_READS` | 200 | 2–100000 per batch |
| `JSON_REST_API_STRESS_WRITES` | 32 | 4–20000 per batch, alternating four scenarios |
| `JSON_REST_API_STRESS_CONCURRENCY` | 4 | 1–32 overlapping read operations |
| `JSON_REST_API_STRESS_BATCHES` | 1 | 1–100 repetitions against the same fixture |
| `JSON_REST_API_STRESS_PAGE_SIZE` | 20 | 1–100 |

Totals across batches are capped at 100000 reads and 20000 writes. Defaults seed
300 linked tasks plus a project and a task used as a polymorphic subject.
Each independent operation receives fresh context. SQLite uses one in-memory
connection, so overlapping reads queue their SQL; this does not test concurrent
SQLite writers. Writes are sequential on every backend.

For a longer bounded run with explicit retained-heap sampling:

```sh
out=$(mktemp -d)
JSON_REST_API_STRESS_BATCHES=10 node --expose-gc scripts/stress-resources.js > "$out/soak.json"
```

Without `--expose-gc`, memory samples describe ordinary heap/RSS fluctuations.
With it, samples additionally record heap retained after requested garbage
collection. Both are observations; a bounded run cannot establish leak freedom.
The driver-aware fixture also supports native checks through the existing runner:

```sh
node scripts/test-databases.js pg scripts/stress-resources.js
node scripts/test-databases.js mariadb scripts/stress-resources.js
node scripts/test-databases.js mysql2 scripts/stress-resources.js
```

## Real databases and Redis

The database runner starts disposable servers and creates isolated test databases.
The servers never wait for a disk flush, and keep their data in `/dev/shm` when it
has 2 GiB free (otherwise, and in a run with MySQL, whose system `mysqld` profile
may refuse `/dev/shm`, in the temporary directory); nothing they hold outlives
the run. The declared native check is PostgreSQL and MariaDB in both storage
modes; supply PostgreSQL's `initdb`/`postgres` and a MariaDB installation, then run:

```sh
npm run test:databases:proven
npm run test:redis
```

`npm run test:databases:pg` and `npm run test:databases:mariadb` run one server
each. `JSON_REST_API_POSTGRES_BIN` selects the PostgreSQL executable directory;
otherwise the runner uses `pg_config --bindir`. `JSON_REST_API_MARIADB_BASE`
selects an unpacked MariaDB release; otherwise the runner uses the installation
whose `bin` holds the `mariadbd` on PATH. `JSON_REST_API_REDIS_BIN` selects
Redis; otherwise the runner uses PATH.

MySQL is not proven yet: the CI workflow runs the `mysql2` selection against
MySQL 8; locally, `npm run test:databases:mysql` needs MySQL's `mysqld`
(`JSON_REST_API_MYSQL_BIN`, otherwise `mysqld` on PATH). MariaDB does not
replace this MySQL check: the MySQL job refuses a MariaDB server.

For an affected subset, pass test paths directly:

```sh
node scripts/test-databases.js pg tests/conformance-managed-transactions.test.js
```

The runner checks both storage modes by default. Select one explicitly when
rechecking a backend-specific failure:

```sh
JSON_REST_API_RUNNER_STORAGE=anyapi npm run test:databases:pg
```

Test files run side by side, each in databases of its own, within the machine's
test budget: `V64_TEST_CONCURRENCY` where the host sets it, otherwise half the
CPUs, at least one. The Redis files share one Redis server, so each passes its
own adapter `key` (its file name) and receives only its own broadcasts. `--list`
prints how many files run side by side.

Each test has a 30-second limit, and each backend/storage run a 15-minute one; a
test that needs longer carries a written exception with its measured time
(`git grep -n "Time-limit exception"`). The runner runs every backend and storage
mode even after one fails, names each failed one, and prints each run's slowest
tests. Its limits terminate the owned process group and dispose of the database.
They do not retry tests or relax assertions.

See [backend capabilities](GUIDE/30-backend-capabilities.md) for supported semantics.
The CI workflow documents its disposable binary setup and database matrix: PostgreSQL 16,
MySQL 8 and Redis from Ubuntu's packages, and MariaDB 11.4 from its official release.

## Releases

1. Review the public API and update the migration guide of the current major version
   (for 3.x, [migrating to v3](GUIDE/35-migrating-to-v3.md)).
2. Use a new major version for breaking changes. Keep the manifest and lock aligned.
3. Run the agreed verification scope and inspect failures, cancellations and skips.
4. Inspect the tarball contents and confirm that `old/`, tests, local configuration
   and development dependencies are absent from the installed runtime package.
5. Commit the release changes and push them to main.
6. Publish by starting the **Publish** workflow (`.github/workflows/publish.yml`) on main, from GitHub's
   Actions tab or `gh workflow run publish.yml --ref main`. It publishes through npm trusted publishing with
   provenance, holds no npm token, refuses a version npm already has, refuses a commit whose **Verify**
   workflow has not passed, and checks the registry afterwards.
   Run it with `dry_run` to pack and check without publishing. It needs the package's trusted publisher on
   npmjs.com to name this repository, `publish.yml` and the `npm-publish` environment. Tagging stays a
   maintainer action.

Keep secrets in ignored local configuration. Record release evidence in the release
or pull request; do not add another execution ledger or TODO document to the active tree.
