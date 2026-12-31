import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { causesOf, createJsonApiDocument, refusalOf } from './helpers/test-utils.js'
import { waitForLockedStatement } from './helpers/lock-wait.js'
import { storageMode } from './helpers/storage-mode.js'
import { createAnyApiFieldEvolutionApi, emptyAnyApiTables } from './fixtures/api-configs.js'
import { ensureAnyApiSchema } from '../plugins/core/lib/anyapi/schema-utils.js'
import { RestApiWriteConflictError, moveAnyApiFieldSlot } from '../index.js'

const tenant = 'field_evolution'
const phone = { type: 'string', nullable: true, search: true }
const native = databaseClient !== 'better-sqlite3'

// One database for the file, emptied before each case and shared by the servers it starts.
let database
before(async () => {
  database = await createTestDatabase()
  await ensureAnyApiSchema(database.knex)
})
after(async () => {
  try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
})

function migrationCase (name, run) {
  describe(`AnyAPI field migration (${databaseClient}): ${name}`, () => {
    before(async () => emptyAnyApiTables(database.knex))
    it(name, async () => run(database.knex))
  })
}

// A case that rewrites every record's logical_id owns its database: the index entries it leaves
// behind change the plan PostgreSQL picks for the shared database's page-plan case.
function ownDatabaseCase (name, run) {
  describe(`AnyAPI field migration (${databaseClient}): ${name}`, () => {
    let own
    before(async () => {
      own = await createTestDatabase()
      await ensureAnyApiSchema(own.knex)
    })
    after(async () => {
      try { await own?.close() } finally { if (own) storageMode.clearRegistry(own.knex) }
    })
    it(name, async () => run(own.knex))
  })
}

const server = (knex, options = {}) => createAnyApiFieldEvolutionApi(knex, { fields: { phone }, ...options })
const post = (api, attributes) => api.resources.items.post({ document: createJsonApiDocument('items', attributes) })
const attributes = async (api, id) => (await api.resources.items.get({ id })).data.attributes
const resourceRow = knex => knex('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).first()
const fieldRows = async (knex) => {
  const config = await resourceRow(knex)
  return Object.fromEntries((await knex('any_field_configs').where({ resource_config_id: config.id })).map(row => [row.field_name, row.slot_column]))
}
const retired = async knex => JSON.parse((await resourceRow(knex)).definition_json).retired || []
const isRetiredRejection = field => error => error?.details?.violations?.some(violation => violation.rule === 'retired_field' && violation.field === `data.attributes.${field}`)

migrationCase('retiring a field keeps its slot and values and stops writes on every server', async (knex) => {
  const changes = []
  const first = await server(knex, { pluginOptions: { onSchemaChanged: change => changes.push(change) } })
  const second = await server(knex, { pluginOptions: { schemaCheckInterval: 0 } })
  const created = await post(first, { name: 'Ann', phone: '555-1000' })
  const slots = await fieldRows(knex)
  const version = await first.anyapi.getSchemaVersion('items')
  changes.length = 0

  await first.resources.items.retireKnexFields(['phone'])
  assert.deepEqual(await retired(knex), ['phone'])
  assert.deepEqual(await fieldRows(knex), slots)
  assert.equal(await first.anyapi.getSchemaVersion('items'), version + 1)
  assert.deepEqual(changes, [{ tenant, resource: 'items', version: version + 1 }])

  assert.equal((await attributes(first, created.data.id)).phone, '555-1000')
  await assert.rejects(post(first, { name: 'Bob', phone: '1' }), isRetiredRejection('phone'))
  // The second server checks the version on each request and catches up.
  await assert.rejects(post(second, { name: 'Bob', phone: '1' }), isRetiredRejection('phone'))
  const found = await second.resources.items.query({ queryParams: { filters: { phone: '555-1000' } } })
  assert.deepEqual(found.data.map(row => row.attributes.name), ['Ann'])

  // A restart with the declaration that still lists the field keeps it retired.
  const restarted = await server(knex)
  assert.deepEqual(await retired(knex), ['phone'])
  await assert.rejects(post(restarted, { name: 'Cy', phone: '1' }), isRetiredRejection('phone'))
  assert.equal((await attributes(restarted, created.data.id)).phone, '555-1000')
  await assert.rejects(first.resources.items.addKnexFields({ fields: { phone } }), /already exists/)
})

migrationCase('retirement refuses fields without their own slot', async (knex) => {
  const api = await server(knex, { fields: { phone, group_id: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true } } })
  await assert.rejects(api.resources.items.retireKnexFields(['group_id']), /not a stored attribute/)
  await assert.rejects(api.resources.items.retireKnexFields(['missing']), /not a stored attribute/)
  await assert.rejects(api.resources.items.retireKnexFields([]), /array of field names/)
})

migrationCase('migrating a field converts every value into a new slot and retires the old one', async (knex) => {
  const changes = []
  const first = await server(knex, { pluginOptions: { onSchemaChanged: change => changes.push(change) } })
  const second = await server(knex)
  const ids = []
  for (const [name, value] of [['Ann', '100'], ['Bob', ' 2.5 '], ['Cy', null]]) ids.push((await post(first, { name, phone: value })).data.id)
  const version = await first.anyapi.getSchemaVersion('items')
  changes.length = 0

  const seen = []
  await first.resources.items.migrateField({
    from: 'phone',
    to: { name: 'dialCode', type: 'number', nullable: true, search: true },
    transform: (value, { id }) => {
      seen.push([id, value])
      return value === null ? null : Number(value) * 2
    }
  })
  assert.deepEqual(seen.sort(), ids.map((id, index) => [id, ['100', '2.5', null][index]]).sort())
  const slots = await fieldRows(knex)
  assert.match(slots.dialCode, /^number_\d+$/)
  assert.deepEqual(await retired(knex), ['phone'])
  // Allocation and retirement each bump the version; servers hear about the result once.
  assert.equal(await first.anyapi.getSchemaVersion('items'), version + 2)
  assert.deepEqual(changes, [{ tenant, resource: 'items', version: version + 2 }])

  assert.deepEqual(await attributes(first, ids[0]), { name: 'Ann', phone: '100', dialCode: 200 })
  assert.deepEqual(await attributes(first, ids[2]), { name: 'Cy', phone: null, dialCode: null })
  await second.resources.items.reloadSchema()
  assert.deepEqual(await attributes(second, ids[1]), { name: 'Bob', phone: '2.5', dialCode: 5 })
  const found = await second.resources.items.query({ queryParams: { filters: { dialCode: 5 } } })
  assert.deepEqual(found.data.map(row => row.id), [ids[1]])
  await assert.rejects(post(second, { name: 'Dee', phone: '1' }), isRetiredRejection('phone'))
  assert.equal((await post(second, { name: 'Dee', dialCode: 7 })).data.attributes.dialCode, 7)

  // Without a transform the new field's own validation converts the value.
  await first.resources.items.migrateField({ from: 'dialCode', to: { name: 'label', type: 'string', nullable: true } })
  assert.equal((await attributes(first, ids[0])).label, '200')
})

migrationCase('migrating a field converts records past the first batch of 500', async (knex) => {
  const api = await server(knex)
  const count = 501
  await api.resources.items.postMany({
    document: { data: Array.from({ length: count }, (_, index) => ({ type: 'items', attributes: { name: `n${index}`, phone: String(index) } })) },
    returning: 'none'
  })
  await api.resources.items.migrateField({ from: 'phone', to: { name: 'dialCode', type: 'number', nullable: true } })
  assert.deepEqual(await retired(knex), ['phone'])
  const rows = (await api.resources.items.queryAll({ pageSize: 200 })).data
  assert.equal(rows.length, count)
  assert.deepEqual(rows.filter(row => row.attributes.dialCode !== Number(row.attributes.phone)), [])
})

ownDatabaseCase('migrating a field pages by row past records that lack a logical id', async (knex) => {
  const api = await server(knex)
  const count = 501
  await api.resources.items.postMany({
    document: { data: Array.from({ length: count }, (_, index) => ({ type: 'items', attributes: { name: `n${index}`, phone: String(index) } })) },
    returning: 'none'
  })
  // Rows from before the logical_id column lack one until the next start fills it in: a page can end on such a row.
  const records = () => knex('any_records').where({ tenant_id: tenant, resource: 'items' })
  await records().update({ logical_id: null })
  let calls = 0
  await api.resources.items.migrateField({
    from: 'phone',
    to: { name: 'dialCode', type: 'number', nullable: true },
    transform: (value) => {
      if (++calls > count) throw new Error(`transform called ${calls} times for ${count} records: a page was read again`)
      return Number(value)
    }
  })
  assert.equal(calls, count)
  const slots = await fieldRows(knex)
  const rows = await records().select({ phone: slots.phone, dialCode: slots.dialCode })
  assert.equal(rows.length, count)
  assert.deepEqual(rows.filter(row => Number(row.dialCode) !== Number(row.phone)), [])
})

// One migrateField over a fresh resource of `count` records: the statements it sent, its values checked.
const measuredMigration = async (knex, count) => {
  await emptyAnyApiTables(knex)
  const api = await server(knex)
  await api.resources.items.postMany({
    document: { data: Array.from({ length: count }, (_, index) => ({ type: 'items', attributes: { name: `n${index}`, phone: String(index) } })) },
    returning: 'none'
  })
  const statements = []
  const record = query => statements.push(query)
  knex.on('query', record)
  try {
    await api.resources.items.migrateField({ from: 'phone', to: { name: 'dialCode', type: 'number', nullable: true } })
  } finally { knex.off('query', record) }
  const rows = (await api.resources.items.queryAll({ pageSize: 200 })).data
  assert.equal(rows.length, count)
  assert.deepEqual(rows.filter(row => row.attributes.dialCode !== Number(row.attributes.phone)), [])
  return statements
}

// The plan of a captured statement: whether it sorts, and whether it seeks the resource's rows by index.
const pagePlan = async (knex, { sql, bindings }) => {
  if (databaseClient === 'pg') {
    await knex.raw('analyze any_records')
    const text = await knex.transaction(async trx => {
      // A small table favours a sequential scan; the question is whether an index serves the page.
      await trx.raw('set local enable_seqscan = off')
      return (await trx.raw(`explain ${sql.replace(/\$\d+/g, '?')}`, bindings)).rows.map(row => row['QUERY PLAN']).join('\n')
    })
    return { text, sorts: /\bSort\b/.test(text), seeks: /Index Cond: [^\n]*tenant_id[^\n]*resource/.test(text) }
  }
  if (databaseClient === 'mysql2') {
    await knex.raw('analyze table any_records')
    const [rows] = await knex.raw(`explain ${sql}`, bindings)
    const text = JSON.stringify(rows)
    return { text, sorts: rows.some(row => /filesort/i.test(String(row.Extra))), seeks: rows.some(row => /tenant/.test(String(row.key))) }
  }
  const text = (await knex.raw(`explain query plan ${sql}`, bindings)).map(row => row.detail).join('\n')
  return { text, sorts: /TEMP B-TREE/.test(text), seeks: /USING (COVERING )?INDEX \S+ \(tenant_id=\? AND resource=\?/.test(text) }
}

migrationCase('migrating a field writes each batch of 500 records in one statement, its page read through an index', async (knex) => {
  const small = await measuredMigration(knex, 20)
  const large = await measuredMigration(knex, 1200)
  // Each batch past the first adds its page read and its write.
  assert.equal(large.length - small.length, 2 * (Math.ceil(1200 / 500) - 1), `20 records: ${small.length} statements, 1200: ${large.length}`)

  // A later page continues after the last record read, seeking the resource's rows in order without sorting them.
  const pages = large.filter(query => /^select/i.test(query.sql) && /any_records/.test(query.sql) && /limit/i.test(query.sql) && query.sql.includes('>'))
  assert.ok(pages.length > 0, 'the migration reads its later pages after the last record read')
  const plan = await pagePlan(knex, pages[0])
  assert.equal(plan.sorts, false, plan.text)
  assert.equal(plan.seeks, true, plan.text)
})

migrationCase('a value the new field rejects rolls the whole migration back', async (knex) => {
  const api = await server(knex)
  await post(api, { name: 'Ann', phone: '100' })
  await post(api, { name: 'Bob', phone: 'call me' })
  const version = await api.anyapi.getSchemaVersion('items')
  const slots = await fieldRows(knex)

  await assert.rejects(
    api.resources.items.migrateField({ from: 'phone', to: { name: 'dialCode', type: 'number', nullable: true } }),
    error => causesOf(error).some(reason => /cannot migrate 'phone' to 'dialCode'/.test(reason.message))
  )
  assert.equal(await api.anyapi.getSchemaVersion('items'), version)
  assert.deepEqual(await fieldRows(knex), slots)
  assert.deepEqual(await retired(knex), [])
  assert.equal((await post(api, { name: 'Cy', phone: '1' })).data.attributes.phone, '1')
  const values = await knex('any_records').where({ tenant_id: tenant, resource: 'items' }).pluck(slots.phone)
  assert.deepEqual(values.sort(), ['1', '100', 'call me'])
})

migrationCase('migration arguments are checked before anything is written', async (knex) => {
  const api = await server(knex)
  const version = await api.anyapi.getSchemaVersion('items')
  const migrate = params => api.resources.items.migrateField(params)
  await assert.rejects(migrate({ from: 'phone' }), /requires from and to/)
  await assert.rejects(migrate({ from: 'phone', to: { name: 'name', type: 'string' } }), /already exists/)
  await assert.rejects(migrate({ from: 'phone', to: { name: 'code', type: 'string', setter: value => value } }), /plain stored attribute/)
  await assert.rejects(migrate({ from: 'phone', to: { name: 'code', type: 'string' }, transform: 'upper' }), /transform must be a function/)
  await assert.rejects(migrate({ from: 'missing', to: { name: 'code', type: 'string' } }), /not a stored attribute/)
  await api.resources.items.retireKnexFields(['phone'])
  await assert.rejects(migrate({ from: 'phone', to: { name: 'code', type: 'string' } }), /already retired/)
  assert.equal(await api.anyapi.getSchemaVersion('items'), version + 1)
})

// Servers that never check the schema on their own: each keeps the descriptor it last loaded.
const movePhone = (knex, options) => moveAnyApiFieldSlot(knex, { tenant, resource: 'items', field: 'phone', indexed: true }, options)
const storedPhones = async (knex) => {
  const fresh = await server(knex, { fields: { phone: { ...phone, indexed: true } } })
  return (await fresh.resources.items.queryAll({ pageSize: 100 })).data.map(record => record.attributes.phone).sort()
}
const isSchemaChanged = error => refusalOf(error, RestApiWriteConflictError)?.details.reason === 'schema_changed' && error.statusCode === 409

migrationCase('a write that waited on a schema change is retried against the new slot, never stored in the retired one', async (knex) => {
  const mover = await server(knex)
  const writer = await server(knex)
  await post(writer, { name: 'Ann', phone: '555-1000' })
  const oldSlot = (await fieldRows(knex)).phone
  let written
  if (native) {
    // The write waits on the resource's config row, which the move holds to its commit.
    await mover.transaction(async (transaction) => {
      await movePhone(knex, { transaction })
      written = post(writer, { name: 'Bob', phone: '555-2000' })
      written.catch(() => {})
      // MariaDB lists the trigger's statement that reads the config row.
      await waitForLockedStatement(knex, 'any_resource_configs', 'the write never waited for the schema change', { like: '%from any_resource_configs where%NEW.resource%' })
    })
  } else {
    // SQLite has one writer at a time: the writer's descriptor is stale all the same.
    await movePhone(knex)
    written = post(writer, { name: 'Bob', phone: '555-2000' })
  }
  const created = await written
  assert.equal(created.data.attributes.phone, '555-2000')
  assert.match((await fieldRows(knex)).phone, /^indexed_string_\d+$/)
  assert.equal(await knex('any_records').where({ tenant_id: tenant, resource: 'items' }).whereNotNull(oldSlot).first('id'), undefined, 'nothing is stored in the retired slot')
  assert.deepEqual(await storedPhones(knex), ['555-1000', '555-2000'])
  // The writer reloaded: its next write goes to the new slot at once.
  await post(writer, { name: 'Cy', phone: '555-3000' })
  assert.deepEqual(await storedPhones(knex), ['555-1000', '555-2000', '555-3000'])
})

migrationCase('a write that waited on migrateField, or came after retireKnexFields, is refused as writing a retired field, and stores nothing', async (knex) => {
  const changer = await server(knex)
  const writer = await server(knex)
  const ann = await post(writer, { name: 'Ann', phone: '555-1000' })
  const phoneSlot = (await fieldRows(knex)).phone
  const phones = async () => (await knex('any_records').where({ tenant_id: tenant, resource: 'items' }).whereNotNull(phoneSlot).select({ phone: phoneSlot })).map(row => row.phone)

  let written
  await changer.resources.items.migrateField({
    from: 'phone',
    to: { name: 'dialCode', type: 'string', nullable: true },
    transform: async (value) => {
      // The write waits on the resource's config row, which the migration holds to its commit.
      if (native && !written) {
        written = post(writer, { name: 'Bob', phone: '555-2000' })
        written.catch(() => {})
        await waitForLockedStatement(knex, 'any_resource_configs', 'the write never waited for the migration', { like: '%from any_resource_configs where%NEW.resource%' })
      }
      return value
    }
  })
  // SQLite has one writer at a time: the writer's descriptor is stale all the same.
  written ??= post(writer, { name: 'Bob', phone: '555-2000' })
  await assert.rejects(written, isRetiredRejection('phone'))
  await assert.rejects(writer.resources.items.patch({ id: ann.data.id, document: { data: { type: 'items', id: ann.data.id, attributes: { phone: '555-3000' } } } }), isRetiredRejection('phone'))
  assert.deepEqual(await phones(), ['555-1000'], 'the retired slot keeps its value, and nothing else is written there')

  // retireKnexFields on its own: the writer has reloaded above, so another field.
  await changer.resources.items.addKnexFields({ fields: { note: { type: 'string', nullable: true } } })
  await writer.resources.items.reloadSchema()
  await changer.resources.items.retireKnexFields(['note'])
  await assert.rejects(post(writer, { name: 'Cy', note: 'x' }), isRetiredRejection('note'))
  assert.equal(Number((await knex('any_records').where({ tenant_id: tenant, resource: 'items' }).count('* as count'))[0].count), 1)
})

migrationCase('a stale write in a caller transaction is refused, and the caller\'s retried transaction lands in the new slot without a manual reload', async (knex) => {
  const writer = await server(knex)
  await post(writer, { name: 'Ann', phone: '555-1000' })
  const oldSlot = (await fieldRows(knex)).phone
  // Another server moves the field after the writer planned against the old slot.
  await movePhone(knex)
  const postIn = attributes => writer.transaction(transaction => writer.resources.items.post({ transaction, document: createJsonApiDocument('items', attributes) }))
  const count = async () => Number((await knex('any_records').where({ tenant_id: tenant, resource: 'items' }).count('* as count'))[0].count)

  await assert.rejects(postIn({ name: 'Bob', phone: '555-2000' }), isSchemaChanged)
  assert.equal(await count(), 1, 'the refused write is not repeated inside the transaction')

  // A transaction cannot be retried by the library, so a stale plan here would be refused again.
  const created = await postIn({ name: 'Bob', phone: '555-2000' })
  assert.equal(created.data.attributes.phone, '555-2000')
  assert.equal(await knex('any_records').where({ tenant_id: tenant, resource: 'items' }).whereNotNull(oldSlot).first('id'), undefined, 'nothing is stored in the retired slot')
  assert.deepEqual(await storedPhones(knex), ['555-1000', '555-2000'])
})

migrationCase('a write that meets a second schema change reaches the caller as a schema-changed write conflict', async (knex) => {
  const changer = await server(knex)
  const writer = await server(knex)
  await post(writer, { name: 'Ann', phone: '1' })
  const count = async () => Number((await knex('any_records').where({ tenant_id: tenant, resource: 'items' }).count('* as count'))[0].count)

  // Inside a caller's transaction the library cannot repeat the write: the caller retries.
  await changer.resources.items.addKnexFields({ fields: { note: { type: 'string', nullable: true } } })
  await assert.rejects(writer.transaction(transaction => writer.resources.items.post({ transaction, document: createJsonApiDocument('items', { name: 'Bob' }) })), isSchemaChanged)
  assert.equal(await count(), 1)

  // Queued after the reload the refusal above started, so that one is done.
  await writer.resources.items.reloadSchema()
  // Another change lands after each reload, before the retry: the retry is refused too, and nothing is stored.
  await changer.resources.items.addKnexFields({ fields: { other: { type: 'string', nullable: true } } })
  const registry = writer.anyapi.registry
  const listDescriptors = registry.listDescriptors
  let reloads = 0
  registry.listDescriptors = async function (...args) {
    const descriptors = await listDescriptors.apply(this, args)
    reloads++
    await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).increment('schema_version', 1)
    return descriptors
  }
  try {
    await assert.rejects(post(writer, { name: 'Cy' }), isSchemaChanged)
  } finally { registry.listDescriptors = listDescriptors }
  assert.equal(reloads, 1, 'the write is retried once')
  assert.equal(await count(), 1)
})

migrationCase('a write that committed is not repeated when a schema-changed refusal reaches it afterwards', async (knex) => {
  const writer = await server(knex)
  await post(writer, { name: 'Ann', phone: '1' })
  let audits = 0
  await writer.customize({
    hooks: {
      // After a group commits, an audit item is written in a transaction of its own, by a server that has not reloaded.
      afterCommit: async ({ context, scopeName }) => {
        if (scopeName !== 'groups' || context.method !== 'post') return
        audits++
        await writer.transaction(transaction => writer.resources.items.post({ transaction, document: createJsonApiDocument('items', { name: 'audit', phone: '9' }) }))
      }
    }
  })
  await movePhone(knex)
  const groups = async () => Number((await knex('any_records').where({ tenant_id: tenant, resource: 'groups' }).count('* as count'))[0].count)

  await assert.rejects(writer.resources.groups.post({ document: createJsonApiDocument('groups', { name: 'G' }) }), error => {
    assert.ok(isSchemaChanged(error), String(error))
    assert.equal(error.transactionOutcome, 'committed')
    return true
  })
  assert.equal(await groups(), 1, 'the committed group is stored once')
  assert.equal(audits, 1, 'the committed write and its hooks are not repeated')
})

ownDatabaseCase('records stored before the schema_version column are kept, and the column is added to the existing table', async (knex) => {
  const api = await server(knex)
  const ann = await post(api, { name: 'Ann', phone: '1' })
  const records = () => knex('any_records').where({ tenant_id: tenant, resource: 'items' })
  // any_records as earlier releases left it: no schema_version column, and no trigger that reads one.
  if (!native) for (const event of ['insert', 'update']) await knex.raw(`drop trigger if exists any_records_schema_version_${event}`)
  if (await knex.schema.hasColumn('any_records', 'schema_version')) await knex.raw('alter table any_records drop column schema_version')

  await ensureAnyApiSchema(knex)
  assert.equal(await knex.schema.hasColumn('any_records', 'schema_version'), true)
  assert.deepEqual((await records().select('schema_version')).map(row => row.schema_version), [null])
  const restarted = await server(knex)
  assert.equal((await attributes(restarted, ann.data.id)).phone, '1')
  await restarted.resources.items.patch({ id: ann.data.id, document: { data: { type: 'items', id: ann.data.id, attributes: { phone: '2' } } } })
  await post(restarted, { name: 'Bob', phone: '3' })
  // A server of an earlier release, still running during the upgrade, writes without naming the column.
  const slot = (await fieldRows(knex)).phone
  await records().where({ logical_id: ann.data.id }).update({ [slot]: '4' })
  assert.deepEqual((await restarted.resources.items.queryAll({})).data.map(record => record.attributes.phone).sort(), ['3', '4'])
})

// A stand-in for an earlier release's trigger, which a server of that release puts back when it starts during the
// upgrade: it neither checks nor clears schema_version. SQLite's earlier triggers never touched the version triggers.
const installEarlierTrigger = async (knex) => {
  if (databaseClient === 'pg') {
    await knex.raw('create or replace function any_records_unique_keys() returns trigger language plpgsql as $jra$BEGIN RETURN NEW; END$jra$')
  } else if (native) {
    for (const event of ['insert', 'update']) {
      await knex.raw(`drop trigger if exists any_records_unique_keys_${event}`)
      await knex.raw(`create trigger any_records_unique_keys_${event} before ${event} on any_records for each row set NEW.tenant_id = NEW.tenant_id`)
    }
  }
}

ownDatabaseCase('versions written while an earlier release\'s trigger was back do not refuse later writes that name none', async (knex) => {
  const writer = await server(knex)
  const records = () => knex('any_records').where({ tenant_id: tenant, resource: 'items' })
  await installEarlierTrigger(knex)
  await post(writer, { name: 'Ann', phone: '1' })
  // A server of this release starts again and puts its trigger back; then the schema changes.
  await ensureAnyApiSchema(knex)
  await writer.resources.items.addKnexFields({ fields: { note: { type: 'string', nullable: true } } })

  // A server of the earlier release writes without naming the column, and a slot move rewrites the records.
  const slot = (await fieldRows(knex)).phone
  await records().update({ [slot]: '2' })
  await movePhone(knex)
  assert.deepEqual(await storedPhones(knex), ['2'])
  // PostgreSQL and MySQL clear the column once checked; SQLite checks only a statement that names it.
  if (native) assert.deepEqual((await records().select('schema_version')).map(row => row.schema_version), [null])
})

// The statements one post and one patch send, over a resource of `count` records.
const measuredWrites = async (knex, count) => {
  await emptyAnyApiTables(knex)
  const api = await server(knex)
  await api.resources.items.postMany({
    document: { data: Array.from({ length: count }, (_, index) => ({ type: 'items', attributes: { name: `n${index}`, phone: String(index) } })) },
    returning: 'none'
  })
  const [first] = (await api.resources.items.query({ queryParams: { page: { size: 1 } } })).data
  const statements = []
  const record = query => statements.push(query.sql)
  knex.on('query', record)
  try {
    await api.resources.items.post({ document: createJsonApiDocument('items', { name: 'new', phone: '1' }), returning: 'none' })
    await api.resources.items.patch({ id: first.id, document: { data: { type: 'items', id: first.id, attributes: { phone: '2' } } }, returning: 'none' })
  } finally { knex.off('query', record) }
  return statements
}

migrationCase('writes name the schema version they planned against and send no statement to check it, at 3 and 300 records', async (knex) => {
  const small = await measuredWrites(knex, 3)
  const large = await measuredWrites(knex, 300)
  assert.deepEqual(large, small)
  assert.deepEqual(small.filter(sql => /any_resource_configs/.test(sql)), [], 'no write reads the registry')
  // The post's INSERT and the patch's UPDATE; the copy of a new row's id into its logical id writes no field.
  const writes = small.filter(sql => /^(insert|update)\b/i.test(sql) && /string_\d+/.test(sql))
  assert.equal(writes.length, 2, small.join('\n'))
  assert.deepEqual(writes.filter(sql => !/schema_version/.test(sql)), [], 'every write of a field carries its schema version')
})
