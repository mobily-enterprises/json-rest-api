/** File detection, uploads and cleanup tied to resource writes. */

import { RestApiBulkWriteUnsupportedError, RestApiValidationError } from '../../lib/rest-api-errors.js'
import { getOperationDiagnosticContext, wrapUnexpectedError } from '../../lib/error-context.js'
import { createEnhancedLogger } from '../../lib/enhanced-logger.js'
import { refusedFileRuleMessage } from './lib/querying-writing/field-types.js'
import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import { fileFieldByteLimits, fileFieldStreams } from './connectors/lib/multipart-helpers.js'

/** The value a file field holds from parsing until its upload in beforeDataCall. */
const PENDING_FILE_PREFIX = 'pending-file:'
// json-rest-schema applies these to string fields only.
const REFUSED_FILE_OPTIONS = ['maxLength', 'minLength', 'pattern']

export const FileHandlingPlugin = {
  name: 'file-handling',
  dependencies: ['rest-api'],

  install ({ addHook, scopes, log, api }) {
    const boundedLog = createEnhancedLogger(log)
    const fileFieldsBySchema = new WeakMap()

    const detectorRegistry = []

    /**
     * Register a file detector from a protocol plugin
     *
     * @param {Object} detector - The detector object
     * @param {string} detector.name - Name of the detector (e.g., 'http-multipart')
     * @param {Function} detector.detect - Function to check if this detector applies
     * @param {Function} detector.parse - Function to parse files from the request
     */
    api.rest.registerFileDetector = (detector) => {
      if (!detector || !detector.name || !detector.detect || !detector.parse) {
        throw new Error('File detector must have name, detect(), and parse() properties')
      }

      detectorRegistry.push(detector)
      boundedLog.debug(`Registered file detector: ${detector.name}`)
    }

    api.rest.fileDetectors = detectorRegistry

    const recordCleanupFailure = async (context, phase, field, error) => {
      const errors = context.cleanupErrors ||= []
      errors.push({ phase, field, error })
      try {
        await createEnhancedLogger(log, { schemaInfo: context.schemaInfo }).warn('File cleanup failed', {
          ...getOperationDiagnosticContext(context, { phase }), field, error
        })
      } catch (error) {
        errors.push({ phase: 'logging', during: phase, field, error })
      }
    }

    const cleanupParsedFiles = async (files = {}, context) => {
      for (const [field, file] of Object.entries(files)) {
        if (!file?.cleanup) continue

        try {
          await file.cleanup()
        } catch (error) {
          await recordCleanupFailure(context, 'temporaryFileCleanup', field, error)
        }
      }
    }

    const cleanupUploadedFiles = async (context) => {
      const uploads = context.fileHandlingUploads
      if (!uploads || uploads.length === 0) return

      const remaining = []
      for (const upload of uploads) {
        if (upload.transaction !== context.transaction || !upload.url || typeof upload.storage?.delete !== 'function') {
          remaining.push(upload)
          continue
        }

        try {
          await upload.storage.delete(upload.url)
        } catch (error) {
          remaining.push(upload)
          await recordCleanupFailure(context, 'uploadedFileCleanup', upload.field, error)
        }
      }
      context.fileHandlingUploads = remaining
    }

    const getFileFields = scopeName => {
      const schemaInfo = scopes[scopeName]?.vars?.schemaInfo
      if (!schemaInfo) return []
      const cached = fileFieldsBySchema.get(schemaInfo)
      if (cached) return cached

      const fileFields = []
      for (const [fieldName, fieldConfig] of Object.entries(schemaInfo.schemaStructure)) {
        if (fieldConfig?.type === 'file') {
          fileFields.push({
            field: fieldName,
            storage: fieldConfig.storage,
            accepts: fieldConfig.accepts || ['*'],
            maxSize: fieldConfig.maxSize,
            maxBytes: fieldConfig.maxSize === undefined ? undefined : parseSize(fieldConfig.maxSize)
          })
        }
      }
      fileFields.byteLimits = new Map(fileFields.filter(config => config.maxBytes !== undefined).map(config => [config.field, config.maxBytes]))
      fileFields.streamed = new Set(fileFields.filter(config => config.storage?.acceptsStream === true).map(config => config.field))
      fileFieldsBySchema.set(schemaInfo, fileFields)
      return fileFields
    }

    // File field settings fail the resource's registration, not its uploads.
    addHook('schema:compiled', 'validate-file-fields', {}, ({ context }) => {
      for (const [fieldName, fieldConfig] of Object.entries(context.schemaInfo.schemaStructure)) {
        if (fieldConfig?.type !== 'file') continue
        const where = `file field '${fieldName}' in resource '${context.scopeName}'`
        const refused = REFUSED_FILE_OPTIONS.find(option => fieldConfig[option] !== undefined)
        if (refused) {
          throw new Error(refusedFileRuleMessage(fieldName, `resource '${context.scopeName}'`, refused))
        }
        if (fieldConfig.maxSize !== undefined) {
          try {
            parseSize(fieldConfig.maxSize)
          } catch (error) {
            throw new Error(`Invalid maxSize of ${where}: ${error.message}. Use bytes or a size such as '10mb' (b, kb, mb, gb).`)
          }
        }
        const acceptsStream = fieldConfig.storage?.acceptsStream
        if (acceptsStream !== undefined && typeof acceptsStream !== 'boolean') {
          throw new Error(`acceptsStream of the storage of ${where} must be true or false, got ${acceptsStream === null ? 'null' : typeof acceptsStream}.`)
        }
        const { accepts } = fieldConfig
        if (accepts !== undefined && (!Array.isArray(accepts) || !accepts.every(pattern => typeof pattern === 'string'))) {
          throw new Error(`Invalid accepts of ${where}: use an array of MIME types such as ['image/*', 'application/pdf'], or ['*'].`)
        }
      }
    })

    const processFiles = async (scopeName, params, context) => {
      const fileFields = getFileFields(scopeName)
      if (fileFields.length === 0) return

      let parsed = null
      let detectorUsed = null

      for (const detector of detectorRegistry) {
        let matched
        try {
          matched = await detector.detect(params, context)
        } catch (error) {
          throw wrapUnexpectedError(error, {
            message: `File detector '${detector.name}' failed`,
            context: { scopeName, detector: detector.name, phase: 'fileDetection' }
          })
        }
        if (!matched) continue
        boundedLog.debug(`Detector '${detector.name}' matched for scope '${scopeName}'`)
        try {
          params[fileFieldByteLimits] = fileFields.byteLimits
          params[fileFieldStreams] = fileFields.streamed
          parsed = await detector.parse(params, context)
        } catch (error) {
          throw wrapUnexpectedError(error, {
            message: `File parser '${detector.name}' failed`,
            context: { scopeName, detector: detector.name, phase: 'fileParsing' }
          })
        } finally {
          delete params[fileFieldByteLimits]
          delete params[fileFieldStreams]
        }
        detectorUsed = detector.name
        break
      }

      if (!parsed) return

      const { fields = {}, files = {} } = parsed
      const pending = []

      try {
        boundedLog.debug(`Processing files with detector '${detectorUsed}'`)
        const fileNames = new Set(fileFields.map(config => config.field))
        for (const name of Object.keys(files)) {
          if (!fileNames.has(name)) throw new RestApiValidationError(`Unknown file field '${name}'`, { fields: [name] })
        }
        for (const fieldConfig of fileFields) {
          const file = files[fieldConfig.field]

          if (!file) continue

          // Validate mime type
          if (fieldConfig.accepts[0] !== '*') {
            // A detector may leave the type out; no pattern then matches.
            const mimetype = typeof file.mimetype === 'string' ? file.mimetype : ''
            const acceptable = fieldConfig.accepts.some(pattern => {
              if (pattern.endsWith('/*')) {
                // e.g., 'image/*'
                const prefix = pattern.slice(0, -2)
                return mimetype.startsWith(prefix + '/')
              }
              return mimetype === pattern
            })

            if (!acceptable) {
              throw new RestApiValidationError(
                `Invalid file type for field '${fieldConfig.field}'`,
                {
                  fields: [fieldConfig.field],
                  violations: [{
                    field: fieldConfig.field,
                    message: `Expected ${fieldConfig.accepts.join(' or ')}, got ${file.mimetype}`
                  }]
                }
              )
            }
          }

          // Validate file size
          if (fieldConfig.maxBytes !== undefined) {
            if (file.size > fieldConfig.maxBytes) {
              throw new RestApiValidationError(
                `File too large for field '${fieldConfig.field}'`,
                {
                  fields: [fieldConfig.field],
                  violations: [{
                    field: fieldConfig.field,
                    message: `Maximum size is ${fieldConfig.maxSize}, got ${formatSize(file.size)}`
                  }]
                }
              )
            }
          }

          if (!fieldConfig.storage) {
            throw new Error(`No storage configured for file field '${fieldConfig.field}'`)
          }

          // Stored only once the record-stage permission check has passed (beforeDataCall).
          const marker = `${PENDING_FILE_PREFIX}${randomUUID()}`
          Object.defineProperty(fields, fieldConfig.field, { value: marker, enumerable: true, writable: true, configurable: true })
          pending.push({ field: fieldConfig.field, storage: fieldConfig.storage, file, marker })
        }

        // Work on the canonical document, including calls using the plain format.
        context.inputRecord.data ||= { attributes: {} }
        context.inputRecord.data.attributes = { ...context.inputRecord.data.attributes, ...fields }
        context.fileHandlingPending = { scopeName, files, pending }
        context.pendingAttributes = Object.fromEntries(pending.map(({ field, marker }) => [field, marker]))
      } catch (error) {
        await cleanupParsedFiles(files, context)
        throw error
      }
    }

    // A write's parsed files are taken once: by their upload, or when its transaction ends without it.
    const takePendingFiles = context => {
      const state = context.fileHandlingPending
      context.fileHandlingPending = context.pendingAttributes = undefined
      return state
    }

    const uploadPendingFiles = async context => {
      const state = takePendingFiles(context)
      if (!state) return
      try {
        const attributes = context.inputRecord?.data?.attributes || {}
        for (const { field, storage, file, marker } of state.pending) {
          // A hook that replaced the marker decided the value; its file is not stored.
          if (attributes[field] !== marker) continue
          let storedUrl, stream
          try {
            // An adapter declaring acceptsStream reads the bytes from file.stream; any other gets the parsed file.
            if (storage.acceptsStream === true) {
              const { data, filepath, cleanup, ...described } = file
              stream = openFileStream(file, field)
              storedUrl = await storage.upload({ ...described, stream })
            } else storedUrl = await storage.upload(file)
          } catch (error) {
            throw wrapUnexpectedError(error, {
              message: `Failed to upload file for field '${field}'`,
              context: { scopeName: state.scopeName, field, phase: 'fileUpload' }
            })
          } finally {
            // Closes a temporary file the adapter did not read to its end, before the file's cleanup removes it.
            stream?.destroy()
          }
          const uploads = context.fileHandlingUploads ||= []
          uploads.push({ field, storage, url: storedUrl, transaction: context.transaction })
          boundedLog.debug(`Uploaded file for field '${field}'`)
          // Validation skipped the field's rules for the marker; they apply to the stored URL. A refusal
          // rolls the write back, which deletes the file.
          const { validatedValue, errors } = context.schemaInfo.schemaInstance.validateAt(field, { ...attributes, [field]: storedUrl })
          const [error] = Object.values(errors)
          if (error) {
            const violation = { field: `data.attributes.${field}`, rule: error.code || 'invalid_value', message: error.message }
            throw new RestApiValidationError('Schema validation failed for resource attributes', { fields: [violation.field], violations: [violation] })
          }
          attributes[field] = validatedValue
        }
      } finally {
        await cleanupParsedFiles(state.files, context)
      }
    }

    const discardPendingFiles = async context => {
      const state = takePendingFiles(context)
      if (state) await cleanupParsedFiles(state.files, context)
    }

    addHook('beforeProcessing', 'processFiles', { batch: true }, async ({ context }) => {
      if (!['post', 'put', 'patch'].includes(context.method)) return
      await processFiles(context.scopeName, context.params, context)
    })

    // On a resource with file fields a write's stored-row read answers a missing or
    // hidden row before anything is uploaded; elsewhere the hook has nothing to upload.
    const noFileFields = scope => !getFileFields(scope?.name).length
    addHook('beforeDataCall', 'uploadPendingFiles', { batch: true, recordBlind: noFileFields }, ({ context }) => uploadPendingFiles(context))

    // Uploads belong to one record each; many-row writes refuse rows that set file fields.
    const refuseFileFields = ({ context, scopeName }) => {
      const fileFields = getFileFields(scopeName)
      const set = fileFields.filter(field => context.rawFields?.includes(field.field) ||
        context.inputRecords.some(record => record?.data?.attributes?.[field.field] !== undefined))
      if (!set.length) return
      throw new RestApiBulkWriteUnsupportedError({
        resourceType: scopeName,
        operation: context.method,
        reason: `rows set file fields (${set.map(field => field.field).join(', ')}); upload files with single writes`
      })
    }
    addHook('beforeProcessingPostMany', 'refuse-file-fields-post-many', { guard: true }, refuseFileFields)
    addHook('beforeProcessingPatchMany', 'refuse-file-fields-patch-many', { guard: true }, refuseFileFields)

    addHook('afterRollback', 'cleanupUploadedFiles', { recordBlind: true }, async ({ context }) => {
      await discardPendingFiles(context)
      await cleanupUploadedFiles(context)
    })

    addHook('afterCommit', 'releaseUploadedFiles', { recordBlind: true }, async ({ context }) => {
      await discardPendingFiles(context)
      if (context.fileHandlingUploads) {
        context.fileHandlingUploads = context.fileHandlingUploads.filter(upload => upload.transaction !== context.transaction)
      }
    })

    boundedLog.info('File handling plugin initialized successfully')
  }
}

/** A parsed file's bytes as a stream: its temporary file, or its data. */
function openFileStream (file, field) {
  if (typeof file.filepath === 'string') return createReadStream(file.filepath)
  const { data } = file
  if (data === undefined || data === null) throw new Error(`File for field '${field}' has no data or filepath`)
  const whole = typeof data === 'string' || ArrayBuffer.isView(data)
  return Readable.from(whole ? [data] : data, { objectMode: false })
}

/**
 * Parse size string to bytes
 * @param {string} size - Size string like '10mb', '1.5GB'
 * @returns {number} Size in bytes
 */
function parseSize (size) {
  if (typeof size === 'number' && Number.isFinite(size) && size >= 0) return size
  if (typeof size !== 'string') throw new Error(`Invalid size format: ${String(size)}`)
  const units = {
    b: 1,
    kb: 1024,
    mb: 1024 * 1024,
    gb: 1024 * 1024 * 1024
  }

  const match = size.toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([a-z]+)$/)
  if (!match) {
    throw new Error(`Invalid size format: ${size}`)
  }

  const [, num, unit] = match
  const multiplier = units[unit]

  if (!multiplier) {
    throw new Error(`Unknown size unit: ${unit}`)
  }

  return parseFloat(num) * multiplier
}

/**
 * Format bytes to human readable size
 * @param {number} bytes - Size in bytes
 * @returns {string} Human readable size
 */
function formatSize (bytes) {
  const units = ['B', 'KB', 'MB', 'GB']
  let size = bytes
  let unitIndex = 0

  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024
    unitIndex++
  }

  return `${size.toFixed(1)}${units[unitIndex]}`
}
