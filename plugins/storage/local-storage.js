/**
 * Local File Storage Adapter
 *
 * Production-ready local storage with secure filename handling
 */

import { constants as fsConstants, createReadStream, promises as fs } from 'fs'
import path from 'path'
import crypto from 'crypto'
import { RestApiValidationError } from '../../lib/rest-api-errors.js'
import { describeOptionValue } from '../../lib/plugin-options.js'

// The client's extension lands in the stored name and URL, so it is kept only as plain letters and digits.
const SAFE_EXTENSION = /^\.[a-z0-9]{1,10}$/
const NAME_STRATEGIES = ['hash', 'timestamp', 'original', 'custom']
const OPTIONS = ['directory', 'fileBaseUrl', 'nameStrategy', 'nameGenerator', 'preserveExtension', 'allowedExtensions', 'maxFilenameLength']

/** A misconfigured LocalStorage fails here, where it is built, rather than as a server error on every upload. */
function checkOptions (options, direct) {
  if (options === null || typeof options !== 'object') throw new TypeError(`LocalStorage options must be an object, got ${describeOptionValue(options)}`)
  // A subclass may take options of its own.
  const unknown = direct && Object.keys(options).find(name => !OPTIONS.includes(name))
  if (unknown) throw new TypeError(`Unknown LocalStorage option '${unknown}'; the options are ${OPTIONS.join(', ')}`)
  for (const name of ['directory', 'fileBaseUrl']) {
    if (options[name] !== undefined && (typeof options[name] !== 'string' || options[name] === '')) {
      throw new TypeError(`LocalStorage ${name} must be a non-empty string, got ${describeOptionValue(options[name])}`)
    }
  }
  const { nameStrategy, nameGenerator, preserveExtension, allowedExtensions, maxFilenameLength } = options
  if (nameStrategy !== undefined && !NAME_STRATEGIES.includes(nameStrategy)) {
    throw new TypeError(`LocalStorage nameStrategy must be one of ${NAME_STRATEGIES.join(', ')}, got ${describeOptionValue(nameStrategy)}`)
  }
  if (nameGenerator !== undefined && typeof nameGenerator !== 'function') {
    throw new TypeError(`LocalStorage nameGenerator must be a function, got ${describeOptionValue(nameGenerator)}`)
  }
  if (nameStrategy === 'custom' && nameGenerator === undefined) {
    throw new TypeError("LocalStorage nameStrategy 'custom' needs a nameGenerator function that returns the stored basename")
  }
  if (preserveExtension !== undefined && typeof preserveExtension !== 'boolean') {
    throw new TypeError(`LocalStorage preserveExtension must be true or false, got ${describeOptionValue(preserveExtension)}`)
  }
  if (allowedExtensions !== undefined) {
    if (!Array.isArray(allowedExtensions)) throw new TypeError(`LocalStorage allowedExtensions must be an array such as ['.jpg', '.png'], got ${describeOptionValue(allowedExtensions)}`)
    // The stored extension is lower-case with its dot, or '' for none; an entry of another shape never matches.
    const invalid = allowedExtensions.find(entry => entry !== '' && !(typeof entry === 'string' && SAFE_EXTENSION.test(entry)))
    if (invalid !== undefined) {
      throw new TypeError(`LocalStorage allowedExtensions entries must be lower-case extensions with a leading dot, such as '.png', got ${describeOptionValue(invalid)}`)
    }
  }
  if (maxFilenameLength !== undefined && !(Number.isInteger(maxFilenameLength) && maxFilenameLength > 0)) {
    throw new TypeError(`LocalStorage maxFilenameLength must be a positive whole number of bytes, got ${describeOptionValue(maxFilenameLength)}`)
  }
}

const utf8Length = text => Buffer.byteLength(text)
// The longest start of `text` within `bytes` UTF-8 bytes, never splitting a character.
function truncateBytes (text, bytes) {
  if (utf8Length(text) <= bytes) return text
  let kept = ''
  for (const character of text) {
    if (utf8Length(kept) + utf8Length(character) > bytes) break
    kept += character
  }
  return kept
}

// A temporary source file is renamed over the reserved destination instead of copied, keeping the mode the
// reservation got. Only a plain file with no other link, owned by the user and group the reservation got,
// moves: a moved file keeps its owner and group, and only its owner may set its mode. Otherwise, or when the
// rename fails (another file system), the upload copies it as before. Returns whether it moved.
async function moveSourceFile (source, destination, reservation) {
  let stats
  try { stats = await fs.lstat(source) } catch { return false }
  if (!stats.isFile() || stats.nlink !== 1) return false
  const { mode, uid, gid } = await reservation.stat()
  if (stats.uid !== uid || stats.gid !== gid) return false
  try { await fs.rename(source, destination) } catch { return false }
  // The source may have been swapped for a link between its check and the rename, or the destination after it:
  // only the checked file may stay, so it is checked and its mode set through one handle that refuses a link (and
  // never waits on a swapped-in FIFO).
  let moved
  try {
    moved = await fs.open(destination, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  } catch (error) {
    if (error.code !== 'ELOOP') throw error
  }
  try {
    const found = await moved?.stat()
    if (!found?.isFile() || found.ino !== stats.ino || found.dev !== stats.dev || found.nlink !== 1) {
      await fs.unlink(destination)
      throw new Error('The upload source changed while it was moved into place; nothing was stored')
    }
    await moved.chmod(mode & 0o7777)
  } finally {
    await moved?.close()
  }
  return true
}

export class LocalStorage {
  constructor (options = {}) {
    checkOptions(options, new.target === LocalStorage)
    this.directory = path.resolve(options.directory || './uploads')
    this.fileBaseUrl = options.fileBaseUrl || '/uploads'
    this.nameStrategy = options.nameStrategy || 'hash' // 'hash', 'timestamp', 'original', 'custom'
    this.nameGenerator = options.nameGenerator // Custom function
    this.preserveExtension = options.preserveExtension !== false
    this.allowedExtensions = options.allowedExtensions // Whitelist
    this.maxFilenameLength = options.maxFilenameLength || 255
    // FileHandlingPlugin hands this adapter file.stream, so an upload is never held in memory.
    this.acceptsStream = true
  }

  hasPathSegments (filename) {
    return filename.includes('/') ||
      filename.includes('\\') ||
      path.isAbsolute(filename) ||
      path.win32.isAbsolute(filename) ||
      /^[A-Za-z]:/.test(filename)
  }

  validateCustomBasename (basename) {
    if (typeof basename !== 'string') {
      throw new Error('Custom nameGenerator must return a string')
    }
    if (basename.trim().length === 0) {
      throw new Error('Custom nameGenerator must return a non-empty basename')
    }
    if (this.hasPathSegments(basename)) {
      throw new Error('Custom nameGenerator must return a basename, not a path')
    }
    return basename
  }

  resolveStoragePath (filename) {
    if (typeof filename !== 'string' || filename.trim().length === 0) {
      throw new Error('Invalid file name')
    }
    if (this.hasPathSegments(filename)) {
      throw new Error('Invalid file path')
    }

    const resolvedDir = path.resolve(this.directory)
    const resolvedPath = path.resolve(resolvedDir, filename)
    const relative = path.relative(resolvedDir, resolvedPath)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Invalid file path')
    }

    return resolvedPath
  }

  /**
   * Generate a safe filename
   */
  async generateFilename (file) {
    let basename, extension

    // A file handed over without a client name (by a direct call or another detector) has none to keep.
    const clientName = typeof file.filename === 'string' ? file.filename : ''
    // Extract and validate extension
    const filenameExt = path.extname(clientName)
    const originalExt = filenameExt.toLowerCase()
    if (this.preserveExtension && originalExt) {
      extension = SAFE_EXTENSION.test(originalExt) ? originalExt : ''
    } else {
      // Determine extension from MIME type for safety
      extension = this.getExtensionFromMimeType(file.mimetype)
    }
    // The whitelist covers the stored extension, wherever it came from.
    if (this.allowedExtensions && !this.allowedExtensions.includes(extension)) {
      const allowed = this.allowedExtensions.map(entry => entry || 'no extension').join(', ') || 'none'
      const message = `${extension ? `File extension '${extension}'` : 'A file without an extension'} is not allowed; allowed: ${allowed}`
      // The file-handling plugin points the refusal at the file's field.
      throw new RestApiValidationError(message, { violations: [{ field: 'filename', rule: 'file_extension', message }] })
    }

    // Generate basename based on strategy
    switch (this.nameStrategy) {
      case 'hash':
        // Cryptographically secure random name
        basename = crypto.randomBytes(16).toString('hex')
        break

      case 'timestamp':
        // Timestamp + random suffix to prevent collisions
        basename = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
        break

      case 'original':
        // Sanitized original filename
        basename = this.sanitizeFilename(
          path.basename(clientName, filenameExt)
        )
        break

      case 'custom':
        if (!this.nameGenerator) {
          throw new Error('nameGenerator function required for custom strategy')
        }
        basename = this.validateCustomBasename(await this.nameGenerator(file))
        break

      default:
        throw new Error(`Unknown name strategy: ${this.nameStrategy}`)
    }

    // Combine basename and extension
    let filename = extension ? `${basename}${extension}` : basename

    // File systems limit a name in bytes, so the basename is truncated to fit in UTF-8 bytes.
    if (utf8Length(filename) > this.maxFilenameLength) {
      basename = truncateBytes(basename, this.maxFilenameLength - (extension?.length || 0))
      filename = extension ? `${basename}${extension}` : basename
    }

    // Handle duplicates
    filename = await this.ensureUnique(filename)

    return filename
  }

  /**
   * Sanitize filename for safe storage
   */
  sanitizeFilename (filename) {
    // One spelling per name: a decomposed é and a precomposed one store the same name.
    return filename.normalize('NFC')
      // Remove path traversal attempts
      .replace(/\.\./g, '')
      .replace(/[/\\]/g, '')
      // Keep letters, combining marks and digits of any script, '_', '.', '-' and the space; replace the rest
      // (control and format characters, symbols, punctuation and whitespace other than a space)
      .replace(/[^\p{L}\p{M}\p{N}_ .-]/gu, '_')
      // Remove leading/trailing dots and spaces
      .replace(/^[\s.]+|[\s.]+$/g, '')
      // Collapse multiple underscores
      .replace(/_+/g, '_') ||
      // Default if empty
      'unnamed'
  }

  /**
   * Ensure filename is unique
   */
  async ensureUnique (filename) {
    if (!await this.fileExists(this.resolveStoragePath(filename))) return filename
    const ext = path.extname(filename)
    const base = path.basename(filename, ext)
    // The suffix shortens the base, so the name stays within maxFilenameLength.
    const withSuffix = suffix => `${truncateBytes(base, Math.max(0, this.maxFilenameLength - utf8Length(ext) - suffix.length))}${suffix}${ext}`
    const first = withSuffix('_1')
    if (!await this.fileExists(this.resolveStoragePath(first))) return first
    // Probing _2, _3, ... would cost one check per stored copy; a random suffix costs none, and the
    // exclusive open in upload() picks another one in the unlikely case it is taken.
    return withSuffix(`_${crypto.randomBytes(4).toString('hex')}`)
  }

  /**
   * Check if file exists
   */
  async fileExists (filepath) {
    try {
      await fs.lstat(filepath)
      return true
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return false
    }
  }

  /**
   * Get safe extension from MIME type
   */
  getExtensionFromMimeType (mimetype) {
    // Safe mappings only
    const mimeToExt = {
      'image/jpeg': '.jpg',
      'image/png': '.png',
      'image/gif': '.gif',
      'image/webp': '.webp',
      'application/pdf': '.pdf',
      'text/plain': '.txt',
      'application/json': '.json',
      'video/mp4': '.mp4',
      'audio/mpeg': '.mp3',
      'application/zip': '.zip'
    }

    return mimeToExt[mimetype] || '.bin'
  }

  /**
   * Upload file with secure filename, from its data, its stream or its temporary file
   */
  async upload (file) {
    if (!file.data && !file.stream && !file.filepath) throw new Error('File has no data, stream or filepath')
    const fromPath = !file.data && !file.stream
    // Ensure directory exists
    await fs.mkdir(this.directory, { recursive: true })

    const requested = await this.generateFilename(file)
    let filename = requested
    for (;;) {
      const filepath = this.resolveStoragePath(filename)
      let handle
      try {
        handle = await fs.open(filepath, 'wx')
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        filename = await this.ensureUnique(requested)
        continue
      }
      try {
        if (fromPath && await moveSourceFile(file.filepath, filepath, handle)) {
          await handle.close()
          return this.urlFor(filename)
        }
        await handle.writeFile(file.data || file.stream || createReadStream(file.filepath))
        await handle.close()
        if (fromPath) await fs.unlink(file.filepath)
        return this.urlFor(filename)
      } catch (error) {
        // Only this upload's exclusively reserved destination may be removed.
        const cleanupErrors = []
        try { await handle.close() } catch (cleanupError) { cleanupErrors.push(cleanupError) }
        try { await fs.unlink(filepath) } catch (cleanupError) { if (cleanupError.code !== 'ENOENT') cleanupErrors.push(cleanupError) }
        if (cleanupErrors.length) throw new AggregateError([error, ...cleanupErrors], 'Upload failed and its destination could not be fully cleaned up', { cause: error })
        throw error
      }
    }
  }

  /** The stored name is percent-encoded in its URL, so a space, a '#' or another script reaches the browser intact. */
  urlFor (filename) {
    return `${this.fileBaseUrl}/${encodeURIComponent(filename)}`
  }

  /**
   * Delete a file, by the URL upload() returned
   */
  async delete (url) {
    const encoded = path.basename(url)
    // A URL that is not percent-encoding names its file as written.
    let filename
    try { filename = decodeURIComponent(encoded) } catch { filename = encoded }
    const filepath = this.resolveStoragePath(filename)

    try {
      await fs.unlink(filepath)
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error
      }
    }
  }
}
