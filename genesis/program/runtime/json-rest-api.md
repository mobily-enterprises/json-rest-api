# API runtime and resource registry

Every feature of the library is a plugin installed on one `JsonRestApi` instance. The runtime exists so plugins, resources and hooks share one small, explicit contract: a named API with options, a logger, shared `vars`/`helpers`, a hook pipeline and a registry of resources, without the runtime itself knowing anything about HTTP, storage or JSON:API.

## Sources

- Main: `lib/runtime/json-rest-api.js`
- `lib/error-context.js`
- `lib/knex-transaction.js`
- `lib/rest-api-errors.js`

## Public contract

- `new JsonRestApi({ name, logger, ...options })`: at run time any other keys are frozen into `api.options`, which no library code reads; the published constructor type accepts only `name` and `logger`, so TypeScript callers cannot pass extra keys (`api.options` is typed `Readonly<Record<string, unknown>>`); `api.log` exposes `trace`..`fatal` that forward to the given logger (missing levels are no-ops). Passing `log` or `logging` throws a `TypeError`.
- `api.use(plugin, pluginOptions)`: a plugin is `{ name, install, dependencies? }`. Installing the same name twice, or before a dependency (an entry may be an array of alternatives) is installed, throws. `install` receives the shared handler arguments plus `pluginOptions`, `addApiMethod`, `addResourceMethod` and `addHook`. Returns the API.
- `api.addResource(name, { hooks, methods, vars, helpers, ...scopeOptions })`: names must be valid identifiers (not `__proto__`, `prototype`, `constructor`, `then`) and unique. The resource lands in `api.resources[name]`, its `scopeOptions` are frozen, and its `vars`/`helpers` inherit live from the API's. Runs the `resource:added` hook (where plugins compile schemas and register routes), then adds the resource's own hooks; when either throws, the resource is removed again, so a corrected declaration can be added under the same name. `scopeMethods` is rejected in favour of `methods`.
- Resource methods (`api.resources.x.get(params, context)` and friends, added by plugins through `addResourceMethod`) all receive one argument object: `api`, `params`, `context`, `scope`, `scopeName`, `scopeOptions`, `scopes`, `vars`, `helpers`, `log`, `runHooks`, `hasHooks`, `hookNames`, `perRecordHooks`. `name`, `vars`, `helpers` and `scopeOptions` are reserved member names.
- `api.customize({ hooks, methods, vars, helpers })`: adds API-wide values, resource methods and hooks; other keys throw.
- `api.runHooks(event, context)`: runs handlers in order; a handler returning `false` skips the later handlers of the chain except guards (registered with `guard: true`, as the autofilter's write checks are), and the call returns `false`. Security lists never fail open: `knexQueryFiltering` and `subscriptionFilters` run every handler whatever one returns, and `false` from `checkPermissions`, `checkPermissions{GetRelationship,GetRelated,PostRelationship,PatchRelationship,DeleteRelationship}`, `checkDataPermissions`, `checkDataPermissionsGet` or `transport:request` throws `RestApiResourceError` (subtype `forbidden`, "The operation is not permitted") without running the rest. Resource-bound handlers run only for that resource.
- Hooks are added with `beforeFunction` or `afterFunction` (at most one, naming an existing handler) and `batch: true` to mark per-record handlers that many-row operations may skip.
- Transactions: `api.transaction(callback)` is installed by the REST API plugin from `transactionMethod`. It opens one owned, top-level transaction through `helpers.newTransaction` (Knex storage uses `createKnexTransaction`, which leases its own connection), passes it to the callback, and commits when the callback returns. Only library writes are tracked: a write still in flight at that point is awaited, then the transaction rolls back and fails with `RestApiValidationError` ("Await every library operation before returning from the transaction callback"); a read still running is neither awaited nor refused, so callers await their reads themselves. Library writes accept only such managed transactions; raw Knex transactions, savepoints and nested owners are refused with `RestApiValidationError`. A failed write marks the whole transaction failed and surfaces as `RestApiWriteError` with its `transactionOutcome`.

## Implementation map

- `Hooks` keeps an ordered handler list per event; `perRecord` reports handlers without a batch form so many-row writes can refuse them.
- `#arguments` builds the shared handler argument object; resource objects use a prototype holding plugin-added methods.
- `beginWriteTransaction`, `commitTransaction`, `rollbackAfterError` and `wrapWriteError` in `lib/error-context.js` track participants, run `afterCommit`/`afterRollback` hooks and finalizers, and record outcomes.
- `serializableTransaction` / `readCommittedTransaction` symbols let connectors request isolation levels that HTTP input cannot select.
