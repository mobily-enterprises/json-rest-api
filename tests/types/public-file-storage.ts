import { Readable } from 'node:stream'
import { LocalStorage } from '../../types/file-storage.js'
import type { FileStorage, StreamUploadFile } from '../../types/file-storage.js'

const local = new LocalStorage({ nameStrategy: 'custom', nameGenerator: async file => file.filename.replace(/\W/g, '_') })
const memoryUrl: string = await local.upload({ filename: 'photo.png', mimetype: 'image/png', data: Buffer.from('example') })
const pathUrl: string = await local.upload({ filename: 'photo.png', filepath: '/tmp/photo.png' })
await local.upload({ filename: 'chunks.txt', data: (async function* () { yield Buffer.from('chunk') })() })
const adapter: FileStorage = local
const synchronous: FileStorage = { upload: () => `/uploads/${crypto.randomUUID()}`, delete: () => {} }
await synchronous.upload({ filename: 'photo.png', data: Buffer.from('example') })
await adapter.delete(memoryUrl)
await local.delete(pathUrl)

// @ts-expect-error TS2345 Custom naming needs a generator.
new LocalStorage({ nameStrategy: 'custom' })
// @ts-expect-error TS2322 A generator returns a basename string, not an object.
new LocalStorage({ nameStrategy: 'custom', nameGenerator: () => ({ name: 'photo' }) })
// @ts-expect-error TS2345 Local uploads need contents or a source path.
await local.upload({ filename: 'photo.png' })
// @ts-expect-error TS2322 File contents must be accepted by the filesystem writer.
await local.upload({ filename: 'photo.png', data: 42 })

const streamedUrl: string = await local.upload({ filename: 'photo.png', mimetype: 'image/png', size: 7, stream: Readable.from([Buffer.from('example')]) })
const takesStreams: true = local.acceptsStream
const streaming: FileStorage<StreamUploadFile> = {
  acceptsStream: true,
  upload: async file => {
    for await (const chunk of file.stream) void chunk
    return `/uploads/${file.filename}-${file.size}-${file.mimetype}`
  },
  delete: () => {}
}
const legacy: FileStorage = { upload: file => `/uploads/${file.filename}`, delete: () => {} }
// A streaming adapter is a file field's storage like any other.
const asField: FileStorage = streaming
void [streamedUrl, takesStreams, asField, legacy]
// @ts-expect-error TS2322 The flag is a boolean.
const flagged: FileStorage = { acceptsStream: 'yes', upload: () => '/x', delete: () => {} }
void flagged
