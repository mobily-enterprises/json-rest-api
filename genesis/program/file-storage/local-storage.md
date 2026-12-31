# Local file storage

File fields need somewhere to put uploaded bytes and a URL to store in the record. `LocalStorage` is the built-in storage adapter for the file-handling plugin: it writes uploads into one directory under safe, non-colliding names and deletes them again on rollback, without ever touching paths outside that directory.

## Sources

- Main: `plugins/storage/local-storage.js`
- `plugins/core/file-handling-plugin.js`

## Public contract

- `new LocalStorage(options)`, used as a file field's `storage`.
- Options (defaults): `directory` (`./uploads`, resolved to an absolute path), `fileBaseUrl` (`/uploads`), `nameStrategy` (`hash` 32 random hex chars, `timestamp` epoch plus random suffix, `original` sanitised original basename, or `custom`), `nameGenerator(file)` (required for `custom`; must return a non-empty basename without path segments), `preserveExtension` (true), `allowedExtensions` (lower-case whitelist such as `['.jpg']`), `maxFilenameLength` (255, counted in UTF-8 bytes). The constructor checks them and throws a `TypeError` naming a bad one: options that are not an object, an unknown name (only when built as `LocalStorage` itself; a subclass may take its own), an empty `directory` or `fileBaseUrl`, an unknown `nameStrategy`, a `nameGenerator` that is not a function or `custom` without one, a non-boolean `preserveExtension`, an `allowedExtensions` that is not an array of lower-case dotted extensions, and a `maxFilenameLength` that is not a positive whole number.
- `acceptsStream` is `true`, so the file-handling plugin hands `upload()` a stream and neither built-in parser holds the file in memory. A subclass whose `upload()` reads `data` sets it to `false`.
- `upload(file)` takes `{ filename, mimetype, data }`, `{ filename, mimetype, stream }` or `{ filename, mimetype, filepath }`, in that order of preference, creates the directory, writes exclusively (`wx`) and returns `${fileBaseUrl}/${filename}` with the name percent-encoded (`urlFor`). A `filepath` source that is a plain file with no other link is renamed over the reserved name (keeping the reservation's mode); any other source, or one the rename refuses (another file system), is copied and then deleted. After the rename the destination is opened without following links (`O_NOFOLLOW`, `O_NONBLOCK`) and checked and given its mode through that one handle: anything but the checked file (a symlink or another file swapped in for the source after its check, or at the destination after the rename) is removed and the upload fails ("The upload source changed while it was moved into place; nothing was stored"); no mode is ever set by path.
- Extension: the lower-cased original extension when preserved, but only a dot and 1 to 10 ASCII letters or digits (any other original extension is dropped, leaving no extension), else a fixed MIME mapping (jpg, png, gif, webp, pdf, txt, json, mp4, mp3, zip) defaulting to `.bin` (also for a file with no client name); either is refused if not in `allowedExtensions` with `RestApiValidationError` (rule `file_extension`, "File extension '.x' is not allowed; allowed: ..."), which the file-handling plugin answers 422 at the field. The `original` strategy strips the original extension whatever its case.
- An occupied name gets `_1` before its extension, and when that is taken too an underscore and eight random hex digits (`avatar_3f9c01ab.png`), so choosing a name costs at most two existence checks however many copies exist; the suffix shortens the base so the name stays within `maxFilenameLength`. A race on exclusive open retries with a new unique name.
- `delete(url)` removes the percent-decoded `basename(url)` from the directory (a basename that is not valid percent-encoding is taken as written); a missing file is not an error.
- A stream that fails part way rejects the upload with its error and removes the reserved file.
- Other failures throw plain `Error`s: no data, stream or filepath, an invalid custom name, or any name that resolves outside the directory. A failed write removes only its own reserved file; if that cleanup also fails an `AggregateError` is thrown.

## Implementation map

- `resolveStoragePath` is the single guard: it refuses separators, absolute and drive-letter paths, and anything whose relative path escapes `directory`.
- `sanitizeFilename` NFC-normalises the name, strips `..` and slashes, keeps letters, marks and digits of any script, `_`, `.`, `-` and the space, and replaces every other character (symbols, punctuation, format characters such as a right-to-left override, line breaks, tabs and other whitespace) with `_` for the `original` strategy, falling back to `unnamed`.
- Truncation to `maxFilenameLength` UTF-8 bytes shortens the basename on a character boundary and keeps the extension and any `_1` or random suffix.
