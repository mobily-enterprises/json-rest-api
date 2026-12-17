# Changelog

## 3.6.0

### Added

- `moveAnyApiFieldSlot(knex, { tenant, resource, field, indexed })` (also `AnyapiRegistry#moveFieldSlot`):
  moves a stored AnyAPI field into a free indexed or plain slot, so its `indexed` setting can change.
  One transaction moves its values with one `UPDATE` over the resource's records, clears the old slot,
  and updates the field's configuration, the unique keys that read it and the stored declaration. It
  refuses, changing nothing, when no slot of that kind is free, when a value is too long for an
  indexed string slot, or for a relationship field; a field already in that kind is left alone. Run it
  from a migration before the servers that declare the new setting start. Proven on SQLite,
  PostgreSQL and MariaDB; MySQL is not proven yet.

### Changed

- The `indexed_change` refusal now names `moveAnyApiFieldSlot` as the fix.

## 3.5.0

### Added

- AnyAPI unique fields: `unique: true`, or `unique: { scope, ignoreCase, liveWhenNull }` to compare
  only among records sharing up to 3 other fields (such as the owner), case-folded (text only), or to
  free the value while another field (such as a put-away timestamp) is set. Empty strings and nulls
  never count; a resource has at most 5. Keys live in `any_records.unique_key_1..5` with unique
  indexes, filled by a trigger from the `any_unique_keys` mapping, so a server with an out-of-date
  definition still writes them. Making a populated field unique checks the stored records and fails,
  changing nothing, if two share a value. On MySQL and MariaDB, `postMany` with `onConflict` on such a
  resource is refused with `RestApiBulkWriteUnsupportedError`. Table storage keeps `unique: true` and
  refuses the object form. See guide 21. Unique keys are proven on SQLite, PostgreSQL and MariaDB;
  MySQL is not proven yet (no MySQL server in the test environment).
- `RestApiUniqueViolationError` (`REST_API_UNIQUE_VIOLATION`, subtype `conflict`, details
  `{ resourceType, resourceId, field, value }`), thrown by AnyAPI writes that clash with a unique field
  (wrapped in `RestApiWriteError`, which copies its `code`, `subtype` and `details`) and never
  retried. HTTP connectors answer 409 with title `Already Used` and `source.pointer` at the field.

### Changed

- AnyAPI indexed slots now default to 20 string, 10 number and 5 date (were 5, 3 and 2).
- Breaking for AnyAPI: adding or dropping `indexed` on a stored field is refused at registration with
  a `RestApiValidationError` (rule `indexed_change`) instead of keeping the old slot with a warning.
  Copy the field into a new one with `migrateField` instead.
- Breaking for AnyAPI: `unique: true`, which AnyAPI storage used to accept and ignore, is now
  enforced, `belongsTo` fields included (a one-to-one link). A resource whose live records already
  share a value refuses to register with `RestApiUniqueViolationError` naming it; clear the
  duplicates first. More than 5 unique fields, or `unique` on a JSON, boolean, polymorphic, computed or
  virtual field, is refused.
- Existing AnyAPI tables gain the new indexed slot columns and indexes, the unique key columns and
  indexes, the `any_unique_keys` table and its triggers on the next `ensureAnyApiSchema`. With binary
  logging, MySQL may need `log_bin_trust_function_creators` or the `TRIGGER` privilege to create them.

## 3.4.0

### Added

- `distinctValues({ field, after, limit, filters, transaction })` on every resource: the distinct
  non-null values of one stored field among the rows the caller may query, ascending, after a cursor,
  at most `limit` (within the query page limits), with `more` when another value follows. It is one
  statement whose every step reads the resource through the scoped builder (ownership, row policy and
  filters) and jumps along the field's index, so listing the actors of a long audit trail costs the
  values returned, not the history stored: a recursive query on PostgreSQL and SQLite, a loose index
  scan (GROUP BY the pinned owner and the field) on MySQL and MariaDB. Permissions are checked as a
  query. See the API reference and guide 34.
