---
title: "Socket.IO integration"
chapter: 28
chapter_label: "28"
---

# 28. Socket.IO integration

`SocketIOPlugin` sends `subscription.update` messages after resource changes.
Messages identify a changed resource; clients fetch records through the resource
API using their own fields, includes and authorization context.

## Runnable public example

This example deliberately exposes a public countries resource. It uses a local
in-memory database and accepts anonymous subscriptions, which needs
`requireAuth: false`: by default a socket that nothing authenticates is refused.

```js
import { JsonRestApi } from 'json-rest-api'
import { RestApiPlugin, RestApiKnexPlugin, ExpressPlugin, SocketIOPlugin } from 'json-rest-api'
import { createServer } from 'node:http'
import express from 'express'
import knex from 'knex'

const db = knex({
  client: 'better-sqlite3',
  connection: { filename: ':memory:' },
  useNullAsDefault: true
})
const api = new JsonRestApi({ name: 'socket-example' })
const app = express()
await api.use(RestApiPlugin)
await api.use(RestApiKnexPlugin, { knex: db })
await api.use(ExpressPlugin, { mountPath: '/api' })
await api.use(SocketIOPlugin, { auth: { requireAuth: false }, subscriptions: { maxPerSocket: 20 } })
await api.addResource('countries', {
  schema: { id: { type: 'id' }, name: { type: 'string', required: true, search: true } }
})
await api.resources.countries.createKnexTable()
api.http.express.mount(app)
const server = createServer(app)
await api.startSocketServer(server)
server.listen(3000)
```

Install `socket.io` in the server application and `socket.io-client` in the
client. Close the Socket.IO server and database during application shutdown:

```js
await new Promise(resolve => api.io.close(resolve))
await db.destroy()
```

Socket.IO closes the HTTP server passed to `startSocketServer`. Closing that
server also initiates graceful shutdown of the Redis clients created by the
plugin and clears `api.io` and its internal server/client references. Database
ownership remains with the application; ordinary resource calls still work
after Socket.IO shuts down. Do not separately quit those plugin-created Redis
clients after closing Socket.IO.

Only one Socket.IO startup may be active per API instance. Overlapping or
duplicate starts reject instead of replacing the active server: `Socket.IO
server is already starting; wait for that startSocketServer call to finish`, or
`Socket.IO server is already started; close api.io before starting it again`.
With Redis enabled, both connections must succeed before Socket.IO attaches to
the HTTP server. A connection that fails rejects with `Socket.IO could not
connect to Redis with the redis option: <the driver's message>; check redis.url
or redis.socket and the credentials`, the driver's error as its `cause` and its
`code` (such as `ENOENT` for a missing socket path) kept. Failed Redis startup
closes partial connections, preserves the caller's
HTTP listeners and authentication configuration, and permits a subsequent retry.
Redis's configured reconnection policy is retained; set
`redis.socket.reconnectStrategy: false` when startup should fail on its first
connection error rather than retry.

The Socket.IO path defaults to the HTTP connector mount path plus `/socket.io`,
or `/socket.io` without a connector. Override it with
`startSocketServer(server, { path: '/events/socket.io' })`. HTTP resource routes
continue to use their configured API prefix.

## Subscribe and fetch

After the connection is established:

```js
import { io } from 'socket.io-client'

const socket = io('http://localhost:3000', { path: '/api/socket.io' })
socket.on('connect', async () => {
  const result = await socket.timeout(5000).emitWithAck('subscribe', {
    resource: 'countries',
    subscriptionId: 'country-list',
    filters: { name: 'Australia' }
  })
  if (result.error) console.error(result.error)
})
socket.on('subscription.update', change => {
  // Invalidate the affected view, then fetch through your normal API client.
  console.log(change.resource, change.id, change.action)
})
```

Subscription input accepts these fields:

| Field | Meaning |
| --- | --- |
| `resource` | Required declared resource name |
| `subscriptionId` | Optional nonempty string; omitted IDs are generated UUIDs |
| `filters` | Optional object validated with the resource's search schema |

An acknowledgement is either `{ success: true, data }` or `{ error: { code,
message } }`. Successful data contains `subscriptionId`, `resource`, normalized
`filters` and `status: 'active'`. Without an acknowledgement callback, subscribe
emits `subscription.created` or `subscription.error` instead; unsubscribe emits
`subscription.removed` with `{ subscriptionId }` on success or `unsubscribe.error`
for a refusal, and
`restore-subscriptions` emits `subscriptions.restored` with `{ restored, failed }`,
or `restore-subscriptions.error` when the whole message is refused.

Refusals by the library (its own codes below, and any `RestApi*Error` a hook
or policy throws) carry their code and message, and what HTTP would tell by its
status and pointer: a resource refusal's `subtype` (`forbidden`, `not_found`,
`conflict`, ...) and a validation refusal's `details: { fields, violations }`,
each violation `{ field, rule, message }`. A filter value the search schema
refuses answers, for example:

```json
{
  "code": "INVALID_FILTERS",
  "message": "Invalid filter 'name': Value could not be cast to the required type.",
  "details": {
    "fields": ["filters.name"],
    "violations": [{ "field": "filters.name", "rule": "TYPE_CAST_FAILED", "message": "Value could not be cast to the required type." }]
  }
}
```

An error's other details (a resource refusal's `resourceType` and `resourceId`,
an application's own) never reach the client. Any other error, such as a
database failure inside a hook (also when a failed write wraps it in its
`RestApiWriteError`), answers `{ code: 'SUBSCRIBE_ERROR', message:
'Subscription failed' }` (`UNSUBSCRIBE_ERROR` / `Unsubscribe failed`,
`RESTORE_ERROR` / `Subscription restore failed`, and `AUTHENTICATION_FAILED` /
`Authentication failed` for a refused connection), as the HTTP connectors answer
such errors; the details stay in the server log. Refuse with a library error,
for example `RestApiResourceError` with `subtype: 'forbidden'`, when the client
should see why.

The plugin's own codes:

| Code | Answers |
| --- | --- |
| `AUTHENTICATION_REQUIRED` | a connection nothing authenticated under `requireAuth` (in `connect_error`'s `data`) |
| `AUTHENTICATION_FAILED` | a connection whose `authenticate` threw an error that is not the library's |
| `INVALID_SUBSCRIPTION` | a subscription that is not an object, or a `subscriptionFilters` hook that changed its resource or ID |
| `UNSUPPORTED_OPTION` | a subscription option other than `resource`, `filters` and `subscriptionId` |
| `RESOURCE_REQUIRED` | a missing or non-string `resource` |
| `INVALID_SUBSCRIPTION_ID` | a `subscriptionId` that is not a nonempty string |
| `INVALID_FILTERS` | filters that are not an object, an unknown filter, or a value the search schema refuses |
| `RESOURCE_NOT_FOUND` | a resource that is not declared |
| `INVALID_SUBSCRIPTION_CONTEXT` | a `subscriptionFilters` hook that set a context that is not an object |
| `SUBSCRIPTION_EXISTS` | an ID already active on the socket |
| `SUBSCRIPTION_LIMIT` | a subscription past a limit (below) |
| `SOCKET_DISCONNECTED` | a socket that disconnected while its subscription was admitted |
| `MISSING_SUBSCRIPTION_ID` | an unsubscribe without `subscriptionId` |
| `SUBSCRIPTION_NOT_FOUND` | an unsubscribe for an ID the socket does not hold |
| `INVALID_DATA` | a restore whose `subscriptions` is not an array |
| `SUBSCRIBE_ERROR`, `UNSUBSCRIBE_ERROR`, `RESTORE_ERROR` | a failure that is not the library's |

`include` and `fields` are not subscription options: notifications never return
full records. Keep those options in the client's subsequent GET/query. Unknown
options receive `UNSUPPORTED_OPTION`; malformed filter containers receive
`INVALID_FILTERS` instead of becoming unfiltered subscriptions.

IDs must be unique among the socket's active subscriptions. Reusing one returns
`SUBSCRIPTION_EXISTS`; unsubscribe before replacing it.

Three limits bound the active subscriptions, each a positive integer that
`api.use` checks when the plugin installs (an unknown `subscriptions` option
is refused too; see [Option checks](#option-checks)):

| Option | Default | Counts |
| --- | --- | --- |
| `subscriptions.maxPerSocket` | 100 | one socket's subscriptions |
| `subscriptions.maxPerUser` | 500 | the subscriptions of every socket whose `auth.userId` is the same |
| `subscriptions.maxTotal` | unset (no limit) | every subscription on the server |

A socket without a user id (with `requireAuth: false`, or an `authenticate`
that returns no `userId`) is limited by `maxPerSocket` and `maxTotal` only.
Sockets given the same `anonymousContext` share its `userId`, and so its
`maxPerUser` limit. The counts belong to one Socket.IO server: with the Redis
adapter each server limits its own sockets, so a user connected to three
servers may hold up to three times `maxPerUser`. Unsubscribing, and
disconnecting, give the subscriptions back at once.

Each active subscription is held in the server's memory, and nothing limits the
number of connected sockets. Without `maxTotal`, a server's subscriptions are
bounded only by its sockets times `maxPerSocket`, so `maxTotal` is the option
that bounds the memory one server spends on subscriptions: set it on a server
open to many connections.

Concurrent async admission hooks cannot exceed the configured limits. At a
limit, a subscribe, and each restored entry past it, answers `SUBSCRIPTION_LIMIT`
(`Subscription limit reached for this connection`, `... for this user` or
`... for this server`) before its filters are validated or any hook or
permission check runs. One `restore-subscriptions` message runs those checks
for at most `maxPerSocket` entries, failed ones included; each later entry
answers `SUBSCRIPTION_LIMIT`. Each distinct subscription (different filters,
auth or context) adds up to two queries, inside the writer's transaction, to
every write of its resource, so keep the limits as low as the clients need.

To remove a subscription:

```js
await socket.timeout(5000).emitWithAck('unsubscribe', { subscriptionId: 'country-list' })
```

The connection stays subscribed to a resource while it has other subscriptions
for that resource. Every matching subscription receives its own update, with its
own subscription ID.

Unsubscribe removes the logical subscription immediately and waits for any
required room departure before acknowledging success. Room joins and departures
are ordered per socket, so a concurrent new subscription retains its membership.
If the adapter rejects departure, the acknowledgement contains `UNSUBSCRIBE_ERROR`;
the logical subscription remains removed and cannot receive notifications. The
failure does not imply that adapter room cleanup succeeded. A later subscription
can join normally; disconnect also ends the socket's room membership.

After reconnecting, submit the desired subscriptions again:

```js
const result = await socket.timeout(5000).emitWithAck('restore-subscriptions', {
  subscriptions: [{ resource: 'countries', subscriptionId: 'country-list' }]
})
// result.restored contains successful IDs; result.failed contains per-entry errors.
```

Restoration uses the same validation, permission, uniqueness and limit checks as
subscribe. It does not replay changes missed during disconnection.

## Notification shape

```json
{
  "type": "resource.updated",
  "resource": "countries",
  "id": "42",
  "action": "patch",
  "subscriptionId": "country-list",
  "meta": { "timestamp": "2026-09-09T00:00:00.000Z" }
}
```

| Change | `type` | `action` |
| --- | --- | --- |
| POST or PUT-create | `resource.created` | `post` or `put` |
| PATCH or PUT replacement | `resource.updated` | `patch` or `put` |
| Relationship POST/PATCH/DELETE | `resource.updated` | `patch` |
| Resource DELETE | `resource.deleted` | `delete` |
| `postMany` | `resource.created` for each inserted row; `resource.updated` for each row an upsert merges | `post`; `patch` |
| `patchMany`, `patchWhereIds`, `patchWhere` | `resource.updated`, one per row | `patch` |
| `deleteMany`, `deleteWhere` | `resource.deleted`, one per row | `delete` |

IDs are strings. Deletion also includes `deletedRecord: { id }`, without deleted
attributes. Reverse relationship changes notify the parent and the changed
child resources. A relationship PATCH's nested resource PATCH provides its
parent update; it is not emitted a second time by the outer relationship hook.

Eligibility uses the resource's ordinary SQL query before and after each write,
inside that write's transaction. The changed ID is constrained internally; it
need not be a public search field, and a client's ID filter cannot replace it.
A record entering or leaving the query result invalidates that subscription.
Deletion uses the before-write result. Custom `applyFilter(query, value)` search
fields work directly; remove any Socket.IO-only `filterRecord` callback. There
is no separate JavaScript predicate to maintain.

These queries run normal query permissions, hooks, filters, row policies and
autofilters. They use subscriber context, never the writer's context. Query
failures are logged and count as nonmatches; a successful match before or after
is sufficient. Applications should account for these additional queries and
ensure query hooks can run inside the write transaction. Each query reads only
the matching ids: no relationship linkage, getters or computed fields.
Subscriptions with equal filters, auth and subscription context share one query
before and one after each write, so many clients subscribed alike cost what one
does; a context holding anything but plain data (a function, a class instance)
gives its subscription a query of its own. Subscribers who are different users
have different auth, so 50 users subscribed to a resource add up to 100 queries
to each single write of it.

[Many-row writes](27-many-row-writes.md) run the same eligibility check for all
their rows at once: one query per distinct subscription for each 1,000 changed
ids, before and after the write. Each subscription receives one notification for
every changed row that matched it.

Once the socket server has started, a write, single or many-row, asks the
adapter for the sockets in its resource's room (`fetchSockets`) once before its
data call, inside its transaction, unless it knows the room is empty. With the
default in-memory adapter it knows: the adapter's own room index, which
socket.io keeps on every join, leave and disconnect, says whether any socket of
this server is in the room, so a write to a resource nobody subscribes to makes
no fetch at all, however many rows it changes. A socket that reconnects and
restores its subscriptions rejoins the room, and a room with two subscribed
sockets stays fetched until the last one unsubscribes or disconnects. After
commit, a commit's notices share one more fetch per resource that has
recipients, then go out one at a time in capture order, each with its query
permission check per recipient. With the default in-memory adapter a fetch is a
local lookup.

With the Redis adapter every write still fetches, subscribed or not, because
this server cannot know that no other server holds a subscriber: the adapter's
room index lists this server's sockets only, and room changes on other servers
would reach it over Redis pub/sub, which drops messages published while a
connection is down, with no way to replay them. An index fed that way could
miss a subscriber, so the write asks instead. The fetch is a request to Redis
and, when several servers share it, a request every other server answers,
waited for up to the adapter's `requestsTimeout` (5 seconds by default): each
write of a resource pays that round trip while it holds its locks, and a fetch
that fails or times out fails the write before its data call.

## Authentication and permissions

For an application with authenticated users, install the plugin with a
server-owned authentication function:

```js
await api.use(SocketIOPlugin, {
  auth: {
    requireAuth: true,
    authenticate: async ({ socket }) => {
      const identity = await verifyToken(socket.handshake.auth?.token)
      return { userId: identity.id, roles: identity.roles, workspaceId: identity.workspaceId, groups: identity.groups }
    }
  }
})
```

`verifyToken` is application code. A failed authentication rejects the connection.
`requireAuth` defaults to true: a socket that `authenticate` (or, without
`authenticate`, `anonymousContext`) gives no identity is refused with
`Authentication required`. The client's `connect_error` carries the code in
`data`, so it can tell "sign in" from "not allowed" from a server failure
without reading the message:

```js
socket.on('connect_error', error => {
  if (error.data?.code === 'AUTHENTICATION_REQUIRED') showSignIn()
})
```

`data` is `{ code: 'AUTHENTICATION_REQUIRED' }`, the library error's code (and
`subtype`, or `details`) when `authenticate` throws one, as for
`RestApiResourceError('Account suspended', { subtype: 'forbidden' })`, or
`{ code: 'AUTHENTICATION_FAILED' }` with the message `Authentication failed`
for any other error.
Set `requireAuth: false` to admit anonymous sockets with `auth: null`.
Handshake fields do not become trusted identity unless the application explicitly
enables `allowClientProvidedAuth`; the default is false. `anonymousContext` can
supply a deliberate public context when there is no `authenticate`; that
context satisfies `requireAuth`.
`onAuthenticationFailed` can observe a failure; an error from that observer does
not authorize the connection.

### Option checks

`api.use` refuses, with a `RestApiValidationError` whose message and
`details.fields` name the option, any option it does not know (at the top
level: `auth`, `subscriptions`, `transport`, `redis`, `redisAdapter`; under
`auth`: `authenticate`, `requireAuth`, `allowClientProvidedAuth`,
`anonymousContext`, `onAuthenticationFailed`; under `transport`: `path`, `cors`)
and any of the wrong kind: `authenticate` and `onAuthenticationFailed` must be
functions or null, `requireAuth` and `allowClientProvidedAuth` true or false
(a string `'false'` is refused, not read as false), `anonymousContext` an
object or null, `transport.path` a nonempty string, `transport.cors` an object,
`redis` an object of `createClient` options, or null or false for none (false
in `startSocketServer` options also turns the plugin's off), `redisAdapter` an object.
For example `{ auth: { requireAuh: false } }` is refused with
`Unsupported auth options: requireAuh (supported: authenticate, requireAuth,
allowClientProvidedAuth, anonymousContext, onAuthenticationFailed)`.
`startSocketServer(server, options)` reads its options (`auth`, `path`, `cors`,
`redis`, `redisAdapter`) by the same rules before it starts anything.

### Allowed origins

Every handshake is checked against its `Origin` header, the WebSocket
transport included (a browser opens a WebSocket from any page without asking
CORS). A client that sends no `Origin`, such as a server-side or command-line
client, is admitted, and so is a page served from the same host as the socket
server. Any other origin, or a malformed `Origin`, is refused with
`Origin not allowed` (HTTP 403 for polling) and no connection is created.

"The same host" compares the `Origin` with the `Host` header the browser sent.
A page on another site whose name was made to resolve to this server (DNS
rebinding) passes that comparison, but the browser sends it none of this site's
cookies and the page has none of its tokens, so `authenticate` refuses it as it
refuses any client without credentials. A server that admits sockets by network
position instead (`requireAuth: false`, `anonymousContext`, or an
`authenticate` that trusts the remote address) should refuse unknown `Host`
names in front of the application, which its HTTP routes need as well.

When neither `startSocketServer(server, { cors })` nor `transport.cors` is set,
that is the whole rule: no other site may connect, and polling responses carry
no `Access-Control-Allow-Origin`. To let pages on other origins connect, list
them:

```js
await api.startSocketServer(server, {
  cors: { origin: ['https://app.example.com'], methods: ['GET', 'POST'] }
})
```

`cors.origin` takes what the `cors` package takes: `true` or `'*'` for any
origin, a string, a RegExp, an array of strings and RegExps, or a function
`(origin, callback)` that calls `callback(null, allowed)` with one of those.
The same value decides both the CORS headers and which WebSocket handshakes
are admitted, so `authenticate` need not check the origin itself, even when it
trusts a cookie the browser sends on its own.

### Permissions

Resource query permission is checked when subscribing and again before each
notification. At subscribe and for each restored entry, the check runs after the
checks that do not depend on the resource (the message's shape, the
subscription limit) and the resource lookup, with stage `'request'`, and before
the filters are validated against the resource's search schema: a caller without permission
gets the refusal, never an answer about the resource's filters. Admission then
runs the query a notification would run, matching no row, with the subscriber
context: a subscription that context cannot query (a required autofilter value
missing, answered `REST_API_AUTOFILTER_CONTEXT` with its message, or a refusing
policy) is refused at subscribe instead of being admitted
and never notified. A failing notification permission check suppresses that message
and is logged. It does not undo the committed write. Authentication is performed
when connecting, so applications that revoke sessions must also invalidate or
disconnect their active sockets as appropriate.

A `subscriptionFilters` hook can add filters and set trusted query context.
Populate the same application context your row policies and autofilters need.
Every `subscriptionFilters` handler runs, whatever an earlier one returns:
returning `false` neither refuses the subscription nor skips a later handler's
filters. Throw to refuse it.
Hook arguments use the resource runtime envelope:

```js
await api.customize({ hooks: {
  subscriptionFilters: {
    functionName: 'limit-subscriptions',
    handler: ({ context }) => {
      const { subscription, auth } = context
      subscription.context = {
        scopeValues: { workspaceId: auth.workspaceId },
        visibility: { groups: auth.groups }
      }
    }
  }
} })
```

The hook runs before the permission check and receives the filters as the
client sent them (an object, not yet validated). The context property defaults
to `{}` and must be an object. It is supplied to both admission and
notification query permission checks; `auth` always comes
from the stored subscription identity. Use JSON-serializable context for Redis
adapter transport. Clients cannot supply `context` in subscribe/restore messages.
The resulting filters are validated after the permission check, and the hook
cannot change the resource or subscription ID. Replacing a subscription with the same public ID
creates a new generation: it receives subsequent changes only, not messages
queued for the removed subscription.

Admission failures are logged with `operation: 'subscribe'`, `phase: 'admission'`
and the resolved `scopeName`, including individual failures while restoring
subscriptions. After resolving a resource, the diagnostic formatter redacts
structured fields marked `hidden` or `normallyHidden` in that resource's schema.
Unknown resources have no resource-specific field policy. Diagnostic formatting
does not mutate the original error, and a failed log sink does not replace the
subscription rejection. This does not redact secrets embedded in arbitrary
error-message text; avoid putting secret values in messages.

## Transactions, Redis and verification limits

For individual resource and relationship operations, notifications wait for
commit of the library-owned transaction. Writes that roll back,
including finish-hook failures after events were queued, emit no successful
change. A rejected call after commit can still have emitted notifications. These paths are tested on both SQLite storage modes over WebSocket and
HTTP polling, including relationship changes and child rollback.

Library writes now require the handle from `api.transaction` when joining an
outer unit. Resource and many-row completion hooks run after confirmed
owner completion. Rolled-back
units do not flush queued notifications. Explicit callbacks are tested with
repeated changes to the same record, callback/caught-write/caught-SQL failures,
and rejected completion hooks on both storage modes, on SQLite, PostgreSQL and
MariaDB (MySQL is not proven yet; see [real databases](../contributing.md#real-databases-and-redis)).
Direct raw transaction completion is no longer a supported library-write
notification path.

Notifications are per-operation invalidations. A sequential create, update and
delete in one committed callback emits those three notices in order, even though
the final row is absent. Several updates to one row are not coalesced. No notice
is emitted while the callback remains pending. The helper awaits completion
hooks; after a confirmed commit, a completion error cannot undo stored changes
or notifications already emitted. A later operation's completion chain can flush
the transaction's queue if an earlier chain failed before delivery. This does
not guarantee delivery when every applicable chain is interrupted or the
connection fails.

Once queue draining begins, failure while delivering one queued notice does not
prevent attempts for later notices. The call rejects with the first delivery
failure and a committed outcome; it does not roll back stored data. The context
of the operation draining the queue retains each failed attempt as
`{ phase: 'socketioBroadcast', broadcastIndex, error }`, where `broadcastIndex`
is zero-based in that transaction's captured queue. Keep that operation context
when you need these diagnostics, just as for file cleanup diagnostics.

The queue is consumed once. Failed notices are not automatically replayed by
later completion chains. One notice can fail after delivery to some recipients;
the plugin cannot establish who received it or undo those deliveries. Clients
must be able to refetch authoritative data. Continuing with later notices is a
best-effort attempt, not a delivery acknowledgement or durable retry mechanism.

With overlapping writes, notification order follows their capture in the
Socket.IO finish hook, which can differ from call-start order. Completion hook
chains follow transaction enlistment order (reverse order on rollback). Await
writes sequentially when their ordering matters to the application.

Socket.IO preserves message ordering but does not provide durable delivery by
default. Clients can miss notifications while disconnected; refetch on reconnect.
See [Socket.IO delivery guarantees](https://socket.io/docs/v4/delivery-guarantees/).

Optional Redis setup accepts the options used by Redis's `createClient`, for
example `startSocketServer(server, { redis: { url: 'redis://localhost:6379' } })`.
Install `redis` and `@socket.io/redis-adapter` when using it. `redisAdapter`
(in plugin options or `startSocketServer` options, which win) is passed to the
adapter's `createAdapter`; its `key` is the prefix of the adapter's pub/sub
channels, `socket.io` by default. Servers reach each other only when they share
a key, so several applications can share one Redis server, each with its own:

```js
await api.use(SocketIOPlugin, {
  redis: { url: 'redis://localhost:6379' },
  redisAdapter: { key: 'billing' }
})
```

Subscription state
survives the JSON encoding used by the adapter's `fetchSockets` responses.
The [real Redis tests](../contributing.md#real-databases-and-redis) exercise two Socket.IO servers
sharing SQLite, in both storage modes, over polling and WebSocket. They cover
committed CRUD and relationship notifications, row visibility, rollback and
replacement of queued subscriptions. Further cases drop each publisher/subscriber
connection on each server and verify delivery after reconnection. Startup tests
cover bad credentials, missing sockets, exhausted retries, partial connection
failure, preserved authentication and overlapping starts. Shutdown tests cover
Socket.IO close, HTTP close and close during Redis reconnection.

These tests do not establish durable delivery during an outage, Redis Cluster
or Sentinel failover, or bounded cleanup when a network connection remains open
but never answers. Redis shutdown drains queued commands; connection and retry
timeouts remain part of the supplied Redis configuration.

Socket.IO transport CORS is configured separately through
`startSocketServer(server, { cors: ... })` or `transport.cors` in plugin options.
Without it, only same-origin pages and clients that send no `Origin` connect.
It does not replace the HTTP [CORS plugin](24-cors.md) or authentication, and it
does not follow the CORS plugin's origins. See [Allowed origins](#allowed-origins).
