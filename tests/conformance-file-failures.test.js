import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import express from 'express'
import { RestApiResourceError, RestApiUniqueViolationError, RestApiValidationError } from '../lib/rest-api-errors.js'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createFileUploadApi } from './fixtures/api-configs.js'
import { assertWriteFailure } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { databaseClient } from './helpers/test-database.js'
import { abortTransactionBeforeCommit } from './helpers/transaction-completion.js'
import { normalizeAttributes } from '../plugins/core/lib/querying-writing/database-value-normalizers.js'
import { LocalStorage } from '../plugins/storage/local-storage.js'

const exists = async path => {
  try { await stat(path); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error }
}
const originalCause = error => {
  while (error && typeof error === 'object' && Object.hasOwn(error, 'cause')) error = error.cause
  return error
}

describe(`Stored file handles (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: knex => createFileUploadApi(knex, { storage: { upload: async () => { throw new Error('Unexpected upload') } } }),
      tables: { documents: 'file_documents' }
    })
  })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })

  for (const format of ['jsonapi', 'plain']) {
    it(`round-trips Unicode file handles through ${format} writes and reads`, async () => {
      const resource = fixture.api.resources.documents
      const attributes = { title: 'Document', attachment: '/uploads/été-😀.png' }
      const input = () => format === 'plain' ? { ...attributes } : { data: { type: 'documents', attributes: { ...attributes } } }
      const fields = result => format === 'plain' ? result : result.data.attributes
      const created = await resource.post({ [format === 'plain' ? 'data' : 'document']: input(), format })
      const id = format === 'plain' ? created.id : created.data.id
      assert.deepEqual(fields(created).attachment, attributes.attachment)
      for (const method of ['patch', 'put']) {
        attributes.attachment = `/uploads/${method}-日本語.png`
        assert.equal(fields(await resource[method]({ id, [format === 'plain' ? 'data' : 'document']: input(), format })).attachment, attributes.attachment)
        assert.equal(fields(await resource.get({ id, format })).attachment, attributes.attachment)
        const records = (await resource.query({ format })).data
        assert.equal((format === 'plain' ? records[0] : records[0].attributes).attachment, attributes.attachment)
      }
    })
  }
})

// Unit checks of the value normalizer: no database.
describe('File value normalization', storageMode.only('knex', 'a unit check with no storage'), () => {
  it('decodes file bytes without changing blobs, nulls, missing fields or the input', () => {
    const expected = '\uFEFF/uploads/été-😀.png'
    const bytes = Buffer.from(expected)
    const padded = Buffer.concat([Buffer.from('prefix'), bytes, Buffer.from('suffix')])
    for (const value of [expected, bytes, new Uint8Array(padded.buffer, padded.byteOffset + 6, bytes.length)]) {
      const input = { attachment: value, bytes, absent: null }
      const result = normalizeAttributes(input, { attachment: { type: 'file' }, bytes: { type: 'blob' }, absent: { type: 'file' }, missing: { type: 'file' } })
      assert.equal(result.attachment, expected)
      assert.equal(result.bytes, bytes)
      assert.equal(result.absent, null)
      assert.equal(Object.hasOwn(result, 'missing'), false)
      assert.equal(input.attachment, value)
    }
  })

  it('rejects invalid UTF-8 file bytes with their normalization cause and field context', () => {
    for (const source of ['database', 'response']) {
      assert.throws(() => normalizeAttributes({ attachment: Buffer.from([0xc3, 0x28]) }, { attachment: { type: 'file' } }, { resourceType: 'documents', source }), error => {
        assert.ok(error.cause instanceof TypeError)
        assert.deepEqual(error.context, { fieldName: 'attachment', resourceType: 'documents', source, phase: 'normalization' })
        return true
      })
    }
  })

  it('lets a custom file getter decode stored bytes before normalizing its response', () => {
    const bytes = Buffer.from('/uploads/custom.png')
    const schema = { attachment: { type: 'file', getter: () => '/uploads/custom.png' } }
    assert.equal(normalizeAttributes({ attachment: bytes }, schema).attachment, bytes)
    assert.equal(normalizeAttributes({ attachment: bytes }, schema, { source: 'response' }).attachment, '/uploads/custom.png')
  })
})

describe(`File cleanup diagnostic previews (${storageMode.mode})`, () => {
  let fixture, cleanupError, writeFailure, deleted
  const detectorState = { payload: null }
  const primary = new Error('Write rejected after upload')
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: knex => createFileUploadApi(knex, {
        storage: {
          upload: async () => '/stored/attachment.png',
          delete: async url => { deleted.push(url) }
        },
        detectorState,
        hooks: {
          'schema:enrich': {
            functionName: 'declare-private-file-diagnostic-field',
            handler: ({ context }) => { context.fields.accessKey = { type: 'string', hidden: true } }
          },
          finishPost: {
            functionName: 'reject-file-diagnostic-write',
            handler: () => { if (writeFailure) throw primary }
          }
        }
      }),
      tables: { documents: 'file_documents' }
    })
  })
  beforeEach(async () => {
    writeFailure = false
    deleted = []
    detectorState.payload = null
    await fixture.reset()
    cleanupError = Object.assign(new Error('Temporary cleanup failed'), {
      details: { accessKey: 'PRIVATE_FILE_KEY', data: Buffer.from('PRIVATE_BYTES'), large: 'x'.repeat(100000) }
    })
    detectorState.payload = {
      fields: { title: 'Document' },
      files: {
        attachment: {
          filename: 'attachment.png',
          mimetype: 'image/png',
          size: 4,
          data: Buffer.from('data'),
          cleanup: async () => { throw cleanupError }
        }
      }
    }
  })
  after(async () => { await fixture?.close() })
  for (const format of ['jsonapi', 'plain']) {
    for (const failed of [false, true]) {
      it(`${format} bounds and redacts cleanup warnings after a ${failed ? 'failed' : 'successful'} write`, async t => {
        const calls = []
        t.mock.method(fixture.api.log, 'warn', (...args) => { calls.push(args) })
        const context = {}
        writeFailure = failed
        const operation = fixture.api.resources.documents.post({
          format, [format === 'plain' ? 'data' : 'document']: format === 'plain' ? {} : { data: { type: 'documents', attributes: {} } }
        }, context)
        if (failed) await assert.rejects(operation, error => assertWriteFailure(error, { cause: primary, outcome: 'rolledBack' }))
        else await operation
        const warning = calls.find(args => String(args[0]).includes('File cleanup failed'))
        assert.ok(warning)
        assert.equal(warning[1].scopeName, 'documents')
        assert.equal(warning[1].method, 'post')
        assert.equal(warning[1].phase, 'temporaryFileCleanup')
        assert.equal(warning[1].backend, fixture.knex.client.config.client)
        assert.equal(warning[1].transactionOutcome, 'pending')
        const output = JSON.stringify(warning)
        assert.ok(output.length < 30000, 'Cleanup diagnostic must be bounded')
        assert.ok(!output.includes('PRIVATE_FILE_KEY'))
        assert.match(output, /byteLength/)
        assert.match(output, /Redacted/)
        assert.equal(context.cleanupErrors[0].error, cleanupError)
        assert.equal(cleanupError.details.data.toString(), 'PRIVATE_BYTES')
        assert.equal(await fixture.count('documents'), failed ? 0 : 1)
        assert.deepEqual(deleted, failed ? ['/stored/attachment.png'] : [])
      })
    }
  }
})

describe(`File cleanup failure boundaries (${storageMode.mode})`, () => {
  let fixture, directory, probe, detectorState, temporary, stored, cleaned, deleted
  const primary = new RestApiValidationError('Write failed after uploads')
  const cleanupError = new Error('File cleanup failed')
  const loggingError = new Error('Cleanup warning failed')
  before(async () => {
    directory = await mkdtemp(join(tmpdir(), 'jra-file-failures-'))
    detectorState = { payload: null }
    const storage = {
      async upload (file) {
        if (probe.uploadFailure) throw probe.error
        const path = join(directory, 'stored', file.filename)
        await copyFile(file.filepath, path)
        stored.push(path)
        return path
      },
      async delete (path) {
        deleted.push(path)
        if (probe.deleteFailure && path === stored[0]) throw cleanupError
        await unlink(path)
      }
    }
    fixture = await createConformanceFixture({
      createApi: knex => createFileUploadApi(knex, { storage, detectorState, fileFields: ['attachment', 'thumbnail'] }),
      tables: { documents: 'file_documents' }
    })
    await fixture.api.customize({
      helpers: { newTransaction: () => probe.parent ? probe.parent.transaction() : fixture.knex.transaction() },
      hooks: {
        finish: {
          functionName: 'fail-managed-uploaded-write',
          handler: ({ context }) => { if (context.failManagedWrite) throw primary }
        },
        afterCommit: {
          functionName: 'observe-managed-file-commit',
          afterFunction: 'releaseUploadedFiles',
          handler: ({ context }) => {
            context.fileCompletions?.push([context.fileOperation, 'committed'])
            if (context.failManagedCompletion) throw cleanupError
          }
        },
        afterRollback: {
          functionName: 'observe-managed-file-rollback',
          afterFunction: 'cleanupUploadedFiles',
          handler: ({ context }) => {
            context.fileCompletions?.push([context.fileOperation, 'rolledBack'])
            if (context.failManagedCompletion) throw cleanupError
          }
        },
        finishPost: {
          functionName: 'fail-uploaded-write',
          handler: ({ context }) => {
            if (probe.writeFailure) throw primary
            if (probe.abortCommit) probe.completion = abortTransactionBeforeCommit(context.transaction)
            if (probe.commitRejection) {
              const commit = context.transaction.commit.bind(context.transaction)
              const rollback = context.transaction.rollback.bind(context.transaction)
              context.transaction.commit = async () => { await commit(); throw primary }
              context.transaction.rollback = async () => { probe.rollbackAttempts++; return rollback() }
            }
          }
        }
      }
    })
  })
  beforeEach(async () => {
    probe = {}
    detectorState.payload = null
    temporary = []
    stored = []
    cleaned = []
    deleted = []
    await fixture.reset()
    for (const name of ['temporary', 'stored']) {
      await rm(join(directory, name), { recursive: true, force: true })
      await mkdir(join(directory, name))
    }
  })
  after(async () => {
    try { await fixture?.close() } finally { if (directory) await rm(directory, { recursive: true, force: true }) }
  })

  const prepare = async (tag = '') => {
    const files = {}
    for (const field of ['attachment', 'thumbnail']) {
      const filename = `${tag}${field}.png`
      const filepath = join(directory, 'temporary', filename)
      await writeFile(filepath, 'x')
      temporary.push(filepath)
      files[field] = {
        filename,
        filepath,
        mimetype: 'image/png',
        size: 1,
        cleanup: async () => {
          cleaned.push(filepath)
          if (probe.temporaryFailure && field === 'attachment') throw cleanupError
          await unlink(filepath)
        }
      }
    }
    detectorState.payload = { fields: { title: 'Document' }, files }
  }
  const post = (format, context, transaction) => fixture.api.resources.documents.post({
    [format === 'plain' ? 'data' : 'document']: format === 'plain' ? {} : { data: { type: 'documents', attributes: {} } }, format, transaction
  }, context)
  const failWarnings = t => {
    const warn = fixture.api.log.warn
    t.mock.method(fixture.api.log, 'warn', (...args) => {
      if (probe.loggingFailure) throw loggingError
      return warn(...args)
    })
  }

  for (const format of ['jsonapi', 'plain']) {
    for (const existing of [false, true]) {
      for (const outcome of ['commit', 'callback failure', 'caught write failure']) {
        it(`${format} completes managed uploads in order after ${outcome}, including repeated writes to a ${existing ? 'stored' : 'new'} record`, async () => {
          await prepare('original-')
          const original = await post(format, {})
          const idOf = result => format === 'plain' ? result.id : result.data.id
          const attributesOf = result => format === 'plain' ? result : result.data.attributes
          const originalId = idOf(original)
          const originalFiles = [...stored]
          const fileCompletions = []
          const contexts = Array.from({ length: 3 }, (_, fileOperation) => ({ fileOperation, fileCompletions }))
          const owner = {}
          let id
          const work = fixture.api.transaction(async transaction => {
            await prepare('first-')
            if (existing) {
              id = originalId
              await fixture.api.resources.documents.patch({
                id,
                transaction,
                format,
                [format === 'plain' ? 'data' : 'document']: format === 'plain' ? {} : { data: { type: 'documents', attributes: {} } }
              }, contexts[0])
            } else id = idOf(await post(format, contexts[0], transaction))
            await prepare('second-')
            contexts[1].failManagedWrite = outcome === 'caught write failure'
            const patch = fixture.api.resources.documents.patch({
              id,
              transaction,
              format,
              [format === 'plain' ? 'data' : 'document']: format === 'plain' ? {} : { data: { type: 'documents', attributes: {} } }
            }, contexts[1])
            if (outcome === 'caught write failure') {
              await assert.rejects(patch, error => assertWriteFailure(error, { cause: primary, outcome: 'pending' }))
            } else {
              await patch
              await prepare('third-')
              await post(format, contexts[2], transaction)
              const staged = attributesOf(await fixture.api.resources.documents.get({ id, transaction, format }))
              assert.equal(staged.attachment, stored[4])
              assert.equal(staged.thumbnail, stored[5])
            }
            assert.deepEqual(fileCompletions, [])
            assert.deepEqual(deleted, [])
            for (const path of stored) assert.equal(await exists(path), true)
            for (const path of temporary) assert.equal(await exists(path), false)
            const accepted = outcome === 'caught write failure' ? 2 : 3
            for (const context of contexts.slice(0, accepted)) {
              assert.equal(context.transactionCommitted, false)
              assert.equal(context.fileHandlingUploads.length, 2)
            }
            if (outcome === 'callback failure') throw primary
            return id
          }, owner)
          if (outcome === 'commit') assert.equal(await work, id)
          else await assert.rejects(work, error => assertWriteFailure(error, { cause: primary, outcome: 'rolledBack' }))
          const committed = outcome === 'commit'
          const accepted = outcome === 'caught write failure' ? 2 : 3
          const order = Array.from({ length: accepted }, (_, index) => index)
          if (!committed) order.reverse()
          assert.deepEqual(fileCompletions, order.map(index => [index, committed ? 'committed' : 'rolledBack']))
          assert.equal(owner.transactionOutcome, committed ? 'committed' : 'rolledBack')
          for (const context of contexts.slice(0, accepted)) {
            assert.deepEqual(context.fileHandlingUploads, [])
            assert.equal(context.transactionOutcome, owner.transactionOutcome)
          }
          const uploaded = stored.slice(2)
          assert.deepEqual(deleted, committed ? [] : order.flatMap(index => uploaded.slice(index * 2, index * 2 + 2)))
          for (const path of originalFiles) assert.equal(await exists(path), true)
          if (committed) {
            const row = attributesOf(await fixture.api.resources.documents.get({ id, format }))
            for (const field of ['attachment', 'thumbnail']) assert.equal(await exists(row[field]), true)
          } else {
            for (const path of uploaded) assert.equal(await exists(path), false)
            const restored = attributesOf(await fixture.api.resources.documents.get({ id: originalId, format }))
            assert.equal(restored.attachment, originalFiles[0])
            assert.equal(restored.thumbnail, originalFiles[1])
          }
          assert.equal(await fixture.count('documents'), committed ? existing ? 2 : 3 : 1)
        })
      }
    }

    for (const committed of [false, true]) {
      it(`${format} attempts later managed file completion chains after a ${committed ? 'commit' : 'rollback'} hook fails`, async () => {
        const fileCompletions = []
        const contexts = [0, 1, 2].map(fileOperation => ({ fileOperation, fileCompletions, failManagedCompletion: fileOperation !== 1 }))
        const owner = {}
        await assert.rejects(fixture.api.transaction(async transaction => {
          for (const [index, context] of contexts.entries()) {
            await prepare(`${index}-`)
            await post(format, context, transaction)
          }
          if (!committed) throw primary
        }, owner), error => assertWriteFailure(error, { cause: committed ? cleanupError : primary, outcome: committed ? 'committed' : 'rolledBack' }))
        assert.deepEqual(fileCompletions, (committed ? [0, 1, 2] : [2, 1, 0]).map(index => [index, committed ? 'committed' : 'rolledBack']))
        assert.deepEqual(owner.cleanupErrors, (committed ? [2] : [2, 0]).map(operationIndex => ({
          phase: committed ? 'afterCommit' : 'afterRollback', error: cleanupError, operationIndex, scopeName: 'documents', method: 'post'
        })))
        for (const context of contexts) assert.deepEqual(context.fileHandlingUploads, [])
        for (const path of stored) assert.equal(await exists(path), committed)
        for (const path of temporary) assert.equal(await exists(path), false)
        assert.equal(await fixture.count('documents'), committed ? 3 : 0)
      })
    }

    it(`${format} retains failed managed upload cleanup and still deletes the other files after replacement and deletion roll back`, async () => {
      await prepare('original-')
      const original = await post(format, {})
      const id = format === 'plain' ? original.id : original.data.id
      const originalFiles = [...stored]
      stored = []
      probe.deleteFailure = true
      const contexts = [{}, {}, {}]
      const owner = {}
      await assert.rejects(fixture.api.transaction(async transaction => {
        for (const index of [0, 1]) {
          await prepare(`replacement-${index}-`)
          await fixture.api.resources.documents.patch({
            id,
            transaction,
            format,
            [format === 'plain' ? 'data' : 'document']: format === 'plain' ? {} : { data: { type: 'documents', attributes: {} } }
          }, contexts[index])
        }
        await fixture.api.resources.documents.delete({ id, transaction }, contexts[2])
        assert.deepEqual(deleted, [])
        throw primary
      }, owner), error => assertWriteFailure(error, { cause: primary, outcome: 'rolledBack' }))
      assert.deepEqual(deleted, [...stored.slice(2), ...stored.slice(0, 2)])
      for (const [index, path] of stored.entries()) assert.equal(await exists(path), index === 0)
      for (const path of originalFiles) assert.equal(await exists(path), true)
      for (const path of temporary) assert.equal(await exists(path), false)
      assert.deepEqual(contexts[0].cleanupErrors, [{ phase: 'uploadedFileCleanup', field: 'attachment', error: cleanupError }])
      assert.deepEqual(contexts[0].fileHandlingUploads.map(upload => upload.url), [stored[0]])
      assert.deepEqual(contexts[1].fileHandlingUploads, [])
      const restored = await fixture.api.resources.documents.get({ id, format: 'plain' })
      assert.equal(restored.attachment, originalFiles[0])
      assert.equal(restored.thumbnail, originalFiles[1])
      assert.equal(await fixture.count('documents'), 1)
    })

    it(`${format} rejects an owned savepoint before processing or uploading files`, async () => {
      await prepare()
      probe.parent = await fixture.knex.transaction()
      const context = {}
      try {
        await assert.rejects(post(format, context), error => {
          assertWriteFailure(error, { type: RestApiValidationError, outcome: 'rolledBack' })
          assert.match(error.message, /owned transactions must be top-level/i)
          return true
        })
        assert.equal(context.transaction.parentTransaction, probe.parent)
        assert.equal(context.transaction.isCompleted(), true)
        assert.equal(context.transactionCommitted, false)
        assert.equal(probe.parent.isCompleted(), false)
        assert.deepEqual(stored, [])
        assert.deepEqual(deleted, [])
        assert.deepEqual(cleaned, [])
        assert.deepEqual(context.cleanupErrors, [])
        assert.equal(context.fileHandlingUploads, undefined)
        for (const path of temporary) assert.equal(await exists(path), true)
        await probe.parent.commit()
      } finally {
        if (context.transaction && !context.transaction.isCompleted()) await context.transaction.rollback()
        if (!probe.parent.isCompleted()) await probe.parent.rollback()
      }
      assert.equal(await fixture.count('documents'), 0)
    })

    for (const deleteFailure of [false, true]) {
      it(`${format} cleans uploads after a PostgreSQL commit rolls back with ${deleteFailure ? 'failed' : 'successful'} file deletion`, { skip: databaseClient !== 'pg' && 'needs a PostgreSQL commit that rolls back; covered by npm run test:databases:pg' }, async () => {
        probe = { abortCommit: true, deleteFailure }
        await prepare()
        const context = {}
        let error
        try {
          try { await post(format, context) } catch (caught) { error = caught }
          assert.equal(probe.completion.command, 'ROLLBACK')
          assert.equal(probe.completion.resolved, true)
          assert.equal(probe.completion.commits, 1)
          assert.equal(probe.completion.rollbacks, 0)
        } finally { await probe.completion?.close() }
        assert.equal(await fixture.count('documents'), 0)
        assert.ok(error instanceof Error, 'Uploaded writes must reject a confirmed rollback')
        assert.match(error.message, /rolled back instead of committed/i)
        assert.equal(context.error, error.cause)
        assert.equal(context.transactionCommitted, false)
        assert.deepEqual(deleted, stored)
        assert.deepEqual(cleaned, temporary)
        assert.equal(await exists(stored[0]), deleteFailure)
        assert.equal(await exists(stored[1]), false)
        for (const path of temporary) assert.equal(await exists(path), false)
        assert.deepEqual(context.cleanupErrors, deleteFailure ? [{ phase: 'uploadedFileCleanup', field: 'attachment', error: cleanupError }] : [])
        assert.deepEqual(context.fileHandlingUploads.map(upload => upload.url), deleteFailure ? [stored[0]] : [])
      })
    }

    it(`${format} preserves committed uploads if the commit wrapper rejects after completion`, async () => {
      probe = { commitRejection: true, rollbackAttempts: 0 }
      await prepare()
      const context = {}
      await assert.rejects(post(format, context), error => assertWriteFailure(error, { cause: primary }))
      assert.equal(context.transaction.isCompleted(), true)
      assert.equal(context.transactionCommitted, false)
      assert.equal(probe.rollbackAttempts, 0)
      assert.deepEqual(deleted, [])
      for (const path of stored) assert.equal(await exists(path), true)
      assert.equal(await fixture.count('documents'), 1)
    })

    for (const method of ['detect', 'parse']) {
      for (const value of [null, undefined]) {
        it(`${format} retains ${String(value)} from detector ${method}`, async t => {
          detectorState.payload = { fields: {}, files: {} }
          t.mock.method(fixture.api.rest.fileDetectors[0], method, async () => { throw value })
          await assert.rejects(post(format, {}), error => originalCause(error) === value)
          assert.equal(await fixture.count('documents'), 0)
        })
      }
    }
    for (const writeFailure of [false, true]) {
      for (const loggingFailure of [false, true]) {
        it(`${format} retains temporary cleanup diagnostics and cleans later files with ${writeFailure ? 'failed' : 'successful'} write and ${loggingFailure ? 'failed' : 'successful'} warning`, async t => {
          probe = { temporaryFailure: true, writeFailure, loggingFailure }
          await prepare()
          failWarnings(t)
          const context = {}
          if (writeFailure) await assert.rejects(post(format, context), error => assertWriteFailure(error, { cause: primary }))
          else await post(format, context)
          assert.deepEqual(cleaned, temporary)
          assert.equal(await exists(temporary[0]), true)
          assert.equal(await exists(temporary[1]), false)
          assert.deepEqual(context.cleanupErrors, [
            { phase: 'temporaryFileCleanup', field: 'attachment', error: cleanupError },
            ...(loggingFailure ? [{ phase: 'logging', during: 'temporaryFileCleanup', field: 'attachment', error: loggingError }] : [])
          ])
          assert.equal(await fixture.count('documents'), writeFailure ? 0 : 1)
          for (const path of stored) assert.equal(await exists(path), !writeFailure)
        })

        if (!writeFailure) {
          it(`${format} records failed deletion and attempts later uploads with ${loggingFailure ? 'failed' : 'successful'} warning`, async t => {
            probe = { writeFailure: true, deleteFailure: true, loggingFailure }
            await prepare()
            failWarnings(t)
            const context = {}
            await assert.rejects(post(format, context), error => assertWriteFailure(error, { cause: primary }))
            assert.deepEqual(deleted, stored)
            assert.equal(await exists(stored[0]), true)
            assert.equal(await exists(stored[1]), false)
            assert.deepEqual(context.cleanupErrors, [
              { phase: 'uploadedFileCleanup', field: 'attachment', error: cleanupError },
              ...(loggingFailure ? [{ phase: 'logging', during: 'uploadedFileCleanup', field: 'attachment', error: loggingError }] : [])
            ])
            assert.deepEqual(context.fileHandlingUploads.map(upload => upload.url), [stored[0]])
            assert.equal(await fixture.count('documents'), 0)
          })
        }
      }
    }

    for (const [label, error] of [['typed', new RestApiResourceError('Upload forbidden', { subtype: 'forbidden' })], ['frozen', Object.freeze(new Error('Storage failed'))], ['null', null], ['undefined', undefined], ['string', 'Storage failed']]) {
      it(`${format} preserves ${label} upload failure and cleans every temporary file`, async () => {
        probe = { uploadFailure: true, error }
        await prepare()
        await assert.rejects(post(format, {}), actual => {
          assert.equal(originalCause(actual), error)
          if (error instanceof RestApiResourceError) assertWriteFailure(actual, { cause: error })
          else assert.ok(!(actual instanceof RestApiValidationError))
          return true
        })
        assert.deepEqual(cleaned, temporary)
        for (const path of temporary) assert.equal(await exists(path), false)
        assert.equal(await fixture.count('documents'), 0)
      })
    }

    for (const managed of [false, true]) {
      it(`${format} does not delete an earlier ${managed ? 'helper-committed' : 'owned-committed'} upload when context reuse fails`, async () => {
        await prepare()
        const context = {}
        if (managed) await fixture.api.transaction(transaction => post(format, context, transaction))
        else await post(format, context)
        const previousFiles = [...stored]
        detectorState.payload = null
        await assert.rejects(post(format, context), error => assertWriteFailure(error, { type: RestApiValidationError }))
        assert.deepEqual(deleted, [])
        for (const path of previousFiles) assert.equal(await exists(path), true)
        assert.equal(await fixture.count('documents'), 1)
      })
    }
  }
})

describe(`LocalStorage managed rollback (${storageMode.mode})`, () => {
  let fixture, directory, storage, detectorState, failRelationship, changedNote
  const primary = new RestApiValidationError('Reject replacement upload')
  before(async () => {
    directory = await mkdtemp(join(tmpdir(), 'jra-local-managed-'))
    storage = new LocalStorage({ directory, nameStrategy: 'original' })
    detectorState = { payload: null }
    fixture = await createConformanceFixture({
      createApi: knex => createFileUploadApi(knex, { storage, detectorState, withNotes: true }),
      tables: { notes: 'file_notes', documents: 'file_documents' }
    })
    await fixture.api.customize({
      hooks: {
        finishPatch: {
          functionName: 'reject-local-replacement',
          handler: async ({ context, scopeName }) => {
            if (context.failReplacement) throw primary
            if (failRelationship && scopeName === 'notes') {
              changedNote = await fixture.api.resources.notes.getRelationship({ id: context.id, relationshipName: 'document', transaction: context.transaction })
              throw primary
            }
          }
        }
      }
    })
  })
  beforeEach(async () => {
    detectorState.payload = null
    failRelationship = false
    changedNote = undefined
    await fixture.reset()
    await rm(directory, { recursive: true, force: true })
    await mkdir(directory)
  })
  after(async () => {
    try { await fixture?.close() } finally { if (directory) await rm(directory, { recursive: true, force: true }) }
  })
  const payload = data => ({
    fields: { title: 'Document' },
    files: {
      attachment: { filename: 'shared.png', mimetype: 'image/png', size: data.length, data: Buffer.from(data) }
    }
  })
  for (const format of ['jsonapi', 'plain']) {
    const inputRecord = (attributes = {}) => format === 'plain' ? attributes : { data: { type: 'documents', attributes } }
    const idOf = result => format === 'plain' ? result.id : result.data.id
    for (const method of ['patch', 'put', 'delete']) {
      for (const commit of [false, true]) {
        it(`${format} retains shared committed files after ${method} ${commit ? 'commit' : 'rollback'}`, async () => {
          detectorState.payload = payload('shared committed bytes')
          const first = await fixture.api.resources.documents.post({ [format === 'plain' ? 'data' : 'document']: inputRecord(), format })
          const id = idOf(first)
          detectorState.payload = null
          const second = await fixture.api.resources.documents.post({
            [format === 'plain' ? 'data' : 'document']: inputRecord({ title: 'Second owner', attachment: '/uploads/shared.png' }), format
          })
          if (method !== 'delete') detectorState.payload = payload('replacement bytes')
          const context = {}
          const work = fixture.api.transaction(async transaction => {
            await fixture.api.resources.documents[method]({ id, transaction, format, ...(method === 'delete' ? {} : { [format === 'plain' ? 'data' : 'document']: inputRecord() }) }, context)
            assert.equal(await readFile(join(directory, 'shared.png'), 'utf8'), 'shared committed bytes')
            if (method !== 'delete') assert.equal(await readFile(join(directory, 'shared_1.png'), 'utf8'), 'replacement bytes')
            if (!commit) throw primary
          })
          if (commit) await work
          else await assert.rejects(work, error => assertWriteFailure(error, { cause: primary, outcome: 'rolledBack' }))
          detectorState.payload = null
          assert.equal((await fixture.api.resources.documents.get({ id: idOf(second), format: 'plain' })).attachment, '/uploads/shared.png')
          assert.equal(await readFile(join(directory, 'shared.png'), 'utf8'), 'shared committed bytes')
          assert.equal(await exists(join(directory, 'shared_1.png')), commit && method !== 'delete')
          if (!commit || method !== 'delete') {
            const row = await fixture.api.resources.documents.get({ id, format: 'plain' })
            assert.equal(row.attachment, commit ? '/uploads/shared_1.png' : '/uploads/shared.png')
          }
          assert.equal(await fixture.count('documents'), commit && method === 'delete' ? 1 : 2)
          assert.deepEqual(context.fileHandlingUploads || [], [])
          assert.deepEqual(context.cleanupErrors || [], [])
          // Committed storage objects are application-owned even after the last reference goes.
          await fixture.api.resources.documents.delete({ id: idOf(second) })
          if (!commit || method !== 'delete') await fixture.api.resources.documents.delete({ id })
          assert.equal(await fixture.count('documents'), 0)
          assert.equal(await readFile(join(directory, 'shared.png'), 'utf8'), 'shared committed bytes')
          assert.equal(await exists(join(directory, 'shared_1.png')), commit && method !== 'delete')
        })
      }
    }

    it(`${format} cleans a new upload after the real document insert rejects a duplicate ID`, async () => {
      const original = await fixture.api.resources.documents.post({ [format === 'plain' ? 'data' : 'document']: inputRecord({ title: 'Existing' }), format })
      detectorState.payload = payload('failed duplicate bytes')
      const record = inputRecord()
      if (format === 'plain') record.id = idOf(original)
      else record.data.id = idOf(original)
      let databaseError
      const capture = error => { databaseError = error }
      const context = {}
      fixture.knex.on('query-error', capture)
      try {
        await assert.rejects(fixture.api.resources.documents.post({ [format === 'plain' ? 'data' : 'document']: record, format }, context), error => {
          assert.ok(databaseError, 'The failure must come from an executed SQL statement')
          // The database's duplicate key reaches the caller as the library's refusal of the id.
          assert.ok(['23505', 'ER_DUP_ENTRY', 'SQLITE_CONSTRAINT_PRIMARYKEY', 'SQLITE_CONSTRAINT_UNIQUE'].includes(databaseError.code), String(databaseError))
          const refusal = originalCause(error)
          assert.ok(refusal instanceof RestApiUniqueViolationError, `${refusal?.name}: ${refusal?.message}`)
          assert.deepEqual([refusal.message, refusal.details.field], ['documents already has a record with this id; choose another id', 'id'])
          return assertWriteFailure(error, { outcome: 'rolledBack' })
        })
      } finally { fixture.knex.off('query-error', capture) }
      assert.equal(await exists(join(directory, 'shared.png')), false)
      assert.equal(await fixture.count('documents'), 1)
      assert.deepEqual(context.fileHandlingUploads, [])
    })

    it(`${format} rolls back the document, changed child and upload after a relationship write fails`, async () => {
      const note = await fixture.seed('notes', { text: 'Unlinked note' })
      detectorState.payload = payload('relationship upload bytes')
      const record = format === 'plain'
        ? { notes: [note.id] }
        : { data: { type: 'documents', attributes: {}, relationships: { notes: { data: [{ type: 'notes', id: note.id }] } } } }
      failRelationship = true
      const context = {}
      await assert.rejects(fixture.api.resources.documents.post({ [format === 'plain' ? 'data' : 'document']: record, format }, context), error => assertWriteFailure(error, { cause: primary, outcome: 'rolledBack' }))
      assert.ok(changedNote?.data?.id, 'The child relationship was written before its finish hook rejected')
      assert.equal(await fixture.count('documents'), 0)
      assert.equal(await fixture.count('notes'), 1)
      assert.equal((await fixture.api.resources.notes.getRelationship({ id: note.id, relationshipName: 'document' })).data, null)
      assert.equal(await exists(join(directory, 'shared.png')), false)
      assert.deepEqual(context.fileHandlingUploads, [])
    })

    for (const writeFailure of [false, true]) {
      it(`${format} preserves committed bytes when a filename collision precedes ${writeFailure ? 'write' : 'callback'} rollback`, async t => {
        const inputRecord = () => format === 'plain' ? {} : { data: { type: 'documents', attributes: {} } }
        detectorState.payload = payload('committed bytes')
        const original = await fixture.api.resources.documents.post({ [format === 'plain' ? 'data' : 'document']: inputRecord(), format })
        const id = format === 'plain' ? original.id : original.data.id
        detectorState.payload = payload('replacement bytes')
        // Model a competing upload claiming the filename after its availability check.
        t.mock.method(storage, 'generateFilename', async () => 'shared.png')
        const context = { failReplacement: writeFailure }
        await assert.rejects(fixture.api.transaction(async transaction => {
          await fixture.api.resources.documents.patch({ id, [format === 'plain' ? 'data' : 'document']: inputRecord(), format, transaction }, context)
          throw primary
        }), error => assertWriteFailure(error, { cause: primary, outcome: 'rolledBack' }))
        assert.equal(await readFile(join(directory, 'shared.png'), 'utf8'), 'committed bytes')
        assert.equal(await exists(join(directory, 'shared_1.png')), false)
        assert.deepEqual(context.fileHandlingUploads, [])
        assert.deepEqual(context.cleanupErrors || [], [])
        const restored = await fixture.api.resources.documents.get({ id, format: 'plain' })
        assert.equal(restored.attachment, '/uploads/shared.png')
        assert.equal(await fixture.count('documents'), 1)
      })
    }
  }
})

// Uploads run per record; many-row writes keep file fields to single writes.
describe(`Many-row writes and file fields (${storageMode.mode})`, () => {
  let fixture
  const cause = error => error?.cause ?? error
  before(async () => {
    const storage = { async upload () { throw new Error('No upload expected') }, async delete () {} }
    fixture = await createConformanceFixture({
      createApi: knex => createFileUploadApi(knex, { storage, detectorState: { payload: null }, fileFields: ['attachment', 'thumbnail'] }),
      tables: { documents: 'file_documents' }
    })
  })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })

  it('writes rows without files and refuses rows that set a file field', async () => {
    const documents = fixture.api.resources.documents
    const created = await documents.postMany({ format: 'plain', returning: 'full', data: [{ title: 'One' }, { title: 'Two' }] })
    assert.deepEqual(created.data.map(record => record.title), ['One', 'Two'])
    const patched = await documents.patchMany({ format: 'plain', returning: 'full', data: created.data.map(record => ({ id: record.id, title: `${record.title} changed` })) })
    assert.deepEqual(patched.data.map(record => record.title), ['One changed', 'Two changed'])

    for (const [method, params] of [
      ['postMany', { data: [{ title: 'Three' }, { title: 'With file', attachment: '/uploads/file.png' }] }],
      ['patchMany', { data: [{ id: created.data[0].id, thumbnail: '/uploads/file.png' }] }]
    ]) {
      await assert.rejects(documents[method]({ format: 'plain', ...params }), error => {
        assert.equal(cause(error).code, 'REST_API_BULK_WRITE_UNSUPPORTED')
        assert.match(cause(error).message, /file fields/)
        return true
      }, method)
    }
    assert.equal(await fixture.count('documents'), 2)
  })
})

describe(`Uploads from a refused caller (${storageMode.mode})`, () => {
  let fixture, refuse, uploads, parses, detectorState, seen
  const file = overrides => ({ filename: 'photo.png', mimetype: 'image/png', size: 1, data: Buffer.from('x'), ...overrides })
  before(async () => {
    detectorState = { payload: null }
    const storage = { async upload () { uploads++; return '/uploads/photo.png' }, async delete () {} }
    fixture = await createConformanceFixture({
      createApi: async knex => {
        const api = await createFileUploadApi(knex, {
          storage,
          detectorState,
          hooks: {
            checkPermissions: {
              functionName: 'refuse-document-writes',
              handler: ({ context }) => {
                if (context.stage === 'record' && ['post', 'put', 'patch'].includes(context.method)) seen.push(context.originalContext.inputRecord?.data?.attributes?.attachment)
                // refuse 'record' is a rule that needs the record: it passes the request stage.
                if (refuse && (refuse === true || refuse === context.stage) && ['post', 'put', 'patch'].includes(context.method)) {
                  throw new RestApiResourceError('Write refused', { subtype: 'forbidden', resourceType: 'documents' })
                }
              }
            }
          }
        })
        const detector = api.rest.fileDetectors[0]
        const parse = detector.parse
        detector.parse = (...args) => { parses++; return parse(...args) }
        return api
      },
      tables: { documents: 'file_documents' }
    })
  })
  beforeEach(async () => { refuse = false; uploads = 0; parses = 0; seen = []; detectorState.payload = null; await fixture.reset() })
  after(async () => { await fixture?.close() })

  for (const method of ['post', 'put', 'patch']) {
    it(`refuses ${method} at the record stage without storing the file`, async () => {
      const documents = fixture.api.resources.documents
      const seeded = await documents.post({ document: { data: { type: 'documents', attributes: { title: 'Kept' } } }, format: 'jsonapi' })
      const id = seeded.data.id
      let cleanups = 0
      seen = []
      refuse = 'record'
      detectorState.payload = { fields: { title: 'Changed' }, files: { attachment: file({ cleanup: async () => { cleanups++ } }) } }
      const document = { data: { type: 'documents', ...(method === 'post' ? {} : { id }), attributes: {} } }
      await assert.rejects(documents[method]({ ...(method === 'post' ? {} : { id }), document, format: 'jsonapi' }), error => {
        const cause = originalCause(error)
        assert.ok(cause instanceof RestApiResourceError, String(cause))
        assert.equal(cause.message, 'Write refused')
        return true
      })
      assert.equal(uploads, 0)
      assert.equal(cleanups, 1)
      assert.equal(seen.length, 1)
      assert.match(seen[0], /^pending-file:[0-9a-f-]{36}$/)
      refuse = false
      detectorState.payload = null
      assert.equal(await fixture.count('documents'), 1)
      assert.equal((await documents.get({ id, format: 'plain' })).title, 'Kept')
    })
  }

  it('shows the record-stage check a pending-file marker and stores the URL once it passes', async () => {
    detectorState.payload = { fields: { title: 'Stored' }, files: { attachment: file() } }
    const created = await fixture.api.resources.documents.post({ document: { data: { type: 'documents', attributes: {} } }, format: 'jsonapi' })
    assert.equal(uploads, 1)
    assert.equal(seen.length, 1)
    assert.match(seen[0], /^pending-file:/)
    assert.equal(created.data.attributes.attachment, '/uploads/photo.png')
    detectorState.payload = null
    assert.equal((await fixture.api.resources.documents.get({ id: created.data.id, format: 'plain' })).attachment, '/uploads/photo.png')
  })

  for (const [label, upload] of [
    ['a valid file', file()],
    ['a file outside accepts', file({ mimetype: 'text/plain' })],
    ['a file over maxSize', file({ size: 1024 * 1024 + 1 })],
    ['an unknown file field', file()]
  ]) {
    for (const method of ['post', 'put', 'patch']) {
      it(`refuses ${method} with ${label} before parsing or storing it`, async () => {
        const documents = fixture.api.resources.documents
        const seeded = await documents.post({ document: { data: { type: 'documents', attributes: { title: 'Kept' } } }, format: 'jsonapi' })
        const id = seeded.data.id
        refuse = true
        detectorState.payload = { fields: { title: 'Changed' }, files: { [label === 'an unknown file field' ? 'other' : 'attachment']: upload } }
        const document = { data: { type: 'documents', ...(method === 'post' ? {} : { id }), attributes: {} } }
        await assert.rejects(documents[method]({ ...(method === 'post' ? {} : { id }), document, format: 'jsonapi' }), error => {
          const cause = originalCause(error)
          assert.ok(cause instanceof RestApiResourceError, String(cause))
          assert.equal(cause.subtype, 'forbidden')
          assert.equal(cause.message, 'Write refused')
          return true
        })
        assert.equal(parses, 0)
        assert.equal(uploads, 0)
        refuse = false
        detectorState.payload = null
        assert.equal(await fixture.count('documents'), 1)
        assert.deepEqual((await documents.get({ id, format: 'plain' })).title, 'Kept')
      })
    }
  }
})

// No hook of the resource's own reads the row here: file handling's upload alone
// keeps the patch's stored-row read, which answers a missing row before any upload
// (returning 'none', since a full response reads the row whatever the hooks).
describe(`Uploads to a missing record (${storageMode.mode})`, () => {
  let fixture, uploads
  const detectorState = { payload: null }
  before(async () => {
    const storage = { async upload () { uploads++; return '/uploads/photo.png' }, async delete () {} }
    fixture = await createConformanceFixture({
      createApi: knex => createFileUploadApi(knex, { storage, detectorState }),
      tables: { documents: 'file_documents' }
    })
  })
  beforeEach(async () => { uploads = 0; detectorState.payload = null; await fixture.reset() })
  after(async () => { await fixture?.close() })

  it('answers a patch of a missing document not_found without storing its file', async () => {
    let cleanups = 0
    const file = { filename: 'photo.png', mimetype: 'image/png', size: 1, data: Buffer.from('x'), cleanup: async () => { cleanups++ } }
    detectorState.payload = { fields: { title: 'Changed' }, files: { attachment: file } }
    const document = { data: { type: 'documents', id: '999999', attributes: {} } }
    await assert.rejects(fixture.api.resources.documents.patch({ id: '999999', document, format: 'jsonapi', returning: 'none' }), error => {
      const cause = originalCause(error)
      assert.ok(cause instanceof RestApiResourceError, String(cause))
      assert.equal(cause.subtype, 'not_found')
      return true
    })
    assert.equal(uploads, 0)
    assert.equal(cleanups, 1)
  })
})

describe(`File fields with value rules (${storageMode.mode})`, () => {
  let fixture, detectorState, uploaded, deleted
  const file = filename => ({ filename, mimetype: 'image/png', size: 1, data: Buffer.from('x') })
  const refusal = error => {
    const cause = originalCause(error)
    assert.ok(cause instanceof RestApiValidationError, String(cause))
    return cause.details.violations
  }
  before(async () => {
    detectorState = { payload: null }
    const storage = {
      async upload (upload) {
        const url = upload.filename.startsWith('elsewhere') ? `/elsewhere/${upload.filename}` : `/uploads/${upload.filename}`
        uploaded.push(url)
        return url
      },
      async delete (url) { deleted.push(url) }
    }
    fixture = await createConformanceFixture({
      createApi: knex => createFileUploadApi(knex, {
        storage,
        detectorState,
        fileFields: ['attachment', 'thumbnail', 'cover'],
        fileRules: {
          attachment: { validator: value => value.startsWith('/uploads/') ? undefined : 'must be an upload URL' },
          thumbnail: { enum: ['/uploads/t.png'] },
          cover: { length: 40 }
        }
      }),
      tables: { documents: 'file_documents' }
    })
  })
  beforeEach(async () => { uploaded = []; deleted = []; detectorState.payload = null; await fixture.reset() })
  after(async () => { await fixture?.close() })

  for (const method of ['post', 'put', 'patch']) {
    it(`${method} stores valid uploads and answers their URLs whatever the fields' rules`, async () => {
      const documents = fixture.api.resources.documents
      const id = method === 'post' ? undefined : (await documents.post({ document: { data: { type: 'documents', attributes: { title: 'Kept' } } }, format: 'jsonapi' })).data.id
      detectorState.payload = { fields: { title: 'Stored' }, files: { attachment: file('a.png'), thumbnail: file('t.png'), cover: file('c.png') } }
      const document = { data: { type: 'documents', ...(id ? { id } : {}), attributes: {} } }
      const written = await documents[method]({ ...(id ? { id } : {}), document, format: 'jsonapi', returning: 'full' })
      const urls = { attachment: '/uploads/a.png', thumbnail: '/uploads/t.png', cover: '/uploads/c.png' }
      assert.deepEqual(uploaded, Object.values(urls))
      assert.deepEqual(written.data.attributes, { title: 'Stored', ...urls })
      detectorState.payload = null
      const stored = await documents.get({ id: written.data.id, format: 'plain' })
      assert.deepEqual({ attachment: stored.attachment, thumbnail: stored.thumbnail, cover: stored.cover }, urls)
    })
  }

  it('refuses a stored URL that breaks the field\'s rule and deletes its file', async () => {
    detectorState.payload = { fields: { title: 'Elsewhere' }, files: { thumbnail: file('elsewhere.png') } }
    await assert.rejects(fixture.api.resources.documents.post({ document: { data: { type: 'documents', attributes: {} } }, format: 'jsonapi' }), error => {
      assert.deepEqual(refusal(error).map(({ field, rule }) => ({ field, rule })), [{ field: 'data.attributes.thumbnail', rule: 'ENUM_VALUE' }])
      return true
    })
    assert.deepEqual(uploaded, ['/elsewhere/elsewhere.png'])
    assert.deepEqual(deleted, uploaded)
    assert.equal(await fixture.count('documents'), 0)
  })

  it('refuses a stored URL the field\'s validator refuses, with its message, and deletes its file', async () => {
    detectorState.payload = { fields: { title: 'Elsewhere' }, files: { attachment: file('elsewhere.png') } }
    await assert.rejects(fixture.api.resources.documents.post({ document: { data: { type: 'documents', attributes: {} } }, format: 'jsonapi' }), error => {
      assert.deepEqual(refusal(error), [{ field: 'data.attributes.attachment', rule: 'CUSTOM_VALIDATOR_FAILED', message: 'must be an upload URL' }])
      return true
    })
    assert.deepEqual(uploaded, ['/elsewhere/elsewhere.png'])
    assert.deepEqual(deleted, uploaded)
    assert.equal(await fixture.count('documents'), 0)
  })

  it('still applies the rules to a string the client sends, pending-file markers included', async () => {
    for (const thumbnail of ['https://attacker.example/x.png', `pending-file:${randomUUID()}`]) {
      await assert.rejects(fixture.api.resources.documents.post({ document: { data: { type: 'documents', attributes: { title: 'Sent', thumbnail } } }, format: 'jsonapi' }), error => {
        assert.deepEqual(refusal(error).map(({ field, rule }) => ({ field, rule })), [{ field: 'data.attributes.thumbnail', rule: 'ENUM_VALUE' }])
        return true
      }, thumbnail)
    }
    assert.deepEqual(uploaded, [])
    assert.equal(await fixture.count('documents'), 0)
  })
})

describe(`Upload error HTTP classification (${storageMode.mode})`, () => {
  let fixture, server, baseUrl, failure, uploadCalls
  before(async () => {
    const app = express()
    fixture = await createConformanceFixture({
      createApi: knex => createFileUploadApi(knex, {
        app,
        storage: { upload: async () => { uploadCalls++; throw failure }, delete: async () => {} }
      }),
      tables: { documents: 'file_documents' }
    })
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    baseUrl = `http://127.0.0.1:${server.address().port}`
  })
  beforeEach(async () => { uploadCalls = 0; await fixture.reset() })
  after(async () => {
    try {
      if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    } finally { await fixture?.close() }
  })
  for (const [name, error, status] of [
    ['unexpected storage error', new Error('Storage unavailable'), 500],
    ['null storage error', null, 500],
    ['typed access error', new RestApiResourceError('Upload forbidden', { subtype: 'forbidden' }), 403],
    ['invalid MIME input', new Error('Upload must not run'), 422]
  ]) {
    it(`returns ${status} for ${name}`, async () => {
      failure = error
      const form = new FormData()
      form.set('title', 'Document')
      form.set('attachment', new Blob(['x'], { type: status === 422 ? 'text/plain' : 'image/png' }), 'attachment.png')
      const response = await fetch(`${baseUrl}/api/documents`, { method: 'POST', body: form })
      assert.equal(response.status, status)
      const body = await response.json()
      assert.equal(body.errors[0].status, String(status))
      assert.equal(uploadCalls, status === 422 ? 0 : 1)
      assert.equal(await fixture.count('documents'), 0)
    })
  }
})
