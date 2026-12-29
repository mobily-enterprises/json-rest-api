import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import knexLib from 'knex'
import {
  validateJsonApiStructure,
  cleanTables,
  createJsonApiDocument,
  assertResourceAttributes,
  countRecords,
  createRelationship,
  resourceIdentifier,
  refusalOf,
  refusedAt
} from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { RestApiResourceError, RestApiValidationError } from '../lib/rest-api-errors.js'
import { createAutoFilterApi, createAutoFilterPivotApi, createLatePolicyPluginApi } from './fixtures/api-configs.js'

import { createTestDatabase } from './helpers/test-database.js'

let database, knex

let api

const scopedContext = (workspaceId, userId, projectId) => ({
  scopeValues: {
    workspaceId,
    userId,
    ...(projectId !== undefined ? { projectId } : {})
  }
})

const moveTaskOutOfScope = async ({ taskId, workspaceId, userId }) => {
  if (storageMode.isAnyApi()) {
    const descriptor = await api.anyapi.registry.getDescriptor(api.anyapi.tenantId, 'tasks')
    await knex('any_records')
      .where({
        id: Number(taskId),
        tenant_id: api.anyapi.tenantId,
        resource: 'tasks'
      })
      .update({
        [descriptor.fields.workspace_id.slot]: workspaceId,
        [descriptor.fields.user_id.slot]: userId
      })
    return
  }

  await knex('autofilter_tasks')
    .where({ id: Number(taskId) })
    .update({
      workspace_id: workspaceId,
      user_id: userId
    })
}

describe('AutoFilter Plugin', () => {
  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    api = await createAutoFilterApi(knex)
  })

  after(async () => {
    try { await database?.close() } finally { storageMode.clearRegistry(knex) }
  })

  beforeEach(async () => {
    await cleanTables(knex, [
      'autofilter_workspace_reports',
      'autofilter_user_notes',
      'autofilter_projects',
      'autofilter_tasks',
      'autofilter_optional_tasks',
      'autofilter_system_settings'
    ])
  })

  it('stamps workspace-scoped records and filters collections by workspace', async () => {
    const reportA = await api.resources.workspace_reports.post({
      document: createJsonApiDocument('workspace_reports', {
        title: 'Workspace A report'
      }),
      format: 'jsonapi'
    }, scopedContext('workspace-a', 101))

    await api.resources.workspace_reports.post({
      document: createJsonApiDocument('workspace_reports', {
        title: 'Workspace B report'
      }),
      format: 'jsonapi'
    }, scopedContext('workspace-b', 202))

    validateJsonApiStructure(reportA)
    assertResourceAttributes(reportA.data, {
      title: 'Workspace A report',
      workspace_id: 'workspace-a'
    })

    const queryA = await api.resources.workspace_reports.query({
      format: 'jsonapi'
    }, scopedContext('workspace-a', 999))

    validateJsonApiStructure(queryA, true)
    assert.equal(queryA.data.length, 1)
    assert.equal(queryA.data[0].attributes.title, 'Workspace A report')
    assert.equal(queryA.data[0].attributes.workspace_id, 'workspace-a')
  })

  it('stamps user-scoped records and filters collections by user', async () => {
    const noteA = await api.resources.user_notes.post({
      document: createJsonApiDocument('user_notes', {
        body: 'User 101 note'
      }),
      format: 'jsonapi'
    }, scopedContext('workspace-a', 101))

    await api.resources.user_notes.post({
      document: createJsonApiDocument('user_notes', {
        body: 'User 202 note'
      }),
      format: 'jsonapi'
    }, scopedContext('workspace-a', 202))

    validateJsonApiStructure(noteA)
    assertResourceAttributes(noteA.data, {
      body: 'User 101 note',
      user_id: 101
    })

    const queryA = await api.resources.user_notes.query({
      format: 'jsonapi'
    }, scopedContext('workspace-b', 101))

    validateJsonApiStructure(queryA, true)
    assert.equal(queryA.data.length, 1)
    assert.equal(queryA.data[0].attributes.body, 'User 101 note')
    assert.equal(queryA.data[0].attributes.user_id, 101)
  })

  it('applies composite workspace+user scoping', async () => {
    const ownProject = await api.resources.projects.post({
      document: createJsonApiDocument('projects', {
        name: 'Workspace A / User 101'
      }),
      format: 'jsonapi'
    }, scopedContext('workspace-a', 101))

    await api.resources.projects.post({
      document: createJsonApiDocument('projects', {
        name: 'Workspace A / User 202'
      }),
      format: 'jsonapi'
    }, scopedContext('workspace-a', 202))

    await api.resources.projects.post({
      document: createJsonApiDocument('projects', {
        name: 'Workspace B / User 101'
      }),
      format: 'jsonapi'
    }, scopedContext('workspace-b', 101))

    validateJsonApiStructure(ownProject)
    assertResourceAttributes(ownProject.data, {
      name: 'Workspace A / User 101',
      workspace_id: 'workspace-a',
      user_id: 101
    })

    const scopedQuery = await api.resources.projects.query({
      format: 'jsonapi'
    }, scopedContext('workspace-a', 101))

    validateJsonApiStructure(scopedQuery, true)
    assert.equal(scopedQuery.data.length, 1)
    assert.equal(scopedQuery.data[0].attributes.name, 'Workspace A / User 101')
  })

  it('treats public resources as unscoped', async () => {
    const created = await api.resources.system_settings.post({
      document: createJsonApiDocument('system_settings', {
        key: 'app.version',
        value: '1.0.0'
      }),
      format: 'jsonapi'
    })

    validateJsonApiStructure(created)

    const anonymousQuery = await api.resources.system_settings.query({
      format: 'jsonapi'
    })
    validateJsonApiStructure(anonymousQuery, true)
    assert.equal(anonymousQuery.data.length, 1)
    assert.equal(anonymousQuery.data[0].id, created.data.id)

    const scopedQuery = await api.resources.system_settings.query({
      format: 'jsonapi'
    }, scopedContext('workspace-a', 101))
    validateJsonApiStructure(scopedQuery, true)
    assert.equal(scopedQuery.data.length, 1)
    assert.deepEqual([scopedQuery.data[0].id, scopedQuery.data[0].attributes.key], [created.data.id, 'app.version'])
  })

  it('scopes single-record lookups so out-of-scope records are not found', async () => {
    const project = await api.resources.projects.post({
      document: createJsonApiDocument('projects', {
        name: 'Scoped Project'
      }),
      format: 'jsonapi'
    }, scopedContext('workspace-a', 101))

    await assert.rejects(
      async () => {
        await api.resources.projects.get({
          id: project.data.id,
          format: 'jsonapi'
        }, scopedContext('workspace-a', 202))
      },
      (error) => {
        const failure = refusalOf(error, RestApiResourceError)
        assert.ok(failure, `${error?.name}: ${error?.message}`)
        assert.equal(failure.subtype, 'not_found')
        assert.equal(failure.message, `projects '${project.data.id}' not found`)
        return true
      },
      'Out-of-scope records should behave as not found'
    )
  })

  it('stamps scoped fields on PUT and rejects inconsistent scoped updates', async () => {
    const project = await api.resources.projects.post({
      document: createJsonApiDocument('projects', {
        name: 'Original Project',
        description: 'Original Description'
      }),
      format: 'jsonapi'
    }, scopedContext('workspace-a', 101))

    await api.resources.projects.put({
      document: {
        data: {
          type: 'projects',
          id: project.data.id,
          attributes: {
            name: 'Updated Project',
            description: 'Updated Description',
            status: 'active'
          }
        }
      },
      format: 'jsonapi'
    }, scopedContext('workspace-a', 101))

    const afterPut = await api.resources.projects.get({
      id: project.data.id,
      format: 'jsonapi'
    }, scopedContext('workspace-a', 101))

    validateJsonApiStructure(afterPut)
    assertResourceAttributes(afterPut.data, {
      name: 'Updated Project',
      description: 'Updated Description',
      workspace_id: 'workspace-a',
      user_id: 101
    })

    await assert.rejects(
      async () => {
        await api.resources.projects.patch({
          id: project.data.id,
          document: {
            data: {
              type: 'projects',
              id: project.data.id,
              attributes: {
                workspace_id: 'workspace-b'
              }
            }
          },
          format: 'jsonapi'
        }, scopedContext('workspace-a', 101))
      },
      refusedAt('data.attributes.workspace_id', { rule: 'autofilter_consistency', message: /^'workspace_id' must be 'workspace-a', the value this request is scoped to; leave it out to keep it$/ }),
      'PATCH should reject inconsistent scope-field updates'
    )
  })

  it('uses scoped lookups when validating relationships', async () => {
    const projectA = await api.resources.projects.post({
      document: createJsonApiDocument('projects', {
        name: 'Project A'
      }),
      format: 'jsonapi'
    }, scopedContext('workspace-a', 101))

    const projectB = await api.resources.projects.post({
      document: createJsonApiDocument('projects', {
        name: 'Project B'
      }),
      format: 'jsonapi'
    }, scopedContext('workspace-b', 101))

    const task = await api.resources.tasks.post({
      document: createJsonApiDocument('tasks',
        {
          title: 'Task A'
        },
        {
          project: createRelationship(resourceIdentifier('projects', projectA.data.id))
        }
      ),
      format: 'jsonapi'
    }, scopedContext('workspace-a', 101))

    validateJsonApiStructure(task)
    assertResourceAttributes(task.data, {
      title: 'Task A',
      workspace_id: 'workspace-a',
      user_id: 101
    })

    await assert.rejects(
      async () => {
        await api.resources.tasks.post({
          document: createJsonApiDocument('tasks',
            {
              title: 'Cross-scope Task'
            },
            {
              project: createRelationship(resourceIdentifier('projects', projectB.data.id))
            }
          ),
          format: 'jsonapi'
        }, scopedContext('workspace-a', 101))
      },
      (error) => {
        // The scoped lookup cannot see workspace B's project, so the target reads as missing
        const refusal = refusalOf(error, RestApiResourceError)
        assert.deepEqual({ code: refusal?.code, subtype: refusal?.subtype, message: refusal?.message },
          { code: 'REST_API_RESOURCE', subtype: 'not_found', message: `Cannot create relationship to non-existent projects with id ${projectB.data.id}` })
        return true
      },
      'Relationship validation should respect scoped datasets'
    )
    assert.equal(await countRecords(knex, 'autofilter_tasks'), 1, 'Only Task A is stored')
  })

  it('scopes included resources through the same autofilter path as top-level queries', async () => {
    const project = await api.resources.projects.post({
      document: createJsonApiDocument('projects', {
        name: 'Scoped include project'
      }),
      format: 'jsonapi'
    }, scopedContext('workspace-a', 101))

    const visibleTask = await api.resources.tasks.post({
      document: createJsonApiDocument('tasks',
        {
          title: 'Visible task'
        },
        {
          project: createRelationship(resourceIdentifier('projects', project.data.id))
        }
      ),
      format: 'jsonapi'
    }, scopedContext('workspace-a', 101))

    const hiddenTask = await api.resources.tasks.post({
      document: createJsonApiDocument('tasks',
        {
          title: 'Out-of-scope task'
        },
        {
          project: createRelationship(resourceIdentifier('projects', project.data.id))
        }
      ),
      format: 'jsonapi'
    }, scopedContext('workspace-a', 101))

    await moveTaskOutOfScope({
      taskId: hiddenTask.data.id,
      workspaceId: 'workspace-b',
      userId: 202
    })

    const result = await api.resources.projects.get({
      id: project.data.id,
      queryParams: {
        include: ['tasks']
      },
      format: 'jsonapi'
    }, scopedContext('workspace-a', 101))

    validateJsonApiStructure(result)
    assert.deepEqual(result.data.relationships.tasks.data, [
      resourceIdentifier('tasks', visibleTask.data.id)
    ])
    assert.equal(result.included?.length, 1)
    assert.equal(result.included?.[0]?.id, visibleTask.data.id)
    assert.equal(result.included?.[0]?.attributes.title, 'Visible task')
  })

  it('refuses a required owner that resolves to null, like a missing one', async () => {
    const missingOwner = error => refusalOf(error, RestApiResourceError)?.subtype === 'forbidden' &&
      error.code === 'REST_API_AUTOFILTER_CONTEXT' &&
      error.message === "'optional_tasks' records belong to an owner, and none was found for this caller (autofilter resolver 'currentProject')"
    for (const relationships of [undefined, { project: { data: null } }]) {
      await assert.rejects(api.resources.optional_tasks.post({
        document: createJsonApiDocument('optional_tasks', { title: 'No project' }, relationships),
        format: 'jsonapi'
      }, scopedContext('workspace-a', 101)), missingOwner)
    }
    await assert.rejects(api.resources.optional_tasks.query({ format: 'jsonapi' }, scopedContext('workspace-a', 101)), missingOwner)
    assert.equal(await countRecords(knex, 'autofilter_optional_tasks'), 0)
  })

  // Named in the caller's words: the relationship it sent, the record it must point to, and that it can be left out.
  const otherOwner = "Relationship 'project' must point to the projects record '7' this request is scoped to; leave it out and it is set for you"
  for (const [title, relationships, attributes, message = otherOwner] of [
    ['null linkage while the owner resolves', { project: { data: null } }, {}],
    ['an array linkage', { project: { data: [{ type: 'projects', id: '7' }] } }, {}],
    ['linkage to another owner', { project: { data: { type: 'projects', id: '8' } } }, {}],
    ['linkage of another type', { project: { data: { type: 'tasks', id: '7' } } }, {},
      "Relationship 'project' must point to type 'projects', not 'tasks'; leave it out and it is set for you"],
    ['an attribute naming another owner', {}, { project_id: 8 }]
  ]) {
    it(`refuses a relationship-scoped write with ${title}`, async () => {
      await assert.rejects(api.resources.optional_tasks.post({
        document: { data: { type: 'optional_tasks', attributes: { title: 'Claimed', ...attributes }, relationships } },
        format: 'jsonapi'
      }, scopedContext('workspace-a', 101, 7)), error => {
        refusedAt('data.relationships.project.data.id', { rule: 'autofilter_consistency' })(error)
        const failure = refusalOf(error, RestApiValidationError)
        assert.deepEqual([failure.message, failure.details.violations[0].message], [message, message])
        return true
      })
      assert.equal(await countRecords(knex, 'autofilter_optional_tasks'), 0)
    })
  }

  it('fails cleanly when a required autofilter value is missing', async () => {
    await assert.rejects(
      async () => {
        await api.resources.projects.query({
          format: 'jsonapi'
        })
      },
      (error) => error.code === 'REST_API_AUTOFILTER_CONTEXT',
      'Scoped resources should require configured scope values'
    )

    await assert.rejects(
      async () => {
        await api.resources.projects.post({
          document: createJsonApiDocument('projects', {
            name: 'No Scope'
          }),
          format: 'jsonapi'
        })
      },
      (error) => error.code === 'REST_API_AUTOFILTER_CONTEXT',
      'Scoped writes should require configured scope values'
    )
  })

  it('exposes compiled preset configuration without auth semantics', () => {
    assert.deepEqual(api.autofilter.getConfig(), {
      presets: ['public', 'workspace', 'user', 'workspace_user'],
      resolvers: ['workspace', 'user', 'currentProject']
    })

    assert.deepEqual(api.autofilter.getScopeConfig('projects'), {
      preset: 'workspace_user',
      filters: [
        { field: 'workspace_id', resolver: 'workspace', required: true, shared: false },
        { field: 'user_id', resolver: 'user', required: true, shared: false }
      ]
    })
  })
})

describe('AutoFilter Plugin installed after resources', () => {
  const lateKnex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })

  after(async () => {
    await lateKnex.destroy()
  })

  it('refuses installation after a resource that declares autofilter', async () => {
    await assert.rejects(
      createLatePolicyPluginApi(lateKnex, { plugin: 'autofilter', declare: true, tableName: 'late_autofilter_declared' }),
      { message: /AutoFilterPlugin must be installed before resources that declare autofilter: late_notes/ }
    )
  })

  it('installs after resources that declare no autofilter', async () => {
    const lateApi = await createLatePolicyPluginApi(lateKnex, { plugin: 'autofilter', tableName: 'late_autofilter_plain' })
    const notes = lateApi.resources.late_notes
    // The plain resource stays unscoped: any context reads and writes every row
    const created = await notes.post({ document: createJsonApiDocument('late_notes', { title: 'Open', workspace_id: 'w1' }), format: 'jsonapi' })
    assert.equal((await notes.get({ id: created.data.id, format: 'jsonapi' }, { workspace: 'w2' })).data.attributes.title, 'Open')
    assert.deepEqual((await notes.query({ format: 'jsonapi' }, { workspace: 'w2' })).data.map(row => row.id), [created.data.id])
  })
})

describe('AutoFilter on the pivot of a many-to-many relationship', () => {
  const pivotKnex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
  let apis = 0
  const register = options => createAutoFilterPivotApi(pivotKnex, { name: `autofilter-pivot-${++apis}`, ...options })

  after(async () => {
    await pivotKnex.destroy()
  })

  it('is refused on table storage, whichever is registered first', { skip: storageMode.isAnyApi() && 'canonical links have no pivot rows' }, async () => {
    for (const pivotFirst of [false, true]) {
      await assert.rejects(register({ pivotAutofilter: 'workspace', pivotFirst }), error => {
        assert.match(error.message, /Many-to-many relationship 'af_(teams|members)' of 'af_(teams|members)' goes through 'af_team_members', which has autofilter ownership fields \(workspace_id\)/)
        assert.match(error.message, /link writes do not fill them, so the pivot's own filter would hide the links they write/)
        assert.match(error.message, /scope 'af_(teams|members)' and 'af_(teams|members)' instead/)
        return true
      }, `pivotFirst: ${pivotFirst}`)
    }
  })

  it('registers a pivot without ownership fields', async () => {
    for (const pivotAutofilter of [undefined, 'public']) {
      const pivotApi = await register({ pivotAutofilter })
      assert.equal(pivotApi.resources.af_teams.vars.schemaInfo.schemaRelationships.af_members.through, 'af_team_members')
      assert.deepEqual(pivotApi.resources.af_team_members.vars.schemaInfo.ownershipFields, [])
    }
  })

  it('is refused on canonical storage, whose links are not pivot rows, whichever is registered first', { skip: !storageMode.isAnyApi() && 'canonical storage only' }, async () => {
    for (const pivotFirst of [false, true]) {
      await assert.rejects(register({ pivotAutofilter: 'workspace', pivotFirst }), error => {
        assert.match(error.message, /Many-to-many relationship 'af_(teams|members)' of 'af_(teams|members)' goes through 'af_team_members', which has autofilter ownership fields \(workspace_id\)/)
        assert.match(error.message, /AnyAPI keeps links in its canonical link table, not as 'af_team_members' rows, so those fields would not limit membership/)
        assert.match(error.message, /scope 'af_(teams|members)' and 'af_(teams|members)' instead, or use table storage$/)
        return true
      }, `pivotFirst: ${pivotFirst}`)
    }
  })
})
