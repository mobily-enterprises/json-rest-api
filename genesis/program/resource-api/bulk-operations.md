# Bulk HTTP routes

BulkOperationsPlugin exposes the many-row writes over HTTP for clients that cannot call resource methods directly. It adds only routes and a request size limit; the writes themselves, their permissions and transactions belong to the many-row methods.

## Sources

- Main: `plugins/core/bulk-operations-plugin.js`
- `plugins/core/rest-api-plugin-methods/post-many.js`
- `plugins/core/rest-api-plugin-methods/patch-many.js`
- `plugins/core/rest-api-plugin-methods/delete-many.js`
- `plugins/core/rest-api-plugin-methods/many-row-common.js`

## Public contract

- Depends on `rest-api`. The only option is `maxBulkOperations` (positive safe integer, default 1000); any other option throws `RestApiValidationError` at install.
- For each resource, before its ordinary routes, it registers under the transport mount path:
  - `POST /{scope}/bulk` with `{ data: [resources] }` runs `postMany` (`format: 'jsonapi'`, `returning: 'full'`) and responds 201 with the records.
  - `PATCH /{scope}/bulk` with `{ data: [resources with id] }` runs `patchMany` and responds 200 with the records.
  - On POST and PATCH, `?returning=minimal` passes `returning: 'minimal'` instead: the response is the written identifiers `{ data: [{ type, id }] }` in input order, with the same status, and the records are not read back.
  - `DELETE /{scope}/bulk` with `{ data: [{ type, id }] }` runs `deleteMany` (`returning: 'minimal'`) and responds 200 with the deleted identifiers; each entry's `type` must equal the scope and its `id` be set, else `RestApiValidationError` naming `data.<index>` (pointer `/data/<index>`).
- Each route first makes the many-row method's request-stage permission check (`checkPermissions` with `method` `post`, `patch` or `delete`, `stage: 'request'`), so a refused caller gets 403 before the query string, the body's shape, its size limit, identifiers or rows are checked; the method it then calls with the same context does not ask again.
- Bodies must have a non-empty `data` array of at most `maxBulkOperations` entries. The only query parameter is one `returning`: `full` (default) or `minimal` on POST and PATCH, `minimal` alone on DELETE; another parameter, a repeated `returning` or another value is refused. Violations throw `RestApiValidationError` (422) before any write.
- Each request is all-or-nothing, as the underlying many-row method is.
