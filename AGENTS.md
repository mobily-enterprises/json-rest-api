# Repository Guidelines

## Project Structure & Module Organization
- `index.js` re-exports the public plugins from `plugins/` (REST API core, autofilter, row policy, query projections, labels, CORS, file handling, Socket.IO, Knex and AnyAPI storage, Express and Fastify connectors), `LocalStorage`, the error classes and helpers, so new features slot in there.
- Shared helpers and error types live in `lib/`; reuse or extend these modules before adding new utilities elsewhere.
- Scenario walkthroughs are under `examples/`, long-form references stay in `docs/`, and development scripts reside in `scripts/`.
- Tests sit in `tests/` with fixtures at `tests/fixtures/`, helpers in `tests/helpers/`, and `quickTest.js` provides a throwaway API for manual poking.

## Build, Test, and Development Commands
- `npm test` runs `node --test tests/*.test.js` against the in-memory SQLite fixtures; run it before every push.
- Use Node 24 (`nvm use`). `npm run verify` runs types, public package types, query budgets, both SQLite suite invocations, Express 4, lint and docs.
- Run affected native checks separately with `npm run test:databases` and `npm run test:redis`; `npm run test:connectors` selects the full connector matrix. See `tests/README.md` for scope and prerequisites.
- `node quickTest.js` spins up an in-memory API instance for experimenting with endpoints during development.
- `npm run docs` rebuilds the static docs via `scripts/run-docs.js` whenever reference prose changes.

## Coding Style & Naming Conventions
- Stay with ESM (`"type": "module"`) and export named symbols only; avoid `default` exports for predictable tree-shaking.
- Use two-space indentation and keep existing spacing in JSON fixtures and migration files.
- Name runtime files in lower-kebab case (e.g., `rest-api-knex-plugin.js`) and mirror that pattern for tests like `bulk-operations.test.js`.
- Keep comments brief and reserved for decisions that are not obvious from the code.

## Testing Guidelines
- Instantiate the API once per suite using the shared conformance fixtures in `tests/fixtures/conformance.js`, and call `cleanTables()` in `beforeEach` to reset state.
- Seed data through helpers in `tests/fixtures/api-configs.js`; never invoke `api.addResource` directly in test code.
- Run suites with `format: 'jsonapi'` unless testing `format: 'plain'`; use `returning` for write responses. Removed options belong only in rejection/migration tests.
- Use `createConformanceFixture` for driver-aware suites; its `reset()` calls `cleanTables()`. Historical direct SQLite fixtures do not establish native-driver coverage.
- Prefer the shared assertion helpers for response checks to keep expectations consistent.

## Commit & Pull Request Guidelines
- Use concise, capitalised commit subjects that highlight the affected area (e.g., `Access rules tightened`) and group related changes per commit.
- Pull requests should include a short summary, linked issue reference, impacted plugins or resources, and `npm test` output or the reason it was skipped.
- Document externally visible updates with sample payloads or screenshots, and note configuration changes in `docs/` for downstream teams.

## Security & Configuration Tips
- Keep secrets in local `.env` files; never commit environment-specific strings.
- When adding connectors or auth flows, review `plugins/core/rest-api-cors-plugin.js`, update optional peers (`express`, `redis`, `socket.io`) if required, and document new toggles in `docs/`.
