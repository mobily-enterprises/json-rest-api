import { listKnexTableColumns, listKnexTableIndexes, normalizeRows, readKnexMysqlCharacterColumns } from '../dbIntrospection.js'
import { databaseFamily } from '../querying-writing/database-capabilities.js'
import { SCHEMA_VERSION_COLUMN, UNIQUE_KEY_COLUMNS, UNIQUE_KEY_LENGTH, defineUniqueKeyTable, ensureUniqueKeyTriggers, uniqueKeyIndexName } from './unique-keys.js'

// Default layout of any_records. The registry reads the actual columns, so a
// migration that adds slots raises the limits for every server.
export const SLOT_LIMITS = Object.freeze({
  string: 10,
  number: 10,
  boolean: 5,
  date: 5,
  json: 5,
  belongsTo: 5,
})

// Indexed slots carry a (tenant_id, resource, slot) index. Fields declared
// `indexed: true` take them; every index costs each write to any_records.
export const INDEXED_SLOT_LIMITS = Object.freeze({
  string: 20,
  number: 10,
  boolean: 0,
  date: 5,
})

// Indexed string slots are VARCHAR so MySQL can index them whole.
export const INDEXED_STRING_LENGTH = 255

// Tenant ids and resource names lead every any_records key. On MySQL and MariaDB
// they are VARCHAR(64), so tenant_id, resource and two VARCHAR(255) slots fit
// InnoDB's 3,072-byte key in utf8mb4; the limit holds on every database.
export const ANYAPI_NAME_LENGTH = 64
const KEY_NAME_COLUMNS = ['tenant_id', 'resource']

/**
 * Refuse a tenant id or resource name longer than any_records holds.
 * @param {string} label
 * @param {string} value
 */
export const assertAnyApiNameLength = (label, value) => {
  // Counted in code points, as MySQL and PostgreSQL count a VARCHAR's characters.
  const length = [...value].length
  if (length > ANYAPI_NAME_LENGTH) {
    throw new Error(`AnyAPI ${label} '${value}' is ${length} characters long; AnyAPI ${label}s hold at most ${ANYAPI_NAME_LENGTH} characters`)
  }
}

const SLOT_COLUMNS = {
  string: index => [`string_${index}`],
  number: index => [`number_${index}`],
  boolean: index => [`boolean_${index}`],
  date: index => [`date_${index}`],
  json: index => [`json_${index}`],
  belongsTo: index => [`rel_${index}_id`, `rel_${index}_type`],
}

export const indexedSlotColumn = (pool, index) => `indexed_${pool}_${index}`

const addSlotColumn = (table, column) => {
  if (UNIQUE_KEY_COLUMNS.includes(column)) return table.string(column, UNIQUE_KEY_LENGTH)
  const [, indexed, pool] = /^(indexed_)?([a-z]+)_/.exec(column)
  if (pool === 'number') table.double(column)
  else if (pool === 'boolean') table.boolean(column)
  else if (pool === 'date') table.dateTime(column, { precision: 6 })
  else if (pool === 'rel' || indexed) table.string(column, INDEXED_STRING_LENGTH)
  else table.text(column)
}

const resolveSlotCounts = (slots = {}, limits = SLOT_LIMITS, { label = 'slot', minimum = 1 } = {}) => {
  if (!slots || typeof slots !== 'object' || Array.isArray(slots)) {
    throw new Error(`AnyAPI ${label}s must be an object of slot counts`)
  }
  for (const [pool, count] of Object.entries(slots)) {
    if (!Object.hasOwn(limits, pool)) throw new Error(`Unknown AnyAPI ${label} pool '${pool}'`)
    if (!Number.isInteger(count) || count < minimum) {
      throw new Error(`AnyAPI ${pool} ${label} count must be ${minimum ? 'a positive' : 'a non-negative'} integer`)
    }
  }
  return { ...limits, ...slots }
}

const layoutColumns = (counts, indexedCounts) => [
  ...Object.entries(counts).flatMap(([pool, count]) => Array.from({ length: count }, (_, index) => SLOT_COLUMNS[pool](index + 1)).flat()),
  ...Object.entries(indexedCounts).flatMap(([pool, count]) => Array.from({ length: count }, (_, index) => indexedSlotColumn(pool, index + 1))),
  ...UNIQUE_KEY_COLUMNS
]

const slotIndexName = column => `any_records_${column}_idx`

export const DEFAULT_CANONICAL_CONFIG = {
  scopeName: 'anyapi_records',
  tableName: 'any_records',
  type: 'anyapi_records',
  logicalIdColumn: 'logical_id',
  tenantColumn: 'tenant_id',
  resourceColumn: 'resource',
  relationshipColumn: 'relationship',
  leftIdColumn: 'left_id',
  leftResourceColumn: 'left_resource',
  rightIdColumn: 'right_id',
  rightResourceColumn: 'right_resource',
}

// Several servers may start at once: DDL another one completed first is success.
const tolerateConcurrentDdl = async (run, done) => {
  try {
    await run()
  } catch (error) {
    if (!await done().catch(() => false)) throw error
  }
}

const CANONICAL_TABLES = ['any_records', 'any_links', 'any_resource_configs', 'any_field_configs', 'any_relationship_configs', 'any_unique_keys', 'any_moved_slots']

// The canonical tables' columns, read with one statement, and each table's
// indexes, read once per table, both read again only after a change to the
// tables: each check would otherwise be a catalog query.
const canonicalLayout = knex => {
  /** @type {Promise<Map<string, Map<string, number | null>>> | undefined} */
  let reading
  /** @type {Map<string, Promise<Map<string, { valid: boolean, building: boolean }>>>} */
  const indexes = new Map()
  return {
    /** @param {string} tableName */
    columns: async tableName => (await (reading ||= listKnexTableColumns(knex, CANONICAL_TABLES))).get(tableName),
    /** @param {string} tableName */
    indexes: tableName => {
      if (!indexes.has(tableName)) indexes.set(tableName, listKnexTableIndexes(knex, tableName))
      return indexes.get(tableName)
    },
    changed: () => {
      reading = undefined
      indexes.clear()
    }
  }
}

// Returns whether the table was missing, so its indexes can be built offline.
const ensureTable = async (knex, layout, tableName, tableBuilder) => {
  if (await layout.columns(tableName)) return false
  try {
    await tolerateConcurrentDdl(() => knex.schema.createTable(tableName, tableBuilder), () => knex.schema.hasTable(tableName))
  } finally { layout.changed() }
  return true
}

// Resolves true when it added the column.
const ensureColumn = async (knex, layout, tableName, columnName, columnBuilder) => {
  const columns = await layout.columns(tableName)
  if (!columns || columns.has(columnName)) return false
  try {
    await tolerateConcurrentDdl(() => knex.schema.table(tableName, columnBuilder), () => knex.schema.hasColumn(tableName, columnName))
  } finally { layout.changed() }
  return true
}

// Missing, or left invalid by an interrupted PostgreSQL build, and no session is building it.
const lacksIndex = async (layout, tableName, indexName) => {
  const state = (await layout.indexes(tableName)).get(indexName)
  return !state?.valid && !state?.building
}

// Only while the index was missing can records share a logical id. The refusal
// names them, and nothing is rewritten: which record keeps the id is the owner's choice.
const sharedLogicalIdsRefusal = async (knex, indexName) => {
  const columns = ['tenant_id', 'resource', 'logical_id']
  const shared = knex('any_records').whereNotNull('logical_id').groupBy(columns).havingRaw('count(*) > 1')
  const [{ shared_ids: count }] = await knex.count('* as shared_ids').from(shared.clone().select(columns).as('shared'))
  if (!Number(count)) return null
  const examples = await shared.clone().select(columns).count('* as records').orderBy(columns).limit(5)
  const named = examples.map(row => `tenant '${row.tenant_id}', resource '${row.resource}', logical_id '${row.logical_id}' (${Number(row.records)} records)`)
  return new Error(`AnyAPI record repair required before ${indexName} can be restored: ${Number(count)} logical id${Number(count) === 1 ? ' is' : 's are'} each held by several any_records rows: ${named.join('; ')}${Number(count) > named.length ? '; …' : ''}. Give each record its own logical_id, then start again.`)
}

/**
 * Create missing secondary indexes, skipping one whose `coveredBy` index exists
 * and rebuilding one a PostgreSQL build left invalid. With `online` they are built
 * without blocking writes: in place on MySQL, and concurrently on PostgreSQL unless
 * the pool has a single connection or `knex` is a transaction, which build blocking.
 * SQLite always builds under its write lock. Every build reads the whole table, so
 * on a big table run it from a migration before the deploy. A `layout` answers the
 * first look at the table's indexes from its reading, and learns of any build.
 */
export const ensureIndexes = async (knex, tableName, indexes, { online, layout }) => {
  const client = knex.client.config.client
  const pg = ['pg', 'postgresql'].includes(client)
  const mysql = ['mysql', 'mysql2'].includes(client)
  // The build lock needs a connection of its own beside the builds.
  const concurrently = online && pg && !knex.isTransaction && (knex.client.pool?.max ?? 0) > 1
  const missing = async (listing = listKnexTableIndexes(knex, tableName)) => {
    const existing = await listing
    return indexes.filter(({ name, coveredBy }) => !existing.get(name)?.valid && !existing.get(name)?.building && !existing.get(coveredBy)?.valid)
      .map(index => ({ ...index, invalid: existing.has(index.name) }))
  }
  const columnList = columns => columns.map(() => '??').join(', ')
  const build = async pending => {
    if (mysql) {
      // One statement adds them all: MySQL then reads the table once, not once per index.
      await tolerateConcurrentDdl(
        () => knex.raw(
          `alter table ?? ${pending.map(({ columns, unique }) => `add ${unique ? 'unique ' : ''}index ?? (${columnList(columns)})`).join(', ')}${online ? ', algorithm=inplace, lock=none' : ''}`,
          [tableName, ...pending.flatMap(({ name, columns }) => [name, ...columns])]
        ),
        async () => {
          const existing = await listKnexTableIndexes(knex, tableName)
          return pending.every(({ name }) => existing.has(name))
        }
      )
      return
    }
    for (const { name, columns, invalid, unique } of pending) {
      if (invalid) await knex.raw(`drop index ${concurrently ? 'concurrently ' : ''}if exists ??`, [name])
      await tolerateConcurrentDdl(
        () => knex.raw(`create ${unique ? 'unique ' : ''}index ${concurrently ? 'concurrently ' : ''}if not exists ?? on ?? (${columnList(columns)})`, [name, tableName, ...columns]),
        async () => (await listKnexTableIndexes(knex, tableName)).has(name)
      )
    }
  }
  const pending = await missing(layout?.indexes(tableName))
  if (!pending.length) return
  try {
    // Under the build lock, another server may have built some of them meanwhile.
    if (concurrently) await withPgIndexBuildLock(knex, tableName, async () => build(await missing()))
    else await build(pending)
  } finally { layout?.changed() }
}

// Concurrent builds on one table deadlock each other, so one server builds at a
// time. The lock lives on an idle session, which concurrent builds never wait
// for. A server that finds it taken carries on: the holder builds the same indexes.
const withPgIndexBuildLock = async (knex, tableName, build) => {
  const connection = await knex.client.acquireConnection()
  const lock = name => knex.select(knex.raw(`${name}(hashtext(?)) as result`, [`json-rest-api:indexes:${tableName}`]))
    .connection(connection).first()
  try {
    if (!(await lock('pg_try_advisory_lock')).result) return
    try {
      await build()
    } finally {
      await lock('pg_advisory_unlock')
    }
  } finally {
    await knex.client.releaseConnection(connection)
  }
}

/**
 * Create or upgrade the shared canonical tables. Run it from a migration, or let
 * the plugin run it at start-up. Counts only add missing slot columns, never
 * drop them; any_records always has at least the default layout.
 * @param {import('knex').Knex} knex
 * @param {{
 *   slots?: Partial<Record<keyof typeof SLOT_LIMITS, number>>,
 *   indexedSlots?: Partial<Record<keyof typeof INDEXED_SLOT_LIMITS, number>>
 * }} [options]
 */
export const ensureAnyApiSchema = async (knex, { slots, indexedSlots } = {}) => {
  const counts = resolveSlotCounts(slots)
  const indexedCounts = resolveSlotCounts(indexedSlots, INDEXED_SLOT_LIMITS, { label: 'indexed slot', minimum: 0 })
  const layout = canonicalLayout(knex)
  const nameLength = databaseFamily(knex) === 'mysql' ? ANYAPI_NAME_LENGTH : 255
  const created = await ensureTable(knex, layout, 'any_records', (table) => {
    table.increments('id').primary()
    table.string('logical_id')
    table.string('tenant_id', nameLength).notNullable()
    table.string('resource', nameLength).notNullable()
    table.integer(SCHEMA_VERSION_COLUMN)

    layoutColumns(counts, indexedCounts).forEach(column => addSlotColumn(table, column))

    table.dateTime('created_at').defaultTo(knex.fn.now()).notNullable()
    table.dateTime('updated_at').defaultTo(knex.fn.now()).notNullable()
    table.dateTime('deleted_at')

    // (tenant_id, resource) leads both of these and the id-ordered index below, which serve every filter it would.
    table.unique(['tenant_id', 'resource', 'logical_id'], 'any_records_tenant_resource_logical_id_unique')
    table.index(['resource'])
  })

  let recordColumns = await layout.columns('any_records')
  const missing = layoutColumns(counts, indexedCounts).filter(column => !recordColumns.has(column))
  if (missing.length) {
    try {
      await tolerateConcurrentDdl(
        () => knex.schema.alterTable('any_records', (table) => missing.forEach(column => addSlotColumn(table, column))),
        async () => {
          const columns = new Set(Object.keys(await knex('any_records').columnInfo()))
          return missing.every(column => columns.has(column))
        }
      )
    } finally { layout.changed() }
    recordColumns = await layout.columns('any_records')
  }

  if (['pg', 'postgresql', 'mysql', 'mysql2'].includes(knex.client.config.client)) {
    const precisions = [...recordColumns].filter(([column]) => /^(indexed_)?date_\d+$/.test(column)).map(([, precision]) => precision)
    if (!precisions.length || precisions.some(precision => precision !== 6)) {
      throw new Error('AnyAPI temporal storage migration required: every any_records date slot must use timestamp/datetime precision 6. See 33-migrating-to-v2.md.')
    }
  }

  const addedLogicalId = await ensureColumn(knex, layout, 'any_records', 'logical_id', (table) => {
    table.string('logical_id')
  })
  // Nullable without a default, so every database adds it without rewriting the table.
  const addedSchemaVersion = await ensureColumn(knex, layout, 'any_records', SCHEMA_VERSION_COLUMN, (table) => {
    table.integer(SCHEMA_VERSION_COLUMN)
  })
  const logicalIdIndex = 'any_records_tenant_resource_logical_id_unique'
  if (await lacksIndex(layout, 'any_records', logicalIdIndex)) {
    const refusal = await sharedLogicalIdsRefusal(knex, logicalIdIndex)
    if (refusal) throw refusal
    try {
      await ensureIndexes(knex, 'any_records', [{ name: logicalIdIndex, columns: ['tenant_id', 'resource', 'logical_id'], unique: true }], { online: true, layout })
    } catch (error) {
      // A record written during the build may share an id the check saw free.
      // A failed statement leaves a PostgreSQL transaction unable to ask.
      throw (!knex.isTransaction && await sharedLogicalIdsRefusal(knex, logicalIdIndex).catch(() => null)) || error
    }
  }

  // Writes always set logical_id, so only rows from before the column lack one:
  // they take their row number, in one statement. A later start asks first
  // whether one still lacks it (an upgrade can stop between the two, as MySQL
  // commits DDL on its own). It asks per stored resource: rows of a tenant and
  // resource with no config row are never served. Each probe seeks the
  // (tenant_id, resource, logical_id) unique index, where NULL is indexed on
  // every supported database, so the cost follows the resources, not the records.
  const missingLogicalId = async () => !created && (await layout.columns('any_resource_configs')) &&
    await knex({ c: 'any_resource_configs' })
      .whereExists(knex({ r: 'any_records' }).select(knex.raw('1'))
        .whereColumn('r.tenant_id', 'c.tenant_id').whereColumn('r.resource', 'c.resource').whereNull('r.logical_id'))
      .first(knex.raw('1 as ??', ['missing']))
  if (addedLogicalId || await missingLogicalId()) {
    const text = { mysql: 'char', pg: 'varchar' }[databaseFamily(knex)] || 'text'
    await knex('any_records').whereNull('logical_id').update({ logical_id: knex.raw(`cast(?? as ${text})`, ['id']) })
  }

  const linksCreated = await ensureTable(knex, layout, 'any_links', (table) => {
    table.increments('id').primary()
    table.string('tenant_id').notNullable()
    table.string('relationship').notNullable()
    table.string('inverse_relationship')
    table.string('left_resource').notNullable()
    table.string('left_id').notNullable()
    table.string('right_resource').notNullable()
    table.string('right_id').notNullable()
    table.text('payload')
    table.dateTime('created_at').defaultTo(knex.fn.now()).notNullable()
    table.dateTime('updated_at').defaultTo(knex.fn.now()).notNullable()

    // Reads of a relationship's every link (search membership).
    table.index(['tenant_id', 'relationship'])
    table.index(['tenant_id', 'inverse_relationship'])
    table.index(['tenant_id', 'left_resource'])
    table.index(['tenant_id', 'right_resource'])
  })

  // Filters on indexed fields, child lookups by parent id and link lookups by
  // record id all stay inside one tenant's rows.
  const recordIndexes = [...recordColumns.keys()]
    .filter(column => /^(indexed_[a-z]+_\d+|rel_\d+_id)$/.test(column))
    .map(column => ({ name: slotIndexName(column), columns: ['tenant_id', 'resource', column] }))
  // A unique field's key is unique within its tenant's resource.
  const keyIndexes = UNIQUE_KEY_COLUMNS.map(column => ({ name: uniqueKeyIndexName(column), columns: ['tenant_id', 'resource', column], unique: true }))
  // Pages of one resource in id order (field migrations, backfills). MySQL and SQLite
  // indexes end in the row id, so there an older table's (tenant_id, resource) serves them.
  const idOrder = {
    name: 'any_records_tenant_resource_id_idx',
    columns: ['tenant_id', 'resource', 'id'],
    ...(['pg', 'postgresql'].includes(knex.client.config.client) ? {} : { coveredBy: 'any_records_tenant_id_resource_index' })
  }
  await ensureIndexes(knex, 'any_records', [idOrder, ...recordIndexes, ...keyIndexes], { online: !created, layout })
  // Link reads name one side's record ids and the relationship; record deletes name
  // the ids alone. Older tables keep their (tenant_id, left_id) and (tenant_id, right_id).
  await ensureIndexes(knex, 'any_links', [
    { name: 'any_links_tenant_left_id_relationship_idx', columns: ['tenant_id', 'left_id', 'relationship'] },
    { name: 'any_links_tenant_right_id_inverse_relationship_idx', columns: ['tenant_id', 'right_id', 'inverse_relationship'] }
  ], { online: !linksCreated, layout })

  await ensureTable(knex, layout, 'any_resource_configs', (table) => {
    table.increments('id').primary()
    table.string('tenant_id').notNullable()
    table.string('resource').notNullable()
    table.text('schema_json').notNullable()
    table.text('relationships_json').notNullable()
    // Holds the search schema and runtime additions too: MySQL TEXT stops at 64 KB.
    table.text('definition_json', 'longtext')
    table.integer('schema_version').notNullable().defaultTo(1)
    table.dateTime('created_at').defaultTo(knex.fn.now()).notNullable()
    table.dateTime('updated_at').defaultTo(knex.fn.now()).notNullable()

    table.unique(['tenant_id', 'resource'])
  })
  await ensureColumn(knex, layout, 'any_resource_configs', 'definition_json', (table) => {
    table.text('definition_json', 'longtext')
  })
  await ensureColumn(knex, layout, 'any_resource_configs', 'schema_version', (table) => {
    table.integer('schema_version').notNullable().defaultTo(1)
  })

  await ensureTable(knex, layout, 'any_field_configs', (table) => {
    table.increments('id').primary()
    table.integer('resource_config_id').unsigned().notNullable()
      .references('id').inTable('any_resource_configs').onDelete('CASCADE')
    table.string('field_name').notNullable()
    table.string('slot_type').notNullable()
    table.integer('slot_index').notNullable()
    table.string('slot_column').notNullable()
    table.boolean('nullable').defaultTo(false).notNullable()
    table.boolean('required').defaultTo(false).notNullable()
    table.string('target_resource')
    table.string('alias')
    table.text('meta_json')
    table.dateTime('created_at').defaultTo(knex.fn.now()).notNullable()
    table.dateTime('updated_at').defaultTo(knex.fn.now()).notNullable()

    table.unique(['resource_config_id', 'field_name'])
    table.unique(['resource_config_id', 'slot_column'], 'any_field_configs_resource_slot_unique')
    table.index(['resource_config_id'])
  })
  if (await lacksIndex(layout, 'any_field_configs', 'any_field_configs_resource_slot_unique')) {
    const shared = await knex('any_field_configs')
      .select('resource_config_id', 'slot_column')
      .groupBy('resource_config_id', 'slot_column')
      .havingRaw('count(*) > 1')
      .first()
    if (shared) {
      throw new Error(`AnyAPI slot metadata repair required: several fields of resource config ${shared.resource_config_id} share ${shared.slot_column}. Reassign them before upgrading.`)
    }
    await ensureIndexes(knex, 'any_field_configs', [{ name: 'any_field_configs_resource_slot_unique', columns: ['resource_config_id', 'slot_column'], unique: true }], { online: true, layout })
  }

  await ensureTable(knex, layout, 'any_relationship_configs', (table) => {
    table.increments('id').primary()
    table.integer('resource_config_id').unsigned().notNullable()
      .references('id').inTable('any_resource_configs').onDelete('CASCADE')
    table.string('relationship_name').notNullable()
    table.string('relationship_type').notNullable()
    table.string('target_resource')
    table.integer('slot_index')
    table.string('id_column')
    table.string('type_column')
    table.string('relationship_key')
    table.string('through')
    table.string('foreign_key')
    table.string('other_key')
    table.string('alias')
    table.text('meta_json')
    table.dateTime('created_at').defaultTo(knex.fn.now()).notNullable()
    table.dateTime('updated_at').defaultTo(knex.fn.now()).notNullable()

    table.unique(['resource_config_id', 'relationship_name'], 'any_relationship_configs_resource_relationship_unique')
    table.index(['resource_config_id'])
  })

  await ensureTable(knex, layout, 'any_unique_keys', defineUniqueKeyTable)
  // 3.6.0's triggers refuse writes to moved slots, so they are replaced before the cleanup clears them.
  await ensureUniqueKeyTriggers(knex, recordColumns.keys(), { storedVersions: !created && !addedSchemaVersion })
  await dropMovedSlots(knex, layout)
}

/**
 * 3.6.0 kept a moved field's old slot full and refused writes to it, listed
 * in any_moved_slots. Without that guard the slot is free again, so its old
 * values are cleared, before a new field can take it, and the list and
 * SQLite's refusing triggers go (the others' trigger bodies are replaced).
 */
const dropMovedSlots = async (knex, layout) => {
  if (!await layout.columns('any_moved_slots')) return
  try {
    await knex.transaction(async (trx) => {
      // SQLite's own triggers would refuse the clearing below.
      if (['sqlite3', 'better-sqlite3'].includes(knex.client.config.client)) {
        for (const event of ['insert', 'update']) await trx.raw(`drop trigger if exists any_records_moved_slots_${event}`)
      }
      for (const { tenant_id: tenant, resource, slot } of await trx('any_moved_slots').select('tenant_id', 'resource', 'slot')) {
        await trx('any_records').where({ tenant_id: tenant, resource }).update({ [slot]: null })
      }
      await trx.schema.dropTable('any_moved_slots')
    })
  } finally { layout.changed() }
}

/**
 * Narrow any_records.tenant_id and resource to VARCHAR(64) on MySQL and MariaDB,
 * the layout new installs get there, so a positioning index over them, a
 * belongs-to or indexed string group and the position slot fits an InnoDB key.
 * It refuses, naming them, while a row holds a longer value, and runs in a
 * strict session, so no value is ever cut short. MySQL copies the table and
 * holds its writes meanwhile: run it from a migration, in a maintenance window
 * on a big table. Elsewhere, and on columns already narrow, it does nothing.
 * @param {import('knex').Knex} knex
 * @returns {Promise<boolean>} whether it narrowed the columns
 */
export const narrowAnyApiKeyColumns = async (knex) => {
  if (databaseFamily(knex) !== 'mysql') return false
  if (knex.isTransaction) throw new Error('narrowAnyApiKeyColumns runs DDL, which MySQL commits on its own; pass the Knex instance, not a transaction')
  const columns = await readKnexMysqlCharacterColumns(knex, 'any_records', KEY_NAME_COLUMNS)
  if (columns.size !== KEY_NAME_COLUMNS.length) throw new Error('AnyAPI storage tables are missing; run ensureAnyApiSchema in a migration')
  const wide = KEY_NAME_COLUMNS.filter(column => columns.get(column).length > ANYAPI_NAME_LENGTH)
  if (!wide.length) return false
  const connection = await knex.client.acquireConnection()
  const on = query => query.connection(connection)
  try {
    const [{ mode }] = normalizeRows(await on(knex.raw('select @@session.sql_mode as mode')))
    await on(knex.raw("set session sql_mode = concat_ws(',', @@session.sql_mode, 'STRICT_ALL_TABLES')"))
    try {
      const longer = query => query.where(where => wide.forEach(column => where.orWhereRaw('char_length(??) > ?', [column, ANYAPI_NAME_LENGTH])))
      const examples = await on(longer(knex('any_records')).distinct(KEY_NAME_COLUMNS).orderBy(KEY_NAME_COLUMNS).limit(6))
      if (examples.length) {
        const named = examples.slice(0, 5).map(row => `tenant '${row.tenant_id}', resource '${row.resource}'`)
        throw new Error(`AnyAPI cannot narrow any_records.${wide.join(' and ')} to ${ANYAPI_NAME_LENGTH} characters: rows hold longer values (${named.join('; ')}${examples.length > 5 ? '; …' : ''}). Rename those tenants and resources, then run it again.`)
      }
      for (const column of wide) {
        if (!/^\w+$/.test(columns.get(column).collation)) throw new Error(`Unexpected collation '${columns.get(column).collation}' on any_records.${column}`)
      }
      await on(knex.raw(`alter table ?? ${wide.map(column => `modify ?? varchar(${ANYAPI_NAME_LENGTH}) collate ${columns.get(column).collation} not null`).join(', ')}`, ['any_records', ...wide]))
    } finally {
      await on(knex.raw('set session sql_mode = ?', [mode]))
    }
  } finally {
    await knex.client.releaseConnection(connection)
  }
  return true
}

// The default unindexed layout, for migrations written against it.
export const SLOT_POOLS = Object.fromEntries(Object.entries(SLOT_LIMITS).map(([pool, count]) => {
  const indexes = Array.from({ length: count }, (_, index) => index + 1)
  return [pool, pool === 'belongsTo' ? indexes : indexes.map(index => SLOT_COLUMNS[pool](index)[0])]
}))

/**
 * Read the slot columns any_records actually has. Slots are numbered from 1
 * without gaps; a pool ends at its first missing column. `indexed` lists the
 * indexed columns of each pool that has them.
 * @param {import('knex').Knex | import('knex').Knex.Transaction} db
 */
export const readSlotPools = async (db) => {
  const columns = new Set(Object.keys(await db('any_records').columnInfo()))
  if (!columns.size) throw new Error('AnyAPI storage tables are missing; run ensureAnyApiSchema in a migration')
  const run = columnsAt => {
    const indexes = []
    for (let index = 1; columnsAt(index).every(column => columns.has(column)); index += 1) indexes.push(index)
    return indexes
  }
  return {
    ...Object.fromEntries(Object.keys(SLOT_LIMITS).map(pool => {
      const indexes = run(SLOT_COLUMNS[pool])
      return [pool, pool === 'belongsTo' ? indexes : indexes.map(index => SLOT_COLUMNS[pool](index)[0])]
    })),
    indexed: Object.fromEntries(Object.keys(INDEXED_SLOT_LIMITS).map(pool => [
      pool, run(index => [indexedSlotColumn(pool, index)]).map(index => indexedSlotColumn(pool, index))
    ]))
  }
}

export const TYPE_TO_POOL = new Map([
  ['string', 'string'],
  ['uuid', 'string'],
  ['email', 'string'],
  ['file', 'string'],
  ['number', 'number'],
  ['integer', 'number'],
  ['boolean', 'boolean'],
  ['date', 'string'],
  ['dateTime', 'date'],
  ['time', 'string'],
  ['epochMilliseconds', 'number'],
  ['epochSeconds', 'number'],
  ['object', 'json'],
  ['array', 'json'],
])
