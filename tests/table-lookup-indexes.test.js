import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { analyzeSeededTables, createCrossTableFilterApi, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { generateKnexMigration, generateKnexMigrationDiff } from '../plugins/core/lib/dbTablesOperations.js'
import { introspectKnexTableSnapshot } from '../plugins/core/lib/dbIntrospection.js'

const SMALL = 10
const REALISTIC = 5000

const indexColumns = async (knex, tableName) => (await introspectKnexTableSnapshot(knex, { tableName, idColumn: 'id' }))
  .indexes.map(index => index.columns)

async function seedRows (knex, schemaInfo, rows) {
  for (let offset = 0; offset < rows.length; offset += 500) {
    await seedStorageAdapterRecords(knex, schemaInfo, rows.slice(offset, offset + 500))
  }
}

// The statements `work` runs that read `table`, with their bindings, for EXPLAIN.
async function readsOf (knex, table, work) {
  const statements = []
  const record = query => { if (/^select/i.test(query.sql) && query.sql.includes(table)) statements.push(query) }
  knex.on('query', record)
  try {
    await work()
  } finally {
    knex.removeListener('query', record)
  }
  return statements
}

// The plan of one captured statement, as text that names each index it reads.
async function planOf (knex, { sql, bindings }) {
  const client = knex.client.config.client
  if (client === 'better-sqlite3') {
    return (await knex.raw(`EXPLAIN QUERY PLAN ${sql}`, bindings)).map(row => row.detail).join('\n')
  }
  if (client === 'pg') {
    const result = await knex.raw(`EXPLAIN (FORMAT JSON) ${sql.replace(/\$\d+/g, '?')}`, bindings)
    return JSON.stringify(result.rows)
  }
  const [rows] = await knex.raw(`EXPLAIN ${sql}`, bindings)
  return rows.map(row => `${row.table} ${row.type} ${row.key}`).join('\n')
}

// Below a few hundred rows a native planner may rightly scan; SQLite takes any index that serves the filter.
const plansAtSize = (knex, size) => size === REALISTIC || knex.client.config.client === 'better-sqlite3'

describe('Table lookup indexes: belongsTo and has-many includes', storageMode.only('knex', 'creates table storage DDL'), () => {
  let fixture
  before(async () => { fixture = await createConformanceFixture({ storage: 'knex' }) })
  after(async () => { await fixture?.close() })

  it('createKnexTable indexes the belongsTo column', async () => {
    assert.ok((await indexColumns(fixture.knex, 'conformance_items')).some(columns => columns[0] === 'group_id'),
      'conformance_items.group_id needs an index led by it')
  })

  for (const size of [SMALL, REALISTIC]) {
    it(`a has-many include over ${size} children reads them through the foreign-key index`, async () => {
      await fixture.reset()
      const groups = Math.max(1, size / 20)
      await seedRows(fixture.knex, fixture.api.resources.groups.vars.schemaInfo,
        Array.from({ length: groups }, (_, index) => ({ id: String(index + 1), name: `Group ${index + 1}` })))
      await seedRows(fixture.knex, fixture.api.resources.items.vars.schemaInfo,
        Array.from({ length: size }, (_, index) => ({ id: String(index + 1), name: `Item ${index + 1}`, groupId: String((index % groups) + 1) })))
      await analyzeSeededTables(fixture.knex)

      const reads = await readsOf(fixture.knex, 'conformance_items', () =>
        fixture.api.resources.groups.query({ queryParams: { include: ['items'], page: { size: 5 } } }))
      const childReads = reads.filter(read => /group_id/.test(read.sql))
      assert.ok(childReads.length > 0, 'the include reads the children by group_id')
      if (!plansAtSize(fixture.knex, size)) return
      for (const read of childReads) {
        const plan = await planOf(fixture.knex, read)
        assert.match(plan, /idx_conformance_items_group_id/, `${read.sql}\n${plan}`)
      }
    })
  }
})

describe('Table lookup indexes: indexed fields and polymorphic links', storageMode.only('knex', 'creates table storage DDL'), () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      storage: 'knex',
      createApi: createCrossTableFilterApi,
      tables: Object.fromEntries(['people', 'documents', 'notes', 'remarks', 'memos'].map(name => [name, `cross_table_${name}`]))
    })
  })
  after(async () => { await fixture?.close() })

  it('createKnexTable indexes indexed: true fields, belongsTo columns and (type, id) pairs', async () => {
    const expected = {
      cross_table_people: [['name']],
      cross_table_documents: [['author_id'], ['editor_id'], ['name']],
      cross_table_notes: [['name'], ['person_id']],
      cross_table_remarks: [['name'], ['subject_type', 'subject_id']],
      cross_table_memos: [['about_type', 'about_id'], ['name']]
    }
    for (const [table, columns] of Object.entries(expected)) {
      const actual = (await indexColumns(fixture.knex, table)).map(entry => entry.join(','))
      for (const entry of columns) assert.ok(actual.includes(entry.join(',')), `${table} needs an index on (${entry}); has ${JSON.stringify(actual)}`)
    }
  })

  for (const size of [SMALL, REALISTIC]) {
    it(`a reverse polymorphic include over ${size} children reads them through the (type, id) index`, async () => {
      await fixture.reset()
      const people = Math.max(1, size / 20)
      await seedRows(fixture.knex, fixture.api.resources.people.vars.schemaInfo,
        Array.from({ length: people }, (_, index) => ({ id: String(index + 1), name: `Person ${index + 1}` })))
      await seedRows(fixture.knex, fixture.api.resources.remarks.vars.schemaInfo,
        Array.from({ length: size }, (_, index) => ({
          id: String(index + 1),
          name: `Remark ${index + 1}`,
          subjectType: index % 2 ? 'people' : 'notes',
          subjectId: String((index % people) + 1)
        })))
      await analyzeSeededTables(fixture.knex)

      const reads = await readsOf(fixture.knex, 'cross_table_remarks', () =>
        fixture.api.resources.people.query({ queryParams: { include: ['remarks'], page: { size: 5 } } }))
      const childReads = reads.filter(read => /subject_id/.test(read.sql))
      assert.ok(childReads.length > 0, 'the include reads the children by (subject_type, subject_id)')
      if (!plansAtSize(fixture.knex, size)) return
      for (const read of childReads) {
        const plan = await planOf(fixture.knex, read)
        assert.match(plan, /idx_cross_table_remarks_subject_type_subject_id/, `${read.sql}\n${plan}`)
      }
    })

    it(`a cross-table filter over ${size} related rows seeks the indexed: true field`, async () => {
      await fixture.reset()
      await seedRows(fixture.knex, fixture.api.resources.people.vars.schemaInfo,
        Array.from({ length: size }, (_, index) => ({ id: String(index + 1), name: `Person ${index + 1}` })))
      await seedRows(fixture.knex, fixture.api.resources.memos.vars.schemaInfo,
        Array.from({ length: size }, (_, index) => ({ id: String(index + 1), name: `Memo ${index + 1}`, aboutType: 'people', aboutId: index + 1 })))
      await analyzeSeededTables(fixture.knex)

      const reads = await readsOf(fixture.knex, 'cross_table_memos', async () => {
        const result = await fixture.api.resources.people.query({ queryParams: { filters: { memoName: 'Memo 3' } } })
        assert.deepEqual(result.data.map(row => row.id), ['3'])
      })
      const filtered = reads.filter(read => read.sql.includes('cross_table_people'))
      assert.ok(filtered.length > 0, 'the filter joins memos')
      if (!plansAtSize(fixture.knex, size)) return
      const plan = await planOf(fixture.knex, filtered[0])
      assert.match(plan, /idx_cross_table_memos_name/, `${filtered[0].sql}\n${plan}`)
    })
  }
})

describe('Table lookup indexes in generated migrations', () => {
  const tableIndexes = (tableName, schema, options) => {
    const migration = generateKnexMigration(tableName, schema, options)
    return [...migration.matchAll(/table\.(index|unique)\((\[[^\]]*\]), '([^']+)'/g)].map(([, kind, columns, name]) => ({ kind, columns: JSON.parse(columns.replace(/'/g, '"')), name }))
  }

  it('indexes indexed: true, belongsTo and references columns, and polymorphic (type, id) pairs', () => {
    const indexes = tableIndexes('posts', {
      structure: {
        title: { type: 'string', indexed: true },
        authorId: { type: 'id', belongsTo: 'authors', as: 'author' },
        editorId: { type: 'id', references: { table: 'people' } },
        subjectType: { type: 'string' },
        subjectId: { type: 'id' },
        body: { type: 'string' }
      },
      relationships: { subject: { belongsToPolymorphic: { types: ['a', 'b'], typeField: 'subjectType', idField: 'subjectId' } } }
    })
    assert.deepEqual(indexes.map(index => index.columns), [['author_id'], ['editor_id'], ['subject_type', 'subject_id'], ['title']])
    assert.deepEqual(indexes.map(index => index.name), ['idx_posts_author_id', 'idx_posts_editor_id', 'idx_posts_subject_type_subject_id', 'idx_posts_title'])
  })

  it('indexes the columns of a top-level foreign key', () => {
    const indexes = tableIndexes('lines', {
      structure: { orderId: { type: 'id' }, lineNo: { type: 'integer' } },
      foreignKeys: [{ columns: ['orderId', 'lineNo'], referencedTableName: 'order_lines_ref', referencedColumns: ['order_id', 'line_no'] }]
    })
    assert.deepEqual(indexes.map(index => index.columns), [['order_id', 'line_no']])
  })

  it('adds no second index where a declared one already leads with the column', () => {
    const indexes = tableIndexes('members', {
      structure: {
        groupId: { type: 'id', belongsTo: 'groups', unique: true },
        userId: { type: 'id', belongsTo: 'users' },
        code: { type: 'string', indexed: true, index: true }
      },
      indexes: [{ name: 'members_by_user', columns: ['userId', 'groupId'] }]
    })
    assert.deepEqual(indexes, [
      { kind: 'index', columns: ['code'], name: 'idx_members_code' },
      { kind: 'index', columns: ['user_id', 'group_id'], name: 'members_by_user' },
      { kind: 'unique', columns: ['group_id'], name: 'uq_members_group_id' }
    ])
  })

  it('leaves out index: false fields and columns no plain index can hold', () => {
    const indexes = tableIndexes('events', {
      structure: {
        ownerId: { type: 'id', belongsTo: 'owners', index: false },
        tags: { type: 'array', indexed: true },
        story: { type: 'string', maxLength: 5000, indexed: true }
      }
    })
    assert.deepEqual(indexes, [])
  })

  it('keeps a generated index name within the 63 characters PostgreSQL and MySQL hold', () => {
    const long = 'a_very_long_table_name_for_a_resource_that_has_links'
    const names = tableIndexes(long, {
      structure: { someRatherLongLinkType: { type: 'string' }, someRatherLongLinkId: { type: 'id' } },
      relationships: { link: { belongsToPolymorphic: { types: ['x'], typeField: 'someRatherLongLinkType', idField: 'someRatherLongLinkId' } } }
    }).map(index => index.name)
    assert.equal(names.length, 1)
    assert.ok(names[0].length <= 63, names[0])
    assert.notEqual(names[0], tableIndexes(`${long}_other`, {
      structure: { someRatherLongLinkType: { type: 'string' }, someRatherLongLinkId: { type: 'id' } },
      relationships: { link: { belongsToPolymorphic: { types: ['x'], typeField: 'someRatherLongLinkType', idField: 'someRatherLongLinkId' } } }
    })[0].name)
  })
})

describe('Table lookup indexes in migration diffs', storageMode.only('knex', 'diffs table storage DDL'), () => {
  let fixture
  before(async () => { fixture = await createConformanceFixture({ storage: 'knex' }) })
  after(async () => { await fixture?.close() })

  const schema = { structure: { userId: { type: 'id', belongsTo: 'users', as: 'user', nullable: true }, title: { type: 'string', nullable: true } } }
  const diff = async tableName => generateKnexMigrationDiff(
    tableName,
    await introspectKnexTableSnapshot(fixture.knex, { tableName, idColumn: 'id' }),
    schema,
    { dialect: fixture.knex.client.config.client }
  )

  it('adds the missing index to a table an earlier version created, as one additive step', async () => {
    await fixture.knex.schema.createTable('lookup_legacy_posts', table => {
      table.increments('id').primary()
      table.integer('user_id').unsigned().nullable()
      table.string('title').nullable()
    })
    const { plan, migration } = await diff('lookup_legacy_posts')
    assert.deepEqual(plan.addIndexes.map(index => [index.name, index.columns]), [['idx_lookup_legacy_posts_user_id', ['user_id']]])
    assert.deepEqual([plan.dropIndexes, plan.alterColumns, plan.addColumns], [[], [], []])
    assert.match(migration, /table\.index\(\['user_id'\], 'idx_lookup_legacy_posts_user_id'\)/)
  })

  it('adds none where a live index of another name already leads with the column, and drops nothing', async () => {
    await fixture.knex.schema.createTable('lookup_covered_posts', table => {
      table.increments('id').primary()
      table.integer('user_id').unsigned().nullable()
      table.string('title').nullable()
      table.index(['user_id', 'title'], 'posts_by_user_title')
    })
    const { plan } = await diff('lookup_covered_posts')
    assert.deepEqual([plan.addIndexes, plan.dropIndexes], [[], []])
  })

  it('adds none when its name is taken by a live index on other columns, and says so', async () => {
    await fixture.knex.schema.createTable('lookup_taken_posts', table => {
      table.increments('id').primary()
      table.integer('user_id').unsigned().nullable()
      table.string('title').nullable()
      table.index(['title'], 'idx_lookup_taken_posts_user_id')
    })
    const { plan } = await diff('lookup_taken_posts')
    assert.deepEqual([plan.addIndexes, plan.dropIndexes], [[], []])
    assert.ok(plan.warnings.some(warning => warning.includes("'idx_lookup_taken_posts_user_id'") && warning.includes('user_id')), plan.warnings.join('\n'))
  })

  it('reports no change for a table createKnexTable made from the same schema', async () => {
    const snapshot = await introspectKnexTableSnapshot(fixture.knex, { tableName: 'conformance_items', idColumn: 'id' })
    const items = fixture.api.resources.items.vars.schemaInfo
    const structure = Object.fromEntries(Object.entries(items.schemaStructure).filter(([, definition]) => !definition.virtual))
    const { plan } = generateKnexMigrationDiff('conformance_items', snapshot, { structure }, { dialect: fixture.knex.client.config.client })
    assert.deepEqual([plan.addIndexes, plan.dropIndexes], [[], []])
  })
})
