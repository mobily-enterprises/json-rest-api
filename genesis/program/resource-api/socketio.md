# Socket.IO subscriptions

Clients need to learn about record changes without polling. This plugin attaches a Socket.IO server to the HTTP server, lets authenticated sockets subscribe to a resource with validated filters, and after each committed write notifies only subscriptions whose filters matched the record before or after the change and whose owner may still query it.

## Sources

- Main: `plugins/core/socketio-plugin.js`
- `plugins/core/lib/querying/query-constraint.js`
- `lib/missing-package.js`

## Public contract

- `SocketIOPlugin` (name `socketio`, depends on `rest-api`); `socket.io` is a peer dependency loaded at install.
- Options: `auth.authenticate({ socket, api, helpers, log })`, `auth.requireAuth`, `auth.allowClientProvidedAuth` (trust `socket.handshake.auth`, default false), `auth.anonymousContext`, `auth.onAuthenticationFailed`, `subscriptions.maxPerSocket` (default 100), `transport.path`/`transport.cors`, `redis`.
- `api.startSocketServer(server, { auth, redis, path, cors })` attaches the server once (a second call throws) and returns `io`, also exposed as `api.io` and `vars.socketIO`. Default path is `<mountPath>/socket.io`, default CORS `origin: '*'`, GET/POST. Closing `server` detaches it and closes Redis clients.
- Redis (`redis` option, a `createClient` config) uses `redis` and `@socket.io/redis-adapter` peers with a pub/sub client pair; connection failure destroys the clients and rejects startup.
- Connection middleware authenticates; failure (or no auth with `requireAuth`) refuses the handshake. Auth is normalised (`userId` stringified, `roles` an array). Server emits `connected { socketId, serverTime }`.
- Events (acknowledgement callback, or emitted replies when no callback):
  - `subscribe { resource, filters?, subscriptionId? }` returns `{ subscriptionId, resource, filters, status: 'active' }` or `subscription.error { code, message }`. Codes include `INVALID_SUBSCRIPTION`, `UNSUPPORTED_OPTION`, `RESOURCE_REQUIRED`, `RESOURCE_NOT_FOUND`, `INVALID_SUBSCRIPTION_ID`, `INVALID_FILTERS`, `FILTERING_NOT_ENABLED`, `SUBSCRIPTION_EXISTS`, `SUBSCRIPTION_LIMIT`, `SOCKET_DISCONNECTED`, or the permission error's code.
  - `unsubscribe { subscriptionId }` and `restore-subscriptions { subscriptions: [] }` (returns `{ restored, failed }`).
- Filters must be keys of the resource search schema and are validated by it; the `subscriptionFilters` hook may adjust filters and `subscription.context` but not id/resource. Subscribing requires `checkPermissions({ method: 'query' })`.
- Notifications: `subscription.update { type: resource.created|updated|deleted, resource, id, action, subscriptionId, meta.timestamp, deletedRecord? }` for single writes, relationship writes (reported as `patch`) and `postMany`/`patchMany`/`deleteMany`. Matching runs the subscription's filtered query with the subscriber's auth inside the write transaction; query permission is re-checked at delivery and refused recipients are skipped.
- Broadcasts in a transaction are deferred to `afterCommit` and dropped on rollback; a failing broadcast is recorded in `context.cleanupErrors` and rethrown after the rest are attempted.

## Implementation map

- `beforeDataCall`/`finish` capture before/after matches for single writes; many-row hooks match ids in chunks of 1000 per subscription.
- Each subscription has a `generation` id so a recreated subscription with the same id never receives a stale notification.
- `changeRoom` serialises async adapter joins/leaves per socket; sockets join one `<resource>:updates` room per resource.
