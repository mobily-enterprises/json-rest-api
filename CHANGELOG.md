# Changelog

## Unreleased

### Added

- `distinctValues({ field, after, limit, filters, transaction })` on every resource: the distinct
  non-null values of one stored field among the rows the caller may query, ascending, after a cursor,
  at most `limit` (within the query page limits), with `more` when another value follows. It is one
  statement whose every step reads the resource through the scoped builder (ownership, row policy and
  filters) and jumps along the field's index, so listing the actors of a long audit trail costs the
  values returned, not the history stored: a recursive query on PostgreSQL and SQLite, a loose index
  scan (GROUP BY the pinned owner and the field) on MySQL and MariaDB. Permissions are checked as a
  query. See the API reference and guide 34.
