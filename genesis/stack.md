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
- Verify `native databases: PostgreSQL and MariaDB (MySQL not proven yet, no MySQL server)`: `npm` `run` `test:databases:proven`

## Connected development

- Default package type: `npm`

## Outputs

- Nothing.

## Test files

- Files of `node tests`: `node` `--test`
- Files of `express 4 connectors`: `node` `--import=./tests/helpers/select-express4.js` `--test`
- Files of `anyapi tests`: `node` `--import=./tests/helpers/select-anyapi.js` `--test`
- Files of `native databases: PostgreSQL and MariaDB (MySQL not proven yet, no MySQL server)`, listed with `--list`: `npm` `run` `test:databases:proven`

## Workspace setup

- Prepare `Install dependencies` from `package.json` `package-lock.json` with `nodejs`: `npm` `ci` `--ignore-scripts`
- Prepare `Keep documentation gems in the docs folder` with `ruby` in `docs`: `bundle` `config` `set` `--local` `path` `vendor/bundle`
- Prepare `Install documentation gems` from `docs/Gemfile` `docs/Gemfile.lock` with `ruby` in `docs`: `bundle` `install`
