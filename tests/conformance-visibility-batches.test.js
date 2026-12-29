import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { RestApiResourceError, RestApiValidationError } from '../lib/rest-api-errors.js'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createIdConformanceApi, createAnyApiFieldEvolutionApi, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { databaseClient } from './helpers/test-database.js'
import { filterVisibleIdentifiers } from '../plugins/core/lib/querying/include-query-helpers.js'

const tables = { memberships: 'conformance_memberships', items: 'conformance_items', groups: 'conformance_groups' }
const identifiers = (type, size) => Array.from({ length: size }, (_, index) => ({ type, id: String(index + 1) }))
const isVisibilityQuery = ({ sql }) => /^select distinct .* as ["`](?:groups_key|items_key|logical_id)["`] from /.test(sql)
const policy = async ({ query, context, column, db }) => {
  await Promise.resolve()
  if (context.hideRows) query.whereNot(column('name'), 'like', 'Hidden%')
  if (context.duplicateRows) {
    const copies = db.select(db.raw('1 as copy')).unionAll([db.select(db.raw('2 as copy')), db.select(db.raw('3 as copy'))])
    query.crossJoin(copies.as('copies'))
  }
  return true
}
const measure = async (fixture, operation) => {
  const queries = []; const rowCounts = []
  const capture = query => { if (isVisibilityQuery(query)) queries.push(query) }
  const captureRows = (rows, query) => { if (isVisibilityQuery(query)) rowCounts.push(rows.length) }
  fixture.knex.on('query', capture)
  fixture.knex.on('query-response', captureRows)
  try { return { result: await operation(), queries, rowCounts } } finally {
    fixture.knex.off('query', capture)
    fixture.knex.off('query-response', captureRows)
  }
}
const seed = (fixture, type, records) => seedStorageAdapterRecords(fixture.knex, fixture.api.resources[type].vars.schemaInfo, records)

describe(`Visibility identifier batches (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({ createApi: createIdConformanceApi, tables, apiOptions: { resourcePolicy: policy } })
    await fixture.api.customize({
      hooks: {
        checkPermissions: {
          functionName: 'visibility-batch-permissions',
          handler: ({ context, scopeName }) => {
            const request = context.originalContext
            const probe = request?.visibilityProbe
            if (context.method !== 'query' || !probe) return
            probe.permissions.push({
              scopeName,
              auth: request.auth,
              transaction: request.transaction,
              filters: request.queryParams.filters,
              id: request.id,
              schemaInfo: request.schemaInfo
            })
            if (probe.permissions.length === probe.denyAt) throw probe.failure
          }
        },
        knexQueryFiltering: {
          functionName: 'visibility-batch-filter-clone',
          handler: async ({ context }) => {
            const probe = context.visibilityProbe
            if (!probe) return
            probe.filters++
            await Promise.resolve()
            if (probe.filters === probe.failFilterAt) throw probe.failure
            if (probe.clone) context.knexQuery.query = context.knexQuery.query.clone()
          }
        }
      }
    })
  })
  beforeEach(async () => {
    await fixture.reset()
    await seed(fixture, 'groups', [
      { id: '1', name: 'Visible first' }, { id: '101', name: 'Visible boundary' },
      { id: '201', name: 'Hidden group' }, { id: '33000', name: 'Visible last' }
    ])
    await seed(fixture, 'items', [{ id: '1', name: 'Visible item' }, { id: '101', name: 'Hidden item' }])
  })
  after(async () => { await fixture?.close() })
  const visible = (input, context = {}) => filterVisibleIdentifiers({ identifiers: input, scopes: fixture.api.resources, knex: fixture.knex, context })
  const probeContext = extra => ({
    hideRows: true,
    auth: { user: 'reader' },
    queryParams: { filters: { name: 'Parent-only filter' } },
    visibilityProbe: { permissions: [], filters: 0, clone: true },
    ...extra
  })

  it('checks 33,000 unique IDs in one query without losing later visible IDs', async () => {
    const input = identifiers('groups', 33000)
    input.push(input[0], input[100])
    const context = probeContext()
    const { result, queries, rowCounts } = await measure(fixture, () => visible(input, context))
    const expected = [input[0], input[100], input[32999], input[33000], input[33001]]
    assert.deepEqual(result, expected)
    result.forEach((row, index) => { assert.equal(row, expected[index]) })
    // One query and one policy run, however many ids. PostgreSQL and SQLite bind
    // the list as one parameter; MySQL's text protocol has no placeholder limit.
    assert.equal(queries.length, 1)
    if (databaseClient !== 'mysql2') assert.ok(queries[0].bindings.length <= 6)
    assert.deepEqual(rowCounts, [3])
    assert.equal(context.visibilityProbe.filters, 1)
    assert.equal(context.visibilityProbe.permissions.length, 1)
    for (const entry of context.visibilityProbe.permissions) {
      assert.equal(entry.scopeName, 'groups')
      assert.equal(entry.auth, context.auth)
      assert.equal(entry.transaction, undefined)
      assert.equal(entry.id, undefined)
      assert.deepEqual(entry.filters, {})
      assert.equal(entry.schemaInfo, fixture.api.resources.groups.vars.schemaInfo)
    }
    assert.equal(Object.hasOwn(context, 'knexQuery'), false)
    assert.deepEqual(context.queryParams.filters, { name: 'Parent-only filter' })
  })

  it('queries repeated IDs once and preserves every input occurrence despite duplicate join rows', async () => {
    const input = Array.from({ length: 33000 }, () => ({ type: 'groups', id: '1' }))
    const { result, queries, rowCounts } = await measure(fixture, () => visible(input, { hideRows: true, duplicateRows: true }))
    assert.equal(queries.length, 1)
    assert.deepEqual(rowCounts, [1])
    assert.equal(result.length, input.length)
    assert.ok(result.every((row, index) => row === input[index]))
  })

  it('keeps overlapping IDs separate by type and applies visibility to each type', async () => {
    const input = [...identifiers('groups', 205), ...identifiers('items', 205)]
    const { result, queries, rowCounts } = await measure(fixture, () => visible(input, { hideRows: true, duplicateRows: true }))
    assert.deepEqual(result, [input[0], input[100], input[205]])
    assert.equal(queries.length, 2)
    // Each type's query returns its visible distinct ids, groups 1 and 101 and item 1, once despite the joined copies.
    assert.deepEqual(rowCounts, [2, 1])
    assert.equal(rowCounts.reduce((sum, count) => sum + count, 0), 3)
  })

  it('does not reuse visibility between callers with different policy context', async () => {
    const input = identifiers('groups', 205)
    const { result, queries } = await measure(fixture, async () => [
      await visible(input, { hideRows: true }),
      await visible(input, { hideRows: false }),
      await visible(input, { hideRows: true })
    ])
    assert.deepEqual(result, [[input[0], input[100]], [input[0], input[100], input[200]], [input[0], input[100]]])
    assert.equal(queries.length, 3)
  })

  it('uses the caller transaction and does not retain its uncommitted visibility after rollback', async () => {
    const transaction = await fixture.knex.transaction()
    const input = identifiers('groups', 205)
    const context = probeContext({ transaction, db: transaction })
    try {
      const adapter = fixture.api.knex.helpers.getStorageAdapter('groups')
      await adapter.buildBaseQuery({ transaction }).where(adapter.getIdColumn(), '101').update(adapter.toStorageRow({ name: 'Hidden pending' }))
      const { result, queries } = await measure(fixture, () => visible(input, context))
      assert.deepEqual(result, [input[0]])
      assert.equal(queries.length, 1)
      assert.equal(transaction.isCompleted(), false)
      assert.ok(context.visibilityProbe.permissions.every(entry => entry.transaction === transaction))
    } finally { await transaction.rollback() }
    assert.deepEqual(await visible(input, { hideRows: true }), [input[0], input[100]])
  })

  for (const phase of ['permissions', 'filter']) {
    it(`rejects a ${phase} failure over 1,205 IDs without returning results or completing the caller transaction`, async () => {
      const transaction = await fixture.knex.transaction()
      // One check covers all the ids, so the failure comes before its query runs.
      const input = identifiers('groups', 1205)
      const failure = phase === 'permissions'
        ? new RestApiResourceError('Visibility check denied', { subtype: 'forbidden' })
        : new RestApiValidationError('Visibility filter failed')
      const context = probeContext({ transaction, db: transaction })
      Object.assign(context.visibilityProbe, { failure, ...(phase === 'permissions' ? { denyAt: 1 } : { failFilterAt: 1 }) })
      try {
        const { queries } = await measure(fixture, () => assert.rejects(visible(input, context), error => error === failure))
        assert.equal(queries.length, 0)
        assert.equal(context.visibilityProbe.permissions.length, 1)
        assert.equal(context.visibilityProbe.filters, phase === 'permissions' ? 0 : 1)
        assert.equal(transaction.isCompleted(), false)
        assert.deepEqual(await visible(input, { transaction, db: transaction, hideRows: true }), [input[0], input[100]])
      } finally { await transaction.rollback() }
    })
  }

  it('refuses an undeclared or prototype-named type before any query', async () => {
    for (const type of ['nope', 'constructor', '__proto__']) {
      const { queries } = await measure(fixture, () => assert.rejects(visible([{ type, id: '1' }]), error =>
        error instanceof RestApiResourceError && error.subtype === 'related_type_not_found' && error.message === `Related resource type '${type}' is not registered. Add resource '${type}' or correct the relationship that names it.`))
      assert.deepEqual(queries, [], type)
    }
  })

  it('does no database work for empty input', async () => {
    const context = probeContext()
    const { result, queries } = await measure(fixture, () => visible([], context))
    assert.deepEqual(result, [])
    assert.deepEqual(queries, [])
    assert.deepEqual(context.visibilityProbe.permissions, [])
  })

  if (storageMode.isAnyApi()) {
    it('keeps text identity visibility on the covering index', async () => {
      const { queries } = await measure(fixture, () => visible(identifiers('groups', 3)))
      assert.equal(queries.length, 1)
      if (fixture.knex.client.config.client === 'better-sqlite3') {
        const plan = await fixture.knex.raw(`EXPLAIN QUERY PLAN ${queries[0].sql}`, queries[0].bindings)
        assert.ok(plan.some(row => row.detail.includes('COVERING INDEX')))
        assert.ok(plan.every(row => !row.detail.includes('TEMP B-TREE FOR DISTINCT')), JSON.stringify(plan))
      }
    })

    it('keeps separate tenant APIs isolated when they reuse the same input IDs', async () => {
      const other = await createAnyApiFieldEvolutionApi(fixture.knex, { tenantId: 'other_visibility', canonicalFieldsMap: { name: 'string_3' } })
      await seedStorageAdapterRecords(fixture.knex, other.resources.items.vars.schemaInfo, [{ id: '101', name: 'Other tenant only' }])
      const bindingsFor = async size => {
        const input = identifiers('items', size)
        const { result, queries } = await measure(fixture, async () => [
          await visible(input, { hideRows: true }),
          await filterVisibleIdentifiers({ identifiers: input, scopes: other.resources, knex: fixture.knex, context: {} }),
          await visible(input, { hideRows: true })
        ])
        assert.deepEqual(result, [[input[0]], [input[100]], [input[0]]])
        assert.equal(queries.length, 3)
        return queries.map(query => query.bindings.length)
      }
      const few = await bindingsFor(205)
      const many = await bindingsFor(2050)
      // The id list is one parameter however long; MySQL's text protocol binds one placeholder per id.
      if (databaseClient === 'mysql2') assert.deepEqual(many.map((count, index) => count - few[index]), [1845, 1845, 1845])
      else assert.deepEqual(many, few, `bindings at 205 ids: ${few}, at 2,050: ${many}`)
    })
  }
})

describe(`Visibility batches in full include responses (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({ createApi: createIdConformanceApi, tables, apiOptions: { resourcePolicy: policy, collectionInclude: { limit: null } } })
  })
  const parentId = '100000'
  // `size` children of the parent, each referencing its own group; every 50th group is hidden.
  const seedChildren = async size => {
    await fixture.reset()
    const groups = [{ id: parentId, name: 'Parent' }, ...identifiers('groups', size).map(({ id }) => ({ id, name: `${Number(id) % 50 === 0 ? 'Hidden' : 'Visible'} group ${id}` }))]
    const items = identifiers('items', size).map(({ id }) => ({ id, name: `Item ${id}`, groupId: id, subjectType: 'groups', subjectId: parentId, active: true, score: 0 }))
    for (let offset = 0; offset < size + 1; offset += 500) {
      await seed(fixture, 'groups', groups.slice(offset, offset + 500))
      if (offset < size) await seed(fixture, 'items', items.slice(offset, offset + 500))
    }
  }
  after(async () => { await fixture?.close() })

  for (const format of ['jsonapi', 'plain']) {
    it(`returns every included child with filtered references beyond the old 100-id batches (${format})`, async () => {
      const readChildren = async size => {
        await seedChildren(size)
        const { result, queries, rowCounts } = await measure(fixture, () => fixture.api.resources.groups.get({
          id: parentId, format, queryParams: { include: ['mentions'] }
        }, { hideRows: true }))
        const children = format === 'jsonapi' ? result.included : result.mentions
        assert.equal(children.length, size)
        assert.deepEqual(children.map(row => row.id).sort(), identifiers('items', size).map(row => row.id).sort())
        if (format === 'jsonapi') assert.deepEqual(result.data.relationships.mentions.data.map(row => row.id), children.map(row => row.id))
        for (const child of children) {
          const hidden = Number(child.id) % 50 === 0
          const group = format === 'jsonapi' ? child.relationships.group.data : child.group
          if (hidden) assert.equal(group, format === 'jsonapi' ? null : undefined)
          else assert.equal(group.id, child.id)
          const subject = format === 'jsonapi' ? child.relationships.subject.data : child.subject
          assert.equal(subject.id, parentId)
        }
        assert.equal(queries.length, 1)
        // The parent and each visible referenced group, once.
        assert.deepEqual(rowCounts, [size - Math.floor(size / 50) + 1])
        return queries[0].bindings.length
      }
      const few = await readChildren(205)
      const many = await readChildren(2050)
      // The id list is one parameter however long; MySQL's text protocol binds one placeholder per id.
      if (databaseClient === 'mysql2') assert.equal(many - few, 1845)
      else assert.equal(many, few, `bindings for 206 ids: ${few}, for 2,051: ${many}`)
    })
  }
})
