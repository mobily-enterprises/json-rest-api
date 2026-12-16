# Resource reads

The read methods turn caller parameters into authorized, validated storage reads and shape the result as JSON:API or plain objects. They share one pipeline (contract validation, `checkPermissions`, `data*` storage helpers, enrichment, field filtering) so every way of reading a resource applies the same permissions, ownership and row policy.

## Sources

- Main: `plugins/core/rest-api-plugin-methods/query.js`
- `plugins/core/rest-api-plugin-methods/get.js`
- `plugins/core/rest-api-plugin-methods/get-related.js`
- `plugins/core/rest-api-plugin-methods/get-relationship.js`
- `plugins/core/rest-api-plugin-methods/aggregate.js`
- `plugins/core/rest-api-plugin-methods/scoped-reads.js`
- `plugins/core/rest-api-plugin-methods/enrich-attributes.js`
- `plugins/core/rest-api-plugin-methods/apply-query-filters.js`
- `plugins/core/rest-api-plugin-methods/common.js`
- `plugins/core/lib/querying/read-only-query.js`
- `plugins/core/lib/querying/query-constraint.js`
- `plugins/core/lib/querying-writing/request-contracts.js`
- `plugins/core/lib/querying/aggregate-query.js`

## Public contract

- `query({ queryParams, format, transaction, pageSizeLimit }, context)`: `queryParams` holds `include`, `fields` (sparse fieldsets per type), `filters` (validated against the search schema), `sort` (only `sortableFields`; `defaultSort` when empty) and `page`. Page size defaults to `queryDefaultLimit` and is capped by `queryMaxLimit`; `pageSizeLimit` is a server-side cap. Returns `{ data, included?, meta, links }` for `format: 'jsonapi'` or the plain form; the format defaults to the resource's.
- `get({ id, queryParams: { include, fields }, format, transaction }, context)`: a missing or invisible row throws `RestApiResourceError` subtype `not_found`. Without permission hooks it reads once; otherwise it reads a minimal record for `checkPermissions` first.
- `getRelated({ id, relationshipName, queryParams })` returns the related resource or collection through the target's own `get`/`query`, so the target's permissions apply. `getRelationship({ id, relationshipName })` always returns JSON:API linkage `{ links, data }`, untruncated by include limits. An unknown relationship throws subtype `relationship_not_found`.
- `aggregate({ queryParams: { filters }, groupBy, measures, lockMode, transaction })` returns plain rows, paged when grouped; permissions are checked as `query`. `lockMode` needs a transaction and no `groupBy`.
- `queryAll({ queryParams, pageSize, rowLimit, format, transaction })` reads every matching row in cursor pages (default 1000, sorted by `id` unless given); exceeding `rowLimit` throws `RestApiRowLimitError`; `queryParams.page` is refused.
- `scopedQuery({ transaction, alias, purpose, filters, columns })` resolves to `{ query }`: a read-only Knex builder over a derived table already restricted by ownership, row policy and filters, so added conditions cannot widen it. `purpose` is `report` (default), `bulk-write`, `lock` or `claim`; blobs are never selected. Writes, locks, set operations, CTEs and `from` changes throw `RestApiScopedQueryReadOnlyError`.
- `distinctValues({ field, after, limit, filters })` returns `{ values, more }` for one stored scalar field, paged by `after`.
- `lockByIds({ ids, missing, lockMode, queryParams: { fields } })`, `lockWhere({ filters, sort, limit, after, lockMode })` and `claim({ filters, sort, limit, lockMode })` require an active transaction (else `RestApiLockOutsideTransactionError`) and a storage with row locks; they lock rows until the transaction ends and return them through the normal read pipeline. `lockWhere` refuses more than 1000 rows without `limit`; `claim` skips locked rows.
- Storage without a required helper throws `RestApiBulkWriteUnsupportedError`; invalid params throw `RestApiValidationError`.

## Implementation map

- Hook order in `query`/`get`: `checkPermissions`, `beforeData`, `beforeData{Query,Get}`, the storage read, `checkDataPermissions*` (get), `enrichRecord`, `enrichAttributes` per row, `finish`, `finish{Query,Get}`.
- `queryConstraint` (a symbol param) lets internal callers such as `getRelated` and write read-backs restrict a query to ids or a foreign key without exposing that to callers.
- `applyQueryFilters` runs the `knexQueryFiltering` hook, re-checking permissions for include, identifier and search-join subqueries.
