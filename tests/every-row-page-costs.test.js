import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import request from 'supertest'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createIdConformanceApi, createRowPolicyApi, seedRowPolicySharedProjects, seedStorageAdapterRecords } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { RestApiValidationError } from '../lib/rest-api-errors.js'
import { LINKAGE_READ_PAGE_SIZE, RELATIONSHIP_READ_BATCH_SIZE } from '../plugins/core/lib/querying-writing/knex-constants.js'
import { refusalOf } from './helpers/test-utils.js'

const tables = { pivots: 'row_policy_project_tasks', tasks: 'row_policy_tasks', projects: 'row_policy_projects', broken: 'row_policy_broken' }
const viewer = { visibility: { groups: ['group-a'] }, scopeValues: { workspaceId: 'workspace-a' } }
// Projects 271-300 are in group-b, which the viewer cannot see.
const PROJECTS = 300
const VISIBLE_PROJECTS = 270

// Server code reading every row: pages of pageSizeLimit rows cost the same
// statements and row-policy runs at 480 and 960 rows, and a page's linkage to
// 300 projects is checked in one query, while HTTP stays capped at queryMaxLimit.
describe(`Every-row page costs (${storageMode.mode})`, () => {
  let fixture
  const app = express()
  const policyRuns = []
  before(async () => {
    fixture = await createConformanceFixture({
      createApi: createRowPolicyApi,
      apiOptions: { onPolicy: event => policyRuns.push(`${event.scopeName}:${event.queryPurpose}`), connector: 'express', app },
      tables
    })
    await fixture.api.customize({
      hooks: {
        'transport:request': { functionName: 'every-row-viewer', handler: ({ context }) => { Object.assign(context, viewer) } }
      }
    })
  })
  after(async () => { await fixture?.close() })

  async function seed (tasks) {
    await fixture.reset()
    const insert = async (type, records) => {
      for (let offset = 0; offset < records.length; offset += 100) {
        await seedStorageAdapterRecords(fixture.knex, fixture.api.resources[type].vars.schemaInfo, records.slice(offset, offset + 100))
      }
    }
    await insert('policy_projects', Array.from({ length: PROJECTS }, (_, index) => ({
      id: String(index + 1), name: `Project ${index + 1}`, access_group: index < VISIBLE_PROJECTS ? 'group-a' : 'group-b', workspace_id: 'workspace-a'
    })))
    await insert('policy_tasks', Array.from({ length: tasks }, (_, index) => ({
      id: String(index + 1), title: `Task ${index + 1}`, access_group: 'group-a', workspace_id: 'workspace-a', project_id: (index % PROJECTS) + 1
    })))
  }

  async function measure (run) {
    policyRuns.length = 0
    const { result, statements, sql } = await fixture.measure(run)
    const policy = {}
    for (const entry of policyRuns) policy[entry] = (policy[entry] || 0) + 1
    return { result, statements, sql, policy }
  }

  // The cursor loop server code uses to read every row, asking for 1,000-row pages. The
  // fieldset keeps the belongs-to project; `fields` adds the many-to-many shared_projects.
  async function readEveryRow (params = {}, fields = 'title,access_group,project') {
    const rows = []
    let cursor
    do {
      const page = await fixture.api.resources.policy_tasks.query({
        ...params,
        queryParams: {
          fields: { policy_tasks: fields },
          sort: ['id'],
          page: cursor ? { size: 1000, after: cursor } : { size: 1000 }
        }
      }, { ...viewer })
      rows.push(...page.data)
      cursor = page.meta.pagination.hasMore ? page.meta.pagination.cursor.next : undefined
    } while (cursor)
    return rows
  }

  it('reads 20, 480 and 960 rows with the same statements and policy runs through pageSizeLimit', async (t) => {
    await seed(20)
    const few = await measure(() => readEveryRow({ pageSizeLimit: 1000 }))
    await seed(480)
    const small = await measure(() => readEveryRow({ pageSizeLimit: 1000 }))
    await seed(960)
    const large = await measure(() => readEveryRow({ pageSizeLimit: 1000 }))
    const capped = await measure(() => readEveryRow())
    t.diagnostic(`20 rows: ${few.statements} statements ${JSON.stringify(few.policy)}`)
    t.diagnostic(`480 rows: ${small.statements} statements ${JSON.stringify(small.policy)}`)
    t.diagnostic(`960 rows: ${large.statements} statements ${JSON.stringify(large.policy)}`)
    t.diagnostic(`960 rows at queryMaxLimit: ${capped.statements} statements ${JSON.stringify(capped.policy)}`)

    assert.equal(few.result.length, 20)
    assert.equal(small.result.length, 480)
    assert.equal(large.result.length, 960)
    assert.equal(new Set(large.result.map(row => row.id)).size, 960)
    assert.equal(small.statements, few.statements, `20 rows: ${few.sql.join(' | ')}\n480 rows: ${small.sql.join(' | ')}`)
    assert.equal(large.statements, small.statements)
    assert.deepEqual(small.policy, few.policy)
    assert.deepEqual(large.policy, small.policy)
    assert.equal(large.policy['policy_tasks:collection'], 1)
    assert.equal(large.policy['policy_projects:relationship-identifiers'], 1)

    // Without it the same read pages at queryMaxLimit (100): ten pages, each with its own policy runs.
    assert.deepEqual(capped.result.map(row => row.id), large.result.map(row => row.id))
    assert.equal(capped.policy['policy_tasks:collection'], 10)
    assert.equal(capped.policy['policy_projects:relationship-identifiers'], 10)
    assert.ok(capped.statements >= 5 * large.statements, `${capped.statements} statements at 100 rows a page, ${large.statements} at 1,000`)
  })

  it('reads 480 and 960 rows with their many-to-many linkage in the same statements', async () => {
    const fields = 'title,access_group,project,shared_projects'
    await seed(480)
    const small = await measure(() => readEveryRow({ pageSizeLimit: 1000 }, fields))
    await seed(960)
    const large = await measure(() => readEveryRow({ pageSizeLimit: 1000 }, fields))
    assert.equal(large.result.length, 960)
    assert.ok(large.result.every(row => Array.isArray(row.relationships.shared_projects.data)))
    assert.equal(large.statements, small.statements)
    assert.deepEqual(large.policy, small.policy)
  })

  // Each task shares a visible project and a hidden one (271-300): 960 and 1,920 links, past
  // RELATIONSHIP_READ_BATCH_SIZE, so link-driven reads (pivot, target visibility) run at both sizes.
  it('reads 480 and 960 rows with as many linked many-to-many projects in the same statements and policy runs', async () => {
    const fields = 'title,access_group,project,shared_projects'
    const visibleOf = task => (task - 1) % VISIBLE_PROJECTS + 1
    const linked = async tasks => {
      await seed(tasks)
      await seedRowPolicySharedProjects(fixture.knex, fixture.api, Array.from({ length: tasks }, (_, index) => [
        { task: index + 1, project: visibleOf(index + 1) },
        { task: index + 1, project: VISIBLE_PROJECTS + index % (PROJECTS - VISIBLE_PROJECTS) + 1 }
      ]).flat())
      return measure(() => readEveryRow({ pageSizeLimit: 1000 }, fields))
    }
    const small = await linked(480)
    const large = await linked(960)
    assert.ok(2 * 480 > RELATIONSHIP_READ_BATCH_SIZE)
    for (const [tasks, { result }] of [[480, small], [960, large]]) {
      assert.equal(result.length, tasks)
      for (const row of result) assert.deepEqual(row.relationships.shared_projects.data, [{ type: 'policy_projects', id: String(visibleOf(Number(row.id))) }], `task ${row.id}`)
    }
    assert.equal(large.statements, small.statements, `480 rows: ${small.sql.join(' | ')}\n960 rows: ${large.sql.join(' | ')}`)
    assert.deepEqual(large.policy, small.policy)
  })

  it('refuses a pageSizeLimit that is not a positive integer', async () => {
    for (const pageSizeLimit of [0, -1, 1.5, '1000', null]) {
      await assert.rejects(
        fixture.api.resources.policy_tasks.query({ pageSizeLimit, queryParams: { page: { size: 10 } } }, { ...viewer }),
        error => {
          const validation = refusalOf(error, RestApiValidationError)
          return validation instanceof RestApiValidationError && validation.details.fields.includes('pageSizeLimit')
        },
        `pageSizeLimit ${JSON.stringify(pageSizeLimit)}`
      )
    }
  })

  // Reads only: 960 rows, seeded again only after another test changed them.
  describe('at 960 rows', () => {
    let seeded
    before(() => { seeded = fixture.seedOnce(() => seed(960)) })

    it('checks a page linking 300 projects in one visibility query and hides the unreadable ones', async () => {
      await seeded.ensure()
      const { result, sql, policy } = await measure(() => readEveryRow({ pageSizeLimit: 1000 }))
      assert.equal(policy['policy_projects:relationship-identifiers'], 1)
      // The page and one visibility read of the projects it links; the test above shows the same count at 20 and 480 rows.
      assert.equal(sql.length, 2, `one 960-row page: ${sql.join(' | ')}`)
      assert.match(sql[1], /^select distinct /i, 'the second statement is the visibility read')
      const projectOf = row => row.relationships.project.data
      for (const row of result) {
        const projectId = (Number(row.id) - 1) % PROJECTS + 1
        if (projectId > VISIBLE_PROJECTS) assert.equal(projectOf(row), null, `task ${row.id} links hidden project ${projectId}`)
        else assert.deepEqual(projectOf(row), { type: 'policy_projects', id: String(projectId) })
      }
      assert.equal(result.filter(row => projectOf(row) === null).length, 90)
    })

    it('keeps server calls without it and HTTP page sizes capped at queryMaxLimit', async () => {
      await seeded.ensure()
      const server = await fixture.api.resources.policy_tasks.query({ queryParams: { page: { size: 500 } } }, { ...viewer })
      assert.equal(server.data.length, 100)
      assert.equal(server.meta.pagination.pageSize, 100)
      assert.equal(server.meta.pagination.hasMore, true)

      // A query string cannot set the server-only parameter.
      for (const query of ['page[size]=500', 'page[size]=500&pageSizeLimit=1000']) {
        const response = await request(app).get(`/api/policy_tasks?${query}`)
        assert.equal(response.statusCode, 200, query)
        assert.equal(response.body.data.length, 100, query)
        assert.equal(response.body.meta.pagination.pageSize, 100, query)
        assert.equal(response.body.meta.pagination.hasMore, true, query)
      }
    })
  })
})

// Without include, a page lists each parent's to-many children as linkage: at
// most the relationship's include limit per parent, in one statement per
// relationship that reads one row more than the limit to tell a cut list.
for (const { label, include, cap } of [
  { label: 'include limit 3', include: { limit: 3 }, cap: 3 },
  { label: 'default include limit', include: undefined, cap: 20 },
  { label: 'unbounded include', include: { limit: null }, cap: null }
]) {
  describe(`Default to-many linkage with ${label} (${storageMode.mode})`, () => {
    let fixture
    before(async () => {
      fixture = await createConformanceFixture({
        createApi: createIdConformanceApi,
        apiOptions: { collectionInclude: include, manyToManyInclude: include, inverseMembership: true },
        tables: { memberships: 'conformance_memberships', items: 'conformance_items', groups: 'conformance_groups' }
      })
    })
    after(async () => { await fixture?.close() })

    // `parents` groups (two by default), each the parent (groupId), the subject (mentions) and a member group of `children` items.
    async function seedChildren (children, parents = 2) {
      await fixture.reset()
      const { knex, api } = fixture
      const groupIds = Array.from({ length: parents }, (_, index) => String(index + 1))
      await seedStorageAdapterRecords(knex, api.resources.groups.vars.schemaInfo, groupIds.map(id => ({ id, name: `Group ${id}` })))
      const items = Array.from({ length: children * parents }, (_, index) => {
        const group = String(index % parents + 1)
        return { id: String(index + 1), name: `Item ${index + 1}`, groupId: group, subjectType: 'groups', subjectId: group, active: true, score: 0 }
      })
      for (let offset = 0; offset < items.length; offset += 100) {
        await seedStorageAdapterRecords(knex, api.resources.items.vars.schemaInfo, items.slice(offset, offset + 100))
      }
      for (const group of groupIds) {
        await api.resources.groups.postRelationship({ id: group, relationshipName: 'members', relationshipData: items.filter(item => item.groupId === group).map(({ id }) => ({ type: 'items', id })) })
      }
    }

    // The to-many relationships only: a hasOne's linkage is outside this cap.
    const fields = { groups: 'name,items,mentions,members' }
    async function readPage (format = 'jsonapi') {
      let statements = 0
      let rows = 0
      const count = () => { statements++ }
      const read = (response) => { if (Array.isArray(response)) rows += response.length }
      fixture.knex.on('query', count)
      fixture.knex.on('query-response', read)
      try {
        const result = await fixture.api.resources.groups.query({ queryParams: { sort: ['id'], fields }, format })
        return { result, statements, rows }
      } finally {
        fixture.knex.removeListener('query', count)
        fixture.knex.removeListener('query-response', read)
      }
    }
    const listed = children => cap === null ? children : Math.min(children, cap)
    const relationships = ['items', 'mentions', 'members']

    it('costs the same statements at 5 and 500 children per parent, and reads rows that follow the cap', async () => {
      await seedChildren(5)
      const small = await readPage()
      await seedChildren(500)
      const large = await readPage()
      for (const relationship of relationships) {
        assert.deepEqual(small.result.data.map(group => group.relationships[relationship].data.length), [listed(5), listed(5)], relationship)
        assert.deepEqual(large.result.data.map(group => group.relationships[relationship].data.length), [listed(500), listed(500)], relationship)
      }
      // Unbounded AnyAPI many-to-many linkage pages its link rows LINKAGE_READ_PAGE_SIZE a statement:
      // the 2 x 500 members are one page, as the 2 x 5 are.
      assert.ok(2 * 500 <= LINKAGE_READ_PAGE_SIZE)
      assert.equal(large.statements, small.statements, `${small.statements} statements at 5 children per parent, ${large.statements} at 500`)
      if (cap === 3) assert.equal(large.rows, small.rows, `rows read: ${small.rows} at 5 children per parent, ${large.rows} at 500`)
      // Two groups, and per relationship and parent at most one row past the cap.
      else if (cap !== null) assert.ok(large.rows <= 2 + relationships.length * 2 * (cap + 1), `${large.rows} rows read at 500 children per parent`)
      else assert.ok(large.rows >= relationships.length * 1000, 'an unbounded include limit lists every child')
    })

    // Two parents would pass a read per parent: the page's linkage costs the same for 2 parents and a
    // full default page of 20 (DEFAULT_QUERY_LIMIT).
    it('costs the same statements at 2 and 20 parents of 5 children each', async () => {
      const children = 5
      await seedChildren(children)
      const few = await readPage()
      await seedChildren(children, 20)
      const many = await readPage()
      assert.equal(many.result.data.length, 20)
      for (const relationship of relationships) {
        assert.deepEqual(few.result.data.map(group => group.relationships[relationship].data.length), [listed(children), listed(children)], relationship)
        assert.deepEqual(many.result.data.map(group => group.relationships[relationship].data.length), Array(20).fill(listed(children)), relationship)
      }
      assert.equal(many.statements, few.statements, `${few.statements} statements at 2 parents, ${many.statements} at 20`)
    })

    it('marks a cut list with meta.hasMore and links, and leaves a whole list unmarked', async () => {
      await seedChildren(cap ?? 30)
      const whole = await readPage()
      for (const group of whole.result.data) {
        for (const relationship of relationships) assert.equal(group.relationships[relationship].meta, undefined, `${relationship} lists every child`)
      }
      const plainWhole = await readPage('plain')
      assert.ok(plainWhole.result.data.every(group => group._relationshipMeta === undefined))
      if (cap === null) return

      await seedChildren(cap + 1)
      const { result } = await readPage()
      const [first, second] = result.data
      for (const relationship of relationships) {
        const linkage = first.relationships[relationship]
        assert.deepEqual(linkage.meta, { hasMore: true, limit: cap }, relationship)
        assert.match(linkage.links.related, new RegExp(`/groups/1/${relationship}$`), relationship)
        // The first `cap` children in the include's order (id), as the related collection's first page lists them.
        const page = await fixture.api.resources.groups.getRelated({ id: '1', relationshipName: relationship, queryParams: { sort: ['id'], page: { size: cap } } })
        assert.deepEqual(linkage.data.map(item => item.id), page.data.map(item => item.id), relationship)
        assert.equal(second.relationships[relationship].data.length, cap)
      }
      const plain = await readPage('plain')
      assert.deepEqual(plain.result.data[0]._relationshipMeta, Object.fromEntries(relationships.map(name => [name, { hasMore: true, limit: cap }])))
      assert.equal(plain.result.data[0].items.length, cap)

      // The relationship endpoint lists every child.
      const all = await fixture.api.resources.groups.getRelationship({ id: '1', relationshipName: 'items' })
      assert.equal(all.data.length, cap + 1)
    })
  })
}
