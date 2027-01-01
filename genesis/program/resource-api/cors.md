# CORS

Browsers on other origins need preflight answers and `Access-Control-*` headers on every API response, including errors and unknown paths. This plugin adds both through the transport-neutral route and `transport:response` hook, so it works the same on any HTTP connector.

## Sources

- Main: `plugins/core/rest-api-cors-plugin.js`
- `plugins/core/connectors/lib/transport-http-helpers.js`
- `plugins/core/connectors/lib/connector-core.js`
- `plugins/core/rest-api-plugin-methods/common.js`

## Public contract

- `CorsPlugin` (name `rest-api-cors`, depends on `rest-api`). Install fails unless an HTTP connector has already set `vars.transport`.
- Options (defaults): `origin` (`'*'`; also an exact string, `RegExp`, array of these, or sync/async predicate), `credentials` (`false`; install throws when it is `true` and `origin` is or contains `'*'`), `methods` (GET, POST, PUT, PATCH, DELETE, OPTIONS), `allowedHeaders` (Content-Type, Authorization, X-Requested-With, X-HTTP-Method-Override, Accept, Origin), `exposedHeaders` (X-Total-Count, X-Page-Count, Link, Location), `maxAge` (`86400`), `optionsSuccessStatus` (`204`). They are checked at install with `RestApiValidationError` naming the option: an unknown name (with a near-miss suggestion, so a misspelt `origin` no longer leaves the default `'*'`), an `origin` that is not one of the kinds above or `false` (which grants no origin), a non-boolean `credentials`, `methods`, `allowedHeaders` or `exposedHeaders` that are not arrays of strings, a `maxAge` that is not a whole number of seconds, and an `optionsSuccessStatus` outside 2xx. The resolved config is published as `vars.cors`, the object requests read: changing its members changes the policy for later requests (without the install checks), while assigning a new `vars.cors` changes nothing.
- Adds an `OPTIONS` route on the connector's match-all path:
  - allowed origin: `optionsSuccessStatus` with `Access-Control-Allow-Methods`, `Access-Control-Allow-Headers`, `Access-Control-Max-Age`;
  - disallowed origin: `403` JSON:API error `CORS origin not allowed`, code `REST_API_CORS_ORIGIN`.
- On every response (`transport:response`):
  - unless the policy is a pure wildcard (`origin: '*'` with `credentials: false`), `Vary: Origin` is appended even when the origin is refused;
  - for an allowed origin, `Access-Control-Allow-Origin` is `*` in wildcard mode, otherwise the echoed request `Origin`; `Access-Control-Allow-Credentials: true` when credentials are on; `Access-Control-Expose-Headers` when non-empty.
- A request without `Origin` is only "allowed" in pure wildcard mode. A `'*'` candidate allows no origin while credentials are on (also when set later in `vars.cors`), and `Origin: null` matches only a literal `'null'` string or the bare wildcard policy (`'*'` without credentials, answered `*`), never a `'*'` array entry, a RegExp or a predicate.
- Disallowed origins on non-OPTIONS requests are not blocked; they simply receive no allow headers.
- The `transport:response` hook (`cors-headers`) never sees a record, so installing the plugin adds no row read: a single patch or delete still runs as one scoped statement, a write reads no refreshed `minimalRecord` for it, and reads make no copy of their records for it: it is registered `recordBlind: true`, which `recordHookNames` in `common.js` leaves out.

## Implementation map

- `allowRequestOrigin` memoises the decision on the context under a private symbol, set to `false` before evaluation so a throwing predicate never grants access on the error response.
- Each configured `RegExp` origin is compiled into a private copy once (a `WeakMap` keyed by the configured pattern; `vars.cors` may be changed in place, so the policy is still read per request), and its `lastIndex` is reset before each test, so global/sticky flags carry no state between requests.
