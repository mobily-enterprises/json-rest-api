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
- File field schema: `type: 'file'`, `storage` (object with `upload(file)` returning a URL and optional `delete(url)`), `accepts` (MIME list, `type/*` wildcards; default any), `maxSize` (bytes or strings like `10mb`, units b/kb/mb/gb). A `maxSize` that does not parse, or an `accepts` that is not an array of strings, throws when the resource is added. A file without a MIME type matches no `accepts` pattern.
- On single `post`, `put` and `patch` of a scope with file fields (`beforeProcessing`), the first detector whose `detect` matches parses `{ fields, files }`; with no match nothing changes.
- Per file: unknown file field, wrong MIME type or size above `maxSize` raise a validation error (`422`); a file field without `storage` is an error; library errors from detectors, parsers and storage pass through unchanged, other failures are wrapped with the detector or field name. Stored URLs and the text fields are merged into `inputRecord.data.attributes` for both `jsonapi` and `plain` calls.
- Parsed temporary files with `cleanup()` are always cleaned; failures are recorded in `context.cleanupErrors`.
- `afterRollback` deletes files uploaded in the rolled-back transaction (failed deletes stay listed and are logged); `afterCommit` releases them.
- `postMany` and `patchMany` refuse rows that set a file field with a bulk-write-unsupported error (`422`).
- Detectors (used by the Express connector, `fileParser` option):
  - `createBusboyDetector(options)` streams and buffers parts in memory;
  - `createFormidableDetector(options)` writes to a per-request temp directory under `uploadDir` (default OS tmp), buffers the files, then removes the directory.
  - Both detect `multipart/form-data`, refuse aborted requests and repeated files for one field (`400`), and turn limit breaches into `413`. Default limits: 10 MB per file, 10 files, 100 fields, 64 KB per field, 110 parts. Repeated or `name[]` text fields become arrays. `busboy`/`formidable` are optional peers loaded on import.

## Implementation map

- `getFileFields` caches the file-field list per `schemaInfo` in a `WeakMap`.
- `context.fileHandlingUploads` tracks `{ field, storage, url, transaction }` so only uploads from the failing transaction are deleted.
- `addMultipartField` in `multipart-helpers.js` folds repeated field names.
