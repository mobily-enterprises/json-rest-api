# Fastify connector

Serves the same REST API routes on a caller-provided Fastify instance. It reuses the shared connector core so status codes, conditional requests, transport hooks and error documents match the Express connector, while using Fastify's own hooks, content-type parsers and route schemas.

## Sources

- Main: `plugins/core/connectors/fastify-plugin.js`
- `plugins/core/connectors/lib/connector-core.js`
- `plugins/core/connectors/lib/transport-http-helpers.js`
- `plugins/core/connectors/lib/transport-route-schemas.js`
- `plugins/core/connectors/lib/http-validators.js`
- `plugins/core/connectors/lib/request-helpers.js`
- `plugins/core/lib/querying-writing/request-contracts.js`

## Public contract

- `FastifyPlugin` (name `fastify`, depends on `rest-api`). `pluginOptions.app` must be a Fastify instance, otherwise install throws.
- Options: `mountPath` (trailing slashes ignored), `publicBaseUrl`, `strictContentType` (default true), `httpValidators` (boolean, default false), `handle404` (default true). `checkFastifyOptions` (the Express connector's `connector-options.js`) checks them at install as Express's are checked: another name is refused with `RestApiValidationError`, the Express-only options (`requestSizeLimit`, `enableFileUploads`, `fileParser`, `fileParserOptions`, `router`, `middleware`) each with what to do instead on the Fastify instance, and so are a `mountPath` that is not empty and does not start with `/`, a `publicBaseUrl` that is not a string and a non-boolean `strictContentType`, `handle404` or `httpValidators`.
- Sets `vars.transport = { type: 'fastify', matchAll: '*', mountPath, publicBaseUrl }` and `api.http.fastify = { app }`.
- Routes from the `addRoute` hook are registered inside one encapsulated Fastify plugin; routes added before Fastify runs that plugin are queued and replayed. The `matchAll` route (`*`, CORS preflight) is registered as `mountPath` and `mountPath/*` when a `mountPath` is set, so host routes outside it are untouched.
- `context.transport.request.path` is the path without the query string, as on Express.
- `context.request.ip` and `protocol` come from Fastify's `request.ip` and `request.protocol`, so `trustProxy` applies; `context.request.token` and `tokenSource` (`'header'`, `'cookie'` or `undefined`) are found as on Express.
- Per request:
  - `onRequest`: `transport:request` hooks run first (reject/handled and `false` as in Express; `context.transport.request.body` is undefined then), then `406` if `Accept` does not allow `application/vnd.api+json`, so a caller the hooks refuse never gets a `415`, `400` or `413`;
  - `preParsing`: writes with an unsupported `Content-Type` get `415` (only JSON:API and `application/json`; no multipart support), with the Express connector's detail;
  - JSON and JSON:API bodies are parsed by a replacement parser (empty body becomes `{}`; invalid JSON is `400`; Fastify's body limit `413`, worded as on Express with the route's `bodyLimit`);
  - `onSend` of a response of status 400 or above calls `discardUnreadBody` (`multipart-helpers.js`), as on Express: a refused body no one reads any more (a `415` from `preParsing`, a hook refusal, Fastify's `413` found while reading) is read at most 64 KiB more, then the connection closes;
  - `preValidation` copies the parsed body to `context.transport.request.body`;
  - write routes carry their request contract's JSON Schema as `schema.body`, but the connector does not validate against it: the resource method validates the document after its own request-stage permission check, as on Express, so a refused caller gets `403` and no field errors.
- Responses: same status rules, `Location` on created POSTs, ETag/`If-Match` behaviour under `httpValidators`, `Vary: Accept`, and `Content-Type: application/vnd.api+json` normalised in `onSend` to drop the charset.
- Errors go through the per-route `errorHandler`, which logs a redacted diagnostic, maps the error with the shared JSON:API mapping (see the Express connector) and serializes the body itself: a body that cannot be serialized answers `500` "An unexpected error occurred", logged, never Fastify's own error format.
- With `handle404` a not-found handler under `mountPath` returns a JSON:API `404` naming method and path, after running the same transport and `Accept` checks.

## Implementation map

- `buildFastifyHandler` returns a full Fastify route definition (schema, `validatorCompiler`, `onRequest`, `preParsing`, `preValidation`, `onSend`, `errorHandler`, `handler`); the 404 fallback reuses it.
- `ensureContext` caches the request context on `request.jsonRestContext`.
- `buildTransportRouteSchema` attaches the contract's JSON Schema as `schema.body` for tools that read route schemas; the custom `validatorCompiler` passes every payload through unchanged.
