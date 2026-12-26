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

- Permission first: every read asks `checkPermissions` with `stage: 'request'` before it checks its id, relationship name, filters, sort, page, includes, sparse fields or options and before it reads a row (method `query` for `query`, `queryAll`, `aggregate`, `distinctValues`, `scopedQuery`, `lockByIds`, `lockWhere` and `claim`; `get` for `get`), so a refused caller gets the refusal and no validation error or `not_found`. The checks below then run with stage `'record'`. Other resource types a sparse fieldset or include path names are asked too (`checkNamedTypePermissions` in `common.js`: method `query`, stage `request`, before any name is looked up in them, once per type per request, the reads a method makes for the same request taking the asked types through `params[askedNamedTypes]`; nothing is read), by `query`, `get`, `getRelated`, `queryAll`, the lock reads and a many-row write's full read-back.
- `query({ queryParams, format, transaction, pageSizeLimit }, context)`: `queryParams` holds `include` (see `includes.md`), `fields` (sparse fieldsets per type), `filters` (validated against the search schema), `sort` (restricted to `sortableFields`, and always `id`, when the resource declares a non-empty list; otherwise `id`, every visible, non-virtual, non-computed stored field and visible relationship search aliases; in both cases plus query fields marked `sortable`, and never hidden, `object`, `array` or `blob` fields; `defaultSort` when empty) and `page`. Page size defaults to `queryDefaultLimit` and is capped by `queryMaxLimit`; `pageSizeLimit` is a server-side cap; a numbered page whose offset passes `Number.MAX_SAFE_INTEGER` is refused before any query (`Page number is too large`, field `page.number`). Returns `{ data, included?, meta, links }` for `format: 'jsonapi'` or the plain form; the format defaults to the resource's.
- `get({ id, queryParams: { include, fields }, format, transaction }, context)`: for a caller the request stage allows, a missing or invisible row throws `RestApiResourceError` subtype `not_found`. It reads once unless `checkPermissions`, `checkDataPermissions`, `checkDataPermissionsGet`, `beforeData` or `beforeDataGet` hooks exist; otherwise it reads a minimal record for `checkPermissions` first.
- `getRelated({ id, relationshipName, queryParams })` returns the related resource or collection through the target's own `get`/`query`, so the target's permissions apply. `getRelationship({ id, relationshipName })` always returns JSON:API linkage `{ links, data }`, untruncated by include limits, and reads or permission-checks no other relationship. An unknown relationship throws subtype `relationship_not_found`. Both run `checkPermissions` and `checkPermissions{GetRelated,GetRelationship}` directly on their own context (no `originalContext`, no `minimalRecord`, no `stage`) before they check the id or the relationship name and before the parent is read: `context.id` is the normalized id, or `undefined` for a malformed one, and `relationshipName` is as the caller sent it.
- Without an include, primary records carry linkage for every relationship in both storage modes: belongsTo from the foreign key, `hasMany`/`manyToMany` as identifier lists of at most the relationship's include limit per parent, first by id (a cut list has `meta: { hasMore: true, limit }` and `links`; plain records name it in `_relationshipMeta`; see `includes.md`), and `hasOne` as one identifier or `null` (when several match, the one whose target id sorts last; see `includes.md`).
- Plain output (`format: 'plain'`) embeds a linked record only along a requested include path, to that path's depth; every other link is `{ id }` (with `_type` when polymorphic), as JSON:API linkage is.
- Included resources carry their to-one belongsTo and polymorphic linkage; their reverse relationships appear only when an include path loads them, never as an empty placeholder.
- `aggregate({ queryParams: { filters }, groupBy, measures, lockMode, transaction })` returns plain rows, paged when grouped; permissions are checked as `query`. A belongs-to or polymorphic link to a record the caller cannot see reads as `null` in `groupBy`, measures and measure `where` conditions; measure and bucket `as` names `__proto__`, `constructor` and `prototype` are refused, and so is a page whose offset passes `Number.MAX_SAFE_INTEGER`. `sum` and `avg` also take a product of numeric fields, `{ multiply: [field, field, ...] }`, computed in the same statement. `lockMode` needs a transaction and no `groupBy`.
- `queryAll({ queryParams, pageSize, rowLimit, format, transaction })` reads every matching row in cursor pages (default 1000, sorted by `id` unless given); exceeding `rowLimit` throws `RestApiRowLimitError`; `queryParams.page` is refused.
- `scopedQuery({ transaction, alias, purpose, filters, columns })` resolves to `{ query }`: a read-only Knex builder over a derived table already restricted by ownership, row policy and filters, so added conditions cannot widen it. `purpose` is `report` (default), `bulk-write`, `lock` or `claim`; blobs are never selected. Writes, locks, set operations, CTEs and `from` changes throw `RestApiScopedQueryReadOnlyError`.
- `distinctValues({ field, after, limit, filters })` returns `{ values, more }` for one stored scalar field, paged by `after`.
- `lockByIds({ ids, missing, lockMode, queryParams: { fields } })`, `lockWhere({ filters, sort, limit, after, lockMode })` and `claim({ filters, sort, limit, lockMode })` require an active transaction (else `RestApiLockOutsideTransactionError`) and a storage with row locks; they lock rows until the transaction ends and return them through the normal read pipeline. `lockWhere` refuses more than 1000 rows without `limit`; `claim` skips locked rows.
- Storage without a required helper throws `RestApiBulkWriteUnsupportedError`; invalid params throw `RestApiValidationError`.

## Implementation map

- Hook order in `query`/`get`: `checkPermissions` (stage `request`), request validation, `checkPermissions` (stage `record`; for `get` with the minimal record), `beforeData`, `beforeData{Query,Get}`, the storage read, `checkDataPermissions*` (get), `enrichRecord`, `enrichAttributes` per row, `enrichRecordWithRelationships` (get only), `finish`, `finish{Query,Get}`. Hidden to-one linkage (`filterToOneResponseLinkage`) is nulled after the finish hooks, so they still see links the response then removes.
- `queryConstraint` (a symbol param) lets internal callers such as `getRelated` and write read-backs restrict a query to ids or a foreign key without exposing that to callers. `linkageOf` (a symbol param of `get`) names the one relationship whose default linkage `getRelationship` needs; both storages skip the others.
- Each include loader collects its targets and loads their nested includes once, so statement counts follow the include tree, not the page size.
- `applyQueryFilters` runs the `knexQueryFiltering` hook, re-checking permissions for include, identifier and search-join subqueries.
