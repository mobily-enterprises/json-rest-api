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

## Connected development

- Default package type: `npm`

## Workspace setup

- Prepare `Install dependencies` from `package.json` `package-lock.json` with `nodejs`: `npm` `ci`

## Outputs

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
- Verify `native databases`: `npm` `run` `test:databases`

## Test files

- Files of `node tests`: `node` `--test`
