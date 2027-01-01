---
title: "File uploads"
chapter: 26
chapter_label: "26"
---

# 26. File uploads

`FileHandlingPlugin` connects declared file fields to storage adapters. The
Express connector supports real Busboy 1.x and Formidable 3.x multipart parsers.
It takes a multipart body only on a POST, PUT or PATCH of a resource that declares
file fields; any other write of the API (a resource without file fields, a
relationship, a bulk route) answers multipart with 415, as Fastify does everywhere: Fastify
currently accepts JSON resource documents and rejects multipart with 415. On a
route of a resource that has file fields the 415 says where its files go: `this
route takes no file uploads; upload through POST /api/documents or PUT/PATCH
/api/documents/{id}`.

File attributes contain the storage adapter's URL or handle as a string.
Ordinary file columns currently use binary SQL storage; their UTF-8 bytes are
decoded before returning the public value. Canonical file slots store text.
Invalid UTF-8 fails with a normalization error instead of silently corrupting
the handle. A custom getter owns decoding its database representation; the
response still follows the file-handle contract. Blob attributes retain their
separate binary representation. This correction requires no schema migration.

## Quick Start

Install the chosen optional parser along with the connector and storage driver:

```sh
npm install json-rest-api express knex better-sqlite3 busboy
```

The following example uses an in-memory database and a local upload directory:

```js
import { JsonRestApi } from 'json-rest-api'
import express from 'express'
import knex from 'knex'
import { RestApiPlugin, RestApiKnexPlugin, FileHandlingPlugin, ExpressPlugin, LocalStorage } from 'json-rest-api'

const app = express()
const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
const storage = new LocalStorage({ directory: './uploads', fileBaseUrl: '/uploads' })
const api = new JsonRestApi({ name: 'uploads' })

await api.use(RestApiPlugin, { format: 'plain', returning: 'full' })
await api.use(RestApiKnexPlugin, { knex: db })
await api.use(FileHandlingPlugin)
await api.use(ExpressPlugin, {
  mountPath: '/api',
  fileParser: 'busboy',
  fileParserOptions: { limits: { fileSize: 10 * 1024 * 1024, files: 2 } }
})
await api.addResource('images', {
  schema: {
    id: { type: 'id' },
    title: { type: 'string', required: true },
    image: { type: 'file', storage, accepts: ['image/png'], maxSize: '10mb', required: true }
  }
})
await api.resources.images.createKnexTable()

// Serve uploads as downloads: the browser saves them and never renders or sniffs them.
app.use('/uploads', express.static('./uploads', {
  setHeaders: res => {
    res.setHeader('Content-Disposition', 'attachment')
    res.setHeader('X-Content-Type-Options', 'nosniff')
  }
}))
api.http.express.mount(app)
const server = app.listen(3000)
```

Install `FileHandlingPlugin` before `ExpressPlugin`, then declare resources.
The reverse order is refused when `FileHandlingPlugin` installs, as is
`enableFileUploads: true` without file handling. An unavailable parser or
invalid detector factory fails setup; it no longer silently disables uploads. Close the HTTP server and destroy `db` during your
application's shutdown.

An uploaded file holds whatever the uploader sent. Served inline from the API's
own origin, an HTML or SVG file would run its script there, with that origin's
cookies. The example therefore serves stored files with
`Content-Disposition: attachment`, so a browser downloads them instead of
displaying them, and `X-Content-Type-Options: nosniff`, so it does not guess a
type from the bytes. To show uploaded images inline, serve them from a separate
origin (another host name) that holds no session.

```sh
curl -H 'Accept: application/vnd.api+json' \
  -F 'title=Example' -F 'image=@photo.png;type=image/png' \
  http://localhost:3000/api/images
```

Multipart field names match resource attribute and file-field names. Express
builds the resource envelope using the route's type. The response is a full
JSON:API document containing the stored file URL, regardless of programmatic
plain/JSON:API defaults.

## Schema Configuration

| File field option | Meaning |
| --- | --- |
| `type: 'file'` | Store the resulting URL in this attribute |
| `storage` | Adapter implementing `upload(file)`; `delete(url)` enables rollback cleanup; `acceptsStream: true` hands it a stream (see [Storage Adapters](#storage-adapters)). An `upload` or `delete` that is not a function throws when the resource is added. A field with no storage, or storage without `upload`, holds URLs written as JSON and refuses an upload with 422 |
| `accepts` | Match the MIME type the client claims for the part; exact types, `image/*` (never SVG: list `image/svg+xml` to take it), or `['*']` |
| `maxSize` | Inclusive maximum in bytes, or a string such as `'10mb'` or `'1.5gb'`; a value that does not parse throws when the resource is added |
| `required` | Ordinary resource schema requirement for creation/replacement; PATCH may omit it |

`maxLength`, `minLength` and `pattern` are string-field rules that a file field
would never enforce, so declaring one on a file field throws when the resource is
added. Rules such as `enum`, `length` or a `validator` apply to the stored URL.

Before a multipart write is parsed, the resource's `checkPermissions` hooks run
with `stage: 'request'`; a refused caller's files are not parsed, checked or
stored, and the refusal says nothing about the file fields.
Schema size and MIME checks run after parsing. The file is stored only after
attribute validation and the record-stage `checkPermissions` check have passed,
in the plugin's `beforeDataCall` hook, so a write refused at any stage stores
nothing. Until then the file attribute holds a pending-file marker, the string
`pending-file:` followed by a random UUID: `beforeSchemaValidate`,
`afterSchemaValidate`, the record-stage `checkPermissions` hook (in
`originalContext.inputRecord`, and on POST in `minimalRecord`) and `beforeDataCall` hooks
registered before the plugin see the marker, not a URL. From
`beforeDataCallPost`, `beforeDataCallPut` and `beforeDataCallPatch` on, and in
setters, storage and the response, the attribute holds the stored URL. A hook
that replaces the marker decides the value, and that file is not stored.
Schema validation skips the file field's own rules (such as `enum` or `length`)
while the field holds its marker and applies them to the stored URL right after
the upload: a URL they refuse fails the write with the usual 422 validation
error, and the rollback deletes the file. Any other value, a string the client
sends included, is validated as usual. The
parsed files' `cleanup()` runs after the upload, or when the write's
transaction completes without it.
Parser limits bound the data accepted during parsing. A numeric `maxSize` of
zero permits only an empty file.

Each refusal of a file points at its field, as `source.pointer`
`/data/attributes/<field>`, with a violation `rule` for JavaScript callers:
`file_type` (`Expected image/png, got text/plain`, or `got no type` for a part
without one), `file_size` (`Maximum size is 8 bytes, got 9 bytes`; from 1 KiB
on, a size also reads in units, `Maximum size is 1.0KB (1024 bytes), got 2.0KB
(2048 bytes)`), `FIELD_NOT_ALLOWED` for a file sent to a field that is no file
field, and `file_upload` for one sent to a file field without upload storage.
A storage adapter that refuses a file by throwing a `RestApiValidationError`,
as `LocalStorage` does for an extension outside `allowedExtensions`, gets the
same 422 at the same pointer.

The MIME check is not a content check. It compares the type the client sent
with the part, which the client chooses: a part claiming `image/png` can hold
any bytes, HTML included. An SVG file can carry script, so a wildcard such as
`image/*` refuses `image/svg+xml` (rule `file_type`, "Expected image/*, got
image/svg+xml: an SVG is accepted only by a field that lists image/svg+xml");
a field that takes SVG lists it (`['image/*', 'image/svg+xml']`), or accepts
everything with `['*']`. List exact types (`['image/png', 'image/jpeg']`) when
the rest matters too, and check the bytes yourself where the content must be
what it claims.

Resource POST, PUT and PATCH support multipart. PUT takes its identity from the
URL, just like a regular resource call. PATCH may update only text fields while
preserving the stored URL of an omitted file. Manage relationships through the
normal resource/relationship methods; multipart fields carry attributes/files.

Repeated text fields become arrays. `tags[]` entries are grouped under `tags`;
indexed bracket suffixes also append in arrival order. Text remains text until
the resource schema applies its normal validation/coercion. Unknown attributes
and unknown uploaded file fields are rejected. One uploaded file per file field
is supported; repeating a file field produces 400 instead of keeping the first
or last file. Distinct declared file fields can be uploaded together.

## Protocol Configuration

`fileParser` accepts `'busboy'`, `'formidable'`, or a factory returning a detector
with `name`, `detect(params)` and `parse(params)`. The factory receives
`fileParserOptions`. `enableFileUploads: false` disables the connector's multipart
handling. Express's `requestSizeLimit` controls JSON parsing; use parser options
for multipart limits.

### Busboy

```js
await api.use(ExpressPlugin, {
  mountPath: '/api',
  fileParser: 'busboy',
  fileParserOptions: {
    limits: { fileSize: 1024 * 1024, files: 2, fields: 10, fieldSize: 64 * 1024, parts: 12 }
  }
})
```

The detector uses the current Busboy factory and file-info event API. A file
whose field's storage takes streams is written to a temporary file of its own,
in a private directory beneath `uploadDir` (default: the operating system's
temp directory), and handed to the adapter from there; other files are
buffered in memory. `uploadDir` is the detector's own option; the rest go to
Busboy. Limits are inclusive: a file of exactly `fileSize` bytes is
accepted; one extra byte is rejected. Truncated fields and parts/files/fields
limit events reject the whole request.

Both parsers refuse in the same words, naming the limit: `File 'attachment' is
larger than the 10485760-byte upload limit` and `Text field 'title' is longer
than the 65536-byte limit` (both with `source.pointer`
`/data/attributes/<part>`), `A multipart request may carry at most 100 text
fields` (or files, or parts; with no pointer), `Malformed multipart body: it is
cut short or not valid multipart/form-data`, and `Invalid multipart
Content-Type: multipart/form-data needs a boundary parameter`. A repeated file
field points at its field. After a refusal the parser reads at most 64 KiB more
of the body, so a client that sends a little more still reads the refusal; a
client that keeps sending gets the refusal with `Connection: close` (when it is
still unsent) and the connection closes once it is sent. A file over the
parser's per-file limit is refused as soon as it passes it, by Formidable too.
A write refused before its body is parsed (a caller without write permission,
a 415) reads at most 64 KiB of the body in the same way, with `Connection:
close` at once when the declared length is larger. Both also tell a file from a text field alike, as
Busboy does: a part with a file name, or of type `application/octet-stream`, is a
file; its type is the lower-case media type without parameters, `text/plain`
when the part names none (RFC 7578), and a file part without a file name has
the name `''`. A file part with neither a file name nor any bytes is what a
browser sends for a file input left empty: both parsers leave it out, so a form
submitted without choosing a file keeps the stored file (PATCH) or sets none
(POST). See [Busboy's API](https://github.com/mscdex/busboy#api)
for parser options.

### Formidable

```sh
npm install formidable
```

```js
await api.use(ExpressPlugin, {
  mountPath: '/api',
  fileParser: 'formidable',
  fileParserOptions: {
    uploadDir: './upload-temp',
    maxFileSize: 1024 * 1024,
    maxTotalFileSize: 2 * 1024 * 1024,
    maxFiles: 2,
    maxFields: 10,
    maxFieldsSize: 64 * 1024
  }
})
```

Each request gets a private directory beneath `uploadDir`, which defaults to
the operating system's temp directory. A file whose field's storage takes
streams stays there and is handed to the adapter from there; the directory then
goes with the parsed files' `cleanup()`, after the upload or when the write ends
without it. Other completed files are read into buffers, and when no file stays
the request directory is removed before parsing returns. On error or
cancellation it is always removed before parsing returns. Other requests and
unrelated files in the parent directory are preserved. See
[Formidable's options](https://github.com/node-formidable/formidable#options).

What a request holds in memory depends on the storage of each file field. A
file for an adapter that declares `acceptsStream: true`, such as `LocalStorage`,
is not held: it goes to a temporary file while the request is parsed, and the
adapter reads it from there in 64 KiB chunks once the write has passed
validation and the record-stage permission check. Measured with Busboy and
Formidable, a 2 MiB and a 20 MiB upload to such an adapter both left 0 bytes of
the file in the parse result and in what the adapter was handed. Every other
adapter is handed a `data` Buffer, so the request holds that file in memory
until its write ends: at the default limits, up to 10 files of 10 MiB, 100 MiB
per request, and that times the uploads served at once. Set the parser limits
to the largest upload you accept, and give the temporary directory room for the
streamed ones. A file larger than its field's `maxSize` is not held in memory
either way: Busboy counts its bytes and drops them as they arrive, writing none
past the limit, and Formidable, which still writes it to the request's
temporary directory, does not read it back. The request is refused with the
file's whole size. Empty files are accepted unless schema validation excludes
them. Default limits are:

| Limit | Busboy | Formidable |
| --- | --- | --- |
| Per file | 10 MiB | 10 MiB |
| Files | 10 | 10 |
| Text fields | 100 | 100 |
| Text bytes | 64 KiB per field | 64 KiB per field, 6.25 MiB total; a configured `maxFieldsSize` limits each field and the total |
| Combined file bytes | Bounded by file count and per-file size | 100 MiB |
| Parts | 110 | Bounded by file/field counts |

## Storage Adapters

`upload(file)` receives `filename`, `mimetype`, `size` and a `data` Buffer, and
returns a stored URL. Implement `delete(url)` to remove a newly uploaded file
when the upload's managed transaction rolls back. That deletion should be
idempotent for URLs produced by the adapter.

An adapter that sets `acceptsStream: true` receives the bytes as `file.stream`,
a Node.js `Readable` to read once, instead of `data`: `upload(file)` gets
`filename`, `mimetype`, `size`, `stream` (and Busboy's `encoding`), never
`data`, `filepath` or `cleanup`. Read the stream to its end before the returned
promise settles: `FileHandlingPlugin` closes it then, and then runs the parsed
file's cleanup, which removes its temporary file. A stream that fails part way
should make `upload()` reject and leave nothing stored. With the built-in parsers
such an adapter's files are never held in memory (see
[Formidable](#formidable)). A custom detector's `data` or `filepath` is turned
into the stream the same way. Leave `acceptsStream` out, or set it to `false`,
and the adapter gets the parsed file as before; any other value fails the
resource's registration. Type such an adapter as `FileStorage<StreamUploadFile>`.

```js
import { pipeline } from 'node:stream/promises'

const objectStorage = {
  acceptsStream: true,
  async upload ({ filename, mimetype, size, stream }) {
    const key = `${crypto.randomUUID()}-${filename}`
    await pipeline(stream, bucket.createWriteStream(key, { contentType: mimetype, size }))
    return `/files/${key}`
  },
  async delete (url) { await bucket.remove(url.slice('/files/'.length)) }
}
```

Here `bucket` stands for your object store's client. The upload still happens
only once the write has passed validation and the record-stage permission
check, so a refused write sends nothing to it; the rollback after a later
failure calls `delete(url)` for a streamed upload as for any other.

`LocalStorage` writes actual files and declares `acceptsStream: true`; called
directly, it also takes `data` or a `filepath`. A subclass whose own `upload()`
reads `file.data` sets `acceptsStream = false`. Its URL option is `fileBaseUrl`; supported
naming strategies are `hash`, `timestamp`, `original` and `custom`. Use `nameGenerator` with the custom naming strategy.
The constructor checks its options and throws a `TypeError` naming the one that
is wrong: an unknown option name (a subclass may take its own), an unknown
`nameStrategy`, `custom` without a `nameGenerator` function, an empty
`directory` or `fileBaseUrl`, a `preserveExtension` that is not a boolean, an
`allowedExtensions` entry that is not a lower-case extension with its dot, or a
`maxFilenameLength` that is not a positive whole number.
`allowedExtensions` (lower-case, such as `['.jpg', '.png']`; `''` allows a file
without an extension) applies to the stored
extension, whether it is the original one or one taken from the MIME type
(`.bin` for an unmapped type). A file outside it is refused with 422 at its
field's pointer: `File extension '.exe' is not allowed; allowed: .jpg, .png`.
`maxFilenameLength` (default 255) counts UTF-8 bytes, which is what file systems
limit, so a name in another script is shortened to fit, never split inside a
character. The `original` strategy normalises the client's name to NFC and
keeps its letters, combining marks and digits in any script, `_`, `.`, `-` and
spaces: each run of other characters (symbols, punctuation, control and format
characters such as a right-to-left override) becomes `_`, so `履歴書.pdf` and
`résumé.pdf` keep their names and `a#b.png` is stored as `a_b.png`. The returned
URL percent-encodes the stored name (`/uploads/r%C3%A9sum%C3%A9.pdf`), and
`delete(url)` takes that URL.
An original extension is kept, lower-cased, only when it is a dot followed by 1
to 10 ASCII letters or digits; any other (`.ht ml`, `.<svg>`, a quote or control
character, a longer one) is dropped and the file is stored without an extension.
The `original` strategy keeps the inner dots of the client's name, so
`x.php.png` is stored as `x.php.png`: serve such uploads only from a server that
picks the type and handler by the last extension, never one that runs a handler
for an inner `.php` segment, or as downloads, as shown above.
Filename generation is not a reservation. Uploads reserve their destination
with exclusive creation and select another name if a concurrent upload has
claimed it. Existing files, directories and symlinks are occupied names.
An occupied `original` or custom name gets `_1` before its extension
(`avatar_1.png`), and when that is taken too, an underscore and eight random
hex digits (`avatar_3f9c01ab.png`), so choosing a name costs the same however
many copies are stored.
Concurrent uploads therefore cannot overwrite one another, including with
`original` or custom names. Availability/permission errors propagate instead
of being treated as evidence that a filename is unused.

Buffer and stream uploads write to the reserved file; a stream that fails part
way fails the upload, which removes the reserved file. Temporary-file uploads
stream into it and remove their source only after writing and closing succeed. A failed
upload attempts to close and remove only its reserved destination. If that
cleanup also fails, an `AggregateError` retains the original failure in `cause`
and lists it followed by cleanup failures in `errors`; the destination may
remain for reconciliation. The adapter does not retry a write or rerun a custom
name generator after partial failure. Only an occupied-name reservation is retried.

For remote object storage, provide an adapter implementing the same `upload`
and `delete` methods. The library includes `LocalStorage` only.

Custom detectors can still return `file.cleanup()`. `FileHandlingPlugin` awaits
those callbacks after processing, including validation failures. The built-in
detectors return one only for a file kept on disk for a streaming adapter;
their other temporary files are removed inside the detector.

## Errors and cleanup

| Result | HTTP status |
| --- | ---: |
| Malformed multipart, missing boundary, repeated file field | 400 |
| Parser byte/count/part limit | 413 |
| Multipart to an Express write other than a resource with file fields | 415 |
| Declared MIME/size requirement or resource schema violation | 422 |
| Unknown file field, or a file field without upload storage | 422 |
| A storage validation refusal, such as an extension outside `allowedExtensions` | 422 |
| Unexpected detector, parser or storage failure | 500 |
| Typed access failure from storage | 403 |

A matched detector's failure propagates; the library does not try another parser
on an already consumed request. Typed parser errors retain their original cause
where available. A later validation failure rolls back an owned database write
and deletes tracked new uploads. Tests also disconnect real HTTP clients after
partial disk writes and verify temporary-file removal and database rollback.

Unexpected detector/parser/upload failures retain their original thrown value
as `cause`, with phase and field/detector context. Typed API errors retain their
identity. Storage failures are no longer converted into schema validation
errors; MIME, size and ordinary resource validation still return 422.

Custom temporary-file cleanup and uploaded-file deletion are best effort.
Failures are retained in the operation's `context.cleanupErrors` as
`{ phase, field, error }`, using `temporaryFileCleanup` or `uploadedFileCleanup`.
A failed warning log is recorded as `logging` with its `during` phase. Cleanup
continues with later files, and early cleanup diagnostics survive a subsequent
write failure. Failed upload deletions remain in `context.fileHandlingUploads`
for inspection and reconciliation; the library does not silently retry them.

Uploads are tracked against their creating transaction. Rollback cleanup selects
that transaction's uploads, so reusing a context cannot delete an earlier
transaction's committed files. Confirmed commit releases its tracking entries.
Standalone writes own their transaction. To group writes, pass the handle from
`api.transaction` to each operation and use a separate context for each one.
Individual operations finish while that unit is pending; the outer helper waits
for commit or rollback and the enlisted completion hooks. Rollback cleans the
operations in reverse order, including repeated uploads to the same record.
A failed completion chain does not prevent later operations' chains from running.
File deletion diagnostics remain on the operation's context; rejected completion
hooks also appear in the owner's error or indexed `cleanupErrors`.

Raw Knex transactions cannot own library writes. See the
[migration guide](33-migrating-to-v2.md) for the callback form.

If a commit wrapper rejects after the driver has completed the transaction,
the failure handler does not attempt rollback or run rollback-file cleanup.
Driver completion alone does not distinguish every committed, rolled-back or
uncertain outcome; it is not a guarantee that replaying the write is safe.

### Ownership after commit

File fields store opaque URLs; several records, resources or external callers
can refer to the same object. The library owns cleanup of parser temporary files
and newly uploaded objects until their transaction completes. Confirmed rollback
attempts to delete new uploads; confirmed commit releases upload tracking and
leaves the stored objects under application ownership.

PATCH/PUT replacement and DELETE do not delete previously committed files,
even after the last reference in that resource disappears. For example, if two
documents use `/uploads/shared.png`, replacing one document's attachment keeps
that file available to the other. Rolling back the replacement deletes only the
new upload and restores the old field value. Stored objects therefore
accumulate with every replacement and deletion until the application reclaims
them; reclaiming storage is the application's job.

Applications that need garbage collection must track ownership and references
across their own consumers, then call the storage adapter's `delete(url)` after
they establish that the object is no longer needed. A successful record deletion
alone does not establish that. This also applies to intermediate uploads from
repeated writes in a transaction that commits. There is no automatic reference
registry or background garbage collector.

Run `npm run test:multipart` for native parser and resource tests on both storage
modes. The full gate also exercises multipart resource operations under Express
4 and 5. See the [migration guide](33-migrating-to-v2.md) before updating callers.
