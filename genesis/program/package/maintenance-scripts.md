# Maintenance and verification scripts

The in-memory SQLite suite cannot prove behaviour on PostgreSQL, MySQL, MariaDB or Redis, nor guard query counts, packaging or the docs site. These scripts run those checks with disposable infrastructure so contributors never point tests at a real database.

## Sources

- Main: `scripts/test-databases.js`
- `scripts/measure-query-baseline.js`
- `scripts/run-docs.js`
- `scripts/check-public-types.js`
- `package.json`

## Public contract

- `node scripts/test-databases.js [all|better-sqlite3|pg|mysql2|mariadb|redis, or a comma-separated list] [--list] [test files...]` (`npm run test:databases`, `test:databases:<client>`, `test:redis`). `all` runs better-sqlite3, pg and mysql2. The declared native check, `test:databases:proven`, runs `pg,mariadb`: there is no MySQL server to test against yet, and the mysql2 job refuses MariaDB. PostgreSQL and MariaDB servers are found through `JSON_REST_API_POSTGRES_BIN` / `JSON_REST_API_MARIADB_BASE`, else `pg_config`, else `postgres` / `mariadbd` on PATH. With no files it runs the query-budget script, the database-environment test and every `tests/*.test.js` that names `createTestDatabase` or `createConformanceFixture`, or imports a fixture that does, so PostgreSQL-only and MySQL/MariaDB-only cases run there; `redis` runs the Socket.IO Redis integration tests. `--list` prints the selected files and runs nothing.
- It starts a disposable server per client in a fresh `jra-db-*` temporary directory (on `/dev/shm` when it has 2 GiB free and MySQL is not selected), listening only on a Unix socket with durability flushes off, waits up to 60 s for readiness and checks the server is really MySQL or MariaDB as requested. Data is deleted afterwards; on failure the tail of each server log is printed and the exit code is 1.
- Each storage mode (`knex`, `anyapi`) runs with `JSON_REST_API_DATABASE`, `JSON_REST_API_STORAGE`, `JSON_REST_API_TEST_CONNECTION` (and `JSON_REST_API_REDIS_CONNECTION`) set for the test helpers.
- Environment: `JSON_REST_API_POSTGRES_BIN` (PostgreSQL bin directory; default from `pg_config --bindir`), `JSON_REST_API_MYSQL_BIN` (default `mysqld`), `JSON_REST_API_MARIADB_BASE` (an unpacked MariaDB release; default: the installation holding `mariadbd` on PATH), `JSON_REST_API_REDIS_BIN` (default `redis-server`), `JSON_REST_API_RUNNER_STORAGE` (`knex` or `anyapi` only), `JSON_REST_API_TEST_CONCURRENCY` (positive integer; default half the CPUs, at least 2; Redis runs serially).
- Time limits: setup commands 120 s, the test run 30 min (15 min when files are named); stopped servers get SIGKILL after 5 s. SIGINT/SIGTERM stop all children and fail the run.
- `scripts/measure-query-baseline.js` (`npm run test:query-budgets`): runs reads, includes and authorization at sizes 1 to 101 against the test database, plus the many-row write budgets (`post-many-full`, `patch-many-full`, `delete-many`) for table storage only (it skips them under AnyAPI storage, which does take many-row writes), asserts each stays within a fixed SQL statement budget and issues no AnyAPI metadata queries, then prints the measurements as JSON.
- `scripts/run-docs.js` (`npm run docs`, `docs:dev`): builds the Jekyll site in `docs/` with `bundle exec jekyll build` (installing gems if `bundle check` fails) or serves it with `--serve`/`--dev`.
- `scripts/check-public-types.js` (`npm run test:public-types`): packs the package, checks the tarball's file list, local doc links and that every `json-rest-api/<path>` import in the packed docs names a shipped file, type-checks `tests/fixtures/public-package-types.ts` against the packed declarations (including expected errors), and asserts declared value exports equal runtime exports.
