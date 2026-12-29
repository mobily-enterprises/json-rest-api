import { getForeignKeyFields } from './lib/querying-writing/field-utils.js'
import { checkOption, givenOptions, isBoolean, isStringArray, rejectUnknownOptions } from '../../lib/plugin-options.js'

export const LabelPlugin = {
  name: 'rest-api-label',
  dependencies: ['rest-api'],

  /**
   * Install the label plugin (adds a computed 'label' attribute to all resources)
   * @param {object} deps Injected dependencies from json-rest-api
   * @param {function} deps.addHook - Register hooks
   * @param {object} deps.pluginOptions - Plugin options
   */
  async install ({ addHook, api, pluginOptions = {} }) {
    rejectUnknownOptions('LabelPlugin', pluginOptions, ['preferNameFields', 'disable'])
    checkOption('LabelPlugin', 'preferNameFields', pluginOptions.preferNameFields, isStringArray, "an array of field names such as ['name', 'title']")
    checkOption('LabelPlugin', 'disable', pluginOptions.disable, isBoolean, 'true or false')
    // Labels are added while a resource's schema compiles, so resources declared earlier would silently get none.
    const declared = Object.keys(api.resources)
    if (declared.length) {
      throw new Error(`Install LabelPlugin before declaring resources: resources declared earlier get no label (already declared: ${declared.join(', ')})`)
    }
    const opts = {
      preferNameFields: ['name', 'title'],
      disable: false,
      ...givenOptions(pluginOptions)
    }

    function labelFields (fields, searchSchema, idProperty, relationships) {
      const relationshipFields = getForeignKeyFields(fields, relationships)
      const publicField = name => {
        const field = fields[name]
        return Object.hasOwn(fields, name) && name !== idProperty && !relationshipFields.has(name) && !field.hidden && !field.normallyHidden && !field.virtual
      }
      const byGlobal = Object.entries(searchSchema || {})
        .filter(([, field]) => field.globalSearch)
        .map(([name, field]) => field.actualField || name)
        .find(publicField)
      const strings = Object.keys(fields).filter(name => publicField(name) && fields[name].type === 'string')
      return [...new Set([byGlobal, ...opts.preferNameFields.filter(name => strings.includes(name)), strings[0]].filter(Boolean))]
    }

    addHook(
      'computedSchema:enrich',
      'rest-api-label:inject-computed',
      {},
      ({ context }) => {
        if (opts.disable) return
        const { fields, schemaStructure, searchSchemaStructure, schemaRelationships, idProperty } = context

        // Respect explicit label already defined by resource
        if (Object.hasOwn(fields, 'label') || Object.hasOwn(schemaStructure, 'label')) return

        const candidates = labelFields(schemaStructure, searchSchemaStructure, idProperty, schemaRelationships)

        fields.label = {
          type: 'string',
          computed: true,
          dependencies: candidates,
          compute: ({ attributes, id }) => {
            for (const field of candidates) {
              if (attributes?.[field] != null) return String(attributes[field])
            }
            return String(id ?? '')
          }
        }
      }
    )
  }
}
