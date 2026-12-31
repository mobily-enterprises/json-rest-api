import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createAggregateApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { RestApiResourceError, RestApiValidationError } from '../lib/rest-api-errors.js'
import { databaseClient } from './helpers/test-database.js'
import { createSystemContext } from '../lib/system-context.js'
import { checkNamedZones } from '../plugins/core/lib/querying/aggregate-query.js'
import { refusalOf } from './helpers/test-utils.js'

const tables = { customers: 'aggregate_customers', sales: 'aggregate_sales' }
const customers = [
  { name: 'Acme', workspace: 'w1' },
  { name: 'Globex', workspace: 'w2' },
  { name: 'Initech', workspace: 'w2' }
]
const sales = [
  { salesperson: 'Ann', region: 'north', amount: 100.5, units: 2, closed: true, closedOn: '2026-01-01', closedAt: '2026-01-01T10:00:00.000Z', loggedAt: '2026-01-01T10:00:00.250Z', workspace: 'w1', customer: 1, cents: 150 },
  { salesperson: 'Ann', region: 'south', amount: 50, units: 1, closed: false, closedOn: '2026-01-03', closedAt: null, workspace: 'w1', customer: 1, cents: 25 },
  { salesperson: 'Bob', region: 'north', amount: 30, units: 3, closed: true, closedOn: null, closedAt: '2026-02-01T08:30:00.000Z', workspace: 'w1', customer: 2, cents: null },
  { salesperson: 'Bob', region: 'north', amount: 20, units: 4, closed: true, closedOn: '2026-02-01', closedAt: '2026-02-02T00:00:00.000Z', loggedAt: '2026-02-02T23:59:59.900Z', workspace: 'w2', customer: 2, cents: 10 },
  { salesperson: 'Cy', region: 'south', amount: 5.25, units: 1, closed: false, closedOn: '2026-03-01', closedAt: null, workspace: 'w2', customer: 2, cents: 1 },
  { salesperson: null, region: 'east', amount: 1, units: 5, closed: false, closedOn: null, closedAt: null, workspace: 'w2', customer: null, cents: null }
]

// The oracle groups the seeded rows in JavaScript, independently of SQL.
const group = (rows, keys) => {
  const groups = new Map()
  for (const row of rows) {
    const key = JSON.stringify(keys.map(field => row[field]))
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  return [...groups.values()]
}
// Describes a refusal for the whole-table comparison below.
const cause = error => error?.cause ?? error
const sum = values => values.reduce((total, value) => total + value, 0)
// Monday of a 'YYYY-MM-DD' date's week.
const mondayOf = day => {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7))
  return date.toISOString().slice(0, 10)
}
const byKeys = keys => (left, right) => {
  for (const key of keys) {
    // NULL sorts as the lowest value.
    if (left[key] === right[key]) continue
    if (left[key] === null) return -1
    if (right[key] === null) return 1
    return left[key] < right[key] ? -1 : 1
  }
  return 0
}

// The zone check against a stand-in MySQL connection: the MariaDB test servers
// load no time zone tables, so the database runs reach only the refusal.
it('checks a MySQL zone name once per connection configuration, and a missing one on every call', async () => {
  const probes = []
  const connection = zones => ({
    client: { config: {} },
    raw: async (sql, [name]) => { probes.push(name); return [[{ converted: zones.includes(name) ? '1999-12-31 15:00:00' : null }]] }
  })
  const plan = name => ({ groups: [{ field: 'closedAt', bucket: 'day', timezone: { kind: 'named', name } }] })
  const server = connection(['America/Anchorage'])
  for (let call = 0; call < 50; call++) await checkNamedZones({ db: server, family: 'mysql', plan: plan('America/Anchorage') })
  assert.deepEqual(probes, ['America/Anchorage'])
  // Another connection configuration is another server.
  await checkNamedZones({ db: connection(['America/Anchorage']), family: 'mysql', plan: plan('America/Anchorage') })
  assert.equal(probes.length, 2)
  // A name the server lacks is asked again: its zone tables may be loaded since.
  for (let call = 0; call < 2; call++) {
    await assert.rejects(checkNamedZones({ db: server, family: 'mysql', plan: plan('Atlantis/Central') }), error => error instanceof RestApiValidationError && /no time zone data for 'Atlantis\/Central'/.test(error.message))
  }
  assert.deepEqual(probes.slice(2), ['Atlantis/Central', 'Atlantis/Central'])
})

describe(`Resource aggregates (${storageMode.mode})`, () => {
  let fixture
  const aggregate = (params, context) => fixture.api.resources.sales.aggregate(params, context)

  // Set by a test that probes permission checks; the hook stays installed for the whole file.
  let permissionProbe
  // Rows of both workspaces, linked across them: an optional owner that does not resolve writes nothing.
  const seeding = { context: createSystemContext('seed the aggregate rows') }
  const w1Writer = { workspace: 'w1' }
  const seed = async () => {
    await fixture.reset()
    for (const customer of customers) await fixture.seed('customers', customer, undefined, seeding)
    for (const { customer, ...attributes } of sales) {
      // The getter field is written through its stored value.
      await fixture.seed('sales', { ...attributes, secret: 7, internal: 3 }, customer ? { customer: { data: { type: 'customers', id: String(customer) } } } : {}, seeding)
    }
  }

  before(async () => {
    fixture = await createConformanceFixture({ createApi: createAggregateApi, tables })
    await fixture.api.customize({
      hooks: {
        checkPermissions: {
          functionName: 'aggregate-permission-probe',
          handler: ({ context }) => {
            if (!permissionProbe || context.originalContext?.method !== 'aggregate') return
            permissionProbe.seen.push([context.method, context.stage])
            if (context.originalContext.denyAggregate) throw new RestApiResourceError('Aggregate denied', { subtype: 'forbidden' })
          }
        }
      }
    })
  })
  beforeEach(() => { permissionProbe = undefined })
  after(async () => { await fixture?.close() })

  // The statements an operation sends, or those whose SQL matches `pattern`.
  const statementsDuring = async (run, pattern) => {
    const statements = []
    const listener = query => { if (!pattern || pattern.test(query.sql)) statements.push(query) }
    fixture.knex.on('query', listener)
    try { await run() } finally { fixture.knex.off('query', listener) }
    return statements
  }
  // The aggregate statements an operation sends: those naming the first measure.
  const aggregateStatements = run => statementsDuring(run, / as ["`]m0["`]/)

  // These tests only read, so they share one seeding.
  describe('reads', () => {
    before(seed)

    it('groups and measures match the rows, with NULL groups first', async () => {
      const result = await aggregate({
        groupBy: ['salesperson'],
        measures: {
          total: { sum: 'amount' },
          rows: { count: '*' },
          closedDates: { count: 'closedOn' },
          regions: { countDistinct: 'region' },
          meanUnits: { avg: 'units' },
          first: { min: 'closedOn' },
          last: { max: 'closedAt' },
          fewest: { min: 'units' }
        },
        queryParams: { page: { size: 4 } }
      })
      const expected = group(sales, ['salesperson']).map(rows => {
        const dates = rows.map(row => row.closedOn).filter(Boolean).sort()
        const times = rows.map(row => row.closedAt).filter(Boolean).sort()
        return {
          salesperson: rows[0].salesperson,
          total: sum(rows.map(row => row.amount)),
          rows: rows.length,
          closedDates: dates.length,
          regions: new Set(rows.map(row => row.region)).size,
          meanUnits: sum(rows.map(row => row.units)) / rows.length,
          first: dates[0] ?? null,
          last: times.at(-1) ?? null,
          fewest: Math.min(...rows.map(row => row.units))
        }
      }).sort(byKeys(['salesperson']))
      assert.deepEqual(result, { data: expected, meta: { page: { size: 4, number: 1, hasMore: false } } })
    })

    it('groups by booleans, dates and relationships with their public values', async () => {
      const page = number => aggregate({ groupBy: ['closed', 'customerId'], measures: { units: { sum: 'units' } }, queryParams: { page: { size: 4, number } } })
      const result = { data: [...(await page(1)).data, ...(await page(2)).data] }
      const expected = group(sales, ['closed', 'customer'])
        .map(rows => ({ closed: rows[0].closed, customerId: rows[0].customer === null ? null : String(rows[0].customer), units: sum(rows.map(row => row.units)) }))
        .sort(byKeys(['closed', 'customerId']))
      assert.deepEqual(result.data, expected)

      const dates = await aggregate({ groupBy: ['closedOn'], measures: { rows: { count: '*' } }, queryParams: { sort: ['-closedOn'], page: { size: 4 } } })
      assert.deepEqual(dates.data.map(row => row.closedOn), ['2026-03-01', '2026-02-01', '2026-01-03', '2026-01-01'])
      assert.equal(dates.meta.page.hasMore, true)
    })

    it('reads a link to a record the caller cannot see as null, as reads, filters and sorts do', async () => {
      // Sale 3 is w1's and links customer 2, which is w2's: hidden from w1.
      const w1 = { workspace: 'w1' }
      const read = await fixture.api.resources.sales.query({ queryParams: { filters: { salesperson: 'Bob' } } }, w1)
      assert.deepEqual(read.data.map(record => record.relationships.customer.data), [null])
      const grouped = await aggregate({ groupBy: ['customerId'], measures: { rows: { count: '*' } } }, w1)
      assert.deepEqual(grouped.data, [{ customerId: null, rows: 1 }, { customerId: '1', rows: 2 }])
      const measured = await aggregate({
        measures: {
          customers: { countDistinct: 'customerId' },
          linked: { count: 'customerId' },
          hidden: { count: '*', where: { customerId: '2' } },
          unlinked: { count: '*', where: { customerId: null } }
        }
      }, w1)
      assert.deepEqual(measured.data, [{ customers: 1, linked: 2, hidden: 0, unlinked: 1 }])
      // A caller that sees the customer sees the link.
      const all = await aggregate({ groupBy: ['workspace'], measures: { customers: { countDistinct: 'customerId' }, linked: { count: '*', where: { customerId: '2' } } } })
      assert.deepEqual(all.data, [{ workspace: 'w1', customers: 2, linked: 1 }, { workspace: 'w2', customers: 1, linked: 2 }])
    })

    it('applies filters and pages by the requested order', async () => {
      const filtered = await aggregate({ groupBy: ['region'], measures: { total: { sum: 'amount' } }, queryParams: { filters: { closed: true } } })
      assert.deepEqual(filtered.data, [{ region: 'north', total: 150.5 }])

      const totals = group(sales, ['salesperson'])
        .map(rows => ({ salesperson: rows[0].salesperson, total: sum(rows.map(row => row.amount)) }))
        .sort((left, right) => right.total - left.total)
      const first = await aggregate({ groupBy: ['salesperson'], measures: { total: { sum: 'amount' } }, queryParams: { sort: ['-total'] } })
      const second = await aggregate({ groupBy: ['salesperson'], measures: { total: { sum: 'amount' } }, queryParams: { sort: ['-total'], page: { number: 2 } } })
      assert.deepEqual([...first.data, ...second.data], totals)
      assert.deepEqual(first.meta.page, { size: 2, number: 1, hasMore: true })
      assert.deepEqual(second.meta.page, { size: 2, number: 2, hasMore: false })
    })

    it('counts only what the row policy and autofilter let the caller see', async () => {
      const context = { region: 'north', policyPurposes: [] }
      const visible = await aggregate({ measures: { rows: { count: '*' }, total: { sum: 'amount' } } }, context)
      assert.deepEqual(visible.data, [{ rows: 3, total: 150.5 }])
      assert.deepEqual(context.policyPurposes, ['aggregate'])

      const scoped = await aggregate({ groupBy: ['region'], measures: { rows: { count: '*' } } }, { workspace: 'w2' })
      assert.deepEqual(scoped.data, [{ region: 'east', rows: 1 }, { region: 'north', rows: 1 }])

      const both = await aggregate({ measures: { rows: { count: '*' } } }, { workspace: 'w2', region: 'south' })
      assert.deepEqual(both.data, [{ rows: 1 }])
    })

    it('returns one row over an empty selection', async () => {
      const result = await aggregate({ measures: { rows: { count: '*' }, total: { sum: 'amount' }, first: { min: 'closedAt' } }, queryParams: { filters: { region: 'west' } } })
      assert.deepEqual(result, { data: [{ rows: 0, total: null, first: null }] })
    })

    it('counts each record once when a filter joins many related rows', async () => {
      const result = await fixture.api.resources.customers.aggregate({ measures: { rows: { count: '*' } }, queryParams: { filters: { saleRegion: 'north' } } })
      // Globex has two north sales; a join row per sale would count it twice.
      assert.deepEqual(result.data, [{ rows: 2 }])
      const all = await fixture.api.resources.customers.aggregate({ measures: { rows: { count: '*' } }, queryParams: { filters: { saleRegion: 'south' } } })
      assert.deepEqual(all.data, [{ rows: 2 }])
    })

    it('groups by a hidden ownership field only in a system context', async () => {
      const customerAggregate = (params, context) => fixture.api.resources.customers.aggregate(params, context)
      const system = createSystemContext('find the workspaces with customers')
      const owners = await customerAggregate({ groupBy: ['workspace'], measures: { rows: { count: '*' } } }, system)
      assert.deepEqual(owners.data, [{ workspace: 'w1', rows: 1 }, { workspace: 'w2', rows: 2 }])
      const distinct = await customerAggregate({ measures: { owners: { countDistinct: 'workspace' } } }, createSystemContext('count the workspaces'))
      assert.deepEqual(distinct.data, [{ owners: 2 }])

      // A scoped caller, and one whose optional owner filter does not resolve, may not.
      const refused = error => /'workspace' is not an attribute of 'customers' that can be aggregated/.test(refusalOf(error, RestApiValidationError)?.message ?? '')
      for (const context of [{ workspace: 'w1' }, {}]) {
        await assert.rejects(customerAggregate({ groupBy: ['workspace'], measures: { rows: { count: '*' } } }, context), refused)
        await assert.rejects(customerAggregate({ measures: { owners: { countDistinct: 'workspace' } } }, context), refused)
      }
      // Other uses of the field, and other hidden fields, stay refused in a system context.
      await assert.rejects(customerAggregate({ measures: { first: { min: 'workspace' } } }, createSystemContext('min')), refused)
      await assert.rejects(aggregate({ groupBy: ['secret'], measures: { rows: { count: '*' } } }, createSystemContext('secret')),
        error => /'secret' is not an attribute/.test(refusalOf(error, RestApiValidationError)?.message ?? ''))
    })

    it('checks permissions as a query read', async () => {
      const seen = []
      permissionProbe = { seen }
      await aggregate({ measures: { rows: { count: '*' } } })
      // The method-level check first, then the one that sees the validated filters.
      assert.deepEqual(seen, [['query', 'request'], ['query', 'record']])
      await assert.rejects(aggregate({ measures: { rows: { count: '*' } } }, { denyAggregate: true }), /Aggregate denied/)
    })

    it('refuses a caller without permission before it validates anything, so a probing request learns no field', async () => {
      permissionProbe = { seen: [] }
      const probes = {
        'transformed field': { measures: { x: { sum: 'cents' } } },
        'field type': { measures: { x: { sum: 'region' } } },
        'hidden field': { measures: { x: { sum: 'secret' } } },
        'unknown field': { measures: { x: { sum: 'nope' } } },
        'unknown group': { groupBy: ['nope'], measures: { rows: { count: '*' } } },
        'unknown filter': { measures: { rows: { count: '*' } }, queryParams: { filters: { nope: 1 } } },
        'bad page': { groupBy: ['region'], measures: { rows: { count: '*' } }, queryParams: { page: { size: 1000 } } },
        'unknown sort': { groupBy: ['region'], measures: { rows: { count: '*' } }, queryParams: { sort: ['nope'] } },
        'lock outside a transaction': { measures: { rows: { count: '*' } }, lockMode: 'update' }
      }
      const answers = {}
      for (const [name, params] of Object.entries(probes)) {
        let answer
        const statements = await statementsDuring(async () => {
          try { await aggregate(params, { denyAggregate: true }); answer = 'answered' } catch (error) {
            answer = `${cause(error).name}: ${cause(error).message}${cause(error).details?.fields ? ` ${cause(error).details.fields}` : ''}`
          }
        })
        answers[name] = { answer, statements: statements.length }
      }
      const refused = { answer: 'RestApiResourceError: Aggregate denied', statements: 0 }
      assert.deepEqual(answers, Object.fromEntries(Object.keys(probes).map(name => [name, refused])))
    })

    it('caps a page size above queryMaxLimit, as query does, and reports the size applied', async () => {
      const request = size => aggregate({ groupBy: ['salesperson'], measures: { rows: { count: '*' } }, queryParams: { page: { size } } })
      const capped = await request(5)
      assert.equal(capped.meta.page.size, 4)
      assert.deepEqual(capped, await request(4))
    })

    it('rejects fields and options it cannot aggregate faithfully', async () => {
      const cases = [
        [{ measures: { x: { sum: 'secret' } } }, /secret/],
        [{ measures: { x: { sum: 'cents' } } }, /transforms its stored values/],
        [{ measures: { x: { sum: 'salesperson' } } }, /sum cannot be applied/],
        [{ measures: { x: { min: 'closed' } } }, /min cannot be applied/],
        [{ measures: { x: { median: 'amount' } } }, /must be one of/],
        [{ measures: { x: { sum: '*' } } }, /Only count/],
        [{ measures: {} }, /at least one measure/],
        [{ measures: { 'not valid': { count: '*' } } }, /Measure name/],
        [{ groupBy: ['region'], measures: { region: { count: '*' } } }, /name of a grouped field/],
        [{ groupBy: ['region', 'region'], measures: { x: { count: '*' } } }, /twice/],
        [{ groupBy: ['id'], measures: { x: { count: '*' } } }, /not an attribute/],
        [{ measures: { x: { count: '*' } }, format: 'plain' }, /Unknown aggregate parameter/],
        [{ measures: { x: { count: '*' } }, queryParams: { include: ['customer'] } }, /queryParams.include/],
        [{ measures: { x: { count: '*' } }, queryParams: { page: { size: 1 } } }, /without groupBy/],
        [{ groupBy: ['region'], measures: { x: { count: '*' } }, queryParams: { page: { after: 'x' } } }, /size and number/],
        [{ groupBy: ['region'], measures: { x: { count: '*' } }, queryParams: { sort: ['amount'] } }, /grouped field or a measure/],
        [{ measures: { x: { count: '*' } }, queryParams: { filters: { unknown: 1 } } }, /Unknown filter 'unknown'; sales filters are: /],
        [{ measures: { x: { count: 'loggedAt' } } }, /transforms its stored values/],
        [{ groupBy: ['loggedAt'], measures: { x: { count: '*' } } }, /transforms its stored values/],
        [{ measures: { x: { count: '*', where: {} } } }, /map fields to conditions/],
        [{ measures: { x: { count: '*', where: { region: { like: 'n%' } } } } }, /Unknown operator/],
        [{ measures: { x: { count: '*', where: { region: { gt: null } } } } }, /cannot compare with null/],
        [{ measures: { x: { count: '*', where: { region: { in: [] } } } } }, /non-empty array/],
        [{ measures: { x: { count: '*', where: { cents: 1 } } } }, /transforms its stored values/],
        // A condition's value must hold its field's type, as a filter's does: PostgreSQL would refuse it raw.
        [{ measures: { x: { sum: 'amount', where: { amount: { gt: 'abc' } } } } }, /^"abc" is not a valid number for 'amount'$/],
        [{ measures: { x: { count: '*', where: { units: { in: [1, 'two'] } } } } }, /^"two" is not a valid integer for 'units'$/],
        [{ measures: { x: { count: '*', where: { closed: 'maybe' } } } }, /^"maybe" is not a valid boolean for 'closed'$/],
        [{ measures: { x: { count: '*', where: { closedAt: { gte: 'yesterday' } } } } }, /^"yesterday" is not a valid dateTime for 'closedAt'$/],
        [{ measures: { x: { count: '*', where: { closedOn: { lt: '2026-02-30' } } } } }, /^"2026-02-30" is not a valid date for 'closedOn'$/],
        [{ measures: { x: { count: '*', where: { loggedAt: null } } } }, /transforms its stored values/],
        [{ groupBy: [{ field: 'region', bucket: 'day' }], measures: { x: { count: '*' } } }, /date or dateTime/],
        [{ groupBy: [{ field: 'closedAt', bucket: 'hour' }], measures: { x: { count: '*' } } }, /bucket must be one of/],
        [{ groupBy: [{ field: 'closedAt', bucket: 'day', timezone: 'Mars/Base' }], measures: { x: { count: '*' } } }, /not a time zone/],
        [{ groupBy: [{ field: 'closedAt', bucket: 'day', timezone: '+15:00' }], measures: { x: { count: '*' } } }, /not a UTC offset/],
        [{ groupBy: [{ field: 'closedOn', bucket: 'day', timezone: '+10:00' }], measures: { x: { count: '*' } } }, /no time of day/],
        [{ groupBy: [{ field: 'closedAt', bucket: 'day', every: 2 }], measures: { x: { count: '*' } } }, /Unknown bucket options/],
        [{ groupBy: ['closedAt', { field: 'closedAt', bucket: 'day' }], measures: { x: { count: '*' } } }, /give the bucket another name/],
        [{ measures: { x: { sum: { multiply: ['units'] } } } }, /two or more fields/],
        [{ measures: { x: { sum: { multiply: 'units' } } } }, /two or more fields/],
        [{ measures: { x: { avg: { multiply: ['units', 'amount'], divide: ['units'] } } } }, /\{ multiply: \[field, field, \.\.\.\] \}/],
        [{ measures: { x: { sum: { multiply: ['units', 'salesperson'] } } } }, /multiply cannot be applied to field 'salesperson' of type 'string'/],
        [{ measures: { x: { sum: { multiply: ['units', 'secret'] } } } }, /'secret' is not an attribute/],
        [{ measures: { x: { sum: { multiply: ['units', 'cents'] } } } }, /transforms its stored values/],
        [{ measures: { x: { sum: { multiply: ['units', '*'] } } } }, /'\*' is not an attribute/],
        [{ measures: { x: { min: { multiply: ['units', 'amount'] } } } }, /Only sum and avg multiply fields/],
        [{ measures: { x: { count: { multiply: ['units', 'amount'] } } } }, /Only sum and avg multiply fields/],
        [{ measures: { x: { countDistinct: { multiply: ['units', 'amount'] } } } }, /Only sum and avg multiply fields/],
        ...[0, -1, 1.5, 'x', ''].map(size => [{ groupBy: ['region'], measures: { x: { count: '*' } }, queryParams: { page: { size } } }, /^queryParams\.page\.size must be a positive integer$/]),
        [{ groupBy: ['region'], measures: { x: { count: '*' } }, queryParams: { page: { number: 0 } } }, /^queryParams\.page\.number must be a positive integer$/],
        [{ measures: { x: { count: '*' } }, queryParams: [] }, /^queryParams must be an object$/],
        [{ groupBy: 'region', measures: { x: { count: '*' } } }, /^groupBy must be an array of field names or buckets$/],
        [{ groupBy: ['region'], measures: { x: { count: '*' } }, queryParams: { sort: 'region' } }, /^queryParams\.sort must be an array$/],
        [{ groupBy: ['region'], measures: { x: { count: '*' } }, queryParams: { page: [] } }, /^queryParams\.page must be an object$/],
        [{ groupBy: [{ field: 'closedAt', bucket: 'day', timezone: 5 }], measures: { x: { count: '*' } } }, /^timezone must be a string$/],
        [{ groupBy: [{ field: 'closedAt', bucket: 'day', as: '1day' }], measures: { x: { count: '*' } } }, /^as must be a letter or underscore followed by letters, digits or underscores$/],
        // Output names become keys of each result row, where these would reach its prototype.
        ...['__proto__', 'constructor', 'prototype'].flatMap(name => [
          [{ measures: JSON.parse(`{"${name}":{"count":"*"}}`) }, new RegExp(`^Measure name '${name}' is reserved$`)],
          [{ groupBy: [{ field: 'closedAt', bucket: 'day', as: name }], measures: { x: { count: '*' } } }, new RegExp(`^as '${name}' is reserved$`)]
        ]),
        // The page's offset, (number - 1) * size, must be a safe integer.
        [{ groupBy: ['region'], measures: { x: { count: '*' } }, queryParams: { page: { number: Number.MAX_SAFE_INTEGER, size: 2 } } }, /^queryParams\.page\.number is too large$/]
      ]
      for (const [params, message] of cases) {
        await assert.rejects(aggregate(params), error => error instanceof RestApiValidationError && message.test(error.message), JSON.stringify(params))
      }
    })

    it('reads numeric-string page parameters as numbers', async () => {
      const result = await aggregate({ groupBy: ['region'], measures: { rows: { count: '*' } }, queryParams: { page: { size: '2', number: '2' } } })
      assert.deepEqual(result, { data: [{ region: 'south', rows: 2 }], meta: { page: { size: 2, number: 2, hasMore: false } } })
    })

    it('computes conditional measures in the same query', async () => {
      const result = await aggregate({
        groupBy: ['region'],
        measures: {
          rows: { count: '*' },
          closedRows: { count: '*', where: { closed: true } },
          closedAmount: { sum: 'amount', where: { closed: true } },
          busySellers: { countDistinct: 'salesperson', where: { units: { gte: 2 } } },
          nobody: { count: '*', where: { salesperson: null } },
          openUnits: { sum: 'units', where: { salesperson: ['Ann', 'Bob'], closed: false } },
          lastClose: { max: 'closedAt', where: { closedAt: { lt: '2026-02-02T00:00:00.000Z' } } }
        },
        queryParams: { page: { size: 4 } }
      })
      const expected = group(sales, ['region']).map(rows => {
        const closed = rows.filter(row => row.closed)
        const open = rows.filter(row => !row.closed && ['Ann', 'Bob'].includes(row.salesperson))
        const closes = rows.map(row => row.closedAt).filter(value => value && value < '2026-02-02T00:00:00.000Z').sort()
        return {
          region: rows[0].region,
          rows: rows.length,
          closedRows: closed.length,
          closedAmount: closed.length ? sum(closed.map(row => row.amount)) : null,
          busySellers: new Set(rows.filter(row => row.units >= 2 && row.salesperson !== null).map(row => row.salesperson)).size,
          nobody: rows.filter(row => row.salesperson === null).length,
          openUnits: open.length ? sum(open.map(row => row.units)) : null,
          lastClose: closes.at(-1) ?? null
        }
      }).sort(byKeys(['region']))
      assert.deepEqual(result.data, expected)

      const totals = await aggregate({
        measures: {
          notNorth: { count: '*', where: { region: { ne: 'north' } } },
          southOrEast: { count: '*', where: { region: { notIn: ['north'] } } },
          closedTimes: { count: '*', where: { closedAt: { ne: null } } },
          february: { count: 'closedOn', where: { closedOn: { gte: '2026-02-01', lt: '2026-03-01' } } },
          firstFebruary: { min: 'closedAt', where: { closedAt: { gt: '2026-02-01T00:00:00.000Z' } } }
        }
      })
      assert.deepEqual(totals.data, [{ notNorth: 3, southOrEast: 3, closedTimes: 3, february: 1, firstFebruary: '2026-02-01T08:30:00.000Z' }])
    })

    it('groups dates by day, week, month and year', { skip: storageMode.isAnyApi() && 'buckets need table storage' }, async () => {
      const buckets = async (groupEntry, size = 4) => (await aggregate({ groupBy: [groupEntry], measures: { rows: { count: '*' } }, queryParams: { page: { size } } })).data
      const counts = values => {
        const totals = new Map()
        for (const value of values) totals.set(value, (totals.get(value) || 0) + 1)
        return [...totals].sort(([left], [right]) => left === null ? -1 : right === null ? 1 : left < right ? -1 : 1)
      }
      const pairs = (rows, name) => rows.map(row => [row[name], row.rows])

      assert.deepEqual(pairs(await buckets({ field: 'closedAt', bucket: 'day' }), 'closedAt'),
        counts(sales.map(row => row.closedAt?.slice(0, 10) ?? null)))
      assert.deepEqual(pairs(await buckets({ field: 'closedOn', bucket: 'week', as: 'week' }), 'week'),
        counts(sales.map(row => row.closedOn && mondayOf(row.closedOn))))
      assert.deepEqual(pairs(await buckets({ field: 'closedOn', bucket: 'month', as: 'month' }), 'month'),
        counts(sales.map(row => row.closedOn && `${row.closedOn.slice(0, 7)}-01`)))
      assert.deepEqual(pairs(await buckets({ field: 'closedAt', bucket: 'year', as: 'year' }), 'year'),
        counts(sales.map(row => row.closedAt && `${row.closedAt.slice(0, 4)}-01-01`)))

      // Nine hours west of UTC: 08:30 on 1 February is still 31 January.
      const local = value => value && new Date(Date.parse(value) - 9 * 3600 * 1000).toISOString().slice(0, 10)
      const west = counts(sales.map(row => local(row.closedAt)))
      assert.deepEqual(pairs(await buckets({ field: 'closedAt', bucket: 'day', timezone: '-09:00', as: 'day' }), 'day'), west)
      assert.deepEqual(pairs(await buckets({ field: 'closedAt', bucket: 'week', timezone: '-09:00', as: 'week' }), 'week'),
        counts(sales.map(row => row.closedAt && mondayOf(local(row.closedAt)))))

      // A zone name with standard time nine hours west in winter.
      const named = { field: 'closedAt', bucket: 'day', timezone: 'America/Anchorage', as: 'day' }
      if (databaseClient === 'better-sqlite3') {
        await assert.rejects(buckets(named), error => /SQLite has no time zone data/.test(refusalOf(error, RestApiValidationError)?.message ?? ''))
      } else if (databaseClient === 'pg') {
        assert.deepEqual(pairs(await buckets(named), 'day'), west)
      } else {
        const [rows] = await fixture.knex.raw("select convert_tz('2000-01-01 00:00:00', '+00:00', 'America/Anchorage') as converted")
        if (rows[0].converted == null) {
          await assert.rejects(buckets(named), error => /no time zone data/.test(refusalOf(error, RestApiValidationError)?.message ?? ''))
        } else {
          assert.deepEqual(pairs(await buckets(named), 'day'), west)
          // The server's zone data is checked once per name and connection configuration, not on every call.
          const probes = await statementsDuring(() => buckets(named), /convert_tz\('2000-01-01 00:00:00'/)
          assert.deepEqual(probes.map(probe => probe.sql), [])
        }
      }

      // Buckets combine with fields, conditional measures, sorting and pages.
      const months = await aggregate({
        groupBy: ['closed', { field: 'closedOn', bucket: 'month', as: 'month' }],
        measures: { rows: { count: '*' }, big: { sum: 'amount', where: { amount: { gt: 25 } } } },
        queryParams: { sort: ['-month'], filters: { closed: true }, page: { size: 1, number: 2 } }
      })
      assert.deepEqual(months, { data: [{ closed: true, month: '2026-01-01', rows: 1, big: 100.5 }], meta: { page: { size: 1, number: 2, hasMore: true } } })
    })

    it('buckets and bounds dateTime fields that have a storage serializer', async () => {
      const bounds = await aggregate({ measures: { first: { min: 'loggedAt' }, last: { max: 'loggedAt' } } })
      // Results are the stored values, read back as dateTime.
      assert.deepEqual(bounds.data, [{ first: '2026-01-01T10:00:00.000Z', last: '2026-02-02T23:59:59.000Z' }])
      if (storageMode.isAnyApi()) {
        await assert.rejects(aggregate({ groupBy: [{ field: 'loggedAt', bucket: 'day' }], measures: { rows: { count: '*' } } }),
          error => /table storage/.test(refusalOf(error, RestApiValidationError)?.message ?? ''))
        return
      }
      const days = await aggregate({ groupBy: [{ field: 'loggedAt', bucket: 'day', timezone: '+00:30' }], measures: { rows: { count: '*' } }, queryParams: { page: { size: 4 } } })
      assert.deepEqual(days.data, [{ loggedAt: null, rows: 4 }, { loggedAt: '2026-01-01', rows: 1 }, { loggedAt: '2026-02-03', rows: 1 }])
    })

    it('aggregates normally hidden fields, which callers can request', async () => {
      const result = await aggregate({ measures: { internal: { sum: 'internal' } } })
      assert.deepEqual(result.data, [{ internal: 3 * sales.length }])
    })

    it('answers alike whether its filters join another table or not, under row policies and ownership', async () => {
      // A filter on the customer's name joins customers, so the aggregate groups the rows whose
      // ids the filtered query selects; a filter on the customer's id groups the filtered rows.
      const measures = {
        rows: { count: '*' },
        regions: { countDistinct: 'region' },
        total: { sum: 'amount' },
        meanUnits: { avg: 'units' },
        first: { min: 'closedOn' },
        last: { max: 'closedAt' },
        closedTotal: { sum: 'amount', where: { closed: true } }
      }
      const expectedOf = rows => group(rows, ['salesperson']).map(rows => {
        const closed = rows.filter(row => row.closed)
        return {
          salesperson: rows[0].salesperson,
          rows: rows.length,
          regions: new Set(rows.map(row => row.region)).size,
          total: sum(rows.map(row => row.amount)),
          meanUnits: sum(rows.map(row => row.units)) / rows.length,
          first: rows.map(row => row.closedOn).filter(Boolean).sort()[0] ?? null,
          last: rows.map(row => row.closedAt).filter(Boolean).sort().at(-1) ?? null,
          closedTotal: closed.length ? sum(closed.map(row => row.amount)) : null
        }
      }).sort(byKeys(['salesperson']))
      const contexts = [{}, { workspace: 'w2' }, { region: 'north' }, { workspace: 'w2', region: 'north' }]
      const statements = await aggregateStatements(async () => {
        for (const context of contexts) {
          const visible = sales.filter(row => row.customer === 2 && [row.workspace, undefined].includes(context.workspace) && [row.region, undefined].includes(context.region))
          const joined = await aggregate({ groupBy: ['salesperson'], measures, queryParams: { filters: { customerName: 'Globex' } } }, { ...context })
          const direct = await aggregate({ groupBy: ['salesperson'], measures, queryParams: { filters: { customerId: '2' } } }, { ...context })
          assert.deepEqual(direct, joined, JSON.stringify(context))
          assert.deepEqual(direct.data, expectedOf(visible), JSON.stringify(context))
          const totals = await aggregate({ measures, queryParams: { filters: { customerName: 'Globex' } } }, { ...context })
          assert.deepEqual(await aggregate({ measures, queryParams: { filters: { customerId: '2' } } }, { ...context }), totals, JSON.stringify(context))
        }
      })
      // Each pair compared the two reads: the joined one by ids, the direct one not.
      assert.deepEqual(statements.map(({ sql }) => sql.includes('__jra_aggregate')), contexts.flatMap(() => [true, false, true, false]))
    })
  })

  // These tests write, so each starts from a fresh seeding.
  describe('writes', () => {
    beforeEach(seed)

    it('sees uncommitted rows in a caller transaction', async () => {
      await fixture.api.transaction(async (transaction) => {
        await fixture.api.resources.sales.post({ transaction, document: { data: { type: 'sales', id: '99', attributes: { region: 'west', amount: 9, units: 1 } } } }, w1Writer)
        const inside = await aggregate({ transaction, measures: { rows: { count: '*' } }, queryParams: { filters: { region: 'west' } } })
        assert.deepEqual(inside.data, [{ rows: 1 }])
      })
    })

    // The rows a statement reads, as each database reports them. A small table hides whether a
    // statement reads the table's other rows: a full scan costs less there than an index, and
    // looking selected ids up one by one less than joining them, where on a large table
    // PostgreSQL joins a long id list by hash over the whole table. So PostgreSQL, MySQL and
    // MariaDB are asked to prefer an index wherever one applies and not to look ids up one by
    // one. PostgreSQL 18 also folds a table's join to itself on its primary key into one read,
    // which it cannot do for a partitioned table or before 18, so it is asked not to. SQLite
    // reports no rows read: its plan stands in for them, and must reach every table through an
    // index rather than scan it whole.
    const rowsRead = async ({ sql, bindings }) => {
      const statement = sql.replace(/\$\d+/g, '?')
      if (databaseClient === 'pg') {
        return fixture.knex.transaction(async (trx) => {
          await trx.raw("select set_config(name, 'off', true) from pg_settings where name in ('enable_seqscan', 'enable_nestloop', 'enable_self_join_elimination')")
          await trx.raw('set local max_parallel_workers_per_gather = 0')
          const [{ Plan: plan }] = (await trx.raw(`explain (analyze, format json) ${statement}`, bindings)).rows[0]['QUERY PLAN']
          const read = node => (node['Relation Name'] ? Math.round((node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) * node['Actual Loops']) : 0) +
            (node.Plans ?? []).reduce((total, child) => total + read(child), 0)
          return read(plan)
        })
      }
      if (databaseClient === 'mysql2') {
        return fixture.knex.transaction(async (trx) => {
          const handlerReads = async () => (await trx.raw("show session status like 'Handler_read%'"))[0].reduce((total, row) => total + Number(row.Value), 0)
          await trx.raw("set session max_seeks_for_key = 1, optimizer_switch = 'semijoin=off'")
          try {
            const before = await handlerReads()
            await trx.raw(statement, bindings)
            return (await handlerReads()) - before
          } finally { await trx.raw('set session max_seeks_for_key = default, optimizer_switch = default') }
        })
      }
      const plan = (await fixture.knex.raw(`explain query plan ${statement}`, bindings)).map(row => row.detail)
      assert.ok(plan.every(step => !/^SCAN (?!CONSTANT)/.test(step)), plan.join('\n'))
      return plan.join('\n')
    }

    it('reads the rows its filters select, however many other rows the table holds', async () => {
      let next = 1000
      const write = (count, attributes) => fixture.api.resources.sales.postMany({
        returning: 'minimal',
        document: { data: Array.from({ length: count }, (_, index) => ({ type: 'sales', id: String(next++), attributes: { salesperson: `S${index % 7}`, amount: 1, units: 1, ...attributes(index) } })) }
      }, w1Writer)
      // Planner statistics, as a live database keeps them; SQLite keeps none unless asked.
      // On InnoDB, OPTIMIZE is a rebuild and an ANALYZE: the rebuild drops the index entries
      // of deleted rows that purge has not removed yet, which a range read would count.
      const analyze = () => databaseClient === 'mysql2'
        ? fixture.knex.raw('optimize table ??', [storageMode.isAnyApi() ? 'any_records' : tables.sales])
        : databaseClient === 'pg' && fixture.knex.raw('analyze')
      // Rows of the same region that an earlier write added and a reset deleted: their index
      // entries stay until the database purges them, and a read must not count them.
      // SQLite deletes index entries with their rows, so it has none to leave behind.
      if (databaseClient !== 'better-sqlite3') {
        await write(2000, () => ({ region: 'west' }))
        await fixture.reset()
      } else await fixture.reset()
      // 490 rows of one region beside 500 of others, then beside ten times as many.
      await write(490, () => ({ region: 'west' }))
      const report = { groupBy: ['salesperson'], measures: { rows: { count: '*' }, total: { sum: 'amount' } }, queryParams: { filters: { region: 'west' }, page: { size: 4 } } }
      const readsBeside = async (others) => {
        await write(others, index => ({ region: `r${index % 10}` }))
        await analyze()
        let result
        const [statement] = await aggregateStatements(async () => { result = await aggregate(report) })
        return { result, read: await rowsRead(statement) }
      }
      const few = await readsBeside(500)
      assert.deepEqual(few.result.data, [0, 1, 2, 3].map(index => ({ salesperson: `S${index}`, rows: 70, total: 70 })))
      const many = await readsBeside(4500)
      assert.deepEqual(many, few, `rows read beside 500 other rows: ${few.read}; beside 5,000: ${many.read}`)
    })

    it('totals a product of fields in one statement, however many rows it multiplies', async () => {
      let next = 1000
      const written = []
      const write = (count) => {
        const rows = Array.from({ length: count }, (_, offset) => {
          const index = written.length + offset
          return { region: 'west', units: index % 5 + 1, amount: 1.5, price: index % 4 === 3 ? null : 2.25, closed: index % 2 === 0 }
        })
        written.push(...rows)
        return fixture.api.resources.sales.postMany({ returning: 'minimal', document: { data: rows.map(attributes => ({ type: 'sales', id: String(next++), attributes })) } }, w1Writer)
      }
      const measures = {
        value: { sum: { multiply: ['units', 'amount'] } },
        mean: { avg: { multiply: ['units', 'amount'] } },
        // A null factor leaves its row out, as SQL does.
        priced: { sum: { multiply: ['units', 'price'] } },
        closedValue: { sum: { multiply: ['units', 'amount'] }, where: { closed: true } }
      }
      // A product with a decimal factor keeps the database's exact value: a string where the column is DECIMAL or NUMERIC.
      const exactDecimals = !storageMode.isAnyApi() && databaseClient !== 'better-sqlite3'
      const measure = async () => {
        let result
        const sql = (await statementsDuring(async () => { result = await aggregate({ measures, queryParams: { filters: { region: 'west' } } }) })).map(query => query.sql)
        const [{ priced, ...numbers }] = result.data
        const closed = written.filter(row => row.closed)
        const value = sum(written.map(row => row.units * row.amount))
        assert.deepEqual(numbers, { value, mean: value / written.length, closedValue: sum(closed.map(row => row.units * row.amount)) })
        assert.equal(typeof priced, exactDecimals ? 'string' : 'number')
        assert.equal(Number(priced), sum(written.filter(row => row.price !== null).map(row => row.units * row.price)))
        return sql
      }
      await write(20)
      const small = await measure()
      await write(1980)
      const large = await measure()
      assert.equal(large.length, small.length, `20 rows: ${small.join(' | ')}\n2,000 rows: ${large.join(' | ')}`)
      assert.equal(large.filter(sql => / as ["`]m0["`]/.test(sql)).length, 1, large.join(' | '))
    })

    it('multiplies fields within groups and sorts by the product', async () => {
      const result = await aggregate({
        groupBy: ['salesperson'],
        measures: { value: { sum: { multiply: ['units', 'amount'] } }, openValue: { sum: { multiply: ['amount', 'units', 'units'] }, where: { closed: false } } },
        queryParams: { sort: ['-value'], page: { size: 4 } }
      })
      const expected = group(sales, ['salesperson']).map(rows => {
        const open = rows.filter(row => !row.closed)
        return {
          salesperson: rows[0].salesperson,
          value: sum(rows.map(row => row.units * row.amount)),
          openValue: open.length ? sum(open.map(row => row.amount * row.units * row.units)) : null
        }
      }).sort((left, right) => right.value - left.value)
      assert.deepEqual(result.data, expected)

      // Integer products past 32 bits, which a 32-bit integer column cannot hold.
      await fixture.seed('sales', { region: 'big', amount: 1, units: 100000, workspace: null }, undefined, seeding)
      const big = await aggregate({ measures: { squares: { sum: { multiply: ['units', 'units'] } }, mean: { avg: { multiply: ['units', 'units'] } } }, queryParams: { filters: { region: 'big' } } })
      assert.deepEqual(big.data, [{ squares: 1e10, mean: 1e10 }])
    })
  })
})
