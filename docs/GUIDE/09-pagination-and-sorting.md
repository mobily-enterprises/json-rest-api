---
title: "Pagination and sorting"
chapter: 9
chapter_label: "09"
---

# 09. Pagination and sorting

Pagination applies to the collection queried. A publisher query pages publishers;
a publisher's to-many `getRelated` call pages its related records. Including
children does not make the parent's page options paginate those children.

Insert these blocks into the [starting script](03-running-example.md)
on a fresh database, before the server starts.

## Define a stable ordering

```javascript
await api.addResource('countries', {
  queryDefaultLimit: 2,
  queryMaxLimit: 3,
  defaultSort: ['name'],
  schema: {
    name: { type: 'string', required: true, search: true },
    code: { type: 'string', required: true }
  }
})
await api.resources.countries.createKnexTable()
await api.resources.countries.postMany({
  data: [
    ['France', 'FR'], ['Germany', 'DE'], ['Austria', 'AT'],
    ['Italy', 'IT'], ['United Kingdom', 'GB']
  ].map(([name, code]) => ({ name, code }))
})
```

`queryDefaultLimit` and `queryMaxLimit`, on the resource or on `RestApiPlugin`,
are positive integers; any other value is refused when the resource is added or
the plugin installed, naming the option. A default above the maximum is refused
the same way, on `RestApiPlugin` against the built-in default (20) or maximum
(100) when only one of them is given.

The resource default sorts by name. A query may override it using
`queryParams.sort`, for example `['-name']` for descending order. An ID tie-breaker
provides stable ordering where the selected values are equal; unless the sort
names the ID, it takes the direction of the last sort key, so `['-name']` sorts
as `['-name', '-id']` and `['name']` as `['name', 'id']`. `defaultSort`
accepts a string or an array of strings; object-shaped defaults are rejected.

Values that may be NULL sort after every other value, in either direction. The
ID, and on table storage a `required` attribute that is not `nullable`, holds no
NULL and sorts without that placement, so an index ending with the sort columns
serves its pages in either direction on every database: an index on
`(authorId, id)` serves books filtered by author and sorted by `-id`, and one on
`(name, id)` serves `['name']` and `['-name']`, whose ID follows the name's
direction. A sort that names the ID against that direction, as `['-name', 'id']`,
sorts the matching rows. Other sort
values keep the placement: nullable attributes, attributes with a setter,
serializer or `nullOnEmpty`, relationship fields, query projections and AnyAPI
attributes (a field added later leaves existing records' slots empty).
PostgreSQL then reads only ascending sorts from a plain index; for a
descending sort of a nullable column, declare the index in that direction
with NULLs last and the ID following it, as
`CREATE INDEX books_rank_desc ON books (rank DESC NULLS LAST, id DESC)`,
which serves `['-rank']` and its `after` and `before` pages. MySQL and
MariaDB put NULLs last in a descending order themselves, so they read a
descending sort of such a column from a plain index, its `before` pages too;
an ascending one sorts the matching rows on MariaDB, and on MySQL when the
column is nullable.

## Default limits and numbered pages

```javascript
const defaultPage = await api.resources.countries.query({})
const numbered = await api.resources.countries.query({
  queryParams: { page: { number: 2, size: 2 } }
})
const emptyPage = await api.resources.countries.query({
  queryParams: { page: { number: 10, size: 2 } }
})
console.log('Default records:', defaultPage.data)
console.log('Second page:', numbered.data)
console.log('Numbered metadata:', numbered.meta.pagination)
console.log('Beyond the last page:', emptyPage.data)
```

Omitted page options, or `page: {}`, read the first cursor page at the
default size, so a collection longer than the cap is never silently cut:
`meta.pagination` carries `pageSize` and `hasMore` (with `cursor.next` when more
rows follow) and `links.next` leads to the next page, all without a count. Here,
the default result is Austria and France, with `hasMore: true`.
`page: { number: 2, size: 2 }` selects Germany and Italy. With pagination counts
enabled, metadata is:

```json
{ "page": 2, "pageSize": 2, "pageCount": 3, "total": 5, "hasMore": true }
```

Page 10 returns an empty array. `enablePaginationCounts: false` suppresses the
count query and count-derived metadata (`total`, `pageCount` and the `last`
link); do not assume every collection response contains totals. The page then
reads one extra row, so `hasMore` and the `next` link remain, and a numbered
page costs one statement. With counts, each numbered page request also counts
every row its filters and policies match, so its cost grows with the matching
rows, not with the page: for a large or often-paged collection, turn counts off
or use cursor pages. Every mode respects `queryMaxLimit`: a larger
`page[size]` is not refused but lowered to it (with `queryMaxLimit: 3`,
`page[size]=1000` reads 3 rows), and `meta.pagination.pageSize` and the
generated links carry the size used, so read the size from the response, not
from the request.

Server code that reads every row, for example an export or a nightly job, can
raise the cap for one call with `pageSizeLimit`, a parameter beside
`queryParams`: `query({ queryParams: { page: { size: 1000 } }, pageSizeLimit: 1000 })`
reads up to 1,000 rows a page, so each page's row policy and linkage checks run
once per 1,000 rows instead of once per `queryMaxLimit`. The transports never
pass it, so HTTP and Socket.IO page sizes stay capped by `queryMaxLimit`.

## Cursor pages

```javascript
const firstCursorPage = await api.resources.countries.query({
  queryParams: { sort: ['name'], page: { size: 2 } }
})
const nextCursor = firstCursorPage.meta.pagination.cursor.next
const secondCursorPage = await api.resources.countries.query({
  queryParams: { sort: ['name'], page: { size: 2, after: nextCursor } }
})
console.log('First cursor page:', firstCursorPage.data)
console.log('Second cursor page:', secondCursorPage.data)
```

`page: { size: 2 }` starts cursor pagination. It returns Austria and France;
the next page returns Germany and Italy. Cursor pages report `hasMore` and,
when available, an opaque next cursor under `meta.pagination.cursor.next`.
They do not count the collection. Treat cursors as opaque and keep the same sort,
filters and fields when continuing. Returned links preserve those options.

Use `after` or `before` with a returned cursor. Do not combine either boundary
with `number`, supply both boundaries, or use an empty cursor string. Omitted
page sizes use the resource default; explicitly keep the chosen size when
constructing the next call yourself.

Refused page parameters answer 422 naming the member at fault
(`queryParams.page.size`, over HTTP `"source": { "parameter": "page[size]" }`):
a size or number that is not a whole number of at least 1, a page member other
than `size`, `number`, `after` and `before` (an offset/limit client's
`page[offset]` is refused, not ignored), a cursor this API did not issue, and a
cursor made for another sort, whose detail says to request the first page again
with the new sort. Over HTTP an unknown page member is a query parameter the
API does not read, answered 400 at `page[<member>]` with the same detail. An
empty page after a cursor still carries a `first` link,
and a numbered page past the end links `prev` to the last page with rows.

## Sparse fields and ordering

```javascript
const sparse = await api.resources.countries.query({
  queryParams: {
    fields: { countries: 'code' },
    sort: ['name'],
    page: { size: 2 }
  }
})
const nextSparse = await api.resources.countries.query({
  queryParams: {
    fields: { countries: 'code' },
    sort: ['name'],
    page: { size: 2, after: sparse.meta.pagination.cursor.next }
  }
})
console.log('Sparse first page:', sparse.data)
console.log('Sparse second page:', nextSparse.data)
```

The first sparse page contains IDs and codes AT/FR; the second contains DE/IT.
The library retains the sort values needed internally without exposing omitted
fields in the response. Sparse output is not permission to sort by hidden fields.

Stored attributes, logical IDs and SQL query projections keep their own sort
meaning when a search filter with the same name points elsewhere. A distinct
sortable search alias can target a scalar stored field. Cursor values and
relationship include `orderBy` follow the same field-resolution rules.

A resource's `sortableFields` list the fields callers may sort by; `id` is
always sortable, listed or not, because every sort ends with it and server
reads such as `queryAll` and many-row `returning: 'full'` responses sort by it.

## Derived and structured values

Use [query projections](15-query-projections.md) when a derived SQL value
must participate in sorting and cursors. JavaScript computed fields run after
fetching and are not a replacement for SQL ordering.

Object and array fields do not define a generic whole-document order. They are
excluded from default sortable fields; explicitly making them sortable or using
them in a default sort rejects schema compilation. Project a scalar JSON value
when that is the intended ordering, and verify the SQL on your chosen backend.
Stored SQL values drive cursor comparison; getters format returned values.

## HTTP examples

```bash
curl --globoff 'http://localhost:3000/api/countries?page[number]=2&page[size]=2&sort=name'
curl --globoff 'http://localhost:3000/api/countries?page[size]=2&sort=name'
curl --globoff 'http://localhost:3000/api/countries?page[size]=2&sort=name&fields[countries]=code'
```

HTTP responses are JSON:API documents. Follow their returned links to continue
pagination, preserving filters, fields, sort and size. See the
[migration contract](33-migrating-to-v2.md#pagination-modes-and-counts) for removed
options and count behavior.
