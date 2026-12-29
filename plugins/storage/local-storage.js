/**
 * Local File Storage Adapter
 *
 * Production-ready local storage with secure filename handling
 */

import { createReadStream, promises as fs } from 'fs'
import path from 'path'
import crypto from 'crypto'

// The client's extension lands in the stored name and URL, so it is kept only as plain letters and digits.
const SAFE_EXTENSION = /^\.[a-z0-9]{1,10}$/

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
  await fs.chmod(destination, mode & 0o7777)
  return true
}

export class LocalStorage {
  constructor (options = {}) {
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

    // Extract and validate extension
    const filenameExt = path.extname(file.filename)
    const originalExt = filenameExt.toLowerCase()
    if (this.preserveExtension && originalExt) {
      extension = SAFE_EXTENSION.test(originalExt) ? originalExt : ''
    } else {
      // Determine extension from MIME type for safety
      extension = this.getExtensionFromMimeType(file.mimetype)
    }
    // The whitelist covers the stored extension, wherever it came from.
    if (this.allowedExtensions && !this.allowedExtensions.includes(extension)) {
      throw new Error(`File extension '${extension}' is not allowed`)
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
          path.basename(file.filename, filenameExt)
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

    // Ensure filename doesn't exceed max length
    if (filename.length > this.maxFilenameLength) {
      // Truncate basename to fit
      const maxBasename = this.maxFilenameLength - (extension?.length || 0)
      basename = basename.substring(0, maxBasename)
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
    return filename
      // Remove path traversal attempts
      .replace(/\.\./g, '')
      .replace(/[/\\]/g, '')
      // Replace control characters, special characters and whitespace other than a space
      .replace(/[^\w .-]/g, '_')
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
    const withSuffix = suffix => `${base.slice(0, Math.max(0, this.maxFilenameLength - ext.length - suffix.length))}${suffix}${ext}`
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
          return `${this.fileBaseUrl}/${filename}`
        }
        await handle.writeFile(file.data || file.stream || createReadStream(file.filepath))
        await handle.close()
        if (fromPath) await fs.unlink(file.filepath)
        return `${this.fileBaseUrl}/${filename}`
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

  /**
   * Delete a file
   */
  async delete (url) {
    const filename = path.basename(url)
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
