import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { RestApiResourceError, RestApiValidationError } from '../index.js'
import { storageMode } from './helpers/storage-mode.js'
import { createDataAccessFixture, workspaceA, workspaceB } from './fixtures/data-access-api.js'
import { causesOf } from './helpers/test-utils.js'

// Describes a refusal for the whole-table comparison below.
const cause = error => error?.cause ?? error
// A viewer the row policy lets see every group of its workspace.
const allOfA = () => ({ scopeValues: { workspaceId: 'ws-a' }, visibility: { all: true } })

describe(`distinctValues (${storageMode.mode})`, () => {
  let fixture, events
  let nextId = 0
  const seedEvents = async rows => {
    const records = rows.map(([actor, workspace = 'ws-a', group = 'g1', kind = 'login']) => ({
      id: String(++nextId), actor, kind, workspace_id: workspace, access_group: group
    }))
    await fixture.seed('da_events', records)
  }
  // The statements one call sends, with its result.
  const measured = async (params, context) => {
    const { result, statements } = await fixture.measure(() => events.distinctValues(params, context))
    assert.equal(statements, 1, 'one statement')
    return result
  }

  before(async () => {
    fixture = await createDataAccessFixture()
    await fixture.api.customize({
      hooks: {
        checkPermissions: {
          functionName: 'distinct-deny',
          handler: ({ context }) => {
            if (context.originalContext?.denyQuery) throw new RestApiResourceError('No reads', { subtype: 'forbidden' })
          }
        }
      }
    })
    events = fixture.api.resources.da_events
  })
  after(async () => { await fixture?.close() })
  beforeEach(async () => {
    await fixture.reset()
    nextId = 0
  })

  it('lists the distinct values ascending after a cursor, with more right at limit and limit + 1', async () => {
    await seedEvents([['bot'], ['alice'], ['carol'], ['alice'], ['bot'], [null], ['dave'], ['bot']])
    // Only the first call's result is checked; the statement count is asserted
    // for the calls after it, each one statement.
    assert.deepEqual(await events.distinctValues({ field: 'actor' }, workspaceA()), { values: ['alice', 'bot', 'carol', 'dave'], more: false })

    assert.deepEqual(await measured({ field: 'actor' }, workspaceA()), { values: ['alice', 'bot', 'carol', 'dave'], more: false })
    assert.deepEqual(await measured({ field: 'actor', limit: 4 }, workspaceA()), { values: ['alice', 'bot', 'carol', 'dave'], more: false })
    assert.deepEqual(await measured({ field: 'actor', limit: 3 }, workspaceA()), { values: ['alice', 'bot', 'carol'], more: true })
    assert.deepEqual(await measured({ field: 'actor', after: 'bot', limit: 1 }, workspaceA()), { values: ['carol'], more: true })
    assert.deepEqual(await measured({ field: 'actor', after: 'carol', limit: 1 }, workspaceA()), { values: ['dave'], more: false })
    assert.deepEqual(await measured({ field: 'actor', after: 'b', limit: 2 }, workspaceA()), { values: ['bot', 'carol'], more: true })
    assert.deepEqual(await measured({ field: 'actor', after: 'dave' }, workspaceA()), { values: [], more: false })
  })

  it("never lists another owner's or a hidden group's values, at the first step or any later one", async () => {
    await seedEvents([
      ['alice'], ['bot'], ['carol'], ['dave'],
      // Values before, between and after A's, which a step without the scope would return.
      ['0-intruder', 'ws-b'], ['b-other', 'ws-b'], ['zz-last', 'ws-b'],
      ['bz-hidden', 'ws-a', 'g2'], ['0-hidden', 'ws-a', 'g2']
    ])
    const pageByPage = async context => {
      const seen = []
      let page = { more: true }
      while (page.more) {
        page = await events.distinctValues({ field: 'actor', limit: 1, ...(seen.length ? { after: seen.at(-1) } : {}) }, context)
        seen.push(...page.values)
      }
      return seen
    }
    assert.deepEqual(await pageByPage(workspaceA()), ['alice', 'bot', 'carol', 'dave'])
    assert.deepEqual((await events.distinctValues({ field: 'actor' }, workspaceA())).values, ['alice', 'bot', 'carol', 'dave'])
    assert.deepEqual(await pageByPage(workspaceB()), ['0-intruder', 'b-other', 'zz-last'])
    assert.deepEqual((await events.distinctValues({ field: 'actor' }, allOfA())).values, ['0-hidden', 'alice', 'bot', 'bz-hidden', 'carol', 'dave'])
  })

  it('applies filters at every step', async () => {
    await seedEvents([
      ['alice', 'ws-a', 'g1', 'login'], ['bot', 'ws-a', 'g1', 'deploy'], ['carol', 'ws-a', 'g1', 'login'],
      ['dave', 'ws-a', 'g1', 'deploy'], ['bot', 'ws-a', 'g1', 'login'], ['b-other', 'ws-b', 'g1', 'deploy']
    ])
    assert.deepEqual(await measured({ field: 'actor', filters: { kind: 'deploy' } }, workspaceA()), { values: ['bot', 'dave'], more: false })
    assert.deepEqual(await measured({ field: 'actor', filters: { kind: 'deploy' }, after: 'bot' }, workspaceA()), { values: ['dave'], more: false })
    assert.deepEqual(await measured({ field: 'actor', filters: { kind: 'deploy' }, limit: 1 }, workspaceA()), { values: ['bot'], more: true })
  })

  it('refuses unknown options, fields it cannot list, limits outside the page limits and callers who may not query, before any statement', async () => {
    await seedEvents([['alice']])
    const refused = async (params, check, context = workspaceA()) => {
      const { statements } = await fixture.measure(() => assert.rejects(events.distinctValues(params, context), error => causesOf(error).some(check)))
      assert.equal(statements, 0, `${JSON.stringify(params)} sends no statement`)
    }
    const invalid = field => error => error instanceof RestApiValidationError && error.details.fields.includes(field)
    await refused({ field: 'actor', sort: ['actor'] }, invalid('sort'))
    await refused({}, invalid('field'))
    await refused({ field: 'nope' }, invalid('field'))
    if (!storageMode.isAnyApi()) await refused({ field: 'payload' }, invalid('field'))
    await refused({ field: 'secret' }, invalid('field'))
    for (const limit of [0, 101, 1.5, '10']) await refused({ field: 'actor', limit }, invalid('limit'))
    await refused({ field: 'actor', after: { gt: 'a' } }, invalid('after'))
    await refused({ field: 'actor', filters: { nope: 1 } }, error => error instanceof RestApiValidationError)
    await refused({ field: 'actor' }, error => error instanceof RestApiResourceError && error.subtype === 'forbidden', { ...workspaceA(), denyQuery: true })
    assert.deepEqual((await events.distinctValues({ field: 'actor', limit: 100 }, workspaceA())).values, ['alice'])
  })

  it('refuses a caller who may not query before it validates the request, so a probing request learns no field', async () => {
    const probes = {
      'unknown option': { field: 'actor', sort: ['actor'] },
      'unknown field': { field: 'nope' },
      'hidden field': { field: 'secret' },
      'bad limit': { field: 'actor', limit: 101 },
      'bad cursor': { field: 'actor', after: { gt: 'a' } },
      'unknown filter': { field: 'actor', filters: { nope: 1 } }
    }
    const answers = {}
    for (const [name, params] of Object.entries(probes)) {
      let answer
      const { statements } = await fixture.measure(async () => {
        try { await events.distinctValues(params, { ...workspaceA(), denyQuery: true }); answer = 'answered' } catch (error) {
          answer = `${cause(error).name}: ${cause(error).message}${cause(error).details?.fields ? ` ${cause(error).details.fields}` : ''}`
        }
      })
      answers[name] = { answer, statements }
    }
    const refused = { answer: 'RestApiResourceError: No reads', statements: 0 }
    assert.deepEqual(answers, Object.fromEntries(Object.keys(probes).map(name => [name, refused])))
  })

  it('costs what its values cost, not the history behind them', async t => {
    const client = fixture.client
    const anyapi = storageMode.isAnyApi()
    if (anyapi && client === 'mysql2') {
      // The read stays correct (the tests above); its cost does not.
      return t.skip("AnyAPI keeps the owner in an unindexed slot, so MySQL and MariaDB have no index that leads with the owner and the field to scan loosely; table storage's cost runs here, AnyAPI's on PostgreSQL and SQLite")
    }
    const actors = ['alice', 'bot', 'carol', 'dave', 'eve']
    // The rows the one statement reads, by the database's own count.
    const cost = async historyPerActor => {
      await fixture.reset()
      nextId = 0
      const rows = []
      for (let round = 0; round < historyPerActor; round++) {
        for (const actor of actors) rows.push([actor])
        // Another workspace's history grows too, except on AnyAPI, whose
        // indexed slot leads with the tenant and resource but not the owner.
        if (!anyapi) rows.push([`other-${round % 50}`, 'ws-b'])
      }
      await seedEvents(rows)
      const table = anyapi ? 'any_records' : 'da_events'
      if (client === 'pg') await fixture.knex.raw('analyze ??', [table])
      if (client === 'mysql2') await fixture.knex.raw('analyze table ??', [table])

      const captured = []
      const capture = query => captured.push(query)
      const run = async transaction => {
        fixture.knex.on('query', capture)
        try {
          return await events.distinctValues({ field: 'actor', limit: 10, ...(transaction ? { transaction } : {}) }, allOfA())
        } finally { fixture.knex.removeListener('query', capture) }
      }
      let reads
      if (client === 'mysql2') {
        // Handler counters are per session: read them on the statement's connection.
        await fixture.knex.transaction(async transaction => {
          const handlerReads = async () => {
            const [status] = await transaction.raw("show session status like 'Handler_read%'")
            return status.reduce((total, row) => total + Number(row.Value), 0)
          }
          const before = await handlerReads()
          assert.deepEqual((await run(transaction)).values, actors)
          reads = await handlerReads() - before
        })
      } else {
        assert.deepEqual((await run()).values, actors)
      }
      assert.equal(captured.length, 1, 'one statement')
      const [{ sql, bindings }] = captured
      if (client === 'pg') {
        const connection = await fixture.knex.client.acquireConnection()
        try {
          const { rows: [explained] } = await connection.query(`explain (analyze, format json) ${sql}`, bindings)
          const walk = node => (node['Relation Name'] ? (node['Actual Rows'] + (node['Rows Removed by Filter'] || 0)) * node['Actual Loops'] : 0) +
            (node.Plans || []).reduce((total, child) => total + walk(child), 0)
          reads = walk(explained['QUERY PLAN'][0].Plan)
        } finally { await fixture.knex.client.releaseConnection(connection) }
      } else if (client === 'better-sqlite3') {
        // SQLite counts no rows read: every read of the table must be an index search.
        const plan = (await fixture.knex.raw(`explain query plan ${sql}`, bindings)).map(row => row.detail)
        const tableReads = plan.filter(detail => detail.includes(table))
        assert.ok(tableReads.length >= 2, plan.join('\n'))
        for (const detail of tableReads) assert.match(detail, /^SEARCH .* USING (COVERING )?INDEX/, plan.join('\n'))
        return 0
      }
      return reads
    }
    const small = await cost(20)
    const large = await cost(400)
    t.diagnostic(`rows read: ${small} with 20 events per actor, ${large} with 400`)
    assert.ok(large <= small * 1.5 + 10, `rows read: ${small} with 20 events per actor, ${large} with 400`)
  })
})
