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
- Writes: query fields are output-only. Write input naming one (single writes and every row of `postMany`, `patchMany`, `patchWhereIds`, `patchWhere`) is refused by the rest-api attribute validation (`validateResourceAttributesBeforeWrite` in `rest-api-plugin-methods/common.js`) with `FIELD_NOT_ALLOWED` at `data.attributes.<field>` and "'<field>' is computed by <resource> and cannot be written; leave it out", as computed-field input is: the schema does not take the field, and `fieldNotAllowedMessage` reads `schemaInfo.queryFields`. The plugin installs no write hook.

## Implementation map

- `compileQueryFields` validates definitions; `buildQueryFieldRuntimes` turns requested projections into SQL plus bindings per query.
- `applyQueryFieldOrder` and `applySortDescriptorPredicate` handle ordering and cursor predicates on projected expressions.
