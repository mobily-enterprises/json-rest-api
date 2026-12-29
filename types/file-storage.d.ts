import type { writeFile } from 'node:fs/promises'
import type { Readable } from 'node:stream'

export type FileContents = Parameters<typeof writeFile>[1]
export interface StorageFile {
  filename: string
  mimetype?: string
  size?: number
  data?: FileContents
  filepath?: string
  stream?: Readable
  cleanup?: () => unknown
}
export type UploadFile = StorageFile & ({ data: FileContents } | { filepath: string } | { stream: Readable })
/** What FileHandlingPlugin hands an adapter declaring `acceptsStream: true`: the bytes as a stream, read once. */
export interface StreamUploadFile extends StorageFile {
  stream: Readable
  mimetype: string
  size: number
  data?: never
  filepath?: never
  cleanup?: never
}
export interface FileStorage<File extends StorageFile = UploadFile> {
  /**
   * `true`: FileHandlingPlugin passes `upload()` a {@link StreamUploadFile}, whose `stream` it closes once
   * `upload()` settles, and the built-in parsers hold none of the file in memory. Absent or `false`: `upload()`
   * gets the parsed file, a `data` Buffer from the built-in parsers.
   */
  readonly acceptsStream?: boolean
  upload(file: File): string | PromiseLike<string>
  delete(url: string): void | PromiseLike<void>
}
export type FileNameGenerator = (file: StorageFile) => string | Promise<string>
export type LocalStorageOptions = {
  directory?: string
  fileBaseUrl?: string
  preserveExtension?: boolean
  allowedExtensions?: string[]
  maxFilenameLength?: number
} & (
  { nameStrategy: 'custom'; nameGenerator: FileNameGenerator } |
  { nameStrategy?: 'hash' | 'timestamp' | 'original'; nameGenerator?: FileNameGenerator }
)

export class LocalStorage implements FileStorage {
  constructor(options?: LocalStorageOptions)
  readonly acceptsStream: true
  directory: string
  fileBaseUrl: string
  nameStrategy: 'hash' | 'timestamp' | 'original' | 'custom'
  nameGenerator?: FileNameGenerator
  preserveExtension: boolean
  allowedExtensions?: string[]
  maxFilenameLength: number
  hasPathSegments(filename: string): boolean
  validateCustomBasename(basename: unknown): string
  resolveStoragePath(filename: string): string
  generateFilename(file: StorageFile): Promise<string>
  sanitizeFilename(filename: string): string
  ensureUnique(filename: string): Promise<string>
  fileExists(filepath: string): Promise<boolean>
  getExtensionFromMimeType(mimetype?: string): string
  /** `${fileBaseUrl}/` and the stored name, percent-encoded. */
  urlFor(filename: string): string
  upload(file: UploadFile): Promise<string>
  delete(url: string): Promise<void>
}
