# Stack

## Stack packages
- `genesis-stack`

## Components
- `nodejs`
- `ruby`

## Resources

- Nothing.

## Environment defaults

- Nothing.

## Verification

- Verify `typecheck`: `npm` `run` `typecheck`
- Verify `public types`: `npm` `run` `test:public-types`
- Verify `query budgets`: `npm` `run` `test:query-budgets`
- Verify `node tests`: `npm` `test`
- Verify `anyapi tests`: `npm` `run` `test:anyapi`
- Verify `express 4 connectors`: `npm` `run` `test:connectors:express4`
- Verify `lint`: `npm` `run` `lint`
- Verify `docs`: `npm` `run` `docs`
- Verify `documentation examples`: `npm` `run` `test:doc-examples`
- Verify `native databases: PostgreSQL and MariaDB (MySQL not proven yet, no MySQL server)`: `npm` `run` `test:databases:proven`

## Connected development

- Default package type: `npm`

## Outputs

- Nothing.

## Test locations

- `tests/`
- `scripts/check-api-reference.js`
- `scripts/check-clean-package.js`
- `scripts/check-consumer-package.js`
- `scripts/check-file-guide.js`
- `scripts/check-migration-guide.js`
- `scripts/check-packaged-migration-guide.js`
- `scripts/check-public-types.js`
- `scripts/check-quickstart.js`
- `scripts/check-relationship-guides.js`
- `scripts/check-server-examples.js`
- `scripts/check-setup-guide.js`
- `scripts/check-socket-guide.js`
- `scripts/check-tutorial-guides.js`
- `scripts/measure-query-baseline.js`

## Test files

- Files of `node tests` matching `tests/*.test.js` `tests/integration/*.test.js`: `node` `--test` `--test-timeout=30000` `--test-force-exit`
- Files of `express 4 connectors` matching `tests/*.test.js` `tests/integration/*.test.js`: `node` `--import=./tests/helpers/select-express4.js` `--test` `--test-timeout=30000` `--test-force-exit` `--test-name-pattern=HTTP serialized validators express` `--test-name-pattern=Conditional HTTP client example express` `--test-name-pattern=HTTP bulk version conditions express` `--test-name-pattern=HTTP diagnostic route metadata express` `--test-name-pattern=Real express` `--test-name-pattern=Real Socket.IO` `--test-name-pattern=Bulk HTTP authorization through express` `--test-name-pattern=Related HTTP authorization through express` `--test-name-pattern=Include HTTP authorization through express` `--test-name-pattern=Search HTTP authorization through express` `--test-name-pattern=Reference sort HTTP authorization through express` `--test-name-pattern=Include limit HTTP through express` `--test-name-pattern=Schema enrichment HTTP express` `--test-name-pattern=Early HTTP diagnostics express` `--test-name-pattern=Structured JSON HTTP express` `--test-name-pattern=returning false refuses the request express`
- Files of `anyapi tests` matching `tests/*.test.js` `tests/integration/*.test.js`: `node` `--import=./tests/helpers/select-anyapi.js` `--test` `--test-timeout=30000` `--test-force-exit`
- Files of `native databases: PostgreSQL and MariaDB (MySQL not proven yet, no MySQL server)` matching `tests/*.test.js` `tests/integration/*.test.js`: `npm` `run` `test:databases:proven` `--`

## Workspace setup

- Prepare `Install dependencies` from `package.json` `package-lock.json` with `nodejs`: `npm` `ci` `--ignore-scripts`
- Prepare `Keep documentation gems in the docs folder` with `ruby` in `docs`: `bundle` `config` `set` `--local` `path` `vendor/bundle`
- Prepare `Install documentation gems` from `docs/Gemfile` `docs/Gemfile.lock` with `ruby` in `docs`: `bundle` `install`
