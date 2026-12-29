# File handling

Resources can declare `type: 'file'` fields that arrive as multipart uploads rather than JSON. This plugin keeps upload parsing protocol-neutral: connectors register file detectors, and the plugin validates each file, stores it through the field's storage adapter, writes the returned URL into the record attributes, and removes stored files when the write rolls back.

## Sources

- Main: `plugins/core/file-handling-plugin.js`
- `plugins/core/connectors/lib/busboy-detector.js`
- `plugins/core/connectors/lib/formidable-detector.js`
- `plugins/core/connectors/lib/multipart-helpers.js`
- `plugins/core/connectors/express-plugin.js`
- `plugins/storage/local-storage.js`

## Public contract

- `FileHandlingPlugin` (name `file-handling`, depends on `rest-api`). Adds `api.rest.registerFileDetector({ name, detect, parse })` (missing members throw) and the ordered list `api.rest.fileDetectors`.
- File field schema: `type: 'file'`, `storage` (object with `upload(file)` returning a URL and optional `delete(url)`), `accepts` (MIME list, `type/*` wildcards; default any), `maxSize` (bytes or strings like `10mb`, units b/kb/mb/gb). A `maxSize` that does not parse, an `accepts` that is not an array of strings, or a `maxLength`, `minLength` or `pattern` (string rules no file field enforces) throws when the resource is added; `enum`, `length` and `validator` apply to the stored URL after its upload. A file without a MIME type matches no `accepts` pattern.
- On single `post`, `put` and `patch` of a scope with file fields (`beforeProcessing`), the first detector whose `detect` matches parses `{ fields, files }`; the write's own `checkPermissions({ stage: 'request' })` (`setupCommonRequest`) runs before `beforeProcessing`, so a refused caller's files are never parsed, checked or stored; with no match nothing changes.
- Per file: unknown file field, wrong MIME type or size above `maxSize` raise a validation error (`422`); a file field without `storage` is an error; library errors from detectors, parsers and storage pass through unchanged, other failures are wrapped with the detector or field name. A `pending-file:<uuid>` marker per file and the text fields are merged into `inputRecord.data.attributes` for both `jsonapi` and `plain` calls; the `beforeDataCall` hook (after validation and the record-stage permission check) uploads each file whose attribute still holds its marker and puts the stored URL in its place. Schema validation skips a field's rules while it holds its own marker (`context.pendingAttributes`, read in `validateResourceAttributesBeforeWrite`); the hook applies them to the stored URL after its upload, and a refusal is the usual attribute validation error, the rollback deleting the file.
- Parsed temporary files with `cleanup()` are cleaned after the upload, on a refusal in `beforeProcessing`, or in `afterCommit`/`afterRollback` when the write ended before its upload; failures are recorded in `context.cleanupErrors`.
- The `pending-file:` marker is what validation hooks, the record-stage `checkPermissions` hook and `beforeDataCall` hooks registered before the plugin see; method-specific `beforeDataCall{Post,Put,Patch}` hooks, setters, storage and the response see the URL. A hook that replaces the marker decides the value, and that file is not stored.
- `afterRollback` deletes files uploaded in the rolled-back transaction (failed deletes stay listed and are logged); `afterCommit` releases them.
- `postMany` and `patchMany` refuse rows that set a file field with a bulk-write-unsupported error (`422`).
- Detectors (used by the Express connector, `fileParser` option):
  - `createBusboyDetector(options)` streams and buffers parts in memory;
  - `createFormidableDetector(options)` writes to a per-request temp directory under `uploadDir` (default OS tmp), buffers the files, then removes the directory.
  - The plugin hands the detector the byte limit of each file field that declares `maxSize` (`fileFieldByteLimits`, a symbol key on the parsed params, removed after parsing). Past that limit Busboy stops keeping the file's bytes and only counts them; Formidable still writes it to the temp directory but does not read it back. The file is then refused as above, with its whole size.
  - Both detect `multipart/form-data`, refuse aborted requests and repeated files for one field (`400`), and turn limit breaches into `413`. Default limits: 10 MB per file, 10 files, 100 fields, 64 KB per field, 110 parts; Formidable also checks each text field against its `maxFieldsSize` when one is set (`Multipart limit exceeded: <field>`). Repeated or `name[]` text fields become arrays. `busboy`/`formidable` are optional peers loaded on import.

## Implementation map

- `getFileFields` caches the file-field list per `schemaInfo` in a `WeakMap`, with each field's parsed `maxBytes` and the `byteLimits` map handed to detectors.
- `uploadPendingFiles` (`beforeDataCall`) is registered `recordBlind` on resources without file fields, and `cleanupUploadedFiles`/`releaseUploadedFiles` everywhere, so the plugin makes no write read its row and no read copy its records there; on a resource with file fields a patch still reads its row first, so a missing or hidden row uploads nothing.
- `context.fileHandlingUploads` tracks `{ field, storage, url, transaction }` so only uploads from the failing transaction are deleted.
- `addMultipartField` in `multipart-helpers.js` folds repeated field names.
