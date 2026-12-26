import { JsonRestApi } from '../../lib/runtime/json-rest-api.js'
import { AutoFilterPlugin, RestApiAnyapiKnexPlugin, RestApiPlugin, RowPolicyPlugin } from '../../index.js'
import { createTestDatabase } from '../helpers/test-database.js'
import { storageMode } from '../helpers/storage-mode.js'
import { cleanTables } from '../helpers/test-utils.js'
import { mapTable, seedStorageAdapterRecords, useStoragePlugin } from './api-configs.js'

// Two workspaces and a row policy: viewers in group g1 cannot see g2 rows.
export const workspaceA = () => ({ scopeValues: { workspaceId: 'ws-a' }, visibility: { groups: ['g1'] } })
export const workspaceB = () => ({ scopeValues: { workspaceId: 'ws-b' }, visibility: { groups: ['g1'] } })

export const DATA_ACCESS_TABLES = {
  accounts: 'da_accounts',
  entries: 'da_entries',
  labels: 'da_labels',
  entryLabels: 'da_entry_labels',
  jobs: 'da_jobs',
  events: 'da_events'
}

/**
 * A ledger with workspace ownership and a group row policy:
 * accounts own entries; labels are shared (NULL workspace) or owned; jobs feed claim.
 */
export async function createDataAccessApi (knex, { storage = storageMode.mode, extraPlugins = async () => {}, entryOptions = {} } = {}) {
  const api = new JsonRestApi({ name: 'data-access-test-api' })
  const tenantId = storage === 'anyapi' ? 'data_access_tenant' : storageMode.defaultTenant
  await api.use(RestApiPlugin, { format: 'plain', returning: 'full', queryMaxLimit: 100 })
  await useStoragePlugin(api, knex, { tenantId, storage })
  await api.use(RowPolicyPlugin, {
    policies: {
      groupVisibility: ({ query, context, system, column, value, queryPurpose }) => {
        context.policyCalls?.push({ system, queryPurpose })
        if (context.visibility?.all === true || system) return true
        const groups = context.visibility?.groups
        if (!Array.isArray(groups) || !groups.length) return false
        query.whereIn(column('access_group'), groups.map(group => value('access_group', group)))
        return true
      },
      // Joins an account to decide visibility, which claim must refuse.
      joinedVisibility: ({ query, context, system, column }) => {
        if (system || !context.joinPolicy) return true
        query.join('da_accounts as policy_accounts', 'policy_accounts.id', column('account_id'))
          .where('policy_accounts.access_group', 'g1')
        return true
      }
    }
  })
  await api.use(AutoFilterPlugin, {
    resolvers: { workspace: ({ context }) => context.scopeValues?.workspaceId },
    presets: {
      workspace: { filters: [{ field: 'workspace_id', resolver: 'workspace' }] },
      workspace_or_shared: { filters: [{ field: 'workspace_id', resolver: 'workspace', shared: true }] }
    }
  })
  await extraPlugins(api)

  await api.addResource('da_accounts', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true, max: 100, indexed: true },
      workspace_id: { type: 'string', required: true, max: 40 },
      access_group: { type: 'string', required: true, max: 20 }
    },
    autofilter: 'workspace',
    rowPolicy: 'groupVisibility',
    tableName: 'da_accounts'
  })
  await api.addResource('da_entries', {
    schema: {
      id: { type: 'id' },
      code: { type: 'string', required: true, max: 40, search: true },
      amount: { type: 'integer', required: true, search: true },
      status: { type: 'string', defaultTo: 'open', max: 20, search: true },
      workspace_id: { type: 'string', required: true, max: 40 },
      access_group: { type: 'string', required: true, max: 20, search: true },
      posted_at: { type: 'dateTime', nullable: true },
      ...(storage === 'anyapi' ? {} : { lock_version: { type: 'integer', defaultTo: 0 } }),
      account_id: { type: 'number', nullable: true, belongsTo: 'da_accounts', as: 'account', search: true }
    },
    relationships: {
      labels: { type: 'manyToMany', target: 'da_labels', through: 'da_entry_labels', foreignKey: 'entry_id', otherKey: 'label_id' }
    },
    // A filter on another table's field, and one that matches a list of codes.
    searchSchema: { accountName: { type: 'string', actualField: 'da_accounts.name' }, codes: { type: 'array', actualField: 'code', filterOperator: 'in' } },
    autofilter: 'workspace',
    rowPolicy: 'groupVisibility',
    ...(storage === 'anyapi' ? {} : { lockVersionField: 'lock_version' }),
    indexes: [{ columns: ['workspace_id', 'code'], unique: true }],
    tableName: 'da_entries',
    ...entryOptions
  })
  await api.addResource('da_labels', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true, max: 40, search: true },
      color: { type: 'string', nullable: true, max: 20 },
      slug: { type: 'string', nullable: true, max: 40 },
      workspace_id: { type: 'string', nullable: true, max: 40 }
    },
    autofilter: 'workspace_or_shared',
    indexes: [{ columns: ['workspace_id', 'name'], unique: true }, { columns: ['slug'], unique: true }],
    tableName: 'da_labels'
  })
  await api.addResource('da_entry_labels', {
    schema: {
      id: { type: 'id' },
      entry_id: { type: 'number', required: true, belongsTo: 'da_entries', as: 'entry' },
      label_id: { type: 'number', required: true, belongsTo: 'da_labels', as: 'label' }
    },
    tableName: 'da_entry_labels'
  })
  await api.addResource('da_jobs', {
    schema: {
      id: { type: 'id' },
      state: { type: 'string', required: true, max: 20, search: true },
      priority: { type: 'integer', defaultTo: 0 },
      workspace_id: { type: 'string', required: true, max: 40 },
      account_id: { type: 'number', nullable: true, belongsTo: 'da_accounts', as: 'account' }
    },
    autofilter: 'workspace',
    rowPolicy: 'joinedVisibility',
    tableName: 'da_jobs'
  })

  // An audit trail: distinctValues lists its actors along (workspace_id, actor).
  await api.addResource('da_events', {
    schema: {
      id: { type: 'id' },
      actor: { type: 'string', nullable: true, max: 40, indexed: true },
      kind: { type: 'string', required: true, max: 20, search: true },
      workspace_id: { type: 'string', required: true, max: 40 },
      access_group: { type: 'string', required: true, max: 20 },
      ...(storage === 'anyapi' ? {} : { payload: { type: 'blob', maxBytes: 100, nullable: true } }),
      secret: { type: 'string', nullable: true, hidden: true }
    },
    autofilter: 'workspace',
    rowPolicy: 'groupVisibility',
    indexes: [{ columns: ['workspace_id', 'actor'] }],
    tableName: 'da_events'
  })

  for (const [resource, table] of [['da_accounts', 'da_accounts'], ['da_entries', 'da_entries'], ['da_labels', 'da_labels'], ['da_entry_labels', 'da_entry_labels'], ['da_jobs', 'da_jobs'], ['da_events', 'da_events']]) {
    if (storage === 'knex') await api.resources[resource].createKnexTable()
    mapTable(knex, api, table, resource)
  }
  if (storage === 'anyapi') {
    const descriptor = await api.anyapi.registry.getDescriptor(tenantId, 'da_entries')
    storageMode.registerLink(knex, 'da_entry_labels', 'da_entries', 'labels', descriptor?.manyToMany?.labels?.relationship, null, tenantId)
  }
  return api
}

export async function createDataAccessFixture (options = {}) {
  const storage = options.storage ?? storageMode.mode
  const database = await createTestDatabase(undefined, options.databaseOptions)
  const { knex } = database
  try {
    const api = await createDataAccessApi(knex, options)
    // In slices: SQLite takes at most 500 rows in one multi-row INSERT.
    const seed = async (type, records) => {
      for (let offset = 0; offset < records.length; offset += 500) {
        await seedStorageAdapterRecords(knex, api.resources[type].vars.schemaInfo, records.slice(offset, offset + 500))
      }
      // PostgreSQL sequences do not see explicit ids: move them past the seed.
      if (knex.client.config.client === 'pg' && storage === 'knex') {
        const table = api.resources[type].vars.schemaInfo.tableName
        await knex.raw("select setval(pg_get_serial_sequence(?, 'id'), coalesce((select max(id) from ??), 0) + 1, false)", [table, table])
      }
    }
    // The ledger's tables, then those addLedgerResources adds, emptied in reverse.
    const tables = Object.values(DATA_ACCESS_TABLES)
    return {
      api,
      knex,
      tables,
      client: knex.client.config.client,
      storage,
      seed,
      reset: () => cleanTables(knex, [...tables].reverse(), { storage }),
      // A table's rows by id. On AnyAPI: a resource's canonical rows with field
      // names, or a many-to-many link table's links with its key names.
      async rows (table) {
        const scopeName = storage === 'anyapi' && storageMode.getResourceForTable(knex, table)
        const link = storage === 'anyapi' && storageMode.getLinkInfo(knex, table)
        if (!scopeName && !link) return knex(table).orderBy('id')
        let rows
        if (link) {
          const { foreignKey, otherKey } = api.resources[link.ownerResource].vars.schemaInfo.schemaRelationships[link.relationshipName]
          const relationship = link.relationshipKey || `${link.tenantId}:${link.ownerResource}:${link.relationshipName}`
          rows = await knex('any_links').where({ tenant_id: link.tenantId, relationship })
            .select({ id: 'id', [foreignKey]: 'left_id', [otherKey]: 'right_id' })
        } else {
          const adapter = api.knex.helpers.getStorageAdapter(scopeName)
          const { fields } = api.resources[scopeName].vars.schemaInfo.descriptor
          rows = await adapter.buildBaseQuery()
            .select({ id: adapter.getIdColumn(), ...Object.fromEntries(Object.entries(fields).map(([field, { slot }]) => [field, slot])) })
        }
        return rows.sort((left, right) => Number(left.id) - Number(right.id) || String(left.id).localeCompare(String(right.id)))
      },
      // Statements the work runs, from the driver's query events.
      async measure (work) {
        const statements = []
        const record = query => statements.push(query.sql)
        knex.on('query', record)
        try {
          const result = await work()
          return { result, statements: statements.length, sql: statements }
        } finally {
          knex.removeListener('query', record)
        }
      },
      async close () {
        try { await database.close() } finally { storageMode.clearRegistry(knex) }
      }
    }
  } catch (error) {
    try { await database.close() } finally { storageMode.clearRegistry(knex) }
    throw error
  }
}

// Standard seed: an account per workspace and group, entries per account.
export async function seedLedger (fixture, { entriesPerAccount = 3 } = {}) {
  await fixture.reset()
  await fixture.seed('da_accounts', [
    { id: '1', name: 'A visible', workspace_id: 'ws-a', access_group: 'g1' },
    { id: '2', name: 'A hidden', workspace_id: 'ws-a', access_group: 'g2' },
    { id: '3', name: 'B visible', workspace_id: 'ws-b', access_group: 'g1' }
  ])
  const entries = []
  let id = 0
  for (const account of [1, 2, 3]) {
    for (let index = 0; index < entriesPerAccount; index++) {
      id++
      entries.push({
        id: String(id),
        code: `E${id}`,
        amount: id * 10,
        status: 'open',
        workspace_id: account === 3 ? 'ws-b' : 'ws-a',
        access_group: account === 2 ? 'g2' : 'g1',
        account_id: account,
        ...(fixture.storage === 'anyapi' ? {} : { lock_version: 0 })
      })
    }
  }
  await fixture.seed('da_entries', entries)
  return entries
}

// A resource with neither owners nor a row policy, keyed by e-mail: it takes upserts on the id.
export async function addSignInsResource (api) {
  await api.addResource('da_sign_ins', {
    idProperty: 'email',
    schema: {
      // AnyAPI keeps the id in its logical id column.
      id: { type: 'string', primary: true, required: true, maxLength: 100, ...(storageMode.isAnyApi() ? {} : { storage: { column: 'email' } }) },
      name: { type: 'string', required: true, max: 40 },
      visits: { type: 'integer', defaultTo: 0 }
    },
    tableName: 'da_sign_ins'
  })
  await api.resources.da_sign_ins.createKnexTable()
  return api.resources.da_sign_ins
}

// A resource with a per-record patch hook, which many-row patches refuse, and a batchable post hook.
export async function addPerRecordHookedResource (api) {
  await api.addResource('da_hooked', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true, max: 40 } },
    tableName: 'da_hooked',
    hooks: {
      beforeDataCallPatch: { functionName: 'per-record-only', handler: () => {} },
      beforeDataCallPost: { functionName: 'batchable', batch: true, handler: () => {} }
    }
  })
  await api.resources.da_hooked.createKnexTable()
  return api.resources.da_hooked
}

// No lock version: a patch of its virtual field alone stores nothing.
export async function addVirtualNotesResource (api) {
  await api.addResource('da_notes', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true, max: 40 }, note: { type: 'string', virtual: true } },
    tableName: 'da_notes'
  })
  await api.resources.da_notes.createKnexTable()
  return api.resources.da_notes
}

// Tasks of a workspace, linked to an account and to a polymorphic owner, an account or a label.
export async function addTasksResource (fixture) {
  await fixture.api.addResource('da_tasks', {
    schema: {
      id: { type: 'id' },
      code: { type: 'string', required: true, max: 40, search: true },
      amount: { type: 'integer', required: true },
      workspace_id: { type: 'string', required: true, max: 40 },
      account_id: { type: 'number', nullable: true, belongsTo: 'da_accounts', as: 'account' },
      owner_type: { type: 'string', nullable: true, max: 40 },
      owner_id: { type: 'string', nullable: true, max: 40 }
    },
    relationships: { owner: { belongsToPolymorphic: { types: ['da_accounts', 'da_labels'], typeField: 'owner_type', idField: 'owner_id' } } },
    autofilter: 'workspace',
    indexes: [{ columns: ['workspace_id', 'code'], unique: true }],
    tableName: 'da_tasks'
  })
  if (storageMode.isAnyApi()) storageMode.registerTable(fixture.knex, 'da_tasks', 'da_tasks', fixture.api.anyapi.tenantId)
  else await fixture.api.resources.da_tasks.createKnexTable()
  return fixture.api.resources.da_tasks
}

// A named counter with neither owners nor a row policy: it takes upserts on the id, on either storage.
export async function addCounterResource (fixture, name) {
  await fixture.api.addResource(name, {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true, max: 40 }, uses: { type: 'integer', defaultTo: 0 } },
    tableName: name
  })
  if (storageMode.isAnyApi()) storageMode.registerTable(fixture.knex, name, name, fixture.api.anyapi.tenantId)
  else await fixture.api.resources[name].createKnexTable()
  return fixture.api.resources[name]
}

// The hardening suite's table-storage resources, in the order cleanTables empties them.
export const HARDENING_TABLES = ['da_tag_items', 'da_tags', 'da_notes', 'da_assets', 'da_merge_hooked', 'da_ranked', 'da_docs', 'da_flags', 'da_stock']

// Adds HARDENING_TABLES' resources to a data-access API on table storage, each in a table of its own name.
export async function addHardeningResources (api) {
  const add = async (name, options) => {
    await api.addResource(name, { tableName: name, ...options })
    await api.resources[name].createKnexTable()
  }
  await add('da_tags', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true, max: 40 }, workspace_id: { type: 'string', nullable: true, max: 40 } },
    relationships: { items: { type: 'manyToMany', target: 'da_entries', through: 'da_tag_items', foreignKey: 'tag_id', otherKey: 'entry_id' } },
    autofilter: 'workspace_or_shared'
  })
  await add('da_tag_items', {
    schema: {
      id: { type: 'id' },
      tag_id: { type: 'number', required: true, belongsTo: 'da_tags', as: 'tag' },
      entry_id: { type: 'number', required: true, belongsTo: 'da_entries', as: 'entry' }
    }
  })
  await add('da_notes', {
    schema: {
      id: { type: 'id' },
      body: { type: 'string', required: true, max: 40 },
      workspace_id: { type: 'string', nullable: true, max: 40 },
      entry_id: { type: 'number', nullable: true, belongsTo: 'da_entries', as: 'entry' }
    },
    autofilter: [{ field: 'workspace_id', resolver: 'workspace', shared: true, required: false }]
  })
  await add('da_assets', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true, max: 40 },
      owner_type: { type: 'string', nullable: true, max: 40 },
      owner_id: { type: 'string', required: true, max: 40 }
    },
    relationships: { owner: { belongsToPolymorphic: { types: ['da_accounts', 'da_labels'], typeField: 'owner_type', idField: 'owner_id' } } },
    autofilter: [{ field: 'owner_id', resolver: 'workspace' }]
  })
  await add('da_merge_hooked', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true, max: 40 }, color: { type: 'string', nullable: true, max: 20 } },
    indexes: [{ columns: ['name'], unique: true }],
    hooks: { beforeDataCallPatch: { functionName: 'per-record-patch', handler: () => {} } }
  })
  await add('da_ranked', { schema: { id: { type: 'id' }, name: { type: 'string', required: true, max: 40 }, position: { type: 'string', nullable: true, max: 255 } } })
  await add('da_docs', {
    schema: { id: { type: 'id' }, title: { type: 'string', required: true, max: 40 }, attachment: { type: 'file', nullable: true, storage: { upload: async () => 'stored' } } }
  })
  await add('da_flags', { schema: { id: { type: 'id' }, name: { type: 'string', required: true, max: 40 }, color: { type: 'string', nullable: true, max: 20 }, note: { type: 'string', virtual: true } } })
  await add('da_stock', {
    schema: {
      id: { type: 'id' },
      sku: { type: 'string', required: true, max: 40 },
      active: { type: 'boolean', required: true },
      qty: { type: 'integer', defaultTo: 0 },
      note: { type: 'string', defaultTo: 'none', max: 40 },
      // A setter that produces its field from another one.
      label: { type: 'string', nullable: true, max: 40, runSetterAfter: ['sku'], setter: (_value, { attributes }) => `label-${attributes.sku}` }
    },
    indexes: [{ columns: ['sku', 'active'], unique: true }]
  })
}

// An app importing into a wide AnyAPI resource: string fields `fieldNames` and a row
// policy that hides obsolete rows unless the caller's context includes them.
export async function createWideImportApi (knex, fieldNames) {
  const api = new JsonRestApi({ name: 'wide-import-test' })
  await api.use(RestApiPlugin, { format: 'plain', returning: 'full', queryMaxLimit: 100 })
  await api.use(RestApiAnyapiKnexPlugin, { knex, tenantId: 'ws:1', ownsKnex: false, slots: { string: fieldNames.length + 5 } })
  await api.use(RowPolicyPlugin)
  await api.addResource('da_imports', {
    schema: {
      id: { type: 'id' },
      obsolete_at: { type: 'dateTime', nullable: true },
      ...Object.fromEntries(fieldNames.map(field => [field, { type: 'string', nullable: true, max: 60 }]))
    },
    rowPolicy: ({ query, column, context }) => {
      if (!context?.includeObsolete) query.whereNull(column('obsolete_at'))
      return true
    }
  })
  return api
}

// Resources the lock suite adds to the ledger, each for one shape a test pins. A resource
// with `createTable` has a hand-built table; the others get the one their schema makes.
const LEDGER_RESOURCES = {
  // Areas of an owner, with no links and no row policy, so a read of the code reads only columns the index holds.
  da_areas: () => ({
    schema: { id: { type: 'id' }, workspace_id: { type: 'string', required: true, max: 40 }, code: { type: 'string', required: true, max: 40 } },
    autofilter: 'workspace',
    indexes: [{ columns: ['workspace_id', 'code'] }]
  }),
  // A parent row that child rows reference through a real foreign key.
  da_lm_parents: () => ({
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true, max: 40, search: true },
      note: { type: 'string', nullable: true, max: 40 }
    },
    createTable: knex => knex.schema.createTable('da_lm_parents', table => {
      table.increments('id')
      // lockWhere on MySQL and MariaDB needs an index that starts with a filtered column.
      table.string('name', 40).notNullable().index()
      table.string('note', 40).nullable()
    })
  }),
  da_lm_children: () => ({
    schema: {
      id: { type: 'id' },
      parent_id: { type: 'number', required: true, belongsTo: 'da_lm_parents', as: 'parent' }
    },
    createTable: knex => knex.schema.createTable('da_lm_children', table => {
      table.increments('id')
      table.integer('parent_id').unsigned().notNullable().references('id').inTable('da_lm_parents')
    })
  })
}

// Adds the named LEDGER_RESOURCES to a data-access fixture, in order, each in a table of
// its own name, which the fixture's reset() then empties too.
export async function addLedgerResources (fixture, names) {
  for (const name of names) {
    const { createTable, ...declaration } = LEDGER_RESOURCES[name](fixture.storage)
    if (createTable) await createTable(fixture.knex)
    await fixture.api.addResource(name, { ...declaration, tableName: name })
    if (fixture.storage === 'knex' && !createTable) await fixture.api.resources[name].createKnexTable()
    mapTable(fixture.knex, fixture.api, name, name)
    fixture.tables.push(name)
  }
}
