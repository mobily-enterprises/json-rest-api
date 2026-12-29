import { createHash } from 'node:crypto'
import { calculatePosition, getInitialPosition, isValidPosition } from './lib/fractional-positioning.js'
import { createStorageAdapter } from './lib/storage/storage-adapter.js'
import { listKnexIndexKeyColumns, readKnexColumnCollation, readKnexMysqlCharacterColumns } from './lib/dbIntrospection.js'
import { ANYAPI_NAME_LENGTH, ensureIndexes } from './lib/anyapi/schema-utils.js'
import { getStorageColumn } from './lib/storage/storage-mapping.js'
import { applyDatabaseReadOptions, databaseIdentityExpression } from './lib/querying-writing/database-value-normalizers.js'
import { databaseFamily } from './lib/querying-writing/database-capabilities.js'
import { RestApiBulkWriteUnsupportedError, RestApiPositionMaintenanceError } from '../../lib/rest-api-errors.js'
import { errorMessage, getOperationDiagnosticContext, isRestApiError } from '../../lib/error-context.js'
import { createEnhancedLogger } from '../../lib/enhanced-logger.js'
import { checkOption, givenOptions, isBoolean, isNonEmptyString, isStringArray, rejectUnknownOptions } from '../../lib/plugin-options.js'

const lockTable = 'json_rest_api_positioning_locks'
// The most bytes an InnoDB index key may hold (DYNAMIC rows, 16 KiB pages).
const innodbKeyBytes = 3072

async function createLockTable (knex) {
  if (await knex.schema.hasTable(lockTable)) return
  try {
    await knex.schema.createTable(lockTable, table => table.string('resource', 64).primary())
  } catch (error) {
    // Another application process may have initialized the same database.
    if (await knex.schema.hasTable(lockTable)) return
    throw new Error(`Positioning could not create its ${lockTable} table (${errorMessage(error)}). ` +
      `Create it before start-up, in a deployment migration run by an account that may create tables: knex.schema.createTable('${lockTable}', table => { table.string('resource', 64).primary() }); ` +
      'this account then needs only read and write access to it', { cause: error })
  }
}

// Keys compare bytewise. On a column whose collation already orders that way the
// plain column is compared, so an index on (groups..., position) serves the
// neighbour reads; an expression would make each of them scan and sort the group.
function positionExpression (knex, column, bytewise) {
  const client = knex.client.config.client
  if (bytewise) return column
  if (client === 'pg' || client === 'postgresql') return knex.raw('?? COLLATE "C"', [column])
  if (client === 'mysql2' || client === 'mysql') return knex.raw('BINARY ??', [column])
  return knex.raw('?? COLLATE BINARY', [column])
}

const startsWith = (columns, prefix) => prefix.every((column, index) => columns[index] === column)

const POSITIONING_OPTIONS = ['field', 'filters', 'excludeResources', 'beforeIdField', 'defaultPosition', 'strategy', 'autoIndex']

// A mistyped filters would put every group in one ordering; a string excludeResources would match by substring.
function checkPositioningOptions (options) {
  rejectUnknownOptions('PositioningPlugin', options, POSITIONING_OPTIONS)
  for (const name of ['field', 'beforeIdField']) {
    checkOption('PositioningPlugin', name, options[name], isNonEmptyString, 'a non-empty field name')
  }
  checkOption('PositioningPlugin', 'filters', options.filters, isStringArray, "an array of field names such as ['status']")
  checkOption('PositioningPlugin', 'excludeResources', options.excludeResources, isStringArray, 'an array of resource names')
  checkOption('PositioningPlugin', 'autoIndex', options.autoIndex, isBoolean, 'true or false')
}

export const PositioningPlugin = {
  name: 'positioning',
  dependencies: ['rest-api', ['rest-api-knex', 'rest-api-anyapi-knex']],

  async install ({ api, addHook, vars, log, scopes, pluginOptions = {} }) {
    log = createEnhancedLogger(log)
    const knex = api.knex?.instance
    if (!knex) throw new Error('Positioning requires Knex storage')
    if (Object.hasOwn(pluginOptions, 'rebalanceThreshold')) throw new Error('rebalanceThreshold is not supported; automatic rebalancing is not implemented')
    checkPositioningOptions(pluginOptions)
    const config = {
      field: 'position',
      filters: [],
      excludeResources: ['system_migrations', 'system_logs'],
      beforeIdField: 'beforeId',
      defaultPosition: 'last',
      strategy: 'fractional',
      autoIndex: true,
      ...givenOptions(pluginOptions)
    }
    if (config.strategy !== 'fractional') throw new Error("Positioning supports only the 'fractional' strategy")
    if (!['first', 'last'].includes(config.defaultPosition)) throw new Error("defaultPosition must be 'first' or 'last'")
    vars.positioning = config

    function enabled (scopeName) {
      return !config.excludeResources.includes(scopeName) && Boolean(scopes[scopeName]?.vars.schemaInfo?.schemaStructure?.[config.field])
    }

    function adapterFor (scopeName) {
      const scope = scopes[scopeName]
      scope.vars.storageAdapter ||= createStorageAdapter({ knex, schemaInfo: scope.vars.schemaInfo })
      return scope.vars.storageAdapter
    }

    function filterFields (schemaInfo) {
      return config.filters.map(name => {
        const field = schemaInfo.searchSchemaStructure?.[name]?.actualField ||
          Object.keys(schemaInfo.schemaStructure).find(key => schemaInfo.schemaStructure[key].as === name) || name
        if (!schemaInfo.schemaStructure[field]) throw new Error(`Unknown positioning group field '${name}'`)
        return { name, field }
      })
    }

    function validatePositionField (scopeName) {
      if (config.excludeResources.includes(scopeName)) return
      const schemaInfo = scopes[scopeName].vars.schemaInfo
      const definition = schemaInfo.schemaStructure[config.field]
      if (!definition || definition.type !== 'string') {
        throw new Error(`Resource '${scopeName}' must declare a string '${config.field}' field for positioning`)
      }
      if (definition.setter) throw new Error(`Positioning field '${config.field}' cannot have a setter`)
      filterFields(schemaInfo)
    }
    addHook('resource:added', 'validate-position-field', {}, ({ context }) => validatePositionField(context.scopeName))

    // The neighbour reads filter by the group fields and order by position.
    const indexFields = schemaInfo => [...new Set([...filterFields(schemaInfo).map(({ field }) => field), config.field])]
    const indexName = tableName => `idx_${tableName}_positioning`

    // Declared with the table, so createKnexTable and generated migrations build it
    // on a new table, where no rows wait on the build.
    function declarePositionIndex (scopeName, schemaInfo) {
      if (!config.autoIndex || api.anyapi || config.excludeResources.includes(scopeName)) return
      if (!schemaInfo.schemaStructure?.[config.field]) return
      let fields
      // validate-position-field reports an unknown group field once the resource is added.
      try { fields = indexFields(schemaInfo) } catch { return }
      const columns = fields.map(field => getStorageColumn(schemaInfo, field))
      const declaredColumns = index => (index.columns || []).map(column => schemaInfo.schemaStructure[column] ? getStorageColumn(schemaInfo, column) : column)
      const name = indexName(schemaInfo.tableName)
      if (schemaInfo.indexes.some(index => index.name === name || startsWith(declaredColumns(index), columns))) return
      schemaInfo.indexes.push({ name, columns: fields })
    }
    addHook('schema:compiled', 'declare-position-index', {}, ({ context }) => declarePositionIndex(context.scopeName, context.schemaInfo))

    // A table that exists already gets the index here, built without blocking its
    // writes: concurrently on PostgreSQL, in place on MySQL and MariaDB.
    async function addPositionIndex (context) {
      if (!enabled(context.scopeName) || !config.autoIndex) return
      const adapter = adapterFor(context.scopeName)
      const tableName = adapter.getTableName()
      const schemaInfo = scopes[context.scopeName].vars.schemaInfo
      const fields = indexFields(schemaInfo)
      let columns = fields.map(field => adapter.translateColumn(field))
      let name = indexName(tableName)
      const warn = async (message, error) => {
        try {
          await log.warn(message, {
            ...getOperationDiagnosticContext(context, { phase: 'positionIndex', method: 'addResource', backend: knex.client.config.client }), ...(error === undefined ? {} : { error })
          })
        } catch { /* Index creation is best-effort, including its diagnostics. */ }
      }
      const failed = error => warn(`Could not create positioning index for ${context.scopeName}: ${errorMessage(error)}`, error)
      if (adapter.isCanonical()) {
        // Plain string and JSON slots are text, which MySQL cannot index and other resources fill with long values.
        const plain = fields.filter((field, index) => /^(string|json)_\d+$/.test(columns[index]))
        if (plain.length) {
          return warn(`Positioning reads ${context.scopeName} by (${fields.join(', ')}), but AnyAPI keeps ${plain.join(', ')} in a plain slot, which has no index: each positioned write reads and sorts its whole group. Declare ${plain.join(', ')} indexed: true (moveAnyApiFieldSlot moves a stored field)`)
        }
        // Every resource shares the table, so resources whose fields sit in the same slots share the index.
        const { tenantColumn, resourceColumn } = schemaInfo.descriptor.canonical
        columns = [tenantColumn, resourceColumn, ...columns]
        name = `${tableName}_positioning_${createHash('sha256').update(columns.join(',')).digest('hex').slice(0, 12)}`
      } else if (!await knex.schema.hasTable(tableName)) return
      let indexes
      try {
        indexes = await listKnexIndexKeyColumns(knex, tableName)
      } catch (error) {
        return failed(error)
      }
      if (indexes.some(index => index.valid && startsWith(index.columns, columns))) return
      const named = indexes.find(index => index.name === name)
      if (named?.valid) {
        return warn(`Positioning index ${name} on ${tableName} has columns (${named.columns.join(', ')}), but positioning reads ${context.scopeName} by (${columns.join(', ')}); replace it through a reviewed migration`)
      }
      if (adapter.isCanonical() && databaseFamily(knex) === 'mysql') {
        // A key too long for InnoDB would fail to build at every start, so it is not tried.
        let characters
        try { characters = await readKnexMysqlCharacterColumns(knex, tableName, columns) } catch (error) { return failed(error) }
        const keyBytes = narrow => columns.reduce((total, column, index) => {
          const character = characters.get(column)
          if (!character) return total + 8
          // tenant_id and resource lead the key; an older table keeps them wider than new installs.
          return total + (narrow && index < 2 ? Math.min(character.length, ANYAPI_NAME_LENGTH) * (character.bytes / character.length) : character.bytes)
        }, 0)
        const bytes = keyBytes(false)
        if (bytes > innodbKeyBytes) {
          const fix = keyBytes(true) <= innodbKeyBytes
            ? `; ${tableName}.${columns[0]} and ${columns[1]} predate the VARCHAR(${ANYAPI_NAME_LENGTH}) layout, so run narrowAnyApiKeyColumns(knex) from a migration and start again`
            : ''
          return warn(`Positioning reads ${context.scopeName} by (${columns.join(', ')}) of ${tableName}, whose key takes up to ${bytes} bytes, over the ${innodbKeyBytes} an InnoDB index key holds, so no index is built: each positioned write reads its whole group${fix}`)
        }
      }
      try {
        await ensureIndexes(knex, tableName, [{ name, columns }], { online: true })
      } catch (error) {
        await failed(error)
      }
    }
    addHook('resource:added', 'add-position-index', { afterFunction: 'validate-position-field' }, ({ context }) => addPositionIndex(context))

    // Whether each position column orders bytewise, read once per column.
    const bytewiseColumns = new Map()
    async function comparesBytewise (db, scopeName, tableName, column) {
      if (databaseFamily(knex) === 'sqlite') return false
      const key = `${tableName}.${column}`
      if (bytewiseColumns.has(key)) return bytewiseColumns.get(key)
      const collation = await readKnexColumnCollation(db, tableName, column)
      const bytewise = collation?.bytewise === true
      bytewiseColumns.set(key, bytewise)
      if (collation && !bytewise) {
        try {
          await log.warn(`Positioning compares ${tableName}.${column} bytewise, but its collation is ${collation.collation}, so no index on the column serves the neighbour reads of ${scopeName}: each positioned write reads and sorts its whole group. Give the column a bytewise collation (PostgreSQL "C", MySQL utf8mb4_bin)`)
        } catch { /* The warning is advisory. */ }
      }
      return bytewise
    }

    addHook('beforeProcessing', 'lock-position-resource', { batch: true }, async ({ context, scopeName }) => {
      if (!enabled(scopeName)) return
      const adapter = adapterFor(scopeName)
      const descriptor = context.schemaInfo.descriptor
      const resource = createHash('sha256').update(JSON.stringify([
        adapter.getTableName(), descriptor?.tenant, descriptor?.resource
      ])).digest('hex')
      const transaction = context.transaction
      // A row write holds the resource lock until transaction completion, including
      // empty groups, and rejects stale PostgreSQL repeatable-read snapshots.
      await transaction(lockTable).insert({ resource }).onConflict('resource').merge(['resource'])
      context.positioningBeforeId = undefined
      const attributes = context.inputRecord?.data?.attributes
      if (context.method === 'put' && attributes && typeof attributes === 'object' && !Array.isArray(attributes)) {
        // PUT checks replacement completeness before schema hooks; position is
        // managed here and replaced with its current/calculated value before storage.
        attributes[config.field] = getInitialPosition()
      }
    })

    addHook('beforeSchemaValidate', 'process-beforeid', { batch: true }, ({ context, scopeName }) => {
      if (!enabled(scopeName)) return
      const attributes = context.inputRecord.data.attributes || {}
      context.positioningBeforeId = attributes[config.beforeIdField]
      delete attributes[config.beforeIdField]
      delete attributes[config.field]
    })

    async function calculateAndSetPosition ({ context, scopeName }) {
      if (!enabled(scopeName)) return
      const adapter = adapterFor(scopeName)
      const schemaInfo = context.schemaInfo
      const attributes = context.inputRecord.data.attributes ||= {}
      const transaction = context.transaction
      const idColumn = adapter.getIdColumn()
      const positionColumn = adapter.translateColumn(config.field)
      const isCreate = context.method === 'post' || context.isCreate === true
      const fields = filterFields(schemaInfo)
      const columns = Object.fromEntries([config.field, ...fields.map(({ field }) => field)].map(field => {
        const column = adapter.translateColumn(field)
        return [column, databaseIdentityExpression(transaction, column)]
      }))
      const current = !isCreate && await applyDatabaseReadOptions(adapter.buildBaseQuery({ transaction })
        .where(idColumn, adapter.translateFilterValue('id', context.id)).forUpdate()).select(columns).first()
      let groupChanged = false
      const conditions = fields.map(({ name, field }) => {
        const oldValue = current ? adapter.getFieldValue(current, field) : null
        const value = Object.hasOwn(attributes, field) ? attributes[field] : oldValue
        const normalized = value == null ? null : adapter.translateFilterValue(name, value)
        const oldNormalized = oldValue == null ? null : adapter.translateFilterValue(name, oldValue)
        if (normalized !== oldNormalized) groupChanged = true
        return [adapter.translateColumn(field), normalized]
      })
      const oldPosition = current && adapter.getFieldValue(current, config.field)
      let beforeId = context.positioningBeforeId
      if (!isCreate && beforeId === undefined && !groupChanged && isValidPosition(oldPosition)) {
        attributes[config.field] = oldPosition
        return
      }
      if (beforeId === undefined) beforeId = config.defaultPosition === 'first' ? 'FIRST' : null
      if (!isCreate && beforeId !== null && String(beforeId) === String(context.id)) {
        if (!groupChanged && isValidPosition(oldPosition)) { attributes[config.field] = oldPosition; return }
        beforeId = null
      }

      const position = positionExpression(knex, positionColumn, await comparesBytewise(transaction, scopeName, adapter.getTableName(), positionColumn))
      const base = adapter.buildBaseQuery({ transaction }).forUpdate()
      for (const [column, value] of conditions) {
        if (value === null) base.whereNull(column)
        else base.where(column, value)
      }
      if (!isCreate) base.whereNot(idColumn, adapter.translateFilterValue('id', context.id))
      const select = query => adapter.selectColumns(query, { position: positionColumn })
      let target
      if (beforeId === 'FIRST') target = await select(base.clone()).orderBy(position, 'asc').first()
      else if (beforeId !== null) {
        try {
          // Placement targets obey the same visibility and read authorization as GET.
          await api.resources[scopeName].get({
            id: beforeId, transaction, format: 'jsonapi', queryParams: { fields: { [scopeName]: 'id' } }
          }, { ...context })
          target = await select(base.clone()).where(idColumn, adapter.translateFilterValue('id', beforeId)).first()
        } catch (error) {
          if (!isRestApiError(error) || error.subtype !== 'not_found') throw error
        }
      }
      const neighbor = target
        ? await select(base.clone()).where(position, '<', target.position).orderBy(position, 'desc').first()
        : await select(base.clone()).orderBy(position, 'desc').first()
      // Only an offline repair helps: the caller is told to retry later, the operator how to repair.
      const needsMaintenance = async (reason, repair) => {
        try {
          await log.error(`Positioning cannot place a row of ${scopeName}: ${repair}`, {
            ...getOperationDiagnosticContext(context, { phase: 'position', method: context.method, backend: knex.client.config.client }), reason
          })
        } catch { /* The refusal stands even when its diagnostic cannot be written. */ }
        return new RestApiPositionMaintenanceError({ resourceType: scopeName, field: config.field, reason })
      }
      const items = [neighbor, target].filter(Boolean)
      if (items.some(item => !isValidPosition(item.position))) {
        throw await needsMaintenance('invalid_key', `a neighbouring row's '${config.field}' value is not a valid fractional key. ` +
          'Repair the list offline: read every row of its position group, give the rows without a valid key new ones with getUnpositionedItems and assignInitialPositions ' +
          '(or renumber the whole group with rebalancePositions) and write them in a data migration while no positioned writes run')
      }
      const newPosition = calculatePosition(neighbor?.position, target?.position)
      const definition = schemaInfo.schemaStructure[config.field]
      const maximum = definition.maxLength || 255
      if (newPosition.length > maximum) {
        throw await needsMaintenance('key_too_long', `its new '${config.field}' key would be ${newPosition.length} characters long, over the field's maxLength of ${maximum}. ` +
          `Rebalance the list offline: read every row of its position group in position order, pass them to rebalancePositions(rows, '${config.field}', 0) and write the new keys in a data migration while no positioned writes run`)
      }
      attributes[config.field] = newPosition
    }

    // On a positioned resource a patch's stored-row read still answers a missing
    // or hidden row before any position is computed; elsewhere the hook does nothing.
    const unpositioned = scope => !enabled(scope?.name)
    for (const method of ['Post', 'Put', 'Patch']) {
      addHook(`beforeDataCall${method}`, `calculate-position-${method.toLowerCase()}`, { batch: true, recordBlind: unpositioned }, calculateAndSetPosition)
    }

    // Positions are computed per row against their neighbours: many-row writes
    // create no positioned rows and change no positions, nor groups, since a
    // row moved to another group needs a key there.
    const refusePositions = ({ context, scopeName }) => {
      if (!enabled(scopeName)) return
      if (context.method === 'postMany') {
        throw new RestApiBulkWriteUnsupportedError({
          resourceType: scopeName, operation: context.method, reason: 'it is positioned; create and move positioned rows with single writes'
        })
      }
      const schemaInfo = scopes[scopeName].vars.schemaInfo
      const groups = filterFields(schemaInfo)
      const fields = [config.field, config.beforeIdField, ...groups.map(({ field }) => field)]
      const relationships = groups.map(({ field }) => schemaInfo.schemaStructure[field].as).filter(Boolean)
      // Refused before any row is read, so a value equal to the stored one counts too.
      const sent = new Set(fields.filter(field => context.rawFields?.includes(field)))
      for (const record of context.inputRecords) {
        const attributes = record?.data?.attributes || {}
        const links = record?.data?.relationships || {}
        for (const field of fields) if (attributes[field] !== undefined) sent.add(field)
        for (const name of relationships) if (links[name] !== undefined) sent.add(name)
      }
      if (!sent.size) return
      const names = [...sent]
      const one = names.length === 1
      const list = one ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
      throw new RestApiBulkWriteUnsupportedError({
        resourceType: scopeName,
        operation: context.method,
        reason: `it is positioned and sets ${list}, which place${one ? 's' : ''} rows in their position list; ` +
          `a many-row write may not set ${one ? 'it' : 'them'}, even to the current value: omit ${one ? 'it' : 'them'} and move rows with single writes`
      })
    }
    addHook('beforeProcessingPostMany', 'refuse-positions-post-many', { guard: true }, refusePositions)
    addHook('beforeProcessingPatchMany', 'refuse-positions-patch-many', { guard: true }, refusePositions)
    addHook('beforeDataQuery', 'apply-position-sort', {}, ({ context, scopeName }) => {
      if (enabled(scopeName) && !context.queryParams.sort?.length) context.queryParams.sort = [config.field]
    })
    // Resources registered before the plugin get what the hooks give later ones: the
    // field checks (all of them first, so a refused setup creates no table or index) and the index.
    const existing = Object.keys(scopes)
    for (const scopeName of existing) validatePositionField(scopeName)
    await createLockTable(knex)
    for (const scopeName of existing) {
      declarePositionIndex(scopeName, scopes[scopeName].vars.schemaInfo)
      await addPositionIndex({ scopeName })
    }
    api.positioning = {
      getConfig: () => ({ ...config, filters: [...config.filters], excludeResources: [...config.excludeResources] }),
      isEnabled: enabled
    }
  }
}
