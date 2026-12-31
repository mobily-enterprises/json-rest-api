---
title: "Has-many relationships"
chapter: 6
chapter_label: "06"
---

# 06. Has-many relationships

A publisher has many authors; each author belongs to one publisher. The
`hasMany` declaration points to the logical foreign-key field on the child.
It does not store an array of IDs in the publisher's table.

Insert these blocks in order into the [starting script](03-running-example.md)
on a fresh database, before the HTTP server starts.

## Define and populate the resources

```javascript
await api.addResource('publishers', {
  schema: { name: { type: 'string', required: true, indexed: true } },
  relationships: {
    authors: { type: 'hasMany', target: 'authors', foreignKey: 'publisher_id' }
  },
  searchSchema: {
    authorSurname: { type: 'string', actualField: 'authors.surname', filterOperator: 'startsWith' }
  }
})
await api.addResource('authors', {
  schema: {
    name: { type: 'string', required: true },
    surname: { type: 'string', required: true, indexed: true },
    publisher_id: { type: 'id', belongsTo: 'publishers', as: 'publisher', nullable: true }
  },
  searchSchema: {
    publisherName: { type: 'string', actualField: 'publishers.name', filterOperator: 'contains' }
  }
})
await api.resources.publishers.createKnexTable()
await api.resources.authors.createKnexTable()

const frenchPublisher = await api.resources.publishers.post({
  data: { name: 'French Books Inc.' }
})
const germanPublisher = await api.resources.publishers.post({
  data: { name: 'German Press GmbH' }
})
const emptyPublisher = await api.resources.publishers.post({
  data: { name: 'Global Publishing' }
})
const victor = await api.resources.authors.post({
  data: { name: 'Victor', surname: 'Hugo', publisher: frenchPublisher.id }
})
const emile = await api.resources.authors.post({
  data: { name: 'Émile', surname: 'Zola', publisher: frenchPublisher.id }
})
await api.resources.authors.post({
  data: { name: 'Johann', surname: 'Goethe', publisher: germanPublisher.id }
})
const unassigned = await api.resources.authors.post({
  data: { name: 'Unknown', surname: 'Author', publisher: null }
})
```

Link children through the public `publisher` alias in `data`, not the
foreign-key field name. Declaring the inverse `belongsTo` also gives authors
a public relationship representation. Cross-table filter targets explicitly
declare `indexed: true`, which on table storage creates their index;
`createKnexTable()` also indexes `authors.publisher_id`, which the `authors`
include and linkage read by. The `contains` filters here still read every row
of the joined table: an index serves equality matches, and prefix matches
where it serves `LIKE` (see
[indexes the library's reads need](21-schema-and-migrations.md#indexes-the-librarys-reads-need)),
not a substring match.

### On AnyAPI storage

AnyAPI links a `belongsTo` field to the type it names, so the `foreignKey` of
a `hasMany` or `hasOne` must be a field of the target that belongs to the
resource declaring the relationship (`authors.publisher_id` belongs to
`publishers` above). A `foreignKey` that belongs to another type would never
find a child, so AnyAPI refuses it when either resource is added, whichever
comes second, with a `RestApiValidationError` (rule
`reverse_relationship_key`) naming the relationship, the field and the type it
belongs to. Table storage matches the stored id and accepts it.

## Read linkage and include child records

```javascript
const identifiers = await api.resources.publishers.get({ id: frenchPublisher.id })
const embedded = await api.resources.publishers.get({
  id: frenchPublisher.id,
  queryParams: { include: ['authors'] }
})
const document = await api.resources.publishers.get({
  id: frenchPublisher.id,
  format: 'jsonapi',
  queryParams: { include: ['authors'] }
})
const empty = await api.resources.publishers.get({ id: emptyPublisher.id })
console.log('Author identifiers:', identifiers.authors)
console.log('Included authors:', embedded.authors)
console.log('JSON:API document:', document)
console.log('Empty relationship:', empty.authors)
```

Without includes, plain `authors` contains `{ id }` objects for Victor and Émile.
With includes it contains their selected attributes too. JSON:API retains
identifier linkage in `data.relationships.authors.data` and puts full child
records in `included`. An empty to-many relationship is an empty array.

Without an include, each to-many relationship lists at most its include limit
of identifiers per parent: `include.limit` when the relationship sets one,
otherwise the target's `queryDefaultLimit` (20 by default) capped by its
`queryMaxLimit` and 1,000; `limit: null` or `false` lists every child. The
listed children come first by id. All parents' identifiers are read in one
query per relationship. On a database with window functions it reads one row
more per parent than it lists, so its cost follows the page and the limit
rather than the stored children. Without them (older SQLite, MySQL 5.7, MariaDB
before 10.2; `api.knex.capabilities.windowFunctions` is `false`) that query
reads every child of the page's parents and then cuts each list, so its cost
grows with the stored children whatever the limit. There, a read that does not
need the list asks for sparse fields that leave the relationship out
(`queryParams: { fields: { publishers: 'name' } }`), which reads none of it. A
list that was cut says so. In JSON:API the relationship object carries
`meta: { hasMore: true, limit }` and `links` (`related` pages the children,
`self` is the relationship endpoint):

```json
"authors": {
  "data": [{ "type": "authors", "id": "1" }, { "type": "authors", "id": "2" }],
  "meta": { "hasMore": true, "limit": 2 },
  "links": { "self": "/api/publishers/1/relationships/authors", "related": "/api/publishers/1/authors" }
}
```

A plain record lists the same identifiers and names each cut relationship in
`_relationshipMeta`, for example `_relationshipMeta: { authors: { hasMore: true, limit: 2 } }`;
the key is absent when every list is whole. An included relationship follows the
same rule on a database with window functions: up to its include limit per
parent, and a cut list carries the same `meta` (plain: `_relationshipMeta`).
Without them one limit covers every parent's included children together, and
once it cut the set every parent's list is marked (see
[window includes](34-scoped-reads-and-locks.md#window-includes)). `getRelationship` (the relationship
endpoint) always returns every identifier, and `getRelated` pages the children.
So a to-many `getRelationship` costs one statement per 1,000 identifiers and
puts the whole list in one response body: for a relationship that can hold
many thousands of members, page it with `getRelated` instead.

## Page related records and select fields

```javascript
const firstAuthorPage = await api.resources.publishers.getRelated({
  id: frenchPublisher.id,
  relationshipName: 'authors',
  queryParams: { sort: ['surname'], page: { number: 1, size: 1 } }
})
const sparse = await api.resources.publishers.get({
  id: frenchPublisher.id,
  queryParams: {
    include: ['authors'],
    fields: { publishers: 'name,authors', authors: 'surname' }
  }
})
console.log('First related page:', firstAuthorPage)
console.log('Sparse authors:', sparse.authors)
```

The first related page contains Hugo and has `meta.pagination.total === 2`.
`getRelated` returns a collection for a to-many relationship. Its page options
apply to children; page options on a publisher query apply to publishers.
The sparse include keeps author IDs and surnames and omits their names. Keep
`authors` in the parent fieldset when you need its linkage in the response.

## Filter in either direction

```javascript
const matchingPublishers = await api.resources.publishers.query({
  queryParams: { filters: { authorSurname: 'Hu' } }
})
const matchingAuthors = await api.resources.authors.query({
  queryParams: { filters: { publisherName: 'German' } }
})
console.log('Publishers with a matching author:', matchingPublishers.data)
console.log('Authors with a matching publisher:', matchingAuthors.data)
```

These return French Books Inc. and Johann respectively. The server's search
schema declares allowed paths and operators. Filtering parents by matching
children does not itself request an include or restrict an included collection
to only those matching children. A filter through a `hasMany` (or a
many-to-many) reads the matching children in one subquery,
`publishers.id IN (SELECT ...)`, so each parent appears once and the read
needs no `DISTINCT` over its columns; a `oneOf` that names a parent field and
a child field still matches a parent that has no children. The subquery reads
only the parents the caller sees, scoped by autofilter and row policy as the
read is, so a resource's query filters run for it too.

## Change membership

```javascript
await api.resources.publishers.postRelationship({
  id: frenchPublisher.id,
  relationshipName: 'authors',
  relationshipData: [{ type: 'authors', id: unassigned.id }]
})
await api.resources.publishers.deleteRelationship({
  id: frenchPublisher.id,
  relationshipName: 'authors',
  relationshipData: [{ type: 'authors', id: victor.id }]
})
await api.resources.publishers.patch({
  id: frenchPublisher.id,
  data: { authors: [emile.id] },
  returning: 'none'
})
const finalLinkage = await api.resources.publishers.getRelationship({
  id: frenchPublisher.id, relationshipName: 'authors'
})
const detachedVictor = await api.resources.authors.get({ id: victor.id })
console.log('Final members:', finalLinkage.data)
console.log('Detached author still exists:', detachedVictor.name)
```

POST relationship adds an existing child, DELETE relationship removes specified
membership, and the parent PATCH replaces the collection with the supplied IDs.
The final member is Émile. Removing membership does not delete the author:
Victor remains, with no publisher. Detaching children requires their relationship
to allow null; required relationships cannot be cleared this way. Relationship
writes use `relationshipData` and return undefined. Resource writes put their
record, including any relationships, under `data`.

## HTTP examples

After the full example above, the French publisher has only Émile:

```bash
curl --globoff 'http://localhost:3000/api/publishers/1?include=authors'
curl --globoff 'http://localhost:3000/api/publishers/1/authors?page[number]=1&page[size]=10'
curl 'http://localhost:3000/api/publishers/1/relationships/authors'
```

The related endpoint returns author resources; the relationship endpoint returns
linkage. Generated HTTP routes use JSON:API documents. Use IDs from your server
when working with a persistent database.
