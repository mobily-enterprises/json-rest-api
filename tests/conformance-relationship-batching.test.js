import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createIdConformanceApi, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { databaseClient } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { assertWriteFailure } from './helpers/test-utils.js'
import { lockRelationshipTargets } from '../plugins/core/lib/writing/relationship-processor.js'
import { LOCK_WAIT_CODES, NOWAIT_MYSQL_CODE, boundLockWait, holdManagedTransaction } from './helpers/transaction-completion.js'

// Rows written straight to storage, a hundred per statement, with the IDs '1', '2', ... that
// fixture.seed would give them: these tests lock or link the rows and never read how they were written.
const seedRecords = async (fixture, type, size, name) => {
  const records = Array.from({ length: size }, (_, index) => ({
    id: String(index + 1), name: `${name} ${index}`, ...(type === 'items' ? { active: true, score: 0 } : {})
  }))
  for (let offset = 0; offset < size; offset += 100) {
    await seedStorageAdapterRecords(fixture.knex, fixture.api.resources[type].vars.schemaInfo, records.slice(offset, offset + 100))
  }
  return records.map(({ id }) => ({ type, id }))
}

describe(`Relationship target lock batches (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createIdConformanceApi,
      databaseOptions: { concurrent: true },
      tables: { memberships: 'conformance_memberships', items: 'conformance_items', groups: 'conformance_groups' }
    })
  })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })

  const seed = size => seedRecords(fixture, 'items', size, 'Item')
  const measured = async (targets, check) => {
    const transaction = await fixture.knex.transaction()
    const queries = []
    const capture = ({ sql, bindings }) => queries.push({ sql, bindings })
    fixture.knex.on('query', capture)
    try {
      await lockRelationshipTargets(fixture.api, transaction, targets)
      fixture.knex.off('query', capture)
      assert.equal(transaction.isCompleted(), false)
      await check(queries, transaction)
    } finally {
      fixture.knex.off('query', capture)
      await transaction.rollback()
    }
  }

  it('locks a list that mixes target types in one statement per type', async () => {
    const items = await seed(100)
    const groups = await seedRecords(fixture, 'groups', 100, 'Group')
    // As rows that each name an item and a group list them.
    const mixed = items.flatMap((item, index) => [item, { type: 'groups', id: groups[index].id }])
    await measured(mixed, async queries => {
      assert.equal(queries.length, 2)
      // Types lock in name order, whatever order the rows name them in.
      const about = query => `${query.sql} ${JSON.stringify(query.bindings)}`
      assert.match(about(queries[0]), /groups/)
      assert.match(about(queries[1]), /items/)
    })
  })

  it('locks 205 targets of one type in one statement within the parameter limits', async () => {
    const targets = await seed(205)
    await measured(targets, async (queries, transaction) => {
      assert.equal(queries.length, 1)
      // PostgreSQL and SQLite bind the id list as one parameter, beside AnyAPI's tenant and resource;
      // MySQL's text protocol has no placeholder limit.
      if (databaseClient !== 'mysql2') assert.ok(queries[0].bindings.length <= 4)
      if (databaseClient !== 'better-sqlite3') {
        const contender = await fixture.knex.transaction()
        const adapter = fixture.api.knex.helpers.getStorageAdapter('items')
        try {
          await assert.rejects(adapter.buildBaseQuery({ transaction: contender })
            .where(adapter.getIdColumn(), targets.at(-1).id).forUpdate().noWait().first(adapter.getIdColumn()), {
            code: databaseClient === 'pg' ? '55P03' : NOWAIT_MYSQL_CODE
          })
          assert.equal(transaction.isCompleted(), false)
        } finally { await contender.rollback() }
      }
    })
  })

  it('shares target locks except for types the caller will modify', { skip: databaseClient === 'better-sqlite3' && 'SQLite takes no row locks, so no attempt can block; covered by npm run test:databases:proven' }, async () => {
    const [item] = await seed(1)
    const group = await fixture.seed('groups', { name: 'Group' })
    const holder = await fixture.knex.transaction()
    const attempt = async (target, exclusive, blocked) => {
      const contender = await fixture.knex.transaction()
      const restore = await boundLockWait(contender)
      try {
        const locking = lockRelationshipTargets(fixture.api, contender, [target], { exclusive })
        if (blocked) {
          await assert.rejects(locking, error => LOCK_WAIT_CODES.includes(error.code))
        } else await locking
      } finally {
        await restore()
        await contender.rollback()
      }
    }
    try {
      await lockRelationshipTargets(fixture.api, holder, [item, { type: 'groups', id: group.id }], { exclusive: new Set(['groups']) })
      await attempt(item, false, false)
      // A shared lock still keeps the target from being deleted.
      await attempt(item, true, true)
      await attempt({ type: 'groups', id: group.id }, false, true)
    } finally { await holder.rollback() }
  })

  it('locks repeated IDs once even when the input spans several batches', async () => {
    const [target] = await seed(1)
    await measured(Array.from({ length: 205 }, () => ({ ...target })), queries => {
      assert.equal(queries.length, 1)
    })
  })

  it('keeps overlapping IDs separate by resource and reports the first missing input', async () => {
    const items = await seed(2)
    const group = await fixture.seed('groups', { name: 'Group' })
    const target = { type: 'groups', id: group.id }
    await measured([items[0], target, items[1]], queries => { assert.equal(queries.length, 2) })
    const transaction = await fixture.knex.transaction()
    try {
      await assert.rejects(lockRelationshipTargets(fixture.api, transaction, [
        items[0], { type: 'groups', id: items[1].id }, { type: 'items', id: '999' }
      ]), { code: 'REST_API_RESOURCE', subtype: 'not_found', details: { resourceType: 'groups', resourceId: items[1].id } })
      assert.equal(transaction.isCompleted(), false)
    } finally { await transaction.rollback() }
  })

  it('rejects a missing target beyond the first batch without completing the caller transaction', async () => {
    const targets = await seed(101)
    const transaction = await fixture.knex.transaction()
    try {
      await assert.rejects(lockRelationshipTargets(fixture.api, transaction, [...targets, { type: 'items', id: '999' }]), {
        code: 'REST_API_RESOURCE', subtype: 'not_found', details: { resourceType: 'items', resourceId: '999' }
      })
      assert.equal(transaction.isCompleted(), false)
    } finally { await transaction.rollback() }
    assert.equal(await fixture.count('items'), 101)
  })
})

describe('Relationship locks with database ID equality', storageMode.only('knex', 'pins table storage'), () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({
      storage: 'knex',
      createApi: createIdConformanceApi,
      apiOptions: { idType: 'string', idCaseInsensitive: true, pivotCaseInsensitive: true },
      tables: { memberships: 'conformance_memberships', items: 'conformance_items', groups: 'conformance_groups' }
    })
  })
  beforeEach(async () => { await fixture.reset() })
  after(async () => { await fixture?.close() })

  const counted = async work => {
    let statements = 0
    const count = () => { statements++ }
    fixture.knex.on('query', count)
    try { await work() } finally { fixture.knex.off('query', count) }
    return statements
  }
  const seedRows = (type, records) => seedStorageAdapterRecords(fixture.knex, fixture.api.resources[type].vars.schemaInfo, records)
  const spelled = (type, size, prefix) => Array.from({ length: size }, (_, index) => ({ type, id: `${prefix}${index}` }))

  // Each size against the same stored rows, given in the other case.
  const atTwoSizes = async (seed, work) => {
    const statements = []
    for (const size of [2, 40]) {
      await fixture.reset()
      await seed(size)
      statements.push(await counted(() => work(size)))
    }
    return statements
  }

  it('locks 2 and 40 targets given in another spelling with the same statements', async () => {
    const statements = await atTwoSizes(
      size => seedRows('groups', spelled('groups', size, 'g').map(({ id }) => ({ id, name: id }))),
      async size => {
        const transaction = await fixture.knex.transaction()
        try {
          const targets = await lockRelationshipTargets(fixture.api, transaction, spelled('groups', size, 'G'))
          assert.deepEqual(targets, spelled('groups', size, 'G'))
        } finally { await transaction.rollback() }
      })
    assert.equal(statements[1], statements[0])
  })

  it('validates and keeps 2 and 40 existing links given in another spelling with the same statements', async () => {
    const statements = await atTwoSizes(async size => {
      await seedRows('items', [{ id: 'owner', name: 'Owner' }])
      await seedRows('groups', spelled('groups', size, 'g').map(({ id }) => ({ id, name: id })))
      await seedRows('memberships', spelled('groups', size, 'g').map(({ id }) => ({ itemId: 'owner', groupId: id })))
    }, async size => {
      await fixture.api.resources.items.postRelationship({ id: 'owner', relationshipName: 'groups', relationshipData: spelled('groups', size, 'G') })
      assert.equal(await fixture.count('memberships'), size, 'no link is added twice')
    })
    assert.equal(statements[1], statements[0])
  })

  // MySQL and MariaDB plain reads keep the transaction's first snapshot; a
  // locking read sees what another connection committed since, and so must the
  // read that matches its rows' other spellings.
  it('locks a target committed after the transaction\'s first plain read, given in another spelling', { skip: databaseClient === 'better-sqlite3' && 'needs a second connection; covered by npm run test:databases:proven' }, async () => {
    await fixture.api.transaction(async transaction => {
      assert.equal((await fixture.api.resources.groups.query({ transaction })).data.length, 0)
      await seedRows('groups', [{ id: 'g9', name: 'g9' }])
      assert.deepEqual(await lockRelationshipTargets(fixture.api, transaction, [{ type: 'groups', id: 'G9' }]), [{ type: 'groups', id: 'G9' }])
    })
  })

  it('keeps a many-to-many edge committed after the transaction\'s first plain read, given in another spelling', { skip: databaseClient === 'better-sqlite3' && 'needs a second connection; covered by npm run test:databases:proven' }, async () => {
    await seedRows('items', [{ id: 'owner', name: 'Owner' }])
    await seedRows('groups', [{ id: 'g9', name: 'g9' }])
    await fixture.api.transaction(async transaction => {
      assert.equal((await fixture.api.resources.groups.query({ transaction })).data.length, 1)
      await seedRows('memberships', [{ itemId: 'owner', groupId: 'g9' }])
      await fixture.api.resources.items.postRelationship({ id: 'owner', relationshipName: 'groups', relationshipData: [{ type: 'groups', id: 'G9' }], transaction })
    })
    assert.equal(await fixture.count('memberships'), 1, 'the stored edge is not added twice')
  })

  it('keeps 2 and 40 existing hasMany children given in another spelling with the same statements', async () => {
    const statements = await atTwoSizes(async size => {
      await seedRows('groups', [{ id: 'owner', name: 'Owner' }])
      await seedRows('items', spelled('items', size, 'i').map(({ id }) => ({ id, name: id, groupId: 'owner' })))
    }, async size => {
      await fixture.api.resources.groups.postRelationship({ id: 'owner', relationshipName: 'items', relationshipData: spelled('items', size, 'I') })
      const linked = (await fixture.api.resources.groups.getRelationship({ id: 'owner', relationshipName: 'items' })).data
      assert.equal(linked.length, size)
    })
    assert.equal(statements[1], statements[0])
  })

  it('accepts differently spelled IDs that match the actual column collation', async () => {
    await fixture.api.resources.items.post({ document: { data: { type: 'items', id: 'alpha', attributes: { name: 'Item' } } } })
    const transaction = await fixture.knex.transaction()
    try {
      const targets = await lockRelationshipTargets(fixture.api, transaction, [
        { type: 'items', id: 'ALPHA' }, { type: 'items', id: 'alpha' }
      ])
      assert.deepEqual(targets, [{ type: 'items', id: 'ALPHA' }])
      await assert.rejects(lockRelationshipTargets(fixture.api, transaction, [
        { type: 'items', id: 'ALPHA' }, { type: 'items', id: 'absent' }
      ]), { code: 'REST_API_RESOURCE', subtype: 'not_found', details: { resourceType: 'items', resourceId: 'absent' } })
      assert.equal(transaction.isCompleted(), false)
    } finally { await transaction.rollback() }
  })

  // Spellings are matched 200 to a statement (SQLite takes at most 500 SELECTs in one compound):
  // 401 links cross two batch boundaries, and each must still find its own stored row.
  it('keeps 401 existing links given in another spelling, across spelling batches', async () => {
    await seedRows('items', [{ id: 'owner', name: 'Owner' }])
    const stored = spelled('groups', 401, 'g')
    for (let offset = 0; offset < stored.length; offset += 100) {
      const part = stored.slice(offset, offset + 100)
      await seedRows('groups', part.map(({ id }) => ({ id, name: id })))
      await seedRows('memberships', part.map(({ id }) => ({ itemId: 'owner', groupId: id })))
    }
    await fixture.api.resources.items.postRelationship({ id: 'owner', relationshipName: 'groups', relationshipData: spelled('groups', 401, 'G') })
    assert.equal(await fixture.count('memberships'), 401, 'no link is added twice')
  })
})

if (storageMode.isAnyApi()) {
  describe('Canonical link batches', () => {
    let fixture, owner, trace
    const failure = new Error('Finish after batched links failed')
    const identifier = ({ type, id }) => ({ type, id })
    before(async () => {
      fixture = await createConformanceFixture({
        createApi: createIdConformanceApi,
        apiOptions: { inverseMembership: true },
        tables: { memberships: 'conformance_memberships', items: 'conformance_items', groups: 'conformance_groups' }
      })
      await fixture.api.customize({
        hooks: {
          checkPermissions: {
            functionName: 'batched-link-target-hooks',
            handler: ({ context, scopeName }) => {
              if (scopeName === 'groups' && context.method === 'get' && context.originalContext?.batchProbe) trace.push(context.originalContext.id)
            }
          },
          finishPostRelationship: {
            functionName: 'batched-link-finish-failure',
            handler: ({ context }) => { if (context.batchFailure) throw failure }
          }
        }
      })
    })
    beforeEach(async () => {
      await fixture.reset()
      owner = await fixture.seed('items', { name: 'Owner' })
      trace = []
    })
    after(async () => { await fixture?.close() })
    const seed = size => seedRecords(fixture, 'groups', size, 'Group')
    const add = (relationshipData, params = {}, context = {}) => fixture.api.resources.items.postRelationship({
      id: owner.id, relationshipName: 'groups', relationshipData, ...params
    }, context)
    const linked = async (id = owner.id, transaction) => (await fixture.api.resources.items.getRelationship({
      id, relationshipName: 'groups', transaction
    })).data.map(row => row.id).sort()

    it('reads existing links in bounded batches while checking every target permission', async () => {
      const groups = await seed(205)
      await add(groups)
      const queries = []
      const capture = query => queries.push(query)
      fixture.knex.on('query', capture)
      try { await add(groups, {}, { batchProbe: true }) } finally { fixture.knex.off('query', capture) }
      const edgeReads = queries.filter(({ sql }) => /^select .* from ["`]any_links["`]/.test(sql))
      assert.equal(edgeReads.length, 3)
      assert.ok(edgeReads.every(query => query.bindings.length <= 214))
      assert.deepEqual(trace, groups.map(row => row.id))
      assert.deepEqual(await linked(), groups.map(row => row.id).sort())
      assert.equal(Number((await fixture.knex('any_links').count('* as count'))[0].count), 205)
    })

    it('keeps mixed new/existing links, duplicate inputs and another owner separate', async () => {
      const groups = await seed(2)
      const other = await fixture.seed('items', { name: 'Other owner' })
      await add([groups[0]])
      await add([groups[1]], { id: other.id })
      await add([groups[0], groups[1], groups[1]], {}, { batchProbe: true })
      assert.deepEqual(trace, [groups[0].id, groups[1].id])
      assert.deepEqual(await linked(), groups.map(row => row.id).sort())
      assert.deepEqual(await linked(other.id), [groups[1].id])
      assert.equal(Number((await fixture.knex('any_links').count('* as count'))[0].count), 3)
    })

    it('repairs missing inverse metadata without replacing existing link payloads', async () => {
      const groups = await seed(101)
      await add(groups)
      const rows = await fixture.knex('any_links').select('id', 'inverse_relationship')
      assert.ok(rows.every(row => row.inverse_relationship))
      await fixture.knex('any_links').update({ inverse_relationship: null, payload: '{"keep":true}' })
      await add(groups)
      const repaired = await fixture.knex('any_links').select('id', 'inverse_relationship', 'payload').orderBy('id')
      assert.deepEqual(repaired.map(({ payload, ...row }) => row), rows.sort((a, b) => a.id - b.id))
      assert.ok(repaired.every(row => row.payload === '{"keep":true}'))
      const inverse = await fixture.api.resources.groups.getRelationship({ id: groups.at(-1).id, relationshipName: 'members' })
      assert.deepEqual(inverse.data, [identifier(owner)])
    })

    for (const borrowed of [false, true]) {
      it(`rolls back all link batches with ${borrowed ? 'caller rollback' : 'owned finish failure'}`, async () => {
        const groups = await seed(101)
        if (borrowed) {
          const unit = await holdManagedTransaction(fixture.api)
          const transaction = unit.transaction
          try {
            await add(groups, { transaction })
            assert.equal(transaction.isCompleted(), false)
            assert.deepEqual(await linked(owner.id, transaction), groups.map(row => row.id).sort())
          } finally { await unit.rollback() }
        } else await assert.rejects(add(groups, {}, { batchFailure: true }), error => assertWriteFailure(error, { cause: failure, outcome: 'rolledBack' }))
        assert.deepEqual(await linked(), [])
        assert.equal(Number((await fixture.knex('any_links').count('* as count'))[0].count), 0)
      })
    }
  })
}
