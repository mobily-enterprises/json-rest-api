# Blueprint

json-rest-api is a library, published to npm by Mobily Enterprises, that lets
Node.js developers describe their data once as resources and then use those
resources both from their own code and over the web in the JSON:API format.
It is the data layer that other products build on, notably JSKIT's resource
runtime and CRUD core, so its behavior is a contract for those consumers.

## Who uses it

- Application developers who declare resources (fields, validation and
  relationships) and call them directly or expose them as a web API.
- Downstream libraries, such as JSKIT, that depend on its documented behavior
  and types.
- The operator, who prepares each new version and releases it to npm by
  starting the project's automated publishing workflow.

## What it does

- Lets a developer define resources with typed, validated fields, computed
  fields and relationships (belongs-to, has-many, many-to-many and
  polymorphic), then list, read, create, replace, update and delete records,
  one at a time or many at once.
- Answers list requests with filtering, searching, sorting, pagination,
  related records included in the same answer, and only the requested fields.
- Returns either standard JSON:API documents or plain records, and lets a
  writer choose how much of the written record comes back.
- Keeps every multi-step change in one transaction, so a failure leaves stored
  data unchanged, and reports failures as clear, typed errors.
- Enforces access rules the application declares: who may perform each
  action, which rows each caller can see, and fields filled in automatically
  from the caller's context.
- Stores data either in ordinary database tables (SQLite, PostgreSQL, MySQL or
  MariaDB) or in a shared canonical store that lets resources change shape
  without new tables.
- Serves resources over HTTP through Express or Fastify, with CORS, file
  uploads to pluggable storage, conditional requests and live updates over
  Socket.IO.
- Supports optional extras: labels, manual ordering of records, query
  projections and plugins written by the application.

## What matters

- The same request behaves the same in both storage modes and on every
  supported database.
- The cost of a request follows the rows it handles, not the size of the
  stored data.
- Access is decided first: a caller refused an action learns nothing from the
  answer about the data, its fields or its stored records, and nothing is read,
  locked or stored on its behalf.
- Defaults are safe: credentialed browser access from other sites, live-update
  connections from other sites or without a signed-in caller, and writes by a
  caller whose owner cannot be determined are refused until the application
  allows them.
- Documentation, examples and published types stay true to the library's
  actual behavior.
