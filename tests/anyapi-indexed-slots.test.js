import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { createJsonApiDocument, createRelationship, createToManyRelationship, resourceIdentifier, writeConflict } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { createAnyApiFieldEvolutionApi, emptyAnyApiTables, seedCanonicalLinkRows, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { AnyapiRegistry, moveAnyApiFieldSlot } from '../plugins/core/lib/anyapi/anyapi-registry.js'
import { ensureAnyApiSchema } from '../plugins/core/lib/anyapi/schema-utils.js'
import { listKnexTableIndexes } from '../plugins/core/lib/dbIntrospection.js'

const tenant = 'field_evolution'
const native = databaseClient !== 'better-sqlite3'
const upTo = (count, name) => Array.from({ length: count }, (_, index) => `${name}_${index + 1}`)
const DEFAULT_INDEXED = [...upTo(20, 'indexed_string'), ...upTo(10, 'indexed_number'), ...upTo(5, 'indexed_date')]
const RELATIONSHIP_SLOTS = [1, 2, 3, 4, 5].map(index => `rel_${index}_id`)
const LINK_INDEXES = ['any_links_tenant_left_id_relationship_idx', 'any_links_tenant_right_id_inverse_relationship_idx']
const ID_ORDER_INDEX = 'any_records_tenant_resource_id_idx'

// A layoutCase owns a database, because it changes the table layout or needs a pool of
// several connections. The other cases share one database, emptied before each.
let shared
before(async () => {
  shared = await createTestDatabase()
  await ensureAnyApiSchema(shared.knex)
})
after(async () => {
  try { await shared?.close() } finally { if (shared) storageMode.clearRegistry(shared.knex) }
})

function layoutCase (name, run, databaseOptions) {
  describe(`AnyAPI indexed slots (${databaseClient}): ${name}`, () => {
    let database
    before(async () => { database = await createTestDatabase(undefined, databaseOptions) })
    after(async () => {
      try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
    })
    it(name, async () => run(database.knex))
  })
}

function sharedCase (name, run) {
  describe(`AnyAPI indexed slots (${databaseClient}): ${name}`, () => {
    before(async () => emptyAnyApiTables(shared.knex))
    it(name, async () => run(shared.knex))
  })
}

const server = (knex, options = {}) => createAnyApiFieldEvolutionApi(knex, options)
const slotsOf = async (knex, resource = 'items') => {
  const config = await knex('any_resource_configs').where({ tenant_id: tenant, resource }).first()
  return Object.fromEntries((await knex('any_field_configs').where({ resource_config_id: config.id })).map(row => [row.field_name, row.slot_column]))
}
const post = (api, attributes, relationships) => api.resources.items.post({ document: createJsonApiDocument('items', attributes, relationships) })
const recordIndexNames = async knex => [...(await listKnexTableIndexes(knex, 'any_records')).keys()].filter(name => /^any_records_(indexed_|rel_)/.test(name))

const capture = async (knex, run) => {
  const statements = []
  const listener = ({ sql, bindings }) => statements.push({ sql, bindings })
  knex.on('query', listener)
  try { await run() } finally { knex.off('query', listener) }
  return statements
}

// The plan for one captured statement, as text naming the indexes it uses.
const explain = async (knex, { sql, bindings }) => {
  const query = sql.replace(/\$\d+/g, '?')
  if (databaseClient === 'pg') {
    return knex.transaction(async (trx) => {
      // A small table favours a sequential scan; the question is whether the index applies.
      await trx.raw('set local enable_seqscan = off')
      return (await trx.raw(`explain ${query}`, bindings)).rows.map(row => row['QUERY PLAN']).join('\n')
    })
  }
  if (databaseClient === 'mysql2') {
    const [rows] = await knex.raw(`explain ${query}`, bindings)
    return rows.map(row => `${row.table}: ${row.key}`).join('\n')
  }
  return (await knex.raw(`explain query plan ${query}`, bindings)).map(row => row.detail).join('\n')
}

// The layout every release before indexed slots created.
const stripIndexedLayout = async (knex) => {
  const names = await recordIndexNames(knex)
  await knex.schema.alterTable('any_records', table => names.forEach(name => table.dropIndex([], name)))
  await knex.schema.alterTable('any_records', (table) => {
    table.dropIndex([], ID_ORDER_INDEX)
    table.index(['tenant_id', 'resource'])
  })
  await knex.schema.alterTable('any_links', (table) => {
    LINK_INDEXES.forEach(name => table.dropIndex([], name))
    table.index(['relationship'])
    table.index(['inverse_relationship'])
  })
  const columns = Object.keys(await knex('any_records').columnInfo()).filter(column => column.startsWith('indexed_'))
  await knex.schema.alterTable('any_records', table => table.dropColumns(...columns))
}

layoutCase('new tables carry indexed slots and tenant-scoped indexes', async (knex) => {
  await ensureAnyApiSchema(knex)
  const columns = await knex('any_records').columnInfo()
  assert.deepEqual(Object.keys(columns).filter(column => column.startsWith('indexed_')).sort(), [...DEFAULT_INDEXED].sort())
  assert.equal(Number(columns.indexed_string_1.maxLength), 255)
  assert.deepEqual((await recordIndexNames(knex)).sort(), [...DEFAULT_INDEXED, ...RELATIONSHIP_SLOTS].map(column => `any_records_${column}_idx`).sort())
  const links = await listKnexTableIndexes(knex, 'any_links')
  for (const name of LINK_INDEXES) assert.ok(links.has(name), name)
  // Nor the id-only indexes they lead, nor unscoped relationship ones.
  for (const name of ['any_links_tenant_left_id_idx', 'any_links_tenant_right_id_idx', 'any_links_relationship_index', 'any_links_inverse_relationship_index']) {
    assert.equal(links.has(name), false, name)
  }
  const records = await listKnexTableIndexes(knex, 'any_records')
  assert.ok(records.has(ID_ORDER_INDEX))
  assert.equal(records.has('any_records_tenant_id_resource_index'), false)

  await ensureAnyApiSchema(knex, { indexedSlots: { string: 21, boolean: 1 } })
  const indexes = await recordIndexNames(knex)
  for (const column of ['indexed_string_21', 'indexed_boolean_1']) assert.ok(indexes.includes(`any_records_${column}_idx`), column)
  await assert.rejects(ensureAnyApiSchema(knex, { indexedSlots: { json: 1 } }), /Unknown AnyAPI indexed slot pool 'json'/)
})

// The statements among `statements` that list one table's indexes, on each database's catalog.
const indexListings = (statements, table) => statements.filter(({ sql, bindings }) =>
  /index_list|information_schema\W+statistics|\bpg_index\b/i.test(sql) && (sql.includes(table) || (bindings || []).includes(table))).length

layoutCase('a warm start lists each table\'s indexes once, in as many statements with more slots as with the defaults', async (knex) => {
  const warmStart = async options => {
    await ensureAnyApiSchema(knex, options)
    return capture(knex, () => ensureAnyApiSchema(knex, options))
  }
  const defaults = await warmStart()
  const raised = await warmStart({ slots: { string: 14, number: 12 }, indexedSlots: { string: 21, boolean: 1 } })
  for (const [layout, statements] of [['default', defaults], ['raised', raised]]) {
    assert.deepEqual(statements.filter(({ sql }) => /^\s*(create|drop|alter|lock)\b/i.test(sql)).map(({ sql }) => sql), [], layout)
    for (const table of ['any_records', 'any_links', 'any_field_configs']) assert.equal(indexListings(statements, table), 1, `${layout}: ${table}`)
  }
  assert.equal(raised.length, defaults.length)
})

layoutCase('logical IDs are filled in one statement, once, when the column is added', async (knex) => {
  await ensureAnyApiSchema(knex)
  // The layout from before logical IDs: no column, no unique index, rows without one.
  await knex.schema.alterTable('any_records', table => table.dropUnique([], 'any_records_tenant_resource_logical_id_unique'))
  await knex.raw('alter table ?? drop column ??', ['any_records', 'logical_id'])
  await knex('any_records').insert([1, 2, 3].map(() => ({ tenant_id: tenant, resource: 'legacy' })))

  const upgrade = await capture(knex, () => ensureAnyApiSchema(knex))
  assert.equal(upgrade.filter(({ sql }) => /^\s*update\b/i.test(sql) && /logical_id/.test(sql)).length, 1)
  const rows = await knex('any_records').orderBy('id').select('id', 'logical_id')
  assert.deepEqual(rows.map(row => row.logical_id), rows.map(row => String(row.id)))

  const restart = await capture(knex, () => ensureAnyApiSchema(knex))
  const lookups = restart.filter(({ sql }) => /logical_id\W*\s+is\s+null/i.test(sql))
  assert.equal(lookups.length, 1, 'a start with every logical ID set asks once whether one is missing')
  const [lookup] = lookups
  assert.match(lookup.sql, /^\s*select\b/i)
  assert.match(lookup.sql, /\blimit\b/i)
  // It probes each stored resource, not every record.
  assert.match(lookup.sql, /\bfrom\W+any_resource_configs\b[\s\S]*\bexists\s*\(\s*select\b[\s\S]*\bfrom\W+any_records\b/i)
  assert.match(await explain(knex, lookup), /any_records_tenant_resource_logical_id_unique/)
})

// Its start fills every tenant's empty logical IDs, so the case owns its database.
layoutCase('a start fills the logical IDs an interrupted upgrade left empty', async (knex) => {
  await ensureAnyApiSchema(knex)
  // An upgrade that added the column and stopped before filling it (MySQL commits DDL on its own).
  await knex('any_resource_configs').insert({ tenant_id: tenant, resource: 'legacy', schema_json: '{}', relationships_json: '{}' })
  await knex('any_records').insert([1, 2, 3].map(() => ({ tenant_id: tenant, resource: 'legacy' })))
  await knex('any_records').insert({ tenant_id: tenant, resource: 'legacy', logical_id: 'kept' })

  const restart = await capture(knex, () => ensureAnyApiSchema(knex))
  assert.equal(restart.filter(({ sql }) => /^\s*update\b/i.test(sql) && /logical_id/.test(sql)).length, 1)
  const rows = await knex('any_records').orderBy('id').select('id', 'logical_id')
  assert.deepEqual(rows.map(row => row.logical_id), rows.map((row, index) => index === 3 ? 'kept' : String(row.id)))
})

sharedCase('indexed fields take indexed slots and keep them', async (knex) => {
  const fields = {
    code: { type: 'string', nullable: true, indexed: true, search: true },
    rank: { type: 'integer', nullable: true, indexed: true },
    seenAt: { type: 'dateTime', nullable: true, indexed: true },
    note: { type: 'string', nullable: true },
    groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true }
  }
  const api = await server(knex, { fields })
  const slots = await slotsOf(knex)
  assert.deepEqual(slots, {
    name: 'string_1', code: 'indexed_string_1', rank: 'indexed_number_1', seenAt: 'indexed_date_1', note: 'string_2', groupId: 'rel_1_id'
  })
  const { fields: stored } = api.resources.items.vars.schemaInfo.descriptor
  assert.deepEqual(Object.fromEntries(Object.entries(stored).map(([name, field]) => [name, field.indexed])), {
    name: false, code: true, rank: true, seenAt: true, note: false, groupId: true
  })
  const seenAt = '2024-02-29T23:59:59.987Z'
  const first = await post(api, { name: 'First', code: 'a', rank: 3, seenAt, note: 'n' })
  assert.equal(Date.parse(first.data.attributes.seenAt), Date.parse(seenAt))

  const found = await api.resources.items.query({ queryParams: { filters: { code: 'a' } } })
  assert.deepEqual(found.data.map(record => record.attributes.rank), [3])
  assert.equal(Date.parse(found.data[0].attributes.seenAt), Date.parse(seenAt))
})

layoutCase('indexed pools refuse what they cannot hold', async (knex) => {
  await ensureAnyApiSchema(knex)
  const registry = new AnyapiRegistry({ knex })
  const register = schema => registry.registerResource({ tenant, resource: 'items', schema: { id: { type: 'id' }, ...schema } })
  const strings = count => Object.fromEntries(Array.from({ length: count }, (_, index) => [`code${index}`, { type: 'string', indexed: true }]))

  await assert.rejects(register(strings(21)), { message: /^No available indexed string slots remaining for field 'items\.code\d+'; add them with ensureAnyApiSchema\(knex, \{ indexedSlots: \{ string: count \} \}\) from a migration$/ })
  await assert.rejects(register({ done: { type: 'boolean', indexed: true } }), /No available indexed boolean slots remaining/)
  await assert.rejects(register({ tags: { type: 'array', indexed: true } }), /json slots cannot be indexed/)
  await assert.rejects(register({ code: { type: 'string', indexed: true, maxLength: 300 } }), /allows 300 characters, but indexed string slots hold at most 255/)
  await assert.rejects(register({ code: { type: 'string', maxLength: 300 } }).then(() => registry.registerResource({
    tenant, resource: 'items', schema: { id: { type: 'id' }, code: { type: 'string', maxLength: 300 } }, canonicalFieldMap: { code: 'indexed_string_2' }
  })), /allows 300 characters/)
  assert.deepEqual(await slotsOf(knex), { code: 'string_1' })

  // An exhausted pool rereads the layout, so a migration that adds slots needs no restart.
  await ensureAnyApiSchema(knex, { indexedSlots: { string: 21, boolean: 1 } })
  const descriptor = await registry.registerResource({
    tenant, resource: 'others', schema: { id: { type: 'id' }, ...strings(21), done: { type: 'boolean', indexed: true } }
  })
  assert.equal(descriptor.fields.code20.slot, 'indexed_string_21')
  assert.equal(descriptor.fields.done.slot, 'indexed_boolean_1')
})

sharedCase('indexed strings hold 255 characters on every database', async (knex) => {
  const api = await server(knex, { fields: { code: { type: 'string', nullable: true, indexed: true } } })
  // Each emoji is one character to the database and two UTF-16 units to JavaScript.
  const widest = '😀'.repeat(255)
  const created = await post(api, { name: 'Wide', code: widest })
  assert.equal((await api.resources.items.get({ id: created.data.id })).data.attributes.code, widest)

  const rejected = error => error?.type === 'rest_api_validation' && error.details.violations[0]?.rule === 'storage_range'
  await assert.rejects(post(api, { name: 'Long', code: 'a'.repeat(256) }), rejected)
  await assert.rejects(api.resources.items.patch({
    id: created.data.id, document: { data: { type: 'items', id: created.data.id, attributes: { code: '😀'.repeat(256) } } }
  }), rejected)
  assert.equal((await api.resources.items.get({ id: created.data.id })).data.attributes.code, widest)

  // A many-row write's refusal names the row its value is in.
  const rejectedAt = index => error => rejected(error) && error.details.index === index &&
    error.details.violations[0].field === `data.${index}.attributes.code`
  const other = await post(api, { name: 'Other', code: 'other' })
  await assert.rejects(api.resources.items.postMany({ data: [{ name: 'Fine', code: 'fine' }, { name: 'Long', code: 'a'.repeat(256) }] }), rejectedAt(1))
  await assert.rejects(api.resources.items.patchMany({
    data: [{ id: other.data.id, code: 'changed' }, { id: created.data.id, code: '😀'.repeat(256) }]
  }), rejectedAt(1))
  const stored = await api.resources.items.query({ queryParams: { sort: ['name'] } })
  assert.deepEqual(stored.data.map(record => [record.attributes.name, record.attributes.code]), [['Other', 'other'], ['Wide', widest]])
})

sharedCase('filters on indexed fields and parent ids use their indexes', async (knex) => {
  const api = await server(knex, {
    fields: {
      code: { type: 'string', nullable: true, indexed: true, search: true },
      groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true, search: true }
    }
  })
  const group = await api.resources.groups.post({ document: createJsonApiDocument('groups', { name: 'Group' }) })
  for (let index = 0; index < 120; index++) {
    await post(api, { name: `Item ${index}`, code: `code-${index}` }, index % 10 ? {} : { group: createRelationship(resourceIdentifier('groups', group.data.id)) })
  }
  // Planners judge a filter's selectivity from statistics, as on any live database.
  await knex.raw(databaseClient === 'mysql2' ? 'analyze table any_records' : 'analyze any_records')

  for (const [column, filters, expected] of [
    ['indexed_string_1', { code: 'code-7' }, 1],
    ['rel_1_id', { groupId: group.data.id }, 12]
  ]) {
    let result
    const statements = await capture(knex, async () => { result = await api.resources.items.query({ queryParams: { filters, page: { size: 50 } } }) })
    assert.equal(result.data.length, expected)
    const statement = statements.find(({ sql }) => /any_records/.test(sql) && sql.includes(column))
    assert.ok(statement, `No statement filters ${column}`)
    assert.match(await explain(knex, statement), new RegExp(`any_records_${column}_idx`))
  }
})

sharedCase('link reads seek the relationship and the record ids', async (knex) => {
  const api = await server(knex, { related: true })
  const tags = []
  for (let index = 0; index < 3; index++) tags.push((await api.resources.tags.post({ document: createJsonApiDocument('tags', { name: `Tag ${index}` }) })).data.id)
  const items = []
  for (let index = 0; index < 3; index++) {
    items.push((await post(api, { name: `Item ${index}` }, { tags: createToManyRelationship(tags.slice(index).map(id => resourceIdentifier('tags', id))) })).data.id)
  }
  // Other relationships, both ways round, hold links of these same record ids, and this
  // relationship links other records: an index without both keys reads all of these.
  // Planners assume columns independent, so the relationship's share stays small.
  const key = `${tenant}:items:tags`
  const ids = [...items, ...Array.from({ length: 47 }, (_, index) => String(100000 + index))]
  const links = []
  for (let relationship = 0; relationship < 60; relationship++) {
    for (const id of ids) {
      links.push({ tenant_id: tenant, relationship: `${tenant}:items:other${relationship}`, inverse_relationship: `${tenant}:tags:other${relationship}`, left_resource: 'items', left_id: id, right_resource: 'tags', right_id: tags[0] })
      links.push({ tenant_id: tenant, relationship: `${tenant}:tags:back${relationship}`, inverse_relationship: `${tenant}:items:back${relationship}`, left_resource: 'tags', left_id: tags[0], right_resource: 'items', right_id: id })
    }
  }
  for (let id = 200000; id < 200100; id++) {
    links.push({ tenant_id: tenant, relationship: key, inverse_relationship: null, left_resource: 'items', left_id: String(id), right_resource: 'tags', right_id: tags[0] })
    links.push({ tenant_id: tenant, relationship: `${tenant}:tags:items`, inverse_relationship: key, left_resource: 'tags', left_id: tags[0], right_resource: 'items', right_id: String(id) })
  }
  await seedCanonicalLinkRows(knex, links)
  await knex.raw(databaseClient === 'mysql2' ? 'analyze table any_links' : 'analyze any_links')

  let page
  let one
  const statements = await capture(knex, async () => {
    page = await api.resources.items.query({ queryParams: { include: ['tags'] } })
    one = await api.resources.items.get({ id: items[0], queryParams: { include: ['tags'] } })
  })
  assert.deepEqual(page.data.map(item => item.relationships.tags.data.length), [3, 2, 1])
  assert.deepEqual(one.data.relationships.tags.data.map(tag => tag.id).sort(), [...tags].sort())
  const reads = statements.filter(({ sql }) => /^\s*select\b/i.test(sql) && /any_links/.test(sql))
  assert.ok(reads.length > 0, 'No statement reads any_links')
  // Each read takes a relationship's links forward and back, for the parents it names.
  for (const statement of reads) {
    const plan = await explain(knex, statement)
    for (const name of LINK_INDEXES) assert.match(plan, new RegExp(name), `${statement.sql}\n${plan}`)
  }
})

sharedCase('pages of one resource in id order read its rows in index order', async (knex) => {
  // The resource holds ten pages: at 150 rows, sorting them all cost PostgreSQL within its 1% tie
  // margin of the index scan (39.74 against 40.07), so small changes in the table's statistics chose the plan.
  const rows = []
  for (const resource of ['pages', 'others', 'more']) {
    for (let index = 0; index < 1000; index++) rows.push({ tenant_id: tenant, resource, logical_id: String(index) })
  }
  for (let offset = 0; offset < rows.length; offset += 250) await knex('any_records').insert(rows.slice(offset, offset + 250))
  await knex.raw(databaseClient === 'mysql2' ? 'analyze table any_records' : 'analyze any_records')
  // The keyset the field migrations and the migration examples page by.
  const statement = knex('any_records').where({ tenant_id: tenant, resource: 'pages' }).where('id', '>', 0)
    .select('id', 'logical_id').orderBy('id').limit(100).toSQL()
  assert.equal((await knex.raw(statement.sql, statement.bindings).then(result => result.rows ?? (databaseClient === 'mysql2' ? result[0] : result))).length, 100)
  if (databaseClient === 'mysql2') {
    const [[plan]] = await knex.raw(`explain ${statement.sql}`, statement.bindings)
    assert.doesNotMatch(String(plan.Extra), /filesort/, JSON.stringify(plan))
  } else {
    const plan = await explain(knex, statement)
    assert.doesNotMatch(plan, databaseClient === 'pg' ? /\bSort\b/ : /TEMP B-TREE/, plan)
    if (databaseClient === 'pg') assert.match(plan, new RegExp(ID_ORDER_INDEX), plan)
  }
})

sharedCase('reverse polymorphic linkage seeks the indexed id slot', async (knex) => {
  const api = await server(knex, { related: true, groupRelationships: { notes: { type: 'hasMany', target: 'notes', via: 'subject' } } })
  const slot = (await slotsOf(knex, 'notes')).subject_id
  assert.match(slot, /^indexed_string_\d+$/)
  // 30 groups of 10 notes each: a page of 2 groups names 20 of the 300 notes.
  const groups = []
  for (let index = 0; index < 30; index++) groups.push((await api.resources.groups.post({ document: createJsonApiDocument('groups', { name: `Group ${index}` }) })).data.id)
  await seedStorageAdapterRecords(knex, api.resources.notes.vars.schemaInfo, groups.flatMap((group, index) => Array.from({ length: 10 }, (_, note) => ({
    id: `n${index}-${note}`, body: `Note ${note}`, subject_type: 'groups', subject_id: group
  }))))
  await knex.raw(databaseClient === 'mysql2' ? 'analyze table any_records' : 'analyze any_records')

  let result
  const statements = await capture(knex, async () => { result = await api.resources.groups.query({ queryParams: { page: { size: 2 } } }) })
  assert.deepEqual(result.data.map(group => group.relationships.notes.data.length), [10, 10])
  const statement = statements.find(({ sql }) => /any_records/.test(sql) && sql.includes(slot))
  assert.ok(statement, `No statement filters ${slot}`)
  assert.match(await explain(knex, statement), new RegExp(`any_records_${slot}_idx`))
})

sharedCase('a polymorphic id field is indexed unless stored or declared otherwise', async (knex) => {
  const registry = new AnyapiRegistry({ knex })
  const schema = { id: { type: 'id' }, subject_type: { type: 'string', nullable: true }, subject_id: { type: 'id', nullable: true } }
  const relationships = { subject: { belongsToPolymorphic: { types: ['groups'], typeField: 'subject_type', idField: 'subject_id' } } }
  const register = (resource, extra = {}) => registry.registerResource({ tenant, resource, relationships, ...extra, schema: { ...schema, ...extra.schema } })

  assert.match((await register('new_notes')).fields.subject_id.slot, /^indexed_string_\d+$/)
  assert.match((await register('new_notes')).fields.subject_id.slot, /^indexed_string_\d+$/)
  assert.match((await register('plain_notes', { schema: { subject_id: { type: 'id', nullable: true, indexed: false } } })).fields.subject_id.slot, /^string_\d+$/)
  // An id longer than an indexed slot holds takes a plain slot, as before this default.
  assert.match((await register('long_notes', { schema: { subject_id: { type: 'string', nullable: true, maxLength: 300 } } })).fields.subject_id.slot, /^string_\d+$/)
  // A field stored in a plain slot, as before this default, keeps it.
  await register('old_notes', { canonicalFieldMap: { subject_type: 'string_1', subject_id: 'string_2' } })
  assert.equal((await new AnyapiRegistry({ knex }).registerResource({ tenant, resource: 'old_notes', schema, relationships })).fields.subject_id.slot, 'string_2')
  // Fields that declare indexed come first, and the default yields when none is left.
  const strings = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`code${index}`, { type: 'string', indexed: true }]))
  const full = await register('full_notes', { schema: strings })
  assert.equal(full.fields.code19.slot, 'indexed_string_20')
  assert.match(full.fields.subject_id.slot, /^string_\d+$/)
})

layoutCase('existing tables gain indexed slots and indexes without losing data', async (knex) => {
  const api = await server(knex, { fields: { note: { type: 'string', nullable: true } } })
  const created = await post(api, { name: 'Kept', note: 'old' })
  await post(api, { name: 'Also kept', note: 'older' })
  await stripIndexedLayout(knex)
  assert.deepEqual(await recordIndexNames(knex), [])

  // Servers that start together all succeed.
  const upgrade = () => ensureAnyApiSchema(knex)
  if (native) await Promise.all([upgrade(), upgrade()])
  else await upgrade()
  const columns = Object.keys(await knex('any_records').columnInfo())
  assert.deepEqual(columns.filter(column => column.startsWith('indexed_')).sort(), [...DEFAULT_INDEXED].sort())
  const indexes = await listKnexTableIndexes(knex, 'any_records')
  for (const column of [...DEFAULT_INDEXED, ...RELATIONSHIP_SLOTS]) assert.equal(indexes.get(`any_records_${column}_idx`)?.valid, true, column)
  // Elsewhere the older (tenant_id, resource) index already ends in the row id.
  assert.equal(indexes.get(ID_ORDER_INDEX)?.valid ?? false, databaseClient === 'pg')
  const links = await listKnexTableIndexes(knex, 'any_links')
  for (const name of LINK_INDEXES) assert.equal(links.get(name)?.valid, true, name)

  if (databaseClient === 'pg') {
    // A failed concurrent build leaves an invalid index; the next start rebuilds it.
    await knex.raw('drop index any_records_indexed_string_1_idx')
    await assert.rejects(knex.raw('create unique index concurrently any_records_indexed_string_1_idx on any_records (tenant_id)'))
    assert.equal((await listKnexTableIndexes(knex, 'any_records')).get('any_records_indexed_string_1_idx')?.valid, false)
    await ensureAnyApiSchema(knex)
    assert.equal((await listKnexTableIndexes(knex, 'any_records')).get('any_records_indexed_string_1_idx')?.valid, true)
    const { rows: [rebuilt] } = await knex.raw(`select indisunique as "unique", pg_get_indexdef(indexrelid) as definition
      from pg_index where indexrelid = 'any_records_indexed_string_1_idx'::regclass`)
    assert.equal(rebuilt.unique, false)
    assert.match(rebuilt.definition, /\(tenant_id, resource, indexed_string_1\)/)
  }

  const restarted = await server(knex, { fields: { note: { type: 'string', nullable: true }, code: { type: 'string', nullable: true, indexed: true } } })
  assert.equal((await restarted.resources.items.get({ id: created.data.id })).data.attributes.note, 'old')
  assert.equal((await slotsOf(knex)).code, 'indexed_string_1')
}, { maxConnections: 4 })

sharedCase('migrateField copies a field into an indexed slot', async (knex) => {
  const api = await server(knex, { fields: { note: { type: 'string', nullable: true }, memo: { type: 'string', nullable: true } } })
  const first = await post(api, { name: 'A', note: 'alpha', memo: 'm'.repeat(300) })
  await post(api, { name: 'B', note: null })

  await api.resources.items.migrateField({ from: 'note', to: { name: 'noteKey', type: 'string', nullable: true, indexed: true, search: true } })
  assert.equal((await slotsOf(knex)).noteKey, 'indexed_string_1')
  const found = await api.resources.items.query({ queryParams: { filters: { noteKey: 'alpha' } } })
  assert.deepEqual(found.data.map(record => record.id), [first.data.id])

  // A value the indexed slot cannot hold names its record and changes nothing.
  const before = await slotsOf(knex)
  await assert.rejects(
    api.resources.items.migrateField({ from: 'memo', to: { name: 'memoKey', type: 'string', nullable: true, indexed: true } }),
    new RegExp(`Record '${first.data.id}' cannot migrate 'memo' to 'memoKey'.*at most 255`)
  )
  assert.deepEqual(await slotsOf(knex), before)
})

layoutCase('concurrent servers never share an indexed slot', async (knex) => {
  await server(knex)
  const results = await Promise.allSettled(Array.from({ length: 4 }, (_, index) => new AnyapiRegistry({ knex }).allocateField({
    tenant, resource: 'items', fieldName: `key${index}`, definition: { type: 'string', indexed: true }
  })))
  // SQLite refuses concurrent writers instead of queueing them: a write conflict, the driver's busy error its cause.
  if (native) assert.deepEqual(results.map(result => result.reason?.message ?? result.status), Array(4).fill('fulfilled'))
  else {
    for (const result of results.filter(result => result.status === 'rejected')) writeConflict(['SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT'], 'busy')(result.reason)
  }
  const keys = Object.entries(await slotsOf(knex)).filter(([name]) => name.startsWith('key')).map(([, slot]) => slot)
  assert.ok(keys.length >= 1)
  assert.equal(new Set(keys).size, keys.length)
  assert.ok(keys.every(slot => slot.startsWith('indexed_string_')), JSON.stringify(keys))
}, { concurrent: true, maxConnections: 4 })

// Online slot moves: `code` starts plain; servers built before a move keep their descriptor until a write is refused.
const plainCode = { code: { type: 'string', nullable: true, search: true } }
const indexedCode = { code: { ...plainCode.code, indexed: true } }
const moveCode = (knex, options) => moveAnyApiFieldSlot(knex, { tenant, resource: 'items', field: 'code', indexed: true }, { online: true, batchSize: 20, ...options })
const seedCodes = async (api, count) => {
  await api.resources.items.postMany({ document: { data: Array.from({ length: count }, (_, index) => ({ type: 'items', attributes: { name: `n${index}`, code: `c-${index}` } })) }, returning: 'none' })
  // In seeding order, whatever order ids sort in.
  const byName = new Map((await api.resources.items.queryAll({ pageSize: 200 })).data.map(record => [record.attributes.name, record.id]))
  return Array.from({ length: count }, (_, index) => byName.get(`n${index}`))
}
const patchCode = (api, id, code) => api.resources.items.patch({ id, document: { data: { type: 'items', id, attributes: { code } } } })
const codesOf = async knex => Object.fromEntries((await (await server(knex, { fields: indexedCode })).resources.items.queryAll({ pageSize: 200 })).data.map(record => [record.id, record.attributes.code]))
const recordsOf = knex => knex('any_records').where({ tenant_id: tenant, resource: 'items' })

sharedCase('an online slot move copies in batches while servers keep writing, and switches without losing a write', async (knex) => {
  const api = await server(knex, { fields: plainCode })
  const ids = await seedCodes(api, 50)
  const stale = await server(knex, { fields: plainCode })
  const oldSlot = (await slotsOf(knex)).code
  const progress = []
  const expected = Object.fromEntries(ids.map((id, index) => [id, `c-${index}`]))
  await moveCode(knex, {
    onProgress: async (step) => {
      progress.push({ ...step })
      if (step.phase !== 'copy' || step.records !== 20) return
      // Between batches nothing holds the resource: a server that planned before the move writes, a
      // record already copied and one not yet copied, and creates one. Each is refused once and repeated.
      const early = ids[0]
      const late = ids.at(-1)
      await patchCode(stale, early, 'early-changed')
      await patchCode(stale, late, 'late-changed')
      const created = await post(stale, { name: 'new', code: 'created' })
      Object.assign(expected, { [early]: 'early-changed', [late]: 'late-changed', [created.data.id]: 'created' })
    }
  })
  assert.deepEqual(progress.filter(step => step.phase === 'copy').map(step => step.records), [20, 40, 51])
  // Every write during the copy filled both slots: the switch finds no record to copy again.
  assert.deepEqual(progress.filter(step => step.phase === 'verify'), [{ phase: 'verify', records: 0 }])
  assert.ok(progress.some(step => step.phase === 'clear'), JSON.stringify(progress))
  assert.match((await slotsOf(knex)).code, /^indexed_string_\d+$/)
  assert.equal(await recordsOf(knex).whereNotNull(oldSlot).first('id'), undefined, 'the old slot is cleared')
  assert.deepEqual(await codesOf(knex), expected)
  // The server that planned before the move writes into the new slot.
  await patchCode(stale, ids[1], 'after')
  assert.equal((await codesOf(knex))[ids[1]], 'after')
  assert.equal(await recordsOf(knex).whereNotNull(oldSlot).first('id'), undefined)
  // Run again, it finds the field moved and changes nothing.
  const version = Number((await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).first()).schema_version)
  await moveCode(knex)
  assert.equal(Number((await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).first()).schema_version), version)
})

sharedCase('an interrupted online slot move keeps its reservation and both slots in step, and the next run finishes it', async (knex) => {
  const api = await server(knex, { fields: { ...plainCode, other: { type: 'string', nullable: true } } })
  const ids = await seedCodes(api, 50)
  const oldSlot = (await slotsOf(knex)).code
  const steps = []
  const stop = phase => step => {
    steps.push(step)
    if (step.phase === phase) throw new Error(`stopped in ${phase}`)
  }
  await assert.rejects(moveCode(knex, { onProgress: stop('copy') }), /stopped in copy/)
  assert.equal((await slotsOf(knex)).code, oldSlot, 'the field still reads its old slot')

  // Writes go on meanwhile, into both slots; the move's target is taken by no new field.
  await patchCode(api, ids.at(-1), 'while stopped')
  await api.resources.items.addKnexFields({ fields: Object.fromEntries(Array.from({ length: 3 }, (_, index) => [`extra${index}`, { type: 'string', nullable: true, indexed: true }])) })
  await assert.rejects(moveAnyApiFieldSlot(knex, { tenant, resource: 'items', field: 'code', indexed: true }), error => /online move of 'code' is in progress/.test(error.message))
  await assert.rejects(moveAnyApiFieldSlot(knex, { tenant, resource: 'items', field: 'other', indexed: true }, { online: true }), error => /online move of 'code' is in progress/.test(error.message))

  await assert.rejects(moveCode(knex, { onProgress: stop('clear') }), /stopped in clear/)
  // The write made while it was stopped filled both slots too.
  assert.deepEqual(steps.filter(step => step.phase === 'verify'), [{ phase: 'verify', records: 0 }])
  const target = (await slotsOf(knex)).code
  assert.match(target, /^indexed_string_\d+$/)
  assert.equal(Object.values(await slotsOf(knex)).filter(slot => slot === target).length, 1, 'no other field took the target')
  await moveCode(knex)
  assert.equal(await recordsOf(knex).whereNotNull(oldSlot).first('id'), undefined, 'the old slot is cleared')
  const codes = await codesOf(knex)
  assert.deepEqual(ids.map(id => codes[id]), ids.map((id, index) => id === ids.at(-1) ? 'while stopped' : `c-${index}`))
  // Released: new fields take every free plain slot, the old one among them (name and other hold two of the ten).
  await api.resources.items.addKnexFields({ fields: Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`plain${index}`, { type: 'string', nullable: true }])) })
  assert.ok(Object.values(await slotsOf(knex)).includes(oldSlot))
})
