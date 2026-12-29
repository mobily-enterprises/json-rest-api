import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createIdConformanceApi, registerResourceDeclarations } from './fixtures/api-configs.js'
import { useRefusalDatabase } from './helpers/test-database.js'
import { refusalOf } from './helpers/test-utils.js'
import { RestApiConfigurationError } from '../lib/rest-api-errors.js'

describe('Window includes declared on a database without window functions', () => {
  const database = useRefusalDatabase()
  const declarations = strategy => [
    ['groups', { relationships: { items: { type: 'hasMany', target: 'items', foreignKey: 'groupId', include: { strategy, limit: 1 } } } }],
    ['items', { schema: { groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true } } }]
  ]
  const capabilities = { windowFunctions: false, dbInfo: { client: 'sqlite', version: '3.22.0' } }

  it('refuses strategy window at registration, naming the relationship and what to use instead', async () => {
    await assert.rejects(registerResourceDeclarations(database.knex, declarations('window'), { capabilities }), error => {
      const failure = refusalOf(error, RestApiConfigurationError)
      assert.ok(failure, `${error?.name}: ${error?.message}`)
      assert.equal(failure.message, "Per-parent include limits require window function support: relationship groups.items cuts each parent's list (include strategy 'window'), " +
        "and this database (sqlite 3.22.0) has no window functions. Use include strategy 'standard', or SQLite 3.25+, MySQL 8 or MariaDB 10.2+.")
      return true
    })
  })

  it('registers strategy standard', async () => {
    const api = await registerResourceDeclarations(database.knex, declarations('standard'), { capabilities })
    assert.deepEqual(Object.keys(api.resources), ['groups', 'items'])
  })

  // With no limit there is no list to cut, so no request runs a window query.
  for (const limit of [null, false]) {
    it(`registers strategy window with limit ${limit}`, async () => {
      const [groups, items] = declarations('window')
      groups[1].relationships.items.include.limit = limit
      const api = await registerResourceDeclarations(database.knex, [groups, items], { capabilities })
      assert.deepEqual(Object.keys(api.resources), ['groups', 'items'])
    })
  }
})

describe('Unavailable include-window capability', () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createIdConformanceApi,
      tables: { groups: 'conformance_groups', items: 'conformance_items', memberships: 'conformance_memberships' },
      apiOptions: { collectionInclude: { strategy: 'window', limit: 1 } }
    })
  })
  beforeEach(async () => {
    fixture.api.knex.capabilities.windowFunctions = true
    await fixture.reset()
    await fixture.api.resources.groups.post({ document: { data: { type: 'groups', id: '100', attributes: { name: 'Original' } } } })
    await fixture.api.resources.items.post({ document: { data: { type: 'items', id: '101', attributes: { name: 'Child' }, relationships: { group: { data: { type: 'groups', id: '100' } } } } } })
    fixture.api.knex.capabilities.windowFunctions = false
  })
  after(async () => { await fixture?.close() })
  for (const returning of ['none', 'minimal']) {
    it(`allows ${returning} writes that do not execute an included response`, async () => {
      const result = await fixture.api.resources.groups.patch({
        id: '100',
        returning,
        queryParams: { include: ['items'] },
        document: { data: { type: 'groups', id: '100', attributes: { name: 'Changed' } } }
      })
      if (returning === 'none') assert.equal(result, undefined)
      else assert.equal(result.data.id, '100')
      fixture.api.knex.capabilities.windowFunctions = true
      assert.equal((await fixture.api.resources.groups.get({ id: '100' })).data.attributes.name, 'Changed')
    })
  }
  it('lists default linkage first by id, cut to the include limit, without a window query', async () => {
    fixture.api.knex.capabilities.windowFunctions = true
    await fixture.api.resources.items.post({ document: { data: { type: 'items', id: '102', attributes: { name: 'Second' }, relationships: { group: { data: { type: 'groups', id: '100' } } } } } })
    fixture.api.knex.capabilities.windowFunctions = false
    const queries = []
    const observe = query => queries.push(query.sql)
    fixture.knex.on('query', observe)
    let linkage
    try {
      linkage = (await fixture.api.resources.groups.get({ id: '100', queryParams: { fields: { groups: 'name,items' } } })).data.relationships.items
    } finally { fixture.knex.off('query', observe); fixture.api.knex.capabilities.windowFunctions = true }
    assert.equal(queries.some(sql => /row_number\s*\(/i.test(sql)), false)
    assert.deepEqual(linkage.data, [{ type: 'items', id: '101' }])
    assert.deepEqual(linkage.meta, { hasMore: true, limit: 1 })
  })
  for (const method of ['get', 'query', 'patch']) {
    it(`rejects ${method} without executing a window query or retaining partial changes`, async () => {
      const queries = []
      const observe = query => queries.push(query.sql)
      fixture.knex.on('query', observe)
      let failure
      try {
        await assert.rejects(fixture.api.resources.groups[method]({
          id: '100',
          queryParams: { include: ['items'] },
          // Only a write takes returning; get and query refuse it (aecc6d21).
          ...(method === 'patch' ? { returning: 'full', document: { data: { type: 'groups', id: '100', attributes: { name: 'Changed' } } } } : {})
        }), error => { failure = error; return /Per-parent include limits require window function support/.test(error.message) })
      } finally { fixture.knex.off('query', observe); fixture.api.knex.capabilities.windowFunctions = true }
      assert.equal(queries.some(sql => /row_number\s*\(/i.test(sql)), false)
      if (method === 'patch') assert.equal(failure.transactionOutcome, 'rolledBack')
      assert.equal((await fixture.api.resources.groups.get({ id: '100' })).data.attributes.name, 'Original')
    })
  }
})

describe('Standard includes without window functions', () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createIdConformanceApi,
      tables: { groups: 'conformance_groups', items: 'conformance_items', memberships: 'conformance_memberships' },
      apiOptions: { collectionInclude: { strategy: 'standard', limit: 1, orderBy: ['id'] } }
    })
    await fixture.reset()
    for (const id of ['100', '200']) await fixture.api.resources.groups.post({ document: { data: { type: 'groups', id, attributes: { name: 'Parent' } } } })
    for (const [id, group] of [['101', '100'], ['102', '100'], ['201', '200']]) {
      await fixture.api.resources.items.post({ document: { data: { type: 'items', id, attributes: { name: 'Child' }, relationships: { group: { data: { type: 'groups', id: group } } } } } })
    }
  })
  after(async () => { await fixture?.close() })
  const withoutWindows = async work => {
    const queries = []
    const observe = query => queries.push(query.sql)
    fixture.api.knex.capabilities.windowFunctions = false
    fixture.knex.on('query', observe)
    try {
      return { result: await work(), queries }
    } finally { fixture.knex.off('query', observe); fixture.api.knex.capabilities.windowFunctions = true }
  }
  for (const format of ['jsonapi', 'plain']) {
    it(`cuts the whole included set once and marks every parent's list as possibly cut (${format})`, async () => {
      const { result, queries } = await withoutWindows(() => fixture.api.resources.groups.query({ format, queryParams: { include: ['items'] } }))
      assert.equal(queries.some(sql => /row_number\s*\(/i.test(sql)), false)
      const lists = result.data.map(row => [row.id, (format === 'jsonapi' ? row.relationships.items.data : row.items).map(child => child.id)])
      assert.deepEqual(lists.sort(), [['100', ['101']], ['200', []]])
      for (const row of result.data) {
        assert.deepEqual(format === 'jsonapi' ? row.relationships.items.meta : row._relationshipMeta?.items, { hasMore: true, limit: 1 })
      }
    })
  }
  it('leaves an include the limit did not cut unmarked', async () => {
    const { result } = await withoutWindows(() => fixture.api.resources.groups.get({ id: '200', queryParams: { include: ['items'] } }))
    assert.deepEqual(result.data.relationships.items.data, [{ type: 'items', id: '201' }])
    assert.equal(result.data.relationships.items.meta, undefined)
  })
})
