# Query projections

Some read-only attributes are best computed by the database (counts, joins, expressions) so they can be selected, sorted and filtered in SQL. Query projections let a resource declare such `queryFields` and keep clients from writing them.

## Sources

- Main: `plugins/core/rest-api-query-projections-plugin.js`
- `plugins/core/lib/querying-writing/query-field-helpers.js`
- `plugins/core/lib/querying-writing/compile-schemas.js`
- `plugins/core/lib/querying/query-field-sort-helpers.js`

## Public contract

- `QueryProjectionsPlugin` (name `query-projections`, depends on `rest-api`) takes no options.
- Resource option `queryFields`: field name to `{ type, select(ctx) (or project), sortable, hidden, normallyHidden }`. `schema:enrich` hands them to schema compilation, which stores them on `schemaInfo.queryFields`.
- Compilation rejects non-object definitions, names that clash with schema, computed, id or relationship names, a missing `type` or `select`, any `storage` key, and relationship declarations.
- At read time `select` receives `{ knex, db, context, scopeName, tableName, fieldName, schemaInfo, adapter, column(field), ref(field) }` and must return (or resolve to) a Knex raw, ref or query builder; an empty or unknown expression fails. Projections can be used in sparse fieldsets, filters (scalar only) and, when `sortable`, in sorts and cursors.
- Writes: `beforeSchemaValidate` (single writes) and `beforeProcessingPostMany`/`beforeProcessingPatchMany` (every row) delete any query-field attributes from input and log an advisory `Query projection input fields ignored` warning (operation, resource, phase, `fieldCount`, `fields`; never the values): one per single write, and one per many-row write naming each stripped field once, with `rows`, the number of rows that carried one. They never reject the write, nor does a failing logger.

## Implementation map

- `compileQueryFields` validates definitions; `buildQueryFieldRuntimes` turns requested projections into SQL plus bindings per query.
- `applyQueryFieldOrder` and `applySortDescriptorPredicate` handle ordering and cursor predicates on projected expressions.
