# Single-resource and relationship writes

These methods create, replace, update and delete one resource, or change one of its relationships, inside a managed transaction. They share setup and finishing steps so every write validates input the same way, checks permissions before touching storage, advances optimistic versions, and answers in the requested shape.

## Sources

- Main: `plugins/core/rest-api-plugin-methods/post.js`
- `plugins/core/rest-api-plugin-methods/put.js`
- `plugins/core/rest-api-plugin-methods/patch.js`
- `plugins/core/rest-api-plugin-methods/delete.js`
- `plugins/core/rest-api-plugin-methods/post-relationship.js`
- `plugins/core/rest-api-plugin-methods/patch-relationship.js`
- `plugins/core/rest-api-plugin-methods/delete-relationship.js`
- `plugins/core/rest-api-plugin-methods/common.js`
- `plugins/core/lib/writing/resource-version.js`
- `plugins/core/lib/writing/relationship-processor.js`
- `plugins/core/lib/querying-writing/request-contracts.js`
- `lib/error-context.js`

## Public contract

- `post`, `put({ id, ... })`, `patch({ id, ... })` take exactly one of `data` (plain object) or `document` (JSON:API `{ data }`, no `included`/`errors`); both enter the same pipeline. Other params: `format` (`'plain'`|`'jsonapi'`), `returning` (`'none'` → `undefined`, `'minimal'` → identifier, `'full'` → the record re-read through `get` with `queryParams` include/fields), `queryParams`, `transaction`, `expectedVersion`. Defaults come from resource/API vars.
- `post` validates the full record and returns the new resource; a supplied id is normalized. `put` creates or replaces: on replace every stored field must be represented (a stored belongs-to, polymorphic ones included, too), and a supplied `relationships` object clears omitted linkage. `patch` validates only supplied fields and leaves others unchanged.
- `delete({ id, expectedVersion, transaction })` returns nothing.
- `postRelationship` / `deleteRelationship({ id, relationshipName, relationshipData })` add or remove identifiers on a to-many relationship (`hasMany` or `manyToMany`); POST to a to-one throws `RestApiValidationError`. `patchRelationship` replaces linkage by running `patch` with `returning: 'none'`. All return nothing.
- Missing or invisible targets throw `RestApiResourceError` subtype `not_found`; unknown relationships `relationship_not_found`; linkage naming a type no resource is registered under `related_type_not_found`; invalid input `RestApiValidationError`; related targets the caller cannot see are refused before writing.
- Versioning: a resource with `versionField` gets a new random token on every write; the field cannot be written directly. `expectedVersion` (non-empty string up to 128 chars, not on `post`) makes the write conditional; a mismatch throws `RestApiVersionConflictError`. Writes that touch a versioned parent through relationships advance its version too.
- Transactions: with `params.transaction` (must come from `api.transaction`; raw Knex transactions are refused) the write joins it and does not commit. Otherwise the write opens and owns one, prepares the response, then commits; any failure rolls back an owned transaction and rethrows a wrapped error.
- Hooks, in order: `beforeProcessing{,Method}`, schema validation hooks, the permission check (below), `beforeDataCall{,Method}`, the storage helper (`dataPost`, `dataPut`, `dataPatch`, `dataDelete`), `afterDataCall{Method,}`, `finish{,Method}`; commit hooks (`afterCommit`, `afterRollback`) follow transaction completion.
- Permissions: single writes call `scope.checkPermissions({ method, originalContext })` after their stored-row read, so the hook sees `originalContext.minimalRecord` (`post` builds it from the input; `put`, `patch` and `delete` fill it from the stored row when they read one). Relationship methods (`postRelationship`, `patchRelationship`, `deleteRelationship`) instead run `checkPermissions` and then `checkPermissions{PostRelationship,PatchRelationship,DeleteRelationship}` directly on their own operation context, before the parent is read: those hooks get no `originalContext` and no `minimalRecord`. `patchRelationship` then runs `patch`, which checks again as a single write. Hook code shared by both paths reads `context.originalContext ?? context`.

## Implementation map

- `setupCommonRequest` resolves input, format, returning, transaction and version state; `handleRecordReturnAfterWrite` builds the response; `commitOwnedTransaction` and `handleWriteMethodError` finish.
- `storedRowRead` decides whether patch/delete read the stored row first or let the UPDATE/DELETE carry the caller's scope.
- A connector-only `writePrecondition` symbol param runs after authorization, before the data call (put, patch, delete).
- Many-to-many pivots and reverse `hasMany`/`hasOne` updates run after the main row write in the same transaction.
