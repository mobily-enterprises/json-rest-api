import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { RestApiValidationError } from '../index.js'
import { addXid8Messages, createXid8Api } from './fixtures/api-configs.js'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { refusalOf } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'

const invalid = error => Boolean(refusalOf(error, RestApiValidationError))
const knexOnPostgres = databaseClient === 'pg' && !storageMode.isAnyApi()

describe(`xid8 fields (${storageMode.mode})`, () => {
  let database, api
  before(async () => {
    database = await createTestDatabase()
    api = await createXid8Api(database.knex)
  })
  after(async () => { await database?.close() })

  it('is refused at registration except on Knex storage on PostgreSQL', { skip: knexOnPostgres && 'Knex storage on PostgreSQL has the type' }, async () => {
    await assert.rejects(addXid8Messages(api), /has type 'xid8', PostgreSQL's transaction id, which only Knex storage on PostgreSQL has/)
  })

  describe('on Knex storage on PostgreSQL', { skip: !knexOnPostgres && 'Knex storage on PostgreSQL only' }, () => {
    let changes
    const messages = () => api.resources.xid8_messages
    const bodies = async filters => (await messages().query({ queryParams: { filters, sort: ['id'] } })).data.map(record => record.body)
    before(async () => {
      await addXid8Messages(api)
      await database.knex.raw('create table xid8_messages (id serial primary key, body text not null, changed xid8 default pg_current_xact_id())')
      // Each insert is its own transaction, so each row gets a later transaction id.
      for (const body of ['first', 'second', 'third']) await messages().post({ data: { body }, returning: 'none' })
      changes = (await messages().query({ queryParams: { sort: ['id'] } })).data.map(record => record.changed)
    })

    it('reads back decimal text that orders as the transactions did', () => {
      assert.ok(changes.every(value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value)), JSON.stringify(changes))
      const [first, second, third] = changes.map(BigInt)
      assert.ok(first < second && second < third)
    })

    it('filters by comparison, in and between, as xid8 in the database', async () => {
      const [first, second, third] = changes
      assert.deepEqual(await bodies({ changedSince: second }), ['second', 'third'])
      assert.deepEqual(await bodies({ changedBefore: second }), ['first'])
      assert.deepEqual(await bodies({ changedIn: [first, third] }), ['first', 'third'])
      assert.deepEqual(await bodies({ changedBetween: [first, second] }), ['first', 'second'])
      // Leading zeros are dropped, and the largest xid8 is a valid bound.
      assert.deepEqual(await bodies({ changedSince: `000${first}` }), ['first', 'second', 'third'])
      assert.deepEqual(await bodies({ changedSince: '18446744073709551615' }), [])
      assert.deepEqual((await messages().query({ queryParams: { sort: ['-changed'] } })).data.map(record => record.body), ['third', 'second', 'first'])
    })

    it('refuses anything but decimal text below 2^64 before any statement', async () => {
      let statements = 0
      const count = () => { statements++ }
      database.knex.on('query', count)
      try {
        for (const value of ['abc', '-1', '1.5', ' 1', '', '18446744073709551616', '123456789012345678901']) {
          await assert.rejects(messages().query({ queryParams: { filters: { changedSince: value } } }), invalid, JSON.stringify(value))
        }
        await assert.rejects(messages().query({ queryParams: { filters: { changedIn: [changes[0], 'abc'] } } }), invalid)
        // A list filter's values reach the column's own check, which names the field and a rule to branch
        // on, located at the filter sent (not filters.changed, the field it searches).
        for (const [name, value] of [['changedIn', ['abc']], ['changedBetween', ['1', 'abc']]]) {
          const message = "A filter on 'changed' must be an xid8: decimal digits below 2^64"
          await assert.rejects(messages().query({ queryParams: { filters: { [name]: value } } }), error => {
            assert.deepEqual(refusalOf(error, RestApiValidationError).details, {
              fields: [`filters.${name}`],
              violations: [{ field: `filters.${name}`, rule: 'xid8', message }]
            })
            assert.equal(refusalOf(error, RestApiValidationError).message, message)
            return true
          })
        }
        await assert.rejects(messages().query({ queryParams: { filters: { changedBetween: ['1', '18446744073709551616'] } } }), invalid)
      } finally {
        database.knex.off('query', count)
      }
      assert.equal(statements, 0)
      // A write names the attribute and the format, as the filter does.
      for (const changed of ['not a transaction', 18446744073709551616n]) {
        await assert.rejects(messages().post({ data: { body: 'bad', changed } }), error => {
          assert.deepEqual(refusalOf(error, RestApiValidationError).details.violations,
            [{ field: 'data.attributes.changed', rule: 'TYPE_CAST_FAILED', message: 'Must be an xid8: decimal digits below 2^64' }], String(changed))
          return true
        })
      }
    })

    it('stores canonical text and accepts a bigint', async () => {
      const written = await messages().post({ data: { body: 'explicit', changed: '000123' } })
      assert.equal(written.changed, '123')
      const big = await messages().post({ data: { body: 'bigint', changed: 18446744073709551615n } })
      assert.equal(big.changed, '18446744073709551615')
      assert.equal((await messages().get({ id: big.id })).changed, '18446744073709551615')
      await messages().deleteMany({ ids: [written.id, big.id] })
    })

    it('takes min and max in aggregates, and refuses sum', async () => {
      const result = await messages().aggregate({ measures: { oldest: { min: 'changed' }, newest: { max: 'changed' } } })
      assert.deepEqual(result.data, [{ oldest: changes[0], newest: changes[2] }])
      await assert.rejects(messages().aggregate({ measures: { total: { sum: 'changed' } } }), invalid)
    })

    it('refuses text search on an xid8 field at registration', async () => {
      await assert.rejects(
        addXid8Messages(api, { name: 'xid8_searched', searchSchema: { changedLike: { type: 'xid8', actualField: 'changed', filterOperator: 'contains' } } }),
        /searches text in an xid8 field/
      )
    })

    // A search field reaches the xid8 column through oneOf, or by its own name.
    for (const [label, searched] of [
      ['oneOf', { anyText: { type: 'string', oneOf: ['body', 'changed'], filterOperator: 'contains' } }],
      ['its own name', { changed: { type: 'string', filterOperator: 'contains' } }]
    ]) {
      it(`refuses text search on an xid8 field named through ${label} at registration`, async () => {
        await assert.rejects(addXid8Messages(api, { name: `xid8_searched_${label.replace(/\W/g, '_')}`, searchSchema: searched }), /searches text in an xid8 field/)
      })
    }
  })
})

// The canonical text rules, which the default (SQLite) run checks too.
describe('xid8 text', () => {
  it('keeps 1 to 20 digits below 2^64 as canonical decimal text, and nothing else', async () => {
    const { xid8Text } = await import('../plugins/core/lib/querying-writing/field-types.js')
    assert.equal(xid8Text('000123'), '123')
    assert.equal(xid8Text('0'), '0')
    assert.equal(xid8Text('18446744073709551615'), '18446744073709551615')
    assert.equal(xid8Text(18446744073709551615n), '18446744073709551615')
    assert.equal(xid8Text(5n), '5')
    for (const value of ['18446744073709551616', '000000000000000000001', ' 1', '1 ', '-1', '1.5', '', '0x10', 123, null, undefined, 18446744073709551616n, -1n]) {
      assert.equal(xid8Text(value), undefined, String(value))
    }
  })
})
