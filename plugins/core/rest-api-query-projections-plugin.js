import { assertFieldNameMap } from './lib/querying-writing/field-utils.js'

// Query fields are output-only: write input naming one is refused by the rest-api
// attribute validation, as computed-field input is.
export const QueryProjectionsPlugin = {
  name: 'query-projections',
  dependencies: ['rest-api'],

  install ({ addHook }) {
    addHook('schema:enrich', 'declare-query-projections', {}, ({ context }) => {
      const fields = context.scopeOptions.queryFields ?? {}
      assertFieldNameMap(fields, `query fields in '${context.scopeName}'`)
      context.queryFields = fields && typeof fields === 'object' && !Array.isArray(fields) ? { ...fields } : fields
    })
  }
}
