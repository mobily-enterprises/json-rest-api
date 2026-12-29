import { formatDiagnosticValue } from '../../lib/error-formatter.js'
import { assertFieldNameMap } from './lib/querying-writing/field-utils.js'

export const QueryProjectionsPlugin = {
  name: 'query-projections',
  dependencies: ['rest-api'],

  install ({ addHook, log }) {
    // The query fields removed from one record's input attributes.
    const stripRecord = (inputRecord, queryFields) => {
      const inputAttributes = inputRecord?.data?.attributes
      const stripped = []
      if (!inputAttributes || typeof inputAttributes !== 'object' || Array.isArray(inputAttributes)) return stripped
      for (const fieldName of Object.keys(queryFields)) {
        if (Object.hasOwn(inputAttributes, fieldName)) {
          delete inputAttributes[fieldName]
          stripped.push(fieldName)
        }
      }
      return stripped
    }
    const fieldsOf = ({ scopeName, scope, scopes }) => scopes?.[scopeName]?.vars?.schemaInfo?.queryFields || scope?.vars?.schemaInfo?.queryFields || {}

    // This warning is advisory; a failing sink must not reject the write.
    const warn = async ({ operation, scopeName, rows, fields }) => {
      try {
        await log?.warn?.('Query projection input fields ignored', formatDiagnosticValue({
          operation,
          scopeName,
          phase: 'beforeSchemaValidate',
          ...(rows === undefined ? {} : { rows }),
          fieldCount: fields.length,
          fields
        }))
      } catch {}
    }

    const stripQueryFieldInput = async ({ context, scopeName, scope, scopes }) => {
      const stripped = stripRecord(context?.inputRecord, fieldsOf({ scopeName, scope, scopes }))
      if (stripped.length > 0) await warn({ operation: context.method, scopeName, fields: stripped })
    }

    addHook('schema:enrich', 'declare-query-projections', {}, ({ context }) => {
      const fields = context.scopeOptions.queryFields ?? {}
      assertFieldNameMap(fields, `query fields in '${context.scopeName}'`)
      context.queryFields = fields && typeof fields === 'object' && !Array.isArray(fields) ? { ...fields } : fields
    })

    addHook('beforeSchemaValidate', 'strip-query-field-input', { batch: true }, stripQueryFieldInput)
    // Batch form: strip query fields from every row of a many-row write, with
    // one warning naming every field stripped and the number of rows they came from.
    const stripEveryRow = async ({ context, scopeName, scopes }) => {
      const queryFields = fieldsOf({ scopeName, scopes })
      const fields = new Set()
      let rows = 0
      for (const inputRecord of context.inputRecords) {
        const stripped = stripRecord(inputRecord, queryFields)
        if (!stripped.length) continue
        rows++
        for (const field of stripped) fields.add(field)
      }
      if (rows) await warn({ operation: context.method, scopeName, rows, fields: [...fields] })
    }
    addHook('beforeProcessingPostMany', 'strip-query-field-input-post-many', {}, stripEveryRow)
    addHook('beforeProcessingPatchMany', 'strip-query-field-input-patch-many', {}, stripEveryRow)
  }
}
