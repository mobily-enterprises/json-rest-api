# System context for population-wide work

Background jobs and maintenance sometimes must read or write every owner's rows, which per-user ownership filters would otherwise hide. This boundary provides the only way to say so: an unforgeable marker that request input cannot produce, plus a required reason for diagnostics.

## Sources

- Main: `lib/system-context.js`

## Public contract

- `createSystemContext(reason, values)`: returns `{ ...values, system: true, systemReason: reason }` carrying a module-private symbol marker. `reason` must be a string that is not empty or blank, and `values` (default `{}`) any non-null object that is not an array (a `Map` or class instance is accepted too), else `TypeError`; only the own enumerable properties of `values` are copied. Pass the result as the `context` argument of resource methods.
- Effects of a system context: the AutoFilter plugin skips ownership predicates for it, and creates must name their ownership values explicitly instead of having them injected; row policies still run and receive `system: true`. It does not bypass other validation.
- `isSystemContext(context)`: true only for objects carrying the private marker. Object spread copies the symbol, so contexts the library derives from a system context stay system.
- `assertGenuineSystemFlag(context)` (internal): a context with `system: true` but no marker throws a `RestApiError` with code `REST_API_SYSTEM_CONTEXT_FORGED` whose message says to create system contexts with `createSystemContext(reason)` or rename the application's own flag (over HTTP a 500 carrying that message), so a copied or client-supplied flag cannot skip ownership. Called by the AutoFilter and row-policy plugins.
- `createSystemContext` and `isSystemContext` are re-exported from the package entry.
