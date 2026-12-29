# Record labels

Generic clients (pickers, admin lists, relationship displays) need a human-readable name for any record without per-resource configuration. The label plugin adds a computed `label` attribute to every resource that does not define one.

## Sources

- Main: `plugins/core/rest-api-label-plugin.js`
- `plugins/core/lib/querying-writing/field-utils.js`

## Public contract

- `LabelPlugin` (name `rest-api-label`, depends on `rest-api`). Options: `preferNameFields` (default `['name', 'title']`) and `disable` (default false); another name, a `preferNameFields` that is not an array of field names or a non-boolean `disable` is refused at install with `RestApiValidationError`. Installing it once resources exist throws, naming them: their schemas are already compiled, so they would get no label.
- On `computedSchema:enrich` it adds a computed string field `label` unless the resource already declares `label` in its schema or computed fields, or `disable` is set.
- Candidate source fields, in order: the first public field targeted by a `globalSearch` search-schema entry, then preferred name fields that are public strings, then the first public string field. Public excludes the id, foreign-key fields, `hidden`, `normallyHidden` and `virtual` fields.
- The candidates are declared as the computed field's `dependencies`, so they are loaded even when not requested. The value is the first non-null candidate as a string, falling back to the record id (or an empty string).
