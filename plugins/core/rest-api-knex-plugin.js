import { createOrdinaryDataHelpers } from './lib/storage/ordinary-data-helpers.js'
import { createManyRowDataHelpers } from './lib/storage/many-row-data-helpers.js'
import { createKnexTransaction } from '../../lib/knex-transaction.js'
import { createEnhancedLogger } from '../../lib/enhanced-logger.js'
import { throwMissingPackage } from '../../lib/missing-package.js'
import { createSchema } from 'json-rest-schema'
import { assertNoTopLevelTableMetadata, createKnexTable, addKnexFields, alterKnexFields, generateKnexMigration, generateKnexMigrationDiff, MIGRATION_DIFF_OPTIONS } from './lib/dbTablesOperations.js'
import { introspectKnexTableSnapshot } from './lib/dbIntrospection.js'
import { polymorphicFiltersHook, crossTableFiltersHook, basicFiltersHook } from './lib/querying/knex-query-helpers.js'
import { assertSupportedKnexClient, getDatabaseCapabilities, observingCapabilities } from './lib/querying-writing/database-capabilities.js'
import { createStorageAdapterLookup } from './lib/storage/storage-adapter.js'
import { assertWritableKnexColumns } from './lib/storage/storage-mapping.js'
import { assertFieldNameMap, requireFieldMap } from './lib/querying-writing/field-utils.js'
import { assertTableUniqueOptions } from './lib/anyapi/unique-declaration.js'
import { asUniqueViolationError, givenValues, uniqueViolationOf, violatedUniqueKey } from './lib/storage/unique-violation.js'
import { foreignKeyRefusal, violatedForeignKey } from './lib/storage/foreign-key-violation.js'
import { keepWriteOutcome } from '../../lib/error-context.js'

const UNIQUE_WRITE_METHODS = ['post', 'put', 'patch', 'postMany', 'patchMany', 'patchWhereIds', 'patchWhere']
const DELETE_METHODS = ['delete', 'deleteMany', 'deleteWhere']
const RELATIONSHIP_WRITE_METHODS = ['postRelationship', 'patchRelationship', 'deleteRelationship']

export const RestApiKnexPlugin = {
  name: 'rest-api-knex',
  dependencies: ['rest-api'],

  async install ({ helpers, pluginOptions, api, log, scopes, addHook, addResourceMethod }) {
    // Resources added earlier never have their storage columns checked.
    if (Object.keys(scopes).length) {
      throw new Error(`RestApiKnexPlugin must be installed before resources: ${Object.keys(scopes).join(', ')}; install the storage plugin, then call addResource`)
    }
    log = createEnhancedLogger(log)
    try {
      await import('knex')
    } catch (error) {
      throwMissingPackage('knex', 'rest-api-knex',
        'Knex.js is required for database operations. This is a peer dependency that allows you to control the version.', error)
    }

    const knexOptions = pluginOptions || {}
    const knex = knexOptions.knex
    assertSupportedKnexClient(knex)

    api.knex = {
      instance: knex,
      helpers: {}
    }

    const getScopeStorageAdapter = createStorageAdapterLookup({
      knex,
      getResource: scopeName => api.resources?.[scopeName] || scopes?.[scopeName]
    })

    api.knex.helpers.getStorageAdapter = getScopeStorageAdapter
    helpers.getStorageAdapter = getScopeStorageAdapter

    // The table resource a table name is stored in, if any.
    const resourceOfTable = table => table === undefined
      ? undefined
      : Object.keys(scopes).find(name => {
        const adapter = getScopeStorageAdapter(name)
        return adapter && !adapter.isCanonical() && adapter.getTableName().split('.').pop() === table
      })

    // The belongs-to link a write gave through `column`: its target type, its
    // relationship, and the id one record gave it (the record whose link is
    // `value` in a many-row write, its row too).
    const linkOf = (scope, params, column, value) => {
      const adapter = getScopeStorageAdapter(scope.name)
      const structure = scope.vars.schemaInfo.schemaStructure || {}
      const [field, definition] = Object.entries(structure)
        .find(([name, candidate]) => candidate?.belongsTo && adapter.translateColumn(name) === column) ?? []
      if (!field) return undefined
      const link = { type: definition.belongsTo, ...(typeof definition.as === 'string' ? { relationship: definition.as } : {}) }
      const input = params?.document?.data ?? params?.data
      const given = givenValues(params, field, structure)
        .filter(({ value: id }) => id !== undefined && id !== null && typeof id !== 'object' && (value === undefined || String(id) === String(value)))
      if (given.length !== 1) return link
      return { ...link, id: given[0].value, ...(Array.isArray(input) ? { index: given[0].index } : {}) }
    }

    // A write that broke a unique key fails with RestApiUniqueViolationError
    // naming its field (`id` for the primary key), or its fields when it has
    // several, as on AnyAPI storage, and the row of a many-row write that gave
    // them; another unique index of the table names none. A write that broke a foreign key fails as a reference or link refusal.
    const reportConstraintViolations = scope => {
      for (const name of [...UNIQUE_WRITE_METHODS, ...DELETE_METHODS, ...RELATIONSHIP_WRITE_METHODS]) {
        const method = scope[name]
        if (typeof method !== 'function') continue
        scope[name] = async function (params = {}, context = {}) {
          try {
            return await method.call(this, params, context)
          } catch (error) {
            const fields = violatedUniqueKey(error, scope.vars.schemaInfo, getScopeStorageAdapter(scope.name))
            if (fields !== undefined) {
              throw asUniqueViolationError(error, uniqueViolationOf(params, fields, { resourceType: scope.name, schemaInfo: scope.vars.schemaInfo }))
            }
            const foreignKey = violatedForeignKey(error)
            if (foreignKey === undefined) throw error
            throw keepWriteOutcome(error, foreignKeyRefusal(foreignKey, {
              resourceType: scope.name,
              resourceId: params?.id,
              deletes: DELETE_METHODS.includes(name),
              resourceOfTable,
              link: (column, value) => linkOf(scope, params, column, value),
              batch: Array.isArray(params?.document?.data ?? params?.data)
            }))
          }
        }
      }
    }

    addHook('resource:added', 'validate-knex-storage-columns', { afterFunction: 'compileResourceSchemas' }, ({ context }) => {
      assertWritableKnexColumns(context.vars.schemaInfo.storageInfo)
      assertTableUniqueOptions(context.vars.schemaInfo.schemaStructure, context.scopeName)
      reportConstraintViolations(api.resources[context.scopeName])
    })

    const buildScopeTableSchema = (vars = {}) => {
      const schemaStructure = vars.schemaInfo?.schemaStructure || {}
      const filteredSchema = {}

      for (const [fieldName, fieldDef] of Object.entries(schemaStructure)) {
        if (!fieldDef.virtual) filteredSchema[fieldName] = fieldDef
      }

      return {
        structure: filteredSchema,
        storage: vars.schemaInfo?.storage,
        relationships: vars.schemaInfo?.schemaRelationships || {},
        indexes: vars.schemaInfo?.indexes || [],
        foreignKeys: vars.schemaInfo?.foreignKeys || [],
        checkConstraints: vars.schemaInfo?.checkConstraints || []
      }
    }

    api.knex.capabilities = await getDatabaseCapabilities(knex, log)
    const { dbInfo, windowFunctions } = api.knex.capabilities

    log.info('Database capabilities detected:', {
      database: dbInfo.client,
      version: dbInfo.version,
      windowFunctions
    })

    const queryHookDependencies = { log, scopes, knex, getStorageAdapter: getScopeStorageAdapter }

    // Relationship joins must precede basic filters so column names are qualified.
    addHook('knexQueryFiltering', 'polymorphicFiltersHook', {},
      async (hookParams) => polymorphicFiltersHook(hookParams, queryHookDependencies)
    )

    addHook('knexQueryFiltering', 'crossTableFiltersHook', {},
      async (hookParams) => crossTableFiltersHook(hookParams, queryHookDependencies)
    )

    addHook('knexQueryFiltering', 'basicFiltersHook', {},
      async (hookParams) => basicFiltersHook(hookParams, queryHookDependencies)
    )

    addHook('release', 'releaseHook', {},
      async ({ api }) => api.knex.instance.destroy()
    )

    addResourceMethod('createKnexTable', async ({ vars, scopeOptions }) => {
      const tableSchemaInstance = buildScopeTableSchema(vars)
      await createKnexTable(api.knex.instance, vars.schemaInfo, tableSchemaInstance, scopeOptions)
    })

    addResourceMethod('introspectKnexTableSnapshot', async ({ vars }) => {
      return introspectKnexTableSnapshot(api.knex.instance, {
        tableName: vars.schemaInfo.tableName,
        idColumn: vars.schemaInfo.idProperty
      })
    })

    addResourceMethod('generateKnexMigration', async ({ vars, scopeOptions }) => {
      return generateKnexMigration(
        vars.schemaInfo.tableName,
        buildScopeTableSchema(vars),
        {
          ...scopeOptions,
          idProperty: vars.schemaInfo.idProperty,
          dialect: api.knex.instance?.client?.config?.client
        }
      )
    })

    addResourceMethod('generateKnexMigrationDiff', async ({ vars, params, scopeOptions }) => {
      for (const name of Object.keys(params || {})) {
        if (name === 'options') continue
        throw new TypeError(MIGRATION_DIFF_OPTIONS.includes(name)
          ? `generateKnexMigrationDiff takes '${name}' inside options: generateKnexMigrationDiff({ options: { ${name} } }).`
          : `Unknown generateKnexMigrationDiff parameter '${name}'; the method takes only options: { ${MIGRATION_DIFF_OPTIONS.filter(option => !['dialect', 'idProperty', 'storage'].includes(option)).join(', ')} }.`)
      }
      const snapshot = await introspectKnexTableSnapshot(api.knex.instance, {
        tableName: vars.schemaInfo.tableName,
        idColumn: vars.schemaInfo.idProperty
      })

      return generateKnexMigrationDiff(
        vars.schemaInfo.tableName,
        snapshot,
        buildScopeTableSchema(vars),
        {
          // The timestamp columns createKnexTable added for the resource.
          timestamps: Boolean(scopeOptions?.timestamps),
          ...(params?.options || {}),
          idProperty: vars.schemaInfo.idProperty,
          dialect: snapshot.dialect || api.knex.instance?.client?.config?.client
        }
      )
    })

    addResourceMethod('alterKnexFields', async ({ vars, params }) => {
      assertNoTopLevelTableMetadata(params, 'alterKnexFields')
      requireFieldMap(params, 'alterKnexFields')

      await alterKnexFields(
        api.knex.instance,
        vars.schemaInfo.tableName,
        { structure: params.fields },
        { storage: vars.schemaInfo.storage, ...params.options, idProperty: vars.schemaInfo.idProperty }
      )
    })

    addResourceMethod('addKnexFields', async ({ vars, scopeName, params }) => {
      assertNoTopLevelTableMetadata(params, 'addKnexFields')
      requireFieldMap(params, 'addKnexFields')
      assertFieldNameMap(params.fields, `added fields in '${scopeName}'`)
      const partialTableSchema = createSchema(params.fields)

      await addKnexFields(
        api.knex.instance,
        vars.schemaInfo.tableName,
        partialTableSchema,
        { storage: vars.schemaInfo.storage, idProperty: vars.schemaInfo.idProperty }
      )
    })

    /** @type {import('../../lib/transaction-types.js').TransactionFactory} */
    helpers.newTransaction = context => createKnexTransaction(knex, context)

    // Capabilities the start could not observe are observed again by the next call.
    Object.assign(helpers, observingCapabilities({
      ...createOrdinaryDataHelpers({ api, scopes, knex, log, getScopeStorageAdapter }),
      ...createManyRowDataHelpers({ api, scopes, log, getScopeStorageAdapter })
    }, api.knex.capabilities))

    log.info('RestApiKnexPlugin installed - basic CRUD operations ready')
  }
}
