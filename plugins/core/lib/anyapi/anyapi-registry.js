import { createKnexTransaction, readCommittedTransaction } from '../../../../lib/knex-transaction.js'
import { applyInsertReturning, databaseFamily, getDatabaseCapabilities } from '../querying-writing/database-capabilities.js'
import { DEFAULT_CANONICAL_CONFIG, INDEXED_STRING_LENGTH, TYPE_TO_POOL, assertAnyApiNameLength, ensureAnyApiSchema, readSlotPools } from './schema-utils.js'
import { toStoredJson } from './stored-definition.js'
import { validateUniqueDeclarations } from './unique-declaration.js'
import { UNIQUE_KEY_COUNT, UNIQUE_SCOPE_SLOTS, describeStoredValue, findDuplicateValue, uniqueKeyColumn, violatedUniqueKey } from './unique-keys.js'
import { beginWriteTransaction, commitTransaction, endWriteOperation, getOperationDiagnosticContext, handledQueryError, rollbackAfterError, wrapUnexpectedError, wrapWriteError } from '../../../../lib/error-context.js'
import { undoneAloneWhenRefused } from '../storage/canonical-storage-mapping.js'
import { createEnhancedLogger } from '../../../../lib/enhanced-logger.js'
import { RestApiResourceError, RestApiUniqueViolationError, RestApiValidationError } from '../../../../lib/rest-api-errors.js'
import { assertFieldName, assertFieldNameMap } from '../querying-writing/field-utils.js'
import { validateRelationshipFieldNames, validateSchemaFieldNames } from '../querying-writing/scope-validations.js'

const clone = (value) => {
  if (typeof structuredClone === 'function') {
    return structuredClone(value)
  }
  return JSON.parse(JSON.stringify(value))
}

const SUPPORTED_TYPES = new Set([...TYPE_TO_POOL.keys(), 'id'])
const DEFAULT_CACHE_SIZE = 100
const EMPTY_RUNTIME = Object.freeze({ schema: {}, searchSchema: {}, callbacks: [] })

// Errors from two servers inserting the same new resource at once.
// ER_CHECKREAD (1020): MariaDB with innodb_snapshot_isolation refuses a row changed since the snapshot.
const WRITE_CONFLICT_CODES = new Set(['23505', '40001', '40P01', 'ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK', 'ER_CHECKREAD', 'SQLITE_BUSY', 'SQLITE_CONSTRAINT_UNIQUE'])
const creationRaces = new WeakSet()

const resolveIdProperty = (schema = {}, explicitIdProperty = null) => {
  if (explicitIdProperty) return explicitIdProperty
  if (schema.id) return 'id'

  const idFields = Object.entries(schema)
    .filter(([, fieldDef]) => (
      fieldDef?.type === 'id' &&
      !fieldDef.belongsTo &&
      !fieldDef.belongsToPolymorphic
    ))
    .map(([fieldName]) => fieldName)

  return idFields.length === 1 ? idFields[0] : 'id'
}

const BELONGS_TO_ALIAS = (fieldName, fieldDef) => {
  if (fieldDef.as) return fieldDef.as
  if (fieldName.endsWith('_id')) {
    return fieldName.slice(0, -3)
  }
  return fieldName
}

const SIMPLE_SLOT_PATTERN = /^(indexed_)?(string|number|boolean|date|json)_(\d+)$/

const BELONGS_TO_ID_PATTERN = /^rel_(\d+)_id$/

const slotsExhausted = (pool, indexed, field) => Object.assign(new Error(
  `No available ${indexed ? 'indexed ' : ''}${pool} slots remaining for field '${field}'; ` +
  `add them with ensureAnyApiSchema(knex, { ${indexed ? 'indexedSlots' : 'slots'}: { ${pool}: count } }) from a migration`), { slotsExhausted: true })

// Why a populated field cannot take the slot this declaration gives it, and what keeps or moves its values.
const migrationRequired = (resource, fieldName, previous, current, mapLabel) => {
  const was = previous.fields[fieldName]
  const now = current.fields[fieldName]
  const typeOf = descriptor => descriptor.schema?.[fieldName]?.type
  let change
  if (!now) {
    change = 'this declaration would no longer store it'
  } else if (was.slot !== now.slot || was.slotType !== now.slotType) {
    const types = typeOf(previous) !== typeOf(current) ? ` because its type changes from '${typeOf(previous)}' to '${typeOf(current)}'` : ''
    change = `this declaration would move it to ${now.slotType} slot ${now.slot}${types}`
  } else {
    change = `this declaration would move its relationship type column from ${previous.belongsTo[was.alias]?.typeColumn} to ${current.belongsTo[now.alias]?.typeColumn}`
  }
  return `Canonical storage migration required for '${resource}.${fieldName}': stored records hold it in ${was.slotType} slot ${was.slot}, and ${change}. ` +
    `Keep its type and slot (${mapLabel} preserves slots), or copy its values into a new field with migrateField before changing it.`
}

// A refused declaration reaches the caller as the validation error it is, before any write.
const DECLARATION_RULES = new Set(['unique_declaration', 'indexed_change', 'slot_move'])
const isDeclarationRefusal = error => error instanceof RestApiValidationError &&
  error.details.violations.some(violation => DECLARATION_RULES.has(violation.rule))

// A stored field's slot never moves, so whether it is indexed is fixed when it is first stored.
const indexedChange = (resource, fieldName, indexed) => {
  const message = `Field '${resource}.${fieldName}' is stored in ${indexed ? 'an indexed' : 'an unindexed'} slot, so it cannot ${indexed ? 'drop' : 'add'} indexed: ` +
    `move its values first with moveAnyApiFieldSlot(knex, { tenant, resource: '${resource}', field: '${fieldName}', indexed: ${!indexed} }) from a migration, ` +
    'with every server that writes this resource stopped, or online while they write (options { online: true })'
  return new RestApiValidationError(message, { fields: [fieldName], violations: [{ field: fieldName, rule: 'indexed_change', message }] })
}

const SLOT_MOVE_BATCH_SIZE = 1000

const moveInProgress = move => `an online move of '${move.field}' is in progress; run moveAnyApiFieldSlot for '${move.field}' with { online: true } again to finish it`

// The slots a resource's fields hold, with the one an online move reserves: its target
// while it copies, the field's old slot while it clears.
const usedSlots = (descriptor) => {
  const used = new Set(Object.values(descriptor.fields).map(info => info.slot))
  for (const info of Object.values(descriptor.belongsTo)) used.add(info.idColumn).add(info.typeColumn)
  for (const slot of reservedSlots(descriptor)) used.add(slot)
  return used
}
const reservedSlots = (descriptor) => {
  const move = descriptor?.definition?.slotMove
  return move ? [move.phase === 'copying' ? move.to : move.from] : []
}

// The stored declaration says what the slot is, so the next registration with it is unchanged.
const withIndexedFlag = (descriptor, field, indexed, extra = {}) => {
  const flag = definition => {
    if (!definition || typeof definition !== 'object') return definition
    const { indexed: _indexed, ...rest } = definition
    return indexed ? { ...rest, indexed: true } : rest
  }
  const stored = descriptor.definition || null
  const withFlag = schema => schema && Object.hasOwn(schema, field) ? { ...schema, [field]: flag(schema[field]) } : schema
  const definition = stored
    ? {
        ...stored,
        ...(stored.options ? { options: { ...stored.options, schema: withFlag(stored.options.schema) } } : {}),
        ...(stored.runtime ? { runtime: { ...stored.runtime, schema: withFlag(stored.runtime.schema) } } : {})
      }
    : null
  return {
    schema_json: JSON.stringify(withFlag(descriptor.schema)),
    ...(definition || Object.keys(extra).length ? { definition_json: JSON.stringify({ ...definition, ...extra }) } : {})
  }
}

const slotMoveRefusal = (resource, fieldName, reason) => {
  const message = `Field '${resource}.${fieldName}' cannot move: ${reason}`
  return new RestApiValidationError(message, { fields: [fieldName], violations: [{ field: fieldName, rule: 'slot_move', message }] })
}

// A live unique field keyed by a field's value must not lose it to retirement.
const assertNoUniqueDependents = (descriptor, fields) => {
  const { resource } = descriptor
  const leaving = new Set([...fields, ...(descriptor.definition?.retired || [])])
  for (const [name, definition] of Object.entries(descriptor.schema || {})) {
    const unique = definition?.unique
    if (leaving.has(name) || !unique || typeof unique !== 'object') continue
    for (const [option, targets] of [['scope', unique.scope || []], ['liveWhenNull', [unique.liveWhenNull]]]) {
      const used = targets.find(target => fields.includes(target))
      if (used === undefined) continue
      const message = `Field '${resource}.${used}' cannot be retired: unique field '${resource}.${name}' uses it as unique.${option}; ` +
        'retire both together, or drop it from that declaration first'
      throw new RestApiValidationError(message, { fields: [used], violations: [{ field: used, rule: 'unique_declaration', message }] })
    }
  }
}

const slotPoolFor = (fieldDef = {}) => {
  if (fieldDef.belongsTo) return 'belongsTo'
  return fieldDef.type === 'id' ? 'string' : TYPE_TO_POOL.get(fieldDef.type)
}

const belongsToColumns = index => [`rel_${index}_id`, `rel_${index}_type`]

const isIndexedSlot = column => column.startsWith('indexed_')
// The one length rule for indexed string slots, shared by the slot check and the polymorphic default.
const exceedsIndexedString = (fieldDef, pool) => pool === 'string' && Number(fieldDef.maxLength) > INDEXED_STRING_LENGTH

const slotColumnsOf = (pools, pool, indexed) => (indexed ? pools.indexed?.[pool] : pools[pool]) || []

const parseSimpleSlotColumn = (column, pools) => {
  const match = SIMPLE_SLOT_PATTERN.exec(column)
  if (!match) throw new Error(`Invalid canonical slot column '${column}'`)
  const [, indexed, slotType, slotIndex] = match
  if (!slotColumnsOf(pools, slotType, Boolean(indexed)).includes(column)) {
    throw new Error(`Canonical slot '${column}' is out of range`)
  }
  return { slotType, slotIndex: Number(slotIndex) }
}

const parseBelongsToSlots = ({ idSlot, typeSlot }, pools) => {
  if (!idSlot || typeof idSlot !== 'string') {
    throw new Error('BelongsTo canonical mapping requires idSlot')
  }
  const idMatch = BELONGS_TO_ID_PATTERN.exec(idSlot)
  if (!idMatch) {
    throw new Error(`Invalid belongsTo id slot '${idSlot}'`)
  }
  const index = Number(idMatch[1])
  if (!pools.belongsTo.includes(index) || idSlot !== `rel_${index}_id`) {
    throw new Error(`BelongsTo slot '${idSlot}' is out of range`)
  }
  const expectedTypeSlot = `rel_${index}_type`
  const actualTypeSlot = typeSlot || expectedTypeSlot
  if (actualTypeSlot !== expectedTypeSlot) {
    throw new Error(`BelongsTo type slot '${actualTypeSlot}' must correspond to id slot '${idSlot}'`)
  }
  return { slotType: 'belongsTo', slotIndex: index, idColumn: idSlot, typeColumn: actualTypeSlot }
}

const reserveSlots = (used, columns) => {
  if (columns.some(column => used.has(column))) {
    throw new Error(columns.length > 1 ? `Canonical slots '${columns[0]}'/'${columns[1]}' already in use` : `Canonical slot '${columns[0]}' already in use`)
  }
  columns.forEach(column => used.add(column))
}

const FIELD_ROW_COLUMNS = ['field_name', 'slot_type', 'slot_index', 'slot_column', 'nullable', 'required', 'target_resource', 'alias', 'meta_json']
const RELATIONSHIP_ROW_COLUMNS = ['relationship_name', 'relationship_type', 'target_resource', 'slot_index', 'id_column', 'type_column', 'relationship_key', 'through', 'foreign_key', 'other_key', 'alias', 'meta_json']

// Drivers return booleans and integers in different shapes; compare meaning only.
const rowsSignature = (rows, columns) => JSON.stringify(rows.map(row => columns.map(column => {
  const value = row[column]
  if (column === 'nullable' || column === 'required') return Boolean(value)
  if (column === 'slot_index') return value == null ? null : Number(value)
  return value ?? null
})).sort((left, right) => String(left[0]).localeCompare(String(right[0]))))

// Under the resource row's lock, what is stored now: in a caller's REPEATABLE READ
// transaction on MySQL/MariaDB a plain read returns its snapshot, which may be older
// than the row it locked. PostgreSQL's READ COMMITTED statements and SQLite's one
// writer already read it.
const latest = (query, locked) => locked && databaseFamily(query) === 'mysql' ? query.forShare() : query
const hasUniqueFields = descriptor => Object.values(descriptor.schema || {}).some(definition => definition?.unique)
/** @param {Array<Record<string, any>>} rows any_unique_keys rows */
const uniqueKeysOf = rows => Object.fromEntries(rows.map(row => [Number(row.key_index), { field: row.field_name, slot: row.value_slot }]))
const isWriteConflict = error => WRITE_CONFLICT_CODES.has(error?.code) || [1020, 1062, 1213].includes(error?.errno)
// The other server's row is committed: unlike a deadlock or a busy database, the transaction can go on.
const isUniqueViolation = error => ['23505', 'ER_DUP_ENTRY', 'SQLITE_CONSTRAINT_UNIQUE'].includes(error?.code) || error?.errno === 1062

/**
 * Canonical resource metadata. One registry can serve every tenant API that
 * shares a Knex instance: start-up checks, capabilities and the slot layout are
 * read once, and descriptors are cached per tenant and resource.
 */
export class AnyapiRegistry {
  #shared = new Map()

  constructor ({ knex, log, cacheSize = DEFAULT_CACHE_SIZE } = {}) {
    if (!knex) {
      throw new Error('AnyapiRegistry requires a knex instance')
    }
    if (!Number.isInteger(cacheSize) || cacheSize < 1) {
      throw new Error('AnyapiRegistry cacheSize must be a positive integer')
    }
    this.knex = knex
    this.log = log || console
    this.cacheSize = cacheSize
    this.cache = new Map()
  }

  #once (key, run) {
    if (!this.#shared.has(key)) {
      const result = run()
      this.#shared.set(key, result)
      result.catch(() => { if (this.#shared.get(key) === result) this.#shared.delete(key) })
    }
    return this.#shared.get(key)
  }

  ensureSchema ({ slots, indexedSlots } = {}) {
    return this.#once(`schema:${JSON.stringify([slots ?? null, indexedSlots ?? null])}`, async () => {
      await ensureAnyApiSchema(this.knex, { slots, indexedSlots })
      this.#shared.delete('slots')
    })
  }

  getCapabilities (log = this.log) {
    return this.#once('capabilities', () => getDatabaseCapabilities(this.knex, log))
  }

  getSlotPools ({ db = this.knex, refresh = false } = {}) {
    if (refresh) this.#shared.delete('slots')
    return this.#once('slots', () => readSlotPools(db))
  }

  async #withSlotPools (db, plan) {
    try {
      return plan(await this.getSlotPools({ db }))
    } catch (error) {
      // A migration may have added slot columns since the layout was read.
      if (!error?.slotsExhausted) throw error
      return plan(await this.getSlotPools({ db, refresh: true }))
    }
  }

  #key (tenant, resource) {
    return JSON.stringify([tenant, resource])
  }

  #rememberDescriptor (descriptor) {
    const key = this.#key(descriptor.tenant, descriptor.resource)
    this.cache.delete(key)
    this.cache.set(key, descriptor)
    if (this.cache.size > this.cacheSize) this.cache.delete(this.cache.keys().next().value)
  }

  async registerResource (definition, options = {}) {
    return (await this.register(definition, options)).descriptor
  }

  /**
   * Register a declaration and report whether stored metadata changed.
   * @returns {Promise<{ descriptor: Record<string, any>, changed: boolean }>}
   */
  async register (definition, options = {}) {
    try {
      return await this.#registerOnce(definition, options)
    } catch (error) {
      if (options.transaction || !creationRaces.has(error?.cause)) throw error
      return this.#registerOnce(definition, options)
    }
  }

  async #registerOnce (definition, options) {
    const context = { method: 'registerResource', tenant: definition?.tenant, resource: definition?.resource, [readCommittedTransaction]: true }
    try {
      this.#validateDefinition(definition)
      const { descriptor, changed } = await this.#register(definition, options.transaction, context)
      if (!options.transaction) this.#rememberDescriptor(descriptor)
      return { descriptor: clone(descriptor), changed }
    } catch (error) {
      if (isDeclarationRefusal(error)) throw error
      throw wrapWriteError(error, context, context.transaction || options.transaction)
    } finally {
      endWriteOperation(context)
    }
  }

  async allocateField (params, options = {}) {
    return this.#allocate(options, 'allocateField', () => {
      const { tenant, resource, fieldName, definition, declaration, canonicalField } = params || {}
      if (!tenant || !resource || !fieldName || !definition) {
        throw new Error('allocateField requires tenant, resource, fieldName, and definition')
      }
      return { tenant, resource, fields: { [fieldName]: { definition, declaration, canonicalField } }, canonicalFieldLabel: params.canonicalFieldLabel }
    })
  }

  /**
   * Allocate several fields under one lock and one schema version.
   * `declaration` is the uncompiled definition stored for other servers.
   */
  async allocateFields (params, options = {}) {
    return this.#allocate(options, 'allocateFields', () => {
      const { tenant, resource, fields, searchSchema, canonicalFieldLabel } = params || {}
      if (!tenant || !resource || !fields || typeof fields !== 'object' || !Object.keys(fields).length) {
        throw new Error('allocateFields requires tenant, resource, and fields')
      }
      for (const field of Object.values(fields)) {
        if (!field?.definition) throw new Error('allocateFields requires a definition for each field')
      }
      return { tenant, resource, fields, searchSchema, canonicalFieldLabel }
    })
  }

  #allocate (options, method, readParams) {
    return this.#changeResource(options, method, () => {
      const params = readParams()
      const { resource, fields, searchSchema } = params
      for (const [fieldName, { definition }] of Object.entries(fields)) {
        validateSchemaFieldNames({ [fieldName]: definition }, resource)
      }
      assertFieldNameMap(searchSchema, `added search schema in '${resource}'`)
      return params
    }, async ({ trx, resourceRow, descriptor }, { fields, searchSchema, canonicalFieldLabel = 'canonicalField' }) => {
      validateUniqueDeclarations({
        ...descriptor.schema,
        ...Object.fromEntries(Object.entries(fields).map(([fieldName, { definition }]) => [fieldName, definition]))
      }, descriptor.resource)
      const plan = await this.#withSlotPools(trx, pools => this.#planAllocation(descriptor, fields, pools, canonicalFieldLabel))

      if (plan.fieldRows.length) {
        await trx('any_field_configs').insert(plan.fieldRows.map(row => ({ resource_config_id: resourceRow.id, ...row })))
      }
      if (plan.relationshipRows.length) {
        await trx('any_relationship_configs').insert(plan.relationshipRows.map(row => ({ resource_config_id: resourceRow.id, ...row })))
      }

      const stored = descriptor.definition || { options: null, callbacks: [] }
      const runtime = clone(stored.runtime || EMPTY_RUNTIME)
      for (const [kind, entries] of [
        ['schema', Object.entries(fields).map(([name, field]) => [name, field.declaration ?? field.definition])],
        ['searchSchema', Object.entries(searchSchema || {})]
      ]) {
        for (const [name, value] of entries) {
          const { json, callbacks } = toStoredJson(value)
          runtime[kind][name] = json
          runtime.callbacks.push(...callbacks.map(path => [kind, name, ...path]))
        }
      }
      return {
        schema_json: JSON.stringify({ ...descriptor.schema, ...plan.definitions }),
        definition_json: JSON.stringify({ ...stored, runtime })
      }
    })
  }

  /**
   * Mark stored fields retired: they keep their slots and values, and the
   * published schema stops accepting writes to them. Registration keeps the mark.
   */
  async retireFields (params, options = {}) {
    return this.#changeResource(options, 'retireFields', () => {
      const { tenant, resource, fields } = params || {}
      if (!tenant || !resource || !Array.isArray(fields) || !fields.length || fields.some(field => typeof field !== 'string')) {
        throw new Error('retireFields requires tenant, resource, and an array of field names')
      }
      return { tenant, resource, fields }
    }, ({ descriptor }, { fields }) => {
      for (const fieldName of fields) {
        const field = descriptor.fields[fieldName]
        if (!field) throw new Error(`Field '${descriptor.resource}.${fieldName}' has no stored slot to retire`)
        if (field.slotType === 'belongsTo') throw new Error(`Field '${descriptor.resource}.${fieldName}' is a relationship and cannot be retired`)
      }
      assertNoUniqueDependents(descriptor, fields)
      const stored = descriptor.definition || { options: null, callbacks: [] }
      const retired = [...new Set([...(stored.retired || []), ...fields])]
      return { definition_json: JSON.stringify({ ...stored, retired }) }
    })
  }

  /**
   * Moves a stored field into a free slot of the other kind, indexed or plain:
   * its values, its field config, the unique-key mappings that read it and its
   * stored declaration. The old slot is cleared and free. A field already in a
   * slot of the asked kind is left as it is.
   *
   * By default in one transaction (one UPDATE over the resource's rows). A write
   * in flight finishes first: the move waits on the resource's config row, which
   * every write locks, and holds it to the commit, so the resource's writes wait
   * for the whole UPDATE.
   *
   * With `online: true` the resource's writes go on. A short transaction stores
   * the move (`slotMove` in the stored definition, which reserves the target
   * slot) and bumps the schema version, so every write after it, refused and
   * repeated by a server that planned before, writes the field into both slots.
   * The values are copied `batchSize` records a statement, each committed alone;
   * a second short transaction copies again, under the lock, any record whose
   * slots differ (none, unless the slots were written outside the library), points
   * the field at the new slot and bumps the version again; the old slot is then
   * cleared in batches and the reservation released. `onProgress({ phase, records })`
   * is awaited after each batch ('copy' and 'clear', with the records done so far)
   * and after the switch ('verify', with the records it copied again); its
   * failure stops the move.
   * A stopped move keeps its reservation, and both slots stay in step; running
   * the same move online again finishes it, and any other move of the resource
   * is refused until then.
   */
  async moveFieldSlot (params, options = {}) {
    const { online = false, batchSize = SLOT_MOVE_BATCH_SIZE, onProgress, transaction } = options
    const readParams = () => {
      const { tenant, resource, field, indexed } = params || {}
      if (!tenant || !resource || typeof field !== 'string' || typeof indexed !== 'boolean') {
        throw new Error('moveFieldSlot requires tenant, resource, field and indexed (a boolean)')
      }
      return { tenant, resource, field, indexed }
    }
    if (!online) {
      return this.#changeResource(options, 'moveFieldSlot', readParams, async ({ trx, resourceRow, descriptor }, { field, indexed }) => {
        const running = descriptor.definition?.slotMove
        if (running) throw slotMoveRefusal(descriptor.resource, field, moveInProgress(running))
        const plan = await this.#planSlotMove(trx, descriptor, field, indexed)
        if (!plan) return null
        const { current, target } = plan
        await this.#pointFieldAt(trx, resourceRow, descriptor, field, plan)
        await this.#recordRows(trx, descriptor).whereNotNull(current.slot).update({ [target]: trx.ref(current.slot), [current.slot]: null })
        return withIndexedFlag(descriptor, field, indexed)
      })
    }
    if (transaction) throw new Error('moveFieldSlot online commits each step on its own; it takes no transaction')
    if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error('moveFieldSlot batchSize must be a positive integer')
    if (onProgress !== undefined && typeof onProgress !== 'function') throw new Error('moveFieldSlot onProgress must be a function')

    // Begin, or take up the move an earlier run left.
    let move
    let descriptor = await this.#changeResource({}, 'moveFieldSlot', readParams, async ({ trx, descriptor }, { field, indexed }) => {
      const running = descriptor.definition?.slotMove
      if (running) {
        if (running.field !== field || running.indexed !== indexed) throw slotMoveRefusal(descriptor.resource, field, moveInProgress(running))
        move = running
        return null
      }
      const plan = await this.#planSlotMove(trx, descriptor, field, indexed)
      if (!plan) return null
      move = { field, indexed, from: plan.current.slot, to: plan.target, slotIndex: plan.slotIndex, phase: 'copying' }
      return { definition_json: JSON.stringify({ ...descriptor.definition, slotMove: move }) }
    })
    if (!move) return descriptor
    const { field } = move
    const sameMove = running => running?.field === move.field && running.from === move.from && running.to === move.to
    const changed = () => slotMoveRefusal(descriptor.resource, field, 'its online move was changed by another run; run it again')

    if (move.phase === 'copying') {
      await this.#inBatches(descriptor, batchSize, rows => rows.whereNotNull(move.from).update({ [move.to]: this.knex.ref(move.from) }),
        records => onProgress?.({ phase: 'copy', records }))
      let recopied = 0
      descriptor = await this.#changeResource({}, 'moveFieldSlot', readParams, async ({ trx, resourceRow, descriptor }, { indexed }) => {
        const running = descriptor.definition?.slotMove
        if (!sameMove(running) || running.phase !== 'copying') throw changed()
        // No write is in flight under the lock, and every write since the move began wrote both slots.
        recopied = Number(await this.#recordRows(trx, descriptor)
          .whereRaw('(?? <> ?? or (?? is null) <> (?? is null))', [move.from, move.to, move.from, move.to])
          .update({ [move.to]: trx.ref(move.from) }))
        await this.#pointFieldAt(trx, resourceRow, descriptor, field, { current: descriptor.fields[field], target: move.to, slotIndex: move.slotIndex })
        move = { ...move, phase: 'clearing' }
        return withIndexedFlag(descriptor, field, indexed, { slotMove: move })
      })
      await onProgress?.({ phase: 'verify', records: recopied })
    }

    // Servers that planned before the switch are refused now: none writes the old slot.
    await this.#inBatches(descriptor, batchSize, rows => rows.whereNotNull(move.from).update({ [move.from]: null }),
      records => onProgress?.({ phase: 'clear', records }))
    return this.#changeResource({}, 'moveFieldSlot', readParams, ({ descriptor }) => {
      if (!sameMove(descriptor.definition?.slotMove)) throw changed()
      const { slotMove: _released, ...stored } = descriptor.definition
      return { definition_json: JSON.stringify(stored) }
    })
  }

  // The free slot of the other kind a field moves to, checked against its values; null when it is there already.
  async #planSlotMove (trx, descriptor, field, indexed) {
    const { resource } = descriptor
    const current = descriptor.fields[field]
    if (!current) throw slotMoveRefusal(resource, field, 'it has no stored slot')
    if (current.slotType === 'belongsTo') throw slotMoveRefusal(resource, field, 'relationship slots are always indexed')
    if (isIndexedSlot(current.slot) === indexed) return null
    const pool = current.slotType
    const pools = await this.getSlotPools({ db: trx, refresh: true })
    // A pool with no indexed slot yet takes them from a migration, below.
    if (indexed && !pools.indexed?.[pool]) throw slotMoveRefusal(resource, field, `AnyAPI ${pool} slots cannot be indexed`)
    const used = usedSlots(descriptor)
    const columns = slotColumnsOf(pools, pool, indexed)
    const target = columns.find(column => !used.has(column))
    if (!target) {
      throw slotMoveRefusal(resource, field, indexed
        ? `no free indexed ${pool} slot is left; add them with ensureAnyApiSchema(knex, { indexedSlots: { ${pool}: count } })`
        : `no free ${pool} slot is left; add them with ensureAnyApiSchema(knex, { slots: { ${pool}: count } })`)
    }
    if (pool === 'string' && indexed) {
      const { canonical } = descriptor
      const length = databaseFamily(trx) === 'sqlite' ? 'length' : 'char_length'
      const long = await this.#recordRows(trx, descriptor).whereRaw(`${length}(??) > ?`, [current.slot, INDEXED_STRING_LENGTH]).first(canonical.logicalIdColumn)
      if (long) throw slotMoveRefusal(resource, field, `record '${long[canonical.logicalIdColumn]}' holds more than ${INDEXED_STRING_LENGTH} characters, which indexed string slots cannot`)
    }
    return { current, target, slotIndex: columns.indexOf(target) + 1 }
  }

  // The field's config and the unique-key mappings that read its slot name the target.
  async #pointFieldAt (trx, resourceRow, descriptor, field, { current, target, slotIndex }) {
    await trx('any_field_configs').where({ resource_config_id: resourceRow.id, field_name: field })
      .update({ slot_column: target, slot_index: slotIndex })
    // Mappings first, so the trigger computes each key from the moved value, which is the same.
    const where = { tenant_id: descriptor.tenant, resource: descriptor.resource }
    for (const column of ['value_slot', ...Array.from({ length: UNIQUE_SCOPE_SLOTS }, (_, index) => `scope_slot_${index + 1}`), 'live_slot']) {
      await trx('any_unique_keys').where({ ...where, [column]: current.slot }).update({ [column]: target })
    }
  }

  #recordRows (db, descriptor) {
    const { canonical } = descriptor
    return db(canonical.tableName).where(canonical.tenantColumn, descriptor.tenant).where(canonical.resourceColumn, descriptor.resource)
  }

  // Writes the resource's records `size` at a time in row-id order, each statement committed alone.
  async #inBatches (descriptor, size, write, report) {
    let records = 0
    for (let last = 0; ;) {
      const ids = await this.#recordRows(this.knex, descriptor).where('id', '>', last).orderBy('id').limit(size).pluck('id')
      if (!ids.length) return
      await write(this.#recordRows(this.knex, descriptor).where('id', '>', last).where('id', '<=', ids.at(-1)))
      records += ids.length
      last = ids.at(-1)
      await report(records)
      if (ids.length < size) return
    }
  }

  // Run one schema change under the resource's row lock and bump its version once.
  // `change` returns the any_resource_configs values to write, or null for no change.
  async #changeResource (options, method, readParams, change) {
    const context = { method, [readCommittedTransaction]: true }
    let trx; let managed = false
    try {
      const params = readParams()
      const { tenant, resource } = params
      Object.assign(context, { tenant, resource })

      managed = !options.transaction
      trx = await beginWriteTransaction(context, options.transaction, ownerContext => createKnexTransaction(this.knex, ownerContext))
      const resourceRow = await this.#lockResourceRow(trx, tenant, resource)
      const descriptor = resourceRow && await this.#loadDescriptor(tenant, resource, trx, { resourceRow })
      if (!descriptor) throw new Error(`Resource '${resource}' not registered for tenant '${tenant}'`)
      const values = await change({ trx, resourceRow, descriptor }, params)
      if (values) await this.#bumpVersion(trx, resourceRow, { ...values, updated_at: this.knex.fn.now() })
      const updated = values ? await this.#loadDescriptor(tenant, resource, trx) : descriptor
      if (values) await this.#syncUniqueKeys(trx, updated)
      else await this.#attachUniqueKeys(trx, [descriptor])
      if (managed) {
        await commitTransaction(trx, context)
        this.#rememberDescriptor(updated)
      }
      return clone(updated)
    } catch (error) {
      if (managed) {
        await this.#handleWriteFailure(error, trx || context.transaction, context)
      }
      if (isDeclarationRefusal(error)) throw error
      throw wrapWriteError(error, context, context.transaction || options.transaction)
    } finally {
      endWriteOperation(context)
    }
  }

  // `mapLabel` is the option the caller wrote: each field's canonicalField, or a plugin's map onto them.
  #planAllocation (descriptor, fields, pools, mapLabel) {
    const { resource } = descriptor
    const used = usedSlots(descriptor)
    const fieldRows = []
    const relationshipRows = []
    const definitions = {}

    for (const [fieldName, { definition, canonicalField }] of Object.entries(fields)) {
      if (fieldName === descriptor.idProperty || Object.hasOwn(descriptor.schema, fieldName) || Object.hasOwn(definitions, fieldName)) {
        throw new Error(`Field '${resource}.${fieldName}' already exists`)
      }
      if (canonicalField && (definition.belongsToPolymorphic || definition.computed || definition.virtual)) {
        throw new Error(`${mapLabel} for non-stored field '${fieldName}' is not allowed: computed, virtual and polymorphic fields have no slot`)
      }
      definitions[fieldName] = definition

      if (definition?.belongsToPolymorphic) {
        const alias = definition.as || fieldName
        const { typeField, idField, types = [] } = definition.belongsToPolymorphic
        relationshipRows.push({
          relationship_name: alias,
          relationship_type: 'belongsToPolymorphic',
          target_resource: null,
          slot_index: null,
          id_column: idField,
          type_column: typeField,
          relationship_key: null,
          through: null,
          foreign_key: null,
          other_key: null,
          alias,
          meta_json: JSON.stringify({ types }),
        })
        continue
      }
      if (definition.computed || definition.virtual) continue

      let override = null
      if (canonicalField) {
        if (definition.belongsTo) {
          const normalized = typeof canonicalField === 'string'
            ? { idSlot: canonicalField }
            : canonicalField
          if (!normalized || !normalized.idSlot) {
            throw new Error(`${mapLabel} for belongsTo field '${fieldName}' requires idSlot`)
          }
          const parsed = parseBelongsToSlots(normalized, pools)
          reserveSlots(used, [parsed.idColumn, parsed.typeColumn])
          override = normalized
        } else {
          const slotColumn = typeof canonicalField === 'string'
            ? canonicalField
            : canonicalField?.slot || canonicalField?.slotColumn
          if (!slotColumn) {
            throw new Error(`${mapLabel} for field '${fieldName}' must provide a slot column`)
          }
          reserveSlots(used, [slotColumn])
          override = { slotColumn }
        }
      }
      const fieldSlot = this.#assignFieldSlot({ ...definition, fieldName }, used, override, pools, resource)
      if (!fieldSlot) throw new Error(`Field '${resource}.${fieldName}' requires a supported type`)
      fieldRows.push(this.#fieldRow(fieldName, definition, fieldSlot))
      if (fieldSlot.relationshipRow) relationshipRows.push(this.#relationshipRow(fieldSlot.relationshipRow))
    }
    return { fieldRows, relationshipRows, definitions }
  }

  #fieldRow (fieldName, fieldDef, allocation) {
    return {
      field_name: fieldName,
      slot_type: allocation.slotType,
      slot_index: allocation.slotIndex,
      slot_column: allocation.slotColumn,
      nullable: fieldDef.nullable === true,
      required: fieldDef.required === true,
      target_resource: fieldDef.belongsTo || null,
      alias: fieldDef.as || null,
      meta_json: fieldDef.meta ? JSON.stringify(fieldDef.meta) : null,
    }
  }

  #relationshipRow (relationship) {
    return {
      relationship_name: relationship.name,
      relationship_type: relationship.type,
      target_resource: relationship.target,
      slot_index: relationship.slotIndex,
      id_column: relationship.idColumn,
      type_column: relationship.typeColumn,
      relationship_key: relationship.relationshipKey,
      through: relationship.through,
      foreign_key: relationship.foreignKey,
      other_key: relationship.otherKey,
      alias: relationship.alias,
      meta_json: relationship.meta ? JSON.stringify(relationship.meta) : null,
    }
  }

  // Concurrent schema changes to one resource queue on its metadata row.
  #lockResourceRow (trx, tenant, resource) {
    return trx('any_resource_configs').where({ tenant_id: tenant, resource }).forUpdate().first()
  }

  async #bumpVersion (trx, resourceRow, values) {
    const version = Number(resourceRow.schema_version ?? 1)
    const updated = await trx('any_resource_configs')
      .where({ id: resourceRow.id, schema_version: version })
      .update({ ...values, schema_version: version + 1 })
    // Defensive: the caller holds this row FOR UPDATE, so another writer cannot change its version in between.
    if (Number(updated) !== 1) {
      throw new RestApiResourceError(`AnyAPI resource '${resourceRow.resource}' changed concurrently; retry the schema change`, {
        subtype: 'conflict', resourceType: 'anyapi_resource', resourceId: resourceRow.resource
      })
    }
    return version + 1
  }

  // The any_unique_keys rows that differ from the resource's unique fields, or null when none do.
  async #uniqueKeyChanges (trx, descriptor) {
    const { tenant, resource, fields } = descriptor
    const retired = new Set(descriptor.definition?.retired || [])
    const live = Object.fromEntries(Object.entries(descriptor.schema || {}).filter(([name]) => !retired.has(name)))
    const declarations = Object.entries(validateUniqueDeclarations(live, resource))
    const existing = await trx('any_unique_keys').where({ tenant_id: tenant, resource })
    if (!declarations.length && !existing.length) return null
    // A field keeps its key column; a new one takes the lowest free.
    const kept = new Map(existing.map(row => [row.field_name, Number(row.key_index)]))
    const taken = new Set(declarations.map(([name]) => kept.get(name)).filter(Boolean))
    const free = Array.from({ length: UNIQUE_KEY_COUNT }, (_, index) => index + 1).filter(index => !taken.has(index))
    const wanted = declarations.map(([name, { scope, ignoreCase, liveWhenNull }]) => ({
      tenant_id: tenant,
      resource,
      key_index: kept.get(name) ?? free.shift(),
      field_name: name,
      value_slot: fields[name].slot,
      ignore_case: ignoreCase,
      ...Object.fromEntries(Array.from({ length: UNIQUE_SCOPE_SLOTS }, (_, index) => [`scope_slot_${index + 1}`, scope[index] ? fields[scope[index]].slot : null])),
      live_slot: liveWhenNull ? fields[liveWhenNull].slot : null
    }))
    const signature = row => JSON.stringify([Number(row.key_index), row.field_name, row.value_slot, Boolean(row.ignore_case),
      ...Array.from({ length: UNIQUE_SCOPE_SLOTS }, (_, index) => row[`scope_slot_${index + 1}`] ?? null), row.live_slot ?? null])
    const stale = existing.filter(row => !wanted.some(entry => signature(entry) === signature(row)))
    const added = wanted.filter(entry => !existing.some(row => signature(row) === signature(entry)))
    // What the keys hold once the changes are written.
    descriptor.uniqueKeys = uniqueKeysOf(wanted)
    return stale.length || added.length ? { stale, added } : null
  }

  // Each descriptor with unique fields gets the field and slot behind each key
  // (`uniqueKeys`), read with one statement: a write that breaks a key is named
  // without a read, which an aborted PostgreSQL transaction could not make.
  async #attachUniqueKeys (db, descriptors) {
    const unique = descriptors.filter(hasUniqueFields)
    if (!unique.length) return
    const rows = Map.groupBy(await db('any_unique_keys')
      .where({ tenant_id: unique[0].tenant })
      .whereIn('resource', unique.map(descriptor => descriptor.resource))
      .select('resource', 'key_index', 'field_name', 'value_slot'), row => row.resource)
    for (const descriptor of unique) descriptor.uniqueKeys = uniqueKeysOf(rows.get(descriptor.resource) || [])
  }

  /**
   * Makes any_unique_keys match the resource's unique fields, under the lock
   * on its config row. A field keeps its key column while it stays unique.
   * Each key whose mapping changed is recomputed on every row of the resource
   * in one UPDATE, which the trigger fills.
   */
  async #syncUniqueKeys (trx, descriptor) {
    const changes = await this.#uniqueKeyChanges(trx, descriptor)
    if (!changes) return
    const { tenant, resource } = descriptor
    const { stale, added } = changes
    if (stale.length) await trx('any_unique_keys').whereIn('id', stale.map(row => row.id)).delete()
    if (added.length) await trx('any_unique_keys').insert(added)
    const changed = [...new Set([...stale, ...added].map(row => Number(row.key_index)))]
    try {
      // In a savepoint, so the transaction can still find the shared value after PostgreSQL refuses the backfill.
      await trx.transaction(savepoint => savepoint(descriptor.canonical.tableName)
        .where(descriptor.canonical.tenantColumn, tenant)
        .where(descriptor.canonical.resourceColumn, resource)
        .update(Object.fromEntries(changed.map(index => [uniqueKeyColumn(index), null]))))
    } catch (error) {
      const keyIndex = violatedUniqueKey(error)
      const mapping = keyIndex && added.find(row => row.key_index === keyIndex)
      if (!mapping) throw error
      const value = await findDuplicateValue(trx, mapping)
      throw new RestApiUniqueViolationError({
        resourceType: resource,
        field: mapping.field_name,
        value,
        message: `Cannot make '${resource}.${mapping.field_name}' unique (tenant '${tenant}'): live records already share ${value === null ? 'a value' : `the value ${describeStoredValue(value)}`}. ` +
          'Make those values differ, or put the extra records away, then declare it again'
      })
    }
  }

  async #hasRecords (trx, descriptor, { locked = false } = {}) {
    const { canonical } = descriptor
    return Boolean(await latest(trx(canonical.tableName)
      .where(canonical.tenantColumn, descriptor.tenant)
      .where(canonical.resourceColumn, descriptor.resource), locked)
      .first('id'))
  }

  async getSchemaVersion (tenant, resource, { transaction } = {}) {
    const row = await (transaction || this.knex)('any_resource_configs')
      .where({ tenant_id: tenant, resource })
      .first('schema_version')
    return row ? Number(row.schema_version) : null
  }

  async getDescriptor (tenant, resource, options = {}) {
    if (!tenant || !resource) return null
    try {
      const key = this.#key(tenant, resource)
      if (!options.transaction && !options.bypassCache && this.cache.has(key)) {
        const descriptor = this.cache.get(key)
        this.#rememberDescriptor(descriptor)
        return clone(descriptor)
      }

      const descriptor = await this.#loadDescriptor(tenant, resource, options.transaction)
      if (!descriptor) {
        if (!options.transaction) this.cache.delete(key)
        return null
      }
      await this.#attachUniqueKeys(options.transaction || this.knex, [descriptor])

      if (!options.transaction) this.#rememberDescriptor(descriptor)
      return clone(descriptor)
    } catch (error) {
      throw wrapUnexpectedError(error, {
        message: `Failed to load descriptor for resource '${resource}'`,
        context: { tenant, scopeName: resource, phase: 'descriptor' }
      })
    }
  }

  async listResources (tenant) {
    const query = this.knex('any_resource_configs')
    if (tenant) {
      query.where({ tenant_id: tenant })
    }
    const rows = await query.select('tenant_id', 'resource')
    return rows.map((row) => ({ tenant: row.tenant_id, resource: row.resource }))
  }

  invalidateDescriptor (tenant, resource) {
    this.cache.delete(this.#key(tenant, resource))
  }

  async #handleWriteFailure (error, transaction, context) {
    // A rejected commit can still have changed persisted metadata.
    this.invalidateDescriptor(context.tenant, context.resource)
    await rollbackAfterError(error, context, transaction)
    if (context.cleanupErrors.length) {
      try {
        await createEnhancedLogger(this.log).error('AnyAPI registry rollback failed', {
          ...getOperationDiagnosticContext(context, {
            phase: 'registryRollback',
            scopeName: context.resource,
            backend: this.knex.client.config.client
          }),
          tenant: context.tenant,
          error: context.error,
          cleanupErrors: context.cleanupErrors
        })
      } catch (error) {
        context.cleanupErrors.push({ phase: 'logging', error })
      }
    }
  }

  #validateDefinition (definition) {
    const { tenant, resource, schema } = definition || {}
    if (!tenant || typeof tenant !== 'string') {
      throw new Error('AnyapiRegistry.registerResource requires a tenant string')
    }
    if (!resource || typeof resource !== 'string') {
      throw new Error('AnyapiRegistry.registerResource requires a resource string')
    }
    assertAnyApiNameLength('tenant id', tenant)
    assertAnyApiNameLength('resource name', resource)
    if (!schema || typeof schema !== 'object') {
      throw new Error('AnyapiRegistry.registerResource requires a schema object')
    }
    validateSchemaFieldNames(schema, resource)
    validateUniqueDeclarations(schema, resource)
    validateRelationshipFieldNames(definition.relationships, resource)
    assertFieldNameMap(definition.canonicalFieldMap, `canonical fields in '${resource}'`)
  }

  async #register (definition, externalTrx, context) {
    // Refusals name the option the caller wrote: the registry's own, or the resource option a plugin maps onto it.
    const mapLabel = definition.canonicalFieldMapLabel || 'canonicalFieldMap'
    const idProperty = resolveIdProperty(definition.schema, definition.idProperty)
    let trx
    const managed = !externalTrx

    try {
      trx = await beginWriteTransaction(context, externalTrx, ownerContext => createKnexTransaction(this.knex, ownerContext))
      let result
      try {
        result = await this.#registerIn(trx, definition, { mapLabel, idProperty, external: !managed })
      } catch (error) {
        // In a caller's transaction, another server created the resource after this
        // one read: its insert was undone alone, so it goes on as an update of that row.
        if (managed || !creationRaces.has(error) || !isUniqueViolation(error)) throw error
        handledQueryError(trx, error)
        result = await this.#registerIn(trx, definition, { mapLabel, idProperty, external: true, locked: true })
      }
      if (managed) await commitTransaction(trx, context)
      return result
    } catch (error) {
      if (managed) {
        await this.#handleWriteFailure(error, trx || context.transaction, context)
      }
      throw error
    }
  }

  // An unchanged declaration is told from plain reads and locks nothing, so it never waits
  // for, or deadlocks with, the shared lock each record write takes on the resource's row.
  // A change locks the row and plans again from what is stored then. `locked`: lock first,
  // as a snapshot read in the caller's transaction may not see the row another server made.
  async #registerIn (trx, definition, { mapLabel, idProperty, external, locked = false }) {
    const { tenant, resource } = definition
    if (!locked) {
      const storedRow = await trx('any_resource_configs').where({ tenant_id: tenant, resource }).first()
      const read = storedRow && await this.#prepareRegistration(trx, definition, storedRow, { mapLabel, idProperty })
      if (read?.unchanged && !(hasUniqueFields(read.previousDescriptor) && await this.#uniqueKeyChanges(trx, read.previousDescriptor))) {
        return { descriptor: read.previousDescriptor, changed: false }
      }
      if (!storedRow) return this.#writeRegistration(trx, definition, await this.#prepareRegistration(trx, definition, null, { mapLabel, idProperty }), { mapLabel, external })
    }
    const resourceRow = await this.#lockResourceRow(trx, tenant, resource)
    return this.#writeRegistration(trx, definition, await this.#prepareRegistration(trx, definition, resourceRow, { mapLabel, idProperty, locked: true }), { mapLabel, external })
  }

  // What registering `definition` over the stored `resourceRow` (null: none) would store.
  async #prepareRegistration (trx, definition, resourceRow, { mapLabel, idProperty, locked = false }) {
    const { tenant, resource, schema, relationships = {}, canonicalFieldMap = null } = definition
    // Validate persisted mappings before registration can replace migration evidence.
    const previous = resourceRow ? await this.#loadState(tenant, resource, trx, { idProperty, resourceRow, locked }) : null
    const previousDescriptor = previous?.descriptor
    const stored = previousDescriptor?.definition || null
    const runtime = clone(stored?.runtime || EMPTY_RUNTIME)
    let populated
    const isPopulated = () => (populated ??= this.#hasRecords(trx, previousDescriptor, { locked }))

    // Registration never drops a mapping other servers may still use. Runtime
    // additions stay published; a populated field the declaration omits keeps
    // its slot but is no longer published. Metadata written before
    // definitions were stored cannot tell the two apart, so it keeps both.
    const retained = {}
    for (const [fieldName, fieldDef] of Object.entries(previousDescriptor?.schema || {})) {
      if (Object.hasOwn(schema, fieldName)) continue
      if (!stored?.options && !Object.hasOwn(runtime.schema, fieldName)) runtime.schema[fieldName] = fieldDef
      if (Object.hasOwn(runtime.schema, fieldName) || await isPopulated()) retained[fieldName] = fieldDef
    }
    const storageSchema = { ...schema, ...retained }

    const plan = await this.#withSlotPools(trx, pools => this.#planRegistration({
      tenant, resource, schema, storageSchema, relationships, canonicalFieldMap, mapLabel, idProperty, previousDescriptor, pools
    }))
    const declaration = toStoredJson(definition.declaration ?? { schema, relationships })
    const row = {
      schema_json: JSON.stringify(storageSchema),
      relationships_json: JSON.stringify(relationships || {}),
      definition_json: JSON.stringify({
        options: declaration.json,
        callbacks: declaration.callbacks,
        runtime,
        // Retirement outlives declarations that still list the field, and an online slot move its servers' starts.
        ...(stored?.retired?.length ? { retired: stored.retired } : {}),
        ...(stored?.slotMove ? { slotMove: stored.slotMove } : {})
      }),
    }
    const unchanged = previous &&
      Object.entries(row).every(([column, value]) => previous.resourceRow[column] === value) &&
      rowsSignature(previous.fieldRows, FIELD_ROW_COLUMNS) === rowsSignature(plan.fieldRows, FIELD_ROW_COLUMNS) &&
      rowsSignature(previous.relationshipRows, RELATIONSHIP_ROW_COLUMNS) === rowsSignature(plan.relationshipRows, RELATIONSHIP_ROW_COLUMNS)
    return { resourceRow, previous, previousDescriptor, isPopulated, plan, row, idProperty, unchanged }
  }

  async #writeRegistration (trx, definition, { resourceRow, previousDescriptor, isPopulated, plan, row, idProperty, unchanged }, { mapLabel, external }) {
    const { tenant, resource } = definition
    const now = this.knex.fn.now()
    if (unchanged) {
      // A declaration stored before unique keys existed gains its keys here.
      if (hasUniqueFields(previousDescriptor)) await this.#syncUniqueKeys(trx, previousDescriptor)
      return { descriptor: previousDescriptor, changed: false }
    }

    let resourceConfigId = resourceRow?.id
    if (resourceRow) {
      await trx('any_field_configs').where({ resource_config_id: resourceRow.id }).delete()
      await trx('any_relationship_configs').where({ resource_config_id: resourceRow.id }).delete()
      await this.#bumpVersion(trx, resourceRow, { ...row, updated_at: now })
    } else {
      try {
        const insert = () => applyInsertReturning(trx('any_resource_configs').insert({
          tenant_id: tenant,
          resource,
          ...row,
          schema_version: 1,
          created_at: now,
          updated_at: now,
        }), 'id')
        const [inserted] = await (external ? undoneAloneWhenRefused(trx, insert) : insert())
        resourceConfigId = inserted && typeof inserted === 'object' ? inserted.id : inserted
      } catch (error) {
        if (isWriteConflict(error)) creationRaces.add(error)
        throw error
      }
    }

    const stamp = { resource_config_id: resourceConfigId, created_at: now, updated_at: now }
    if (plan.fieldRows.length > 0) {
      await trx('any_field_configs').insert(plan.fieldRows.map(fieldRow => ({ ...fieldRow, ...stamp })))
    }
    if (plan.relationshipRows.length > 0) {
      await trx('any_relationship_configs').insert(plan.relationshipRows.map(relationshipRow => ({ ...relationshipRow, ...stamp })))
    }

    const descriptor = await this.#loadDescriptor(tenant, resource, trx, { idProperty })
    await this.#syncUniqueKeys(trx, descriptor)
    const changedField = Object.keys(previousDescriptor?.fields || {}).find(fieldName => {
      const previousField = previousDescriptor.fields[fieldName]
      const current = descriptor.fields[fieldName]
      if (!current || previousField.slot !== current.slot || previousField.slotType !== current.slotType) return true
      return previousField.slotType === 'belongsTo' &&
        previousDescriptor.belongsTo[previousField.alias]?.typeColumn !== descriptor.belongsTo[current.alias]?.typeColumn
    })
    if (changedField && await isPopulated()) {
      throw new Error(migrationRequired(resource, changedField, previousDescriptor, descriptor, mapLabel))
    }

    return { descriptor, changed: true }
  }

  #planRegistration ({ tenant, resource, schema, storageSchema, relationships, canonicalFieldMap, mapLabel, idProperty, previousDescriptor, pools }) {
    const used = new Set(reservedSlots(previousDescriptor))
    const canonicalOverrides = canonicalFieldMap ? new Map(Object.entries(canonicalFieldMap)) : null
    const entries = []
    const fieldRows = []
    const relationshipRows = []

    // ID attributes previously had no slot; append them without moving existing slots.
    const fields = Object.entries(storageSchema).sort(([, left], [, right]) =>
      Number(left?.type === 'id' && !left.belongsTo) - Number(right?.type === 'id' && !right.belongsTo)
    )
    for (const [fieldName, fieldDef] of fields) {
      if (fieldName === 'id' || (fieldName === idProperty && fieldDef?.type === 'id')) {
        canonicalOverrides?.delete(fieldName)
        continue
      }

      if (fieldDef?.belongsToPolymorphic) {
        if (canonicalOverrides?.has(fieldName)) {
          throw new Error(`${mapLabel} should not include polymorphic field '${fieldName}'`)
        }
        const alias = fieldDef.as || fieldName
        const { typeField, idField, types = [] } = fieldDef.belongsToPolymorphic
        relationshipRows.push({
          relationship_name: alias,
          relationship_type: 'belongsToPolymorphic',
          target_resource: null,
          slot_index: null,
          id_column: idField,
          type_column: typeField,
          relationship_key: null,
          through: null,
          foreign_key: null,
          other_key: null,
          alias,
          meta_json: JSON.stringify({ types }),
        })
        continue
      }

      if (fieldDef?.computed) {
        if (canonicalOverrides?.has(fieldName)) {
          throw new Error(`${mapLabel} should not include computed field '${fieldName}'`)
        }
        continue
      }

      if (fieldDef?.virtual === true) {
        if (canonicalOverrides?.has(fieldName)) {
          throw new Error(`${mapLabel} should not include virtual field '${fieldName}'`)
        }
        continue
      }

      let override = null
      // Retained fields are not part of the declaration, so its map does not cover them.
      if (canonicalOverrides && Object.hasOwn(schema, fieldName)) {
        if (!canonicalOverrides.has(fieldName)) {
          throw new Error(`${mapLabel} missing entry for field '${fieldName}'`)
        }
        const rawOverride = canonicalOverrides.get(fieldName)
        canonicalOverrides.delete(fieldName)

        if (fieldDef.belongsTo) {
          const normalized = typeof rawOverride === 'string'
            ? { idSlot: rawOverride }
            : rawOverride
          if (!normalized || !normalized.idSlot) {
            throw new Error(`${mapLabel} for belongsTo field '${fieldName}' requires idSlot`)
          }
          const parsed = parseBelongsToSlots(normalized, pools)
          reserveSlots(used, [parsed.idColumn, parsed.typeColumn])
          override = normalized
        } else {
          const slotColumn = typeof rawOverride === 'string'
            ? rawOverride
            : rawOverride?.slot || rawOverride?.slotColumn
          if (!slotColumn) {
            throw new Error(`${mapLabel} for field '${fieldName}' must provide a slot column`)
          }
          parseSimpleSlotColumn(slotColumn, pools)
          reserveSlots(used, [slotColumn])
          override = { slotColumn }
        }
      }
      entries.push({ fieldName, fieldDef, override })
    }

    if (canonicalOverrides && canonicalOverrides.size > 0) {
      const unknownFields = [...canonicalOverrides.keys()].join(', ')
      throw new Error(`${mapLabel} contains unknown fields: ${unknownFields}`)
    }

    // Reverse polymorphic linkage filters the id field by parent ids, so it is indexed
    // like a belongsTo slot unless it declares `indexed`. A stored one keeps its slot.
    const polymorphicIds = new Set([...Object.values(storageSchema), ...Object.values(relationships || {})]
      .map(definition => definition?.belongsToPolymorphic?.idField).filter(Boolean))
    for (const entry of entries) {
      if (entry.override || !polymorphicIds.has(entry.fieldName) || entry.fieldDef?.indexed !== undefined) continue
      const previous = previousDescriptor?.fields?.[entry.fieldName]
      if (previous?.slotType === slotPoolFor(entry.fieldDef)) entry.fieldDef = { ...entry.fieldDef, indexed: isIndexedSlot(previous.slot) }
      else entry.indexedByDefault = true
    }

    // Stored fields keep their slots, so declaration order never moves data.
    for (const entry of entries) {
      const previous = previousDescriptor?.fields?.[entry.fieldName]
      if (entry.override || !previous || previous.slotType !== slotPoolFor(entry.fieldDef)) continue
      if (previous.slotType !== 'belongsTo' && isIndexedSlot(previous.slot) !== (entry.fieldDef.indexed === true)) {
        throw indexedChange(resource, entry.fieldName, isIndexedSlot(previous.slot))
      }
      const columns = previous.slotType === 'belongsTo' ? belongsToColumns(previous.slotIndex) : [previous.slot]
      const available = previous.slotType === 'belongsTo'
        ? pools.belongsTo.includes(previous.slotIndex)
        : slotColumnsOf(pools, previous.slotType, isIndexedSlot(previous.slot)).includes(previous.slot)
      if (!available || columns.some(column => used.has(column))) continue
      columns.forEach(column => used.add(column))
      entry.override = previous.slotType === 'belongsTo' ? { idSlot: columns[0], typeSlot: columns[1] } : { slotColumn: previous.slot }
    }

    // Fields indexed by default go last and take a plain slot when no indexed one is
    // left or fits, so they never take a slot a field declaring `indexed: true` needs.
    for (const entry of [...entries.filter(entry => !entry.indexedByDefault), ...entries.filter(entry => entry.indexedByDefault)]) {
      const { fieldName, override } = entry
      let { fieldDef } = entry
      if (entry.indexedByDefault) {
        const pool = slotPoolFor(fieldDef)
        const fits = !exceedsIndexedString(fieldDef, pool)
        fieldDef = { ...fieldDef, indexed: fits && slotColumnsOf(pools, pool, true).some(column => !used.has(column)) }
      }
      const allocation = this.#assignFieldSlot({ ...fieldDef, fieldName }, used, override, pools, resource)
      if (!allocation) continue
      fieldRows.push(this.#fieldRow(fieldName, fieldDef, allocation))
      if (allocation.relationshipRow) relationshipRows.push(this.#relationshipRow(allocation.relationshipRow))
    }

    for (const [relName, relDef] of Object.entries(relationships || {})) {
      if (relDef?.type === 'manyToMany') {
        relationshipRows.push(this.#relationshipRow({
          name: relName,
          type: 'manyToMany',
          target: relDef.target || relName,
          relationshipKey: relDef.relationship || `${tenant}:${resource}:${relName}`,
          through: relDef.through,
          foreignKey: relDef.foreignKey,
          otherKey: relDef.otherKey,
          alias: relDef.as || relName,
          meta: relDef.meta || {},
        }))
      }
    }

    return { fieldRows, relationshipRows }
  }

  async #loadDescriptor (tenant, resource, trx, options = {}) {
    return (await this.#loadState(tenant, resource, trx, options))?.descriptor || null
  }

  // `resourceRow`: the config row the caller already read in `trx`, which holds it locked.
  async #loadState (tenant, resource, trx, options = {}) {
    const resourceRow = options.resourceRow || await (trx || this.knex)('any_resource_configs')
      .where({ tenant_id: tenant, resource })
      .first()
    if (!resourceRow) return null

    const fieldRows = await latest((trx || this.knex)('any_field_configs')
      .where({ resource_config_id: resourceRow.id }), options.locked)
      .select()

    const relationshipRows = await latest((trx || this.knex)('any_relationship_configs')
      .where({ resource_config_id: resourceRow.id }), options.locked)
      .select()

    return this.#stateOf({ tenant, resource, resourceRow, fieldRows, relationshipRows, idProperty: options.idProperty })
  }

  /**
   * The descriptors of every resource a tenant stored, read with one statement
   * per registry table however many resources there are, and remembered in the
   * cache unless read in `transaction`. `resources`: only these.
   * @returns {Promise<Array<Record<string, any>>>}
   */
  async listDescriptors (tenant, { transaction, resources } = {}) {
    const db = transaction || this.knex
    const configs = () => {
      const query = db('any_resource_configs').where({ tenant_id: tenant })
      return resources ? query.whereIn('resource', resources) : query
    }
    try {
      if (resources && !resources.length) return []
      const resourceRows = await configs().orderBy('id').select()
      if (!resourceRows.length) return []
      const configIds = () => configs().select('id')
      const byConfig = rows => Map.groupBy(rows, row => String(row.resource_config_id))
      const fieldRows = byConfig(await db('any_field_configs').whereIn('resource_config_id', configIds()).select())
      const relationshipRows = byConfig(await db('any_relationship_configs').whereIn('resource_config_id', configIds()).select())
      const descriptors = resourceRows.map(resourceRow => this.#stateOf({
        tenant,
        resource: resourceRow.resource,
        resourceRow,
        fieldRows: fieldRows.get(String(resourceRow.id)) || [],
        relationshipRows: relationshipRows.get(String(resourceRow.id)) || []
      }).descriptor)
      await this.#attachUniqueKeys(db, descriptors)
      return descriptors.map(descriptor => {
        if (!transaction) this.#rememberDescriptor(descriptor)
        return clone(descriptor)
      })
    } catch (error) {
      throw wrapUnexpectedError(error, {
        message: `Failed to load the descriptors of tenant '${tenant}'`,
        context: { tenant, phase: 'descriptor' }
      })
    }
  }

  #stateOf ({ tenant, resource, resourceRow, fieldRows, relationshipRows, idProperty }) {
    const slotState = this.#initializeSlotState()
    for (const row of fieldRows) {
      if (row.slot_type === 'belongsTo') {
        slotState.belongsTo = Math.max(slotState.belongsTo, row.slot_index)
      } else if (row.slot_type in slotState) {
        slotState[row.slot_type] = Math.max(slotState[row.slot_type], row.slot_index)
      }
    }

    const descriptor = this.#buildDescriptor({
      tenant,
      resource,
      schema: JSON.parse(resourceRow.schema_json),
      relationships: JSON.parse(resourceRow.relationships_json || '{}'),
      slotState,
      fieldRows,
      relationshipRows,
      idProperty,
    })

    const canonicalFieldMap = {}
    for (const [fieldName, fieldInfo] of Object.entries(descriptor.fields || {})) {
      if (fieldInfo.slotType === 'belongsTo') {
        const alias = fieldInfo.alias || BELONGS_TO_ALIAS(fieldName, descriptor.schema?.[fieldName] || {})
        const belongsToInfo = descriptor.belongsTo?.[alias]
        canonicalFieldMap[fieldName] = {
          idSlot: fieldInfo.slot,
          typeSlot: belongsToInfo?.typeColumn || `rel_${fieldInfo.slotIndex}_type`,
        }
      } else {
        canonicalFieldMap[fieldName] = fieldInfo.slot
      }
    }

    descriptor.canonicalFieldMap = canonicalFieldMap
    descriptor.schemaVersion = Number(resourceRow.schema_version ?? 1)
    descriptor.definition = resourceRow.definition_json ? JSON.parse(resourceRow.definition_json) : null
    // While an online move copies a field, its writes also go to the slot it moves to.
    const move = descriptor.definition?.slotMove
    if (move?.phase === 'copying' && descriptor.fields[move.field]?.slot === move.from) descriptor.fields[move.field].copySlot = move.to

    return { resourceRow, fieldRows, relationshipRows, descriptor }
  }

  #buildDescriptor ({ tenant, resource, schema, relationships, slotState, fieldRows, relationshipRows, idProperty }) {
    validateSchemaFieldNames(schema, resource)
    validateRelationshipFieldNames(relationships, resource)
    const fields = {}
    const reverseAttributes = {}
    const belongsTo = {}
    const manyToMany = {}
    const polymorphicBelongsTo = {}

    for (const row of fieldRows) {
      assertFieldName(row.field_name, `stored field in '${resource}'`)
      assertFieldName(row.alias, `stored relationship alias in '${resource}'`)
      if (['date', 'time'].includes(schema?.[row.field_name]?.type) && row.slot_type !== 'string') {
        throw new Error(`AnyAPI temporal storage migration required for '${resource}.${row.field_name}': calendar dates and times must use string slots. See 33-migrating-to-v2.md.`)
      }
      fields[row.field_name] = {
        slot: row.slot_column,
        slotType: row.slot_type,
        slotIndex: row.slot_index,
        // belongsTo slots are always indexed by parent id.
        indexed: row.slot_type === 'belongsTo' || isIndexedSlot(row.slot_column),
        nullable: row.nullable === 1 || row.nullable === true,
        required: row.required === 1 || row.required === true,
        target: row.target_resource,
        alias: row.alias,
        meta: row.meta_json ? JSON.parse(row.meta_json) : undefined,
      }

      reverseAttributes[row.slot_column] = row.field_name
    }

    for (const row of relationshipRows) {
      assertFieldName(row.relationship_name, `stored relationship in '${resource}'`)
      assertFieldName(row.alias, `stored relationship alias in '${resource}'`)
      if (row.relationship_type === 'belongsTo') {
        const alias = row.alias || row.relationship_name
        belongsTo[alias] = {
          alias,
          field: reverseAttributes[row.id_column] ?? row.relationship_name,
          target: row.target_resource,
          slotIndex: row.slot_index,
          idColumn: row.id_column,
          typeColumn: row.type_column,
        }
      } else if (row.relationship_type === 'manyToMany') {
        manyToMany[row.relationship_name] = {
          alias: row.alias || row.relationship_name,
          relationship: row.relationship_key,
          target: row.target_resource || row.relationship_name,
          through: row.through,
          foreignKey: row.foreign_key,
          otherKey: row.other_key,
          meta: row.meta_json ? JSON.parse(row.meta_json) : undefined,
        }
      }
    }

    const schemaObj = schema || {}
    for (const [fieldName, fieldDef] of Object.entries(schemaObj)) {
      if (!fieldDef?.belongsToPolymorphic) continue
      const alias = fieldDef.as || fieldName
      const { typeField, idField, types = [] } = fieldDef.belongsToPolymorphic
      const typeEntry = fields[typeField] || null
      const idEntry = fields[idField] || null
      polymorphicBelongsTo[alias] = {
        alias,
        typeField,
        idField,
        typeColumn: typeEntry?.slot || null,
        idColumn: idEntry?.slot || null,
        types,
      }
    }

    for (const [relName, relDef] of Object.entries(relationships || {})) {
      if (!relDef?.belongsToPolymorphic) continue
      const alias = relDef.as || relName
      const { typeField, idField, types = [] } = relDef.belongsToPolymorphic
      const typeEntry = fields[typeField] || null
      const idEntry = fields[idField] || null
      polymorphicBelongsTo[alias] = {
        alias,
        typeField,
        idField,
        typeColumn: typeEntry?.slot || null,
        idColumn: idEntry?.slot || null,
        types,
      }
    }

    return {
      tenant,
      resource,
      idProperty: resolveIdProperty(schema, idProperty),
      schema,
      relationships,
      canonical: DEFAULT_CANONICAL_CONFIG,
      fields,
      belongsTo,
      manyToMany,
      polymorphicBelongsTo,
      reverseAttributes,
      slotState,
    }
  }

  #initializeSlotState () {
    return {
      string: 0,
      number: 0,
      boolean: 0,
      date: 0,
      json: 0,
      belongsTo: 0,
    }
  }

  // Callers reserve explicit and preserved slots in `used` before assigning;
  // other fields take the first free slot of their pool.
  #assignFieldSlot (fieldDef, used, canonicalOverride, pools, resource) {
    if (fieldDef.belongsTo) {
      return this.#assignBelongsTo(fieldDef, used, canonicalOverride, pools, resource)
    }

    const { type } = fieldDef
    if (!type) {
      return null
    }
    if (!SUPPORTED_TYPES.has(type)) {
      throw new Error(`Field '${resource}.${fieldDef.fieldName}' has the type '${type}', which AnyAPI storage cannot keep; use one of ${[...SUPPORTED_TYPES].join(', ')}, or keep the resource on Knex table storage`)
    }

    const pool = slotPoolFor(fieldDef)
    if (!pool) {
      throw new Error(`No slot pool defined for type '${type}'`)
    }

    if (canonicalOverride) {
      const slotColumn = typeof canonicalOverride === 'string'
        ? canonicalOverride
        : canonicalOverride.slot || canonicalOverride.slotColumn
      if (!slotColumn) {
        throw new Error(`Canonical mapping for field '${fieldDef.fieldName}' must provide a slot column`)
      }
      const { slotType, slotIndex } = parseSimpleSlotColumn(slotColumn, pools)
      if (slotType !== pool) {
        throw new Error(
          `Canonical slot '${slotColumn}' does not match expected type '${pool}' for field '${fieldDef.fieldName}'`
        )
      }
      this.#assertFitsSlot(fieldDef, pool, slotColumn)
      used.add(slotColumn)
      return { slotType: pool, slotIndex, slotColumn }
    }

    const indexed = fieldDef.indexed === true
    if (indexed && !pools.indexed?.[pool]) {
      throw new Error(`Field '${fieldDef.fieldName}' is declared indexed, but AnyAPI ${pool} slots cannot be indexed`)
    }
    const columns = slotColumnsOf(pools, pool, indexed)
    const slotColumn = columns.find(column => !used.has(column))
    if (!slotColumn) {
      throw slotsExhausted(pool, indexed, `${resource}.${fieldDef.fieldName}`)
    }
    this.#assertFitsSlot(fieldDef, pool, slotColumn)
    used.add(slotColumn)
    return { slotType: pool, slotIndex: columns.indexOf(slotColumn) + 1, slotColumn }
  }

  #assertFitsSlot (fieldDef, pool, slotColumn) {
    if (isIndexedSlot(slotColumn) && exceedsIndexedString(fieldDef, pool)) {
      throw new Error(`Field '${fieldDef.fieldName}' allows ${fieldDef.maxLength} characters, but indexed string slots hold at most ${INDEXED_STRING_LENGTH}`)
    }
  }

  #assignBelongsTo (fieldDef, used, canonicalOverride, pools, resource) {
    const alias = BELONGS_TO_ALIAS(fieldDef.fieldName || '', fieldDef)
    const relationshipKey = fieldDef.relationshipKey || null

    let slotIndex
    if (canonicalOverride) {
      const normalized = typeof canonicalOverride === 'string'
        ? { idSlot: canonicalOverride }
        : canonicalOverride
      slotIndex = parseBelongsToSlots(normalized || {}, pools).slotIndex
    } else {
      slotIndex = pools.belongsTo.find(index => belongsToColumns(index).every(column => !used.has(column)))
      if (slotIndex === undefined) {
        throw slotsExhausted('belongsTo', false, `${resource}.${fieldDef.fieldName}`)
      }
    }
    const [idColumn, typeColumn] = belongsToColumns(slotIndex)
    used.add(idColumn)
    used.add(typeColumn)

    return {
      slotType: 'belongsTo',
      slotIndex,
      slotColumn: idColumn,
      relationshipRow: {
        name: alias,
        type: 'belongsTo',
        target: fieldDef.belongsTo,
        slotIndex,
        idColumn,
        typeColumn,
        relationshipKey,
        alias,
      },
    }
  }
}

/**
 * Moves a stored AnyAPI field's values into a free slot of the other kind, so
 * its `indexed` declaration can change; run it from a migration, before the
 * servers that declare the new setting register. With `online: true` the
 * resource's writes go on during it. See AnyapiRegistry#moveFieldSlot.
 * @param {import('knex').Knex} knex
 * @param {{ tenant: string, resource: string, field: string, indexed: boolean }} params
 * @param {{ transaction?: import('knex').Knex.Transaction, online?: boolean, batchSize?: number, onProgress?: (step: { phase: 'copy' | 'verify' | 'clear', records: number }) => unknown }} [options]
 */
export const moveAnyApiFieldSlot = (knex, params, options) => new AnyapiRegistry({ knex }).moveFieldSlot(params, options)
