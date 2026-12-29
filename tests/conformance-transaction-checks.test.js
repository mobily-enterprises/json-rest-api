import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createSystemContext } from '../index.js'
import { RestApiResourceError } from '../lib/rest-api-errors.js'
import { LOCK_STRENGTH, classifyStatement, lockStrength, partitionValues, transactionChecks } from '../plugins/core/lib/querying-writing/transaction-checks.js'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createTransactionCheckApi } from './fixtures/api-configs.js'
import { databaseClient } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { causesOf } from './helpers/test-utils.js'

// Inside a transaction from api.transaction, a write's check of a row it links
// to, and a response's check of a link it shows, is answered by the
// transaction's own earlier check of the row in the same scope, until anything
// the transaction sends could have changed the answer.
const canonical = storageMode.isAnyApi()
const tables = { tc_people: 'tc_people', tc_notes: 'tc_notes', ...(canonical ? {} : { tc_blocked: 'tc_blocked' }) }
// A request's context, which a call extends: a new one for every call.
const w1 = () => ({ workspace: 'w1' })
const w2 = () => ({ workspace: 'w2' })
const system = () => createSystemContext('transaction check test')

// Every statement a call sends, as { sql, bindings }.
const statementsOf = async (fixture, run) => {
  const queries = []
  const capture = ({ sql, bindings }) => queries.push({ sql, bindings: bindings || [] })
  fixture.knex.on('query', capture)
  try { await run() } finally { fixture.knex.off('query', capture) }
  return queries
}
// The statements that read people.
const peopleReads = queries => queries.filter(({ sql, bindings }) => /^select /i.test(sql) &&
  (canonical ? bindings.includes('tc_people') : sql.includes('tc_people')))

// The refusal of a link to a person the caller cannot see, however the transaction wraps it.
const refusedAsMissing = id => error => {
  const message = `Cannot create relationship to non-existent tc_people with id ${id}`
  assert.ok(causesOf(error).some(cause => cause instanceof RestApiResourceError && cause.message === message), `expected "${message}", got: ${error?.message}`)
  return true
}

describe(`Checks remembered in a transaction (${storageMode.mode})`, () => {
  let fixture
  const note = (author, { editor, workspace = 'w1' } = {}) => ({
    type: 'tc_notes',
    attributes: { title: 'Note', workspace },
    relationships: {
      author: { data: { type: 'tc_people', id: String(author) } },
      ...(editor === undefined ? {} : { editor: { data: { type: 'tc_people', id: String(editor) } } })
    }
  })
  const post = (row, context, { transaction, returning = 'none' } = {}) =>
    fixture.api.resources.tc_notes.post({ document: { data: row }, returning, ...(transaction ? { transaction } : {}) }, context)
  const people = () => fixture.api.knex.helpers.getStorageAdapter('tc_people')
  // A statement the caller sends itself, outside the library's writes.
  const setPerson = (transaction, id, attributes) => {
    const adapter = people()
    return adapter.buildBaseQuery({ transaction }).where(adapter.getIdColumn(), String(id)).update(adapter.toStorageRow(attributes))
  }
  const addPerson = (id, workspace, archived = false) => fixture.api.resources.tc_people.post({
    document: { data: { type: 'tc_people', id: String(id), attributes: { name: `Person ${id}`, workspace, archived } } }
  }, system())

  // Links the person twice in one transaction, the second answered by the
  // first, runs `change` in the transaction, then links the person again: the
  // last link is refused and the transaction writes nothing. `undo` runs last
  // in the transaction, for state a rollback keeps.
  const refusedAfter = async (id, change, undo) => {
    await assert.rejects(fixture.api.transaction(async transaction => {
      try {
        await post(note(id), w1(), { transaction })
        const again = peopleReads(await statementsOf(fixture, () => post(note(id), w1(), { transaction })))
        assert.deepEqual(again, [], 'the second link is answered by the first check')
        await change(transaction)
        await post(note(id), w1(), { transaction })
      } finally {
        await undo?.(transaction)
      }
    }), refusedAsMissing(id))
    assert.equal(await fixture.count('tc_notes'), 0)
  }

  before(async () => { fixture = await createConformanceFixture({ createApi: createTransactionCheckApi, tables }) })
  beforeEach(async () => {
    await fixture.reset()
    // People 1 and 2 are in workspace w1, 3 in w2; 4 is in w1 but archived, which the row policy hides.
    await addPerson(1, 'w1')
    await addPerson(2, 'w1')
    await addPerson(3, 'w2')
    await addPerson(4, 'w1', true)
  })
  after(async () => { await fixture?.close() })

  it('checks each linked person once per transaction, however many notes link to them', async () => {
    const reads = async (count, inTransaction) => peopleReads(await statementsOf(fixture, async () => {
      const write = async transaction => {
        for (let index = 0; index < count; index++) await post(note(1, { editor: 2 }), w1(), { transaction, returning: 'full' })
      }
      if (inTransaction) await fixture.api.transaction(write)
      else await write()
    })).length
    const one = await reads(1, true)
    assert.ok(one >= 1)
    // On canonical storage too: a note's insert into the table every resource shares writes no person.
    assert.equal(await reads(20, true), one)
    assert.equal(await reads(300, true), one)
    // Without a shared transaction each write checks the people again, as before.
    const alone = await reads(1, false)
    assert.equal(alone, one)
    assert.equal(await reads(20, false), 20 * alone)
    assert.equal(await fixture.count('tc_notes'), 342)
  })

  it('on canonical storage, forgets a check only for a write that may reach its resource\'s rows', { skip: !canonical && 'only canonical storage keeps several resources in one table' }, async () => {
    await fixture.api.transaction(async transaction => {
      const checks = transactionChecks(transaction)
      const adapter = people()
      const notes = fixture.api.knex.helpers.getStorageAdapter('tc_notes')
      const table = adapter.getTableName()
      const { canonical: columns, tenant } = fixture.api.resources.tc_notes.vars.schemaInfo.descriptor
      const scopeOf = query => checks.scopeOf(query, query._statements.at(-1), adapter.getIdColumn(), adapter.getPartition())
      const plain = () => scopeOf(adapter.buildBaseQuery({ transaction }).whereIn(adapter.getIdColumn(), ['1']))
      // A policy subquery reading the same table may read any resource's rows.
      const nested = () => scopeOf(adapter.buildBaseQuery({ transaction })
        .whereNotIn(adapter.getIdColumn(), transaction(table).where(columns.resourceColumn, 'tc_blocked').select(adapter.getIdColumn()))
        .whereIn(adapter.getIdColumn(), ['1']))
      const either = () => scopeOf(adapter.buildBaseQuery({ transaction }).orWhere(adapter.getIdColumn(), 'none').whereIn(adapter.getIdColumn(), ['1']))
      // A row policy's grants: a group of conditions on the row alone, joined by OR.
      const grants = () => scopeOf(adapter.buildBaseQuery({ transaction })
        .where(function grants () {
          this.whereRaw('1 = 0').orWhere(function grant () { this.whereIn(adapter.translateColumn('name'), ['Person 1']) })
        })
        .whereIn(adapter.getIdColumn(), ['1']))
      // A group that reads the table again.
      const groupedSubquery = () => scopeOf(adapter.buildBaseQuery({ transaction })
        .where(function grants () {
          this.whereRaw('1 = 0').orWhereNotIn(adapter.getIdColumn(), transaction(table).where(columns.resourceColumn, 'tc_blocked').select(adapter.getIdColumn()))
        })
        .whereIn(adapter.getIdColumn(), ['1']))
      // A raw condition naming the table through identifier bindings, at the top or in a group.
      const blockedRaw = ['?? not in (select ?? from ?? where ?? = ?)', [adapter.getIdColumn(), adapter.getIdColumn(), table, columns.resourceColumn, 'tc_blocked']]
      const rawIdentifiers = () => scopeOf(adapter.buildBaseQuery({ transaction }).whereRaw(...blockedRaw).whereIn(adapter.getIdColumn(), ['1']))
      const groupedRawIdentifiers = () => scopeOf(adapter.buildBaseQuery({ transaction })
        .where(function grants () { this.whereRaw('1 = 0').orWhereRaw(...blockedRaw) })
        .whereIn(adapter.getIdColumn(), ['1']))
      // Groups that may read rows other than the one they test, or widen the rows read.
      const blocked = db => db.select(adapter.getIdColumn()).from(table).where(columns.resourceColumn, 'tc_blocked')
      const grouped = (build, bool = 'where') => scopeOf(adapter.buildBaseQuery({ transaction })[bool](function grants () { this.whereRaw('1 = 0').orWhere(build) })
        .whereIn(adapter.getIdColumn(), ['1']))
      const refusals = {
        groupedExists: () => grouped(function grant () { this.whereNotExists(blocked(transaction)) }),
        groupedRawNamingTable: () => grouped(function grant () { this.whereRaw(`${adapter.getIdColumn()} not in (select ${adapter.getIdColumn()} from ${transaction.raw('??', [table]).toQuery()})`) }),
        groupedCallbackSubquery: () => grouped(function grant () { this.where(function deeper () { this.whereNotIn(adapter.getIdColumn(), function () { blocked(this) }) }) }),
        orGroup: () => grouped(function grant () { this.whereIn(adapter.translateColumn('name'), ['Person 1']) }, 'orWhere')
      }
      const refusedScopes = Object.fromEntries(Object.entries(refusals).map(([name, scope]) => [name, scope()]))
      // A raw condition on the row's own column, named by an identifier binding qualified with the table.
      const rawOwnColumn = () => scopeOf(adapter.buildBaseQuery({ transaction })
        .where(function grants () { this.whereRaw('1 = 0').orWhereRaw('?? = ?', [`${table}.${adapter.translateColumn('name')}`, 'Person 1']) })
        .whereIn(adapter.getIdColumn(), ['1']))
      const kept = (scope, label) => assert.deepEqual([...checks.known(scope, ['1'], LOCK_STRENGTH.none)], ['1'], label)
      const forgotten = (scope, label) => assert.deepEqual([...checks.known(scope, ['1'], LOCK_STRENGTH.none)], [], label)
      const remember = scope => checks.remember(scope, ['1'], LOCK_STRENGTH.none, checks.started())
      const noteRow = id => ({ ...notes.toStorageRow({ title: 'Raw', workspace: 'w1' }), [columns.tenantColumn]: tenant, [columns.resourceColumn]: 'tc_notes', [notes.getIdColumn()]: id })
      const scopes = { plain: plain(), nested: nested(), either: either(), grants: grants(), groupedSubquery: groupedSubquery(), rawIdentifiers: rawIdentifiers(), groupedRawIdentifiers: groupedRawIdentifiers(), rawOwnColumn: rawOwnColumn() }
      assert.deepEqual(Object.fromEntries(Object.entries(refusedScopes).map(([name, scope]) => [name, Boolean(scope.partition)])),
        Object.fromEntries(Object.keys(refusals).map(name => [name, false])), 'a group that may read other rows, or an OR at the top, loses the partition')
      assert.ok(scopes.plain.partition && scopes.grants.partition && scopes.rawOwnColumn.partition, 'a check of the row alone keeps its partition')
      assert.ok(!scopes.nested.partition && !scopes.either.partition && !scopes.groupedSubquery.partition)
      assert.deepEqual([scopes.rawIdentifiers.partition, scopes.groupedRawIdentifiers.partition], [undefined, undefined], 'a raw condition naming the table by an identifier binding')
      // Another resource's rows, inserted one or several at a time or updated by a WHERE that pins them.
      remember(scopes.plain)
      remember(scopes.grants)
      await post(note(1), w1(), { transaction })
      await transaction(table).insert([noteRow('raw-1'), noteRow('raw-2')])
      await notes.buildBaseQuery({ transaction }).where(notes.getIdColumn(), 'raw-1').update(notes.toStorageRow({ title: 'Changed' }))
      kept(scopes.plain, 'writes of notes alone keep the people check')
      kept(scopes.grants, 'writes of notes alone keep a people check with grants')
      remember(scopes.nested)
      remember(scopes.either)
      remember(scopes.groupedSubquery)
      remember(scopes.rawIdentifiers)
      remember(scopes.groupedRawIdentifiers)
      for (const scope of Object.values(refusedScopes)) remember(scope)
      await transaction(table).insert(noteRow('raw-5'))
      kept(scopes.plain, 'an insert of a note keeps the people check')
      forgotten(scopes.nested, 'a check reading the table twice is forgotten')
      forgotten(scopes.either, 'a check whose rows an OR may widen is forgotten')
      forgotten(scopes.groupedSubquery, 'a check whose group reads the table again is forgotten')
      forgotten(scopes.rawIdentifiers, 'a check whose raw condition names the table by an identifier binding is forgotten')
      forgotten(scopes.groupedRawIdentifiers, 'a check whose group\'s raw condition names the table by an identifier binding is forgotten')
      for (const [name, scope] of Object.entries(refusedScopes)) forgotten(scope, `${name}: forgotten`)

      // A WHERE that an OR widens, or that never pins the resource, may reach people.
      remember(scopes.plain)
      await transaction(table).where(columns.resourceColumn, 'tc_notes').orWhere(notes.getIdColumn(), 'none').update(notes.toStorageRow({ title: 'Wide' }))
      forgotten(scopes.plain, 'an UPDATE whose WHERE has an OR')
      remember(scopes.plain)
      await transaction(table).where(notes.getIdColumn(), 'raw-2').update(notes.toStorageRow({ title: 'Unpinned' }))
      forgotten(scopes.plain, 'an UPDATE whose WHERE does not pin the resource')
      // A write of the same resource forgets it.
      remember(scopes.plain)
      await fixture.api.resources.tc_people.post({ document: { data: { type: 'tc_people', id: '9', attributes: { name: 'Person 9', workspace: 'w1' } } }, transaction }, system())
      forgotten(scopes.plain, 'an insert of a person')
      remember(scopes.plain)
      remember(scopes.grants)
      await setPerson(transaction, 9, { name: 'Nine' })
      forgotten(scopes.plain, 'an update of a person')
      forgotten(scopes.grants, 'an update of a person forgets a check with grants')
      // An insert of rows of several resources may reach people.
      remember(scopes.plain)
      await transaction(table).insert([noteRow('raw-3'), { ...noteRow('raw-4'), [columns.resourceColumn]: 'tc_people' }])
      forgotten(scopes.plain, 'an insert whose rows include a person')
      throw new Error('roll back')
    }).catch(error => { if (error.message !== 'roll back') throw error })
  })

  it('on canonical storage, keeps the partition of a check whose raw condition has named bindings', { skip: !canonical && 'only canonical storage keeps several resources in one table' }, async () => {
    await fixture.api.transaction(async transaction => {
      const checks = transactionChecks(transaction)
      const adapter = people()
      const query = adapter.buildBaseQuery({ transaction })
        .where(function grants () { this.whereRaw('1 = 0').orWhereRaw(':name: = :value', { name: adapter.translateColumn('name'), value: 'Person 1' }) })
        .whereIn(adapter.getIdColumn(), ['1'])
      const scope = checks.scopeOf(query, query._statements.at(-1), adapter.getIdColumn(), adapter.getPartition())
      assert.ok(scope?.partition, 'a raw condition of the row alone, its bindings named')
      checks.remember(scope, ['1'], LOCK_STRENGTH.none, checks.started())
      await post(note(1), w1(), { transaction })
      assert.deepEqual([...checks.known(scope, ['1'], LOCK_STRENGTH.none)], ['1'], 'a note\'s insert keeps it')
      throw new Error('roll back')
    }).catch(error => { if (error.message !== 'roll back') throw error })
  })

  it('refuses a person the transaction deleted after checking them', async () => {
    await refusedAfter(1, transaction => fixture.api.resources.tc_people.delete({ id: '1', transaction }, system()))
  })

  it('refuses a person the transaction moved to another workspace', async () => {
    await refusedAfter(1, transaction => fixture.api.resources.tc_people.patch({
      id: '1', transaction, document: { data: { type: 'tc_people', id: '1', attributes: { workspace: 'w2' } } }
    }, system()))
    await refusedAfter(2, transaction => setPerson(transaction, 2, { workspace: 'w2' }))
  })

  it('refuses a person the transaction archived, which the row policy hides', async () => {
    await refusedAfter(2, transaction => setPerson(transaction, 2, { archived: true }))
  })

  it('refuses a person a row the transaction adds to a table the row policy reads hides', { skip: canonical && 'the policy reads tc_blocked only on ordinary tables' }, async () => {
    await refusedAfter(1, transaction => transaction('tc_blocked').insert({ person_id: 1 }))
  })

  it('refuses a person a set_config call the transaction sends hides, which the row policy reads', {
    skip: databaseClient !== 'pg' && 'set_config and the policy that reads it exist only on PostgreSQL; this case runs in node scripts/test-databases.js pg'
  }, async () => {
    await refusedAfter(1, transaction => transaction.raw("select set_config('tc.hidden_person', ?, true)", ['Person 1']))
  })

  it('refuses a person a user variable a SELECT assigns hides, which the row policy reads', {
    skip: (databaseClient !== 'mysql2' || canonical) &&
      'the policy reads @tc_hidden_person only on MySQL and MariaDB ordinary tables; this case runs in node scripts/test-databases.js mariadb'
  }, async () => {
    // A user variable outlives the transaction on its pooled connection.
    await refusedAfter(1, transaction => transaction.raw('select @tc_hidden_person := ?', [1]), transaction => transaction.raw('set @tc_hidden_person = null'))
  })

  it('keeps its checks across a plain SELECT and a released savepoint the transaction sends', async () => {
    await fixture.api.transaction(async transaction => {
      await post(note(1), w1(), { transaction })
      await people().buildBaseQuery({ transaction }).count({ total: '*' })
      await transaction.raw('select 1')
      await transaction.transaction(savepoint => savepoint.raw('select 1'))
      assert.deepEqual(peopleReads(await statementsOf(fixture, () => post(note(1), w1(), { transaction }))), [])
    })
    assert.equal(await fixture.count('tc_notes'), 2)
  })

  it('refuses a person again once a savepoint the check ran in is rolled back', async () => {
    await assert.rejects(fixture.api.transaction(async transaction => {
      const undo = new Error('undo the savepoint')
      await assert.rejects(transaction.transaction(async savepoint => {
        // Inside the savepoint, archived person 4 is visible and linked.
        await setPerson(savepoint, 4, { archived: false })
        await post(note(4), w1(), { transaction })
        throw undo
      }), error => causesOf(error).includes(undo))
      await post(note(4), w1(), { transaction })
    }), refusedAsMissing(4))
    assert.equal(await fixture.count('tc_notes'), 0)
  })

  it('never answers one workspace\'s check with another\'s, or a scoped check with a system context\'s', async () => {
    await assert.rejects(fixture.api.transaction(async transaction => {
      await post(note(1), w1(), { transaction })
      await post(note(1, { workspace: 'w2' }), w2(), { transaction })
    }), refusedAsMissing(1))
    await assert.rejects(fixture.api.transaction(async transaction => {
      await post(note(3), system(), { transaction })
      await post(note(3), w1(), { transaction })
    }), refusedAsMissing(3))
    assert.equal(await fixture.count('tc_notes'), 0)
  })

  it('starts each transaction without what an earlier one checked, rolled back or committed', async () => {
    const rollBack = new Error('roll back')
    await assert.rejects(fixture.api.transaction(async transaction => {
      await post(note(1), w1(), { transaction })
      throw rollBack
    }), error => causesOf(error).includes(rollBack))
    await fixture.api.transaction(transaction => post(note(2), w1(), { transaction }))
    await setPerson(undefined, 1, { archived: true })
    await setPerson(undefined, 2, { archived: true })
    await assert.rejects(fixture.api.transaction(transaction => post(note(1), w1(), { transaction })), refusedAsMissing(1))
    await assert.rejects(fixture.api.transaction(transaction => post(note(2), w1(), { transaction })), refusedAsMissing(2))
    assert.equal(await fixture.count('tc_notes'), 1)
  })

  it('keeps every refusal: another workspace\'s person, a hidden one, a deleted one and a missing one', async () => {
    await addPerson(5, 'w1')
    await fixture.api.resources.tc_people.delete({ id: '5' }, system())
    for (const id of [3, 4, 5, 999]) {
      await assert.rejects(fixture.api.transaction(async transaction => {
        await post(note(1, { editor: 2 }), w1(), { transaction })
        await post(note(1, { editor: id }), w1(), { transaction })
      }), refusedAsMissing(id))
    }
    assert.equal(await fixture.count('tc_notes'), 0)
  })

  it('remembers only inside an open transaction from api.transaction, and only a row found under a lock at least as strong', async () => {
    assert.equal(transactionChecks(fixture.knex), undefined)
    const raw = await fixture.knex.transaction()
    try { assert.equal(transactionChecks(raw), undefined) } finally { await raw.rollback() }
    let finished
    await fixture.api.transaction(async transaction => {
      finished = transaction
      const checks = transactionChecks(transaction)
      assert.equal(transactionChecks(transaction), checks)
      const adapter = people()
      const query = adapter.buildBaseQuery({ transaction }).where(adapter.translateColumn('workspace'), 'w1')
        .whereIn(adapter.getIdColumn(), ['1', '2'])
      const scope = checks.scopeOf(query, query._statements.at(-1), adapter.getIdColumn())
      assert.ok(scope)
      // A different scope value is a different check.
      const other = adapter.buildBaseQuery({ transaction }).where(adapter.translateColumn('workspace'), 'w2')
        .whereIn(adapter.getIdColumn(), ['1', '2'])
      assert.notEqual(checks.scopeOf(other, other._statements.at(-1), adapter.getIdColumn()).key, scope.key)
      // Two binding lists whose values hold the separator characters are still two checks.
      const keyOf = (workspace, name) => {
        const built = adapter.buildBaseQuery({ transaction }).where(adapter.translateColumn('workspace'), workspace)
          .where(adapter.translateColumn('name'), name).whereIn(adapter.getIdColumn(), ['1'])
        return checks.scopeOf(built, built._statements.at(-1), adapter.getIdColumn()).key
      }
      assert.notEqual(keyOf('a\u0001sb', 'c'), keyOf('a', 'b\u0001sc'))
      // A query whose rows depend on each other, or on a limit, is not remembered.
      assert.equal(checks.scopeOf(query.clone().limit(1), query._statements.at(-1), adapter.getIdColumn()), undefined)
      assert.equal(checks.scopeOf(query, undefined, adapter.getIdColumn()), undefined)

      checks.remember(scope, ['1'], LOCK_STRENGTH.none, checks.started())
      assert.deepEqual([...checks.known(scope, ['1', '2'], LOCK_STRENGTH.none)], ['1'])
      assert.deepEqual([...checks.known(scope, ['1'], LOCK_STRENGTH.keyShare)], [])
      checks.remember(scope, ['1'], LOCK_STRENGTH.share, checks.started())
      assert.deepEqual([...checks.known(scope, ['1'], LOCK_STRENGTH.keyShare)], ['1'])
      assert.deepEqual([...checks.known(scope, ['1'], LOCK_STRENGTH.update)], [])
      // A write sent while a check runs voids what the check found, and the
      // write forgets what was found before it.
      const started = checks.started()
      await setPerson(transaction, 3, { name: 'Renamed' })
      checks.remember(scope, ['2'], LOCK_STRENGTH.share, started)
      assert.deepEqual([...checks.known(scope, ['1', '2'], LOCK_STRENGTH.none)], [])
    })
    assert.equal(transactionChecks(finished), undefined)

    assert.equal(lockStrength(undefined, fixture.knex), LOCK_STRENGTH.none)
    assert.equal(lockStrength({ exclusive: true, keyShare: true }, fixture.knex), LOCK_STRENGTH.update)
    assert.equal(lockStrength({}, fixture.knex), LOCK_STRENGTH.share)
    assert.equal(lockStrength({ keyShare: true }, fixture.knex), databaseClient === 'pg' ? LOCK_STRENGTH.keyShare : LOCK_STRENGTH.share)
  })

  it('remembers at most 10,000 rows per transaction, then lets checks read again', async () => {
    await fixture.api.transaction(async transaction => {
      const checks = transactionChecks(transaction)
      const adapter = people()
      const scopeFor = workspace => {
        const query = adapter.buildBaseQuery({ transaction }).where(adapter.translateColumn('workspace'), workspace).whereIn(adapter.getIdColumn(), ['1'])
        return checks.scopeOf(query, query._statements.at(-1), adapter.getIdColumn())
      }
      const first = scopeFor('w1')
      const second = scopeFor('w2')
      const ids = Array.from({ length: 10001 }, (_, index) => String(index + 1))
      checks.remember(first, ids, LOCK_STRENGTH.none, checks.started())
      const known = checks.known(first, ids, LOCK_STRENGTH.none)
      assert.equal(known.size, 10000)
      assert.equal(known.has('10001'), false)
      // The cap counts every check's rows; a row already remembered still takes a stronger lock.
      checks.remember(second, ['1'], LOCK_STRENGTH.none, checks.started())
      assert.equal(checks.known(second, ['1'], LOCK_STRENGTH.none).size, 0)
      checks.remember(first, ['1'], LOCK_STRENGTH.update, checks.started())
      assert.deepEqual([...checks.known(first, ['1'], LOCK_STRENGTH.update)], ['1'])
    })
  })
})

describe('What a statement a transaction sends may change', () => {
  const forgetsAll = {}
  const cases = [
    ['select "id" from "people" where "id" in (?)', { reads: true }],
    ['(select 1) union (select 2)', { reads: true }],
    ['select "set_config_name" from "settings"', { reads: true }],
    ["select set_config('app.user', ?, true)", forgetsAll],
    ["SELECT pg_catalog.SET_CONFIG ('app.user', '7', false)", forgetsAll],
    ['select "set_config"(?, ?, true)', forgetsAll],
    ["with s as (select set_config('app.user', '7', true)) select * from s", forgetsAll],
    ["insert into audit (setting) select set_config('app.user', '7', true)", forgetsAll],
    ['select * from people where owner = @app_user', { reads: true }],
    ["select ':=' as assign, 'into @x' as target, `a:=b` from people", { reads: true }],
    ['select @app_user := ?', forgetsAll],
    ['SELECT @`app user`:=7', forgetsAll],
    ['select max(id) into @app_user from people', forgetsAll],
    ['select id from people where id = ? INTO @a, @b', forgetsAll],
    ['insert into log (n) select @n := @n + 1 from people', forgetsAll],
    ['set @app_user = 7', forgetsAll],
    ["set local app.user = '7'", forgetsAll],
    ['SET app.user TO DEFAULT', forgetsAll],
    ['reset app.user', forgetsAll],
    ['with recent as (select id from people) select * from recent', { reads: true }],
    ['with gone as (delete from people returning id) select * from gone', forgetsAll],
    ['insert into "people" ("name") values (?) returning "id"', { table: 'people' }],
    ['insert ignore into `app`.`people` (`name`) values (?)', { table: 'people' }],
    ['insert into `people` (`id`) values (?) on duplicate key update `name` = ?', forgetsAll],
    ['insert into "people" ("id") values ($1) on conflict ("id") do update set "name" = excluded."name"', forgetsAll],
    ['insert into "people" ("id") values ($1) on conflict do nothing', { table: 'people' }],
    ['update "people" set "name" = $1, "updated_at" = $2 where "id" = $3 returning "id"', { table: 'people', columns: ['name', 'updated_at'] }],
    ['update `people` set `people`.`name` = ? where `id` = ?', { table: 'people', columns: ['name'] }],
    ["update people set name = 'a where b, c = d', version = (select max(v) from other where x = 1) where id = ?", { table: 'people', columns: ['name', 'version'] }],
    ['update people set workspace = ? from teams where teams.id = people.team_id', { table: 'people', columns: ['workspace'] }],
    ['update people set name = ?', { table: 'people', columns: ['name'] }],
    ['update people join teams on teams.id = people.team_id set people.name = ?', forgetsAll],
    ['update people p set name = ?', forgetsAll],
    ['update people set (name, workspace) = (?, ?)', forgetsAll],
    ['delete from "people" where "id" = ?', forgetsAll],
    ['SAVEPOINT trx2;', { reads: true }],
    ['savepoint jra_savepoint_7', { reads: true }],
    ['ROLLBACK TO SAVEPOINT trx2', forgetsAll],
    ['rollback to jra_savepoint_7', forgetsAll],
    ['RELEASE SAVEPOINT trx2', { reads: true }],
    ['release "trx2";', { reads: true }],
    ['savepoint a; delete from people', forgetsAll],
    ['truncate people', forgetsAll],
    ['select 1; delete from people', forgetsAll],
    ['/* note */ delete from people', forgetsAll],
    ['call refresh_people()', forgetsAll]
  ]
  for (const [sql, effect] of cases) {
    it(sql, () => { assert.deepEqual({ ...classifyStatement(sql) }, effect) })
  }
})

describe('Which partition values the rows a statement writes hold', () => {
  // [sql, bindings, the resource values written, or undefined when the statement does not plainly say]
  const cases = [
    ['insert into `any_records` (`resource`, `logical_id`) values (?, ?)', ['notes', '1'], ['notes']],
    ['insert into "any_records" ("logical_id", "resource") values ($1, $2), ($3, $4) returning "id"', ['1', 'notes', '2', 'people'], ['notes', 'people']],
    ['insert into `any_records` (`resource`, `logical_id`) select ? as `resource`, ? as `logical_id` union all select ? as `resource`, ? as `logical_id`', ['a', '1', 'a', '2'], ['a']],
    ['insert into "any_records" ("resource", "str_1") values ($1, DEFAULT)', ['notes'], undefined],
    ['insert into "any_records" ("resource", "str_1") values ($1, lower($2))', ['notes', 'X'], undefined],
    ['insert into any_records (logical_id) values (?)', ['1'], undefined],
    ['insert into any_records (resource) select resource from other_records', [], undefined],
    ['update `any_records` set `str_1` = ? where `logical_id` = ? and `resource` = ? and `tenant_id` = ?', ['x', '1', 'notes', 't'], ['notes']],
    ['update "any_records" set "str_1" = $1 where "any_records"."resource" = $2 and "id" in (select "id" from "any_records" where "resource" = $3)', ['x', 'notes', 'people'], ['notes']],
    ["update any_records set str_1 = 'a or b and resource = c' where resource = ? and (str_2 = ? or str_3 = ?)", ['notes', 'x', 'y'], ['notes']],
    ['update any_records set str_1 = ? where resource = ? or logical_id = ?', ['x', 'notes', '1'], undefined],
    ['update any_records set str_1 = ? where logical_id = ?', ['x', '1'], undefined],
    ['update any_records set str_1 = ?', ['x'], undefined],
    ['update any_records set str_1 = ? where other.resource = ?', ['x', 'notes'], undefined],
    ['update any_records set str_1 = ? from other where any_records.resource = ?', ['x', 'notes'], undefined],
    ['update any_records set resource = ? where resource = ?', ['people', 'notes'], undefined],
    ['update any_records set str_1 = ? where resource = ?', ['x'], undefined]
  ]
  for (const [sql, bindings, values] of cases) {
    it(sql, () => {
      const written = partitionValues(sql, bindings, 'resource')
      assert.deepEqual(written && [...written], values)
    })
  }
})
