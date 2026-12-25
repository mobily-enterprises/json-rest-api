// @ts-check
import { createEnhancedLogger, enhanceLogger } from '../../lib/enhanced-logger.js'
import { formatDiagnosticValue, formatError, formatErrorSummary, readDiagnosticProperty } from '../../lib/error-formatter.js'

/** @param {unknown} failure */
export function checkDiagnosticLogger (failure) {
  const logger = createEnhancedLogger({ error: (...args) => Promise.resolve(args.length) }, {
    redactFields: /** @type {const} */ (['privateField']),
    schemaInfo: { outputFields: { privateField: { type: 'string', hidden: true } } }
  })
  const result = logger.logError('Operation failed', failure, { phase: 'write' })
  logger.logValidationError('Validation failed', failure)
  createEnhancedLogger(console).logError('Operation failed', failure)
  createEnhancedLogger({ error: (...args) => args.length, label: 'fixture' }).logError('Failed', failure)
  const patched = enhanceLogger({ error: (...args) => args.length, label: 'fixture' })
  patched.error(failure).toFixed()
  patched.label.toUpperCase()
  const warnings = createEnhancedLogger({ warn: (...args) => args.length })
  warnings.warn?.('Warning', failure)
  // @ts-expect-error TS2684 A warning-only logger has no guaranteed error writer.
  warnings.logError('Failure', failure)
  // @ts-expect-error TS18046 Writer results are unknown, not guaranteed promises.
  result.then(() => {})
  // @ts-expect-error TS2769 Level members must be callable.
  createEnhancedLogger({ warn: 'disabled' })
  // @ts-expect-error TS2769 Redaction field names are strings.
  createEnhancedLogger({}, { redactFields: [42] })
  // @ts-expect-error TS2769 Compiled visibility is boolean metadata.
  createEnhancedLogger({}, { schemaInfo: { outputFields: { secret: { hidden: 'yes' } } } })
  // @ts-expect-error TS2769 The wrapper does not forward a configurable depth limit.
  createEnhancedLogger({}, { maxDepth: 100 })
  // @ts-expect-error TS2345 Convenience metadata is an object.
  logger.logError('Failure', failure, 42)
  const formatted = formatError(failure, { redactFields: ['secret'] })
  if (formatted) formatErrorSummary(formatted)
  // @ts-expect-error TS18047 Falsy thrown values can produce null diagnostics.
  String(formatted.message)
  const diagnostic = formatDiagnosticValue(failure, { maxDepth: 2, redactFields: ['secret'] })
  // @ts-expect-error TS18049 Diagnostic serialization can return primitives, arrays or undefined.
  String(diagnostic.message)
  const knownError = formatError(new Error('Known'))
  // @ts-expect-error TS18049 Custom error serialization can change even the message's value type.
  knownError.message.toUpperCase()
  const property = readDiagnosticProperty(failure, 'message')
  // @ts-expect-error TS18046 A guarded property read still has an unknown value.
  property.toUpperCase()
  readDiagnosticProperty(['first'], 0)
  // @ts-expect-error TS2322 Formatter limits are numeric.
  formatDiagnosticValue(failure, { maxDepth: 'deep' })
}
