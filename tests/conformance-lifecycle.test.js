import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { assertWriteFailure, causesOf, refusalOf } from './helpers/test-utils.js'
import { setImmediate } from 'node:timers/promises'
import { RestApiResourceError, RestApiValidationError } from '../lib/rest-api-errors.js'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createIdConformanceApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { permissionStage, writeStages } from './helpers/lifecycle.js'

const operations = [
  { name: 'POST', method: 'post', creates: true },
  { name: 'POST-generated', method: 'post', creates: true, generated: true },
  { name: 'PUT-create', method: 'put', creates: true },
  { name: 'PUT-update', method: 'put', creates: false },
  { name: 'PATCH', method: 'patch', creates: false },
  { name: 'DELETE', method: 'delete', creates: false }
]

describe(`Resource write lifecycle (${storageMode.mode})`, () => {
  let fixture, current, enabled, failureStage, operationContext, setterContext
  const events = []
  const snapshots = []
  const injectedError = new RestApiValidationError('Injected lifecycle failure')
  const auth = { userId: 'lifecycle-viewer' }

  async function observe (stage, context) {
    if (!enabled) return
    events.push(`${stage}:enter`)
    snapshots.push({
      stage,
      context,
      transaction: context.transaction,
      completed: context.transaction?.isCompleted(),
      id: context.id,
      inputId: context.inputRecord?.data?.id,
      inputName: context.inputRecord?.data?.attributes?.name,
      minimalName: context.minimalRecord?.attributes?.name,
      response: structuredClone(context.responseRecord),
      auth: context.auth
    })
    await setImmediate()
    if (stage === failureStage) throw injectedError
    if (stage === 'post:finishPost' && context.uncloneableResponse) context.responseRecord.extension = () => {}
    if (stage.endsWith(':afterCommit') && context.mutateCommittedResponse) {
      const record = context.simplified ? context.responseRecord : context.responseRecord.data
      record.id = 'Changed after commit'
      record.extra = 'Not part of the prepared identifier'
    }
    events.push(`${stage}:exit`)
  }

  before(async () => {
    fixture = await createConformanceFixture({
      apiOptions: {
        itemNameOptions: {
          setter: async (value, context) => {
            setterContext = context
            await observe(`${context.method}:setter`, operationContext)
            return value.toUpperCase()
          },
          getter: async (value, { parentContext }) => {
            await observe(`${parentContext.method}:getter`, parentContext)
            return value
          }
        }
      }
    })
    const stages = new Set(operations.flatMap(({ method }) => writeStages(method, 'full', false))
      .map(stage => stage.split(':')[1]).filter(name => !['setter', 'getter'].includes(name) && !name.startsWith('checkPermissionsRequest')))
    stages.add('afterRollback')
    await fixture.api.customize({
      hooks: Object.fromEntries([...stages].map(name => [name, {
        functionName: `trace-${name}`,
        handler: ({ context }) => {
          const owner = name === 'checkPermissions'
            ? context.originalContext
            : name === 'enrichAttributes' ? context.parentContext : context
          return observe(`${owner.method}:${name === 'checkPermissions' ? permissionStage(context, owner) : name}`, owner)
        }
      }]))
    })
  })
  beforeEach(async () => {
    enabled = false
    failureStage = undefined
    operationContext = undefined
    setterContext = undefined
    await fixture.reset()
    events.length = 0
    snapshots.length = 0
  })
  after(async () => { await fixture?.close() })

  // Each test starts from one stored record, seeded with a generated ID when its operation posts one.
  const writeIt = (operation, name, fn) => it(name, async (t) => {
    current = await fixture.seed('items', { name: 'Original' }, undefined, { generatedId: Boolean(operation.generated) })
    return fn(t)
  })

  async function invoke (operation, format, returning, transaction, context = { auth }) {
    const id = operation.generated ? undefined : operation.creates ? '99' : current.id
    const identifier = id === undefined ? {} : { id }
    const attributes = { name: 'Changed', ...(operation.method === 'put' && !operation.creates ? { active: true, score: 0 } : {}) }
    const inputRecord = format === 'plain' ? { ...identifier, ...attributes } : { data: { type: 'items', ...identifier, attributes } }
    operationContext = context
    enabled = true
    // A delete takes its id alone: it refuses returning and reads no document.
    const input = operation.method === 'delete' ? {} : { [format === 'plain' ? 'data' : 'document']: inputRecord, returning }
    return fixture.api.resources.items[operation.method]({ ...identifier, ...input, format, transaction }, operationContext)
  }

  for (const format of ['jsonapi', 'plain']) {
    for (const managed of [false, true]) {
      writeIt(operations[0], `rejects uncloneable response extensions before committing (${format}, ${managed ? 'managed' : 'owned'})`, async () => {
        try {
          const check = async transaction => {
            await assert.rejects(invoke(operations[0], format, 'full', transaction, { auth, uncloneableResponse: true }), error => {
              assertWriteFailure(error, { outcome: managed ? 'pending' : 'rolledBack' })
              assert.equal(error.cause.name, 'DataCloneError')
              return true
            })
            assert.equal(operationContext.transactionCommitted, false)
            assert.equal(operationContext.transaction.isCompleted(), !managed)
            assert.equal(events.some(stage => stage.startsWith('post:afterCommit')), false)
            assert.equal(events.filter(stage => stage === 'post:afterRollback:enter').length, managed ? 0 : 1)
            if (managed) assert.equal(operationContext.transaction, transaction)
          }
          if (managed) {
            await assert.rejects(fixture.api.transaction(check), error => {
              assertWriteFailure(error, { outcome: 'rolledBack' })
              assert.equal(error.cause.cause.name, 'DataCloneError')
              return true
            })
          } else await check()
          assert.equal(operationContext.transactionOutcome, 'rolledBack')
          assert.equal(events.filter(stage => stage === 'post:afterRollback:enter').length, 1)
        } finally {
          enabled = false
        }
        assert.equal(await fixture.count('items'), 1)
      })

      for (const operation of operations.filter(operation => operation.method !== 'delete')) {
        writeIt(operation, `${operation.name} clears the previous resource ID when reusing context (${format}, ${managed ? 'managed' : 'owned'})`, async () => {
          const context = { auth }
          await fixture.api.resources.items.get({ id: current.id, format }, context)
          assert.equal(String(context.id), current.id)
          try {
            const check = async transaction => {
              const result = await invoke(operation, format, 'full', transaction, context)
              // PUT and PATCH have the id once the request is validated: a PUT that creates asks for the create permission then.
              const assignedAt = operation.method === 'post' ? 'post:afterDataCallPost' : operation.method === 'put' && operation.creates ? 'put:checkPermissionsPostRequest' : `${operation.method}:beforeSchemaValidate`
              const assigned = snapshots.findIndex(entry => entry.stage === assignedAt)
              assert(assigned > 0)
              for (const entry of snapshots.slice(0, assigned)) assert.equal(entry.id, undefined, entry.stage)
              const id = (format === 'plain' ? result : result.data).id
              if (operation.creates) assert.notEqual(id, current.id)
              else assert.equal(id, current.id)
              for (const entry of snapshots.slice(assigned)) assert.equal(String(entry.id), id, entry.stage)
              assert.equal(context.transaction.isCompleted(), !managed)
              if (managed) assert.equal(context.transaction, transaction)
            }
            if (managed) await fixture.api.transaction(check)
            else await check()
            assert.equal(context.transactionOutcome, 'committed')
            assert.equal(events.filter(stage => stage === `${operation.method}:afterCommit:enter`).length, 1)
          } finally {
            enabled = false
          }
          assert.equal(await fixture.count('items'), operation.creates ? 2 : 1)
        })
      }
    }
  }

  for (const operation of operations) {
    for (const format of ['jsonapi', 'plain']) {
      if (operation.method !== 'delete') {
        writeIt(operation, `${operation.name} detaches its minimal ${format} identifier before afterCommit`, async () => {
          const result = await invoke(operation, format, 'minimal', undefined, { auth, mutateCommittedResponse: true })
          const id = String(operationContext.id)
          assert.deepEqual(result, format === 'plain' ? { type: 'items', id } : { data: { type: 'items', id } })
          const mutated = format === 'plain' ? operationContext.responseRecord : operationContext.responseRecord.data
          assert.equal(mutated.id, 'Changed after commit')
          assert.equal(operationContext.transactionCommitted, true)
        })
      }
      for (const managed of [false, true]) {
        for (const returning of operation.method === 'delete' ? ['none'] : ['none', 'minimal', 'full']) {
          writeIt(operation, `${operation.name} ${format}/${returning} awaits its exact trace with ${managed ? 'managed' : 'owned'} transaction`, async () => {
            try {
              const check = async transaction => {
                const result = await invoke(operation, format, returning, transaction)
                const expected = writeStages(operation.method, returning, managed, operation.creates)
                assert.deepEqual(events, expected.flatMap(stage => [`${stage}:enter`, `${stage}:exit`]))
                assert.equal(operationContext.transaction.isCompleted(), !managed)
                assert.equal(operationContext.transactionCommitted, !managed)
                if (managed) assert.equal(operationContext.transaction, transaction)
                for (const entry of snapshots) {
                  assert.equal(entry.transaction, operationContext.transaction, entry.stage)
                  assert.equal(entry.completed, entry.stage.endsWith(':afterCommit'), entry.stage)
                  assert.equal(entry.auth, auth, entry.stage)
                }
                const id = operation.generated ? String(operationContext.id) : operation.creates ? '99' : current.id
                if (operation.generated) {
                  assert.notEqual(operationContext.id, undefined)
                  assert.notEqual(id, current.id)
                  const assigned = snapshots.findIndex(entry => entry.stage === 'post:afterDataCallPost')
                  assert(assigned > 0)
                  for (const entry of snapshots.slice(0, assigned)) {
                    assert.equal(entry.id, undefined, entry.stage)
                    assert.equal(entry.inputId, undefined, entry.stage)
                  }
                  for (const entry of snapshots.slice(assigned)) assert.equal(String(entry.id), id, entry.stage)
                }
                const finished = snapshots.find(entry => entry.stage === `${operation.method}:finish`)
                assert.equal(String(finished.id), id)
                assert.equal(finished.context.method, operation.method)
                if (operation.method !== 'delete') {
                  assert.equal(setterContext.method, operation.method)
                  assert.equal(setterContext.scopeName, 'items')
                  assert.equal(setterContext.auth, auth)
                  assert.equal(setterContext.originalValue, 'Changed')
                  assert.equal(setterContext.originalAttributes.name, 'Changed')
                  assert.equal(finished.minimalName, 'CHANGED')
                  assert.equal(snapshots.find(entry => entry.stage === `${operation.method}:afterDataCall`).inputName, 'CHANGED')
                  const before = snapshots.find(entry => entry.stage === `${operation.method}:beforeDataCall`)
                  assert.equal(before.inputName, 'Changed')
                  if (!operation.creates) assert.equal(before.minimalName, 'ORIGINAL')
                  if (operation.method === 'put') assert.equal(finished.context.isCreate, operation.creates)
                } else assert.equal(finished.minimalName, 'ORIGINAL')
                if (returning === 'none') assert.equal(result, undefined)
                else if (returning === 'minimal') assert.deepEqual(result, format === 'plain' ? { type: 'items', id } : { data: { type: 'items', id } })
                else {
                  const record = format === 'plain' ? result : result.data
                  assert.equal(record.id, id)
                  assert.equal(format === 'plain' ? record.name : record.attributes.name, 'CHANGED')
                  const read = snapshots.find(entry => entry.stage === 'get:finish')
                  assert.notEqual(read.context, operationContext)
                  assert.equal(read.context.method, 'get')
                  assert.deepEqual(finished.response, result)
                }
              }
              if (managed) await fixture.api.transaction(check)
              else await check()
              assert.deepEqual(events, writeStages(operation.method, returning, false, operation.creates).flatMap(stage => [`${stage}:enter`, `${stage}:exit`]))
              assert.equal(operationContext.transactionOutcome, 'committed')
            } finally {
              enabled = false
            }
            assert.equal(await fixture.count('items'), operation.creates ? 2 : operation.method === 'delete' ? 0 : 1)
          })
        }
      }
    }

    for (const managed of [false, true]) {
      for (const stage of writeStages(operation.method, 'full', managed, operation.creates)) {
        writeIt(operation, `${operation.name} ${managed ? 'managed' : 'owned'} failure at ${stage} stops later stages and preserves ownership`, async () => {
          failureStage = stage
          try {
            const check = async transaction => {
              await assert.rejects(invoke(operation, 'jsonapi', 'full', transaction), error => assertWriteFailure(error, { cause: injectedError, outcome: managed ? 'pending' : stage.endsWith(':afterCommit') ? 'committed' : 'rolledBack' }))
              const stages = writeStages(operation.method, 'full', managed, operation.creates)
              const beforeFailure = stages.slice(0, stages.indexOf(stage))
              const rolledBack = !managed && !stage.endsWith(':afterCommit')
              assert.deepEqual(events, [
                ...beforeFailure.flatMap(name => [`${name}:enter`, `${name}:exit`]), `${stage}:enter`,
                ...(rolledBack ? [`${operation.method}:afterRollback:enter`, `${operation.method}:afterRollback:exit`] : [])
              ])
              assert.equal(operationContext.transaction.isCompleted(), !managed)
              assert.equal(operationContext.transactionCommitted, stage.endsWith(':afterCommit'))
              if (managed) assert.equal(operationContext.transaction, transaction)
            }
            if (managed) {
              await assert.rejects(fixture.api.transaction(check), error => {
                assertWriteFailure(error, { outcome: 'rolledBack' })
                assert.equal(error.cause.cause, injectedError)
                return true
              })
            } else await check()
            assert.equal(operationContext.transaction.isCompleted(), true)
            assert.equal(operationContext.transactionOutcome, stage.endsWith(':afterCommit') ? 'committed' : 'rolledBack')
            if (!stage.endsWith(':afterCommit')) {
              assert.deepEqual(events.slice(-2), [`${operation.method}:afterRollback:enter`, `${operation.method}:afterRollback:exit`])
              assert.equal(events.filter(event => event === `${operation.method}:afterRollback:enter`).length, 1)
            }
          } finally {
            enabled = false
          }
          const committed = stage.endsWith(':afterCommit')
          assert.equal(await fixture.count('items'), committed ? operation.creates ? 2 : operation.method === 'delete' ? 0 : 1 : 1)
          if (!(committed && operation.method === 'delete')) {
            const stored = await fixture.api.resources.items.get({ id: committed && operation.creates ? operationContext.id : current.id, format: 'plain' })
            assert.equal(stored.name, committed ? 'CHANGED' : 'ORIGINAL')
          }
        })
      }
    }
  }
})

describe(`Composed many-row lifecycle (${storageMode.mode})`, () => {
  let fixture, enabled, failureStage, records
  const events = []
  const primary = new RestApiValidationError('Roll back many-row work')
  const batchStages = {
    postMany: ['beforeProcessingPostMany', 'beforeDataCallPostMany', 'afterDataCallPostMany'],
    patchMany: ['beforeProcessingPatchMany', 'beforeDataCallPatchMany', 'afterDataCallPatchMany'],
    deleteMany: ['beforeDataCallDeleteMany', 'afterDataCallDeleteMany']
  }
  const input = method => method === 'postMany'
    ? { document: { data: [10, 11].map(id => ({ type: 'items', id: String(id), attributes: { name: `Changed ${id}` } })) } }
    : method === 'patchMany'
      ? { data: records.map(({ id }, index) => ({ id, name: `Changed ${index}` })) }
      : { ids: records.map(({ id }) => id) }
  const storedNames = async () => (await fixture.api.resources.items.query({ format: 'plain' })).data.map(row => row.name).sort()
  const changedNames = {
    postMany: ['Changed 10', 'Changed 11', 'Original 0', 'Original 1'],
    patchMany: ['Changed 0', 'Changed 1'],
    deleteMany: []
  }

  before(async () => {
    fixture = await createConformanceFixture({ createApi: createIdConformanceApi })
    const names = [...new Set(Object.values(batchStages).flat()), 'afterCommit', 'afterRollback']
    await fixture.api.customize({
      hooks: Object.fromEntries(names.map(name => [name, {
        functionName: `many-row-trace-${name}`,
        handler: async ({ context }) => {
          if (!enabled || !batchStages[context.method]) return
          events.push([name, context.transaction.isCompleted()])
          await setImmediate()
          if (name === failureStage) throw primary
        }
      }]))
    })
  })
  beforeEach(async () => {
    enabled = false
    failureStage = undefined
    events.length = 0
    await fixture.reset()
    records = []
    for (const index of [0, 1]) records.push(await fixture.seed('items', { name: `Original ${index}` }))
  })
  after(async () => { await fixture?.close() })

  for (const method of Object.keys(batchStages)) {
    for (const mode of ['owned', 'managed commit', 'managed rollback']) {
      it(`${method} runs each batch stage once and its ${mode} completion once`, async () => {
        enabled = true
        const rollback = mode === 'managed rollback'
        const invoke = async transaction => {
          await fixture.api.resources.items[method]({ ...input(method), transaction })
          if (transaction) assert.equal(transaction.isCompleted(), false)
          if (rollback) throw primary
        }
        if (rollback) await assert.rejects(fixture.api.transaction(invoke), error => assertWriteFailure(error, { cause: primary, outcome: 'rolledBack' }))
        else if (mode === 'managed commit') await fixture.api.transaction(invoke)
        else await invoke()
        assert.deepEqual(events, [
          ...batchStages[method].map(name => [name, false]),
          [rollback ? 'afterRollback' : 'afterCommit', true]
        ])
        assert.deepEqual(await storedNames(), rollback ? ['Original 0', 'Original 1'] : changedNames[method])
      })
    }
    for (const stage of [...batchStages[method], 'afterCommit']) {
      it(`${method} stops at a failing ${stage} hook`, async () => {
        enabled = true
        failureStage = stage
        const committed = stage === 'afterCommit'
        await assert.rejects(
          fixture.api.resources.items[method](input(method)),
          error => assertWriteFailure(error, { cause: primary, outcome: committed ? 'committed' : 'rolledBack' })
        )
        const reached = committed ? batchStages[method] : batchStages[method].slice(0, batchStages[method].indexOf(stage) + 1)
        assert.deepEqual(events, [
          ...reached.map(name => [name, false]),
          committed ? ['afterCommit', true] : ['afterRollback', true]
        ])
        assert.deepEqual(await storedNames(), committed ? changedNames[method] : ['Original 0', 'Original 1'])
      })
    }
  }
})

// A caller refused at the method level learns nothing the input or the stored
// data would answer, and the write leaves nothing behind.
describe(`Single-record writes decide permission before the input (${storageMode.mode})`, () => {
  let fixture, current
  const calls = []
  const statements = []
  const record = query => { statements.push(query.sql) }
  const transactional = /^\s*(begin|start transaction|rollback|commit|savepoint|release savepoint|rollback to savepoint)\b/i
  const forbidden = message => error => assertWriteFailure(error, { type: RestApiResourceError, message, outcome: 'rolledBack' }) &&
    causesOf(error).every(reason => reason.details?.violations === undefined && reason.violations === undefined)

  before(async () => {
    fixture = await createConformanceFixture()
    await fixture.api.customize({
      hooks: {
        checkPermissions: {
          functionName: 'refuse-marked-writers',
          handler: ({ context }) => {
            const operation = context.originalContext
            if (!operation?.writer) return
            calls.push(`${context.method}/${context.stage}`)
            if (operation.writer === 'none' && ['post', 'put', 'patch', 'delete'].includes(context.method)) {
              throw new RestApiResourceError('Writes denied', { subtype: 'forbidden' })
            }
            if (operation.writer === 'update-only' && context.method === 'post') {
              throw new RestApiResourceError('Creates denied', { subtype: 'forbidden' })
            }
          }
        }
      }
    })
  })
  beforeEach(async () => {
    await fixture.reset()
    current = await fixture.seed('items', { name: 'Original' })
    calls.length = 0
    statements.length = 0
  })
  after(async () => { await fixture?.close() })

  // A malformed body naming a missing target: field errors and a target read are what a refusal must not reach.
  const malformed = id => ({
    document: {
      data: {
        type: 'items',
        ...(id === undefined ? {} : { id }),
        attributes: { name: 12345, bogus: true, score: 'many' },
        relationships: { group: { data: { type: 'groups', id: '999' } } }
      }
    }
  })
  const refusedInputs = () => [
    ['post', malformed()],
    ['post', { data: { name: 5, group: { id: '999' }, version: 'x' } }],
    ['put', { id: '99', ...malformed('99') }],
    ['put', { id: current.id, ...malformed(current.id) }],
    ['patch', { id: current.id, ...malformed(current.id) }],
    ['patch', { id: '99', ...malformed('99') }],
    ['patch', { id: current.id, document: { data: { type: 'groups', id: '7', attributes: {} } } }],
    ['delete', { id: '99' }],
    ['delete', { id: { not: 'an id' } }],
    ['delete', { id: current.id, expectedVersion: 'v1' }]
  ]

  it('refuses a caller without write permission before validating, reading or locking anything', async () => {
    const inputs = refusedInputs()
    const answers = []
    fixture.knex.on('query', record)
    try {
      for (const [method, params] of inputs) {
        statements.length = 0
        const answer = await fixture.api.resources.items[method](params, { writer: 'none' }).then(() => 'accepted', error => {
          const reason = causesOf(error).at(-1)
          return `${reason.constructor.name}: ${reason.message}${reason.details?.violations ? ' (violations)' : ''}`
        })
        // What a refused caller learned, and every statement it sent besides its transaction's.
        answers.push([method, answer, statements.filter(sql => !transactional.test(sql))])
      }
    } finally {
      fixture.knex.removeListener('query', record)
    }
    assert.deepEqual(answers, inputs.map(([method]) => [method, 'RestApiResourceError: Writes denied', []]))
    for (const [method, params] of inputs.slice(0, 2)) {
      await assert.rejects(fixture.api.resources.items[method](params, { writer: 'none' }), forbidden('Writes denied'))
    }
    assert.deepEqual([...new Set(calls)], ['post/request', 'put/request', 'patch/request', 'delete/request'])
    assert.equal(await fixture.count('items'), 1)
    assert.equal((await fixture.api.resources.items.get({ id: current.id, format: 'plain' })).name, 'Original')
  })

  it('needs the create permission for a PUT that creates, before the targets and the attributes', async () => {
    await assert.rejects(fixture.api.resources.items.put({ id: '99', ...malformed('99') }, { writer: 'update-only' }), forbidden('Creates denied'))
    await assert.rejects(fixture.api.resources.items.put({ id: '99', data: { name: 'Created' } }, { writer: 'update-only' }), forbidden('Creates denied'))
    assert.equal(await fixture.count('items'), 1)
    // A replacement needs no create permission.
    const replaced = await fixture.api.resources.items.put({ id: current.id, data: { name: 'Replaced', active: true, score: 0 }, format: 'plain' }, { writer: 'update-only' })
    assert.equal(replaced.name, 'Replaced')
    calls.length = 0
    await fixture.api.resources.items.put({ id: '98', data: { name: 'Created' }, returning: 'none' }, { writer: 'all' })
    assert.deepEqual(calls, ['put/request', 'post/request', 'put/record', 'post/record'])
  })

  it('still answers validation and existence to a caller the method-level check permits', async () => {
    await assert.rejects(fixture.api.resources.items.post({ data: { name: 12345, bogus: true } }, { writer: 'all' }), error => refusalOf(error, RestApiValidationError) !== undefined)
    await assert.rejects(fixture.api.resources.items.delete({ id: '99' }, { writer: 'all' }), error => refusalOf(error, RestApiResourceError)?.subtype === 'not_found')
    assert.deepEqual([...new Set(calls)], ['post/request', 'delete/request'])
  })
})
