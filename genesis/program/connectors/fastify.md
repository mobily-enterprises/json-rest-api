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
- Options: `mountPath` (trailing slashes ignored), `publicBaseUrl`, `strictContentType` (default true), `httpValidators` (boolean, default false; non-boolean throws `TypeError`), `handle404` (default true).
- Sets `vars.transport = { type: 'fastify', matchAll: '*', mountPath, publicBaseUrl }` and `api.http.fastify = { app }`.
- Routes from the `addRoute` hook are registered inside one encapsulated Fastify plugin; routes added before Fastify runs that plugin are queued and replayed. The `matchAll` route (`*`, CORS preflight) is registered as `mountPath` and `mountPath/*` when a `mountPath` is set, so host routes outside it are untouched.
- `context.transport.request.path` is the path without the query string, as on Express.
- `context.request.ip` and `protocol` come from Fastify's `request.ip` and `request.protocol`, so `trustProxy` applies.
- Per request:
  - `preParsing`: writes with an unsupported `Content-Type` get `415` (only JSON:API and `application/json`; no multipart support);
  - JSON and JSON:API bodies are parsed by a replacement parser (empty body becomes `{}`; invalid JSON is `400`);
  - `preValidation`: `transport:request` hooks run (reject/handled as in Express), then `406` if `Accept` does not allow `application/vnd.api+json`;
  - resource POST/PUT/PATCH and relationship write routes validate the body against the resource request contract, without Ajv coercion or field stripping; a resource write body carrying `included` or `errors` skips it and is refused by the shared write-document check (`422` "Write documents do not support errors or included resources", one error per member), as on Express.
- Responses: same status rules, `Location` on created POSTs, ETag/`If-Match` behaviour under `httpValidators`, `Vary: Accept`, and `Content-Type: application/vnd.api+json` normalised in `onSend` to drop the charset.
- Errors go through the per-route `errorHandler`, which logs a redacted diagnostic and maps the error with the shared JSON:API mapping (see the Express connector).
- With `handle404` a not-found handler under `mountPath` returns a JSON:API `404` naming method and path, after running the same transport and `Accept` checks.

## Implementation map

- `buildFastifyHandler` returns a full Fastify route definition (schema, `validatorCompiler`, `preParsing`, `preValidation`, `onSend`, `errorHandler`, `handler`); the 404 fallback reuses it.
- `ensureContext` caches the request context on `request.jsonRestContext`.
- `buildTransportRouteSchema` attaches the contract's JSON Schema as `schema.body` so Fastify invokes validation, but the custom `validatorCompiler` ignores it and calls `validateRequestContractOrThrow`.
