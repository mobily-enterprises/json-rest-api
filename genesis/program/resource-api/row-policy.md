# Row policies

Some visibility rules cannot be expressed as an owner column equality. Row policies let an application attach an arbitrary Knex predicate to a resource, applied to every query the storage layer builds for it.

## Sources

- Main: `plugins/core/rest-api-row-policy-plugin.js`
- `plugins/core/lib/querying/storage-adapter-utils.js`
- `lib/system-context.js`

## Public contract

- `RowPolicyPlugin` (name `row-policy`) depends on `rest-api` and either `rest-api-knex` or `rest-api-anyapi-knex`; throws at install without `api.knex.instance`.
- Option `policies`: name to function; a non-function throws (code `REST_API_ROW_POLICY_CONTRACT`).
- Resource option `rowPolicy`: a registered policy name, an inline function, or `false`/absent for none. An unknown name or another type throws at `resource:added`.
- On `knexQueryFiltering`, the policy is called with `{ query, context, scopeName, tableName, queryPurpose, system, db, isAnyApi, storageAdapter, column(field, { scopeName, alias }), value(field, raw, { scopeName }), api }`. `column` and `value` translate logical fields to storage columns and values, so policies work for table and AnyAPI storage alike. `system` is true only for a genuine system context; the policy decides what it may see.
- The policy must return `true` after adding its predicate, or `false` to deny all rows (`WHERE 1 = 0`); any other result throws `REST_API_ROW_POLICY_CONTRACT`.
- `api.rowPolicies.getConfig()` lists policy names; `getScopeConfig(scopeName)` returns `{ policy, source }` (`registry` or `inline`) or `null`.

## Implementation map

- `compileRowPolicy` stores the resolved policy on `scope.vars.rowPolicy`; inline functions are named `<inline>`.
- `assertGenuineSystemFlag` rejects forged system flags before a policy runs.
