# Express connector

The REST API core declares routes through the `addRoute` hook without knowing any HTTP server. This connector turns those routes into an Express 4/5 router, enforces JSON:API media-type rules, runs the transport hooks, and maps library errors to JSON:API error documents, sharing its request/response lifecycle with the Fastify connector.

## Sources

- Main: `plugins/core/connectors/express-plugin.js`
- `plugins/core/connectors/lib/connector-core.js`
- `plugins/core/connectors/lib/transport-http-helpers.js`
- `plugins/core/connectors/lib/http-validators.js`
- `plugins/core/connectors/lib/request-helpers.js`
- `plugins/core/connectors/lib/busboy-detector.js`
- `plugins/core/connectors/lib/formidable-detector.js`

## Public contract

- `ExpressPlugin` (name `express`, depends on `rest-api`); `express` is a peer dependency and a missing package fails install.
- Options: `mountPath` (prefix already contained in resource routes; trailing slashes ignored), `publicBaseUrl` (for links and `Location`), `strictContentType` (default true), `requestSizeLimit` (default `1mb`), `httpValidators` (boolean, default false; non-boolean throws `TypeError`), `router` (bring your own), `middleware.beforeAll`, `handle404` (default true), `enableFileUploads` (default true), `fileParser` (`busboy`, `formidable`, or an async detector factory) and `fileParserOptions`.
- Sets `vars.transport = { type: 'express', matchAll: '*', mountPath, publicBaseUrl }`; installs before plugins that need a transport (CORS, Socket.IO path).
- Exposes `api.http.express.router`, `notFoundRouter`, `beforeNotFound(middleware)` and `mount(app, path)`, which mounts router, extra middleware, then the 404 router.
- Requests outside `mountPath` pass through untouched. Inside it, in order:
  - writes (`POST/PUT/PATCH/DELETE`) whose `Content-Type` is not `application/vnd.api+json` (only `profile` parameter), `application/json`, or `multipart/form-data` when a file detector exists get `415`;
  - JSON bodies are parsed (`strict: false`), parse failures become `400`;
  - `transport:request` hooks run; `context.reject(status, message)` yields that status, `context.handled` stops processing;
  - an `Accept` that does not allow `application/vnd.api+json` without extra parameters gets `406`.
- Success status: handler `statusCode` wins; otherwise POST `201` (or `204` with no result), DELETE `204`, empty PUT/PATCH `204`, else `200`. POST with a created id sets `Location`. Responses use `Content-Type: application/vnd.api+json` without charset and always `Vary: Accept`; `transport:response` hooks may add headers.
- With `httpValidators`: GET/HEAD `200` responses carry a strong `ETag` (`"jra1-<sha256>"` over the exact sent bytes); `If-Match` on resource PUT/PATCH/DELETE runs the write in a (serializable unless `*`) transaction, re-reads the representation and fails with `412` on mismatch (or missing resource for PUT); `If-Match` on other write routes is `422`; PUT responses drop `ETag`.
- Error mapping (`mapRestApiErrorToHttp`): validation `422`, payload `400`/`413`, not found `404`, conflict/version conflict `409`, unique violation `409` (title `Already Used`, `source.pointer` `/data/attributes/<field>`), forbidden `403`, precondition `412`, bulk write unsupported `422`, sparse fieldset/include `400`, other 4xx status hints kept, everything else `500` with a generic detail unless it is a library error. Write errors carry `meta.transactionOutcome`.
- Unknown paths under `mountPath` return a JSON:API `404` unless `handle404: false`.

## Implementation map

- `ensureContext` builds the request context once per request (`createContext`: IP, protocol, host, cookies, bearer/Auth.js token, `reject`).
- `executeConnectorRoute` in `connector-core.js` owns conditional requests, status, `Location` and ETag; `handleConnectorError` runs response hooks once and aggregates a failing response hook with the original error.
- Multipart resource writes pass a stub `{ data: { type, attributes: {} } }` body; the file-handling plugin fills attributes through the registered `express-<detector>` file detector.
- Log diagnostics use `getHttpDiagnosticError`, which strips raw JSON and database values.
