import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { LocalStorage } from '../plugins/storage/local-storage.js'
import { RestApiValidationError } from '../lib/rest-api-errors.js'

let tempRoot

async function createTempRoot () {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'json-rest-api-local-storage-'))
  return tempRoot
}

function createFile (filename = 'photo.png') {
  return {
    filename,
    mimetype: 'image/png',
    data: Buffer.from('x')
  }
}

beforeEach(async () => {
  tempRoot = undefined
  await createTempRoot()
})

afterEach(async () => {
  if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true })
})

describe('LocalStorage path containment', () => {
  it('rejects custom generated paths that escape to sibling directories', async () => {
    const directory = path.join(tempRoot, 'uploads')
    const evilDirectory = path.join(tempRoot, 'uploads_evil')
    await fs.mkdir(evilDirectory, { recursive: true })

    const storage = new LocalStorage({
      directory,
      fileBaseUrl: '/uploads',
      nameStrategy: 'custom',
      nameGenerator: async () => '../uploads_evil/pwn'
    })

    await assert.rejects(
      storage.upload(createFile()),
      /Custom nameGenerator must return a basename, not a path/
    )

    await assert.rejects(
      fs.access(path.join(evilDirectory, 'pwn.png')),
      { code: 'ENOENT' }
    )
  })

  it('rejects empty and drive-prefixed custom generated names', async () => {
    const directory = path.join(tempRoot, 'uploads')

    const emptyNameStorage = new LocalStorage({
      directory,
      nameStrategy: 'custom',
      nameGenerator: async () => '   '
    })
    await assert.rejects(
      emptyNameStorage.upload(createFile()),
      /Custom nameGenerator must return a non-empty basename/
    )

    const driveNameStorage = new LocalStorage({
      directory,
      nameStrategy: 'custom',
      nameGenerator: async () => 'C:evil'
    })
    await assert.rejects(
      driveNameStorage.upload(createFile()),
      /Custom nameGenerator must return a basename, not a path/
    )
  })

  it('keeps safe custom basenames inside the configured directory', async () => {
    const directory = path.join(tempRoot, 'uploads')
    const storage = new LocalStorage({
      directory,
      fileBaseUrl: '/uploads',
      nameStrategy: 'custom',
      nameGenerator: async () => 'avatar'
    })

    const firstUrl = await storage.upload(createFile())
    const secondUrl = await storage.upload(createFile())

    assert.equal(firstUrl, '/uploads/avatar.png')
    assert.equal(secondUrl, '/uploads/avatar_1.png')
    assert.equal(await fs.readFile(path.join(directory, 'avatar.png'), 'utf8'), 'x')
    assert.equal(await fs.readFile(path.join(directory, 'avatar_1.png'), 'utf8'), 'x')
  })

  for (const source of ['buffer', 'filepath']) {
    for (const nameStrategy of ['original', 'custom']) {
      it(`isolates concurrent ${source} uploads with ${nameStrategy} names, including later deletion`, async () => {
        const directory = path.join(tempRoot, 'uploads')
        const storage = new LocalStorage({ directory, nameStrategy, nameGenerator: () => 'shared' })
        const ready = Promise.withResolvers()
        const generate = storage.generateFilename.bind(storage)
        let generated = 0
        storage.generateFilename = async file => {
          const filename = await generate(file)
          if (++generated === 3) ready.resolve()
          await ready.promise
          return filename
        }
        const payloads = ['first', 'second', 'third'].map(value => Buffer.from(value.repeat(20000)))
        const files = []
        for (const [index, data] of payloads.entries()) {
          const file = { filename: 'shared.png', mimetype: 'image/png' }
          if (source === 'buffer') file.data = data
          else {
            file.filepath = path.join(tempRoot, `source-${index}`)
            await fs.writeFile(file.filepath, data)
          }
          files.push(file)
        }
        const urls = await Promise.all(files.map(file => storage.upload(file)))
        assert.equal(new Set(urls).size, files.length)
        for (const [index, url] of urls.entries()) {
          assert.deepEqual(await fs.readFile(path.join(directory, path.basename(url))), payloads[index])
          if (source === 'filepath') await assert.rejects(fs.stat(files[index].filepath), { code: 'ENOENT' })
        }
        await storage.delete(urls[0])
        for (const index of [1, 2]) assert.deepEqual(await fs.readFile(path.join(directory, path.basename(urls[index]))), payloads[index])
      })
    }
  }

  it('treats a dangling symlink as an occupied name', async () => {
    const directory = path.join(tempRoot, 'uploads')
    await fs.mkdir(directory)
    const target = path.join(tempRoot, 'must-not-be-created')
    await fs.symlink(target, path.join(directory, 'photo.png'))
    const storage = new LocalStorage({ directory, nameStrategy: 'original' })
    assert.equal(await storage.upload(createFile()), '/uploads/photo_1.png')
    await assert.rejects(fs.stat(target), { code: 'ENOENT' })
    assert.equal((await fs.lstat(path.join(directory, 'photo.png'))).isSymbolicLink(), true)
  })

  it('removes a reserved destination after a missing source fails', async () => {
    const directory = path.join(tempRoot, 'uploads')
    const storage = new LocalStorage({ directory, nameStrategy: 'original' })
    await assert.rejects(storage.upload({ filename: 'photo.png', filepath: path.join(tempRoot, 'missing') }), { code: 'ENOENT' })
    assert.deepEqual(await fs.readdir(directory), [])
  })

  for (const cleanupFails of [false, true]) {
    it(`retains a partial write failure with ${cleanupFails ? 'failed' : 'successful'} destination cleanup`, async t => {
      const directory = path.join(tempRoot, 'uploads')
      const storage = new LocalStorage({ directory, nameStrategy: 'original' })
      const primary = new Error('Injected disk write failure')
      const secondary = new Error('Injected unlink failure')
      const open = fs.open
      t.mock.method(fs, 'open', async (...args) => {
        const handle = await open(...args)
        const write = handle.writeFile.bind(handle)
        handle.writeFile = async () => { await write('partial'); throw primary }
        return handle
      })
      if (cleanupFails) t.mock.method(fs, 'unlink', async () => { throw secondary })
      await assert.rejects(storage.upload(createFile()), error => {
        if (!cleanupFails) assert.equal(error, primary)
        else {
          assert.ok(error instanceof AggregateError)
          assert.equal(error.cause, primary)
          assert.deepEqual(error.errors, [primary, secondary])
        }
        return true
      })
      assert.deepEqual(await fs.readdir(directory), cleanupFails ? ['photo.png'] : [])
    })
  }

  it('preserves a temporary source if its removal fails and cleans the reserved destination', async t => {
    const directory = path.join(tempRoot, 'uploads')
    const filepath = path.join(tempRoot, 'source')
    await fs.writeFile(filepath, 'original bytes')
    const storage = new LocalStorage({ directory, nameStrategy: 'original' })
    const primary = new Error('Source removal failed')
    const unlink = fs.unlink
    const rename = fs.rename
    // The source leaves its directory by a rename, or after a copy by an unlink; both are refused.
    t.mock.method(fs, 'rename', async (from, to) => {
      if (from === filepath) throw primary
      return rename(from, to)
    })
    t.mock.method(fs, 'unlink', async target => {
      if (target === filepath) throw primary
      return unlink(target)
    })
    await assert.rejects(storage.upload({ filename: 'photo.png', filepath }), error => error === primary)
    assert.equal(await fs.readFile(filepath, 'utf8'), 'original bytes')
    assert.deepEqual(await fs.readdir(directory), [])
  })

  it('moves a temporary source file into place instead of copying it, at any size', async () => {
    const directory = path.join(tempRoot, 'uploads')
    const storage = new LocalStorage({ directory, nameStrategy: 'original' })
    const reference = path.join(directory, await storage.upload({ filename: 'reference.bin', data: Buffer.from('x') }).then(url => path.basename(url)))
    const moved = async size => {
      const filepath = path.join(tempRoot, `source-${size}`)
      const data = Buffer.alloc(size, size % 251)
      // The stored file takes the mode of a buffer upload, not the temporary file's.
      await fs.writeFile(filepath, data, { mode: 0o600 })
      const source = await fs.stat(filepath)
      const stored = path.join(directory, path.basename(await storage.upload({ filename: `upload-${size}.bin`, filepath })))
      const result = await fs.stat(stored)
      await assert.rejects(fs.stat(filepath), { code: 'ENOENT' })
      assert.ok((await fs.readFile(stored)).equals(data))
      return { sameInode: result.ino === source.ino, mode: result.mode & 0o7777 }
    }
    const { mode } = await fs.stat(reference)
    // An inode kept means no byte was copied.
    assert.deepEqual({ small: await moved(1024), large: await moved(8 * 1024 * 1024) }, {
      small: { sameInode: true, mode: mode & 0o7777 },
      large: { sameInode: true, mode: mode & 0o7777 }
    })
  })

  it('copies a source it may not move: a symbolic link, or a file with another link', async () => {
    const directory = path.join(tempRoot, 'uploads')
    const storage = new LocalStorage({ directory, nameStrategy: 'original' })
    const target = path.join(tempRoot, 'target')
    await fs.writeFile(target, 'linked bytes')
    const symlink = path.join(tempRoot, 'symlink')
    await fs.symlink(target, symlink)
    const hardLink = path.join(tempRoot, 'hard-link')
    await fs.link(target, hardLink)
    for (const filepath of [symlink, hardLink]) {
      const stored = path.join(directory, path.basename(await storage.upload({ filename: 'linked.txt', filepath })))
      assert.equal((await fs.lstat(stored)).isFile(), true)
      assert.notEqual((await fs.stat(stored)).ino, (await fs.stat(target)).ino)
      assert.equal(await fs.readFile(stored, 'utf8'), 'linked bytes')
      await assert.rejects(fs.lstat(filepath), { code: 'ENOENT' })
    }
    assert.equal(await fs.readFile(target, 'utf8'), 'linked bytes')
  })

  it('refuses a source swapped for a link after its check, keeping no link and leaving the link target alone', async t => {
    const directory = path.join(tempRoot, 'uploads')
    const storage = new LocalStorage({ directory, nameStrategy: 'original' })
    const target = path.join(tempRoot, 'target')
    await fs.writeFile(target, 'private bytes', { mode: 0o600 })
    const rename = fs.rename
    for (const swap of ['symlink', 'link']) {
      const filepath = path.join(tempRoot, `swapped-${swap}`)
      await fs.writeFile(filepath, 'uploaded bytes')
      // Between the source's check and its rename, the source becomes a link to another file.
      t.mock.method(fs, 'rename', async (from, to) => {
        if (from === filepath) {
          await fs.unlink(filepath)
          await fs[swap](target, filepath)
        }
        return rename(from, to)
      })
      await assert.rejects(storage.upload({ filename: 'swapped.txt', filepath }), { message: 'The upload source changed while it was moved into place; nothing was stored' })
      t.mock.restoreAll()
      assert.deepEqual(await fs.readdir(directory), [], swap)
      assert.deepEqual([(await fs.stat(target)).mode & 0o7777, await fs.readFile(target, 'utf8')], [0o600, 'private bytes'], swap)
    }
  })

  it('never sets the mode of a file a link swapped in at the destination after the move points to', async t => {
    const directory = path.join(tempRoot, 'uploads')
    const storage = new LocalStorage({ directory, nameStrategy: 'original' })
    const target = path.join(tempRoot, 'private-target')
    await fs.writeFile(target, 'private bytes', { mode: 0o600 })
    const filepath = path.join(tempRoot, 'moved-source')
    await fs.writeFile(filepath, 'uploaded bytes')
    const { rename, chmod, open } = fs
    let destination
    // After the move, the destination becomes a link to another file just before the adapter next uses its path.
    const swapFirst = original => async (file, ...rest) => {
      if (file === destination) {
        destination = undefined
        await fs.unlink(file)
        await fs.symlink(target, file)
      }
      return original(file, ...rest)
    }
    t.mock.method(fs, 'rename', async (from, to) => {
      await rename(from, to)
      if (from === filepath) destination = to
    })
    t.mock.method(fs, 'chmod', swapFirst(chmod))
    t.mock.method(fs, 'open', swapFirst(open))
    await assert.rejects(storage.upload({ filename: 'moved.txt', filepath }), { message: 'The upload source changed while it was moved into place; nothing was stored' })
    t.mock.restoreAll()
    assert.deepEqual(await fs.readdir(directory), [])
    assert.deepEqual([(await fs.stat(target)).mode & 0o7777, await fs.readFile(target, 'utf8')], [0o600, 'private bytes'])
  })

  it('copies a source owned by another user or group, so the stored file is owned as every upload is', async t => {
    const directory = path.join(tempRoot, 'uploads')
    const storage = new LocalStorage({ directory, nameStrategy: 'original' })
    const lstat = fs.lstat
    let foreign
    // A move keeps the source's owner and group; a copy gets the ones a new file in the directory gets
    // (the directory's group when it is setgid), and its owner may always set its mode.
    t.mock.method(fs, 'lstat', async target => {
      const stats = await lstat(target)
      return target === foreign?.filepath ? Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, foreign.owner) : stats
    })
    for (const owner of [{ uid: process.getuid() + 1 }, { gid: process.getgid() + 1 }]) {
      const filepath = path.join(tempRoot, `foreign-${Object.keys(owner)[0]}`)
      await fs.writeFile(filepath, 'foreign bytes')
      const source = await fs.stat(filepath)
      foreign = { filepath, owner }
      const stored = path.join(directory, path.basename(await storage.upload({ filename: 'foreign.txt', filepath })))
      assert.notEqual((await fs.stat(stored)).ino, source.ino, JSON.stringify(owner))
      assert.equal(await fs.readFile(stored, 'utf8'), 'foreign bytes')
      await assert.rejects(fs.stat(filepath), { code: 'ENOENT' })
    }
  })

  it('propagates filename inspection failures instead of treating them as unused names', async t => {
    const primary = Object.assign(new Error('Cannot inspect destination'), { code: 'EACCES' })
    t.mock.method(fs, 'lstat', async () => { throw primary })
    const storage = new LocalStorage({ directory: path.join(tempRoot, 'uploads'), nameStrategy: 'original' })
    await assert.rejects(storage.upload(createFile()), error => error === primary)
  })
})

describe('LocalStorage file names', () => {
  // A refused extension is a validation refusal the file-handling plugin answers as a 422 on the file's field.
  const refusedExtension = message => error => {
    assert.ok(error instanceof RestApiValidationError, `${error?.name}: ${error?.message}`)
    assert.equal(error.message, message)
    assert.deepEqual(error.details.violations.map(({ rule, message }) => ({ rule, message })), [{ rule: 'file_extension', message }])
    return true
  }

  it('applies allowedExtensions to an extension taken from the MIME type', async () => {
    const directory = path.join(tempRoot, 'uploads')
    for (const options of [{}, { preserveExtension: false }]) {
      const storage = new LocalStorage({ directory, allowedExtensions: ['.jpg'], ...options })
      await assert.rejects(
        storage.upload({ filename: 'payload', mimetype: 'application/zip', data: Buffer.from('x') }),
        refusedExtension("File extension '.zip' is not allowed; allowed: .jpg")
      )
    }
    const renamed = new LocalStorage({ directory, allowedExtensions: ['.jpg'], preserveExtension: false })
    await assert.rejects(
      renamed.upload({ filename: 'photo.jpg', mimetype: 'application/zip', data: Buffer.from('x') }),
      refusedExtension("File extension '.zip' is not allowed; allowed: .jpg")
    )
    const withoutExtension = new LocalStorage({ directory, allowedExtensions: ['.jpg', '.png'] })
    await assert.rejects(
      withoutExtension.upload({ filename: 'photo.x y', mimetype: 'image/png', data: Buffer.from('x') }),
      refusedExtension('A file without an extension is not allowed; allowed: .jpg, .png')
    )
    assert.deepEqual(await fs.readdir(directory), [])
    assert.match(await renamed.upload({ filename: 'photo', mimetype: 'image/jpeg', data: Buffer.from('x') }), /^\/uploads\/[0-9a-f]{32}\.jpg$/)
  })

  it('keeps a client extension only when it is a dot and 1 to 10 letters or digits', async () => {
    const long = `.${'a'.repeat(11)}`
    // [client file name, stored extension, stored name with the original strategy]
    const cases = [
      ['x.ht ml', '', 'x'],
      ['x.<svg>', '', 'x'],
      ['a.png" onerror="alert(1)', '', 'a'],
      ['x.p\nng', '', 'x'],
      [`x${long}`, '', 'x'],
      ['x.php%00.png', '.png', 'x.php_00.png'],
      ['x.png/../../a', '.png', 'a.png'],
      ['x.Tar9', '.tar9', 'x.tar9'],
      [`x.${'b'.repeat(10)}`, `.${'b'.repeat(10)}`, `x.${'b'.repeat(10)}`]
    ]
    for (const [index, [filename, extension, original]] of cases.entries()) {
      const directory = path.join(tempRoot, `uploads-${index}`)
      const file = { filename, mimetype: 'image/png', data: Buffer.from('x') }
      const hashed = await new LocalStorage({ directory }).upload(file)
      assert.ok(hashed.startsWith('/uploads/') && /^[0-9a-f]{32}$/.test(path.basename(hashed, extension)) && hashed.endsWith(extension), `${JSON.stringify(filename)}: ${hashed}`)
      assert.equal(await new LocalStorage({ directory, nameStrategy: 'original' }).upload(file), `/uploads/${original}`, JSON.stringify(filename))
      assert.deepEqual((await fs.readdir(directory)).sort(), [path.basename(hashed), original].sort())
    }
  })

  it('picks a free name for a repeated upload with as many name checks after 200 copies as after 3', async t => {
    const checksFor = async (copies, strategy) => {
      const directory = path.join(tempRoot, `uploads-${strategy}-${copies}`)
      await fs.mkdir(directory)
      for (let index = 0; index < copies; index++) await fs.writeFile(path.join(directory, index ? `avatar_${index}.png` : 'avatar.png'), 'old')
      const storage = new LocalStorage({ directory, nameStrategy: strategy, nameGenerator: () => 'avatar' })
      const lstat = fs.lstat
      let checks = 0
      const spy = t.mock.method(fs, 'lstat', async (...args) => { checks++; return lstat(...args) })
      const url = await storage.upload(createFile('avatar.png'))
      spy.mock.restore()
      const stored = path.basename(url)
      assert.match(stored, /^avatar_[0-9a-f]{8}\.png$/)
      assert.equal(await fs.readFile(path.join(directory, stored), 'utf8'), 'x')
      assert.equal((await fs.readdir(directory)).length, copies + 1)
      for (const name of (await fs.readdir(directory)).filter(name => name !== stored)) assert.equal(await fs.readFile(path.join(directory, name), 'utf8'), 'old', name)
      return checks
    }
    for (const strategy of ['original', 'custom']) {
      const few = await checksFor(3, strategy)
      const many = await checksFor(200, strategy)
      assert.equal(many, few, `${strategy}: ${few} name checks with 3 copies, ${many} with 200`)
    }
  })

  it('keeps a repeated name within maxFilenameLength, its _1 or random suffix included', async () => {
    const uploadThrice = async (options, filename) => {
      const storage = new LocalStorage({ directory: path.join(tempRoot, `uploads-${options.maxFilenameLength ?? 'default'}`), nameStrategy: 'original', ...options })
      const names = []
      for (let index = 0; index < 3; index++) names.push(path.basename(await storage.upload(createFile(filename))))
      return names
    }
    const short = await uploadThrice({ maxFilenameLength: 20 }, `${'x'.repeat(300)}.png`)
    assert.deepEqual(short.slice(0, 2), [`${'x'.repeat(16)}.png`, `${'x'.repeat(14)}_1.png`])
    assert.match(short[2], /^x{7}_[0-9a-f]{8}\.png$/)
    // At the default 255 characters a longer name is one the file system refuses.
    const long = await uploadThrice({}, `${'y'.repeat(251)}.png`)
    assert.equal(new Set(long).size, 3)
    for (const name of long) assert.ok(name.length <= 255, `${name.length} characters`)
  })

  it('keeps a custom name within maxFilenameLength in UTF-8 bytes, which is what file systems limit', async () => {
    const directory = path.join(tempRoot, 'uploads')
    // 200 characters of three bytes each: 600 bytes, far over the 255 most file systems take.
    const storage = new LocalStorage({ directory, nameStrategy: 'custom', nameGenerator: () => '履'.repeat(200) })
    const names = []
    // The URL percent-encodes the stored name.
    for (let index = 0; index < 3; index++) names.push(decodeURIComponent(path.basename(await storage.upload(createFile('photo.png')))))
    assert.equal(names[0], `${'履'.repeat(83)}.png`)
    assert.equal(names[1], `${'履'.repeat(83)}_1.png`)
    assert.match(names[2], /^履{80}_[0-9a-f]{8}\.png$/)
    for (const name of names) assert.ok(Buffer.byteLength(name) <= 255, `${Buffer.byteLength(name)} bytes`)
    assert.deepEqual((await fs.readdir(directory)).sort(), [...names].sort())
  })

  it('stores a file without a client name under its MIME extension', async () => {
    const directory = path.join(tempRoot, 'uploads')
    const unnamed = { mimetype: 'image/png', data: Buffer.from('x') }
    assert.match(await new LocalStorage({ directory }).upload(unnamed), /^\/uploads\/[0-9a-f]{32}\.png$/)
    assert.equal(await new LocalStorage({ directory, nameStrategy: 'original' }).upload(unnamed), '/uploads/unnamed.png')
    assert.equal((await fs.readdir(directory)).length, 2)
  })

  it('keeps the letters, marks and digits of any script in an original name, NFC-normalised, and percent-encodes its URL', async () => {
    const directory = path.join(tempRoot, 'uploads')
    const storage = new LocalStorage({ directory, nameStrategy: 'original' })
    // [client file name, stored name]: 'résumé' arrives decomposed (e and a combining acute accent).
    const cases = [['履歴書.pdf', '履歴書.pdf'], ['re\u0301sume\u0301.pdf', 'r\u00e9sum\u00e9.pdf'], ['Отчёт 2024.pdf', 'Отчёт 2024.pdf'], ['a b#?.png', 'a b_.png']]
    for (const [filename, stored] of cases) {
      const url = await storage.upload(createFile(filename))
      assert.equal(url, `/uploads/${encodeURIComponent(stored)}`, filename)
      assert.equal(await fs.readFile(path.join(directory, stored), 'utf8'), 'x', filename)
      // delete() takes the URL it returned.
      await storage.delete(url)
      await assert.rejects(fs.stat(path.join(directory, stored)), { code: 'ENOENT' })
    }
  })

  it('drops an upper-case original extension from an original name', async () => {
    const storage = new LocalStorage({ directory: path.join(tempRoot, 'uploads'), nameStrategy: 'original' })
    assert.equal(await storage.upload({ filename: 'Photo.JPG', mimetype: 'image/jpeg', data: Buffer.from('x') }), '/uploads/Photo.jpg')
  })
})

describe('LocalStorage name rules', () => {
  const storage = options => new LocalStorage({ directory: path.join(tempRoot, 'uploads'), fileBaseUrl: '/uploads', ...options })

  it('sanitizes an original name: traversal, separators, special characters, edge dots and repeats', () => {
    const sanitize = storage({ nameStrategy: 'original' })
    assert.equal(sanitize.sanitizeFilename('a..b/c\\d*e'), 'abcd_e')
    assert.equal(sanitize.sanitizeFilename('..hidden.'), 'hidden')
    assert.equal(sanitize.sanitizeFilename('a**b'), 'a_b')
    assert.equal(sanitize.sanitizeFilename('...'), 'unnamed')
    // Spaces stay; other whitespace (line breaks, tabs, Unicode separators) does not reach a file name.
    assert.equal(sanitize.sanitizeFilename('a b\nc\rd\te\u2028f'), 'a b_c_d_e_f')
    // Letters, marks and digits of any script stay; format characters such as a right-to-left override do not.
    assert.equal(sanitize.sanitizeFilename('履歴書'), '履歴書')
    assert.equal(sanitize.sanitizeFilename('cv\u202egnp'), 'cv_gnp')
    assert.equal(sanitize.sanitizeFilename('٣ ₂📄'), '٣ ₂_')
  })

  it('names an original upload by its sanitized basename and truncates it to fit, keeping the extension', async () => {
    assert.equal(await storage({ nameStrategy: 'original' }).generateFilename(createFile('../../etc/pa ss*wd.png')), 'pa ss_wd.png')
    assert.equal(await storage({ nameStrategy: 'original', maxFilenameLength: 20 }).generateFilename(createFile(`${'x'.repeat(300)}.png`)), `${'x'.repeat(16)}.png`)
  })

  it('refuses a custom strategy without a generator and an unknown strategy when it is built', () => {
    assert.throws(() => storage({ nameStrategy: 'custom' }), { name: 'TypeError', message: "LocalStorage nameStrategy 'custom' needs a nameGenerator function that returns the stored basename" })
    assert.throws(() => storage({ nameStrategy: 'bogus' }), { name: 'TypeError', message: "LocalStorage nameStrategy must be one of hash, timestamp, original, custom, got 'bogus'" })
  })

  it('refuses every other option that would fail or misfile each upload when it is built, naming it', () => {
    for (const [options, message] of [
      [{ nameStrategy: 'custom', nameGenerator: 'avatar' }, "LocalStorage nameGenerator must be a function, got 'avatar'"],
      [{ allowedExtensions: '.png' }, "LocalStorage allowedExtensions must be an array such as ['.jpg', '.png'], got '.png'"],
      [{ allowedExtensions: ['.png', 'jpg'] }, "LocalStorage allowedExtensions entries must be lower-case extensions with a leading dot, such as '.png', got 'jpg'"],
      [{ allowedExtensions: ['.PNG'] }, "LocalStorage allowedExtensions entries must be lower-case extensions with a leading dot, such as '.png', got '.PNG'"],
      [{ maxFilenameLength: 0 }, 'LocalStorage maxFilenameLength must be a positive whole number of bytes, got 0'],
      [{ maxFilenameLength: -1 }, 'LocalStorage maxFilenameLength must be a positive whole number of bytes, got -1'],
      [{ preserveExtension: 'no' }, "LocalStorage preserveExtension must be true or false, got 'no'"],
      [{ directory: '' }, "LocalStorage directory must be a non-empty string, got ''"],
      [{ fileBaseUrl: 42 }, 'LocalStorage fileBaseUrl must be a non-empty string, got 42'],
      [{ baseUrl: '/files' }, "Unknown LocalStorage option 'baseUrl'; the options are directory, fileBaseUrl, nameStrategy, nameGenerator, preserveExtension, allowedExtensions, maxFilenameLength"]
    ]) {
      assert.throws(() => new LocalStorage({ directory: path.join(tempRoot, 'uploads'), ...options }), { name: 'TypeError', message }, JSON.stringify(options))
    }
    // A subclass may take options of its own; an extension-less file can be allowed with ''.
    class BucketStorage extends LocalStorage {}
    assert.equal(new BucketStorage({ directory: path.join(tempRoot, 'uploads'), bucket: 'photos' }).fileBaseUrl, '/uploads')
    assert.deepEqual(storage({ allowedExtensions: ['', '.png'] }).allowedExtensions, ['', '.png'])
  })
})

describe('LocalStorage upload and delete edges', () => {
  const storage = () => new LocalStorage({ directory: path.join(tempRoot, 'uploads'), fileBaseUrl: '/uploads', nameStrategy: 'original' })

  it('refuses an upload with neither data, a stream nor a file path, writing nothing', async () => {
    await assert.rejects(storage().upload({ filename: 'a.png', mimetype: 'image/png' }), { message: 'File has no data, stream or filepath' })
    await assert.rejects(fs.readdir(path.join(tempRoot, 'uploads')), { code: 'ENOENT' })
  })

  it('declares that it takes streams and writes a stream to its reserved file', async () => {
    const local = storage()
    assert.equal(local.acceptsStream, true)
    const url = await local.upload({ filename: 'streamed.png', mimetype: 'image/png', stream: Readable.from([Buffer.from('str'), Buffer.from('eamed')]) })
    assert.equal(url, '/uploads/streamed.png')
    assert.equal(await fs.readFile(path.join(tempRoot, 'uploads', 'streamed.png'), 'utf8'), 'streamed')
  })

  it('removes its reserved destination when the stream fails part way', async () => {
    const failure = new Error('client went away')
    const stream = Readable.from((async function * () { yield Buffer.from('partial'); throw failure })())
    await assert.rejects(storage().upload({ filename: 'broken.png', mimetype: 'image/png', stream }), error => error === failure)
    assert.deepEqual(await fs.readdir(path.join(tempRoot, 'uploads')), [])
  })

  it('deletes by basename inside its directory, and a missing file deletes quietly', async () => {
    const local = storage()
    const directory = path.join(tempRoot, 'uploads')
    const url = await local.upload(createFile('kept.png'))
    await fs.writeFile(path.join(tempRoot, 'kept.png'), 'outside')
    await local.delete('/uploads/../kept.png')
    assert.deepEqual(await fs.readdir(directory), [])
    assert.equal(await fs.readFile(path.join(tempRoot, 'kept.png'), 'utf8'), 'outside')
    await local.delete(url)
    await local.delete('/uploads/never-written.png')
    assert.deepEqual((await fs.readdir(tempRoot)).sort(), ['kept.png', 'uploads'])
  })

  it('reports a delete failure other than a missing file', async () => {
    const local = storage()
    await fs.mkdir(path.join(tempRoot, 'uploads', 'folder.png'), { recursive: true })
    await assert.rejects(local.delete('/uploads/folder.png'), { code: 'EISDIR' })
    assert.deepEqual(await fs.readdir(path.join(tempRoot, 'uploads')), ['folder.png'])
  })
})
