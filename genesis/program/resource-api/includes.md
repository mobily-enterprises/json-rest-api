# Includes and default relationship linkage

A read often needs related records, or at least their identifiers, in the same answer. This boundary loads the records named by `include` and the identifiers of to-many relationships that were not included, in a fixed number of statements per relationship, through each target resource's own permissions and row filters.

## Sources

- Main: `plugins/core/lib/querying/knex-relationship-includes.js`
- `plugins/core/lib/querying/knex-process-includes.js`
- `plugins/core/lib/querying/include-query-helpers.js`
- `plugins/core/lib/querying/include-to-one.js`
- `plugins/core/lib/querying/include-to-many.js`
- `plugins/core/lib/querying/knex-window-queries.js`
- `plugins/core/lib/querying/relationship-identifiers.js`
- `plugins/core/rest-api-plugin-hooks/validate-include-configurations.js`

## Public contract

- `queryParams.include` (on `query`, `get`, `getRelated` and full write read-backs) is an array of dot paths of relationship names: belongs-to `as` names, `hasOne`, `hasMany`, `manyToMany` and polymorphic relationships. A path that names no relationship on any candidate type throws `RestApiIncludeError`; a path with more segments than `includeDepthLimit` (API option, overridable per resource; default 3) is refused as invalid input (`MAX_INCLUDE_DEPTH`).
- Included resources appear once each in `included` (keyed by type and id), with sparse fieldsets and computed fields applied per type; the primary record's linkage for an included relationship lists the loaded targets. An included resource carries linkage for its belongs-to fields and for relationships the include path names below it; other to-many and `hasOne` relationships of an included resource are omitted, not shown as empty.
- Each relationship at each level is read in one statement for all parents of that level, and nested paths recurse once with every loaded target (a many-to-many include with the standard strategy also reads its parent/child pairs, in pages of 100, to attribute targets to parents). Targets are read through the target resource's filters with purpose `include`: its `checkPermissions` runs as `query` (a refusal fails the whole read) and its `knexQueryFiltering` hooks (row policy, autofilter) drop hidden targets from `included` and from linkage. A target type no registered scope can filter is refused (`RestApiResourceError` subtype `related_type_not_found`), never read unfiltered.
- To-many include limits come from the relationship's `include: { limit, orderBy, strategy }`. Registration refuses a `limit` that is not a non-negative integer, `null` or `false`, or that exceeds the declaring resource's `queryMaxLimit`, and an `orderBy` that is not an array. At read time a configured `include.limit` is used as given; without one the limit is the target's `queryDefaultLimit` (default 20), capped by the target's `queryMaxLimit` (default 100) and by 1,000; `null` or `false` means unlimited and `0` loads no targets. Rows are ordered by `include.orderBy`, else the target's `defaultSort`, else `id`, with `id` added as the final tie-breaker.
- `strategy: 'standard'` (default) applies the limit once to the whole level, across all parents together; `strategy: 'window'` applies it per parent with `ROW_NUMBER() OVER (PARTITION BY parent)`, and throws `RestApiResourceError` subtype `unsupported_operation` on a database without window functions. Both storages share this limit logic.
- `hasOne` includes take no limit; when several children match one parent, the rows are read in target id order and the last wins: the highest number for a numeric id column, while AnyAPI storage orders its text ids as text (`'9'` after `'10'`). Table storage logs a warning; AnyAPI storage does not.
- Default linkage: for every `hasMany`, `hasOne` and `manyToMany` relationship that is not included and not excluded by the resource's sparse fieldset, a primary read loads the related identifiers in one statement per relationship for the whole page, through the target's filters with purpose `relationship-identifiers`. To-many linkage lists at most the include limit per parent (`includeLimitFor`: the same limit an include would use, whatever the strategy; `null`/`false` unbounded), first by the target's id: the statement keeps `limit + 1` rows per parent with `ROW_NUMBER() OVER (PARTITION BY parent ORDER BY id)` (`limitRowsPerParent`), or, without window functions, reads every row in id order. A list longer than the limit is cut to it (`cappedLinkage`) and its relationship object gets `meta: { hasMore: true, limit }` and `links: { self, related }`; the plain format copies that meta to the record's `_relationshipMeta[<relationship>]`. `hasOne` linkage reads every match in target id order and links the last, as a `hasOne` include does. `getRelationship` (`linkageOf`) reads to-many linkage untruncated.
- Relationship `links` (`self`, `related`) percent-encode the record id.
- In plain output a linked record is expanded only along a requested include path (see `reads.md`).
- AnyAPI storage serves the same contract through the `anyapi` subsystem's canonical relationship reader (`genesis/program/anyapi/registry.md`).

## Implementation map

- `processIncludes` in `knex-process-includes.js` is the storage helpers' entry point; `buildIncludedResources` and the recursive `processIncludes` in `knex-relationship-includes.js` dispatch each include name to `loadBelongsTo`, `loadHasOne`, `loadPolymorphicBelongsTo` (`include-to-one.js`) or `loadHasMany`, `loadReversePolymorphic` (`include-to-many.js`), and skip a record already processed at the same path, which stops cycles.
- `prepareCollectionInclude` applies field selection, the target's filters (`applyScopeFiltersToIncludeQuery`) and then `applyIncludeQueryConfig` (`knex-window-queries.js`), so limits count only visible rows.
- `loadRelationshipIdentifiers` (`relationship-identifiers.js`) is called by the ordinary and many-row data helpers after the primary rows are read and before includes are loaded.
