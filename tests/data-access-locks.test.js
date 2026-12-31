import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import knexLib from 'knex'
import {
  RestApiBulkWriteUnsupportedError,
  RestApiLockOutsideTransactionError,
  RestApiRecordsNotFoundError,
  RestApiRowLimitError,
  RestApiValidationError,
  createSystemContext
} from '../index.js'
import { storageMode } from './helpers/storage-mode.js'
import { databaseClient } from './helpers/test-database.js'
import { connectionId, waitForLockWait } from './helpers/lock-wait.js'
import { NOWAIT_MYSQL_CODE, holdManagedTransaction } from './helpers/transaction-completion.js'
import { addLedgerResources, createDataAccessFixture, seedLedger, workspaceA, workspaceB } from './fixtures/data-access-api.js'
import { causesOf, refusalOf, refusedAt, writeConflict } from './helpers/test-utils.js'

// An error of Class among the error's causes, holding what `holds` checks when given.
const isA = (Class, holds = () => true) => error => causesOf(error).some(reason => reason instanceof Class && holds(reason))
const serverDatabase = databaseClient !== 'better-sqlite3'
const tableOnly = storageMode.only('knex', 'locks need table storage')
// The refusal a NOWAIT locking read gets for a row another transaction holds.
const lockBusy = error => error?.code === '55P03' || NOWAIT_MYSQL_CODE.test(error?.code ?? '')

describe(`Row locks and claims (${storageMode.mode})`, tableOnly, () => {
  let fixture
  before(async () => {
    fixture = await createDataAccessFixture({ databaseOptions: { maxConnections: 4 } })
    await addLedgerResources(fixture, ['da_areas', 'da_queue_jobs'])
    // A filtering hook that reads from a derived table instead of the table.
    await fixture.api.customize({
      hooks: {
        knexQueryFiltering: {
          functionName: 'locks-derived-table',
          handler: ({ context }) => {
            if (!context.deriveTable || !context.knexQuery) return
            const { query, db, tableName } = context.knexQuery
            context.knexQuery.query = db.from(query.clone().as(tableName))
          }
        }
      }
    })
  })
  after(async () => { await fixture?.close() })

  const seedJobs = async () => {
    await seedLedger(fixture)
    await fixture.seed('da_jobs', [
      { id: '1', state: 'queued', priority: 1, workspace_id: 'ws-a', account_id: 1 },
      { id: '2', state: 'queued', priority: 5, workspace_id: 'ws-a', account_id: 1 },
      { id: '3', state: 'queued', priority: 3, workspace_id: 'ws-a', account_id: 2 },
      { id: '4', state: 'done', priority: 9, workspace_id: 'ws-a', account_id: 1 },
      { id: '5', state: 'queued', priority: 4, workspace_id: 'ws-a', account_id: 1 },
      { id: '6', state: 'queued', priority: 8, workspace_id: 'ws-b', account_id: 3 }
    ])
  }

  it('refuses to lock outside a transaction', async () => {
    await seedLedger(fixture)
    const entries = fixture.api.resources.da_entries
    await assert.rejects(entries.lockByIds({ ids: ['1'] }, workspaceA()), isA(RestApiLockOutsideTransactionError))
    await assert.rejects(fixture.api.resources.da_jobs.claim({}, workspaceA()), isA(RestApiLockOutsideTransactionError))
  })

  it('locks the visible rows in id order and returns them as the lock read them', async () => {
    await seedLedger(fixture)
    const entries = fixture.api.resources.da_entries
    await fixture.api.transaction(async transaction => {
      const locked = await entries.lockByIds({ ids: ['3', '1', '2'], transaction }, workspaceA())
      assert.deepEqual(locked.data.map(record => [String(record.id), record.code]), [['1', 'E1'], ['2', 'E2'], ['3', 'E3']])
      assert.equal(String(locked.data[0].account.id), '1')

      const sparse = await entries.lockByIds({ ids: ['1'], transaction, queryParams: { fields: { da_entries: 'amount' } }, format: 'jsonapi' }, workspaceA())
      assert.deepEqual(Object.keys(sparse.data[0].attributes), ['amount'])

      // 4 is hidden by the row policy, 7 belongs to ws-b.
      await assert.rejects(entries.lockByIds({ ids: ['1', '4'], transaction }, workspaceA()), isA(RestApiRecordsNotFoundError))
      await assert.rejects(entries.lockByIds({ ids: ['1', '7'], transaction }, workspaceA()), isA(RestApiRecordsNotFoundError))
      const skipped = await entries.lockByIds({ ids: ['1', '4', '7'], transaction, missing: 'skip' }, workspaceA())
      assert.deepEqual(skipped.data.map(record => String(record.id)), ['1'])
      const theirs = await entries.lockByIds({ ids: ['7'], transaction }, workspaceB())
      assert.deepEqual(theirs.data.map(record => String(record.id)), ['7'])
      const all = await entries.lockByIds({ ids: ['4', '7'], transaction }, createSystemContext('ledger close'))
      assert.equal(all.data.length, 2)
      await assert.rejects(entries.lockByIds({ ids: ['1'], transaction, queryParams: { filters: { status: 'open' } } }, workspaceA()), isA(RestApiValidationError))
    })
  })

  it('locks 10 and 200 rows with the same statements', async () => {
    await seedLedger(fixture, { entriesPerAccount: 200 })
    const entries = fixture.api.resources.da_entries
    const lock = count => fixture.measure(() => fixture.api.transaction(transaction =>
      entries.lockByIds({ ids: Array.from({ length: count }, (_, index) => String(index + 1)), transaction }, workspaceA())))
    const small = await lock(10)
    const large = await lock(200)
    assert.equal(small.result.data.length, 10)
    assert.equal(large.result.data.length, 200)
    assert.equal(large.statements, small.statements, `10 rows: ${small.sql.join(' | ')}\n200 rows: ${large.sql.join(' | ')}`)
  })

  // The rows above all link account 1: here each locked row links an account of its own, so the
  // lock read's link check names 10 and 200 distinct targets.
  it('locks 10 and 200 rows linking as many distinct accounts with the same statements', async () => {
    const lock = async count => {
      await fixture.reset()
      const ids = Array.from({ length: count }, (_, index) => String(index + 1))
      await fixture.seed('da_accounts', ids.map(id => ({ id, name: `Account ${id}`, workspace_id: 'ws-a', access_group: 'g1' })))
      await fixture.seed('da_entries', ids.map(id => ({ id, code: `E${id}`, amount: 10, status: 'open', workspace_id: 'ws-a', access_group: 'g1', account_id: Number(id), lock_version: 0 })))
      return fixture.measure(() => fixture.api.transaction(transaction => fixture.api.resources.da_entries.lockByIds({ ids, transaction }, workspaceA())))
    }
    const small = await lock(10)
    const large = await lock(200)
    for (const [count, { result }] of [[10, small], [200, large]]) {
      assert.deepEqual(result.data.map(record => [String(record.id), String(record.account?.id)]), Array.from({ length: count }, (_, index) => [String(index + 1), String(index + 1)]))
    }
    assert.equal(large.statements, small.statements, `10 accounts: ${small.sql.join(' | ')}\n200 accounts: ${large.sql.join(' | ')}`)
  })

  it('holds the lock against other transactions', { skip: !serverDatabase && 'SQLite has one writer; its locks are scoped reads' }, async () => {
    await seedLedger(fixture)
    const entries = fixture.api.resources.da_entries
    await fixture.api.transaction(async transaction => {
      await entries.lockByIds({ ids: ['1', '2'], transaction }, workspaceA())
      await assert.rejects(fixture.knex.transaction(other => other('da_entries').where({ id: 1 }).forUpdate().noWait().select('id')), lockBusy)
      const free = await fixture.knex.transaction(other => other('da_entries').where({ id: 3 }).forUpdate().noWait().select('id'))
      assert.equal(free.length, 1)
    })
  })

  it('reads the latest committed row, not the transaction snapshot', { skip: !serverDatabase && 'needs a second connection' }, async () => {
    await seedLedger(fixture)
    const entries = fixture.api.resources.da_entries
    await fixture.api.transaction(async transaction => {
      const before = await entries.get({ id: '1', transaction }, workspaceA())
      assert.equal(Number(before.amount), 10)
      await fixture.knex('da_entries').where({ id: 1 }).update({ amount: 555 })
      const [locked] = (await entries.lockByIds({ ids: ['1'], transaction }, workspaceA())).data
      assert.equal(Number(locked.amount), 555)
    })
  })

  // The lock's first statement must be the locking read: a plain read before it
  // would fix a REPEATABLE READ snapshot (MySQL, MariaDB) before the wait, so the
  // transaction would miss what the lock holder committed meanwhile.
  const isMysql = databaseClient === 'mysql2'

  // B starts its lock while A holds the rows; A writes and commits while B waits.
  const whileWaiting = async ({ hold, waiter, write, snapshotIsolation }) => {
    let reportWaiter
    const waiterId = new Promise(resolve => { reportWaiter = resolve })
    let second
    await fixture.api.transaction(async first => {
      await hold(first)
      second = fixture.api.transaction(async transaction => {
        if (snapshotIsolation) await transaction.raw(`SET SESSION innodb_snapshot_isolation = ${snapshotIsolation}`)
        try {
          reportWaiter(await connectionId(transaction))
          return await waiter(transaction)
        } finally {
          if (snapshotIsolation) await transaction.raw('SET SESSION innodb_snapshot_isolation = DEFAULT')
        }
      })
      await waitForLockWait(fixture.knex, await waiterId, second)
      await write(first)
    })
    return second
  }
  const newEntry = (id, attributes = {}) => ({ id, code: `W${id}`, amount: 1, status: 'open', workspace_id: 'ws-a', access_group: 'g1', account_id: 1, ...attributes })
  // The innodb_snapshot_isolation a case sets, which only MariaDB has. MySQL reads as MariaDB does with it OFF, so
  // its OFF case runs without setting it and its ON case is skipped (null).
  const snapshotSetting = async (t, snapshotIsolation) => {
    if (!snapshotIsolation) return undefined
    try {
      await fixture.knex.raw('SELECT @@innodb_snapshot_isolation')
      return snapshotIsolation
    } catch {
      if (snapshotIsolation === 'OFF') return undefined
      t.skip('the server has no innodb_snapshot_isolation')
      return null
    }
  }

  for (const snapshotIsolation of isMysql ? ['OFF', 'ON'] : [undefined]) {
    const name = snapshotIsolation ? ` (innodb_snapshot_isolation ${snapshotIsolation})` : ''
    it(`lockByIds sees what the lock holder committed while it waited${name}`, { skip: !serverDatabase && 'SQLite has one writer' }, async t => {
      const setting = await snapshotSetting(t, snapshotIsolation)
      if (setting === null) return
      await seedLedger(fixture)
      const accounts = fixture.api.resources.da_accounts
      const { account, entry } = await whileWaiting({
        snapshotIsolation: setting,
        hold: first => accounts.lockByIds({ ids: ['1'], transaction: first }, workspaceA()),
        write: async first => {
          await first('da_entries').insert(newEntry(100))
          await first('da_accounts').where({ id: 1 }).update({ name: 'A renamed' })
        },
        waiter: async transaction => {
          const [account] = (await accounts.lockByIds({ ids: ['1'], transaction }, workspaceA())).data
          return { account, entry: await transaction('da_entries').where({ id: 100 }).first() }
        }
      })
      assert.equal(account.name, 'A renamed')
      assert.equal(Number(entry?.account_id), 1, 'a plain read after the lock sees the row the holder committed')
    })
  }

  it('lockWhere locks the visible rows the filters select, in id order', async () => {
    await seedLedger(fixture)
    await fixture.knex('da_entries').whereIn('id', [3, 1, 4, 7]).update({ status: 'held' })
    const entries = fixture.api.resources.da_entries
    await assert.rejects(entries.lockWhere({ filters: { status: 'held' } }, workspaceA()), isA(RestApiLockOutsideTransactionError))
    await fixture.api.transaction(async transaction => {
      // 4 is hidden by the row policy, 7 belongs to ws-b.
      const locked = await entries.lockWhere({ filters: { status: 'held' }, transaction }, workspaceA())
      assert.deepEqual(locked.data.map(record => [String(record.id), record.code]), [['1', 'E1'], ['3', 'E3']])
      const sparse = await entries.lockWhere({ filters: { status: 'held' }, transaction, queryParams: { fields: { da_entries: 'amount' } }, format: 'jsonapi' }, workspaceB())
      assert.deepEqual(sparse.data.map(record => [String(record.id), Object.keys(record.attributes)]), [['7', ['amount']]])
      assert.deepEqual((await entries.lockWhere({ filters: { status: 'none' }, transaction }, workspaceA())).data, [])
      await assert.rejects(entries.lockWhere({ filters: { label: 'x' }, transaction }, workspaceA()), isA(RestApiValidationError))
      await assert.rejects(
        fixture.api.resources.da_jobs.lockWhere({ filters: { state: 'queued' }, transaction }, { ...workspaceA(), joinPolicy: true }),
        isA(RestApiValidationError, reason => JSON.stringify(reason.details).includes('lock_single_table'))
      )
    })
  })

  it('lockWhere with sort or limit locks the rows in sort order, then id, and takes the first limit of them', async () => {
    await seedLedger(fixture)
    const entries = fixture.api.resources.da_entries
    const ids = document => document.data.map(record => String(record.id))
    const refused = isA(RestApiBulkWriteUnsupportedError, reason => /index/.test(reason.message + JSON.stringify(reason.details)))
    const locked = []
    const record = query => { if (/for update/i.test(query.sql)) locked.push(query) }
    await fixture.api.transaction(async transaction => {
      const lock = params => entries.lockWhere({ filters: { status: 'open' }, transaction, ...params }, workspaceA())
      fixture.knex.on('query', record)
      try {
        // 4 to 6 are hidden by the row policy, 7 to 9 belong to ws-b.
        assert.deepEqual(ids(await lock({ sort: ['-code'] })), ['3', '2', '1'])
      } finally { fixture.knex.removeListener('query', record) }
      assert.deepEqual(ids(await lock({ sort: ['-code'], limit: 2 })), ['3', '2'])
      // An equality on each column of a unique key, with limit: 1, is its one row.
      assert.deepEqual(ids(await entries.lockWhere({ filters: { code: 'E2' }, limit: 1, transaction }, workspaceA())), ['2'])
      for (const params of [{ limit: 0 }, { limit: 1001 }, { limit: 1.5 }, { limit: '1' }, { sort: 'code' }, { sort: ['nope'] }, { sort: ['-'] }]) {
        await assert.rejects(lock(params), isA(RestApiValidationError), JSON.stringify(params))
      }
      if (!isMysql) {
        // A limit alone takes the lowest ids, and the sort's directions may differ.
        assert.deepEqual(ids(await lock({ limit: 2 })), ['1', '2'])
        assert.deepEqual(ids(await lock({ sort: ['access_group', '-amount'] })), ['3', '2', '1'])
      }
    })
    if (!isMysql) return
    // InnoDB locks rows in the order it reads them, so the ordered read reads the index in that order, with no sort.
    const [plan] = await fixture.knex.raw(`explain ${locked[0].sql.replace(/ for update$/i, '')}`, locked[0].bindings)
    assert.match(locked[0].sql, /force index/)
    assert.ok(plan.every(row => !/filesort/i.test(row.Extra ?? '')), JSON.stringify(plan))
    const lock = params => fixture.api.transaction(transaction => entries.lockWhere({ filters: { status: 'open' }, transaction, ...params }, workspaceA()))
    // After workspace_id, the unique index holds code: no order by id alone, nor mixed directions.
    await assert.rejects(lock({ limit: 2 }), refused)
    await assert.rejects(lock({ sort: ['code', '-amount'] }), refused)
    // A descending key part keeps the rows in the other order.
    await fixture.knex.raw('create index da_entries_ws_amount_desc on da_entries (workspace_id, amount desc)')
    try {
      await assert.rejects(lock({ sort: ['amount'] }), refused)
    } finally { await fixture.knex.raw('drop index da_entries_ws_amount_desc on da_entries') }
    // An index that holds both sorted columns reads them one way only, forward or backward.
    await fixture.knex.raw('create index da_entries_ws_group_amount on da_entries (workspace_id, access_group, amount)')
    try {
      await assert.rejects(lock({ sort: ['access_group', '-amount'] }), refused)
      assert.deepEqual(ids(await lock({ sort: ['-access_group', '-amount'] })), ['3', '2', '1'])
    } finally { await fixture.knex.raw('drop index da_entries_ws_group_amount on da_entries') }
    // An index that fixes status reads in id order after it.
    await fixture.knex.raw('create index da_entries_ws_status on da_entries (workspace_id, status)')
    try {
      assert.deepEqual(ids(await lock({ limit: 2 })), ['1', '2'])
    } finally { await fixture.knex.raw('drop index da_entries_ws_status on da_entries') }
  })

  it('lockWhere with sort takes its locks in sort order', { skip: !serverDatabase && 'SQLite has one writer' }, async () => {
    await seedLedger(fixture)
    const entries = fixture.api.resources.da_entries
    const free = id => fixture.knex.transaction(probe => probe('da_entries').where({ id }).forUpdate().noWait())
      .then(() => 'free', error => { if (lockBusy(error)) return 'held'; throw error })
    // While another transaction holds E1, a lockWhere waits for it at the first
    // row it locks in its order: in descending code order it holds E3 and E2 by then.
    const heldWhileWaiting = async sort => {
      let reportWaiter
      const waiterId = new Promise(resolve => { reportWaiter = resolve })
      let second
      let held
      await fixture.api.transaction(async first => {
        await entries.lockByIds({ ids: ['1'], transaction: first }, workspaceA())
        second = fixture.api.transaction(async transaction => {
          reportWaiter(await connectionId(transaction))
          return entries.lockWhere({ filters: { status: 'open' }, transaction, ...(sort ? { sort } : {}) }, workspaceA())
        })
        await waitForLockWait(fixture.knex, await waiterId, second)
        held = [await free(3), await free(2)]
      })
      return { held, locked: (await second).data.map(record => String(record.id)) }
    }
    assert.deepEqual(await heldWhileWaiting(['-code']), { held: ['held', 'held'], locked: ['3', '2', '1'] })
    assert.deepEqual(await heldWhileWaiting(), { held: ['free', 'free'], locked: ['1', '2', '3'] })
  })

  // InnoDB locks every row a locking read examines. An index that starts with the ownership column and covers the
  // columns read (an index on the owner and code covers code; every secondary index covers an id-only read) can be read
  // for the owner's whole range, the other ids dropped after their rows were locked.
  it('lockByIds holds the listed rows alone, also where an ownership index covers what it reads (MySQL and MariaDB read the primary key)', { skip: !serverDatabase && 'SQLite takes no row locks' }, async t => {
    // da_areas: an owner's areas, with no links and no row policy, so a read of the code reads only columns the index holds.
    const areas = fixture.api.resources.da_areas
    const free = id => fixture.knex.transaction(probe => probe('da_areas').where({ id }).forUpdate().noWait())
      .then(() => true, error => { if (lockBusy(error)) return false; throw error })
    // Both table sizes are measured before anything is asserted, so a failure shows the evidence of each.
    const seen = []
    for (const size of [4, 400]) {
      await fixture.knex('da_areas').del()
      for (let start = 0; start < size; start += 200) {
        await fixture.knex('da_areas').insert(Array.from({ length: Math.min(200, size - start) }, (_, index) => ({ workspace_id: 'ws-a', code: `A${start + index}` })))
      }
      await fixture.knex('da_areas').insert({ workspace_id: 'ws-b', code: 'B0' })
      if (isMysql) await fixture.knex.raw('analyze table da_areas')
      const owned = (await fixture.knex('da_areas').where({ workspace_id: 'ws-a' }).orderBy('id').select('id')).map(row => String(row.id))
      const [other] = (await fixture.knex('da_areas').where({ workspace_id: 'ws-b' }).select('id')).map(row => String(row.id))
      // Locking the first and third: probe the owner's first four rows, its last and the other owner's row.
      const listed = [owned[2], owned[0]]
      const probed = [...new Set([...owned.slice(0, 4), owned.at(-1), other])]
      for (const fieldset of ['code', '']) {
        const label = `${owned.length} rows of the owner, fields '${fieldset}'`
        const statements = []
        const record = query => { if (/ for update$/i.test(query.sql) && query.sql.includes('`da_areas`')) statements.push(query) }
        const held = []
        fixture.knex.on('query', record)
        try {
          await fixture.api.transaction(async transaction => {
            const locked = await areas.lockByIds({ ids: listed, transaction, queryParams: { fields: { da_areas: fieldset } } }, workspaceA())
            assert.deepEqual(locked.data.map(row => String(row.id)), [owned[0], owned[2]], label)
            for (const id of probed) if (!(await free(id))) held.push(id)
          })
        } finally { fixture.knex.removeListener('query', record) }
        const result = { label, expected: [owned[0], owned[2]], held }
        if (isMysql) {
          const [lockRead] = statements
          const [plan] = await fixture.knex.raw(`explain ${lockRead.sql.replace(/ for update$/i, '')}`, lockRead.bindings)
          const read = plan.find(row => row.table === 'da_areas')
          Object.assign(result, { sql: lockRead.sql, key: read.key, plan })
          t.diagnostic(`${label}: held ${held.length} of the ${probed.length} probed; plan ${read.type} ${read.key} rows ${read.rows} ${read.Extra ?? ''}`)
        } else {
          t.diagnostic(`${label}: held ${held.length} of the ${probed.length} probed`)
        }
        seen.push(result)
      }
    }
    for (const { label, expected, held, sql, key, plan } of seen) {
      if (isMysql) {
        assert.match(sql, /from `da_areas` force index \(primary\)/, label)
        assert.equal(key, 'PRIMARY', `${label}: ${JSON.stringify(plan)}`)
      }
      assert.deepEqual(held, expected, label)
    }
  })

  it('lockWhere of one row with limit: 1 sends one statement, as lockByIds does, at any table size', async () => {
    const fields = { da_entries: 'code,amount' }
    const sizes = []
    for (const entriesPerAccount of [3, 300]) {
      await seedLedger(fixture, { entriesPerAccount })
      const entries = fixture.api.resources.da_entries
      const locks = {
        lockByIds: transaction => entries.lockByIds({ ids: ['2'], transaction, queryParams: { fields } }, workspaceA()),
        'lockWhere limit 1': transaction => entries.lockWhere({ filters: { code: 'E2' }, limit: 1, transaction, queryParams: { fields } }, workspaceA()),
        lockWhere: transaction => entries.lockWhere({ filters: { code: 'E2' }, transaction, queryParams: { fields } }, workspaceA()),
        // With the labels linkage, read after the lock.
        'lockByIds with linkage': transaction => entries.lockByIds({ ids: ['2'], transaction }, workspaceA()),
        'lockWhere with linkage': transaction => entries.lockWhere({ filters: { code: 'E2' }, transaction }, workspaceA())
      }
      const counts = {}
      for (const [name, lock] of Object.entries(locks)) {
        // The process reads a MySQL table's indexes once per set of columns: not this measure.
        await fixture.api.transaction(lock)
        counts[name] = await fixture.api.transaction(async transaction => {
          let sent = 0
          const count = query => { if (!/^\s*(begin|commit|rollback|savepoint|release|start transaction)\b/i.test(query.sql)) sent++ }
          fixture.knex.on('query', count)
          try {
            assert.equal((await lock(transaction)).data.length, 1)
          } finally { fixture.knex.removeListener('query', count) }
          return sent
        })
      }
      sizes.push(counts)
    }
    // SQLite's first lock in a transaction takes the write lock first. Without
    // a limit PostgreSQL locks again, for rows that start to match while it
    // waits: that second read is of ids alone, and reads no linkage.
    const one = serverDatabase ? 1 : 2
    const again = databaseClient === 'pg' ? 1 : 0
    const linked = sizes[0]['lockByIds with linkage']
    assert.ok(linked > one, `the linkage is read: ${linked} statements`)
    const expected = { lockByIds: one, 'lockWhere limit 1': one, lockWhere: one + again, 'lockByIds with linkage': linked, 'lockWhere with linkage': linked + again }
    assert.deepEqual(sizes, [expected, expected])
  })

  // On MySQL and MariaDB an id order needs an index that reads in it after the fixed columns.
  const withStatusIndex = async work => {
    if (isMysql) await fixture.knex.raw('create index da_entries_ws_status on da_entries (workspace_id, status)')
    try { return await work() } finally {
      if (isMysql) await fixture.knex.raw('drop index da_entries_ws_status on da_entries')
    }
  }
  const lockPages = async (transaction, limit) => {
    const pages = []
    for (let after; ;) {
      const page = await fixture.api.resources.da_entries.lockWhere({ filters: { status: 'open' }, limit, ...(after === undefined ? {} : { after }), transaction }, workspaceA())
      pages.push(page.data.map(record => String(record.id)))
      if (page.data.length < limit) return pages
      if (pages.length > 10) throw new Error(`lockWhere did not page: ${JSON.stringify(pages.slice(0, 3))}`)
      after = pages.at(-1).at(-1)
    }
  }

  it('lockWhere pages with after in id order, the same statements a page at any size', async () => {
    const sizes = await withStatusIndex(async () => {
      const counts = []
      for (const [entriesPerAccount, limit] of [[25, 10], [250, 100]]) {
        await seedLedger(fixture, { entriesPerAccount })
        // The process reads a MySQL table's indexes once per set of columns: not this measure.
        await fixture.api.transaction(transaction => lockPages(transaction, limit))
        const { result: pages, statements } = await fixture.measure(() => fixture.api.transaction(transaction => lockPages(transaction, limit)))
        // ws-a's visible rows are 1 to entriesPerAccount: the next ids are hidden by the row policy.
        assert.deepEqual(pages.flat(), Array.from({ length: entriesPerAccount }, (_, index) => String(index + 1)))
        counts.push({ pages: pages.map(page => page.length), statements })
      }
      return counts
    })
    assert.deepEqual(sizes.map(size => size.pages), [[10, 10, 5], [100, 100, 50]])
    assert.equal(sizes[1].statements, sizes[0].statements)
    await seedLedger(fixture)
    await fixture.api.transaction(async transaction => {
      const lock = params => fixture.api.resources.da_entries.lockWhere({ filters: { status: 'open' }, transaction, ...params }, workspaceA())
      for (const params of [{ after: '1', sort: ['code'] }, { after: '' }, { after: null }, { after: {} }]) {
        await assert.rejects(lock(params), isA(RestApiValidationError), JSON.stringify(params))
      }
    })
    if (!isMysql) return
    // Pages follow the id, which the unique (workspace_id, code) index does not read in after an amount, with or
    // without a limit.
    for (const limit of [2, undefined]) {
      await assert.rejects(fixture.api.transaction(transaction => fixture.api.resources.da_entries.lockWhere({ filters: { amount: 10 }, limit, after: '1', transaction }, workspaceA())), isA(RestApiBulkWriteUnsupportedError), String(limit))
    }
    // A list filter given one value fixes its column as an equality does, so the (workspace_id, code) index reads
    // that code's rows in id order; given two values it fixes none.
    const byCodes = codes => fixture.api.transaction(transaction => fixture.api.resources.da_entries.lockWhere({ filters: { codes }, limit: 2, after: '1', transaction }, workspaceA()))
    assert.deepEqual((await byCodes(['E2'])).data.map(record => record.code), ['E2'])
    await assert.rejects(byCodes(['E2', 'E3']), isA(RestApiBulkWriteUnsupportedError))
  })

  it('lockWhere without a limit refuses 1,001 matching rows rather than lock the first 1,000 as all of them', async () => {
    // Account 1 is ws-a's visible account: 1,001 open entries the filters select.
    await seedLedger(fixture, { entriesPerAccount: 1001 })
    const entries = fixture.api.resources.da_entries
    await fixture.api.transaction(async transaction => {
      await assert.rejects(entries.lockWhere({ filters: { status: 'open' }, transaction }, workspaceA()), error => {
        const failure = refusalOf(error, RestApiRowLimitError)
        assert.ok(failure, String(error))
        assert.equal(failure.message, "lockWhere on 'da_entries' matched more than 1000 rows; narrow the filters, or lock them in pages with limit (at most 1000) and after")
        assert.deepEqual(failure.details, { resourceType: 'da_entries', rowLimit: 1000, operation: 'lockWhere' })
        return true
      })
    })
    await fixture.api.transaction(async transaction => {
      const locked = await entries.lockWhere({ filters: { status: 'open' }, sort: ['code'], limit: 1000, transaction }, workspaceA())
      assert.equal(locked.data.length, 1000)
    })
  })

  it('lockWhere with after locks the rows committed since the transaction first read', { skip: !serverDatabase && 'needs a second connection' }, async () => {
    await seedLedger(fixture)
    const pages = await withStatusIndex(() => fixture.api.transaction(async transaction => {
      // A plain read first: on MySQL and MariaDB it fixes the transaction's snapshot.
      await fixture.api.resources.da_entries.get({ id: '1', transaction }, workspaceA())
      await fixture.knex('da_entries').insert(newEntry('50'))
      return lockPages(transaction, 2)
    }))
    assert.deepEqual(pages, [['1', '2'], ['3', '50'], []])
  })

  it('lockByIds sorts a list longer than one statement before it chunks it', async () => {
    await seedLedger(fixture)
    // Listed backwards: each statement must still take a contiguous run, lowest first.
    const ids = Array.from({ length: 1003 }, (_, index) => String(1003 - index))
    const chunks = []
    const record = query => {
      const listed = (query.bindings || []).filter(value => /^\d+$/.test(String(value)) && /da_entries/.test(query.sql)).map(Number)
      if (listed.length > 2) chunks.push([Math.min(...listed), Math.max(...listed), listed.length])
    }
    fixture.knex.on('query', record)
    try {
      await fixture.api.transaction(async transaction => {
        const locked = await fixture.api.resources.da_entries.lockByIds({ ids, missing: 'skip', transaction }, workspaceA())
        assert.deepEqual(locked.data.map(row => String(row.id)), ['1', '2', '3'])
      })
    } finally { fixture.knex.removeListener('query', record) }
    assert.deepEqual(chunks.slice(0, 2), [[1, 1000, 1000], [1001, 1003, 3]])
  })

  it('lockWhere on MySQL forces an index that starts with the whole ownership or a filtered column', async () => {
    await seedJobs()
    const mysql = databaseClient === 'mysql2'
    const refused = isA(RestApiBulkWriteUnsupportedError, reason => /index/.test(reason.message + JSON.stringify(reason.details)))
    const jobs = () => fixture.api.transaction(transaction => fixture.api.resources.da_jobs.lockWhere({ filters: { state: 'queued' }, transaction }, workspaceA()))
    const lockSql = []
    const record = query => { if (/for update/i.test(query.sql)) lockSql.push(query.sql) }
    if (!mysql) {
      assert.deepEqual((await jobs()).data.map(item => String(item.id)).sort(), ['1', '2', '3', '5'])
      await fixture.api.transaction(async transaction => {
        assert.equal((await fixture.api.resources.da_entries.lockWhere({ filters: { status: 'open' }, transaction }, createSystemContext('lock every open entry'))).data.length, 9)
      })
      return
    }
    // da_jobs has no index that starts with workspace_id; without ownership
    // conditions the filters must use an index, and status has none.
    await assert.rejects(jobs(), refused)
    await fixture.api.transaction(async transaction => {
      await assert.rejects(fixture.api.resources.da_entries.lockWhere({ filters: { status: 'open' }, transaction }, createSystemContext('lock every open entry')), refused)
    })
    const [[{ version }]] = await fixture.knex.raw('select version() as version')
    const hidden = /mariadb/i.test(version) ? ['ignored', 'not ignored'] : ['invisible', 'visible']
    // The indexes this test adds are dropped whatever happens, so later tests see the fixture's own.
    const added = []
    const addIndex = async (name, columns) => {
      await fixture.knex.raw(`create index ${name} on da_jobs (${columns})`)
      added.push(name)
    }
    const dropIndex = async name => {
      await fixture.knex.raw(`drop index ${name} on da_jobs`)
      added.splice(added.indexOf(name), 1)
    }
    try {
      // A prefix of the owner column, or an index the optimizer may not use, does not count.
      await addIndex('da_jobs_ws_prefix', 'workspace_id(2)')
      await assert.rejects(jobs(), refused)
      await dropIndex('da_jobs_ws_prefix')
      await addIndex('da_jobs_ws', 'workspace_id')
      await fixture.knex.raw(`alter table da_jobs alter index da_jobs_ws ${hidden[0]}`)
      await assert.rejects(jobs(), refused)
      await fixture.knex.raw(`alter table da_jobs alter index da_jobs_ws ${hidden[1]}`)
      fixture.knex.on('query', record)
      try {
        assert.deepEqual((await jobs()).data.map(item => String(item.id)).sort(), ['1', '2', '3', '5'])
        await fixture.api.transaction(transaction => fixture.api.resources.da_entries.lockWhere({ filters: { status: 'open' }, transaction }, workspaceA()))
      } finally { fixture.knex.removeListener('query', record) }
      const [{ name: entriesIndex }] = await fixture.knex('information_schema.statistics')
        .where({ table_schema: fixture.knex.raw('database()'), table_name: 'da_entries', column_name: 'workspace_id', seq_in_index: 1 })
        .select({ name: 'index_name' })
      assert.match(lockSql[0], /from `da_jobs` force index \(`da_jobs_ws`\)/)
      assert.ok(lockSql[1].includes(`from \`da_entries\` force index (\`${entriesIndex}\`)`), lockSql[1])
    } finally {
      for (const name of [...added]) await dropIndex(name)
    }
    const left = await fixture.knex('information_schema.statistics')
      .where({ table_schema: fixture.knex.raw('database()'), table_name: 'da_jobs' }).whereIn('index_name', ['da_jobs_ws', 'da_jobs_ws_prefix']).pluck('index_name')
    assert.deepEqual(left, [], 'the test leaves no index of its own on da_jobs')
  })

  it('lockWhere on MySQL reads the schema once for a client whose settings name a database, and at every call otherwise', { skip: databaseClient !== 'mysql2' && 'MySQL and MariaDB only' }, async () => {
    await seedLedger(fixture)
    const refused = isA(RestApiBulkWriteUnsupportedError, reason => /index/.test(reason.message + JSON.stringify(reason.details)))
    const entries = fixture.api.resources.da_entries
    const lock = transaction => entries.lockWhere({ filters: { status: 'open' }, transaction }, workspaceA())
    // The fixture's client names its database, which each connection of its pool uses.
    const schemaReads = []
    const record = query => { if (/select database\(\)/i.test(query.sql)) schemaReads.push(query.sql) }
    // A new settings object, as a connection provider's refresh brings, starts without a kept schema
    // whatever earlier tests read, so the count does not depend on their order.
    fixture.knex.client.connectionSettings = { ...fixture.knex.client.connectionSettings }
    fixture.knex.on('query', record)
    try {
      await fixture.api.transaction(lock)
      await fixture.api.transaction(lock)
    } finally { fixture.knex.removeListener('query', record) }
    assert.equal(schemaReads.length, 1, schemaReads.join(' | '))
    // A client that names none reads it at each call, so after a USE the call checks that schema's indexes.
    const [[{ name: current }]] = await fixture.knex.raw('select database() as name')
    const other = `${current}_other`
    const unnamed = knexLib({ client: 'mysql2', connection: { ...fixture.knex.client.config.connection, database: undefined }, pool: { min: 0, max: 1 } })
    await fixture.knex.raw('create database ??', [other])
    try {
      // The other schema's da_entries has no index that starts with workspace_id.
      await fixture.knex.raw('create table ??.da_entries (id int primary key)', [other])
      await unnamed.transaction(async transaction => {
        await transaction.raw('use ??', [current])
        await lock(transaction)
        await transaction.raw('use ??', [other])
        await assert.rejects(lock(transaction), refused)
      })
    } finally {
      await unnamed.destroy()
      await fixture.knex.raw('drop database ??', [other])
    }
  })

  it('lockWhere locks a row that starts to match while it waits', { skip: !serverDatabase && 'SQLite has one writer' }, async () => {
    await seedLedger(fixture)
    await fixture.knex('da_entries').where({ id: 1 }).update({ status: 'held' })
    const entries = fixture.api.resources.da_entries
    const held = transaction => entries.lockWhere({ filters: { status: 'held' }, transaction }, workspaceA())
    const locked = await whileWaiting({
      hold: held,
      write: first => first('da_entries').insert(newEntry(100, { status: 'held' })),
      waiter: held
    })
    assert.deepEqual(locked.data.map(record => String(record.id)), ['1', '100'])
  })

  // A selection write is a compare-and-set on its filters: of two transactions
  // whose filters matched the same row, the second, waiting for the first's
  // lock, re-checks them on the row the first committed and changes nothing.
  for (const snapshotIsolation of isMysql ? ['OFF', 'ON'] : [undefined]) {
    const name = snapshotIsolation ? ` (innodb_snapshot_isolation ${snapshotIsolation})` : ''
    it(`patchWhere and deleteWhere re-check their filters on the row a concurrent writer committed${name}`, { skip: !serverDatabase && 'SQLite has one writer' }, async t => {
      const setting = await snapshotSetting(t, snapshotIsolation)
      if (setting === null) return
      const entries = fixture.api.resources.da_entries
      const open = { filters: { code: 'E1', status: 'open' }, returning: 'count' }
      const take = transaction => entries.patchWhere({ ...open, data: { status: 'held' }, transaction }, workspaceA())
      const second = {
        patchWhere: transaction => entries.patchWhere({ ...open, data: { amount: 999 }, transaction }, workspaceA()),
        deleteWhere: transaction => entries.deleteWhere({ ...open, transaction }, workspaceA())
      }
      for (const [method, waiter] of Object.entries(second)) {
        await seedLedger(fixture)
        let first
        const outcome = await whileWaiting({ snapshotIsolation: setting, hold: async transaction => { first = await take(transaction) }, write: () => {}, waiter })
          .then(result => result.meta.count, error => error)
        assert.equal(first.meta.count, 1)
        // With snapshot isolation, InnoDB refuses the stale row instead.
        if (snapshotIsolation === 'ON' && outcome instanceof Error) writeConflict(['ER_CHECKREAD'], 'serialization')(outcome)
        else assert.equal(outcome, 0, method)
        const row = await fixture.knex('da_entries').where({ id: 1 }).first()
        assert.deepEqual({ status: row?.status, amount: Number(row?.amount) }, { status: 'held', amount: 10 }, method)
      }
    })
  }

  // A selection inside a transaction that has read plainly: on MySQL and MariaDB the
  // snapshot is that first read's, so only a locking selection sees what committed since.
  for (const snapshotIsolation of isMysql ? ['OFF', 'ON'] : [undefined]) {
    const name = snapshotIsolation ? ` (innodb_snapshot_isolation ${snapshotIsolation})` : ''
    it(`patchWhere and deleteWhere select the rows committed since the transaction first read${name}`, { skip: !serverDatabase && 'needs a second connection' }, async t => {
      const setting = await snapshotSetting(t, snapshotIsolation)
      if (setting === null) return
      const entries = fixture.api.resources.da_entries
      const writes = {
        patchWhere: transaction => entries.patchWhere({ filters: { status: 'swept' }, data: { amount: 7 }, returning: 'count', transaction }, workspaceA()),
        deleteWhere: transaction => entries.deleteWhere({ filters: { status: 'swept' }, returning: 'count', transaction }, workspaceA())
      }
      for (const [method, write] of Object.entries(writes)) {
        await seedLedger(fixture)
        let plain
        const outcome = await fixture.api.transaction(async transaction => {
          if (setting) await transaction.raw(`SET SESSION innodb_snapshot_isolation = ${setting}`)
          try {
            // The transaction's first plain read, answered before anything else commits: on MySQL and MariaDB
            // it fixes the transaction's snapshot.
            assert.equal(String((await entries.get({ id: '1', transaction }, workspaceA())).id), '1')
            // Then another connection commits a new matching row and a row changed to match.
            await fixture.knex.transaction(async other => {
              await other('da_entries').insert(newEntry('50', { status: 'swept' }))
              await other('da_entries').where({ id: 2 }).update({ status: 'swept' })
            })
            // A plain read now still answers that snapshot on MySQL and MariaDB, without either row, so only a
            // locking selection writes them; PostgreSQL's next statement reads what is committed.
            plain = (await transaction('da_entries').where({ workspace_id: 'ws-a', status: 'swept' }).orderBy('id').pluck('id')).map(String)
            return (await write(transaction)).meta.count
          } finally {
            if (setting) await transaction.raw('SET SESSION innodb_snapshot_isolation = DEFAULT')
          }
        }).catch(error => error)
        assert.deepEqual(plain, isMysql ? [] : ['2', '50'], `${method}: ${outcome?.message ?? 'the plain read'}`)
        // With snapshot isolation, InnoDB refuses the row that changed since the snapshot instead.
        if (snapshotIsolation === 'ON') {
          writeConflict(['ER_CHECKREAD'], 'serialization')(outcome)
          continue
        }
        assert.equal(outcome, 2, method)
        const rows = await fixture.knex('da_entries').whereIn('id', [2, 50]).orderBy('id')
        assert.deepEqual(rows.map(row => Number(row.amount)), method === 'patchWhere' ? [7, 7] : [], method)
      }
    })
  }

  // A filter on another table's field is read through a derived table. PostgreSQL
  // reads it again once the row is locked; InnoDB would read it from the snapshot
  // without locking it, so MySQL and MariaDB refuse it in a selection write.
  it('re-checks a filter on another table on PostgreSQL, and MySQL and MariaDB refuse it', { skip: !serverDatabase && 'SQLite has one writer' }, async () => {
    await seedLedger(fixture)
    const entries = fixture.api.resources.da_entries
    const named = transaction => entries.patchWhere({ filters: { code: 'E1', accountName: 'A visible' }, data: { amount: 999 }, returning: 'count', transaction }, workspaceA())
    if (isMysql) {
      // The write and the transaction around it each wrap the refusal.
      const refused = error => {
        const root = causesOf(error).at(-1)
        return root instanceof RestApiValidationError && root.details.violations.some(violation => violation.rule === 'selection_cross_table')
      }
      // Refused whatever the data: also when no row matches.
      for (const write of [
        named,
        transaction => entries.deleteWhere({ filters: { accountName: 'A visible' }, transaction }, workspaceA()),
        transaction => entries.patchWhere({ filters: { accountName: 'No such account' }, data: { amount: 999 }, returning: 'count', transaction }, workspaceA()),
        transaction => entries.deleteWhere({ filters: { accountName: 'No such account' }, transaction }, workspaceA())
      ]) {
        await assert.rejects(fixture.api.transaction(write), refused)
      }
      assert.equal(Number((await fixture.knex('da_entries').where({ id: 1 }).first()).amount), 10)
      return
    }
    const outcome = await whileWaiting({
      hold: async transaction => {
        await transaction('da_entries').where({ id: 1 }).update({ amount: 5 })
        await transaction('da_accounts').where({ id: 1 }).update({ name: 'Renamed' })
      },
      write: () => {},
      waiter: named
    })
    assert.equal(outcome.meta.count, 0)
    assert.equal(Number((await fixture.knex('da_entries').where({ id: 1 }).first()).amount), 5)
  })

  // SQLite has one writer: the second selection write fails rather than waits, so it
  // cannot write over the first either.
  it('patchWhere and deleteWhere fail while a concurrent SQLite writer holds the row', { skip: serverDatabase && 'SQLite only' }, async () => {
    // A file database in WAL mode with busy_timeout 0: a second writer fails at once.
    const local = await createDataAccessFixture({ databaseOptions: { concurrent: true, maxConnections: 4 } })
    try {
      const busy = writeConflict(['SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT'], 'busy')
      const entries = local.api.resources.da_entries
      const open = { filters: { code: 'E1', status: 'open' }, returning: 'count' }
      const second = {
        patchWhere: transaction => entries.patchWhere({ ...open, data: { amount: 999 }, transaction }, workspaceA()),
        deleteWhere: transaction => entries.deleteWhere({ ...open, transaction }, workspaceA())
      }
      for (const [method, waiter] of Object.entries(second)) {
        await seedLedger(local)
        await local.api.transaction(async transaction => {
          const first = await entries.patchWhere({ ...open, data: { status: 'held' }, transaction }, workspaceA())
          assert.equal(first.meta.count, 1)
          await assert.rejects(local.api.transaction(waiter), busy, method)
        })
        const row = await local.knex('da_entries').where({ id: 1 }).first()
        assert.deepEqual({ status: row?.status, amount: Number(row?.amount) }, { status: 'held', amount: 10 }, method)
      }
    } finally {
      await local.close()
    }
  })

  it('claims matching rows in sort order inside the scope', async () => {
    await seedJobs()
    const jobs = fixture.api.resources.da_jobs
    await fixture.api.transaction(async transaction => {
      const claimed = await jobs.claim({ filters: { state: 'queued' }, sort: ['-priority'], limit: 2, transaction }, workspaceA())
      assert.deepEqual(claimed.data.map(record => String(record.id)), ['2', '5'])
      const one = await jobs.claim({ filters: { state: 'queued' }, transaction }, workspaceB())
      assert.deepEqual(one.data.map(record => String(record.id)), ['6'])
      await assert.rejects(jobs.claim({ limit: 0, transaction }, workspaceA()), isA(RestApiValidationError))
      await assert.rejects(jobs.claim({ sort: ['label'], transaction }, workspaceA()), isA(RestApiValidationError))
    })
  })

  const seedQueuedJobs = async count => {
    await seedLedger(fixture)
    await fixture.seed('da_jobs', Array.from({ length: count }, (_, index) => ({
      id: String(index + 1), state: 'queued', priority: count - index, workspace_id: 'ws-a', account_id: 1
    })))
  }
  const claimFive = transaction => fixture.api.resources.da_jobs.claim({ filters: { state: 'queued' }, sort: ['-priority'], limit: 5, transaction }, workspaceA())

  it('claim costs the same statements at 30 and 3,000 free matching rows', async () => {
    const measured = async count => {
      await seedQueuedJobs(count)
      return fixture.api.transaction(transaction => fixture.measure(() => claimFive(transaction)))
    }
    const small = await measured(30)
    const large = await measured(3000)
    for (const { result } of [small, large]) assert.deepEqual(result.data.map(record => String(record.id)), ['1', '2', '3', '4', '5'])
    assert.equal(large.statements, small.statements, `30 rows: ${small.sql.join(' | ')}\n3,000 rows: ${large.sql.join(' | ')}`)
  })

  // On MySQL and MariaDB a claim locks candidates in windows of the rows it still
  // needs, so each window of rows another transaction holds costs one lock
  // statement, and each page of candidates one read. PostgreSQL skips them in its
  // one locking read.
  it('claim past rows another transaction holds costs at most one statement per window and page of held rows', { skip: !serverDatabase && 'SQLite has one writer' }, async () => {
    const held = 40
    const pageSize = 20
    const measured = async holding => {
      await seedQueuedJobs(held + 30)
      let claimed
      await fixture.api.transaction(async first => {
        if (holding) assert.equal((await fixture.api.resources.da_jobs.claim({ filters: { state: 'queued' }, sort: ['-priority'], limit: held, transaction: first }, workspaceA())).data.length, held)
        claimed = await fixture.api.transaction(second => fixture.measure(() => claimFive(second)))
      })
      return claimed
    }
    const free = await measured(false)
    const past = await measured(true)
    assert.deepEqual(past.result.data.map(record => Number(record.id)), [41, 42, 43, 44, 45])
    const bound = free.statements + (databaseClient === 'mysql2' ? Math.ceil(held / 5) + Math.ceil(held / pageSize) : 0)
    assert.ok(past.statements <= bound, `${past.statements} statements past ${held} held rows, bound ${bound}: ${past.sql.join(' | ')}`)
  })

  // With an index that reads the owner's matching rows in the sort's order, a
  // MySQL or MariaDB claim is one SKIP LOCKED read through it, as on PostgreSQL.
  it('claims through an index in sort order with one SKIP LOCKED read, however many rows others hold', { skip: !serverDatabase && 'SQLite has one writer' }, async () => {
    const held = 40
    const queue = fixture.api.resources.da_queue_jobs
    const claim = (limit, transaction) => queue.claim({ filters: { state: 'queued' }, sort: ['-priority'], limit, transaction }, workspaceA())
    const measured = async holding => {
      await fixture.reset()
      await fixture.seed('da_queue_jobs', Array.from({ length: held + 30 }, (_, index) => ({
        id: String(index + 1), state: index % 7 === 3 ? 'done' : 'queued', priority: 1000 - index, workspace_id: index % 5 === 4 ? 'ws-b' : 'ws-a'
      })))
      let claimed
      await fixture.api.transaction(async first => {
        if (holding) assert.equal((await claim(held, first)).data.length, held)
        claimed = await fixture.api.transaction(second => fixture.measure(() => claim(5, second)))
      })
      return claimed
    }
    // The first claim reads the table's indexes, which later ones reuse.
    await measured(false)
    const free = await measured(false)
    const past = await measured(true)
    const queued = (await fixture.rows('da_queue_jobs')).filter(row => row.workspace_id === 'ws-a' && row.state === 'queued').map(row => Number(row.id))
    assert.deepEqual(free.result.data.map(record => Number(record.id)), queued.slice(0, 5))
    assert.deepEqual(past.result.data.map(record => Number(record.id)), queued.slice(held, held + 5))
    assert.equal(past.statements, free.statements, `free: ${free.sql.join(' | ')}\npast ${held} held rows: ${past.sql.join(' | ')}`)
    const skipping = past.sql.filter(sql => /skip locked/i.test(sql))
    assert.equal(skipping.length, 1, past.sql.join(' | '))
    if (databaseClient === 'mysql2') assert.match(skipping[0], /force index \(`[^`]+`\).* limit \?/i)
  })

  // InnoDB keeps the lock of every row a locking read examines, matching or not: a claim must not hold rows its
  // filters turn away, or another worker claiming them skips them as held.
  it('holds only the rows it claims when its filters name a column the index lacks', { skip: !serverDatabase && 'SQLite has one writer' }, async () => {
    const queue = fixture.api.resources.da_queue_jobs
    const claim = (kind, transaction) => queue.claim({ filters: { state: 'queued', kind }, sort: ['-priority'], limit: 1, transaction }, workspaceA())
    await fixture.reset()
    await fixture.seed('da_queue_jobs', [['1', 'sms', 100], ['2', 'sms', 99], ['3', 'email', 98], ['4', 'sms', 97]]
      .map(([id, kind, priority]) => ({ id, state: 'queued', kind, priority, workspace_id: 'ws-a' })))
    let taken
    await fixture.api.transaction(async first => {
      assert.deepEqual((await claim('email', first)).data.map(record => record.id), ['3'])
      taken = await fixture.api.transaction(second => claim('sms', second))
    })
    assert.deepEqual(taken.data.map(record => record.id), ['1'], 'the highest sms job, which the email claim did not take')
  })

  it('skips rows another transaction has claimed', { skip: !serverDatabase && 'SQLite has one writer' }, async () => {
    await seedJobs()
    const jobs = fixture.api.resources.da_jobs
    await fixture.api.transaction(async first => {
      const mine = await jobs.claim({ filters: { state: 'queued' }, sort: ['-priority'], limit: 2, transaction: first }, workspaceA())
      assert.deepEqual(mine.data.map(record => String(record.id)), ['2', '5'])
      const theirs = await fixture.api.transaction(second =>
        jobs.claim({ filters: { state: 'queued' }, sort: ['-priority'], limit: 2, transaction: second }, workspaceA()))
      assert.deepEqual(theirs.data.map(record => String(record.id)), ['3', '1'])
    })
  })

  it('takes the SQLite write lock, so another connection cannot write until the holder ends', { skip: databaseClient !== 'better-sqlite3' && 'SQLite only' }, async () => {
    // A file database in WAL mode with busy_timeout 0: a second writer fails at once.
    const local = await createDataAccessFixture({ databaseOptions: { concurrent: true, maxConnections: 4 } })
    try {
      await seedLedger(local)
      const busy = error => causesOf(error).some(reason => /SQLITE_BUSY|database is locked/.test(`${reason.code} ${reason.message}`))
      const otherWrite = () => local.knex.transaction(other => other('da_entries').where({ id: 2 }).update({ amount: 1 }))
      const locks = {
        lockByIds: transaction => local.api.resources.da_entries.lockByIds({ ids: ['1'], transaction }, workspaceA()),
        lockWhere: transaction => local.api.resources.da_entries.lockWhere({ filters: { status: 'open' }, transaction }, workspaceA()),
        // No job matches: the write lock does not depend on the rows it finds.
        claim: transaction => local.api.resources.da_jobs.claim({ transaction }, workspaceA())
      }
      for (const [name, lock] of Object.entries(locks)) {
        await local.api.transaction(async transaction => {
          await lock(transaction)
          await assert.rejects(otherWrite(), busy, name)
        })
      }
      await otherWrite()
    } finally {
      await local.close()
    }
  })

  it('refuses a lock or claim whose filtering hook replaces the table', async () => {
    await seedJobs()
    const derived = { ...workspaceA(), deriveTable: true }
    const refusedAs = rule => isA(RestApiValidationError, reason => JSON.stringify(reason.details).includes(rule))
    await fixture.api.transaction(async transaction => {
      await assert.rejects(fixture.api.resources.da_entries.lockByIds({ ids: ['1'], transaction }, derived), refusedAs('lock_single_table'))
      await assert.rejects(fixture.api.resources.da_entries.lockWhere({ filters: { status: 'open' }, transaction }, derived), refusedAs('lock_single_table'))
      await assert.rejects(fixture.api.resources.da_jobs.claim({ filters: { state: 'queued' }, transaction }, derived), refusedAs('claim_single_table'))
    })
  })

  it('refuses a claim whose row policy joins tables', async () => {
    await seedJobs()
    await fixture.api.transaction(async transaction => {
      await assert.rejects(
        fixture.api.resources.da_jobs.claim({ filters: { state: 'queued' }, transaction }, { ...workspaceA(), joinPolicy: true }),
        isA(RestApiValidationError, reason => JSON.stringify(reason.details).includes('claim_single_table'))
      )
    })
  })

  // A parent row that child rows reference through a real foreign key.
  describe('lockMode', () => {
    const anyContext = () => ({})
    before(async () => {
      await addLedgerResources(fixture, ['da_lm_parents', 'da_lm_children'])
    })
    const seedParents = async () => {
      await fixture.knex('da_lm_children').delete()
      await fixture.knex('da_lm_parents').delete()
      await fixture.knex('da_lm_parents').insert([{ id: 1, name: 'p1' }, { id: 2, name: 'p2' }])
    }
    const parents = () => fixture.api.resources.da_lm_parents
    const holds = {
      lockByIds: (transaction, lockMode) => parents().lockByIds({ ids: ['1'], lockMode, transaction }, anyContext()),
      lockWhere: (transaction, lockMode) => parents().lockWhere({ filters: { name: 'p1' }, lockMode, transaction }, anyContext()),
      claim: (transaction, lockMode) => parents().claim({ filters: { name: 'p1' }, lockMode, transaction }, anyContext()),
      patchWhere: (transaction, lockMode) => parents().patchWhere({ filters: { name: 'p1' }, data: { note: 'held' }, lockMode, transaction }, anyContext())
    }
    // 'waits' when the work blocks on a row lock, 'proceeds' when it ends without one.
    const outcomeWhileHeld = async ({ hold, work }) => {
      const holder = await holdManagedTransaction(fixture.api)
      const other = await holdManagedTransaction(fixture.api)
      try {
        await hold(holder.transaction)
        const id = await connectionId(other.transaction)
        const pending = work(other.transaction)
        // waitForLockWait refuses at once when the work ends before it waits, and at its deadline when the work
        // neither waits nor ends: only the first is 'proceeds'. The second rethrows, after the holder commits.
        let ended = false
        pending.then(() => { ended = true }, () => { ended = true })
        const outcome = await waitForLockWait(fixture.knex, id, pending).then(() => 'waits', async error => {
          if (!ended) {
            await holder.commit()
            throw error
          }
          await pending
          return 'proceeds'
        })
        await holder.commit()
        const result = await pending
        await other.commit()
        return { outcome, result }
      } finally {
        for (const held of [holder, other]) if (!held.transaction.isCompleted()) await held.rollback()
      }
    }
    const insertChild = transaction => fixture.api.resources.da_lm_children.post({ data: { parent: '1' }, returning: 'none', transaction }, anyContext())

    it('refuses an unknown lock mode, and share on claim and patchWhere, before any statement', async () => {
      await seedParents()
      const control = /^\s*(begin|commit|rollback|savepoint|release|start transaction|set transaction)\b/i
      const statements = []
      const record = ({ sql }) => { if (!control.test(sql)) statements.push(sql) }
      fixture.knex.on('query', record)
      try {
        const refused = [...Object.keys(holds).map(name => [name, 'exclusive']), ['claim', 'share'], ['patchWhere', 'share']]
        for (const [name, lockMode] of refused) {
          const label = `${name} ${lockMode}`
          statements.length = 0
          let refusal
          // A refused patchWhere rolls back the transaction it joined, so each hold has its own.
          await fixture.api.transaction(async transaction => {
            refusal = await holds[name](transaction, lockMode).then(() => undefined, error => error)
            if (refusal) throw refusal
          }).catch(() => {})
          assert.equal(refusal?.code, 'REST_API_VALIDATION', label)
          assert.ok(JSON.stringify(refusal.details).includes('lockMode'), label)
          if (lockMode === 'share') assert.ok(causesOf(refusal).some(reason => new RegExp(`^${name} takes lockMode 'update' or 'noKeyUpdate', not 'share'`).test(reason.message)), `${label}: ${refusal.message}`)
          assert.deepEqual(statements, [], label)
        }
        // The listener sees a transaction's statements.
        await fixture.api.transaction(transaction => transaction('da_lm_parents').count({ rows: '*' }))
        assert.equal(statements.length, 1)
      } finally {
        fixture.knex.off('query', record)
      }
    })

    it('holds child inserts with update, and lets them through with noKeyUpdate on PostgreSQL only', { skip: !serverDatabase && 'SQLite has one writer' }, async () => {
      for (const [name, hold] of Object.entries(holds)) {
        for (const lockMode of [undefined, 'update', 'noKeyUpdate']) {
          await seedParents()
          const { outcome } = await outcomeWhileHeld({ hold: transaction => hold(transaction, lockMode), work: insertChild })
          // InnoDB's foreign key check takes a shared lock, which any exclusive lock blocks.
          const expected = lockMode === 'noKeyUpdate' && databaseClient === 'pg' ? 'proceeds' : 'waits'
          assert.equal(outcome, expected, `${name} ${lockMode ?? 'default'}`)
          assert.equal((await fixture.knex('da_lm_children').where({ parent_id: 1 })).length, 1)
        }
      }
    })

    it('with noKeyUpdate still holds the row against other locks and writes', { skip: !serverDatabase && 'SQLite has one writer' }, async () => {
      const others = {
        'lockByIds update': transaction => holds.lockByIds(transaction, 'update'),
        'lockByIds noKeyUpdate': transaction => holds.lockByIds(transaction, 'noKeyUpdate'),
        patch: transaction => parents().patch({ id: '1', data: { note: 'changed' }, returning: 'none', transaction }, anyContext())
      }
      for (const [name, work] of Object.entries(others)) {
        await seedParents()
        const { outcome } = await outcomeWhileHeld({ hold: transaction => holds.lockByIds(transaction, 'noKeyUpdate'), work })
        assert.equal(outcome, 'waits', name)
      }
    })

    it('takes FOR SHARE with share (LOCK IN SHARE MODE on MySQL and MariaDB, the write lock alone on SQLite)', async () => {
      const lockClause = { pg: /\bfor share\b/i, mysql2: /\block in share mode\b/i }[databaseClient]
      for (const name of ['lockByIds', 'lockWhere']) {
        await seedParents()
        const { result, sql } = await fixture.measure(() => fixture.api.transaction(transaction => holds[name](transaction, 'share')))
        assert.deepEqual(result.data.map(record => String(record.id)), ['1'], name)
        const locking = sql.filter(statement => /\bfor (update|share|no key update|key share)\b|\block in share mode\b/i.test(statement))
        if (lockClause) assert.ok(locking.length > 0 && locking.every(statement => lockClause.test(statement)), `${name}: ${sql.join(' | ')}`)
        else assert.deepEqual(locking, [], name)
      }
    })

    it('with share lets reads, shared locks and child inserts through, and holds writes and exclusive locks', { skip: !serverDatabase && 'SQLite has one writer' }, async () => {
      const others = {
        'lockByIds share': [transaction => holds.lockByIds(transaction, 'share'), 'proceeds'],
        'lockWhere share': [transaction => holds.lockWhere(transaction, 'share'), 'proceeds'],
        'plain read': [transaction => parents().get({ id: '1', transaction }, anyContext()), 'proceeds'],
        // PostgreSQL's foreign key check takes FOR KEY SHARE and InnoDB's a shared lock: neither waits for a shared lock.
        'child insert': [insertChild, 'proceeds'],
        'lockByIds update': [transaction => holds.lockByIds(transaction, 'update'), 'waits'],
        'lockByIds noKeyUpdate': [transaction => holds.lockByIds(transaction, 'noKeyUpdate'), 'waits'],
        'lockWhere update': [transaction => holds.lockWhere(transaction, 'update'), 'waits'],
        patch: [transaction => parents().patch({ id: '1', data: { note: 'changed' }, returning: 'none', transaction }, anyContext()), 'waits']
      }
      for (const holder of ['lockByIds', 'lockWhere']) {
        for (const [name, [work, expected]] of Object.entries(others)) {
          await seedParents()
          const { outcome } = await outcomeWhileHeld({ hold: transaction => holds[holder](transaction, 'share'), work })
          assert.equal(outcome, expected, `${holder} share, then ${name}`)
        }
      }
    })

    it('the lock helpers refuse an unknown mode instead of locking as for update', async () => {
      await seedParents()
      const lock = transaction => fixture.api.helpers.dataLockByIds({
        scopeName: 'da_lm_parents',
        context: { db: transaction, schemaInfo: parents().vars.schemaInfo, method: 'lockByIds', queryParams: {} },
        runHooks: async () => {},
        ids: ['1'],
        lockMode: 'exclusive'
      })
      await assert.rejects(fixture.api.transaction(lock), error => causesOf(error).some(reason => /^Unknown row lock mode "exclusive"/.test(reason.message)))
    })

    it('claim with noKeyUpdate skips a row another transaction holds in any mode', { skip: !serverDatabase && 'SQLite has one writer' }, async () => {
      for (const lockMode of ['update', 'noKeyUpdate', 'share']) {
        await seedParents()
        const { outcome, result } = await outcomeWhileHeld({
          hold: transaction => holds.lockByIds(transaction, lockMode),
          work: transaction => parents().claim({ filters: {}, sort: ['id'], lockMode: 'noKeyUpdate', transaction }, anyContext())
        })
        assert.equal(outcome, 'proceeds', lockMode)
        assert.deepEqual(result.data.map(record => String(record.id)), ['2'], lockMode)
      }
    })
  })
})

// Each refusal is asserted by the field and rule it names, so a later check
// that throws the same class cannot stand in for a removed one.
describe(`Lock and claim refusals name the rule that refused (${storageMode.mode})`, tableOnly, () => {
  let fixture
  before(async () => { fixture = await createDataAccessFixture() })
  after(async () => { await fixture?.close() })

  const scopedRead = (field, message) => refusedAt(field, { rule: 'scoped_read', message })

  it('names the limit, sort and after rule of lockWhere and claim, before any statement', async () => {
    await seedLedger(fixture)
    await fixture.seed('da_jobs', [{ id: '1', state: 'queued', priority: 1, workspace_id: 'ws-a', account_id: 1 }])
    const entries = fixture.api.resources.da_entries
    const jobs = fixture.api.resources.da_jobs
    const cases = [
      [{ limit: 0 }, 'limit', /limit must be an integer from 1 to 1000/],
      [{ limit: 1001 }, 'limit', /limit must be an integer from 1 to 1000/],
      [{ limit: 1.5 }, 'limit', /limit must be an integer from 1 to 1000/],
      [{ limit: '1' }, 'limit', /limit must be an integer from 1 to 1000/],
      [{ sort: 'code' }, 'sort', /sort must be an array of fields/],
      [{ sort: ['nope'] }, 'sort.0', /'nope' is not a stored field that sorts/],
      [{ sort: ['code', '-'] }, 'sort.1', /'-' is not a stored field that sorts/],
      [{ after: '1', sort: ['code'] }, 'after', /after pages in id order, so it takes no sort/],
      [{ after: '' }, 'after', /after must be the id of the last row the previous page locked/],
      [{ after: null }, 'after', /after must be the id of the last row the previous page locked/],
      [{ after: {} }, 'after', /after must be the id of the last row the previous page locked/]
    ]
    await fixture.api.transaction(async transaction => {
      const refused = async (work, check, label) => {
        const { statements, sql } = await fixture.measure(() => assert.rejects(work(), check, label))
        assert.equal(statements, 0, `${label}: ${sql.join(' | ')}`)
      }
      for (const [params, field, message] of cases) {
        await refused(() => entries.lockWhere({ filters: { status: 'open' }, transaction, ...params }, workspaceA()), scopedRead(field, message), JSON.stringify(params))
      }
      for (const limit of [0, 1001, 2.5]) {
        await refused(() => jobs.claim({ limit, transaction }, workspaceA()), scopedRead('limit', /limit must be an integer from 1 to 1000/), `claim limit ${limit}`)
      }
      await refused(() => jobs.claim({ sort: ['priority', 'label'], transaction }, workspaceA()), scopedRead('sort.1', /'label' is not a stored field that sorts/), 'claim sort')
      await refused(() => jobs.claim({ sort: '-priority', transaction }, workspaceA()), scopedRead('sort', /sort must be an array of fields/), 'claim sort text')
    })
  })

  it('refuses an option a lock read does not take, naming the ones it takes, before any statement', async () => {
    await seedLedger(fixture)
    await fixture.seed('da_jobs', [{ id: '1', state: 'queued', priority: 1, workspace_id: 'ws-a', account_id: 1 }])
    const entries = fixture.api.resources.da_entries
    const jobs = fixture.api.resources.da_jobs
    const takes = {
      lockByIds: 'ids, missing, lockMode, queryParams, format, transaction',
      lockWhere: 'filters, sort, limit, after, lockMode, queryParams, format, transaction',
      claim: 'filters, sort, limit, lockMode, queryParams, format, transaction'
    }
    const unknown = (method, option, hint = '') => refusedAt(option, {
      rule: 'unknown_option', message: new RegExp(`^${`Unknown ${method} option '${option}'${hint}. ${method} takes: ${takes[method]}`.replace(/[.?()]/g, '\\$&')}$`)
    })
    await fixture.api.transaction(async transaction => {
      for (const [label, work, check] of [
        // A lock read answers locked records; returning, which writes take, was ignored.
        ['lockByIds returning', () => entries.lockByIds({ ids: ['1'], transaction, returning: 'full' }, workspaceA()), unknown('lockByIds', 'returning')],
        ['lockWhere limt', () => entries.lockWhere({ filters: { status: 'open' }, transaction, limt: 1 }, workspaceA()), unknown('lockWhere', 'limt', " (did you mean 'limit'?)")],
        ['lockWhere filter', () => entries.lockWhere({ filter: { status: 'open' }, transaction }, workspaceA()), unknown('lockWhere', 'filter', " (did you mean 'filters'?)")],
        ['claim lockmode', () => jobs.claim({ transaction, lockmode: 'share' }, workspaceA()), unknown('claim', 'lockmode', " (did you mean 'lockMode'?)")],
        ['claim returning', () => jobs.claim({ transaction, returning: 'none' }, workspaceA()), unknown('claim', 'returning')]
      ]) {
        const { statements, sql } = await fixture.measure(() => assert.rejects(work(), check, label))
        assert.equal(statements, 0, `${label}: ${sql.join(' | ')}`)
      }
      // An option set to undefined configures nothing and passes.
      assert.equal((await entries.lockByIds({ ids: ['1'], transaction, returning: undefined }, workspaceA())).data.length, 1)
    })
  })
})
