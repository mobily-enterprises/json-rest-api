import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { assertWriteFailure } from './test-utils.js'
import { RestApiValidationError } from '../../lib/rest-api-errors.js'
import { createConformanceFixture } from '../fixtures/conformance.js'
import { createIdConformanceApi } from '../fixtures/api-configs.js'
import { storageMode } from './storage-mode.js'

// A read's method-level permission check (stage 'request') comes before the one that sees the record.
const readStages = [
  'checkPermissionsRequest', 'checkPermissions', 'beforeData', 'beforeDataGet', 'checkDataPermissions',
  'checkDataPermissionsGet', 'enrichRecord', 'getter', 'enrichAttributes',
  'enrichRecordWithRelationships', 'finish', 'finishGet'
].map(name => `get:${name}`)

/**
 * A `checkPermissions` call's stage name: `checkPermissionsRequest` for the
 * method-level check, `checkPermissions` for the record check, with `Post` for
 * the create permission a PUT that creates asks for.
 */
export function permissionStage (permission, operation) {
  const asPost = permission.method === 'post' && operation.method === 'put' ? 'Post' : ''
  return `checkPermissions${asPost}${permission.stage === 'request' ? 'Request' : ''}`
}

/** The hooks a write runs, in order, as `method:hook`; `creates` marks a PUT that creates. */
export function writeStages (method, returning, managed, creates = false) {
  const suffix = method[0].toUpperCase() + method.slice(1)
  const createsByPut = method === 'put' && creates
  const names = method === 'delete'
    ? ['checkPermissionsRequest', 'checkPermissions', 'beforeDataCall', 'beforeDataCallDelete', 'afterDataCallDelete', 'afterDataCall']
    : [
        'checkPermissionsRequest', 'beforeProcessing', `beforeProcessing${suffix}`,
        ...(createsByPut ? ['checkPermissionsPostRequest'] : []),
        'beforeSchemaValidate', `beforeSchemaValidate${suffix}`,
        `afterSchemaValidate${suffix}`, 'afterSchemaValidate', 'checkPermissions',
        ...(createsByPut ? ['checkPermissionsPost'] : []),
        'beforeDataCall', `beforeDataCall${suffix}`, 'setter',
        `afterDataCall${suffix}`, 'afterDataCall'
      ]
  return [
    ...names.map(name => `${method}:${name}`),
    ...(method !== 'delete' && returning === 'full' ? readStages : []),
    `${method}:finish`, `${method}:finish${suffix}`,
    ...(managed ? [] : [`${method}:afterCommit`])
  ]
}

/**
 * The composed relationship lifecycle suite: `traces` checks each nested write's hooks under
 * every completion mode, `pivot failures` and `reverse failures` a failure at each hook. A file
 * runs each part, so the three run in parallel.
 */
export function describeRelationshipLifecycle (part) {
  describe(`Composed relationship lifecycle ${part} (${storageMode.mode})`, () => {
    let fixture, enabled, failureStage, failureOccurrence, failureVisits, transaction, group, otherGroup, item, otherItem
    const events = []
    const snapshots = []
    const primary = new RestApiValidationError('Reject relationship composition')
    const methods = ['postRelationship', 'patchRelationship', 'deleteRelationship']
    const patchStages = writeStages('patch', 'none', true).filter(stage => !stage.endsWith(':setter')).map(stage => stage.split(':')[1])
    const suffix = method => method[0].toUpperCase() + method.slice(1)
    const label = (scopeName, id, method, hook) => `${scopeName}/${id}/${method}/${hook}`
    const compose = (parent, method, children) => {
      const outer = hook => label(parent.type, parent.id, method, hook)
      const patch = (record, hooks = patchStages) => hooks.map(hook => label(record.type, hook.startsWith('beforeProcessing') || hook === 'checkPermissionsRequest' ? undefined : record.id, 'patch', hook))
      const stages = [outer('checkPermissions'), outer(`checkPermissions${suffix(method)}`)]
      const participants = [{ record: parent, method, start: 0 }]
      if (method === 'patchRelationship') {
        participants.push({ record: parent, method: 'patch', start: stages.length })
        stages.push(...patch(parent, patchStages.slice(0, -2)))
      } else stages.push(outer('beforeDataCall'), outer(`beforeDataCall${suffix(method)}`))
      for (const child of children) {
        participants.push({ record: child, method: 'patch', start: stages.length })
        stages.push(...patch(child))
      }
      if (method === 'patchRelationship') stages.push(...patch(parent, patchStages.slice(-2)))
      stages.push(outer('finish'), outer(`finish${suffix(method)}`))
      return { stages, participants }
    }
    const relations = [
      { scope: 'items', name: 'groups', many: true },
      { scope: 'groups', name: 'members', many: true },
      { scope: 'groups', name: 'items', many: true, reverse: true },
      { scope: 'groups', name: 'mentions', many: true, reverse: true },
      { scope: 'groups', name: 'firstItem', reverse: true },
      { scope: 'items', name: 'group' },
      { scope: 'items', name: 'subject' }
    ]
    before(async () => {
      fixture = await createConformanceFixture({
        createApi: createIdConformanceApi,
        apiOptions: { inverseMembership: true },
        tables: { memberships: 'conformance_memberships', items: 'conformance_items', groups: 'conformance_groups' }
      })
      const names = new Set([...patchStages.filter(name => name !== 'checkPermissionsRequest'), 'afterCommit', 'afterRollback', ...methods.flatMap(method => [
        `checkPermissions${suffix(method)}`, `beforeDataCall${suffix(method)}`, `finish${suffix(method)}`
      ])])
      await fixture.api.customize({
        hooks: Object.fromEntries([...names].map(name => [name, {
          functionName: `relationship-trace-${name}`,
          handler: async ({ context }) => {
            const operation = context.originalContext || context
            if (!enabled || ![...methods, 'patch'].includes(operation.method)) return
            const stage = label(operation.scopeName, operation.id, operation.method, context.originalContext ? permissionStage(context, operation) : name)
            events.push(`${stage}:enter`)
            snapshots.push({ stage, context: operation, transaction: operation.transaction, completed: operation.transaction.isCompleted() })
            await setImmediate()
            if (stage === failureStage && ++failureVisits === failureOccurrence) throw primary
            events.push(`${stage}:exit`)
          }
        }]))
      })
    })
    beforeEach(async () => {
      enabled = false
      failureStage = transaction = undefined
      failureOccurrence = 1
      failureVisits = 0
      events.length = snapshots.length = 0
      await fixture.reset()
      group = await fixture.seed('groups', { name: 'Group' })
      otherGroup = await fixture.seed('groups', { name: 'Other group' })
      item = await fixture.seed('items', { name: 'Item' })
      otherItem = await fixture.seed('items', { name: 'Other item' })
    })
    after(async () => { await fixture?.close() })

    if (part === 'traces') {
      for (const relation of relations) {
        for (const method of relation.many ? methods : ['patchRelationship']) {
          for (const clear of method === 'patchRelationship' ? [false, true] : [false]) {
            for (const mode of ['owned commit', 'owned rollback', 'managed commit', 'managed rollback']) {
              it(`${relation.scope}.${relation.name} ${method}${clear ? ' clear' : ''} traces nested writes under ${mode}`, async () => {
                const parent = relation.scope === 'items' ? item : group
                const oldTarget = relation.scope === 'items' ? group : item
                const newTarget = relation.scope === 'items' ? otherGroup : otherItem
                const idOf = ({ type, id }) => ({ type, id })
                const initial = relation.many ? [idOf(oldTarget)] : idOf(oldTarget)
                const resource = fixture.api.resources[relation.scope]
                await resource.patchRelationship({ id: parent.id, relationshipName: relation.name, relationshipData: initial })
                const managed = mode.startsWith('managed')
                const rollback = mode.endsWith('rollback')
                const target = method === 'deleteRelationship' ? oldTarget : newTarget
                const children = relation.reverse ? method === 'patchRelationship' ? clear ? [oldTarget] : [oldTarget, newTarget] : [target] : []
                const { stages, participants: enlisted } = compose(parent, method, children)
                if (rollback && !managed) failureStage = stages.at(-1)
                enabled = true
                const invoke = async supplied => {
                  transaction = supplied
                  await resource[method]({ id: parent.id, relationshipName: relation.name, relationshipData: clear ? relation.many ? [] : null : relation.many ? [idOf(target)] : idOf(target), transaction: supplied })
                  if (managed) {
                    assert.equal(supplied.isCompleted(), false)
                    assert.equal(snapshots.some(entry => /afterCommit|afterRollback/.test(entry.stage)), false)
                    if (rollback) throw primary
                  }
                }
                const work = managed ? fixture.api.transaction(invoke) : invoke()
                if (rollback) await assert.rejects(work, error => assertWriteFailure(error, { cause: primary, outcome: 'rolledBack' }))
                else await work
                const participants = enlisted.map(({ record, method }) => hook => label(record.type, record.id, method, hook))
                const expected = stages.flatMap(stage => stage === failureStage ? [`${stage}:enter`] : [`${stage}:enter`, `${stage}:exit`])
                for (const participant of rollback ? [...participants].reverse() : participants) {
                  const stage = participant(rollback ? 'afterRollback' : 'afterCommit')
                  expected.push(`${stage}:enter`, `${stage}:exit`)
                }
                assert.deepEqual(events, expected)
                assert.equal(new Set(snapshots.map(entry => entry.context)).size, participants.length)
                const transactions = [...new Set(snapshots.map(entry => entry.transaction))]
                assert.equal(transactions.length, 1)
                if (managed) assert.equal(transactions[0], transaction)
                for (const entry of snapshots) assert.equal(entry.completed, /afterCommit|afterRollback/.test(entry.stage))
                enabled = false
                const stored = (await resource.getRelationship({ id: parent.id, relationshipName: relation.name })).data
                const expectedData = rollback ? initial : clear ? relation.many ? [] : null : method === 'deleteRelationship' ? [] : relation.many ? method === 'postRelationship' ? [idOf(oldTarget), idOf(newTarget)] : [idOf(newTarget)] : idOf(newTarget)
                if (Array.isArray(stored)) assert.deepEqual(stored.sort((a, b) => a.id.localeCompare(b.id)), expectedData)
                else assert.deepEqual(stored, expectedData)
              })
            }
          }
        }
      }
    }

    for (const reverse of [false, true]) {
      if (part === `${reverse ? 'reverse' : 'pivot'} failures`) {
        for (const method of methods) {
          const sampleParent = { type: reverse ? 'groups' : 'items', id: 'parent' }
          const sampleOld = { type: reverse ? 'items' : 'groups', id: 'old' }
          const sampleNew = { ...sampleOld, id: 'new' }
          const sampleChildren = reverse ? method === 'patchRelationship' ? [sampleOld, sampleNew] : [method === 'deleteRelationship' ? sampleOld : sampleNew] : []
          const sample = compose(sampleParent, method, sampleChildren)
          const labels = [...sample.stages, ...sample.participants.map(({ record, method }) => label(record.type, record.id, method, 'afterCommit'))]
          for (const [failureIndex, failureLabel] of labels.entries()) {
            for (const managed of [false, true]) {
              it(`${reverse ? 'reverse' : 'pivot'} ${method} ${managed ? 'managed' : 'owned'} fails at ${failureLabel}`, async () => {
                const parent = reverse ? group : item
                const oldTarget = reverse ? item : group
                const newTarget = reverse ? otherItem : otherGroup
                const relationshipName = reverse ? 'items' : 'groups'
                const resource = fixture.api.resources[parent.type]
                const identifier = ({ type, id }) => ({ type, id })
                await resource.patchRelationship({ id: parent.id, relationshipName, relationshipData: [identifier(oldTarget)] })
                const target = method === 'deleteRelationship' ? oldTarget : newTarget
                const children = reverse ? method === 'patchRelationship' ? [oldTarget, newTarget] : [target] : []
                const { stages, participants } = compose(parent, method, children)
                const completion = ({ record, method }, hook) => label(record.type, record.id, method, hook)
                const completeTrace = [...stages, ...participants.map(participant => completion(participant, 'afterCommit'))]
                failureStage = completeTrace[failureIndex]
                failureOccurrence = completeTrace.slice(0, failureIndex + 1).filter(stage => stage === failureStage).length
                const committed = failureIndex >= stages.length
                enabled = true
                const invoke = async transaction => {
                  await resource[method]({ id: parent.id, relationshipName, relationshipData: [identifier(target)], transaction })
                  assert.equal(managed, true, 'Only a participant may return before its failing completion hook')
                  assert.equal(transaction.isCompleted(), false)
                }
                await assert.rejects(managed ? fixture.api.transaction(invoke) : invoke(), error => assertWriteFailure(error, { cause: primary, outcome: committed ? 'committed' : 'rolledBack' }))
                const expected = []
                const append = (stage, failed = false) => {
                  expected.push(`${stage}:enter`)
                  if (!failed) expected.push(`${stage}:exit`)
                }
                const reached = committed ? participants : participants.filter(participant => participant.start <= failureIndex)
                if (committed) completeTrace.forEach((stage, index) => append(stage, index === failureIndex))
                else {
                  stages.slice(0, failureIndex + 1).forEach((stage, index) => append(stage, index === failureIndex))
                  for (const participant of [...reached].reverse()) {
                    // A patch has no id through its request permission check and processing hooks.
                    const earlyPatch = participant.method === 'patch' && failureIndex < participant.start + 3
                    append(label(participant.record.type, earlyPatch ? undefined : participant.record.id, participant.method, 'afterRollback'))
                  }
                }
                assert.deepEqual(events, expected)
                assert.equal(new Set(snapshots.map(entry => entry.context)).size, reached.length)
                assert.equal(new Set(snapshots.map(entry => entry.transaction)).size, 1)
                for (const entry of snapshots) assert.equal(entry.completed, /afterCommit|afterRollback/.test(entry.stage))
                enabled = false
                const stored = (await resource.getRelationship({ id: parent.id, relationshipName })).data
                const expectedData = !committed ? [identifier(oldTarget)] : method === 'deleteRelationship' ? [] : method === 'postRelationship' ? [identifier(oldTarget), identifier(newTarget)] : [identifier(newTarget)]
                assert.deepEqual(stored.sort((a, b) => a.id.localeCompare(b.id)), expectedData)
              })
            }
          }
        }
      }
    }
  })
}
