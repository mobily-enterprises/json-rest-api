import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { introspectKnexTableSnapshot } from '../plugins/core/lib/dbIntrospection.js'
import { alterKnexFields, createKnexTable, generateKnexMigrationDiff } from '../plugins/core/lib/dbTablesOperations.js'
import { causesOf } from './helpers/test-utils.js'

const tableName = 'lock_records'
const idColumn = 'record_key'
const role = { type: 'string', enum: ['Owner', 'Member'], required: true, defaultTo: 'Member' }
const initialSchema = { structure: { role, note: { type: 'string', required: true, defaultTo: '' } } }
// A few rows, and more than any page, chunk or cap, so a step that reads every row shows it.
const SIZES = [5, 500]

function loadMigration (source) {
  const exports = {}
  // eslint-disable-next-line no-new-func -- Execute the actual generated migration against an isolated database.
  new Function('exports', source)(exports)
  return exports
}

// Schema steps on ordinary SQL tables, independently of the AnyAPI selection. Each measure is the work a step
// does while writers wait: on PostgreSQL the rows it reads while holding a lock that refuses an INSERT's
// ROW EXCLUSIVE lock, on MariaDB the rows an ALTER copies.
describe(`Schema steps and the locks they hold at size (${databaseClient}, regular storage)`, () => {
  let database, db
  before(async () => {
    database = await createTestDatabase(undefined, { maxConnections: 3 })
    db = database.knex
  })
  after(async () => database?.close())
  beforeEach(async () => {
    await db.schema.dropTableIfExists(tableName)
  })

  const create = schema => createKnexTable(db, { tableName, idProperty: idColumn }, schema)
  const seed = async count => {
    const rows = Array.from({ length: count }, (_, index) => ({ role: index % 2 ? 'Owner' : 'Member', note: `Row ${index}` }))
    for (let start = 0; start < rows.length; start += 250) await db(tableName).insert(rows.slice(start, start + 250))
  }
  const snapshot = () => introspectKnexTableSnapshot(db, { tableName, idColumn })

  // MariaDB: the rows `run`'s ALTER statements copy. An ALTER that copies the table (ALGORITHM=COPY, while writers
  // wait) reports each row it copies as affected; one done in place or instantly reports none.
  async function mysqlRowsCopied (run) {
    let copied = 0
    const listener = (response, query) => {
      if (/^\s*alter\s+table/i.test(query.sql)) copied += Number((Array.isArray(response) ? response[0] : response)?.affectedRows ?? 0)
    }
    db.on('query-response', listener)
    try {
      await run(db)
    } finally {
      db.removeListener('query-response', listener)
    }
    return copied
  }

  // PostgreSQL: whether `run`, in a transaction it then rolls back, takes a lock that refuses writers, and the
  // rows it reads meanwhile.
  async function pgStepLocks (run) {
    const trx = await db.transaction()
    try {
      const before = await pgRowsRead(trx)
      await run(trx)
      const read = await pgRowsRead(trx) - before
      return { read, blocked: await pgWritesWait() }
    } finally {
      await trx.rollback()
    }
  }
  async function pgRowsReadWhileWritesWait (run) {
    const { read, blocked } = await pgStepLocks(run)
    return blocked ? read : 0
  }
  async function pgRowsRead (queryable) {
    const sql = 'select coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0) as n from pg_stat_xact_user_tables where relname = $1'
    const result = typeof queryable.query === 'function' ? await queryable.query(sql, [tableName]) : await queryable.raw(sql.replace('$1', '?'), [tableName])
    return Number(result.rows[0]?.n ?? 0)
  }
  // An INSERT takes ROW EXCLUSIVE on its table: refused at once when another transaction holds a lock it waits for.
  async function pgWritesWait () {
    const probe = await db.transaction()
    try {
      await probe.raw('lock table ?? in row exclusive mode nowait', [tableName])
      return false
    } catch (error) {
      if (error.code !== '55P03') throw error
      return true
    } finally {
      await probe.rollback()
    }
  }

  // PostgreSQL: replays the statements a migration ran, each in a transaction of its own on one connection, and
  // sums the rows each reads while holding a lock that refuses writers. A CONCURRENTLY statement cannot run in a
  // transaction; it holds SHARE UPDATE EXCLUSIVE, which an INSERT's ROW EXCLUSIVE does not wait for.
  async function pgReplayRowsReadWhileWritesWait (statements) {
    const connection = await db.client.acquireConnection()
    let total = 0
    try {
      for (const { sql, bindings } of statements) {
        if (/^\s*(begin|commit|rollback|savepoint|release)\b/i.test(sql)) continue
        if (/\bconcurrently\b/i.test(sql)) {
          await connection.query(sql, bindings)
          continue
        }
        await connection.query('begin')
        try {
          const before = await pgRowsRead(connection)
          await connection.query(sql, bindings)
          const read = await pgRowsRead(connection) - before
          if (await pgWritesWait()) total += read
          await connection.query('commit')
        } catch (error) {
          await connection.query('rollback')
          throw error
        }
      }
      return total
    } finally {
      await db.client.releaseConnection(connection)
    }
  }
  async function captureStatements (run) {
    const statements = []
    const listener = query => statements.push({ sql: query.sql, bindings: query.bindings || [] })
    db.on('query', listener)
    try {
      await run()
    } finally {
      db.removeListener('query', listener)
    }
    return statements
  }

  const unsupported = databaseClient === 'better-sqlite3' && 'SQLite rebuilds the whole table for every column alteration (documented): PostgreSQL and MariaDB only, npm run test:databases:proven runs it'
  const parents = 'lock_parents'
  const constrained = {
    structure: { ...initialSchema.structure, parentId: { type: 'id' } }
  }
  const additions = {
    index: { indexes: [{ name: 'idx_lock_note', columns: ['note'] }] },
    unique: { indexes: [{ name: 'uq_lock_parent_note', columns: ['parentId', 'note'], unique: true }] },
    foreignKey: { foreignKeys: [{ name: 'fk_lock_parent', columns: ['parentId'], referencedTableName: parents, referencedColumns: ['id'] }] },
    check: { checkConstraints: [{ name: 'ck_lock_parent', clause: 'parent_id > 0' }] }
  }
  const createConstrained = async size => {
    await db.schema.dropTableIfExists(tableName)
    await db.schema.dropTableIfExists(parents)
    await createKnexTable(db, { tableName: parents }, { structure: { name: { type: 'string' } } })
    await db(parents).insert({ name: 'Parent' })
    await create(constrained)
    const rows = Array.from({ length: size }, (_, index) => ({ role: 'Member', note: `Row ${index}`, parent_id: 1 }))
    for (let start = 0; start < rows.length; start += 250) await db(tableName).insert(rows.slice(start, start + 250))
  }

  it('names in its warnings each added step that makes writers wait, as measured on the database', { skip: databaseClient === 'better-sqlite3' && 'SQLite has one writer at a time, so no schema step lets writes continue: PostgreSQL and MariaDB only, npm run test:databases:proven runs it' }, async () => {
    for (const [kind, metadata] of Object.entries(additions)) {
      const measured = []
      let warnings
      for (const size of SIZES) {
        await createConstrained(size)
        const change = generateKnexMigrationDiff(tableName, await snapshot(), { ...constrained, ...metadata }, { idProperty: idColumn, dialect: databaseClient })
        warnings = change.warnings
        const { up } = loadMigration(change.migration)
        measured.push(databaseClient === 'pg' ? await pgStepLocks(trx => up(trx)) : { read: await mysqlRowsCopied(knex => up(knex)) })
      }
      const name = (metadata.indexes || metadata.foreignKeys || metadata.checkConstraints)[0].name
      const warning = warnings.find(entry => entry.includes(`'${name}'`)) || ''
      const writersWait = databaseClient === 'pg' ? measured[1].blocked : measured[1].read > 0
      assert.equal(/writes wait/.test(warning), writersWait, `${kind}: ${JSON.stringify(measured)} ${warning}`)
      if (writersWait) assert.ok(measured[0].read < measured[1].read && measured[1].read >= SIZES[1], `${kind} reads every row: ${JSON.stringify(measured)}`)
    }
  })

  it('adds indexes, a foreign key and a check online on PostgreSQL without reading rows while writers wait', { skip: databaseClient !== 'pg' && 'online changes PostgreSQL output only: npm run test:databases:pg runs it' }, async () => {
    const desired = { ...constrained, ...Object.values(additions).reduce((all, metadata) => ({ ...all, ...metadata, indexes: [...(all.indexes || []), ...(metadata.indexes || [])] }), {}) }
    assert.throws(() => generateKnexMigrationDiff(tableName, {}, desired, { idProperty: idColumn, dialect: 'pg', online: 'yes' }), /online must be a boolean/)
    const counts = { plain: [], online: [] }
    for (const mode of Object.keys(counts)) {
      for (const size of SIZES) {
        await createConstrained(size)
        const change = generateKnexMigrationDiff(tableName, await snapshot(), desired, { idProperty: idColumn, dialect: 'pg', online: mode === 'online' })
        const migration = loadMigration(change.migration)
        if (mode === 'online') {
          assert.deepEqual(migration.config, { transaction: false })
          assert.ok(change.warnings.every(warning => !/writes wait/.test(warning)), change.warnings.join('\n'))
        }
        const statements = await captureStatements(() => migration.up(db))
        if (mode === 'online') {
          for (const pattern of [/create index concurrently/i, /create unique index concurrently/i, /not valid/i, /validate constraint/i]) {
            assert.ok(statements.some(({ sql }) => pattern.test(sql)), `${pattern}: ${statements.map(({ sql }) => sql).join('\n')}`)
          }
        }
        await createConstrained(size)
        counts[mode].push(await pgReplayRowsReadWhileWritesWait(statements))
      }
    }
    assert.ok(counts.plain[0] > 0 && counts.plain[1] >= SIZES[1], `the ordinary migration reads every row while writers wait: ${JSON.stringify(counts)}`)
    assert.deepEqual(counts.online, [0, 0], 'rows read while writers wait, at 5 and 500 rows')
    const validated = await db('pg_constraint').whereIn('conname', ['fk_lock_parent', 'ck_lock_parent', 'uq_lock_parent_note']).orderBy('conname').select('conname', 'convalidated')
    assert.deepEqual(validated.map(row => [row.conname, row.convalidated]), [['ck_lock_parent', true], ['fk_lock_parent', true], ['uq_lock_parent_note', true]])
    await assert.rejects(db(tableName).insert({ note: 'Row 0', parent_id: 1 }), { code: '23505' })
    await assert.rejects(db(tableName).insert({ note: 'Orphan', parent_id: 99 }), { code: '23503' })
    await assert.rejects(db(tableName).insert({ note: 'Negative', parent_id: -1 }), { code: '23514' })
    const after = generateKnexMigrationDiff(tableName, await snapshot(), desired, { idProperty: idColumn, dialect: 'pg', online: true })
    for (const [key, entries] of Object.entries(after.plan)) assert.deepEqual(entries, [], key)
  })

  it('runs an online PostgreSQL migration again once the rows its check validation found are corrected', { skip: databaseClient !== 'pg' && 'online changes PostgreSQL output only: npm run test:databases:pg runs it' }, async () => {
    await createConstrained(5)
    await db.schema.alterTable(tableName, table => {
      table.string('legacy')
      table.index(['legacy'], 'idx_lock_legacy')
    })
    await db(tableName).where({ note: 'Row 0' }).update({ parent_id: -1 })
    const desired = { structure: { ...constrained.structure, label: { type: 'string' } }, ...additions.index, ...additions.check }
    const options = { idProperty: idColumn, dialect: 'pg', online: true, allowDropColumns: true, allowDropIndexes: true }
    const migration = loadMigration(generateKnexMigrationDiff(tableName, await snapshot(), desired, options).migration)
    // The short transaction (index and column dropped, column and NOT VALID check added) commits; the validation fails.
    await assert.rejects(migration.up(db), { code: '23514' })
    await db(tableName).where({ note: 'Row 0' }).update({ parent_id: 1 })
    await migration.up(db)
    assert.deepEqual((await db('pg_constraint').where({ conname: 'ck_lock_parent' }).select('convalidated')).map(row => row.convalidated), [true])
    const after = generateKnexMigrationDiff(tableName, await snapshot(), desired, options)
    for (const [key, entries] of Object.entries(after.plan)) if (key !== 'warnings') assert.deepEqual(entries, [], key)
    await assert.rejects(db(tableName).insert({ note: 'Negative', parent_id: -1 }), { code: '23514' })
  })

  it('names the table copy MySQL makes when another change restates a single-precision float column', { skip: databaseClient !== 'mysql2' && 'PostgreSQL alters only what differs, and SQLite stores every REAL as a double: npm run test:databases:mariadb runs it' }, async () => {
    // Knex's float(8,2), which earlier versions made for number fields; the field now also declares a default.
    const desired = { structure: { amount: { type: 'number', defaultTo: 0 } } }
    const copied = []
    const warnings = []
    for (const size of SIZES) {
      await db.schema.dropTableIfExists(tableName)
      await db.schema.createTable(tableName, table => {
        table.increments(idColumn).primary()
        table.float('amount')
      })
      const rows = Array.from({ length: size }, (_, index) => ({ amount: index + 0.5 }))
      for (let start = 0; start < rows.length; start += 250) await db(tableName).insert(rows.slice(start, start + 250))
      const change = generateKnexMigrationDiff(tableName, await snapshot(), desired, { idProperty: idColumn, dialect: databaseClient })
      assert.deepEqual(change.plan.alterColumns.map(column => column.name), ['amount'])
      warnings.push(change.warnings.filter(warning => warning.includes("'amount'")).join('\n'))
      copied.push(await mysqlRowsCopied(knex => loadMigration(change.migration).up(knex)))
    }
    assert.ok(copied[0] < copied[1] && copied[1] >= SIZES[1], `the MODIFY copies every row: ${JSON.stringify(copied)}`)
    for (const warning of warnings) assert.match(warning, /writes wait/)
  })

  it('replaces a changed MySQL unique index in one statement, so no duplicate lands between its drop and its add', { skip: databaseClient !== 'mysql2' && 'MySQL commits each DDL statement on its own; PostgreSQL and SQLite run the migration in one transaction: npm run test:databases:mariadb runs it' }, async () => {
    const before = { ...initialSchema, indexes: [{ name: 'uq_lock_role_note', columns: ['role', 'note'], unique: true }] }
    const desired = { ...initialSchema, indexes: [{ name: 'uq_lock_role_note', columns: ['note'], unique: true }] }
    await create(before)
    await db(tableName).insert({ role: 'Owner', note: 'Shared' })
    const change = generateKnexMigrationDiff(tableName, await snapshot(), desired, { idProperty: idColumn, dialect: databaseClient })
    assert.deepEqual(change.plan.dropIndexes.map(index => index.name), ['uq_lock_role_note'])
    // After each statement the migration awaits, another writer tries a row the new index refuses.
    const attempts = []
    const writeBetweenStatements = async () => {
      try {
        await db(tableName).insert({ role: 'Member', note: 'Shared' })
        attempts.push('inserted')
      } catch (error) {
        attempts.push(error.code)
      }
    }
    const afterEach = thenable => {
      const then = thenable.then.bind(thenable)
      thenable.then = (resolve, reject) => then(async value => { await writeBetweenStatements(); return value }).then(resolve, reject)
      return thenable
    }
    const bound = (target, key) => {
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    }
    const stepping = new Proxy(db, {
      get (target, key) {
        if (key === 'raw') return (...args) => afterEach(target.raw(...args))
        if (key === 'schema') {
          const schema = target.schema
          return new Proxy(schema, { get: (builder, method) => method === 'alterTable' ? (...args) => afterEach(builder.alterTable(...args)) : bound(builder, method) })
        }
        return bound(target, key)
      }
    })
    await loadMigration(change.migration).up(stepping)
    assert.ok(attempts.length > 0)
    assert.deepEqual([...new Set(attempts)], ['ER_DUP_ENTRY'])
    const index = (await snapshot()).indexes.find(entry => entry.name === 'uq_lock_role_note')
    assert.deepEqual([index.columns, index.unique], [['note'], true])
  })

  // The session's own lock wait setting, as each database names it.
  const lockWaitSetting = async queryable => {
    if (databaseClient === 'pg') return (await queryable.raw("select current_setting('lock_timeout') as value")).rows[0].value
    if (databaseClient === 'mysql2') return String((await queryable.raw('select @@session.lock_wait_timeout as value'))[0][0].value)
    return String((await queryable.raw('PRAGMA busy_timeout'))[0].timeout)
  }
  // The setting of every connection the pool holds, so one a run left changed is found whichever it was.
  const pooledLockWaitSettings = async () => {
    const connections = await Promise.all(Array.from({ length: db.client.pool.max }, () => db.client.acquireConnection()))
    try {
      return await Promise.all(connections.map(connection => lockWaitSetting({ raw: (...args) => db.raw(...args).connection(connection) })))
    } finally {
      await Promise.all(connections.map(connection => db.client.releaseConnection(connection)))
    }
  }

  it('refuses a lockTimeout that is not a positive whole number of milliseconds, before any change', async () => {
    await create(initialSchema)
    const fields = { structure: { note: { type: 'string', required: true, defaultTo: 'Changed' } } }
    for (const lockTimeout of [0, -1, 1.5, '5000', null]) {
      const message = 'lockTimeout must be a positive whole number of milliseconds.'
      await assert.rejects(alterKnexFields(db, tableName, fields, { idProperty: idColumn, lockTimeout }), { name: 'TypeError', message })
      assert.throws(() => generateKnexMigrationDiff(tableName, {}, initialSchema, { idProperty: idColumn, dialect: databaseClient, lockTimeout }), { name: 'TypeError', message })
    }
    assert.throws(() => generateKnexMigrationDiff(tableName, {}, initialSchema, { idProperty: idColumn, lockTimeout: 100 }), {
      name: 'TypeError', message: 'lockTimeout needs the target dialect: pass dialect, or diff a snapshot that names it.'
    })
    await db(tableName).insert({ role: 'Owner' })
    assert.equal((await db(tableName).first()).note, '')
    // With no lockTimeout the migration sets nothing.
    const plain = generateKnexMigrationDiff(tableName, await snapshot(), { structure: { ...initialSchema.structure, ...fields.structure } }, { idProperty: idColumn, dialect: databaseClient })
    assert.doesNotMatch(plain.migration, /lock_timeout|lock_wait_timeout|busy_timeout|isTransaction/)
  })

  it('makes a migration that waits longer than lockTimeout for a lock fail, and puts the session setting back', { skip: databaseClient === 'better-sqlite3' && 'SQLite has one connection here, so nothing else can hold its lock: PostgreSQL and MariaDB only, npm run test:databases:proven runs it' }, async () => {
    await create(initialSchema)
    const fields = { structure: { note: { type: 'string', required: true, defaultTo: 'Changed' } } }
    // MariaDB counts lock_wait_timeout in whole seconds.
    const lockTimeout = databaseClient === 'pg' ? 200 : 1000
    const desired = { structure: { ...initialSchema.structure, ...fields.structure } }
    const change = generateKnexMigrationDiff(tableName, await snapshot(), desired, { idProperty: idColumn, dialect: databaseClient, lockTimeout })
    const lockTimedOut = error => causesOf(error).some(cause => ['55P03', 'ER_LOCK_WAIT_TIMEOUT'].includes(cause?.code))
    const runs = {
      alterKnexFields: () => alterKnexFields(db, tableName, fields, { idProperty: idColumn, lockTimeout }),
      migration: () => loadMigration(change.migration).up(db),
      'migration in a transaction': () => db.transaction(trx => loadMigration(change.migration).up(trx))
    }
    if (databaseClient === 'pg') {
      const online = generateKnexMigrationDiff(tableName, await snapshot(), { ...desired, ...additions.index }, { idProperty: idColumn, dialect: 'pg', lockTimeout, online: true })
      runs['online migration'] = () => loadMigration(online.migration).up(db)
    }
    const pooled = await pooledLockWaitSettings()
    const waited = {}
    for (const [name, run] of Object.entries(runs)) {
      // Another transaction reads the table, so the ALTER waits for it to finish; it gives up after 5 s.
      const blocker = await db.transaction()
      await blocker(tableName).first()
      const release = setTimeout(() => blocker.rollback().catch(() => {}), 5000)
      const started = Date.now()
      try {
        await assert.rejects(run(), lockTimedOut, name)
        waited[name] = Date.now() - started
      } finally {
        clearTimeout(release)
        if (!blocker.isCompleted()) await blocker.rollback()
      }
      assert.deepEqual(await pooledLockWaitSettings(), pooled, `${name} left a pooled connection's setting changed`)
    }
    for (const [name, elapsed] of Object.entries(waited)) assert.ok(elapsed < 4000, `${name} gave up after ${elapsed} ms`)
    await db(tableName).insert({ role: 'Owner' })
    assert.equal((await db(tableName).first()).note, '')

    // Unblocked, both change the table, and a caller's transaction keeps its own setting.
    await db.transaction(async trx => {
      const before = await lockWaitSetting(trx)
      await alterKnexFields(trx, tableName, fields, { idProperty: idColumn, lockTimeout })
      assert.equal(await lockWaitSetting(trx), before)
    }).catch(error => {
      if (databaseClient === 'pg') throw error
      assert.match(error.message, /cannot run in a caller transaction/)
    })
    if (databaseClient !== 'pg') await alterKnexFields(db, tableName, fields, { idProperty: idColumn, lockTimeout })
    assert.deepEqual(await pooledLockWaitSettings(), pooled)
    await db(tableName).insert({ role: 'Owner' })
    assert.equal((await db(tableName).orderBy(idColumn, 'desc').first()).note, 'Changed')
    const statements = await captureStatements(() => db.transaction(trx => loadMigration(change.migration).up(trx)))
    assert.ok(statements.some(({ sql }) => /lock_timeout|lock_wait_timeout/.test(sql)), statements.map(({ sql }) => sql).join('\n'))
  })

  it('puts the lock wait setting back when lockTimeout\'s migration or alteration refuses before changing anything', async () => {
    await create(initialSchema)
    await db(tableName).insert([{ role: 'Owner', note: 'Shared' }, { role: 'Member', note: 'Shared' }])
    const unique = { ...initialSchema, indexes: [{ name: 'uq_lock_note', columns: ['note'], unique: true }] }
    const { up } = loadMigration(generateKnexMigrationDiff(tableName, await snapshot(), unique, { idProperty: idColumn, dialect: databaseClient, lockTimeout: 1000 }).migration)
    const refused = /break constraints this migration adds/
    const pooled = await pooledLockWaitSettings()
    // A caller's transaction that goes on after the refusal keeps its own setting.
    await db.transaction(async trx => {
      const before = await lockWaitSetting(trx)
      await assert.rejects(up(trx), refused)
      assert.equal(await lockWaitSetting(trx), before)
    })
    await assert.rejects(up(db), refused)
    await assert.rejects(alterKnexFields(db, tableName, { structure: { missing: { type: 'string' } } }, { idProperty: idColumn, lockTimeout: 1000 }), /Cannot alter missing column 'missing'/)
    assert.deepEqual(await pooledLockWaitSettings(), pooled)
    assert.deepEqual(await db(tableName).orderBy(idColumn).pluck('note'), ['Shared', 'Shared'])
  })

  it('sets SQLite\'s busy_timeout for a migration given lockTimeout, then puts it back', { skip: databaseClient !== 'better-sqlite3' && 'SQLite only; PostgreSQL and MariaDB are covered by the lock wait case above' }, async () => {
    await create(initialSchema)
    const before = await lockWaitSetting(db)
    const fields = { structure: { note: { type: 'string', required: true, defaultTo: 'Changed' } } }
    const desired = { structure: { ...initialSchema.structure, ...fields.structure } }
    const change = generateKnexMigrationDiff(tableName, await snapshot(), desired, { idProperty: idColumn, dialect: databaseClient, lockTimeout: 250 })
    for (const run of [
      () => alterKnexFields(db, tableName, fields, { idProperty: idColumn, lockTimeout: 250 }),
      () => loadMigration(change.migration).up(db)
    ]) {
      const statements = await captureStatements(run)
      assert.ok(statements.some(({ sql }) => /^PRAGMA busy_timeout = 250$/i.test(sql)), statements.map(({ sql }) => sql).join('\n'))
      assert.equal(await lockWaitSetting(db), before)
    }
    await db(tableName).insert({ role: 'Owner' })
    assert.equal((await db(tableName).first()).note, 'Changed')
  })

  it('changes only the default of a required enum column without reading the rows under a blocking lock', { skip: unsupported }, async () => {
    const counts = []
    for (const size of SIZES) {
      await db.schema.dropTableIfExists(tableName)
      await create(initialSchema)
      await seed(size)
      const fields = { role: { ...role, defaultTo: 'Owner' } }
      counts.push(databaseClient === 'pg'
        ? await pgRowsReadWhileWritesWait(trx => alterKnexFields(trx, tableName, { structure: fields }, { idProperty: idColumn }))
        : await mysqlRowsCopied(knex => alterKnexFields(knex, tableName, { structure: fields }, { idProperty: idColumn })))
    }
    assert.deepEqual(counts, [0, 0], 'rows read while writers wait, at 5 and 500 rows')
    await alterKnexFields(db, tableName, { structure: { role: { ...role, defaultTo: 'Owner' } } }, { idProperty: idColumn })
    await db(tableName).insert({ note: 'New' })
    assert.equal((await db(tableName).where({ note: 'New' }).first()).role, 'Owner')
    await assert.rejects(db(tableName).insert({ role: 'Invalid', note: 'Refused' }))
    await assert.rejects(db(tableName).insert({ role: null, note: 'Refused' }))
  })

  it('generates a default-only alteration that reads no rows under a blocking lock', { skip: unsupported }, async () => {
    const counts = []
    const desired = { structure: { ...initialSchema.structure, note: { type: 'string', required: true, defaultTo: 'Empty' } } }
    for (const size of SIZES) {
      await db.schema.dropTableIfExists(tableName)
      await create(initialSchema)
      await seed(size)
      const change = generateKnexMigrationDiff(tableName, await snapshot(), desired, { idProperty: idColumn, dialect: databaseClient })
      assert.deepEqual(change.plan.alterColumns.map(column => column.name), ['note'])
      const { up } = loadMigration(change.migration)
      counts.push(databaseClient === 'pg' ? await pgRowsReadWhileWritesWait(trx => up(trx)) : await mysqlRowsCopied(knex => up(knex)))
    }
    assert.deepEqual(counts, [0, 0], 'rows read while writers wait, at 5 and 500 rows')
    const change = generateKnexMigrationDiff(tableName, await snapshot(), desired, { idProperty: idColumn, dialect: databaseClient })
    await loadMigration(change.migration).up(db)
    await db(tableName).insert({ role: 'Owner' })
    assert.equal((await db(tableName).where({ role: 'Owner' }).orderBy(idColumn, 'desc').first()).note, 'Empty')
    await assert.rejects(db(tableName).insert({ role: 'Owner', note: null }))
    const after = generateKnexMigrationDiff(tableName, await snapshot(), desired, { idProperty: idColumn, dialect: databaseClient })
    assert.deepEqual(after.plan.alterColumns, [])
  })
})
