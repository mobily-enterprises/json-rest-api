---
title: "CORS"
chapter: 24
chapter_label: "24"
---

# 24. CORS

`CorsPlugin` adds CORS response headers and handles OPTIONS requests beneath the
HTTP connector's API prefix. Install Express or Fastify before this plugin.
Register resources and plugins before starting the server.

CORS controls whether browser JavaScript can read a cross-origin response.
Authentication, authorization and CSRF protection remain application concerns;
an ordinary request from a disallowed origin can still execute. A denied
preflight stops the browser from sending the subsequent request. See the
[Fetch CORS protocol](https://fetch.spec.whatwg.org/#http-cors-protocol).

## Cookie tokens need CSRF protection

The Express and Fastify connectors put a token in `context.request.token` for
hooks to verify. It is the `Authorization: Bearer` value when the request has
one; otherwise it is the Auth.js session cookie (`__Secure-authjs.session-token`,
then `authjs.session-token`). `context.request.tokenSource` says which it was:
`'header'` for the `Authorization` value, `'cookie'` for the session cookie,
and `undefined` when the request carries neither (the token is then `null`).

A browser sends that cookie with a request another site's page starts. A
`multipart/form-data`, `application/x-www-form-urlencoded` or `text/plain` POST
is a simple request: it gets no preflight, so CORS never refuses it. The Express
connector accepts a multipart body when [file uploads](26-file-uploads.md) are
installed, and both connectors accept any body type with
`strictContentType: false`. A form on another site, or on a sibling subdomain
that `SameSite=Lax` treats as the same site, can then create records as the
signed-in user, or run any other POST route. If your hooks accept
`context.request.token`, give cookie-authenticated writes CSRF protection:
when `context.request.tokenSource === 'cookie'`, refuse a write whose `Origin`
header (`context.request.headers.origin`) is not one of your origins, or
require a CSRF token. An API that is called only with bearer tokens can instead
refuse any token whose `tokenSource` is not `'header'`.

## Basic setup

This runnable example uses an in-memory database. The response is visible to
`https://app.example.com`, including when a request returns an error.

```js
import { JsonRestApi } from 'json-rest-api'
import { RestApiPlugin, RestApiKnexPlugin, ExpressPlugin, CorsPlugin } from 'json-rest-api'
import express from 'express'
import knex from 'knex'

const db = knex({
  client: 'better-sqlite3',
  connection: { filename: ':memory:' },
  useNullAsDefault: true
})
const app = express()
const api = new JsonRestApi({ name: 'cors-example' })
await api.use(RestApiPlugin)
await api.use(RestApiKnexPlugin, { knex: db })
await api.use(ExpressPlugin, { mountPath: '/api' })
await api.use(CorsPlugin, {
  origin: 'https://app.example.com',
  credentials: true,
  allowedHeaders: ['Content-Type', 'Authorization'],
  exposedHeaders: ['Location', 'Link'],
  maxAge: 600
})
await api.addResource('countries', {
  schema: { id: { type: 'id' }, name: { type: 'string', required: true } }
})
await api.resources.countries.createKnexTable()
api.http.express.mount(app)
const server = app.listen(3000)
```

Close `server` and call `db.destroy()` when shutting down. The database and its
records in this example last only for the lifetime of the process.

For Fastify, replace the Express import, app creation, connector installation and
mount/listen lines with the following respective equivalents. Keep the resource
and CORS setup before `listen()`:

```js
import fastify from 'fastify'
import { FastifyPlugin } from 'json-rest-api'

const app = fastify()
await api.use(FastifyPlugin, { app, mountPath: '/api' })
// Install CorsPlugin and register resources here.
await app.listen({ port: 3000 })
```

## Configuration options

Pass options directly to `api.use(CorsPlugin, options)`.

| Option | Default | Behavior |
| --- | --- | --- |
| `origin` | `'*'` | Exact string, regular expression, array of candidates, function, or `false` to disable origin permission |
| `credentials` | `false` | Adds `Access-Control-Allow-Credentials: true` for allowed origins; refused together with `origin: '*'` |
| `methods` | GET, POST, PUT, PATCH, DELETE, OPTIONS | Array advertised in preflight `Access-Control-Allow-Methods` |
| `allowedHeaders` | Content-Type, Authorization, X-Requested-With, X-HTTP-Method-Override, Accept, Origin | Array advertised in preflight `Access-Control-Allow-Headers` |
| `exposedHeaders` | X-Total-Count, X-Page-Count, Link, Location | Array of response headers available to browser JavaScript; `[]` omits this header |
| `maxAge` | `86400` | Preflight cache lifetime in seconds; `0` is respected |
| `optionsSuccessStatus` | `204` | Successful OPTIONS status; use `200` if required by your client |

Installation refuses an option name outside this table (a misspelt `origins`
would otherwise leave the default `origin: '*'`) and a value of the wrong type,
such as a comma-separated string for a header list, naming the option.

The defaults, `origin: '*'` without credentials, suit public responses:

```js
await api.use(CorsPlugin, { origin: '*', credentials: false })
```

This returns the literal `Access-Control-Allow-Origin: *` and omits the credential
header. A browser credentialed fetch requires an explicit allowed origin;
the literal wildcard is insufficient. With `credentials: true`, `origin` must name
the allowed origins: an exact string, an anchored regular expression such as
`/^https:\/\/preview\.example\.com$/`, a function, or an array of these.
Installing with `credentials: true` and `origin: '*'` (or `'*'` inside an array)
fails with an error, and a `'*'` set later in `api.vars.cors` while credentials
are on allows no origin. Only a matching Origin is echoed back.

Sandboxed iframes, `file:` pages and some redirects send `Origin: null`. Only
the bare `origin: '*'` policy without credentials answers it, with the same
literal `*`; a `'*'` inside an array, a regular expression or a function never
matches it. List the string `'null'` to allow it explicitly. The
[Fetch credentials table](https://fetch.spec.whatwg.org/#cors-protocol-and-credentials)
shows how these response headers interact.

An origin function receives the request Origin and returns a boolean or a
promise for one. It is evaluated once per HTTP response, including preflight:

```js
const allowedOrigins = new Set(['https://app.example.com', 'https://admin.example.com'])
await api.use(CorsPlugin, {
  origin: async origin => allowedOrigins.has(origin),
  credentials: true
})
```

A false result grants no CORS permission. A thrown/rejected predicate produces a
500 JSON:API error without an allowed-origin header; it is not retried while
constructing that response. Array candidates are awaited in order. Regular
expressions match independently for each request without modifying `lastIndex`.

`api.vars.cors` is the policy the plugin reads on each request. Change its
properties in place (`api.vars.cors.origin = [...]`, or push to an array it
holds), and later requests use them. Replacing the object
(`api.vars.cors = { ... }`) has no effect: the plugin keeps the one it
installed. Changes are not checked as install options are, so keep each
property the type it was installed with (`methods` an array, for example; a
string there makes every preflight a 500). Prefer updating an origin allowlist
used by your predicate rather than reinstalling the plugin or duplicating its
OPTIONS route.

## Preflights and rejected requests

Allowed OPTIONS requests return the configured status, origin, methods, headers
and cache age. Disallowed origins receive 403 with a JSON:API error document:

```json
{"errors":[{"status":"403","code":"REST_API_CORS_ORIGIN","title":"Forbidden","detail":"CORS origin not allowed"}]}
```

The plugin advertises the configured methods and headers; the browser checks
whether the requested method/headers are allowed. It does not add or authorize
resource methods. Application request hooks also run for OPTIONS: an
application that requires authentication on every request should deliberately
handle browser preflights in its authentication hook, since a preflight does not
carry the later request's credentials.

CORS headers are applied to connector responses for malformed JSON (400), body
limits (413), unsupported media types (415), incompatible Accept (406), rejected
request hooks, resource validation, missing records, API 404s and successful
writes/deletes. A disallowed ordinary request receives no CORS permission, but
its resource operation is still governed by normal application authorization.

When a response reflects or filters Origin, `Vary` includes Origin even for
absent or denied origins. Host, custom-route and response-hook vary fields are
merged case-insensitively with the connector's Accept field; `Vary: *` stays `*`.
Header order is not significant.

The CORS hook appends to headers already present when it runs. A later custom
hook that replaces `response.headers.vary` must preserve any existing fields.
Use the runtime's `beforeFunction`/`afterFunction` placement options when hook
order matters; numeric ordering options are not supported.

## Response hooks and host boundaries

`transport:response` is attempted once for each connector-generated HTTP
response, including early parser/media errors and `context.reject(...)`.
On early errors, `context.transport.request.body` can be undefined because the
parser or resource method never ran. Use `context.transport.response.status`
when examining the attempted response. If a response hook throws, the connector
maps the error without running the hook chain a second time. A failure at this
stage cannot undo a write that has already committed.

Host routes outside the API prefix, host middleware that sends its own response,
and a hook that takes over the raw response are outside this lifecycle. Fastify
rejects malformed URL escapes before connector hooks; its native 400 response
therefore has no connector CORS headers. Configure the host's error boundary if
needed; see the [Fastify guide](23-fastify.md). Express route-parameter decode
errors do reach the connector error handler.

Socket.IO has its own handshake/transport CORS configuration. Configure it
through `startSocketServer` or the Socket.IO plugin options; this HTTP plugin
does not replace Socket.IO authentication or subscription permissions.
