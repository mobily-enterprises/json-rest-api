import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import knexLib from 'knex'
import { createMigrationScopeApi, createRegularSchemaApi } from './fixtures/api-configs.js'
import {
  createKnexTable,
  addKnexFields,
  alterKnexFields,
  generateKnexMigration,
  generateKnexMigrationDiff
} from '../plugins/core/lib/dbTablesOperations.js'
import { introspectKnexTableSnapshot } from '../plugins/core/lib/dbIntrospection.js'

function makeSchemaInfo (tableName, idProperty = 'id') {
  return { tableName, idProperty }
}

function makeTableSchema (structure, metadata = {}) {
  return { structure, ...metadata }
}

let db

// Each test gets an in-memory SQLite database of its own: the tables it creates are its subject.
function freshDatabasePerTest () {
  beforeEach(() => {
    db = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
  })
  afterEach(async () => {
    await db.destroy()
  })
}

describe('dbTablesOperations.createKnexTable', () => {
  freshDatabasePerTest()

  it('creates a simple table with string fields', async () => {
    const schema = makeTableSchema({
      name: { type: 'string', required: true, maxLength: 100 },
      email: { type: 'string', unique: true },
      bio: { type: 'string', nullable: true }
    })

    await createKnexTable(db, makeSchemaInfo('users'), schema)

    const exists = await db.schema.hasTable('users')
    assert.equal(exists, true)

    const info = await db('users').columnInfo()
    assert.ok(info.id)
    assert.ok(info.name)
    assert.ok(info.email)
    assert.ok(info.bio)
    assert.deepEqual([info.name.nullable, info.name.maxLength], [false, '100'], 'required with its declared length')
    assert.equal(info.bio.nullable, true)

    await db('users').insert({
      name: 'Test User',
      email: 'test@example.com',
      bio: null
    })

    const users = await db('users').select()
    assert.equal(users.length, 1)
    assert.equal(users[0].name, 'Test User')
  })

  it('handles number fields with precision and defaults', async () => {
    const schema = makeTableSchema({
      price: { type: 'number', precision: 10, scale: 2 },
      quantity: { type: 'number', defaultTo: 0 },
      rating: { type: 'number', nullable: true }
    })

    await createKnexTable(db, makeSchemaInfo('products'), schema)

    await db('products').insert({
      price: 99.99,
      rating: 4.5
    })

    const products = await db('products').select()
    assert.equal(products[0].price, 99.99)
    assert.equal(products[0].quantity, 0)
    assert.equal(products[0].rating, 4.5)
  })

  it('adds timestamps when requested', async () => {
    const schema = makeTableSchema({
      title: { type: 'string' }
    })

    await createKnexTable(db, makeSchemaInfo('posts'), schema, {
      timestamps: true
    })

    const info = await db('posts').columnInfo()
    assert.ok(info.created_at)
    assert.ok(info.updated_at)
    assert.deepEqual([info.created_at.type, info.updated_at.type], ['datetime', 'datetime'])
  })

  it('handles foreign key references', async () => {
    await db.raw('PRAGMA foreign_keys = ON')
    const userSchema = makeTableSchema({
      username: { type: 'string', unique: true }
    })
    await createKnexTable(db, makeSchemaInfo('users'), userSchema)

    const postSchema = makeTableSchema({
      title: { type: 'string', required: true },
      userId: {
        type: 'id',
        required: true,
        references: { table: 'users', onDelete: 'CASCADE' }
      }
    })
    await createKnexTable(db, makeSchemaInfo('posts'), postSchema)

    await db('users').insert({ username: 'testuser' })
    const user = await db('users').where('username', 'testuser').first()
    await db('posts').insert({ title: 'Test Post', user_id: user.id })

    const posts = await db('posts')
      .join('users', 'posts.user_id', 'users.id')
      .select('posts.title', 'users.username')

    assert.equal(posts.length, 1)
    assert.equal(posts[0].title, 'Test Post')
    assert.equal(posts[0].username, 'testuser')

    // The field's `references` is a real constraint: it refuses an orphan and cascades a delete.
    const snapshot = await introspectKnexTableSnapshot(db, { tableName: 'posts', idColumn: 'id' })
    assert.deepEqual(
      snapshot.foreignKeys.map(foreignKey => [foreignKey.referencedTableName, foreignKey.deleteRule, foreignKey.columns.map(entry => [entry.name, entry.referencedName])]),
      [['users', 'CASCADE', [['user_id', 'id']]]]
    )
    await assert.rejects(db('posts').insert({ title: 'Orphan', user_id: 999 }), /FOREIGN KEY constraint failed/)
    await db('users').where('id', user.id).delete()
    assert.deepEqual(await db('posts').select('title'), [])
  })

  it('refuses a foreign key with an unknown rule or no referenced table before any SQL, on every path', async () => {
    const rules = 'use one of CASCADE, RESTRICT, SET NULL, SET DEFAULT, NO ACTION.'
    const cases = [
      [makeTableSchema({ ownerId: { type: 'id', references: { table: 'users', onDelete: 'cascde' } } }),
        `Foreign key 'items_owner_id_foreign' on table 'items' has the unknown onDelete rule 'CASCDE'; ${rules}`],
      [makeTableSchema({ ownerId: { type: 'id' } }, { foreignKeys: [{ columns: ['ownerId'], referencedTableName: 'users', onUpdate: 'nothing' }] }),
        `Foreign key 'items_owner_id_foreign' on table 'items' has the unknown onUpdate rule 'NOTHING'; ${rules}`],
      [makeTableSchema({ ownerId: { type: 'id', references: { column: 'id' } } }),
        "Field 'ownerId' on table 'items' declares references without a table; use references: { table: 'users', column: 'id' }."],
      [makeTableSchema({ ownerId: { type: 'id', references: 'users' } }),
        "Field 'ownerId' on table 'items' declares references without a table; use references: { table: 'users', column: 'id' }."]
    ]
    for (const [schema, message] of cases) {
      assert.throws(() => generateKnexMigration('items', schema), { message })
      await assert.rejects(createKnexTable(db, makeSchemaInfo('items'), schema), { message })
      assert.equal(await db.schema.hasTable('items'), false)
    }
  })

  it('refuses table metadata that is not a list, and precision or scale alone, instead of building without them', async () => {
    const cases = [
      [makeTableSchema({ code: { type: 'string' } }, { indexes: { columns: ['code'], unique: true } }),
        "indexes for table 'items' must be an array of { columns, unique?, name?, indexType? }."],
      [makeTableSchema({ ownerId: { type: 'id' } }, { foreignKeys: { columns: ['ownerId'], referencedTableName: 'users' } }),
        "foreignKeys for table 'items' must be an array of { columns, referencedTableName, referencedColumns?, name?, onDelete?, onUpdate? }."],
      [makeTableSchema({ code: { type: 'string' } }, { checkConstraints: { clause: "code <> ''" } }),
        "checkConstraints for table 'items' must be an array of { clause, name? }."],
      [makeTableSchema({ price: { type: 'number', precision: 10 } }),
        "Field 'price' declares precision without scale; declare both for a decimal column, or neither for a double."],
      [makeTableSchema({ price: { type: 'number', scale: 2 } }),
        "Field 'price' declares scale without precision; declare both for a decimal column, or neither for a double."]
    ]
    for (const [schema, message] of cases) {
      assert.throws(() => generateKnexMigration('items', schema), { message })
      assert.throws(() => generateKnexMigrationDiff('items', { columns: [] }, schema), { message })
      await assert.rejects(createKnexTable(db, makeSchemaInfo('items'), schema), { message })
      assert.equal(await db.schema.hasTable('items'), false)
    }
  })

  it('respects a primary key defined in the schema', async () => {
    const schema = makeTableSchema({
      isbn: { type: 'string', primary: true, maxLength: 13 },
      title: { type: 'string', required: true }
    })

    await createKnexTable(db, makeSchemaInfo('books'), schema, {
      autoIncrement: false
    })

    const info = await db('books').columnInfo()
    assert.ok(!info.id)
    assert.ok(info.isbn)

    await db('books').insert({
      isbn: '9781234567890',
      title: 'Test Book'
    })

    const books = await db('books').select()
    assert.equal(books[0].isbn, '9781234567890')
  })

  it('enforces unique constraints', async () => {
    const schema = makeTableSchema({
      email: { type: 'string', unique: true },
      username: { type: 'string', unique: true }
    })

    await createKnexTable(db, makeSchemaInfo('accounts'), schema)

    await db('accounts').insert({
      email: 'test@example.com',
      username: 'testuser'
    })

    await assert.rejects(async () => {
      await db('accounts').insert({
        email: 'test@example.com',
        username: 'otheruser'
      })
    }, { code: 'SQLITE_CONSTRAINT_UNIQUE', message: /UNIQUE constraint failed: accounts\.email/ })
    await assert.rejects(db('accounts').insert({ email: 'other@example.com', username: 'testuser' }),
      { code: 'SQLITE_CONSTRAINT_UNIQUE', message: /UNIQUE constraint failed: accounts\.username/ })
  })

  it('defaults storage columns to snake_case and keeps per-field overrides', async () => {
    const schema = makeTableSchema({
      displayName: { type: 'string', required: true },
      lastSeenAt: { type: 'dateTime', temporalPrecision: 3, defaultTo: () => new Date().toISOString() },
      observedAtMs: { type: 'epochMilliseconds' },
      observedAtSeconds: { type: 'epochSeconds' },
      externalRef: { type: 'string', storage: { column: 'legacy_ref' } }
    })

    await createKnexTable(db, makeSchemaInfo('mapped_profiles'), schema)

    const info = await db('mapped_profiles').columnInfo()
    assert.ok(info.id)
    assert.ok(info.display_name)
    assert.ok(info.last_seen_at)
    assert.equal(info.last_seen_at.defaultValue, null)
    assert.ok(info.observed_at_ms)
    assert.ok(info.observed_at_seconds)
    assert.ok(info.legacy_ref)
    assert.equal(info.displayName, undefined)
    assert.equal(info.external_ref, undefined)
  })

  it('supports logical id fields mapped to custom storage columns', async () => {
    const schema = makeTableSchema({
      id: { type: 'id', primary: true, storage: { column: 'book_id' } },
      title: { type: 'string', required: true }
    })

    await createKnexTable(db, makeSchemaInfo('books', 'book_id'), schema)

    const info = await db('books').columnInfo()
    assert.ok(info.book_id)
    assert.equal(info.id, undefined)

    await db('books').insert({
      book_id: 101,
      title: 'Mapped ID Book'
    })

    const books = await db('books').select()
    assert.equal(books.length, 1)
    assert.equal(books[0].book_id, 101)
  })

  it('supports named composite indexes, foreign keys, checks, and enum columns', async () => {
    await db.raw('PRAGMA foreign_keys = ON')
    await db.raw(`
      CREATE TABLE workspace_users (
        workspace_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, user_id)
      )
    `)

    const schema = makeTableSchema({
      workspaceId: { type: 'id', required: true },
      userId: { type: 'id', required: true },
      role: { type: 'string', enum: ['owner', 'member'], required: true, defaultTo: 'member' },
      noteCount: { type: 'number', defaultTo: 0 }
    }, {
      indexes: [
        {
          name: 'uq_memberships_workspace_user',
          unique: true,
          columns: ['workspaceId', 'userId']
        }
      ],
      foreignKeys: [
        {
          name: 'fk_memberships_workspace_user',
          columns: ['workspaceId', 'userId'],
          referencedTableName: 'workspace_users',
          referencedColumns: ['workspace_id', 'user_id'],
          deleteRule: 'CASCADE',
          updateRule: 'RESTRICT'
        }
      ],
      checkConstraints: [
        {
          name: 'chk_memberships_note_count_non_negative',
          clause: 'note_count >= 0'
        }
      ]
    })

    await createKnexTable(db, makeSchemaInfo('memberships'), schema)

    const snapshot = await introspectKnexTableSnapshot(db, {
      tableName: 'memberships',
      idColumn: 'id'
    })

    const membershipIndex = snapshot.indexes.find((index) => index.name === 'uq_memberships_workspace_user')
    assert.ok(membershipIndex)
    assert.equal(membershipIndex.unique, true)
    assert.deepEqual(membershipIndex.columns, ['workspace_id', 'user_id'])

    const membershipForeignKey = snapshot.foreignKeys.find((foreignKey) => foreignKey.name === 'fk_memberships_workspace_user')
    assert.ok(membershipForeignKey)
    assert.equal(membershipForeignKey.referencedTableName, 'workspace_users')
    assert.equal(membershipForeignKey.deleteRule, 'CASCADE')
    assert.equal(membershipForeignKey.updateRule, 'RESTRICT')
    assert.deepEqual(
      membershipForeignKey.columns.map((entry) => [entry.name, entry.referencedName]),
      [['workspace_id', 'workspace_id'], ['user_id', 'user_id']]
    )

    const membershipCheck = snapshot.checkConstraints.find((constraint) => constraint.name === 'chk_memberships_note_count_non_negative')
    assert.ok(membershipCheck)
    assert.equal(membershipCheck.clause, 'note_count >= 0')

    const roleColumn = snapshot.columns.find((column) => column.name === 'role')
    assert.ok(roleColumn)
    assert.deepEqual(roleColumn.enumValues, ['owner', 'member'])
  })
})

describe('dbTablesOperations.generateKnexMigration', () => {
  freshDatabasePerTest()

  it('generates executable migrations', async () => {
    const schema = makeTableSchema({
      name: { type: 'string', required: true },
      age: { type: 'number', min: 0 },
      email: { type: 'string', unique: true }
    })

    const migration = generateKnexMigration('users', schema)
    const migrationModule = {}
    const migrationCode = migration
      .replace(/exports\.up/g, 'migrationModule.up')
      .replace(/exports\.down/g, 'migrationModule.down')

    // eslint-disable-next-line no-new-func -- Execute generated migration code against the real test database.
    new Function('migrationModule', migrationCode)(migrationModule)

    await migrationModule.up(db)

    const exists = await db.schema.hasTable('users')
    assert.equal(exists, true)

    await db('users').insert({
      name: 'Test User',
      age: 25,
      email: 'test@example.com'
    })

    await migrationModule.down(db)

    const existsAfter = await db.schema.hasTable('users')
    assert.equal(existsAfter, false)
  })

  it('creates integer columns through both direct setup and executable migration', async () => {
    const schema = makeTableSchema({
      signedKey: { type: 'integer', required: true, storage: { column: 'signed_key' } },
      unsignedKey: { type: 'integer', unsigned: true, required: true }
    })
    await createKnexTable(db, makeSchemaInfo('direct_integers'), schema)
    const migrationModule = {}
    const code = generateKnexMigration('migrated_integers', schema)
      .replace(/exports\.up/g, 'migrationModule.up').replace(/exports\.down/g, 'migrationModule.down')
    // eslint-disable-next-line no-new-func -- Exercise the generated migration against SQLite.
    new Function('migrationModule', code)(migrationModule)
    await migrationModule.up(db)
    for (const table of ['direct_integers', 'migrated_integers']) {
      const columns = await db(table).columnInfo()
      assert.equal(columns.signed_key.type, 'integer')
      assert.equal(columns.unsigned_key.type, 'integer')
      await db(table).insert({ signed_key: -7, unsigned_key: 0 })
      const stored = await db(table).first()
      assert.equal(stored.signed_key, -7)
      assert.equal(stored.unsigned_key, 0)
      const snapshot = await introspectKnexTableSnapshot(db, { tableName: table, idColumn: 'id' })
      const diff = generateKnexMigrationDiff(table, snapshot, schema)
      assert.deepEqual(diff.plan.addColumns, [])
      assert.deepEqual(diff.plan.dropColumns, [])
      assert.deepEqual(diff.plan.alterColumns.filter(column => column.name === 'signed_key'), [])
    }
    await migrationModule.down(db)
    assert.equal(await db.schema.hasTable('migrated_integers'), false)
  })

  it('includes the expected schema features in generated migrations', () => {
    const schema = makeTableSchema({
      id: { type: 'id', primary: true },
      title: { type: 'string', required: true, maxLength: 200 },
      price: { type: 'number', precision: 10, scale: 2 },
      inStock: { type: 'boolean', defaultTo: true },
      categoryId: {
        type: 'id',
        nullable: true,
        references: { table: 'categories', onDelete: 'SET NULL' }
      },
      tags: { type: 'array', defaultTo: [] }
    })

    const migration = generateKnexMigration('products', schema, {
      timestamps: true
    })

    assert.ok(migration.includes("table.integer('id').unsigned().primary()"))
    assert.ok(migration.includes("table.string('title', 200).notNullable()"))
    assert.ok(migration.includes("table.decimal('price', 10, 2)"))
    assert.ok(migration.includes('.defaultTo(true)'))
    assert.ok(migration.includes("table.foreign(['category_id'], 'products_category_id_foreign').references(['id']).inTable('categories').onDelete('SET NULL')"))
    assert.ok(migration.includes('table.timestamps(true, true)'))
  })

  it('uses default snake_case columns in generated migrations and keeps per-field overrides', () => {
    const schema = makeTableSchema({
      displayName: { type: 'string', required: true },
      loginCount: { type: 'number', defaultTo: 0 },
      createdAt: { type: 'dateTime', temporalPrecision: 3, defaultTo: () => new Date().toISOString() },
      observedAtMs: { type: 'epochMilliseconds' },
      observedAtSeconds: { type: 'epochSeconds' },
      externalRef: { type: 'string', storage: { column: 'legacy_ref' } }
    })

    const migration = generateKnexMigration('mapped_profiles', schema)

    assert.ok(migration.includes("table.string('display_name').notNullable()"))
    assert.ok(migration.includes("table.double('login_count').defaultTo(0)"))
    assert.ok(migration.includes("table.datetime('created_at', { precision: 3 })"))
    assert.equal(migration.includes("table.datetime('created_at', { precision: 3 }).defaultTo"), false)
    assert.ok(migration.includes("table.bigInteger('observed_at_ms')"))
    assert.ok(migration.includes("table.bigInteger('observed_at_seconds')"))
    assert.ok(migration.includes("table.string('legacy_ref')"))
    assert.ok(!migration.includes("table.string('displayName')"))
  })

  it('supports mapped logical id fields in generated migrations', () => {
    const schema = makeTableSchema({
      id: { type: 'id', primary: true, storage: { column: 'book_id' } },
      title: { type: 'string', required: true }
    })

    const migration = generateKnexMigration('books', schema)

    assert.ok(migration.includes("table.integer('book_id').unsigned().primary()"))
    assert.ok(migration.includes("table.string('title').notNullable()"))
    assert.equal((migration.match(/book_id/g) || []).length, 1)
  })

  it('includes named composite indexes, foreign keys, checks, enum, and set columns in generated migrations', () => {
    const schema = makeTableSchema({
      workspaceId: { type: 'id', required: true },
      userId: { type: 'id', required: true },
      role: { type: 'string', enum: ['owner', 'member'], required: true, defaultTo: 'member' },
      flags: { type: 'string', setValues: ['featured', 'archived'] },
      noteCount: { type: 'number', defaultTo: 0 }
    }, {
      indexes: [
        {
          name: 'uq_memberships_workspace_user',
          unique: true,
          columns: ['workspaceId', 'userId']
        }
      ],
      foreignKeys: [
        {
          name: 'fk_memberships_workspace_user',
          columns: ['workspaceId', 'userId'],
          referencedTableName: 'workspace_users',
          referencedColumns: ['workspace_id', 'user_id'],
          deleteRule: 'CASCADE',
          updateRule: 'RESTRICT'
        }
      ],
      checkConstraints: [
        {
          name: 'chk_memberships_note_count_non_negative',
          clause: 'note_count >= 0'
        }
      ]
    })

    const migration = generateKnexMigration('memberships', schema, {
      dialect: 'mysql2'
    })

    assert.ok(migration.includes("table.enu('role', ['owner', 'member']).notNullable().defaultTo('member')"))
    assert.ok(migration.includes("table.specificType('flags', 'set(\\'featured\\', \\'archived\\')')"))
    assert.ok(migration.includes("table.unique(['workspace_id', 'user_id'], 'uq_memberships_workspace_user')"))
    assert.ok(migration.includes("table.foreign(['workspace_id', 'user_id'], 'fk_memberships_workspace_user').references(['workspace_id', 'user_id']).inTable('workspace_users').onDelete('CASCADE').onUpdate('RESTRICT')"))
    assert.ok(migration.includes("table.check('note_count >= 0', [], knex.raw('??', ['chk_memberships_note_count_non_negative']).toQuery())"))
  })

  it('includes indexType for non-unique indexes in generated migrations', () => {
    const schema = makeTableSchema({
      body: { type: 'string' }
    }, {
      indexes: [
        {
          name: 'idx_articles_body_fulltext',
          columns: ['body'],
          indexType: 'FULLTEXT'
        }
      ]
    })

    const migration = generateKnexMigration('articles', schema)

    assert.ok(migration.includes("table.index(['body'], 'idx_articles_body_fulltext', { \"indexType\": 'FULLTEXT' })"))
  })

  it('rejects indexType on unique index metadata', () => {
    const schema = makeTableSchema({
      email: { type: 'string' }
    }, {
      indexes: [
        {
          name: 'uq_accounts_email',
          unique: true,
          columns: ['email'],
          indexType: 'BTREE'
        }
      ]
    })

    assert.throws(
      () => generateKnexMigration('accounts', schema),
      /cannot define indexType/i
    )
  })
})

describe('dbTablesOperations.generateKnexMigrationDiff', () => {
  freshDatabasePerTest()

  it('refuses an option it does not know, naming the ones it takes', () => {
    const known = 'autoIncrement, timestamps, allowDropColumns, allowDropIndexes, allowDropForeignKeys, widenFloatColumns, online, lockTimeout, dialect, idProperty, storage'
    assert.throws(() => generateKnexMigrationDiff('items', { columns: [] }, { structure: {} }, { allowDropColumn: true }), {
      name: 'TypeError',
      message: `Unknown generateKnexMigrationDiff option 'allowDropColumn'; use one of ${known}.`
    })
  })

  it('requires explicit booleans for destructive options', () => {
    for (const name of ['allowDropColumns', 'allowDropIndexes', 'allowDropForeignKeys']) {
      for (const value of ['false', 'true', 1, null]) {
        assert.throws(() => generateKnexMigrationDiff('items', { columns: [] }, { structure: {} }, {
          [name]: value
        }), new RegExp(`${name} must be a boolean`))
      }
    }
  })

  it('keeps multiline database identifiers inside generated warning comments', async () => {
    await db.schema.createTable('items', table => {
      table.increments('id').primary()
      table.string('title')
    })
    const indexName = 'legacy\r\nthrow new Error("escaped warning");\u2028throw new Error("escaped unicode warning");\u2029trailing'
    await db.raw('CREATE INDEX ?? ON ?? (??)', [indexName, 'items', 'title'])
    const current = await introspectKnexTableSnapshot(db, { tableName: 'items' })
    const change = generateKnexMigrationDiff('items', current, { structure: { title: { type: 'string' } } })
    assert.ok(change.warnings.some(warning => warning.includes(indexName)))
    const migration = {}
    // eslint-disable-next-line no-new-func -- Verify generated warnings cannot escape their comments.
    new Function('exports', change.migration)(migration)
    await migration.up(db)
    assert.deepEqual(await introspectKnexTableSnapshot(db, { tableName: 'items' }), current)
  })

  // Migrations are generated as source and run later, so every identifier must stay inside its string literal.
  it('generates migrations that keep identifiers holding quotes, backslashes and newlines as data', async () => {
    const hostile = (label) => `${label}'); throw new Error('injected ${label}'); ('\\"\r\n\u2028end`
    const loadMigration = source => {
      const migration = {}
      // eslint-disable-next-line no-new-func -- Parse the generated source; running up() is the test's own step.
      const define = new Function('exports', source)
      define(migration)
      return migration
    }
    // Introspection refuses table names that are not plain identifiers, so the table's name is plain.
    const created = generateKnexMigration('items', makeTableSchema({
      title: { type: 'string', storage: { column: hostile('column') } }
    }, { indexes: [{ name: hostile('index'), columns: ['title'] }] }))
    await loadMigration(created).up(db)
    assert.deepEqual(Object.keys(await db('items').columnInfo()).sort(), ['id', hostile('column')].sort())
    const createdSnapshot = await introspectKnexTableSnapshot(db, { tableName: 'items' })
    assert.deepEqual(createdSnapshot.indexes.map(index => index.name), [hostile('index')])

    // A diff adds a hostile column and drops a live index of a hostile name.
    const change = generateKnexMigrationDiff('items', createdSnapshot, makeTableSchema({
      title: { type: 'string', storage: { column: hostile('column') } },
      note: { type: 'string', nullable: true, storage: { column: hostile('added') } }
    }), { allowDropIndexes: true })
    assert.deepEqual(change.plan.dropIndexes.map(index => index.name), [hostile('index')])
    await loadMigration(change.migration).up(db)
    const changed = await introspectKnexTableSnapshot(db, { tableName: 'items' })
    assert.deepEqual(changed.columns.map(column => column.name).sort(), ['id', hostile('column'), hostile('added')].sort())
    assert.deepEqual(changed.indexes, [])
  })

  it('refuses numeric options that are not non-negative integers and index types it does not know', () => {
    const cases = [
      [{ a: { type: 'string', maxLength: '1); globalThis.injected = true; (' } }, {}, /Field 'a' maxLength must be a non-negative integer/],
      [{ a: { type: 'string', maxLength: 1.5 } }, {}, /Field 'a' maxLength must be a non-negative integer/],
      [{ a: { type: 'string', maxLength: '64' } }, {}, /Field 'a' maxLength must be a non-negative integer/],
      [{ a: { type: 'number', precision: '10, 2); x(', scale: 2 } }, {}, /Field 'a' precision must be a non-negative integer/],
      [{ a: { type: 'number', precision: 10, scale: -1 } }, {}, /Field 'a' scale must be a non-negative integer/],
      [{ a: { type: 'number', precision: 10, scale: Infinity } }, {}, /Field 'a' scale must be a non-negative integer/],
      [{ a: { type: 'string' } }, { indexes: [{ name: 'idx_a', columns: ['a'], indexType: 'FULLTEXT index x(a); DROP TABLE t; --' }] }, /Index 'idx_a' on table 't' has unknown indexType/],
      [{ a: { type: 'string' } }, { indexes: [{ name: 'idx_a', columns: ['a'], indexType: 'USING' }] }, /Index 'idx_a' on table 't' has unknown indexType/]
    ]
    for (const [structure, metadata, message] of cases) {
      assert.throws(() => generateKnexMigration('t', makeTableSchema(structure, metadata)), message)
      assert.throws(() => generateKnexMigrationDiff('t', { columns: [] }, makeTableSchema(structure, metadata)), message)
    }
    // Known index types are accepted in any case, as before.
    for (const indexType of ['fulltext', 'BTREE', 'hash', 'SPATIAL', 'gin', 'GIST', 'spgist', 'BRIN']) {
      const migration = generateKnexMigration('t', makeTableSchema({ a: { type: 'string' } }, { indexes: [{ name: 'idx_a', columns: ['a'], indexType }] }))
      assert.ok(migration.includes(`{ "indexType": '${indexType.toUpperCase()}' }`), migration)
    }
  })

  it('generates additive alter migrations from a live snapshot', async () => {
    await db.raw('PRAGMA foreign_keys = ON')
    await db.raw(`
      CREATE TABLE workspace_users (
        workspace_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, user_id)
      )
    `)
    await db.raw(`
      CREATE TABLE memberships (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL
      )
    `)

    const currentSnapshot = await introspectKnexTableSnapshot(db, {
      tableName: 'memberships',
      idColumn: 'id'
    })
    const desiredSchema = makeTableSchema({
      workspaceId: { type: 'id', required: true },
      userId: { type: 'id', required: true },
      role: { type: 'string', enum: ['owner', 'member'], required: true, defaultTo: 'member' },
      noteCount: { type: 'number', defaultTo: 0 }
    }, {
      indexes: [
        {
          name: 'uq_memberships_workspace_user',
          unique: true,
          columns: ['workspaceId', 'userId']
        }
      ],
      foreignKeys: [
        {
          name: 'fk_memberships_workspace_user',
          columns: ['workspaceId', 'userId'],
          referencedTableName: 'workspace_users',
          referencedColumns: ['workspace_id', 'user_id'],
          deleteRule: 'CASCADE',
          updateRule: 'RESTRICT'
        }
      ]
    })

    const diff = generateKnexMigrationDiff('memberships', currentSnapshot, desiredSchema, {
      dialect: 'better-sqlite3'
    })

    // The unique index and the foreign key are checked against the rows already in the table.
    assert.deepEqual(diff.warnings.map(warning => /^(?:Unique index|Foreign key) '([^']+)'.*existing rows/.exec(warning)?.[1]), [
      'uq_memberships_workspace_user',
      'fk_memberships_workspace_user'
    ], diff.warnings.join('\n'))
    assert.deepEqual(diff.plan.dropCheckConstraints, [])
    assert.deepEqual(diff.plan.addColumns.map((column) => column.name), ['note_count', 'role'])
    assert.deepEqual(diff.plan.addIndexes.map((index) => index.name), ['uq_memberships_workspace_user'])
    assert.deepEqual(diff.plan.addForeignKeys.map((foreignKey) => foreignKey.name), ['fk_memberships_workspace_user'])
    assert.ok(diff.migration.includes("table.double('note_count').defaultTo(0)"))
    assert.ok(diff.migration.includes("table.enu('role', ['owner', 'member']).notNullable().defaultTo('member')"))

    const migrationModule = {}
    // eslint-disable-next-line no-new-func -- Execute generated migration code against the real test database.
    new Function('migrationModule', diff.migration
      .replace(/exports\.up/g, 'migrationModule.up')
      .replace(/exports\.down/g, 'migrationModule.down'))(migrationModule)

    await migrationModule.up(db)

    const afterSnapshot = await introspectKnexTableSnapshot(db, {
      tableName: 'memberships',
      idColumn: 'id'
    })

    const roleColumn = afterSnapshot.columns.find((column) => column.name === 'role')
    assert.ok(roleColumn)
    assert.deepEqual(roleColumn.enumValues, ['owner', 'member'])
    assert.equal(roleColumn.defaultValue, 'member')
    assert.ok(afterSnapshot.columns.some((column) => column.name === 'note_count'))
    assert.ok(afterSnapshot.indexes.some((index) => index.name === 'uq_memberships_workspace_user'))
    assert.ok(afterSnapshot.foreignKeys.some((foreignKey) => foreignKey.name === 'fk_memberships_workspace_user'))

    const secondDiff = generateKnexMigrationDiff('memberships', afterSnapshot, desiredSchema, {
      dialect: 'better-sqlite3'
    })

    assert.deepEqual(secondDiff.warnings, [])
    assert.equal(secondDiff.plan.addColumns.length, 0)
    assert.equal(secondDiff.plan.alterColumns.length, 0)
    assert.equal(secondDiff.plan.dropColumns.length, 0)
    assert.equal(secondDiff.plan.addIndexes.length, 0)
    assert.equal(secondDiff.plan.dropIndexes.length, 0)
    assert.equal(secondDiff.plan.addForeignKeys.length, 0)
    assert.equal(secondDiff.plan.dropForeignKeys.length, 0)
  })

  it('recreates indexes when indexType changes', async () => {
    await db.raw(`
      CREATE TABLE articles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        body TEXT
      )
    `)

    const currentSnapshot = await introspectKnexTableSnapshot(db, {
      tableName: 'articles',
      idColumn: 'id'
    })
    currentSnapshot.indexes.push({
      name: 'idx_articles_body',
      unique: false,
      columns: ['body'],
      indexType: ''
    })

    const desiredSchema = makeTableSchema({
      body: { type: 'string' }
    }, {
      indexes: [
        {
          name: 'idx_articles_body',
          columns: ['body'],
          indexType: 'FULLTEXT'
        }
      ]
    })

    const diff = generateKnexMigrationDiff('articles', currentSnapshot, desiredSchema, {
      dialect: 'mysql2'
    })

    assert.deepEqual(diff.plan.addIndexes.map((index) => index.name), ['idx_articles_body'])
    assert.deepEqual(diff.plan.dropIndexes.map((index) => index.name), ['idx_articles_body'])
    // MySQL commits each statement: the drop and the add share one, so the table is never without the index.
    assert.ok(diff.migration.includes("await knex.raw('alter table ?? drop index ??, add fulltext index ?? (??)', ['articles', 'idx_articles_body', 'idx_articles_body', 'body']);"), diff.migration)
    assert.ok(!diff.migration.includes('table.dropIndex('), diff.migration)
  })

  it('warns about destructive column changes and skipped drops by default', async () => {
    await db.raw(`
      CREATE TABLE documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title VARCHAR(255),
        legacy_code TEXT
      )
    `)

    const currentSnapshot = await introspectKnexTableSnapshot(db, {
      tableName: 'documents',
      idColumn: 'id'
    })
    const desiredSchema = makeTableSchema({
      title: { type: 'string', required: true, maxLength: 50 }
    }, {
      checkConstraints: [
        {
          name: 'chk_documents_title_non_empty',
          clause: 'length(title) > 0'
        }
      ]
    })

    const diff = generateKnexMigrationDiff('documents', currentSnapshot, desiredSchema, {
      dialect: 'sqlite'
    })

    assert.ok(diff.warnings.some((warning) => warning.includes("Column 'legacy_code' exists in the live table but not in the desired schema.")))
    assert.ok(diff.warnings.some((warning) => warning.includes("Column 'title' changes from nullable to not-null")))
    assert.ok(diff.warnings.some((warning) => warning.includes("Column 'title' reduces maxLength from 255 to 50")))
    assert.ok(diff.warnings.some((warning) => warning.includes("Skipping check constraint 'chk_documents_title_non_empty'")))
    assert.equal(diff.plan.dropColumns.length, 0)
    assert.deepEqual(diff.plan.alterColumns.map((column) => column.name), ['title'])
  })

  it('warns when setValues are diffed on a non-MySQL dialect', async () => {
    await db.raw(`
      CREATE TABLE articles (
        id INTEGER PRIMARY KEY AUTOINCREMENT
      )
    `)

    const currentSnapshot = await introspectKnexTableSnapshot(db, {
      tableName: 'articles',
      idColumn: 'id'
    })
    const desiredSchema = makeTableSchema({
      flags: { type: 'string', setValues: ['featured', 'archived'] }
    })

    const diff = generateKnexMigrationDiff('articles', currentSnapshot, desiredSchema, {
      dialect: 'sqlite'
    })

    assert.ok(diff.warnings.some((warning) => warning.includes("Skipping setValues column 'flags'")))
    assert.equal(diff.plan.addColumns.length, 0)
  })

  it('warns about each change it skips or cannot make safely, and generates a down that refuses', async () => {
    await db.raw(`
      CREATE TABLE ledgers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title VARCHAR(20),
        note TEXT,
        flags TEXT,
        CONSTRAINT chk_ledgers_title CHECK (length(title) > 0)
      )
    `)
    const currentSnapshot = await introspectKnexTableSnapshot(db, { tableName: 'ledgers', idColumn: 'id' })
    const diff = generateKnexMigrationDiff('ledgers', currentSnapshot, makeTableSchema({
      title: { type: 'string', maxLength: 20, nullable: true },
      note: { type: 'integer', nullable: true },
      flags: { type: 'string', nullable: true, setValues: ['a', 'b'] }
    }), { dialect: 'sqlite', timestamps: true })
    const has = expected => assert.ok(diff.warnings.some(warning => typeof expected === 'string' ? warning === expected : expected.test(warning)), `${expected} in ${JSON.stringify(diff.warnings)}`)
    has(/^Column 'note' changes type semantics from '[a-z]+' to '[a-z]+'\.$/)
    has("Skipping setValues alteration for column 'flags' because it requires a MySQL-compatible ALTER target.")
    has("Skipping check constraint removal of 'chk_ledgers_title': the diff never drops a named check; drop it in a reviewed migration if it should go.")
    for (const name of ['created_at', 'updated_at']) {
      has(`Skipping timestamp column '${name}' because it cannot be added safely to an existing table; add it with table.timestamps(true, true).`)
    }
    assert.deepEqual(diff.plan.alterColumns.map(column => column.name).sort(), ['note'])
    const generated = { exports: {} }
    // eslint-disable-next-line no-new-func
    new Function('exports', diff.migration)(generated.exports)
    await assert.rejects(generated.exports.down(), { message: "Down migration was not generated automatically for table 'ledgers'." })
  })

  it('warns when a decimal column loses precision or scale on a target that alters them', async () => {
    await db.raw('CREATE TABLE prices (id INTEGER PRIMARY KEY AUTOINCREMENT, amount DECIMAL(10,4))')
    const currentSnapshot = await introspectKnexTableSnapshot(db, { tableName: 'prices', idColumn: 'id' })
    const amount = currentSnapshot.columns.find(column => column.name === 'amount')
    assert.deepEqual([amount.numericPrecision, amount.numericScale], [10, 4])
    // SQLite ignores declared precision, so the diff compares it only for another target.
    const diff = generateKnexMigrationDiff('prices', currentSnapshot, makeTableSchema({
      amount: { type: 'number', precision: 8, scale: 2, nullable: true }
    }), { dialect: 'pg' })
    assert.deepEqual(diff.plan.alterColumns.map(column => column.name), ['amount'])
    for (const warning of [
      "Column 'amount' reduces numeric precision from 10 to 8.",
      "Column 'amount' reduces numeric scale from 4 to 2."
    ]) assert.ok(diff.warnings.includes(warning), `${warning} in ${JSON.stringify(diff.warnings)}`)
  })
})

describe('dbTablesOperations field-only helpers', () => {
  freshDatabasePerTest()

  it('rejects top-level metadata in addKnexFields', async () => {
    await assert.rejects(
      () => addKnexFields(db, 'accounts', makeTableSchema({
        email: { type: 'string' }
      }, {
        indexes: [{ name: 'idx_accounts_email', columns: ['email'] }]
      })),
      /does not accept top-level indexes/i
    )
  })

  it('rejects top-level metadata in alterKnexFields', async () => {
    await assert.rejects(
      () => alterKnexFields(db, 'accounts', makeTableSchema({
        email: { type: 'string' }
      }, {
        checkConstraints: [{ name: 'chk_accounts_email', clause: "email <> ''" }]
      })),
      /does not accept top-level checkConstraints/i
    )
  })
})

describe('RestApiKnexPlugin migration scope methods', () => {
  let api

  before(async () => {
    db = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
    api = await createMigrationScopeApi(db)
  })

  after(async () => {
    await db.destroy()
  })

  it('exposes create and diff migration helpers through table-backed resource scopes', async () => {
    const createMigration = await api.resources.memberships.generateKnexMigration()

    assert.ok(createMigration.includes("table.unique(['workspace_id', 'user_id'], 'uq_scope_memberships_workspace_user')"))
    assert.ok(createMigration.includes("table.check('workspace_id > 0', [], knex.raw('??', ['chk_scope_memberships_workspace_positive']).toQuery())"))

    const diff = await api.resources.memberships.generateKnexMigrationDiff()

    assert.deepEqual(diff.warnings, [])
    assert.equal(diff.plan.addColumns.length, 0)
    assert.equal(diff.plan.alterColumns.length, 0)
    assert.equal(diff.plan.addIndexes.length, 0)
    assert.equal(diff.plan.addCheckConstraints.length, 0)
  })

  it('refuses addKnexFields and alterKnexFields given no fields, as AnyAPI storage does', async () => {
    const before = await db('scope_memberships').columnInfo()
    for (const method of ['addKnexFields', 'alterKnexFields']) {
      for (const params of [undefined, {}, { fields: null }, { fields: [] }]) {
        await assert.rejects(api.resources.memberships[method](params), {
          message: `fields parameter is required for ${method}: pass { fields: { name: { type: 'string' } } }`
        }, `${method} ${JSON.stringify(params)}`)
      }
    }
    assert.deepEqual(await db('scope_memberships').columnInfo(), before)
  })

  it('refuses diff options passed beside options, and diff options it does not know', async () => {
    const memberships = api.resources.memberships
    await assert.rejects(memberships.generateKnexMigrationDiff({ allowDropColumns: true }), {
      name: 'TypeError',
      message: "generateKnexMigrationDiff takes 'allowDropColumns' inside options: generateKnexMigrationDiff({ options: { allowDropColumns } })."
    })
    await assert.rejects(memberships.generateKnexMigrationDiff({ drop: true }), {
      name: 'TypeError',
      message: "Unknown generateKnexMigrationDiff parameter 'drop'; the method takes only options: { autoIncrement, timestamps, allowDropColumns, allowDropIndexes, allowDropForeignKeys, widenFloatColumns, online, lockTimeout }."
    })
    await assert.rejects(memberships.generateKnexMigrationDiff({ options: { allowDropColumn: true } }), {
      name: 'TypeError',
      message: /^Unknown generateKnexMigrationDiff option 'allowDropColumn'; use one of /
    })
  })

  it('says a table that is not there yet does not exist, and how to create it', async () => {
    const { resources: { items } } = await createRegularSchemaApi(db, { schema: { id: { type: 'id' }, name: { type: 'string' } } })
    const message = 'Table "schema_records" does not exist; create it with createKnexTable() or the migration generateKnexMigration() writes.'
    await assert.rejects(items.generateKnexMigrationDiff(), { message })
    await assert.rejects(items.introspectKnexTableSnapshot(), { message })
    await assert.rejects(items.alterKnexFields({ fields: { name: { type: 'string', maxLength: 40 } } }), { message })
  })

  it('refuses to snapshot a schema-qualified table instead of calling its name invalid', async () => {
    const { resources: { items } } = await createRegularSchemaApi(db, { schema: { id: { type: 'id' }, name: { type: 'string' } }, tableName: 'app.memberships' })
    const message = 'Table snapshots read the current schema only, and "app.memberships" names a schema; generateKnexMigrationDiff cannot diff it, so change this table with a hand-written migration.'
    await assert.rejects(items.introspectKnexTableSnapshot(), { message })
    await assert.rejects(items.generateKnexMigrationDiff(), { message })
  })

  it('refuses table metadata lists given in another shape when the resource is added', async () => {
    const schema = { id: { type: 'id' }, code: { type: 'string' }, ownerId: { type: 'id' } }
    for (const [key, value, shape] of [
      ['indexes', { columns: ['code'], unique: true }, '{ columns, unique?, name?, indexType? }'],
      ['foreignKeys', { columns: ['ownerId'], referencedTableName: 'users' }, '{ columns, referencedTableName, referencedColumns?, name?, onDelete?, onUpdate? }'],
      ['checkConstraints', { clause: "code <> ''" }, '{ clause, name? }']
    ]) {
      await assert.rejects(createRegularSchemaApi(db, { schema, [key]: value }), { message: `${key} in 'items' must be an array of ${shape}.` })
    }
  })

  it('refuses table metadata given to the resource addKnexFields and alterKnexFields, leaving the table as it was', async () => {
    const before = await db('scope_memberships').columnInfo()
    for (const [method, fields] of [
      ['addKnexFields', { note: { type: 'string', nullable: true } }],
      ['alterKnexFields', { role: { type: 'string', enum: ['owner', 'member', 'guest'], required: true, defaultTo: 'member' } }]
    ]) {
      for (const [key, value] of [
        ['indexes', [{ name: 'idx_scope_memberships_role', columns: ['role'] }]],
        ['foreignKeys', [{ columns: ['workspaceId'], referencedTableName: 'workspaces', referencedColumns: ['id'] }]],
        ['checkConstraints', [{ name: 'chk_scope_memberships_role', clause: "role <> ''" }]]
      ]) {
        await assert.rejects(
          api.resources.memberships[method]({ fields, [key]: value }),
          { message: new RegExp(`^${method} does not accept top-level ${key}\\.`) },
          `${method} ${key}`
        )
      }
    }
    assert.deepEqual(await db('scope_memberships').columnInfo(), before)
  })
})
