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
- `plugins/core/connectors/lib/multipart-helpers.js`

## Public contract

- `ExpressPlugin` (name `express`, depends on `rest-api`); `express` is a peer dependency and a missing package fails install.
- Options: `mountPath` (prefix already contained in resource routes; trailing slashes ignored), `publicBaseUrl` (for links and `Location`), `strictContentType` (default true), `requestSizeLimit` (default `1mb`), `httpValidators` (boolean, default false; non-boolean throws `TypeError`), `router` (bring your own), `middleware.beforeAll` (runs once per API request, after the `mountPath` check and before the media-type check and body parsing), `handle404` (default true), `enableFileUploads` (default true), `fileParser` (`busboy`, `formidable`, or an async detector factory) and `fileParserOptions`.
- Sets `vars.transport = { type: 'express', matchAll: '*', mountPath, publicBaseUrl }` (`mountPath` without trailing slashes); installs before plugins that need a transport (CORS, Socket.IO path).
- Exposes `api.http.express.router`, `notFoundRouter`, `beforeNotFound(middleware)` and `mount(app, path)`, which mounts router, extra middleware, then the 404 router.
- Requests outside `mountPath` pass through untouched. Inside it, in order:
  - `transport:request` hooks run first, on the headers only (`context.transport.request.body` is undefined then), so a caller they refuse never gets a `415`, `400` or `413` describing the route; `context.reject(status, message)` yields that status, `context.handled` stops processing, and a handler returning `false` refuses with `403` (`forbidden`);
  - an `Accept` that does not allow `application/vnd.api+json` without extra parameters gets `406`;
  - writes (`POST/PUT/PATCH/DELETE`) whose `Content-Type` is not `application/vnd.api+json` (only `profile` parameter), `application/json`, or `multipart/form-data` when a file detector exists get `415`;
  - JSON bodies are parsed (`strict: false`, `requestSizeLimit`), parse failures become `400` and oversized bodies `413`; the parsed body is then copied to `context.transport.request.body`.
- Success status: handler `statusCode` wins; otherwise POST `201` (or `204` with no result), DELETE `204`, empty PUT/PATCH `204`, else `200`. POST with a created id sets `Location`. Responses use `Content-Type: application/vnd.api+json` without charset and always `Vary: Accept`; `transport:response` hooks may add headers.
- With `httpValidators`: GET/HEAD `200` responses carry a strong `ETag` (`"jra1-<sha256>"` over the exact sent bytes); `If-Match` on resource PUT/PATCH/DELETE runs the write in a (serializable unless `*`) transaction, re-reads the representation through `get`, locks the row (`lockRelationshipParent`, an `UPDATE` of the row's id to itself through the storage adapter) and fails with `412` on mismatch (or missing resource for PUT), and also when the database refuses a strong-tag transaction as a serialization failure, deadlock or busy database (`40001`, `40P01`, errno 1213/1020, `SQLITE_BUSY*`: the loser of two writes with the same tag); an `If-Match: *` write that SQLite refuses for a stale snapshot (`SQLITE_BUSY_SNAPSHOT`, another connection committed after its read) runs once more from the committed state, so a target deleted meanwhile answers `412` (PUT) or `404` as on the other databases; `If-Match` on other write routes is `422`; PUT responses drop `ETag`. Express's own weak `ETag` is never sent, and its `If-None-Match` freshness check never turns a response into `304`.
- Error mapping (`mapRestApiErrorToHttp`): validation `422` (each violation's `source` is a JSON Pointer for a `data…`/`document…` field, or the query `parameter`, e.g. `page[size]`; an error without violations is located by its first `details.fields` entry the same way, and never copies `details` into `source`; write-document contracts name members outside `data` `document.<member>`, so an unknown or invalid one points at `/<member>`, and a relationship route moves the method's `data.relationships.<name>.data` to its body's `/data`), payload `400`/`413` (`413` titled `Content Too Large`), not found and unknown relationship `404`, conflict/version conflict `409`, unique violation `409` (title `Already Used`; `source.pointer` `/data/attributes/<field>` for a one-field key, none for a key of several fields), forbidden `403`, precondition `412`, bulk write unsupported `422`, sparse fieldset/include `400`, another error's 4xx `status`/`statusCode` kept with the status text (`STATUS_CODES`) as `title` and as `detail` unless the error is a library error or the framework's own body refusal (body-parser `type`, Fastify `FST_ERR_` code), which keep their message, everything else `500` with a generic detail unless the error inside every write wrapper is a library error. Write errors carry `meta.transactionOutcome`.
- Unknown paths under `mountPath` return a JSON:API `404` unless `handle404: false`.

## Implementation map

- `ensureContext` builds the request context once per request (`createContext`: IP and protocol from the framework's `req.ip`/`req.secure`, which apply the host's proxy trust, host, cookies, `reject`, and `request.token` with `request.tokenSource`: the `Authorization: Bearer` value (`'header'`), else the `__Secure-authjs.session-token` / `authjs.session-token` cookie (`'cookie'`), else `null` and `undefined`).
- `executeConnectorRoute` in `connector-core.js` owns conditional requests, status, `Location` and ETag; `handleConnectorError` runs response hooks once and aggregates a failing response hook with the original error.
- Multipart resource writes, when a file detector is registered, pass a stub `{ data: { type, attributes: {} } }` body; the file-handling plugin fills attributes through the registered `express-<detector>` file detector.
- Log diagnostics use `getHttpDiagnosticError`, which strips raw JSON and database values.
- Route lookup (`addRouteLayer`): on the connector's own router (no `router` option) under a literal `mountPath`, each run of routes whose path starts with a literal segment after the mount path is kept in one router per segment behind one dispatch layer, so a request tests only its own resource's routes, however many resources there are; a route with any other path keeps its place between the runs, so route order is unchanged. `OPTIONS` requests go through a router holding every route in order, so Express's own `Allow` answer is the same. A caller's router keeps every route on it.
