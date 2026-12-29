import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import knexLib from 'knex'
import {
  cleanTables,
  countRecords,
  createJsonApiDocument,
  createRelationship,
  resourceIdentifier,
  validateJsonApiStructure,
  refusalOf
} from './helpers/test-utils.js'
import { createLatePolicyPluginApi, createRowPolicyApi, createRowPolicyPivotApi } from './fixtures/api-configs.js'
import { createStorageAdapterUtilities } from '../plugins/core/lib/querying/storage-adapter-utils.js'

import { createTestDatabase } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { RestApiResourceError } from '../lib/rest-api-errors.js'

let database, knex

let api
const policyEvents = []

const adminContext = (workspaceId = 'workspace-a') => ({
  visibility: { all: true },
  scopeValues: { workspaceId }
})
const groupContext = (...groups) => ({
  visibility: { groups },
  scopeValues: { workspaceId: 'workspace-a' }
})

const postProject = async (name, accessGroup, context = adminContext()) => {
  return api.resources.policy_projects.post({
    document: createJsonApiDocument('policy_projects', {
      name,
      access_group: accessGroup
    }),
    format: 'jsonapi'
  }, context)
}

const postTask = async ({ title, accessGroup, projectId, context = adminContext() }) => {
  const relationships = projectId === undefined
    ? {}
    : {
        project: createRelationship(resourceIdentifier('policy_projects', projectId))
      }

  return api.resources.policy_tasks.post({
    document: createJsonApiDocument('policy_tasks', {
      title,
      access_group: accessGroup
    }, relationships),
    format: 'jsonapi'
  }, context)
}

describe('RowPolicy Plugin', () => {
  it('keeps active query translation stable after the hook context is restored', () => {
    const queryStorageAdapter = {
      translateColumn: (field) => field === 'id' ? 'record_id' : field
    }
    const ambientStorageAdapter = {
      translateColumn: (field) => field === 'id' ? 'wrong_id' : field
    }
    const context = {
      knexQuery: {
        scopeName: 'organisationUnits',
        tableName: 'organisation_units',
        storageAdapter: queryStorageAdapter
      },
      storageAdapter: ambientStorageAdapter
    }
    const utilities = createStorageAdapterUtilities({ context })

    delete context.knexQuery
    delete context.storageAdapter

    assert.equal(
      utilities.translateColumn('organisationUnits', 'id'),
      'organisation_units.record_id'
    )
    assert.equal(
      utilities.translateColumn('organisationUnits', 'id', 'visible_units'),
      'visible_units.record_id'
    )
    assert.equal(utilities.defaultAliasForScope('users'), 'users')
    assert.equal(Object.hasOwn(context, 'knexQuery'), false)
    assert.equal(Object.hasOwn(context, 'storageAdapter'), false)
  })

  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    api = await createRowPolicyApi(knex, {
      onPolicy: (event) => policyEvents.push(event)
    })
  })

  after(async () => {
    try { await database?.close() } finally { storageMode.clearRegistry(knex) }
  })

  beforeEach(async () => {
    policyEvents.length = 0
    await cleanTables(knex, [
      'row_policy_project_tasks',
      'row_policy_projects',
      'row_policy_tasks',
      'row_policy_broken'
    ])
  })

  it('applies deferred grouped visibility before offset pagination and counts the same dataset', async () => {
    await postProject('Allowed 1', 'group-a')
    await postProject('Hidden 1', 'group-b')
    await postProject('Allowed 2', 'group-a')
    await postProject('Hidden 2', 'group-b')
    await postProject('Allowed 3', 'group-a')

    policyEvents.length = 0
    const firstPage = await api.resources.policy_projects.query({
      queryParams: {
        sort: ['id'],
        page: { number: 1, size: 2 }
      },
      format: 'jsonapi'
    }, groupContext('group-a'))

    validateJsonApiStructure(firstPage, true)
    assert.deepEqual(
      firstPage.data.map((record) => record.attributes.name),
      ['Allowed 1', 'Allowed 2']
    )
    assert.equal(firstPage.meta.pagination.total, 3)
    assert.equal(firstPage.meta.pagination.pageCount, 2)
    assert(policyEvents.some((event) => event.queryPurpose === 'collection'))

    const secondPage = await api.resources.policy_projects.query({
      queryParams: {
        sort: ['id'],
        page: { number: 2, size: 2 }
      },
      format: 'jsonapi'
    }, groupContext('group-a'))

    assert.deepEqual(
      secondPage.data.map((record) => record.attributes.name),
      ['Allowed 3']
    )
  })

  it('combines row policy visibility with the resource autofilter for rows and pagination totals', async () => {
    await postProject('Visible', 'group-a')
    await postProject('Wrong group', 'group-b')
    await postProject('Wrong workspace', 'group-a', adminContext('workspace-b'))

    const result = await api.resources.policy_projects.query({
      queryParams: { sort: ['id'], page: { number: 1, size: 1 } },
      format: 'jsonapi'
    }, groupContext('group-a'))

    assert.deepEqual(
      result.data.map((record) => record.attributes.name),
      ['Visible']
    )
    assert.equal(result.meta.pagination.total, 1)
    assert.equal(result.meta.pagination.pageCount, 1)
  })

  it('keeps cursor pagination inside the visible dataset', async () => {
    await postProject('Allowed 1', 'group-a')
    await postProject('Hidden 1', 'group-b')
    await postProject('Allowed 2', 'group-a')
    await postProject('Hidden 2', 'group-b')
    await postProject('Allowed 3', 'group-a')

    const firstPage = await api.resources.policy_projects.query({
      queryParams: {
        sort: ['name'],
        page: { size: 2 }
      },
      format: 'jsonapi'
    }, groupContext('group-a'))

    assert.deepEqual(
      firstPage.data.map((record) => record.attributes.name),
      ['Allowed 1', 'Allowed 2']
    )
    assert.equal(firstPage.meta.pagination.hasMore, true)
    assert(firstPage.meta.pagination.cursor.next)

    const secondPage = await api.resources.policy_projects.query({
      queryParams: {
        sort: ['name'],
        page: {
          size: 2,
          after: firstPage.meta.pagination.cursor.next
        }
      },
      format: 'jsonapi'
    }, groupContext('group-a'))

    assert.deepEqual(
      secondPage.data.map((record) => record.attributes.name),
      ['Allowed 3']
    )
    assert.equal(secondPage.meta.pagination.hasMore, false)
  })

  it('uses the policy for single-record and write preflight lookups', async () => {
    const allowed = await postProject('Allowed', 'group-a')
    const hidden = await postProject('Hidden', 'group-b')

    const visibleRecord = await api.resources.policy_projects.get({
      id: allowed.data.id,
      format: 'jsonapi'
    }, groupContext('group-a'))
    assert.equal(visibleRecord.data.attributes.name, 'Allowed')

    await assert.rejects(
      api.resources.policy_projects.get({
        id: hidden.data.id,
        format: 'jsonapi'
      }, groupContext('group-a')),
      (error) => error.code === 'REST_API_RESOURCE'
    )

    await assert.rejects(
      api.resources.policy_projects.patch({
        id: hidden.data.id,
        document: {
          data: {
            type: 'policy_projects',
            id: hidden.data.id,
            attributes: { name: 'Changed' }
          }
        },
        format: 'jsonapi'
      }, groupContext('group-a')),
      (error) => error.code === 'REST_API_RESOURCE'
    )

    await assert.rejects(
      api.resources.policy_projects.delete({
        id: hidden.data.id,
        format: 'jsonapi'
      }, groupContext('group-a')),
      (error) => error.code === 'REST_API_RESOURCE'
    )

    const stillPresent = await api.resources.policy_projects.get({
      id: hidden.data.id,
      format: 'jsonapi'
    }, adminContext())
    assert.equal(stillPresent.data.attributes.name, 'Hidden')
  })

  it('filters included children and relationship identifiers', async () => {
    const project = await postProject('Visible project', 'group-a')
    const visibleTask = await postTask({
      title: 'Visible task',
      accessGroup: 'group-a',
      projectId: project.data.id
    })
    await postTask({
      title: 'Hidden task',
      accessGroup: 'group-b',
      projectId: project.data.id
    })

    policyEvents.length = 0
    const result = await api.resources.policy_projects.get({
      id: project.data.id,
      queryParams: { include: ['tasks'] },
      format: 'jsonapi'
    }, groupContext('group-a'))

    assert.deepEqual(result.data.relationships.tasks.data, [
      resourceIdentifier('policy_tasks', visibleTask.data.id)
    ])
    assert.deepEqual(
      result.included.map((record) => record.attributes.title),
      ['Visible task']
    )
    assert(policyEvents.some((event) => event.queryPurpose === 'relationship-identifiers'))
    assert(policyEvents.some((event) => event.queryPurpose === 'include'))

    policyEvents.length = 0
    const relationship = await api.resources.policy_projects.getRelationship({
      id: project.data.id,
      relationshipName: 'tasks',
      format: 'jsonapi'
    }, groupContext('group-a'))

    assert.deepEqual(relationship.data, [
      resourceIdentifier('policy_tasks', visibleTask.data.id)
    ])
    assert(policyEvents.some((event) => event.queryPurpose === 'single'))
  })

  it('filters a belongs-to include through the target resource policy', async () => {
    const hiddenProject = await postProject('Hidden project', 'group-b')
    await postTask({
      title: 'Visible task',
      accessGroup: 'group-a',
      projectId: hiddenProject.data.id
    })

    const result = await api.resources.policy_tasks.query({
      queryParams: { include: ['project'], sort: ['id'] },
      format: 'jsonapi'
    }, groupContext('group-a'))

    assert.equal(result.data.length, 1)
    assert.equal(result.included?.length || 0, 0)
  })

  it('uses target row policies during relationship validation', async () => {
    const hiddenProject = await postProject('Hidden project', 'group-b')

    await assert.rejects(
      postTask({
        title: 'Cross-policy task',
        accessGroup: 'group-a',
        projectId: hiddenProject.data.id,
        context: groupContext('group-a')
      }),
      (error) => {
        // The target's row policy hides group B's project, so it reads as missing
        const refusal = refusalOf(error, RestApiResourceError)
        assert.deepEqual({ code: refusal?.code, subtype: refusal?.subtype, message: refusal?.message },
          { code: 'REST_API_RESOURCE', subtype: 'not_found', message: `Cannot create relationship to non-existent policy_projects with id ${hiddenProject.data.id}` })
        return true
      }
    )
    assert.equal(await countRecords(knex, 'row_policy_tasks'), 0, 'The refused task is not stored')

    assert(policyEvents.some((event) => event.queryPurpose === 'relationship-validation'))
  })

  it('uses target row policies when adding many-to-many relationships', async () => {
    const project = await postProject('Visible project', 'group-a')
    const visibleTask = await postTask({ title: 'Visible task', accessGroup: 'group-a' })
    const hiddenTask = await postTask({ title: 'Hidden task', accessGroup: 'group-b' })

    await api.resources.policy_projects.postRelationship({
      id: project.data.id,
      relationshipName: 'shared_tasks',
      relationshipData: [resourceIdentifier('policy_tasks', visibleTask.data.id)],
      format: 'jsonapi'
    }, groupContext('group-a'))

    await assert.rejects(
      api.resources.policy_projects.postRelationship({
        id: project.data.id,
        relationshipName: 'shared_tasks',
        relationshipData: [resourceIdentifier('policy_tasks', hiddenTask.data.id)],
        format: 'jsonapi'
      }, groupContext('group-a')),
      (error) => error.code === 'REST_API_RESOURCE'
    )

    assert.equal(await countRecords(knex, 'row_policy_project_tasks'), 1)
  })

  it('preserves caller visibility while replacing many-to-many membership', async () => {
    const parent = await postProject('Visible parent', 'group-a')
    const task = await postTask({ title: 'Visible task', accessGroup: 'group-a' })
    await api.resources.policy_projects.patchRelationship({
      id: parent.data.id,
      relationshipName: 'shared_tasks',
      relationshipData: [resourceIdentifier('policy_tasks', task.data.id)]
    }, groupContext('group-a'))
    const result = await api.resources.policy_projects.getRelationship({ id: parent.data.id, relationshipName: 'shared_tasks' }, groupContext('group-a'))
    assert.deepEqual(result.data, [resourceIdentifier('policy_tasks', task.data.id)])
    const related = await api.resources.policy_projects.getRelated({ id: parent.data.id, relationshipName: 'shared_tasks' }, groupContext('group-a'))
    assert.deepEqual(related.data.map(record => ({ type: record.type, id: record.id })), result.data)
    const included = await api.resources.policy_projects.get({ id: parent.data.id, queryParams: { include: ['shared_tasks'] } }, groupContext('group-a'))
    assert.deepEqual(included.included.map(record => ({ type: record.type, id: record.id })), result.data)
  })

  it('rejects partial replacement of a relationship containing hidden children', async () => {
    const parent = await postProject('Visible parent', 'group-a')
    const visible = await postTask({ title: 'Visible child', accessGroup: 'group-a', projectId: parent.data.id })
    const hidden = await postTask({ title: 'Hidden child', accessGroup: 'group-b', projectId: parent.data.id })
    await assert.rejects(api.resources.policy_projects.patchRelationship({
      id: parent.data.id, relationshipName: 'tasks', relationshipData: []
    }, groupContext('group-a')), error => {
      assert.equal(error.code, 'REST_API_RESOURCE')
      assert.equal(error.subtype, 'forbidden')
      assert.equal(error.message.includes(`policy_tasks/${hidden.data.id}`), false)
      // What to do instead, still naming no hidden id.
      assert.equal(error.message, "Cannot replace relationship 'tasks': it has members you cannot access; add or remove the members you can see with POST or DELETE on the relationship instead")
      assert.equal(error.details.resourceId, undefined)
      assert.equal(error.cause.code, 'REST_API_RESOURCE')
      return true
    })
    const result = await api.resources.policy_projects.getRelationship({ id: parent.data.id, relationshipName: 'tasks' }, adminContext())
    assert.deepEqual(result.data.map(record => record.id).sort(), [visible.data.id, hidden.data.id].sort())
  })

  it('applies child visibility when adding and removing hasMany linkage', async () => {
    const parent = await postProject('Visible parent', 'group-a')
    const visible = await postTask({ title: 'Visible child', accessGroup: 'group-a' })
    const hidden = await postTask({ title: 'Hidden child', accessGroup: 'group-b', projectId: parent.data.id })
    await api.resources.policy_projects.postRelationship({
      id: parent.data.id, relationshipName: 'tasks', relationshipData: [resourceIdentifier('policy_tasks', visible.data.id)]
    }, groupContext('group-a'))
    await assert.rejects(api.resources.policy_projects.deleteRelationship({
      id: parent.data.id, relationshipName: 'tasks', relationshipData: [resourceIdentifier('policy_tasks', visible.data.id), resourceIdentifier('policy_tasks', hidden.data.id)]
    }, groupContext('group-a')), { code: 'REST_API_RESOURCE', subtype: 'not_found' })
    const result = await api.resources.policy_projects.getRelationship({ id: parent.data.id, relationshipName: 'tasks' }, adminContext())
    assert.deepEqual(result.data.map(record => record.id).sort(), [visible.data.id, hidden.data.id].sort())
  })

  it('does not expose relationship routes for a hidden parent', async () => {
    const hiddenProject = await postProject('Hidden project', 'group-b')

    await assert.rejects(
      api.resources.policy_projects.getRelated({
        id: hiddenProject.data.id,
        relationshipName: 'tasks',
        queryParams: {},
        format: 'jsonapi'
      }, groupContext('group-a')),
      (error) => error.code === 'REST_API_RESOURCE'
    )

    await assert.rejects(
      api.resources.policy_projects.getRelationship({
        id: hiddenProject.data.id,
        relationshipName: 'tasks',
        format: 'jsonapi'
      }, groupContext('group-a')),
      (error) => error.code === 'REST_API_RESOURCE'
    )

    await assert.rejects(
      api.resources.policy_projects.patchRelationship({
        id: hiddenProject.data.id,
        relationshipName: 'tasks',
        relationshipData: [],
        format: 'jsonapi'
      }, groupContext('group-a')),
      (error) => error.code === 'REST_API_RESOURCE'
    )

    assert(policyEvents.some((event) => event.queryPurpose === 'relationship-parent'))
  })

  it('answers not found to relationship additions and removals on a hidden parent, changing nothing', async () => {
    const hiddenProject = await postProject('Hidden project', 'group-b')
    const visibleTask = await postTask({ title: 'Visible task', accessGroup: 'group-a' })
    const linkedTask = await postTask({ title: 'Linked task', accessGroup: 'group-a', projectId: hiddenProject.data.id })
    await api.resources.policy_projects.postRelationship({
      id: hiddenProject.data.id, relationshipName: 'shared_tasks', relationshipData: [resourceIdentifier('policy_tasks', linkedTask.data.id)]
    }, adminContext())
    const notFound = { code: 'REST_API_RESOURCE', subtype: 'not_found' }
    const linkage = async relationshipName => (await api.resources.policy_projects.getRelationship({
      id: hiddenProject.data.id, relationshipName
    }, adminContext())).data.map(record => record.id)

    for (const relationshipName of ['shared_tasks', 'tasks']) {
      await assert.rejects(api.resources.policy_projects.postRelationship({
        id: hiddenProject.data.id, relationshipName, relationshipData: [resourceIdentifier('policy_tasks', visibleTask.data.id)]
      }, groupContext('group-a')), notFound, `postRelationship ${relationshipName}`)
      await assert.rejects(api.resources.policy_projects.deleteRelationship({
        id: hiddenProject.data.id, relationshipName, relationshipData: [resourceIdentifier('policy_tasks', linkedTask.data.id)]
      }, groupContext('group-a')), notFound, `deleteRelationship ${relationshipName}`)
      assert.deepEqual(await linkage(relationshipName), [linkedTask.data.id], relationshipName)
    }
  })

  it('answers not found to a relationship replacement on a hidden parent before reading or locking its targets', async () => {
    const hiddenProject = await postProject('Hidden project', 'group-b')
    const visibleTask = await postTask({ title: 'Visible task', accessGroup: 'group-a' })
    const answers = {}
    for (const relationshipName of ['shared_tasks', 'tasks']) {
      policyEvents.length = 0
      const refusal = await api.resources.policy_projects.patchRelationship({
        id: hiddenProject.data.id, relationshipName, relationshipData: [resourceIdentifier('policy_tasks', visibleTask.data.id)]
      }, groupContext('group-a')).then(() => null, error => error)
      answers[relationshipName] = {
        subtype: refusalOf(refusal, RestApiResourceError)?.subtype,
        targetReads: policyEvents.filter(event => event.scopeName === 'policy_tasks').length
      }
    }
    assert.deepEqual(answers, { shared_tasks: { subtype: 'not_found', targetReads: 0 }, tasks: { subtype: 'not_found', targetReads: 0 } })
    const linkage = await api.resources.policy_projects.getRelationship({ id: hiddenProject.data.id, relationshipName: 'shared_tasks' }, adminContext())
    assert.deepEqual(linkage.data, [])
  })

  it('filters related children before pagination and keeps target filters off the parent lookup', async () => {
    const project = await postProject('Visible project', 'group-a')
    const otherProject = await postProject('Other visible project', 'group-a')
    await postTask({ title: 'Other parent', accessGroup: 'group-a', projectId: otherProject.data.id })
    const otherWorkspace = await postProject('Other workspace', 'group-a', adminContext('workspace-b'))
    await postTask({ title: 'Other workspace task', accessGroup: 'group-a', projectId: otherWorkspace.data.id, context: adminContext('workspace-b') })
    await postTask({ title: 'Allowed 1', accessGroup: 'group-a', projectId: project.data.id })
    await postTask({ title: 'Hidden 1', accessGroup: 'group-b', projectId: project.data.id })
    await postTask({ title: 'Allowed 2', accessGroup: 'group-a', projectId: project.data.id })
    await postTask({ title: 'Hidden 2', accessGroup: 'group-b', projectId: project.data.id })
    await postTask({ title: 'Allowed 3', accessGroup: 'group-a', projectId: project.data.id })

    const firstPage = await api.resources.policy_projects.getRelated({
      id: project.data.id,
      relationshipName: 'tasks',
      queryParams: {
        sort: ['id'],
        page: { number: 1, size: 2 }
      },
      format: 'jsonapi'
    }, groupContext('group-a'))

    assert.deepEqual(
      firstPage.data.map((record) => record.attributes.title),
      ['Allowed 1', 'Allowed 2']
    )
    assert.equal(firstPage.meta.pagination.total, 3)
    assert.equal(new URL(firstPage.links.next, 'https://api.example.test').pathname, `/policy_projects/${project.data.id}/tasks`)

    const filtered = await api.resources.policy_projects.getRelated({
      id: project.data.id,
      relationshipName: 'tasks',
      queryParams: {
        filters: { title: 'Allowed 3' },
        page: { number: 1, size: 2 }
      },
      format: 'jsonapi'
    }, groupContext('group-a'))

    assert.deepEqual(
      filtered.data.map((record) => record.attributes.title),
      ['Allowed 3']
    )
    assert.equal(filtered.meta.pagination.total, 1)
  })

  it('denies all rows when a policy explicitly returns false', async () => {
    await postProject('Hidden without context', 'group-a')

    const result = await api.resources.policy_projects.query({
      queryParams: { page: { number: 1, size: 10 } },
      format: 'jsonapi'
    }, { scopeValues: { workspaceId: 'workspace-a' } })

    assert.deepEqual(result.data, [])
    assert.equal(result.meta.pagination.total, 0)
  })

  it('fails closed when a policy does not return an explicit decision', async () => {
    await assert.rejects(
      api.resources.policy_broken.query({ format: 'jsonapi' }),
      (error) => error.code === 'REST_API_ROW_POLICY_CONTRACT'
    )
  })

  it('exposes compiled policy configuration for inspection', () => {
    assert.deepEqual(api.rowPolicies.getConfig(), {
      policies: ['groupVisibility']
    })
    assert.deepEqual(api.rowPolicies.getScopeConfig('policy_projects'), {
      policy: 'groupVisibility',
      source: 'registry'
    })
    assert.deepEqual(api.rowPolicies.getScopeConfig('policy_broken'), {
      policy: '<inline>',
      source: 'inline'
    })
  })
})

describe('RowPolicy Plugin installed after resources', () => {
  const lateKnex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })

  after(async () => {
    await lateKnex.destroy()
  })

  it('leaves a resource added earlier without a row policy unrestricted', async () => {
    const lateApi = await createLatePolicyPluginApi(lateKnex, { plugin: 'row-policy', tableName: 'late_policy_plain' })
    const notes = lateApi.resources.late_notes
    assert.equal(lateApi.rowPolicies.getScopeConfig('late_notes'), null)
    const created = await notes.post({ document: createJsonApiDocument('late_notes', { title: 'Open', workspace_id: 'w1' }), format: 'jsonapi' })
    assert.equal((await notes.get({ id: created.data.id, format: 'jsonapi' })).data.attributes.title, 'Open')
    assert.deepEqual((await notes.query({ format: 'jsonapi' }, { workspace: 'w2' })).data.map(row => row.id), [created.data.id])
    await notes.postMany({ data: [{ title: 'Batch', workspace_id: 'w2' }], format: 'plain' })
    assert.equal((await notes.query({ format: 'jsonapi' }, { workspace: 'w1' })).data.length, 2)
  })

  it('refuses installation after a resource that declares rowPolicy', async () => {
    await assert.rejects(
      createLatePolicyPluginApi(lateKnex, { plugin: 'row-policy', declare: true, tableName: 'late_policy_declared' }),
      { message: /RowPolicyPlugin must be installed before resources that declare rowPolicy: late_notes/ }
    )
  })
})

describe('RowPolicy on the pivot of a many-to-many relationship', () => {
  const pivotKnex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
  let apis = 0
  const register = options => createRowPolicyPivotApi(pivotKnex, { name: `row-policy-pivot-${++apis}`, ...options })

  after(async () => {
    await pivotKnex.destroy()
  })

  it('is refused on canonical storage, whichever is registered first', { skip: !storageMode.isAnyApi() && 'canonical storage only' }, async () => {
    for (const pivotRowPolicy of ['workspace', () => true]) {
      for (const pivotFirst of [false, true]) {
        await assert.rejects(register({ pivotRowPolicy, pivotFirst }), error => {
          assert.equal(error.code, 'REST_API_ROW_POLICY_CONTRACT')
          assert.match(error.message, /Many-to-many relationship 'rp_(teams|members)' of 'rp_(teams|members)' goes through 'rp_team_members', which declares a row policy/)
          assert.match(error.message, /AnyAPI keeps links in its canonical link table, not as 'rp_team_members' rows, so that policy would not limit membership/)
          assert.match(error.message, /scope 'rp_(teams|members)' and 'rp_(teams|members)' instead, or use table storage/)
          return true
        }, `pivotFirst: ${pivotFirst}`)
      }
    }
  })

  it('registers on table storage, where membership reads apply it', { skip: storageMode.isAnyApi() && 'table storage only' }, async () => {
    for (const pivotFirst of [false, true]) {
      const pivotApi = await register({ pivotRowPolicy: 'workspace', pivotFirst })
      assert.equal(pivotApi.resources.rp_teams.vars.schemaInfo.schemaRelationships.rp_members.through, 'rp_team_members')
      assert.deepEqual(pivotApi.rowPolicies.getScopeConfig('rp_team_members'), { policy: 'workspace', source: 'registry' })
    }
  })

  it('registers a pivot without a row policy', async () => {
    for (const pivotRowPolicy of [undefined, false]) {
      const pivotApi = await register({ pivotRowPolicy })
      assert.equal(pivotApi.resources.rp_teams.vars.schemaInfo.schemaRelationships.rp_members.through, 'rp_team_members')
      assert.equal(pivotApi.rowPolicies.getScopeConfig('rp_team_members'), null)
    }
  })
})
