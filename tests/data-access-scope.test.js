import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  RestApiBulkWriteUnsupportedError,
  RestApiError,
  RestApiFieldsetError,
  RestApiRecordsNotFoundError,
  RestApiResourceError,
  RestApiRowLimitError,
  RestApiScopedQueryReadOnlyError,
  RestApiValidationError,
  createSystemContext,
  isSystemContext
} from '../index.js'
import { storageMode } from './helpers/storage-mode.js'
import { causesOf, refusalOf, refusedAt } from './helpers/test-utils.js'
import { createDataAccessFixture, seedLedger, workspaceA, workspaceB } from './fixtures/data-access-api.js'

const ids = result => result.data.map(record => String(record.id)).sort((a, b) => Number(a) - Number(b))

describe(`System context, shared rows, scopedQuery and queryAll (${storageMode.mode})`, () => {
  let fixture
  before(async () => { fixture = await createDataAccessFixture() })
  after(async () => { await fixture?.close() })

  it('creates system contexts only with a reason and refuses a copied flag', async () => {
    assert.throws(() => createSystemContext(), TypeError)
    assert.throws(() => createSystemContext('  '), TypeError)
    const system = createSystemContext('nightly ledger totals', { jobId: 7 })
    assert.equal(isSystemContext(system), true)
    assert.equal(isSystemContext({ ...system }), true, 'contexts the library copies stay system')
    assert.equal(system.systemReason, 'nightly ledger totals')
    assert.equal(isSystemContext({ system: true }), false)
    assert.equal(isSystemContext(JSON.parse(JSON.stringify(system))), false, 'a serialized context loses the marker')

    await seedLedger(fixture)
    await assert.rejects(
      fixture.api.resources.da_entries.query({ queryParams: { page: { size: 50 } } }, { ...workspaceA(), system: true }),
      error => {
        const forged = causesOf(error).find(reason => reason.code === 'REST_API_SYSTEM_CONTEXT_FORGED')
        assert.ok(forged instanceof RestApiError, 'a forged flag is refused with the library\'s own error')
        assert.equal(forged.message, 'context.system is set, but the context was not created by createSystemContext: ' +
          'create system contexts with createSystemContext(reason), or rename your own system flag')
        return true
      }
    )
  })

  it('refuses a copied system flag on writes too, writing nothing', async () => {
    await seedLedger(fixture)
    const before = (await fixture.rows('da_entries')).length
    const forged = { ...workspaceA(), system: true }
    const entry = { code: 'FORGED', amount: 1, access_group: 'g1', account: 1 }
    const forgedRefusal = error => {
      for (let current = error, depth = 0; current && depth < 10; current = current.cause, depth++) if (current.code === 'REST_API_SYSTEM_CONTEXT_FORGED') return true
      return false
    }
    await assert.rejects(fixture.api.resources.da_entries.post({ data: entry }, forged), forgedRefusal)
    await assert.rejects(fixture.api.resources.da_entries.postMany({ data: [entry] }, forged), forgedRefusal)
    assert.equal((await fixture.rows('da_entries')).length, before)

    // da_labels has no row policy, so only the autofilter's own write checks stand between the flag and the table.
    const labelsBefore = (await fixture.rows('da_labels')).length
    const labels = fixture.api.resources.da_labels
    await assert.rejects(labels.post({ data: { name: 'forged' }, returning: 'none' }, forged), forgedRefusal)
    await assert.rejects(labels.postMany({ data: [{ name: 'forged' }], returning: 'none' }, forged), forgedRefusal)
    assert.equal((await fixture.rows('da_labels')).length, labelsBefore)
  })

  it('skips ownership for a system context and tells the row policy', async () => {
    await seedLedger(fixture)
    const policyCalls = []
    const all = await fixture.api.resources.da_entries.query({ queryParams: { page: { size: 50 } } }, createSystemContext('ledger audit', { policyCalls }))
    assert.deepEqual(ids(all), ['1', '2', '3', '4', '5', '6', '7', '8', '9'])
    assert.ok(policyCalls.length > 0 && policyCalls.every(call => call.system === true))

    const ownCalls = []
    const a = await fixture.api.resources.da_entries.query({ queryParams: { page: { size: 50 } } }, { ...workspaceA(), policyCalls: ownCalls })
    assert.deepEqual(ids(a), ['1', '2', '3'], 'workspace A without its hidden group')
    assert.ok(ownCalls.every(call => call.system === false))
    assert.deepEqual(ids(await fixture.api.resources.da_entries.query({ queryParams: { page: { size: 50 } } }, workspaceB())), ['7', '8', '9'])
  })

  const ledgerTotals = { rows: { count: '*' }, total: { sum: 'amount' }, accounts: { countDistinct: 'account_id' } }

  it('aggregates nothing for a caller the row policy refuses, as reads select nothing', async () => {
    await seedLedger(fixture)
    const entries = fixture.api.resources.da_entries
    // The group policy answers false for a caller in no group.
    const refused = { scopeValues: { workspaceId: 'ws-a' }, visibility: { groups: [] } }
    assert.deepEqual(ids(await entries.query({ queryParams: { page: { size: 50 } } }, refused)), [])
    assert.deepEqual((await entries.aggregate({ measures: ledgerTotals }, refused)).data, [{ rows: 0, total: null, accounts: 0 }])
    assert.deepEqual((await entries.aggregate({ groupBy: ['status'], measures: ledgerTotals }, refused)).data, [])
  })

  it('refuses an aggregate without its required owner, as reads refuse', async () => {
    await seedLedger(fixture)
    const entries = fixture.api.resources.da_entries
    const missingOwner = error => causesOf(error).some(reason => reason.code === 'REST_API_AUTOFILTER_CONTEXT')
    await assert.rejects(entries.query({}, { visibility: { groups: ['g1'] } }), missingOwner)
    for (const params of [{ measures: ledgerTotals }, { groupBy: ['account_id'], measures: { rows: { count: '*' } } }]) {
      await assert.rejects(entries.aggregate(params, { visibility: { groups: ['g1'] } }), missingOwner)
      await assert.rejects(entries.aggregate(params, {}), missingOwner)
    }
  })

  it('makes a system create name its owner', async () => {
    await seedLedger(fixture)
    await assert.rejects(
      fixture.api.resources.da_accounts.post({ data: { name: 'Owner missing', access_group: 'g1' } }, createSystemContext('import')),
      error => refusalOf(error, RestApiValidationError)?.details.violations.some(violation => violation.rule === 'system_ownership_required')
    )
    const created = await fixture.api.resources.da_accounts.post({
      data: { name: 'Imported', access_group: 'g1', workspace_id: 'ws-b' }
    }, createSystemContext('import'))
    assert.equal(created.workspace_id, 'ws-b')
  })

  it('reads shared rows alongside its own and changes only its own', async () => {
    await seedLedger(fixture)
    await fixture.seed('da_labels', [
      { id: '1', name: 'shared', workspace_id: null },
      { id: '2', name: 'mine', workspace_id: 'ws-a' },
      { id: '3', name: 'theirs', workspace_id: 'ws-b' }
    ])
    const labels = fixture.api.resources.da_labels
    assert.deepEqual(ids(await labels.query({}, workspaceA())), ['1', '2'])
    assert.deepEqual(ids(await labels.query({}, workspaceB())), ['1', '3'])

    const created = await labels.post({ data: { name: 'new' } }, workspaceA())
    assert.equal(created.workspace_id, 'ws-a')

    const forbidden = error => refusalOf(error, RestApiResourceError)?.subtype === 'forbidden'
    await assert.rejects(labels.patch({ id: '1', data: { name: 'renamed' } }, workspaceA()), forbidden)
    await assert.rejects(labels.put({ id: '1', data: { name: 'replaced' } }, workspaceA()), forbidden)
    await assert.rejects(labels.delete({ id: '1' }, workspaceA()), forbidden)
    await assert.rejects(labels.post({ data: { name: 'nobody' } }, { scopeValues: { workspaceId: null } }),
      error => refusalOf(error, RestApiResourceError)?.code === 'REST_API_AUTOFILTER_CONTEXT', 'a context without an owner cannot create a shared row')
    await assert.rejects(labels.patch({ id: '3', data: { name: 'stolen' } }, workspaceA()),
      error => refusalOf(error, RestApiResourceError)?.subtype === 'not_found')
    assert.equal((await labels.patch({ id: '2', data: { name: 'still mine' } }, workspaceA())).name, 'still mine')

    const system = createSystemContext('label maintenance')
    assert.equal((await labels.patch({ id: '1', data: { name: 'shared, renamed' } }, system)).name, 'shared, renamed')
    const shared = await labels.post({ data: { name: 'global', workspace_id: null } }, system)
    assert.equal(shared.workspace_id, null)
  })

  it('keeps shared rows out of write and lock scopes', async () => {
    await fixture.reset()
    await fixture.seed('da_labels', [
      { id: '1', name: 'shared', workspace_id: null },
      { id: '2', name: 'mine', workspace_id: 'ws-a' }
    ])
    const labels = fixture.api.resources.da_labels
    // On AnyAPI the record id is the canonical row's logical id.
    const id = fixture.api.knex.helpers.getStorageAdapter('da_labels').getIdColumn()
    const report = await labels.scopedQuery({}, workspaceA())
    assert.deepEqual((await report.query.select({ id }).orderBy(id)).map(row => String(row.id)), ['1', '2'])
    const writes = await labels.scopedQuery({ purpose: 'bulk-write' }, workspaceA())
    assert.deepEqual((await writes.query.select({ id })).map(row => String(row.id)), ['2'])

    await assert.rejects(
      labels.patchMany({ data: [{ id: '1', name: 'x' }, { id: '2', name: 'y' }] }, workspaceA()),
      error => {
        const failure = refusalOf(error, RestApiRecordsNotFoundError)
        assert.equal(failure?.details.missing, 1)
        // Only the count: neither the message nor the details name a requested id.
        assert.equal(failure.message, '1 requested da_labels record(s) not found')
        assert.deepEqual(failure.details, { resourceType: 'da_labels', missing: 1 })
        return true
      }
    )
    const skipped = await labels.patchMany({ data: [{ id: '1', name: 'x' }, { id: '2', name: 'y' }], missing: 'skip', returning: 'minimal' }, workspaceA())
    assert.deepEqual(skipped.data, [{ type: 'da_labels', id: '2' }])
    assert.equal((await fixture.rows('da_labels'))[0].name, 'shared')
  })

  it('builds a read-only scoped query for each workspace and the row policy', async () => {
    await seedLedger(fixture)
    const entries = fixture.api.resources.da_entries
    const countOf = async context => {
      const { query } = await entries.scopedQuery({}, context)
      const row = await query.count({ total: '*' }).first()
      return Number(row.total)
    }
    assert.equal(await countOf(workspaceA()), 3)
    assert.equal(await countOf(workspaceB()), 3)
    assert.equal(await countOf(createSystemContext('totals')), 9)
    assert.equal(await countOf({ ...workspaceA(), visibility: { groups: ['g2'] } }), 3)
    assert.equal(await countOf({ scopeValues: { workspaceId: 'ws-c' }, visibility: { groups: ['g1'] } }), 0)

    const { query } = await entries.scopedQuery({}, workspaceA())
    for (const [method, args] of [
      ['insert', [{ code: 'x' }]], ['update', [{ amount: 1 }]], ['del', []], ['delete', []], ['truncate', []],
      ['forUpdate', []], ['forShare', []], ['skipLocked', []], ['from', ['da_accounts']], ['clearWhere', []],
      ['clear', ['where']], ['onConflict', ['code']], ['increment', ['amount', 1]], ['upsert', [{ code: 'x' }]]
    ]) {
      assert.throws(() => query[method](...args), error => error instanceof RestApiScopedQueryReadOnlyError &&
        error.message === `The scoped query of 'da_entries' is read-only: ${method}() is not allowed`, method)
    }
    assert.throws(() => query.clone().update({ amount: 1 }), RestApiScopedQueryReadOnlyError, 'clones stay read-only')
    assert.throws(() => query.where('amount', '>', 0).del(), RestApiScopedQueryReadOnlyError, 'chained builders stay read-only')
    await assert.rejects(entries.scopedQuery({ purpose: 'delete' }, workspaceA()), error => Boolean(refusalOf(error, RestApiValidationError)))
  })

  it('selects the columns it names from one derived table, scoped as before', async () => {
    await seedLedger(fixture)
    const entries = fixture.api.resources.da_entries
    // On AnyAPI the fields live in storage slots: the derived table names each by its storage column.
    const adapter = fixture.api.knex.helpers.getStorageAdapter('da_entries')
    const stored = field => field === 'id' ? adapter.getIdColumn() : adapter.translateColumn(field)
    const named = ['id', 'code', 'amount']
    // Resolves to { query }: a builder is thenable, so an async function answering one would run it.
    const scoped = (params = {}, context = workspaceA()) => entries.scopedQuery({ alias: 'e', columns: named, ...params }, context)
    const codes = async query => (await query.select({ code: `e.${stored('code')}` }).orderBy(`e.${stored('id')}`)).map(row => row.code)

    // The named columns are the derived table's select list: no layer more than without them.
    const selects = query => query.clone().select(`e.${stored('id')}`).toSQL().sql.match(/\bselect\b/gi).length
    const everyColumn = (await entries.scopedQuery({ alias: 'e' }, workspaceA())).query
    const { query } = await scoped()
    assert.equal(selects(query), selects(everyColumn))
    const rows = await query.select('e.*').orderBy(`e.${stored('id')}`)
    assert.deepEqual(rows.map(row => Object.keys(row).sort()), rows.map(() => named.map(stored).sort()))
    assert.deepEqual(rows.map(row => String(row[stored('id')])), ['1', '2', '3'])

    // Ownership, the row policy and the filters apply as without columns, and an orWhere only narrows.
    assert.deepEqual(await codes((await scoped({ filters: { amount: 20 } })).query), ['E2'])
    assert.deepEqual(await codes((await scoped({}, createSystemContext('totals'))).query), ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8', 'E9'])
    const widened = (await scoped()).query.where(`e.${stored('amount')}`, '>', 10).orWhere(`e.${stored('code')}`, 'E7')
    assert.deepEqual(await codes(widened), ['E2', 'E3'])
    assert.deepEqual(await codes((await scoped()).query.whereRaw('1 = 0').orWhereRaw('1 = 1')), ['E1', 'E2', 'E3'])
  })

  it('refuses columns that name no stored field, a field twice or nothing, before any statement', async () => {
    await seedLedger(fixture)
    const entries = fixture.api.resources.da_entries
    const refusedBefore = async (columns, field, pattern) => {
      const measured = await fixture.measure(() => assert.rejects(entries.scopedQuery({ columns }, workspaceA()), error => {
        const refusal = refusalOf(error, RestApiValidationError)
        assert.ok(refusal, error?.stack)
        assert.deepEqual(refusal.details.fields, [field])
        assert.equal(refusal.details.violations[0].rule, 'scoped_read')
        assert.match(refusal.message, pattern)
        return true
      }))
      assert.equal(measured.statements, 0, measured.sql.join(' | '))
    }
    await refusedBefore(['id', 'nope'], 'columns.1', /'nope' is not a field of da_entries/)
    // A relationship is no column of the table.
    await refusedBefore(['labels'], 'columns.0', /'labels' is not a field of da_entries/)
    await refusedBefore(['code', 'amount', 'code'], 'columns.2', /'code' is named twice/)
    await refusedBefore([7], 'columns.0', /'7' is not a field of da_entries/)
    await refusedBefore([], 'columns', /columns must name at least one field/)
    await refusedBefore('code', 'columns', /columns must name at least one field/)
  })

  it('keeps hidden fields out of the derived table outside a system context', async () => {
    await fixture.reset()
    await fixture.seed('da_events', [
      { id: '1', actor: 'ann', kind: 'sign-in', workspace_id: 'ws-a', access_group: 'g1', secret: 'hash-1' }
    ])
    const events = fixture.api.resources.da_events
    const adapter = fixture.api.knex.helpers.getStorageAdapter('da_events')
    const secret = adapter.translateColumn('secret')
    const system = createSystemContext('event audit')

    const measured = await fixture.measure(() => assert.rejects(events.scopedQuery({ columns: ['id', 'secret'] }, workspaceA()),
      refusedAt('columns.1', { rule: 'scoped_read', message: /'secret' is hidden: only a system context reads it/ })))
    assert.equal(measured.statements, 0, measured.sql.join(' | '))

    const [row] = await (await events.scopedQuery({ alias: 'e' }, workspaceA())).query.select('e.*')
    assert.ok(row && !Object.hasOwn(row, secret), `the default columns: ${Object.keys(row || {}).join(', ')}`)
    assert.equal(row[adapter.translateColumn('actor')], 'ann')

    // A system context reads them, by default and by name.
    const [all] = await (await events.scopedQuery({ alias: 'e' }, system)).query.select('e.*')
    assert.equal(all[secret], 'hash-1')
    const [named] = await (await events.scopedQuery({ alias: 'e', columns: ['id', 'secret'] }, system)).query.select('e.*')
    assert.equal(named[secret], 'hash-1')
  })

  it('serves reports, aliases and subqueries from the scoped builder', { skip: storageMode.isAnyApi() && 'canonical rows store fields in slots' }, async () => {
    await seedLedger(fixture)
    const entries = fixture.api.resources.da_entries
    const { query } = await entries.scopedQuery({ alias: 'e', filters: { status: 'open' } }, workspaceA())
    const totals = await query.select('e.account_id').sum({ total: 'e.amount' }).groupBy('e.account_id')
    assert.deepEqual(totals.map(row => [Number(row.account_id), Number(row.total)]), [[1, 60]])

    // A scoped subquery keeps another workspace's rows out of a join.
    const { query: visible } = await entries.scopedQuery({}, workspaceB())
    const accounts = await fixture.knex('da_accounts').whereIn('id', visible.select('account_id')).select('id')
    assert.deepEqual(accounts.map(row => Number(row.id)), [3])
    // So does one compared with =, which Knex's MySQL compiler inspects as an object.
    const { query: first } = await entries.scopedQuery({}, workspaceB())
    const account = await fixture.knex('da_accounts').where('id', '=', first.select('account_id').limit(1)).select('id')
    assert.deepEqual(account.map(row => Number(row.id)), [3])
  })

  it('reads every visible row in cursor pages with flat statement counts', async () => {
    await seedLedger(fixture, { entriesPerAccount: 30 })
    const entries = fixture.api.resources.da_entries
    const all = await entries.queryAll({ pageSize: 7 }, workspaceA())
    assert.equal(all.data.length, 30)
    // Pages follow the storage's id order (AnyAPI compares ids as text); every row comes once.
    assert.deepEqual(all.data.map(record => Number(record.id)).sort((a, b) => a - b), Array.from({ length: 30 }, (_, index) => index + 1))
    // queryParams: null reads as none, as query() takes it.
    assert.deepEqual((await entries.queryAll({ queryParams: null, pageSize: 7 }, workspaceA())).data.map(record => record.id), all.data.map(record => record.id))

    const small = await fixture.measure(() => entries.queryAll({}, workspaceA()))
    const paged = { 30: await fixture.measure(() => entries.queryAll({ pageSize: 7 }, workspaceA())) }
    await seedLedger(fixture, { entriesPerAccount: 90 })
    const large = await fixture.measure(() => entries.queryAll({}, workspaceA()))
    assert.equal(small.result.data.length, 30)
    assert.equal(large.result.data.length, 90)
    assert.equal(large.statements, small.statements, `30 rows: ${small.statements} statements, 90 rows: ${large.statements}`)

    // In pages of 7, 30 rows are 5 pages and 90 rows 13; each page costs what a second page adds to one.
    const pages = rows => Math.ceil(rows / 7)
    paged[90] = await fixture.measure(() => entries.queryAll({ pageSize: 7 }, workspaceA()))
    const twoPages = await fixture.measure(() => entries.queryAll({ pageSize: 60 }, workspaceA()))
    const onePage = await fixture.measure(() => entries.queryAll({ pageSize: 100 }, workspaceA()))
    // A further page costs only the query of that page.
    const first = await entries.query({ queryParams: { sort: ['id'], page: { size: 7 } } }, workspaceA())
    const laterPage = await fixture.measure(() => entries.query({ queryParams: { sort: ['id'], page: { size: 7, after: first.meta.pagination.cursor.next } } }, workspaceA()))
    const perPage = twoPages.statements - onePage.statements
    assert.equal(perPage, laterPage.statements, `one page: ${onePage.statements} statements, two: ${twoPages.statements}, a later page's query ${laterPage.statements}`)
    for (const rows of [30, 90]) {
      assert.equal(paged[rows].result.data.length, rows)
      assert.equal(paged[rows].statements, onePage.statements + (pages(rows) - 1) * perPage,
        `${rows} rows in ${pages(rows)} pages: ${paged[rows].statements} statements, one page ${onePage.statements}, each further page ${perPage}`)
    }
    assert.equal(paged[90].statements - paged[30].statements, (pages(90) - pages(30)) * perPage)

    await assert.rejects(entries.queryAll({ rowLimit: 50 }, workspaceA()), error => {
      const failure = refusalOf(error, RestApiRowLimitError)
      assert.ok(failure)
      assert.equal(failure.message, "queryAll on 'da_entries' matched more than 50 rows; read them in a background job or narrow the filters")
      assert.deepEqual(failure.details, { resourceType: 'da_entries', rowLimit: 50, operation: 'queryAll' })
      return true
    })
    await assert.rejects(entries.queryAll({ queryParams: { page: { size: 5 } } }, workspaceA()), error => Boolean(refusalOf(error, RestApiValidationError)))
    const filtered = await entries.queryAll({ queryParams: { filters: { amount: 20 } } }, workspaceA())
    assert.deepEqual(filtered.data.map(record => String(record.id)), ['2'])
  })
})

// Registers a permission hook, so it has an API of its own.
describe(`One-record reads and permission hooks (${storageMode.mode})`, () => {
  let fixture
  before(async () => { fixture = await createDataAccessFixture() })
  after(async () => { await fixture?.close() })

  it('reads one record in one statement unless a hook needs its minimal record first', async () => {
    await seedLedger(fixture)
    const entries = fixture.api.resources.da_entries
    const notFound = error => refusalOf(error, RestApiResourceError)?.subtype === 'not_found'
    const once = await fixture.measure(() => entries.get({ id: '1' }, workspaceA()))
    assert.equal(String(once.result.id), '1')
    // Hidden by the row policy, in another workspace, or missing: not found, from the same one read.
    for (const id of ['4', '7', '99']) {
      const missing = await fixture.measure(() => assert.rejects(entries.get({ id }, workspaceA()), notFound))
      assert.equal(missing.statements, 1, missing.sql.join(' | '))
    }
    // A missing row answers not found before a bad fieldset, as it did with two reads.
    await assert.rejects(entries.get({ id: '99', queryParams: { fields: { da_nothing: 'name' } } }, workspaceA()), notFound)
    await assert.rejects(entries.get({ id: '1', queryParams: { fields: { da_nothing: 'name' } } }, workspaceA()),
      error => refusalOf(error, RestApiFieldsetError)?.message === "Unknown resource type 'da_nothing' requested in sparse fields")

    // Any permission hook keeps the minimal read, a data permission hook included.
    await fixture.api.customize({
      hooks: { checkDataPermissionsGet: { functionName: 'data-access-get-reader', handler: () => {} } }
    })
    const twice = await fixture.measure(() => entries.get({ id: '1' }, workspaceA()))
    assert.deepEqual(twice.result, once.result)
    assert.equal(twice.statements, once.statements + 1, `one read: ${once.sql.join(' | ')}\nwith a permission hook: ${twice.sql.join(' | ')}`)
  })
})

// Each refusal is asserted by the field and rule it names, so a later check
// that throws the same class cannot stand in for a removed one.
describe(`scopedQuery and queryAll refusals name the option (${storageMode.mode})`, () => {
  let fixture
  before(async () => { fixture = await createDataAccessFixture() })
  after(async () => { await fixture?.close() })

  const refused = async (work, field, message, label) => {
    const { statements, sql } = await fixture.measure(() => assert.rejects(work(), refusedAt(field, { rule: 'scoped_read', message }), label))
    assert.equal(statements, 0, `${label}: ${sql.join(' | ')}`)
  }

  it('refuses an alias that is no SQL identifier, an unknown option and an unknown purpose', async () => {
    await seedLedger(fixture)
    const entries = fixture.api.resources.da_entries
    // The alias names the derived table in SQL.
    for (const alias of ['e x', '1e', 'e"--', 'e;drop', '', 5]) {
      await refused(() => entries.scopedQuery({ alias }, workspaceA()), 'alias', /alias must be an identifier/, `alias ${JSON.stringify(alias)}`)
    }
    await refused(() => entries.scopedQuery({ alias: 'e', sorted: true }, workspaceA()), 'sorted', /Unknown scopedQuery options: sorted/, 'an unknown option')
    await refused(() => entries.scopedQuery({ purpose: 'delete' }, workspaceA()), 'purpose', /purpose must be one of/, 'purpose delete')
    const { query } = await entries.scopedQuery({ alias: 'e_1' }, workspaceA())
    assert.equal((await query.select('e_1.*')).length, 3, 'an identifier alias is taken')
  })

  it('refuses scopedQuery on a storage without a scoped builder', async () => {
    const helpers = fixture.api.helpers
    const builder = helpers.dataScopedQuery
    delete helpers.dataScopedQuery
    try {
      await assert.rejects(fixture.api.resources.da_entries.scopedQuery({}, workspaceA()), error =>
        /provides no scoped builder/.test(refusalOf(error, RestApiBulkWriteUnsupportedError)?.message))
    } finally { helpers.dataScopedQuery = builder }
  })

  it('refuses unknown queryAll options and page sizes or row limits that are not positive integers', async () => {
    await seedLedger(fixture)
    const entries = fixture.api.resources.da_entries
    await refused(() => entries.queryAll({ sorted: true }, workspaceA()), 'sorted', /Unknown queryAll options: sorted/, 'an unknown option')
    for (const pageSize of [0, -1, 1.5, '10', null]) {
      await refused(() => entries.queryAll({ pageSize }, workspaceA()), 'pageSize', /pageSize must be a positive integer/, `pageSize ${JSON.stringify(pageSize)}`)
    }
    for (const rowLimit of [0, -1, 2.5, '10', null]) {
      await refused(() => entries.queryAll({ rowLimit }, workspaceA()), 'rowLimit', /rowLimit must be a positive integer/, `rowLimit ${JSON.stringify(rowLimit)}`)
    }
    await refused(() => entries.queryAll({ queryParams: { page: { size: 5 } } }, workspaceA()), 'queryParams.page', /queryAll pages by itself; leave out queryParams.page/, 'a page')
    assert.equal((await entries.queryAll({ pageSize: 1, rowLimit: 3 }, workspaceA())).data.length, 3)
  })
})
