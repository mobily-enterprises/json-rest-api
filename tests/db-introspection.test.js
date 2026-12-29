import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import knexLib from 'knex'

import { currentKnexMysqlSchema, introspectKnexColumnConstraints, introspectKnexTableSnapshot, listKnexUniqueKeyColumns } from '../plugins/core/lib/dbIntrospection.js'
import { createKnexTable } from '../plugins/core/lib/dbTablesOperations.js'
import { createBasicApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'

// The SQLite snapshot cases introspect SQLite itself, so they open SQLite on purpose; the MySQL ones use a raw double (X7.22).

function createMysqlKnexRawDouble ({
  schemaName = 'appdb',
  version,
  tableCollation = 'utf8mb4_general_ci',
  columns = [],
  primaryKeyColumns = [],
  indexes = [],
  foreignKeys = [],
  checkConstraints = []
} = {}) {
  const knex = {
    client: {
      config: {
        client: 'mysql2'
      }
    },
    async raw (sql, bindings = []) {
      const normalizedSql = String(sql || '').toLowerCase()

      if (normalizedSql.includes('select database() as schemaname')) {
        return [[{ schemaName, version }], []]
      }
      if (normalizedSql.includes('from information_schema.tables')) {
        return [[{ tableCollation }], []]
      }
      if (normalizedSql.includes('from information_schema.columns')) {
        return [[...columns], []]
      }
      if (normalizedSql.includes('information_schema.check_constraints')) {
        return [[...checkConstraints], []]
      }
      if (normalizedSql.includes("t.constraint_type = 'primary key'")) {
        return [[...primaryKeyColumns], []]
      }
      if (normalizedSql.includes('from information_schema.statistics')) {
        return [[...indexes], []]
      }
      if (normalizedSql.includes('from information_schema.referential_constraints')) {
        return [[...foreignKeys], []]
      }

      throw new Error(`Unexpected SQL in test double: ${normalizedSql} with bindings ${JSON.stringify(bindings)}`)
    }
  }

  return knex
}

function makeSchemaInfo (tableName, idProperty = 'id') {
  return { tableName, idProperty }
}

function makeTableSchema (structure) {
  return { structure }
}

describe('dbIntrospection.introspectKnexTableSnapshot (sqlite)', () => {
  let db

  beforeEach(() => {
    db = knexLib({
      client: 'better-sqlite3',
      connection: {
        filename: ':memory:'
      },
      useNullAsDefault: true
    })
  })

  afterEach(async () => {
    await db.destroy()
  })

  it('maps SQLite table metadata to a normalized snapshot', async () => {
    await db.raw('PRAGMA foreign_keys = ON')
    await db.raw(`
      CREATE TABLE workspaces (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL
      )
    `)
    await db.raw(`
      CREATE TABLE contacts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id INTEGER,
        user_id INTEGER,
        first_name VARCHAR(160) NOT NULL,
        vip BOOLEAN NOT NULL DEFAULT 0,
        balance DECIMAL(10,2),
        updated_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP,
        settings_json TEXT,
        CONSTRAINT contacts_workspace_id_foreign FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON UPDATE CASCADE ON DELETE SET NULL,
        CONSTRAINT settings_json_check CHECK (settings_json IS NULL OR length(settings_json) > 0)
      )
    `)
    await db.raw('CREATE INDEX idx_contacts_first_name ON contacts(first_name)')
    await db.raw('CREATE UNIQUE INDEX uq_contacts_vip ON contacts(vip)')

    const snapshot = await introspectKnexTableSnapshot(db, {
      tableName: 'contacts',
      idColumn: 'id'
    })

    assert.equal(snapshot.dialect, 'sqlite')
    assert.equal(snapshot.schemaName, 'main')
    assert.equal(snapshot.tableName, 'contacts')
    assert.equal(snapshot.idColumn, 'id')
    assert.deepEqual(snapshot.primaryKeyColumns, ['id'])
    assert.equal(snapshot.hasWorkspaceIdColumn, true)
    assert.equal(snapshot.hasUserIdColumn, true)

    const idColumn = snapshot.columns.find((column) => column.name === 'id')
    assert.ok(idColumn)
    assert.equal(idColumn.typeKind, 'integer')
    assert.equal(idColumn.autoIncrement, true)

    const firstName = snapshot.columns.find((column) => column.name === 'first_name')
    assert.ok(firstName)
    assert.equal(firstName.key, 'firstName')
    assert.equal(firstName.typeKind, 'string')
    assert.equal(firstName.maxLength, 160)

    const vip = snapshot.columns.find((column) => column.name === 'vip')
    assert.ok(vip)
    assert.equal(vip.typeKind, 'boolean')
    assert.equal(vip.defaultValue, '0')

    const balance = snapshot.columns.find((column) => column.name === 'balance')
    assert.ok(balance)
    assert.equal(balance.numericPrecision, 10)
    assert.equal(balance.numericScale, 2)

    const updatedAt = snapshot.columns.find((column) => column.name === 'updated_at')
    assert.ok(updatedAt)
    assert.equal(updatedAt.datetimePrecision, 3)

    assert.deepEqual(snapshot.indexes, [
      {
        name: 'idx_contacts_first_name',
        unique: false,
        indexType: '',
        columns: ['first_name']
      },
      {
        name: 'uq_contacts_vip',
        unique: true,
        indexType: '',
        columns: ['vip']
      }
    ])

    assert.deepEqual(snapshot.foreignKeys, [
      {
        name: 'contacts_workspace_id_foreign',
        referencedTableName: 'workspaces',
        updateRule: 'CASCADE',
        deleteRule: 'SET NULL',
        columns: [
          {
            name: 'workspace_id',
            referencedName: 'id'
          }
        ]
      }
    ])

    assert.deepEqual(snapshot.checkConstraints, [
      {
        name: 'settings_json_check',
        clause: 'settings_json IS NULL OR length(settings_json) > 0'
      }
    ])
  })

  it('introspects storage-mapped columns created through table helpers', async () => {
    const schema = makeTableSchema({
      displayName: { type: 'string', required: true, storage: { column: 'display_name' } },
      lastSeenAt: { type: 'dateTime', storage: { column: 'last_seen_at' } }
    })

    await createKnexTable(db, makeSchemaInfo('profiles'), schema)

    const snapshot = await introspectKnexTableSnapshot(db, {
      tableName: 'profiles',
      idColumn: 'id'
    })

    assert.ok(snapshot.columns.some((column) => column.name === 'display_name'))
    assert.ok(snapshot.columns.some((column) => column.name === 'last_seen_at'))
    assert.equal(snapshot.columns.some((column) => column.name === 'displayName'), false)
    assert.equal(snapshot.columns.some((column) => column.name === 'lastSeenAt'), false)
    assert.deepEqual(snapshot.columns.map((column) => column.name).sort(), ['display_name', 'id', 'last_seen_at'])

    const displayNameColumn = snapshot.columns.find((column) => column.name === 'display_name')
    assert.ok(displayNameColumn)
    assert.equal(displayNameColumn.key, 'displayName')
    assert.equal(displayNameColumn.typeKind, 'string')

    const lastSeenAtColumn = snapshot.columns.find((column) => column.name === 'last_seen_at')
    assert.ok(lastSeenAtColumn)
    assert.equal(lastSeenAtColumn.key, 'lastSeenAt')
    assert.equal(lastSeenAtColumn.typeKind, 'datetime')
  })

  it('supports custom mapped id columns when the physical table uses that id column', async () => {
    await db.raw(`
      CREATE TABLE books (
        book_id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL
      )
    `)

    const snapshot = await introspectKnexTableSnapshot(db, {
      tableName: 'books',
      idColumn: 'book_id'
    })

    assert.equal(snapshot.idColumn, 'book_id')
    assert.deepEqual(snapshot.primaryKeyColumns, ['book_id'])
    assert.ok(snapshot.columns.some((column) => column.name === 'book_id'))
    assert.equal(snapshot.columns.some((column) => column.name === 'id'), false)

    const bookIdColumn = snapshot.columns.find((column) => column.name === 'book_id')
    assert.ok(bookIdColumn)
    assert.equal(bookIdColumn.typeKind, 'integer')
    assert.equal(bookIdColumn.autoIncrement, true)
    assert.equal(bookIdColumn.nullable, false)
  })

  it('captures multiple SQLite check constraints across inline and table-level definitions', async () => {
    await db.raw(`
      CREATE TABLE quality_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rating INTEGER CHECK (rating >= 1 AND rating <= 5),
        status TEXT CHECK (status IN ('active', 'inactive')),
        score INTEGER,
        CONSTRAINT score_non_negative CHECK (score >= 0)
      )
    `)

    const snapshot = await introspectKnexTableSnapshot(db, {
      tableName: 'quality_checks',
      idColumn: 'id'
    })

    assert.equal(snapshot.checkConstraints.length, 3)
    assert.ok(snapshot.checkConstraints.some((constraint) => (
      constraint.clause === 'rating >= 1 AND rating <= 5'
    )))
    assert.ok(snapshot.checkConstraints.some((constraint) => (
      constraint.clause === "status IN ('active', 'inactive')"
    )))
    assert.ok(snapshot.checkConstraints.some((constraint) => (
      constraint.name === 'score_non_negative' &&
      constraint.clause === 'score >= 0'
    )))
  })

  it('reads no SQLite check constraint from identifiers that contain "check"', async () => {
    await db.raw('CREATE TABLE checklists (id INTEGER PRIMARY KEY AUTOINCREMENT)')
    // The column and table-level foreign key are spelled as Knex writes them.
    await db.raw(`
      CREATE TABLE checked_items (
        \`id\` integer not null primary key autoincrement,
        \`checksum\` varchar(255),
        \`checklist_id\` integer,
        \`note\` varchar(255) CHECK (length(note) <= 40),
        foreign key(\`checklist_id\`) references \`checklists\`(\`id\`)
      )
    `)

    const snapshot = await introspectKnexTableSnapshot(db, { tableName: 'checked_items', idColumn: 'id' })

    assert.deepEqual(snapshot.checkConstraints.map(({ clause }) => clause), ['length(note) <= 40'])
    assert.equal(snapshot.foreignKeys.length, 1)
  })

  it('preserves ordered composite indexes from SQLite metadata', async () => {
    await db.raw(`
      CREATE TABLE memberships (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL
      )
    `)
    await db.raw('CREATE UNIQUE INDEX uq_memberships_workspace_user ON memberships(workspace_id, user_id)')

    const snapshot = await introspectKnexTableSnapshot(db, {
      tableName: 'memberships',
      idColumn: 'id'
    })

    assert.deepEqual(snapshot.indexes, [
      {
        name: 'uq_memberships_workspace_user',
        unique: true,
        indexType: '',
        columns: ['workspace_id', 'user_id']
      }
    ])
  })

  for (const indexSql of [
    'CREATE UNIQUE INDEX guarded_email ON contacts(email) WHERE parent_id IS NOT NULL',
    'CREATE INDEX guarded_email ON contacts(lower(email))',
    'CREATE INDEX guarded_email ON contacts(email DESC)',
    'CREATE INDEX guarded_email ON contacts(email COLLATE NOCASE)'
  ]) {
    it(`rejects an unrepresentable SQLite index: ${indexSql}`, async () => {
      await db.raw('CREATE TABLE contacts (id INTEGER PRIMARY KEY, email VARCHAR(255), parent_id INTEGER)')
      await db.raw(indexSql)
      await assert.rejects(introspectKnexTableSnapshot(db, { tableName: 'contacts' }), /Index 'guarded_email'.*simple column-index snapshot/)
      const columns = await introspectKnexColumnConstraints(db, 'contacts')
      assert.deepEqual(columns.columns.map(column => column.name), ['id', 'email', 'parent_id'])
    })
  }

  for (const storage of ['VIRTUAL', 'STORED']) {
    it(`rejects a SQLite ${storage} generated column from the full snapshot`, async () => {
      await db.raw(`CREATE TABLE contacts (id INTEGER PRIMARY KEY, email VARCHAR(255), folded_email TEXT GENERATED ALWAYS AS (lower(email)) ${storage})`)
      await assert.rejects(introspectKnexTableSnapshot(db, { tableName: 'contacts' }), /Column 'folded_email'.*generated.*snapshot/)
      const columns = await introspectKnexColumnConstraints(db, 'contacts')
      assert.deepEqual(columns.columns.map(column => column.name), ['id', 'email'])
    })
  }

  it('throws for empty, invalid, missing, and unsupported introspection inputs', async () => {
    await assert.rejects(
      () => introspectKnexTableSnapshot(db, { tableName: '' }),
      /requires tableName/
    )

    await assert.rejects(
      () => introspectKnexTableSnapshot(db, { tableName: 'users;drop_table' }),
      /Invalid table name/
    )

    await assert.rejects(
      () => introspectKnexTableSnapshot(db, { tableName: 'missing_table', idColumn: 'id' }),
      { message: 'Table "missing_table" does not exist; create it with createKnexTable() or the migration generateKnexMigration() writes.' }
    )
    await assert.rejects(
      () => introspectKnexColumnConstraints(db, 'missing_table'),
      { message: 'Table "missing_table" does not exist; create it with createKnexTable() or the migration generateKnexMigration() writes.' }
    )
    await assert.rejects(
      () => introspectKnexTableSnapshot(db, { tableName: 'app.missing_table', idColumn: 'id' }),
      { message: 'Table snapshots read the current schema only, and "app.missing_table" names a schema; generateKnexMigrationDiff cannot diff it, so change this table with a hand-written migration.' }
    )

    const unsupportedKnex = {
      client: {
        config: {
          client: 'mssql'
        }
      },
      async raw () {
        return []
      }
    }

    await assert.rejects(
      () => introspectKnexTableSnapshot(unsupportedKnex, { tableName: 'users', idColumn: 'id' }),
      /Unsupported knex client/
    )

    await db.raw('CREATE TABLE untyped (id INTEGER PRIMARY KEY, x)')
    await assert.rejects(introspectKnexTableSnapshot(db, { tableName: 'untyped', idColumn: 'id' }), { message: 'Column "x" of table "untyped" has the type "", which a table snapshot cannot represent; change this table with a hand-written migration.' })
    for (const knex of [undefined, {}]) {
      await assert.rejects(introspectKnexTableSnapshot(knex, { tableName: 'users' }), { name: 'TypeError', message: 'introspectKnexTableSnapshot requires knex with raw().' })
    }
    const unqueried = client => ({ client: { config: { client } }, async raw () { throw new Error('No query expected') } })
    await assert.rejects(introspectKnexColumnConstraints(db, ' '), { name: 'TypeError', message: 'Column introspection requires tableName.' })
    for (const tableName of ['a.b.c', '.users']) {
      await assert.rejects(introspectKnexColumnConstraints(unqueried('pg'), tableName), { message: 'Expected a table name or schema.table for column introspection.' })
    }
    await assert.rejects(introspectKnexColumnConstraints(unqueried('mysql2'), 'users'), { message: 'Column check introspection is not required for native MySQL enum alterations.' })
  })
})

describe('dbIntrospection.introspectKnexTableSnapshot (mysql raw double)', () => {
  it('maps MySQL table metadata to a normalized snapshot', async () => {
    const knex = createMysqlKnexRawDouble({
      columns: [
        {
          columnName: 'id',
          dataType: 'int',
          columnType: 'int unsigned',
          isNullable: 'NO',
          columnDefault: null,
          extra: 'auto_increment',
          numericPrecision: 10,
          numericScale: 0,
          datetimePrecision: null,
          ordinalPosition: 1
        },
        {
          columnName: 'workspace_id',
          dataType: 'int',
          columnType: 'int unsigned',
          isNullable: 'YES',
          // MySQL reports no default as SQL NULL; MariaDB writes the word NULL.
          columnDefault: null,
          extra: '',
          numericPrecision: 10,
          numericScale: 0,
          datetimePrecision: null,
          ordinalPosition: 2
        },
        {
          columnName: 'contact_tier',
          dataType: 'enum',
          columnType: "enum('VIP','New')",
          isNullable: 'NO',
          columnDefault: 'VIP',
          extra: '',
          characterSetName: 'utf8mb4',
          collationName: 'utf8mb4_general_ci',
          ordinalPosition: 3
        },
        {
          columnName: 'contact_flags',
          dataType: 'set',
          columnType: "set('featured','archived')",
          isNullable: 'YES',
          columnDefault: null,
          extra: '',
          characterSetName: 'utf8mb4',
          collationName: 'utf8mb4_general_ci',
          ordinalPosition: 4
        },
        {
          columnName: 'balance',
          dataType: 'decimal',
          columnType: 'decimal(10,2)',
          isNullable: 'YES',
          columnDefault: null,
          extra: '',
          numericPrecision: 10,
          numericScale: 2,
          datetimePrecision: null,
          ordinalPosition: 5
        },
        {
          columnName: 'updated_at',
          dataType: 'datetime',
          columnType: 'datetime(3)',
          isNullable: 'NO',
          columnDefault: 'CURRENT_TIMESTAMP',
          extra: '',
          numericPrecision: null,
          numericScale: null,
          datetimePrecision: 3,
          ordinalPosition: 6
        },
        {
          columnName: 'settings',
          dataType: 'json',
          columnType: 'json',
          isNullable: 'YES',
          // MySQL 8 escapes a generated JSON default expression once more.
          columnDefault: "_utf8mb4\\'{\\\"a\\\":1}\\'",
          extra: 'DEFAULT_GENERATED',
          ordinalPosition: 7
        }
      ],
      primaryKeyColumns: [{ columnName: 'id' }],
      indexes: [
        {
          indexName: 'idx_contacts_balance',
          nonUnique: 1,
          indexType: 'BTREE',
          columnName: 'balance',
          seqInIndex: 1
        }
      ],
      foreignKeys: [
        {
          constraintName: 'contacts_workspace_id_foreign',
          columnName: 'workspace_id',
          referencedTableName: 'workspaces',
          referencedColumnName: 'id',
          ordinalPosition: 1,
          updateRule: 'CASCADE',
          deleteRule: 'SET NULL'
        }
      ],
      checkConstraints: [
        {
          constraintName: 'contacts_balance_check',
          checkClause: '(`balance` >= 0)'
        }
      ]
    })

    const snapshot = await introspectKnexTableSnapshot(knex, {
      tableName: 'contacts',
      idColumn: 'id'
    })

    assert.equal(snapshot.dialect, 'mysql2')
    assert.equal(snapshot.tableName, 'contacts')
    assert.equal(snapshot.tableCollation, 'utf8mb4_general_ci')

    const contactTier = snapshot.columns.find((column) => column.name === 'contact_tier')
    assert.ok(contactTier)
    assert.deepEqual(contactTier.enumValues, ['VIP', 'New'])

    const contactFlags = snapshot.columns.find((column) => column.name === 'contact_flags')
    assert.ok(contactFlags)
    assert.deepEqual(contactFlags.setValues, ['featured', 'archived'])

    const balance = snapshot.columns.find((column) => column.name === 'balance')
    assert.ok(balance)
    assert.equal(balance.numericPrecision, 10)
    assert.equal(balance.numericScale, 2)

    const workspaceId = snapshot.columns.find((column) => column.name === 'workspace_id')
    assert.equal(workspaceId.hasDefault, false)
    assert.equal(workspaceId.defaultValue, null)
    assert.equal(snapshot.columns.find((column) => column.name === 'settings').defaultValue, '{"a":1}')

    const updatedAt = snapshot.columns.find((column) => column.name === 'updated_at')
    assert.ok(updatedAt)
    assert.equal(updatedAt.datetimePrecision, 3)

    assert.deepEqual(snapshot.indexes, [
      {
        name: 'idx_contacts_balance',
        unique: false,
        indexType: 'BTREE',
        columns: ['balance']
      }
    ])

    assert.deepEqual(snapshot.foreignKeys, [
      {
        name: 'contacts_workspace_id_foreign',
        referencedTableName: 'workspaces',
        updateRule: 'CASCADE',
        deleteRule: 'SET NULL',
        columns: [
          {
            name: 'workspace_id',
            referencedName: 'id'
          }
        ]
      }
    ])

    assert.deepEqual(snapshot.checkConstraints, [
      {
        name: 'contacts_balance_check',
        clause: '(`balance` >= 0)'
      }
    ])
  })

  it('reads MariaDB defaults as SQL and its checked LONGTEXT as JSON', async () => {
    const column = (columnName, dataType, columnDefault, ordinalPosition) => ({
      columnName, dataType, columnType: dataType, isNullable: columnName === 'id' ? 'NO' : 'YES', columnDefault, extra: columnName === 'id' ? 'auto_increment' : '', ordinalPosition
    })
    const knex = createMysqlKnexRawDouble({
      version: '10.11.6-MariaDB',
      columns: [
        column('id', 'int', null, 1),
        column('workspace_id', 'int', 'NULL', 2),
        column('tier', 'varchar', "'VIP''s'", 3),
        column('created_at', 'datetime', 'current_timestamp()', 4),
        column('payload', 'longtext', 'NULL', 5)
      ],
      primaryKeyColumns: [{ columnName: 'id' }],
      checkConstraints: [
        { constraintName: 'payload', checkClause: 'json_valid(`payload`)' },
        { constraintName: 'contacts_tier_check', checkClause: "`tier` <> ''" }
      ]
    })
    const snapshot = await introspectKnexTableSnapshot(knex, { tableName: 'contacts', idColumn: 'id' })
    const byName = Object.fromEntries(snapshot.columns.map(entry => [entry.name, entry]))
    assert.deepEqual([byName.workspace_id.defaultValue, byName.workspace_id.hasDefault], [null, false])
    assert.equal(byName.tier.defaultValue, "VIP's")
    assert.equal(byName.created_at.defaultValue, 'current_timestamp()')
    assert.deepEqual([byName.payload.dataType, byName.payload.typeKind], ['json', 'json'])
    assert.deepEqual(snapshot.checkConstraints, [{ name: 'contacts_tier_check', clause: "`tier` <> ''" }])
  })
})

describe('RestApiKnexPlugin introspection scope method', storageMode.only('knex', 'the table snapshot needs table storage'), () => {
  let db
  let api

  before(async () => {
    db = knexLib({
      client: 'better-sqlite3',
      connection: {
        filename: ':memory:'
      },
      useNullAsDefault: true
    })

    api = await createBasicApi(db, {
      tablePrefix: 'introspect'
    })
  })

  after(async () => {
    await db.destroy()
  })

  it('exposes a table snapshot scope method for table-backed resources', async () => {
    const snapshot = await api.resources.countries.introspectKnexTableSnapshot()

    assert.equal(snapshot.tableName, 'introspect_countries')
    assert.deepEqual(snapshot.primaryKeyColumns, ['id'])
    assert.ok(snapshot.columns.some((column) => column.name === 'name'))
    assert.ok(snapshot.columns.some((column) => column.name === 'code'))
    assert.ok(snapshot.indexes.some((index) => index.unique && index.columns.includes('code')))
    assert.deepEqual(snapshot.columns.map((column) => column.name).sort(), ['code', 'id', 'name'])
  })
})

describe('dbIntrospection unique keys and the MySQL schema cache', () => {
  it('leaves partial and expression unique indexes out of the keys that guarantee uniqueness', async () => {
    const db = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
    try {
      await db.raw('CREATE TABLE flags (id INTEGER PRIMARY KEY, name TEXT, color TEXT, code TEXT)')
      await db.raw('CREATE UNIQUE INDEX flags_name_colored ON flags(name) WHERE color IS NOT NULL')
      await db.raw('CREATE UNIQUE INDEX flags_name_lower ON flags(lower(name))')
      await db.raw('CREATE UNIQUE INDEX flags_code ON flags(code, color)')
      assert.deepEqual(await listKnexUniqueKeyColumns(db, 'flags'), [['code', 'color'], ['id']])
    } finally { await db.destroy() }
  })

  it('leaves MySQL functional key parts out of the unique keys', async () => {
    const knex = {
      client: { config: { client: 'mysql2' } },
      async raw () {
        return [[
          { indexName: 'PRIMARY', columnName: 'id', position: 1 },
          { indexName: 'flags_lower', columnName: null, position: 1 },
          { indexName: 'flags_code', columnName: 'code', position: 1 },
          { indexName: 'flags_code', columnName: 'color', position: 2 }
        ], []]
      }
    }
    assert.deepEqual(await listKnexUniqueKeyColumns(knex, 'flags'), [['id'], ['code', 'color']])
  })

  it('reads the MySQL schema once for a connection that names its database, every time otherwise', async () => {
    const counting = connectionSettings => {
      const knex = { calls: 0, client: { config: { client: 'mysql2' }, connectionSettings }, async raw () { knex.calls++; return [[{ name: 'appdb' }], []] } }
      return knex
    }
    const named = counting({ database: 'appdb' })
    assert.deepEqual([await currentKnexMysqlSchema(named), await currentKnexMysqlSchema(named)], ['appdb', 'appdb'])
    assert.equal(named.calls, 1)
    const unnamed = counting({})
    await currentKnexMysqlSchema(unnamed)
    await currentKnexMysqlSchema(unnamed)
    assert.equal(unnamed.calls, 2)
  })
})
