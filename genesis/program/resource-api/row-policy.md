# Row policies

Some visibility rules cannot be expressed as an owner column equality. Row policies let an application attach an arbitrary Knex predicate to a resource, applied to every query the storage layer builds for it.

## Sources

- Main: `plugins/core/rest-api-row-policy-plugin.js`
- `plugins/core/lib/querying/storage-adapter-utils.js`
- `lib/system-context.js`

## Public contract

- `RowPolicyPlugin` (name `row-policy`) depends on `rest-api` and either `rest-api-knex` or `rest-api-anyapi-knex`; throws at install without `api.knex.instance`, or when a resource added earlier declares `rowPolicy` (naming it). Its policy name list is API `vars.rowPolicies`; `vars.rowPolicy` is each resource's own compiled policy.
- Option `policies`: name to function; `checkFunctionMap` (`lib/plugin-options.js`) refuses a value that is not an object, or an entry that is not a function, with `RestApiValidationError` "RowPolicyPlugin: policies.<name> must be a function (got ...)", `details.fields` naming it.
- Resource option `rowPolicy`: a registered policy name, an inline function, or `false`/absent for none. An unknown name (listing the registered policies, or saying none are, and that `policies` registers one) or another type throws at `resource:added`.
- On `knexQueryFiltering`, the policy is called with `{ query, context, scopeName, tableName, queryPurpose, system, db, isAnyApi, storageAdapter, column(field, { scopeName, alias }), value(field, raw, { scopeName }), api }`. `column` and `value` translate logical fields to storage columns and values through each resource's storage adapter, so policies work for table and AnyAPI storage alike. `column` qualifies the active resource's column with the query's table or alias; for another resource (`column(field, { scopeName })`) it qualifies with the scope name, not that resource's table (its `tableName` or `any_records`), so a policy aliases its subquery to the scope name or passes `alias` (`alias: null` leaves the column unqualified). `system` is true only for a genuine system context; the policy decides what it may see.
- The policy must return `true` after adding its predicate, or `false` to deny all rows (`WHERE 1 = 0`); any other result throws `REST_API_ROW_POLICY_CONTRACT`. The policy runs as the `apply-row-policy` `knexQueryFiltering` handler, and every handler of that list runs whatever another returns, so an earlier application handler returning `false` cannot skip it.
- On AnyAPI storage, `schema:compiled` refuses a `manyToMany` whose `through` resource declares `rowPolicy`, whichever of the two registers last (`REST_API_ROW_POLICY_CONTRACT`): canonical links are not pivot rows, so the pivot's policy would limit no membership. Policies go on the two linked resources. Table storage applies the pivot's policy to membership and is unaffected.
- `api.rowPolicies.getConfig()` lists policy names; `getScopeConfig(scopeName)` returns `{ policy, source }` (`registry` or `inline`) or `null`.

## Implementation map

- `compileRowPolicy` stores the resolved policy on `scope.vars.rowPolicy`; inline functions are named `<inline>`.
- `assertGenuineSystemFlag` rejects forged system flags before a policy runs.
- Lock reads: a set-operation member SELECT takes no lock clause (PostgreSQL refuses one), only the SELECTs nested in it; on MySQL/MariaDB a member's own rows come from the snapshot. Documented as a limit in guide 34.
