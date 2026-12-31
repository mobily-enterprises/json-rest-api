import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import knexLib from 'knex'
import {
  FileHandlingPlugin,
  RestApiBulkWriteUnsupportedError,
  RestApiRecordsNotFoundError,
  RestApiResourceError,
  RestApiScopedQueryReadOnlyError,
  RestApiUniqueViolationError,
  RestApiValidationError,
  createSystemContext
} from '../index.js'
import { PositioningPlugin } from '../plugins/core/rest-api-positioning-plugin.js'
import { readOnlyQueryBuilder } from '../plugins/core/lib/querying/read-only-query.js'
import { storageMode } from './helpers/storage-mode.js'
import { databaseClient } from './helpers/test-database.js'
import { causesOf, cleanTables, refusedAt } from './helpers/test-utils.js'
import { applyScopeFiltersToIncludeQuery } from '../plugins/core/lib/querying/include-query-helpers.js'
import { DATA_ACCESS_TABLES, HARDENING_TABLES, addHardeningResources, createDataAccessFixture, seedLedger, workspaceA, workspaceB } from './fixtures/data-access-api.js'

// Regression tests for the security review of many-row writes, scoped reads and locks.
// An error of Class among the error's causes, holding what `holds` checks when given.
const isA = (Class, holds = () => true) => error => causesOf(error).some(reason => reason instanceof Class && holds(reason))
const forbidden = isA(RestApiResourceError, reason => reason.subtype === 'forbidden')
// Each error of the cause chain, outermost first.
const described = error => causesOf(error).map(reason => `${reason.name}: ${reason.message}${reason.details?.fields ? ` ${reason.details.fields}` : ''}`).join(' <- ')
const tableOnly = storageMode.isAnyApi() && 'needs table storage'
// A caller whose workspace does not resolve: optional owner filters stay open.
const anonymous = () => ({ visibility: { groups: ['g1'] } })
// Every fixture table but da_ranked, so a table the shared fixture gains is left unpositioned too.
const UNPOSITIONED = [...Object.values(DATA_ACCESS_TABLES), ...HARDENING_TABLES.filter(table => table !== 'da_ranked')]

it('readOnlyQueryBuilder refuses anything that is not a Knex query builder', () => {
  for (const value of [{}, null, { where () {} }, 'select 1']) {
    assert.throws(() => readOnlyQueryBuilder(value), { name: 'TypeError', message: 'readOnlyQueryBuilder needs a Knex query builder' }, String(value))
  }
})

it('refuses to scope an include read for a resource it cannot filter', async () => {
  // Builds and never runs a query, so it needs no connection.
  const knex = knexLib({ client: 'better-sqlite3', useNullAsDefault: true })
  try {
    for (const scopes of [{}, { notes: { vars: { schemaInfo: { tableName: 'notes' } } } }]) {
      await assert.rejects(applyScopeFiltersToIncludeQuery({ query: knex('notes'), scopes, scopeName: 'notes', requestContext: {}, db: knex }),
        error => error instanceof RestApiResourceError && error.subtype === 'related_type_not_found' && error.message === "Related resource type 'notes' is not registered. Add resource 'notes' or correct the relationship that names it.")
    }
  } finally { await knex.destroy() }
})

describe(`Data-access hardening (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    fixture = await createDataAccessFixture({
      extraPlugins: async api => {
        // Positioning applies to every resource it does not exclude; only da_ranked is positioned.
        if (!storageMode.isAnyApi()) await api.use(PositioningPlugin, { excludeResources: ['system_migrations', 'system_logs', ...UNPOSITIONED] })
        await api.use(FileHandlingPlugin)
      }
    })
    const hook = (functionName, handler) => ({ functionName, handler })
    await fixture.api.customize({
      hooks: {
        // Masks a field in every read record the caller names.
        enrichRecord: hook('hardening-mask', ({ context }) => {
          if (!context.maskField || !Array.isArray(context.record?.data)) return
          for (const entry of context.record.data) entry.attributes[context.maskField] = `masked:${context.lock === true}`
        }),
        checkDataPermissions: hook('hardening-deny', ({ context }) => {
          if (context.denyIds?.includes(String(context.id))) throw new RestApiResourceError('Denied', { subtype: 'forbidden' })
        }),
        checkPermissions: hook('hardening-permissions', async ({ context, scopeName }) => {
          const original = context.originalContext || {}
          original.permissionCalls?.push([scopeName, context.method, context.stage, ...['scopedQuery', 'distinctValues', 'lock'].filter(flag => original[flag] === true)])
          if (context.method === 'post' && original.denyPost) throw new RestApiResourceError('No posts', { subtype: 'forbidden' })
          if (context.method === 'patch' && original.denyPatch) throw new RestApiResourceError('No patches', { subtype: 'forbidden' })
          if (context.method === 'delete' && original.denyDelete) throw new RestApiResourceError('No deletes', { subtype: 'forbidden' })
          if (context.method === 'query' && original.denyQuery) throw new RestApiResourceError('No queries', { subtype: 'forbidden' })
          if (context.method === 'query' && original.denyQueryOf === scopeName) throw new RestApiResourceError(`No queries of ${scopeName}`, { subtype: 'forbidden' })
          // Another writer moves rows to workspace B between the visibility read and the write.
          if (original.moveToB && context.stage === 'record') await original.transaction('da_entries').whereIn('id', original.moveToB).update({ workspace_id: 'ws-b' })
        })
      }
    })
    if (storageMode.isAnyApi()) return
    // Ahead of the many-row refusals of positions and file fields, a handler that returns false when asked to.
    const stopsByFalse = (functionName, beforeFunction) => ({ functionName, beforeFunction, handler: ({ context }) => { if (context.stopByFalse) return false } })
    await fixture.api.customize({
      hooks: {
        beforeProcessingPostMany: stopsByFalse('stops-before-post-many-refusals', 'refuse-positions-post-many'),
        beforeProcessingPatchMany: stopsByFalse('stops-before-patch-many-refusals', 'refuse-positions-patch-many')
      }
    })
    await addHardeningResources(fixture.api)
  })
  after(async () => { await fixture?.close() })

  const resetAll = async () => {
    if (!storageMode.isAnyApi()) await cleanTables(fixture.knex, HARDENING_TABLES)
    await seedLedger(fixture)
  }
  const count = async query => Number((await query.count({ total: '*' }).first()).total)
  // A refusal of the whole resource comes before the read sends anything.
  const refusedBeforeAnyStatement = async read => {
    const { statements, sql } = await fixture.measure(() => assert.rejects(read(), forbidden))
    assert.equal(statements, 0, sql.join(' | '))
  }
  // What a refused caller learns from each probing read, and how many statements it sent.
  const refusedProbes = async (probes, refusal) => {
    const answers = {}
    for (const [name, read] of Object.entries(probes)) {
      let answer
      const { statements } = await fixture.measure(async () => {
        try { await read(); answer = 'answered' } catch (error) {
          answer = described(error)
        }
      })
      answers[name] = { answer, statements }
    }
    const refused = { answer: `RestApiResourceError: ${refusal}`, statements: 0 }
    assert.deepEqual(answers, Object.fromEntries(Object.keys(probes).map(name => [name, refused])))
  }

  describe('scopedQuery', () => {
    it('cannot be widened by OR conditions a caller adds', async () => {
      await resetAll()
      const entries = fixture.api.resources.da_entries
      // Resolves to { query }: awaiting the builder itself would run it.
      const scoped = () => entries.scopedQuery({}, workspaceA())
      assert.equal(await count((await scoped()).query), 3)
      assert.equal(await count((await scoped()).query.whereRaw('1 = 0 or 1 = 1')), 3)
      assert.equal(await count((await scoped()).query.whereRaw('1 = 0').orWhereRaw('1 = 1')), 3)
      if (!storageMode.isAnyApi()) {
        assert.equal(await count((await scoped()).query.where('amount', '<', 0).orWhere('workspace_id', 'ws-b')), 0)
        assert.equal(await count((await scoped()).query.where('amount', '>', 0).orWhereIn('id', [7, 8, 9])), 3)
        const { query } = await entries.scopedQuery({ alias: 'e' }, workspaceA())
        const codes = await query.where('e.amount', '>', 10).orWhere('e.code', 'E7').orderBy('e.id').pluck('e.code')
        assert.deepEqual(codes, ['E2', 'E3'])
      }
    })

    it('refuses set operations, common table expressions, the client and property tricks', async () => {
      await resetAll()
      const { query } = await fixture.api.resources.da_entries.scopedQuery({}, workspaceA())
      for (const [method, args] of [
        ['with', ['x', fixture.knex.raw('select 1')]], ['withRecursive', ['x', fixture.knex.raw('select 1')]],
        ['withMaterialized', ['x', fixture.knex.raw('select 1')]], ['union', [fixture.knex('da_entries')]],
        ['unionAll', [fixture.knex('da_entries')]], ['intersect', [fixture.knex('da_entries')]],
        ['except', [fixture.knex('da_entries')]], ['fromRaw', ['da_entries']]
      ]) {
        assert.throws(() => query[method](...args), RestApiScopedQueryReadOnlyError, method)
      }
      assert.throws(() => query.client, RestApiScopedQueryReadOnlyError)
      assert.throws(() => { query.client = null }, RestApiScopedQueryReadOnlyError)
      assert.throws(() => Object.defineProperty(query, '_method', { value: 'del' }), RestApiScopedQueryReadOnlyError)
      assert.throws(() => { delete query._statements }, RestApiScopedQueryReadOnlyError)
      assert.throws(() => { delete query._method }, RestApiScopedQueryReadOnlyError)
      // Compilers take a read-only builder as a subquery value, whatever database this run
      // uses: MySQL's inspects it as an object, SQLite's rewrites its limit.
      for (const client of ['mysql2', 'better-sqlite3']) {
        const db = knexLib({ client, useNullAsDefault: true })
        const subquery = readOnlyQueryBuilder(db('da_entries').select('account_id').limit(1))
        assert.match(db('da_accounts').where('id', '=', subquery).toSQL().sql, /= \(select `account_id` from `da_entries` limit \?\)/, client)
        await db.destroy()
      }
      assert.throws(() => { query._statements = [] }, RestApiScopedQueryReadOnlyError)
      assert.throws(() => { query._single = {} }, RestApiScopedQueryReadOnlyError)
      // The statement lists read as frozen copies, so they cannot change in place.
      const narrowed = query.clone().whereRaw('1 = 1')
      const statements = narrowed._statements
      assert.ok(statements.length && Object.isFrozen(statements) && statements.every(statement => Object.isFrozen(statement)))
      assert.throws(() => statements.push({ grouping: 'where', type: 'whereRaw', value: fixture.knex.raw('1 = 1') }), TypeError)
      assert.throws(() => { statements[0].value = null }, TypeError)
      // The single values read as a copy; changing it changes no query.
      narrowed._single.table = 'da_accounts'
      assert.equal(await count(narrowed), 3)
      // Knex's own methods still reach the client, and modify passes the read-only builder on.
      assert.throws(() => query.clone().modify(builder => builder.del()), RestApiScopedQueryReadOnlyError)
      assert.equal(await count(query.clone().modify(builder => builder.whereRaw('1 = 1'))), 3)
      // A modify callback is caller code: it gets neither the client nor the source table.
      assert.throws(() => query.clone().modify(builder => builder.client), RestApiScopedQueryReadOnlyError)
      assert.throws(() => query.clone().modify(builder => { builder._single = { ...builder._single, table: 'da_entries' } }), RestApiScopedQueryReadOnlyError)
    })

    // A plain builder compiles a read-only one as a subquery from its statement copies, which dropped every join
    // before 3.1.5: the statement failed, or ran without the join's narrowing and matched more rows.
    it('keeps its joins when a plain builder compiles it as a subquery, on every compiler', async () => {
      for (const client of ['better-sqlite3', 'pg', 'mysql2']) {
        const db = knexLib({ client, useNullAsDefault: true })
        try {
          // A join a predicate names, and one whose ON clause alone narrows.
          const named = () => db('tasks as t').join('projects as p', 'p.id', 't.project_id').where('p.owner_id', 7)
          const onOnly = () => db('notes as n').join('memberships as m', function () {
            this.on('m.workspace_id', 'n.workspace_id').andOnVal('m.user_id', '=', 42)
          })
          const shapes = {
            whereExists: wrap => db('docs').whereExists(wrap(onOnly().select(1).whereColumn('n.id', 'docs.note_id'))),
            whereIn: wrap => db('docs').whereIn('note_id', wrap(onOnly().select('n.id'))),
            joinedSubquery: wrap => db('docs').join(wrap(onOnly().select('n.id')).as('v'), 'v.id', 'docs.note_id'),
            fromSubquery: wrap => db.from(wrap(onOnly().select('n.id')).as('v')).select('v.id'),
            namedJoin: wrap => db('docs').whereExists(wrap(named().select(1).whereColumn('t.id', 'docs.task_id'))),
            // A derived table over a read-only builder with a join (a JSKIT join source's shape), in a plain whereExists.
            derivedTable: wrap => db('users as u').whereExists(
              wrap(db.from(wrap(named().select('t.id', 't.owner_id')).as('k'))).select(1).whereColumn('k.owner_id', 'u.id')
            )
          }
          for (const [shape, build] of Object.entries(shapes)) {
            const plain = build(builder => builder).toSQL()
            const readOnly = build(builder => readOnlyQueryBuilder(builder)).toSQL()
            assert.match(plain.sql, /\bjoin\b/i, `${client} ${shape}`)
            assert.equal(readOnly.sql, plain.sql, `${client} ${shape}`)
            assert.deepEqual(readOnly.bindings, plain.bindings, `${client} ${shape}`)
          }
          // The copies still refuse changes, and a copied join is still a join.
          const statements = readOnlyQueryBuilder(onOnly())._statements
          const join = statements.find(statement => statement.joinType)
          assert.equal(join.grouping, 'join', client)
          assert.ok(Object.isFrozen(statements) && Object.isFrozen(join), client)
          assert.throws(() => statements.push({ grouping: 'where', type: 'whereRaw', value: db.raw('1 = 1') }), TypeError, client)
          assert.throws(() => { join.table = 'other' }, TypeError, client)
        } finally {
          await db.destroy()
        }
      }
    })

    it('keeps its joins when a plain builder runs it as a subquery', { skip: tableOnly }, async () => {
      await resetAll()
      const db = fixture.knex
      const scoped = () => fixture.api.resources.da_entries.scopedQuery({ alias: 'e' }, workspaceA())
      // Workspace A sees E1 to E3 (amounts 10, 20, 30). The join's ON clause alone keeps E2 and E3. It answers
      // { query }, as scopedQuery does: an async function answering the builder itself would run it.
      const narrowed = async () => {
        const { query } = await scoped()
        return { query: query.join('da_accounts as ja', function () { this.on('ja.id', 'e.account_id').andOnVal('e.amount', '>', 15) }) }
      }
      const expected = ['E2', 'E3']
      const runs = {
        topLevel: subquery => subquery.orderBy('e.code').pluck('e.code'),
        whereExists: subquery => db('da_entries as o').whereExists(subquery.select(1).whereColumn('e.id', 'o.id')).orderBy('o.code').pluck('o.code'),
        whereIn: subquery => db('da_entries').whereIn('id', subquery.select('e.id')).orderBy('code').pluck('code'),
        joinedSubquery: subquery => db('da_entries as o').join(subquery.select('e.id').as('v'), 'v.id', 'o.id').orderBy('o.code').pluck('o.code'),
        fromSubquery: subquery => db.from(subquery.select('e.code').as('v')).orderBy('v.code').pluck('v.code')
      }
      for (const [shape, run] of Object.entries(runs)) {
        assert.deepEqual(await run((await narrowed()).query), expected, shape)
      }
      // A predicate on the joined table: without the join the statement fails.
      const { query } = await scoped()
      const named = query.join('da_accounts as ja', 'ja.id', 'e.account_id').where('ja.name', 'A visible').where('e.amount', '>', 15)
      assert.deepEqual(await runs.whereExists(named), expected)
    })
  })

  it('refuses scopedQuery to a caller who may not query the resource', async () => {
    await resetAll()
    const entries = fixture.api.resources.da_entries
    await refusedBeforeAnyStatement(() => entries.scopedQuery({ alias: 'e' }, { ...workspaceA(), denyQuery: true }))
    assert.equal(await count((await entries.scopedQuery({ alias: 'e' }, workspaceA())).query), 3)
  })

  it('refuses a many-row write to a caller who may not make it before it validates, reads or locks anything', async () => {
    await resetAll()
    const entries = fixture.api.resources.da_entries
    const stored = await fixture.rows('da_entries')
    const denied = { ...workspaceA(), denyPost: true, denyPatch: true, denyDelete: true }
    const writes = {
      'postMany with a field error': () => entries.postMany({ data: [{ code: 'x', amount: 'many', access_group: 'g1' }] }, denied),
      'postMany with no rows': () => entries.postMany({ data: [] }, denied),
      'postMany with an invalid chunkSize': () => entries.postMany({ data: [{ code: 'x', amount: 1, access_group: 'g1' }], chunkSize: 0 }, denied),
      'postMany probing conflict keys': () => entries.postMany({ data: [{ code: 'x', amount: 1, access_group: 'g1' }], onConflict: { keys: ['workspace_id', 'code'], action: 'ignore' } }, denied),
      'patchMany naming hidden and missing ids': () => entries.patchMany({ data: [{ id: '4', status: 'held' }, { id: '99', status: 'held' }] }, denied),
      'patchMany with a field error': () => entries.patchMany({ data: [{ id: '1', amount: 'many' }] }, denied),
      'patchWhereIds naming a missing id': () => entries.patchWhereIds({ ids: ['99'], data: { status: 'held' } }, denied),
      'patchWhere with an unknown filter': () => entries.patchWhere({ filters: { unknown: 1 }, data: { status: 'held' } }, denied),
      'deleteMany naming hidden and missing ids': () => entries.deleteMany({ ids: ['7', '99'] }, denied),
      'deleteMany with no ids': () => entries.deleteMany({ ids: [] }, denied),
      'deleteWhere without filters': () => entries.deleteWhere({}, denied)
    }
    for (const [label, write] of Object.entries(writes)) {
      const { statements, sql } = await fixture.measure(() => assert.rejects(write(), forbidden, label))
      assert.equal(statements, 0, `${label}: ${sql.join(' | ')}`)
    }
    assert.deepEqual(await fixture.rows('da_entries'), stored)
  })

  // The owner refusal, with no field or filter it could describe.
  const ownerRefusal = error => causesOf(error).some(reason => reason.code === 'REST_API_AUTOFILTER_CONTEXT' &&
    reason.message === "'da_entries' records belong to an owner, and none was found for this caller (autofilter resolver 'workspace')" && reason.details?.violations === undefined)

  it('refuses a many-row write to a caller without its owner before it validates, reads or locks anything', async () => {
    await resetAll()
    const entries = fixture.api.resources.da_entries
    const stored = await fixture.rows('da_entries')
    const ownerless = { visibility: { groups: ['g1'] } }
    const writes = {
      'postMany with a field error': () => entries.postMany({ data: [{ code: 'x', amount: 'many', bogus: 1 }] }, ownerless),
      'postMany with conflict keys without the owner': () => entries.postMany({ data: [{ code: 'x', amount: 1, access_group: 'g1' }], onConflict: { keys: ['code'], action: 'ignore' } }, ownerless),
      'postMany with no rows': () => entries.postMany({ data: [] }, ownerless),
      'patchMany with a field error': () => entries.patchMany({ data: [{ id: '1', amount: 'many', bogus: 1 }] }, ownerless),
      'patchMany changing the owner': () => entries.patchMany({ data: [{ id: '1', workspace_id: 'ws-b' }] }, ownerless),
      'patchWhereIds with a field error': () => entries.patchWhereIds({ ids: ['1'], data: { amount: 'many' } }, ownerless),
      'patchWhere with an unknown filter': () => entries.patchWhere({ filters: { unknown: 1 }, data: { status: 'held' } }, ownerless),
      'deleteMany with no ids': () => entries.deleteMany({ ids: [] }, ownerless),
      'deleteWhere with an unknown filter': () => entries.deleteWhere({ filters: { unknown: 1 } }, ownerless),
      'deleteWhere without filters': () => entries.deleteWhere({}, ownerless)
    }
    for (const [label, write] of Object.entries(writes)) {
      const { statements, sql } = await fixture.measure(() => assert.rejects(write(), ownerRefusal, label))
      assert.equal(statements, 0, `${label}: ${sql.join(' | ')}`)
    }
    assert.deepEqual(await fixture.rows('da_entries'), stored)
  })

  it('refuses scopedQuery to a caller who may not query before it validates the request', async () => {
    await resetAll()
    const entries = fixture.api.resources.da_entries
    const denied = { ...workspaceA(), denyQuery: true }
    await refusedProbes({
      'unknown option': () => entries.scopedQuery({ nope: 1 }, denied),
      'bad purpose': () => entries.scopedQuery({ purpose: 'nope' }, denied),
      'bad alias': () => entries.scopedQuery({ alias: '1 or 1' }, denied),
      'unknown column': () => entries.scopedQuery({ columns: ['nope'] }, denied),
      'unknown filter': () => entries.scopedQuery({ filters: { nope: 1 } }, denied),
      'bad filter value': () => entries.scopedQuery({ filters: { amount: { nope: 1 } } }, denied)
    }, 'No queries')
  })

  it('asks a scoped read\'s permission as a query of its resource, first at the request stage, with its flag', async () => {
    await resetAll()
    const { da_entries: entries, da_events: events, da_jobs: jobs } = fixture.api.resources
    // The read's own resource; the linked targets a read checks ask their own.
    const asked = async (scopeName, read) => {
      const permissionCalls = []
      await read({ ...workspaceA(), permissionCalls })
      return permissionCalls.filter(([name]) => name === scopeName).map(([, ...call]) => call)
    }
    const both = (...flags) => [['query', 'request', ...flags], ['query', 'record', ...flags]]
    assert.deepEqual(await asked('da_entries', context => entries.scopedQuery({ alias: 'e' }, context)), both('scopedQuery'))
    assert.deepEqual(await asked('da_events', context => events.distinctValues({ field: 'actor' }, context)), both('distinctValues'))
    // queryAll's own check, then each page's query.
    assert.deepEqual(await asked('da_entries', context => entries.queryAll({}, context)), [['query', 'request'], ...both()])
    if (storageMode.isAnyApi()) return
    await fixture.seed('da_jobs', [{ id: '1', state: 'queued', priority: 1, workspace_id: 'ws-a' }])
    await fixture.api.transaction(async transaction => {
      assert.deepEqual(await asked('da_entries', context => entries.lockByIds({ ids: ['1'], transaction }, context)), both('lock'))
      assert.deepEqual(await asked('da_entries', context => entries.lockWhere({ filters: { status: 'open' }, transaction }, context)), both('lock'))
      assert.deepEqual(await asked('da_jobs', context => jobs.claim({ filters: { state: 'queued' }, transaction }, context)), both('lock'))
    })
  })

  it('refuses queryAll and lock reads naming the fields of a type the caller may not query before validating them', { skip: tableOnly }, async () => {
    await resetAll()
    const entries = fixture.api.resources.da_entries
    const noEvents = { ...workspaceA(), denyQueryOf: 'da_events' }
    const noAccounts = { ...workspaceA(), denyQueryOf: 'da_accounts' }
    await refusedProbes({ 'queryAll naming a blob of da_events': () => entries.queryAll({ queryParams: { fields: { da_events: 'payload' } } }, noEvents) }, 'No queries of da_events')
    await fixture.api.transaction(async transaction => {
      await refusedProbes({
        'lockByIds naming a field of da_accounts': () => entries.lockByIds({ ids: ['1'], queryParams: { fields: { da_accounts: 'nope' } }, transaction }, noAccounts),
        'lockWhere naming a field of da_accounts': () => entries.lockWhere({ filters: { status: 'open' }, queryParams: { fields: { da_accounts: 'nope' } }, transaction }, noAccounts)
      }, 'No queries of da_accounts')
    })
    // A caller who may query both keeps the validation answer.
    await assert.rejects(entries.queryAll({ queryParams: { fields: { da_events: 'payload' } } }, workspaceA()), refusedAt('fields.da_events', { rule: 'blob_read' }))
  })

  it('refuses queryAll to a caller who may not query before it validates the request', async () => {
    await resetAll()
    const { da_entries: entries, da_events: events } = fixture.api.resources
    const denied = { ...workspaceA(), denyQuery: true }
    await refusedProbes({
      'unknown option': () => entries.queryAll({ nope: 1 }, denied),
      'bad page size': () => entries.queryAll({ pageSize: 0 }, denied),
      'bad row limit': () => entries.queryAll({ rowLimit: 0 }, denied),
      'a page': () => entries.queryAll({ queryParams: { page: { size: 5 } } }, denied),
      // Only table storage declares the blob, which queryAll refuses to read.
      ...(storageMode.isAnyApi() ? {} : { 'a blob field': () => events.queryAll({ queryParams: { fields: { da_events: 'payload' } } }, denied) })
    }, 'No queries')
  })

  describe('upserts', { skip: tableOnly }, () => {
    it('refuses repeated keys whatever the action, and a merge row with an id; an ignore row with another workspace\'s id never reaches its row', async () => {
      await resetAll()
      await fixture.seed('da_labels', [
        { id: '1', name: 'urgent', color: 'red', slug: 'a-urgent', workspace_id: 'ws-a' },
        { id: '2', name: 'urgent', color: 'blue', slug: 'b-urgent', workspace_id: 'ws-b' }
      ])
      const labels = fixture.api.resources.da_labels
      const byName = action => ({ keys: ['workspace_id', 'name'], action, ...(action === 'merge' ? { merge: ['color'] } : {}) })
      for (const action of ['ignore', 'merge']) {
        await assert.rejects(labels.postMany({ data: [{ name: 'twice', color: 'a' }, { name: 'twice', color: 'b' }], onConflict: byName(action) }, workspaceA()), isA(RestApiValidationError), action)
      }
      // An explicit id would reach workspace B's row through the primary key. A merge refuses it; an ignore never
      // updates, and skips the row when its keys match the caller's own row or fails on the id as a duplicate.
      await assert.rejects(labels.postMany({ data: [{ id: '2', name: 'urgent', color: 'black' }], onConflict: byName('merge') }, workspaceA()), isA(RestApiValidationError))
      const skipped = await labels.postMany({ data: [{ id: '2', name: 'urgent', color: 'black' }], returning: 'minimal', onConflict: byName('ignore') }, workspaceA())
      assert.deepEqual(skipped.data, [])
      // The refusal names the id, never whose row holds it.
      const primaryKeyClash = error => {
        assert.equal(error.code, 'REST_API_UNIQUE_VIOLATION', error.stack)
        const refusal = causesOf(error).at(-1)
        assert.deepEqual([refusal.message, refusal.details.field, refusal.details.value], ['da_labels already has a record with this id; choose another id', 'id', '2'])
        return true
      }
      await assert.rejects(labels.postMany({ data: [{ id: '2', name: 'other', color: 'black' }], onConflict: byName('ignore') }, workspaceA()), primaryKeyClash)
      assert.deepEqual((await fixture.rows('da_labels')).map(row => [row.workspace_id, row.color]), [['ws-a', 'red'], ['ws-b', 'blue']])
    })

    it('merges with flat statement counts and checks patch permission on the rows it updates', async () => {
      const labels = fixture.api.resources.da_labels
      const run = async size => {
        await resetAll()
        await fixture.seed('da_labels', Array.from({ length: size }, (_, index) => ({ id: String(index + 1), name: `L${index}`, color: 'red', workspace_id: 'ws-a' })))
        const data = Array.from({ length: size * 2 }, (_, index) => ({ name: `L${index}`, color: 'green' }))
        const measured = await fixture.measure(() => labels.postMany({ data, returning: 'minimal', onConflict: { keys: ['workspace_id', 'name'], action: 'merge', merge: ['color'] } }, workspaceA()))
        assert.equal(measured.result.data.length, size * 2)
        assert.deepEqual(measured.result.data.slice(0, size).map(item => String(item.id)), Array.from({ length: size }, (_, index) => String(index + 1)))
        const stored = await fixture.rows('da_labels')
        assert.equal(stored.length, size * 2)
        assert.ok(stored.every(row => row.color === 'green' && row.workspace_id === 'ws-a'))
        return measured.statements
      }
      // The first upsert on a table also reads its unique indexes.
      await run(4)
      assert.equal(await run(4), await run(60))

      await resetAll()
      await fixture.seed('da_labels', [{ id: '1', name: 'kept', color: 'red', workspace_id: 'ws-a' }])
      const merge = { keys: ['workspace_id', 'name'], action: 'merge', merge: ['color'] }
      // The refused merge finds the matched row by a read that locks nothing.
      const refused = await fixture.measure(() => assert.rejects(labels.postMany({ data: [{ name: 'kept', color: 'x' }, { name: 'new', color: 'x' }], onConflict: merge }, { ...workspaceA(), denyPatch: true }), forbidden))
      assert.deepEqual(refused.sql.filter(statement => /\bfor (update|share|no key update)\b|\block in share mode\b|where 0 = 1/i.test(statement)), [], refused.sql.join(' | '))
      assert.deepEqual((await fixture.rows('da_labels')).map(row => [row.name, row.color]), [['kept', 'red']])
      // Rows that only insert need no patch permission.
      await labels.postMany({ data: [{ name: 'new', color: 'x' }], onConflict: merge }, { ...workspaceA(), denyPatch: true })

      // Merged rows are patches: a per-record patch hook without a batch form refuses merge, not ignore.
      const hooked = fixture.api.resources.da_merge_hooked
      await hooked.post({ data: { name: 'one', color: 'red' } })
      await assert.rejects(hooked.postMany({ data: [{ name: 'one', color: 'x' }], onConflict: { keys: ['name'], action: 'merge' } }), isA(RestApiBulkWriteUnsupportedError))
      const ignored = await hooked.postMany({ data: [{ name: 'one' }, { name: 'two' }], returning: 'minimal', onConflict: { keys: ['name'], action: 'ignore' } })
      assert.equal(ignored.data.length, 1)
    })

    it('merges only the fields a row supplies, never schema defaults', async () => {
      await resetAll()
      const stock = fixture.api.resources.da_stock
      await fixture.knex('da_stock').insert({ id: 1, sku: 'A', active: true, qty: 5, note: 'kept', label: 'old' })
      const merge = onConflict => stock.postMany({ data: [{ sku: 'A', active: true, note: 'new' }], onConflict: { keys: ['sku', 'active'], action: 'merge', ...onConflict } })
      const stored = async () => {
        const row = await fixture.knex('da_stock').where('id', 1).first()
        return [Number(row.qty), row.note, row.label]
      }
      // qty defaults to 0 and was not sent; the setter adds label from sku.
      await merge({})
      assert.deepEqual(await stored(), [5, 'new', 'label-A'])
      await fixture.knex('da_stock').where('id', 1).update({ note: 'kept', label: 'old' })
      await merge({ merge: ['qty', 'note'] })
      assert.deepEqual(await stored(), [5, 'new', 'old'])
      assert.equal(await count(fixture.knex('da_stock')), 1)
    })

    it('compares conflict keys exactly, after each field\'s read normalization', async () => {
      await resetAll()
      const stock = fixture.api.resources.da_stock
      await fixture.knex('da_stock').insert({ id: 1, sku: 'ab', active: true, qty: 5, note: 'kept' })
      const onConflict = action => ({ keys: ['sku', 'active'], action, ...(action === 'merge' ? { merge: ['qty'] } : {}) })
      // Booleans come back as 1 or true depending on the database; both match true.
      await stock.postMany({ data: [{ sku: 'ab', active: true, qty: 9 }], onConflict: onConflict('merge') })
      const ignored = await stock.postMany({ data: [{ sku: 'ab', active: true }], returning: 'minimal', onConflict: onConflict('ignore') })
      assert.deepEqual(ignored.data, [])
      assert.deepEqual((await fixture.knex('da_stock').select('sku', 'qty')).map(row => [row.sku, Number(row.qty)]), [['ab', 9]])
      // MySQL's default collations ignore case, so the database matches a key that is
      // not equal. The test databases use utf8mb4_bin; give the column a _ci collation.
      const sku = collation => fixture.knex.raw(`ALTER TABLE da_stock MODIFY sku VARCHAR(40) CHARACTER SET utf8mb4 COLLATE ${collation} NOT NULL`)
      if (databaseClient === 'mysql2') await sku('utf8mb4_general_ci')
      try {
        for (const action of ['ignore', 'merge']) {
          const upsert = stock.postMany({ data: [{ sku: 'AB', active: true, qty: 1 }], onConflict: onConflict(action) })
          if (databaseClient === 'mysql2') {
            await assert.rejects(upsert, isA(RestApiResourceError, reason => reason.subtype === 'conflict' && /match exactly/.test(reason.message)), action)
          } else {
            await upsert
            await fixture.knex('da_stock').where('sku', 'AB').del()
          }
        }
        if (databaseClient === 'mysql2') {
          // The refusal names the row the database matched only by its collation, here the second.
          const atSecondRow = isA(RestApiResourceError, reason => /match exactly/.test(reason.message) &&
            reason.details.index === 1 && reason.details.path === 'data.1')
          for (const action of ['ignore', 'merge']) {
            await assert.rejects(stock.postMany({ data: [{ sku: 'zz', active: true, qty: 1 }, { sku: 'AB', active: true, qty: 1 }], onConflict: onConflict(action) }), atSecondRow, action)
          }
        }
      } finally {
        if (databaseClient === 'mysql2') await sku('utf8mb4_bin')
      }
      assert.deepEqual((await fixture.knex('da_stock').select('sku', 'qty')).map(row => [row.sku, Number(row.qty)]), [['ab', 9]])
    })

    it('refuses two rows of one upsert whose keys only the collation equates, writing neither', { skip: databaseClient !== 'mysql2' && 'needs a case-insensitive collation' }, async () => {
      await resetAll()
      const stock = fixture.api.resources.da_stock
      await fixture.knex('da_stock').insert({ id: 1, sku: 'ab', active: true, qty: 5, note: 'kept' })
      const onConflict = action => ({ keys: ['sku', 'active'], action, ...(action === 'merge' ? { merge: ['qty'] } : {}) })
      const sku = collation => fixture.knex.raw(`ALTER TABLE da_stock MODIFY sku VARCHAR(40) CHARACTER SET utf8mb4 COLLATE ${collation} NOT NULL`)
      await sku('utf8mb4_general_ci')
      try {
        for (const action of ['ignore', 'merge']) {
          // A stored key the second row matches only by the collation: refused at that row.
          await assert.rejects(stock.postMany({ data: [{ sku: 'ab', active: true, qty: 2 }, { sku: 'AB', active: true, qty: 3 }], onConflict: onConflict(action) }),
            isA(RestApiResourceError, reason => /match exactly/.test(reason.message) && reason.details.index === 1), `${action}, stored`)
          // A new key twice: the second insert meets the first as a duplicate.
          await assert.rejects(stock.postMany({ data: [{ sku: 'cd', active: true, qty: 2 }, { sku: 'CD', active: true, qty: 3 }], onConflict: onConflict(action) }),
            error => isA(RestApiUniqueViolationError)(error), `${action}, new`)
        }
      } finally {
        await sku('utf8mb4_bin')
      }
      assert.deepEqual((await fixture.knex('da_stock').select('sku', 'qty')).map(row => [row.sku, Number(row.qty)]), [['ab', 5]])
    })

    it('refuses merge when no unique index covers the conflict keys', async () => {
      await resetAll()
      const flags = fixture.api.resources.da_flags
      await flags.post({ data: { name: 'one' } })
      await assert.rejects(flags.postMany({ data: [{ name: 'one', color: 'red' }], onConflict: { keys: ['name'], action: 'merge' } }), isA(RestApiBulkWriteUnsupportedError, reason => /no unique index/.test(reason.message)))
      if (databaseClient === 'mysql2') {
        await assert.rejects(flags.postMany({ data: [{ name: 'one' }], onConflict: { keys: ['name'], action: 'ignore' } }), isA(RestApiBulkWriteUnsupportedError))
      }
      assert.equal(await count(fixture.knex('da_flags')), 1)
    })

    it('refuses merge when only a deferrable unique constraint covers the conflict keys', { skip: databaseClient !== 'pg' && 'PostgreSQL only' }, async () => {
      await resetAll()
      // ON CONFLICT, which inserts the new rows, refuses a deferrable constraint as its arbiter.
      await fixture.knex.raw('alter table ?? add constraint ?? unique (??) deferrable initially immediate', ['da_flags', 'da_flags_name_deferrable', 'name'])
      try {
        const flags = fixture.api.resources.da_flags
        await flags.post({ data: { name: 'one' } })
        await assert.rejects(flags.postMany({ data: [{ name: 'one', color: 'red' }, { name: 'two' }], onConflict: { keys: ['name'], action: 'merge' } }), isA(RestApiBulkWriteUnsupportedError, reason => /no unique index/.test(reason.message)))
        assert.equal(await count(fixture.knex('da_flags')), 1)
      } finally {
        await fixture.knex.raw('alter table ?? drop constraint ??', ['da_flags', 'da_flags_name_deferrable'])
      }
    })
  })

  describe('shared rows', { skip: tableOnly }, () => {
    it('refuses relationship changes on shared rows and leaves links to hidden targets', async () => {
      await resetAll()
      await fixture.seed('da_tags', [{ id: '1', name: 'shared', workspace_id: null }, { id: '2', name: 'mine', workspace_id: 'ws-a' }])
      await fixture.seed('da_tag_items', [
        { id: '1', tag_id: 1, entry_id: 1 },
        { id: '2', tag_id: 1, entry_id: 7 },
        { id: '3', tag_id: 2, entry_id: 1 },
        { id: '4', tag_id: 2, entry_id: 7 }
      ])
      const tags = fixture.api.resources.da_tags
      const link = (id, entryId) => ({ id, relationshipName: 'items', relationshipData: [{ type: 'da_entries', id: entryId }] })
      const pivots = async () => (await fixture.rows('da_tag_items')).map(row => `${row.tag_id}-${row.entry_id}`)
      await assert.rejects(tags.deleteRelationship(link('1', '7'), workspaceA()), forbidden)
      await assert.rejects(tags.deleteRelationship(link('1', '1'), workspaceA()), forbidden)
      await assert.rejects(tags.postRelationship(link('1', '2'), workspaceA()), forbidden)
      // Workspace A cannot see entry 7, so removing that link from its own tag leaves it, like a missing one.
      await tags.deleteRelationship(link('2', '7'), workspaceA())
      assert.deepEqual(await pivots(), ['1-1', '1-7', '2-1', '2-7'])
      await tags.deleteRelationship(link('2', '1'), workspaceA())
      await tags.deleteRelationship(link('1', '7'), createSystemContext('tidy shared tags'))
      assert.deepEqual(await pivots(), ['1-1', '2-7'])
    })

    it('refuses every write when an optional owner does not resolve, and leaves every row', async () => {
      await resetAll()
      await fixture.seed('da_notes', [
        { id: '1', body: 'shared', workspace_id: null },
        { id: '2', body: 'a', workspace_id: 'ws-a' },
        { id: '3', body: 'b', workspace_id: 'ws-b' }
      ])
      const notes = fixture.api.resources.da_notes
      const missingOwner = error => causesOf(error).some(reason => reason.code === 'REST_API_AUTOFILTER_CONTEXT' &&
        reason.message === "'da_notes' records belong to an owner, and none was found for this caller (autofilter resolver 'workspace')")
      // Reads are not narrowed by the optional owner.
      assert.equal(await count((await notes.scopedQuery({}, anonymous())).query), 3)
      assert.equal((await notes.query({}, anonymous())).data.length, 3)
      const writes = {
        post: () => notes.post({ data: { body: 'x', workspace_id: 'ws-b' } }, anonymous()),
        postShared: () => notes.post({ data: { body: 'new shared' } }, anonymous()),
        put: () => notes.put({ id: '3', data: { body: 'x', workspace_id: 'ws-b' } }, anonymous()),
        putCreate: () => notes.put({ id: '9', data: { body: 'x', workspace_id: 'ws-b' } }, anonymous()),
        patch: () => notes.patch({ id: '3', data: { body: 'x' } }, anonymous()),
        delete: () => notes.delete({ id: '3' }, anonymous()),
        postMany: () => notes.postMany({ data: [{ body: 'x', workspace_id: 'ws-b' }] }, anonymous()),
        postManyShared: () => notes.postMany({ data: [{ body: 'new shared' }] }, anonymous()),
        patchMany: () => notes.patchMany({ data: [{ id: '3', body: 'x' }] }, anonymous()),
        patchManyShared: () => notes.patchMany({ data: [{ id: '1', body: 'x' }] }, anonymous()),
        patchWhere: () => notes.patchWhere({ all: true, data: { body: 'x' } }, anonymous()),
        deleteMany: () => notes.deleteMany({ ids: ['2', '3'] }, anonymous()),
        deleteManyShared: () => notes.deleteMany({ ids: ['1'] }, anonymous()),
        deleteWhere: () => notes.deleteWhere({ all: true }, anonymous()),
        // Malformed many-row writes get the owner refusal, not their field or filter errors.
        postManyMalformed: () => notes.postMany({ data: [{ body: 5, bogus: 1 }] }, anonymous()),
        patchManyMalformed: () => notes.patchMany({ data: [{ id: '3', bogus: 1 }] }, anonymous()),
        patchWhereIdsMalformed: () => notes.patchWhereIds({ ids: [], data: { body: 'x' } }, anonymous()),
        patchWhereUnknownFilter: () => notes.patchWhere({ filters: { nope: 1 }, data: { body: 'x' } }, anonymous()),
        deleteManyNoIds: () => notes.deleteMany({ ids: [] }, anonymous()),
        deleteWhereUnknownFilter: () => notes.deleteWhere({ filters: { nope: 1 } }, anonymous()),
        patchRelationship: () => notes.patchRelationship({ id: '3', relationshipName: 'entry', relationshipData: null }, anonymous()),
        bulkWriteScope: () => notes.scopedQuery({ purpose: 'bulk-write' }, anonymous()),
        lockScope: () => notes.scopedQuery({ purpose: 'lock' }, anonymous())
      }
      for (const [name, write] of Object.entries(writes)) await assert.rejects(write(), missingOwner, name)
      await fixture.api.transaction(async transaction => {
        await assert.rejects(notes.lockByIds({ ids: ['2', '3'], transaction }, anonymous()), missingOwner, 'lockByIds')
        await assert.rejects(notes.lockWhere({ filters: {}, transaction }, anonymous()), missingOwner, 'lockWhere')
        await assert.rejects(notes.claim({ filters: {}, transaction }, anonymous()), missingOwner, 'claim')
      })
      const stored = await fixture.rows('da_notes')
      assert.deepEqual(stored.map(row => [row.body, row.workspace_id]), [['shared', null], ['a', 'ws-a'], ['b', 'ws-b']])
    })
  })

  describe('row moves between the visibility read and the write', { skip: tableOnly }, () => {
    it('writes, deletes and locks only rows still in the caller scope', async () => {
      await resetAll()
      const entries = fixture.api.resources.da_entries
      const moving = { ...workspaceA(), moveToB: ['1'] }
      await assert.rejects(entries.patchMany({ data: [{ id: '1', amount: 1 }, { id: '2', amount: 2 }] }, moving), isA(RestApiRecordsNotFoundError))
      assert.deepEqual((await fixture.knex('da_entries').where({ id: 1 }).first()).workspace_id, 'ws-a', 'the batch rolled back')

      const skipped = await entries.patchMany({ data: [{ id: '1', amount: 1 }, { id: '2', amount: 2 }], missing: 'skip', returning: 'minimal' }, moving)
      assert.deepEqual(skipped.data.map(item => String(item.id)), ['2'])
      const moved = await fixture.knex('da_entries').where({ id: 1 }).first()
      assert.deepEqual([moved.workspace_id, Number(moved.amount)], ['ws-b', 10])

      await resetAll()
      await assert.rejects(entries.deleteMany({ ids: ['1', '2'] }, moving), isA(RestApiRecordsNotFoundError))
      const deleted = await entries.deleteMany({ ids: ['1', '2'], missing: 'skip', returning: 'minimal' }, moving)
      assert.deepEqual(deleted.data.map(item => String(item.id)), ['2'])
      assert.equal((await fixture.knex('da_entries').where({ id: 1 }).first()).workspace_id, 'ws-b')

      await resetAll()
      await fixture.api.transaction(async transaction => {
        const locked = await entries.lockByIds({ ids: ['1', '2'], missing: 'skip', transaction }, { ...moving })
        assert.deepEqual(locked.data.map(record => String(record.id)), ['2'])
      })
    })
  })

  describe('lock reads', { skip: tableOnly }, () => {
    it('run the read hooks of query and get on the locked rows', async () => {
      await resetAll()
      await fixture.seed('da_jobs', [
        { id: '1', state: 'queued', priority: 1, workspace_id: 'ws-a', account_id: 1 },
        { id: '2', state: 'queued', priority: 5, workspace_id: 'ws-a', account_id: 1 }
      ])
      const entries = fixture.api.resources.da_entries
      const jobs = fixture.api.resources.da_jobs
      await fixture.api.transaction(async transaction => {
        const locked = await entries.lockByIds({ ids: ['1', '2'], transaction }, { ...workspaceA(), maskField: 'code' })
        assert.deepEqual(locked.data.map(record => record.code), ['masked:true', 'masked:true'])
        // queryParams: null reads as none, as query() takes it.
        const nullParams = await entries.lockByIds({ ids: ['1', '2'], queryParams: null, transaction }, { ...workspaceA(), maskField: 'code' })
        assert.deepEqual(nullParams.data.map(record => record.code), ['masked:true', 'masked:true'])
        await assert.rejects(entries.lockByIds({ ids: ['1', '2'], transaction }, { ...workspaceA(), denyIds: ['2'] }), forbidden)
        const claimed = await jobs.claim({ filters: { state: 'queued' }, sort: ['-priority'], limit: 2, transaction }, { ...workspaceA(), maskField: 'state' })
        assert.deepEqual(claimed.data.map(record => [String(record.id), record.state]), [['2', 'masked:true'], ['1', 'masked:true']])
        await assert.rejects(jobs.claim({ filters: { state: 'queued' }, transaction }, { ...workspaceA(), denyIds: ['1'] }), forbidden)
      })
    })

    it('refuses lockByIds, lockWhere and claim to a caller who may not query the resource', async () => {
      await resetAll()
      await fixture.seed('da_jobs', [{ id: '1', state: 'queued', priority: 1, workspace_id: 'ws-a', account_id: 1 }])
      const entries = fixture.api.resources.da_entries
      const jobs = fixture.api.resources.da_jobs
      await fixture.api.transaction(async transaction => {
        const reads = {
          lockByIds: context => entries.lockByIds({ ids: ['1'], transaction }, context),
          lockWhere: context => entries.lockWhere({ filters: { status: 'open' }, transaction }, context),
          claim: context => jobs.claim({ filters: { state: 'queued' }, transaction }, context)
        }
        for (const read of Object.values(reads)) await refusedBeforeAnyStatement(() => read({ ...workspaceA(), denyQuery: true }))
        for (const [name, read] of Object.entries(reads)) assert.ok((await read(workspaceA())).data.length > 0, name)
      })
    })

    it('refuse lockByIds, lockWhere and claim to a caller who may not query before they validate the request', async () => {
      await resetAll()
      const entries = fixture.api.resources.da_entries
      const jobs = fixture.api.resources.da_jobs
      const denied = { ...workspaceA(), denyQuery: true }
      await fixture.api.transaction(async transaction => {
        await refusedProbes({
          'lockByIds unknown sparse field': () => entries.lockByIds({ ids: ['1'], queryParams: { fields: { da_entries: 'nope' } }, transaction }, denied),
          'lockByIds other query parameter': () => entries.lockByIds({ ids: ['1'], queryParams: { include: ['account'] }, transaction }, denied),
          'lockByIds no ids': () => entries.lockByIds({ ids: [], transaction }, denied),
          'lockByIds hidden id': () => entries.lockByIds({ ids: ['7'], missing: 'throw', transaction }, denied),
          'lockByIds bad lock mode': () => entries.lockByIds({ ids: ['1'], lockMode: 'nope', transaction }, denied),
          'lockWhere unknown filter': () => entries.lockWhere({ filters: { nope: 1 }, transaction }, denied),
          'lockWhere bad limit': () => entries.lockWhere({ filters: { status: 'open' }, limit: 0, transaction }, denied),
          'lockWhere unknown sort': () => entries.lockWhere({ filters: { status: 'open' }, sort: ['nope'], transaction }, denied),
          'claim unknown filter': () => jobs.claim({ filters: { nope: 1 }, transaction }, denied),
          'claim bad limit': () => jobs.claim({ filters: { state: 'queued' }, limit: 5000, transaction }, denied),
          'claim unknown sort': () => jobs.claim({ filters: { state: 'queued' }, sort: ['nope'], transaction }, denied)
        }, 'No queries')
      })
    })

    it('locks a MySQL claim window by primary key on the bare table', { skip: databaseClient !== 'mysql2' && 'MySQL and MariaDB only' }, async () => {
      await resetAll()
      await fixture.seed('da_jobs', [
        { id: '1', state: 'queued', priority: 1, workspace_id: 'ws-a', account_id: 1 },
        { id: '2', state: 'done', priority: 5, workspace_id: 'ws-a', account_id: 1 },
        { id: '3', state: 'queued', priority: 3, workspace_id: 'ws-a', account_id: 1 }
      ])
      await fixture.api.transaction(async transaction => {
        const { result, sql } = await fixture.measure(() =>
          fixture.api.resources.da_jobs.claim({ filters: { state: 'queued' }, sort: ['-priority'], limit: 2, transaction }, workspaceA()))
        assert.deepEqual(result.data.map(record => String(record.id)), ['3', '1'])
        const [byKey] = sql.filter(statement => /skip locked/i.test(statement))
        assert.match(byKey, /where `da_jobs`\.`id` in \(\?, \?\) and `da_jobs`\.`workspace_id` = \? for update skip locked$/i)
      })
    })
  })

  describe('many-row input', { skip: tableOnly }, () => {
    it('refuses ownership changes through a polymorphic relationship', async () => {
      await resetAll()
      await fixture.seed('da_assets', [{ id: '1', name: 'logo', owner_type: null, owner_id: 'ws-a' }])
      const assets = fixture.api.resources.da_assets
      await assert.rejects(assets.patchMany({
        document: { data: [{ type: 'da_assets', id: '1', relationships: { owner: { data: { type: 'da_accounts', id: '1' } } } }] }
      }, workspaceA()), isA(RestApiValidationError))
      assert.equal((await fixture.knex('da_assets').where({ id: 1 }).first()).owner_id, 'ws-a')
    })

    it('refuses ownership changes through a polymorphic relationship in single writes', async () => {
      await resetAll()
      await fixture.seed('da_assets', [{ id: '1', name: 'logo', owner_type: null, owner_id: 'ws-a' }])
      const assets = fixture.api.resources.da_assets
      // Account 1 is visible to workspace A; its id is not workspace A's owner value.
      const document = id => ({ data: { type: 'da_assets', ...(id ? { id } : {}), attributes: { name: 'moved' }, relationships: { owner: { data: { type: 'da_accounts', id: '1' } } } } })
      const refused = refusedAt('data.relationships.owner.data.id', { rule: 'autofilter_consistency', message: /^Relationship 'owner' must point to the record 'ws-a' this request is scoped to; leave it out/ })
      await assert.rejects(assets.patch({ id: '1', document: document('1'), format: 'jsonapi', returning: 'none' }, workspaceA()), refused)
      await assert.rejects(assets.put({ id: '1', document: document('1'), format: 'jsonapi', returning: 'none' }, workspaceA()), refused)
      await assert.rejects(assets.post({ document: document(), format: 'jsonapi', returning: 'none' }, workspaceA()), refused)
      assert.deepEqual((await fixture.knex('da_assets').select('id', 'name', 'owner_id')).map(row => [String(row.id), row.name, row.owner_id]), [['1', 'logo', 'ws-a']])
    })

    for (const [path, write] of [
      ['postMany', (assets, owner) => assets.postMany({ document: { data: [{ type: 'da_assets', attributes: { name: 'new' }, relationships: { owner: { data: owner } } }] } }, workspaceA())],
      ['patchRelationship', (assets, owner) => assets.patchRelationship({ id: '1', relationshipName: 'owner', relationshipData: owner }, workspaceA())]
    ]) {
      it(`refuses ownership changes through a polymorphic relationship in ${path}`, async () => {
        await resetAll()
        await fixture.seed('da_assets', [{ id: '1', name: 'logo', owner_type: null, owner_id: 'ws-a' }])
        // Account 1 is visible to workspace A; its id is not workspace A's owner value.
        await assert.rejects(write(fixture.api.resources.da_assets, { type: 'da_accounts', id: '1' }), refusedAt('data.relationships.owner.data.id', { rule: 'autofilter_consistency' }))
        assert.deepEqual((await fixture.knex('da_assets').select('id', 'name', 'owner_id')).map(row => [String(row.id), row.name, row.owner_id]), [['1', 'logo', 'ws-a']])
      })
    }

    it('takes real Knex raw values as SQL and checks them against positions and files', async () => {
      await resetAll()
      const entries = fixture.api.resources.da_entries
      await entries.patchMany({ data: [{ id: '1', amount: fixture.knex.raw('?? + 1', ['amount']) }] }, workspaceA())
      assert.equal(Number((await fixture.knex('da_entries').where({ id: 1 }).first()).amount), 11)

      const ranked = fixture.api.resources.da_ranked
      const row = await ranked.post({ data: { name: 'first' } })
      const refusedFor = why => isA(RestApiBulkWriteUnsupportedError, reason => reason.details.reason.includes(why))
      await assert.rejects(ranked.patchMany({ data: [{ id: row.id, position: fixture.knex.raw('?', ['a0']) }] }), refusedFor('positioned'))
      const docs = fixture.api.resources.da_docs
      const doc = await docs.post({ data: { title: 'report' } })
      await assert.rejects(docs.patchMany({ data: [{ id: doc.id, attachment: fixture.knex.raw('?', ['elsewhere']) }] }), refusedFor('file fields'))
    })

    it('refuses many-row writes of positions and file fields even after an earlier handler returns false', async () => {
      await resetAll()
      const { da_ranked: ranked, da_docs: docs } = fixture.api.resources
      const row = await ranked.post({ data: { name: 'first' } })
      const doc = await docs.post({ data: { title: 'report' } })
      const stopping = { stopByFalse: true }
      const writes = {
        'postMany of a positioned resource': () => ranked.postMany({ data: [{ name: 'second' }] }, stopping),
        'patchMany of a position': () => ranked.patchMany({ data: [{ id: row.id, position: 'a0' }] }, stopping),
        'postMany of a file field': () => docs.postMany({ data: [{ title: 'other', attachment: 'elsewhere' }] }, stopping),
        'patchMany of a file field': () => docs.patchMany({ data: [{ id: doc.id, attachment: 'elsewhere' }] }, stopping)
      }
      const answers = {}
      for (const [name, write] of Object.entries(writes)) {
        answers[name] = await write().then(() => 'written', error => isA(RestApiBulkWriteUnsupportedError)(error) ? 'refused' : described(error))
      }
      assert.deepEqual(answers, Object.fromEntries(Object.keys(writes).map(name => [name, 'refused'])))
    })

    it('reports a compare-and-set row unchanged when no stored column changes', async () => {
      await resetAll()
      const flags = fixture.api.resources.da_flags
      const row = await flags.post({ data: { name: 'on' } })
      const missed = await flags.patchMany({ data: [{ id: row.id, note: 'x' }], onlyIf: { name: 'off' }, returning: 'minimal' })
      assert.deepEqual(missed.data, [])
      const hit = await flags.patchMany({ data: [{ id: row.id, note: 'x' }], onlyIf: { name: 'on' }, returning: 'minimal' })
      assert.deepEqual(hit.data.map(item => String(item.id)), [String(row.id)])
    })
  })

  // These guards run before storage, so they hold on both storages.
  describe('many-row guards', () => {
    it('refuses objects that only look like Knex raw values', async () => {
      await resetAll()
      const entries = fixture.api.resources.da_entries
      const fake = { isRawInstance: true, sql: 'amount + 1' }
      // The guard's own refusal: the field's type check would refuse the object too.
      const fakeRaw = isA(RestApiValidationError, reason => /Field 'amount' holds an object that is not a Knex raw value/.test(reason.message))
      await assert.rejects(entries.patchMany({ data: [{ id: '1', amount: fake }] }, workspaceA()), fakeRaw)
      await assert.rejects(entries.postMany({ document: { data: [{ type: 'da_entries', attributes: { code: 'R', amount: fake, access_group: 'g1' } }] } }, workspaceA()), fakeRaw)
    })

    it('patches and deletes every visible row only when asked with all: true', async () => {
      await resetAll()
      const entries = fixture.api.resources.da_entries
      for (const params of [{}, { filters: {} }, { all: false }, { all: true, filters: { status: 'open' } }]) {
        await assert.rejects(entries.patchWhere({ ...params, data: { status: 'x' } }, workspaceA()), isA(RestApiValidationError), JSON.stringify(params))
        await assert.rejects(entries.deleteWhere(params, workspaceA()), isA(RestApiValidationError), JSON.stringify(params))
      }
      const patched = await entries.patchWhere({ all: true, data: { status: 'closed' }, returning: 'minimal' }, workspaceA())
      assert.equal(patched.data.length, 3)
      const deleted = await entries.deleteWhere({ all: true, returning: 'minimal' }, workspaceB())
      assert.equal(deleted.data.length, 3)
      assert.equal((await fixture.rows('da_entries')).length, 6)
    })
  })
})
