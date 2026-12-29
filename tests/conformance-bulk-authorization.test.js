import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import fastify from 'fastify'
import request from 'supertest'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createRowPolicyApi, seedPolicyConformanceApi } from './fixtures/api-configs.js'
import { connectorClient } from './helpers/http.js'
import { storageMode } from './helpers/storage-mode.js'
import { databaseClient } from './helpers/test-database.js'

const tables = { pivots: 'row_policy_project_tasks', tasks: 'row_policy_tasks', projects: 'row_policy_projects', broken: 'row_policy_broken' }
const resource = (title, id) => ({ type: 'policy_tasks', ...(id === undefined ? {} : { id }), attributes: { title, access_group: 'group-a' } })

for (const connector of ['express', 'fastify']) {
  describe(`Bulk HTTP authorization through ${connector} (${storageMode.mode})`, () => {
    let fixture, app, seeded
    const seen = []
    // The method-level decisions, made before the body is checked.
    const asked = []
    const send = async (method, body, query = '', deny = false, owner = true) => {
      const url = `/api/policy_tasks/bulk${query}`
      const headers = { accept: 'application/vnd.api+json', 'content-type': 'application/vnd.api+json', 'x-deny-write': String(deny), 'x-no-owner': String(!owner) }
      if (connector === 'fastify') {
        const response = await app.inject({ method, url, headers, payload: body })
        return { status: response.statusCode, body: response.body ? response.json() : undefined }
      }
      const response = await request(app)[method.toLowerCase()](url).set(headers).send(body).timeout({ response: 3000, deadline: 5000 })
      return { status: response.status, body: response.body }
    }
    const titles = async () => (await fixture.api.resources.policy_tasks.query({ format: 'plain' }, seeded.admin)).data.map(row => row.title).sort()
    const original = ['Hidden task', 'Visible task', 'Visible task with hidden parent']

    before(async () => {
      app = connector === 'fastify' ? fastify() : express()
      fixture = await createConformanceFixture({ createApi: createRowPolicyApi, apiOptions: { bulk: true, connector, app, 'rest-api': { format: 'plain', returning: 'none' } }, tables })
      await fixture.api.customize({
        hooks: {
          'transport:request': {
            functionName: 'bulk-viewer',
            handler: ({ context }) => {
              Object.assign(context, seeded.viewer, { auth: { userId: 'viewer', denyWrite: context.transport.request.headers['x-deny-write'] === 'true' } })
              // A viewer with no workspace: the tasks' autofilter owner does not resolve.
              if (context.transport.request.headers['x-no-owner'] === 'true') context.scopeValues = {}
            }
          },
          checkPermissions: {
            functionName: 'bulk-permissions',
            handler: ({ context }) => {
              if (!['post', 'patch', 'delete'].includes(context.method)) return
              const original = context.originalContext
              if (context.stage === 'request') {
                asked.push(context.method)
                if (original?.auth?.denyWrite) throw Object.assign(new Error('Write denied'), { code: 'WRITE_DENIED', statusCode: 403 })
                return
              }
              if (original?.bulkIndex === undefined) return
              seen.push({ userId: original.auth?.userId, index: original.bulkIndex, workspace: original.scopeValues?.workspaceId })
              if (original.auth?.denyWrite) throw Object.assign(new Error('Write denied'), { code: 'WRITE_DENIED', statusCode: 403 })
            }
          }
        }
      })
      if (connector === 'fastify') await app.ready()
    })
    beforeEach(async () => {
      await fixture.reset()
      seeded = await seedPolicyConformanceApi(fixture.api)
      seen.length = 0
      asked.length = 0
    })
    after(async () => {
      try { if (connector === 'fastify') await app?.close() } finally { await fixture?.close() }
    })

    it('writes 10 and 500 rows in the same statements, and 1,000 in one more write per 500-row chunk', async () => {
      // A chunk's writes: its INSERT, UPDATE or DELETE, and on AnyAPI the logical id each insert sets.
      const isWrite = statement => /^(insert|update|delete) /i.test(statement)
      const outline = sql => sql.map(statement => statement.slice(0, 80)).join(' | ')
      const costs = {}
      for (const size of [10, 500, 1000]) {
        const ids = []
        for (const method of ['POST', 'PATCH', 'DELETE']) {
          const body = method === 'POST'
            ? { data: Array.from({ length: size }, (_, index) => resource(`Bulk ${index}`)) }
            : { data: ids.map(id => method === 'PATCH' ? resource('Bulk updated', id) : { type: 'policy_tasks', id }) }
          const { result: response, statements, sql } = await fixture.measure(() => send(method, body))
          assert.equal(response.status, method === 'POST' ? 201 : 200, JSON.stringify(response.body).slice(0, 500))
          assert.equal(response.body.data.length, size)
          if (method === 'POST') ids.push(...response.body.data.map(row => row.id))
          costs[method] ??= {}
          costs[method][size] = { statements, writes: sql.filter(isWrite).length, sql }
        }
        assert.deepEqual(await titles(), original)
      }
      // On MySQL and MariaDB a patch or delete also reads the chunk's listed rows with a locking read
      // before it writes them (patch-many.js, delete-many.js), one read per chunk.
      const chunkReads = method => method !== 'POST' && databaseClient === 'mysql2' ? 1 : 0
      // On PostgreSQL an AnyAPI chunk's insert gives its rows their ids inside a savepoint
      // (copyRowIds), so an id another writer took undoes only that step: a SAVEPOINT and its RELEASE per chunk.
      const chunkSavepoints = method => method === 'POST' && databaseClient === 'pg' && storageMode.isAnyApi() ? 2 : 0
      for (const [method, { 10: few, 500: chunk, 1000: chunks }] of Object.entries(costs)) {
        assert.equal(chunk.statements, few.statements, `${method}: 10 rows ${outline(few.sql)}\n500 rows ${outline(chunk.sql)}`)
        assert.ok(chunk.writes > 0, method)
        assert.equal(chunks.writes, 2 * chunk.writes, `${method}: writes for 500 and 1,000 rows`)
        assert.equal(chunks.statements, chunk.statements + chunk.writes + chunkReads(method) + chunkSavepoints(method), `${method}: 500 rows ${outline(chunk.sql)}\n1,000 rows ${outline(chunks.sql)}`)
      }
    })

    it('answers ?returning=minimal with identifiers, reading no record back, at 10 and 500 rows', async () => {
      const outline = sql => sql.map(statement => statement.slice(0, 80)).join(' | ')
      const costs = {}
      for (const size of [10, 500]) {
        const ids = { full: [], minimal: [] }
        for (const method of ['POST', 'PATCH', 'DELETE']) {
          for (const returning of ['full', 'minimal']) {
            const body = method === 'POST'
              ? { data: Array.from({ length: size }, (_, index) => resource(`Bulk ${returning} ${index}`)) }
              : { data: ids[returning].map(id => method === 'PATCH' ? resource(`Bulk ${returning} updated`, id) : { type: 'policy_tasks', id }) }
            const { result: response, statements, sql } = await fixture.measure(() => send(method, body, returning === 'minimal' ? '?returning=minimal' : ''))
            assert.equal(response.status, method === 'POST' ? 201 : 200, JSON.stringify(response.body).slice(0, 500))
            assert.equal(response.body.data.length, size)
            if (method === 'POST') ids[returning].push(...response.body.data.map(row => row.id))
            if (returning === 'minimal' || method === 'DELETE') {
              assert.deepEqual(response.body, { data: ids[returning].map(id => ({ type: 'policy_tasks', id })) })
            } else {
              assert.equal(response.body.data[0].attributes.title, method === 'POST' ? `Bulk ${returning} 0` : `Bulk ${returning} updated`)
            }
            if (method === 'PATCH') {
              for (const id of [ids[returning][0], ids[returning].at(-1)]) {
                assert.equal((await fixture.api.resources.policy_tasks.get({ id, format: 'plain' }, seeded.admin)).title, `Bulk ${returning} updated`)
              }
            }
            ((costs[method] ??= {})[returning] ??= {})[size] = { statements, sql }
          }
        }
        assert.deepEqual(await titles(), original)
      }
      for (const [method, { full, minimal }] of Object.entries(costs)) {
        assert.equal(minimal[500].statements, minimal[10].statements, `${method}: 10 rows ${outline(minimal[10].sql)}\n500 rows ${outline(minimal[500].sql)}`)
        for (const size of [10, 500]) {
          const label = `${method} ${size}: full ${outline(full[size].sql)}\nminimal ${outline(minimal[size].sql)}`
          // A bulk DELETE answers identifiers already, so minimal is its default.
          if (method === 'DELETE') assert.equal(minimal[size].statements, full[size].statements, label)
          else assert.ok(minimal[size].statements < full[size].statements, label)
        }
      }
    })

    for (const method of ['POST', 'PATCH', 'DELETE']) {
      const bodyFor = () => method === 'POST'
        ? { data: [resource('Created')] }
        : method === 'PATCH'
          ? { data: [resource('Updated', seeded.task.id)] }
          : { data: [{ type: 'policy_tasks', id: seeded.task.id }] }

      it(`forwards authenticated user and workspace for ${method}`, async () => {
        const response = await send(method, bodyFor())
        assert.equal(response.status, method === 'POST' ? 201 : 200, JSON.stringify(response.body))
        assert.equal(response.body.data.length, 1)
        if (method === 'DELETE') assert.deepEqual(response.body.data, [{ type: 'policy_tasks', id: seeded.task.id }])
        else assert.equal(response.body.data[0].attributes.title, method === 'POST' ? 'Created' : 'Updated')
        assert.deepEqual(seen, [{ userId: 'viewer', index: 0, workspace: 'workspace-a' }])
      })

      it(`enforces write permission for ${method} and keeps the database unchanged`, async () => {
        const response = await send(method, bodyFor(), '', true)
        assert.equal(response.status, 403, JSON.stringify(response.body))
        assert.deepEqual(await titles(), original)
      })
    }

    it('writes many rows per request and keeps hidden rows out of every change', async () => {
      const created = await send('POST', { data: ['One', 'Two', 'Three'].map(title => resource(title)) })
      assert.equal(created.status, 201, JSON.stringify(created.body))
      const ids = created.body.data.map(row => row.id)
      assert.deepEqual(seen.map(entry => entry.index), [0, 1, 2])

      const updated = await send('PATCH', { data: ids.map(id => resource(`Updated ${id}`, id)) })
      assert.equal(updated.status, 200, JSON.stringify(updated.body))
      assert.deepEqual(updated.body.data.map(row => row.attributes.title), ids.map(id => `Updated ${id}`))

      // A hidden row fails the whole request as not found and changes nothing.
      for (const [method, body] of [
        ['PATCH', { data: [resource('Leak', ids[0]), resource('Leak', seeded.hiddenTask.id)] }],
        ['DELETE', { data: [ids[0], seeded.hiddenTask.id].map(id => ({ type: 'policy_tasks', id })) }]
      ]) {
        const response = await send(method, body)
        assert.equal(response.status, 404, JSON.stringify(response.body))
      }
      assert.equal((await titles()).includes('Leak'), false)

      const deleted = await send('DELETE', { data: ids.map(id => ({ type: 'policy_tasks', id })) })
      assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
      assert.deepEqual(await titles(), original)
    })

    const malformed = () => {
      const empty = ['A bulk request body is { data: [...] } with at least one entry', { pointer: '/data' }]
      const identifier = ["data[0] must be a resource identifier { type: 'policy_tasks', id }", { pointer: '/data/0' }]
      const only = name => [`Bulk routes accept only the 'returning' query parameter; remove '${name}'`, { parameter: name }]
      const returning = { parameter: 'returning' }
      return [
        ['POST', {}, '', empty],
        ['POST', { data: [] }, '', empty],
        ['POST', { data: [resource('Unwritten')] }, '?atomic=false', only('atomic')],
        ['POST', { data: [resource('Unwritten')] }, '?returning=minimal&fields[policy_tasks]=title', only('fields[policy_tasks]')],
        ['POST', { data: [resource('Unwritten')] }, '?returning=ids', ["returning must be 'full' or 'minimal'", returning]],
        ['PATCH', { data: [resource('Unwritten', seeded.task.id)] }, '?returning=minimal&returning=full', ['returning takes one value', returning]],
        ['PATCH', { data: [resource('Unwritten', seeded.task.id)] }, '?returning=', ["returning must be 'full' or 'minimal'", returning]],
        ['DELETE', { data: [{ type: 'policy_tasks', id: seeded.task.id }] }, '?returning=full', ["A bulk delete answers identifiers: returning must be 'minimal'", returning]],
        ['POST', { data: Array.from({ length: 1001 }, (_, index) => resource(`Row ${index}`)) }, '', ['At most 1000 entries per bulk request; send the rest in further requests', { pointer: '/data' }]],
        ['POST', { data: [{ type: 'policy_tasks', attributes: { title: 5 } }] }, '', undefined],
        ['PATCH', { operations: [{ id: '1', data: resource('Old shape', '1') }] }, '', ["A bulk request body is { data: [...] } with at least one entry; 'operations' is no longer accepted", { pointer: '/data' }]],
        ['PATCH', { data: [resource('Probe', seeded.hiddenTask.id)] }, '', undefined],
        ['DELETE', { data: [seeded.task.id] }, '', identifier],
        ['DELETE', { data: [{ type: 'policy_projects', id: seeded.task.id }] }, '', identifier],
        // A repeated identifier is refused at the entry that repeats it.
        ['DELETE', { data: [{ type: 'policy_tasks', id: seeded.task.id }, { type: 'policy_tasks', id: seeded.task.id }] }, '', [`Identifier ${seeded.task.id} appears twice in the batch`, { pointer: '/data/1' }]],
        ['DELETE', { data: [{ type: 'policy_tasks', id: seeded.hiddenTask.id }] }, '', undefined]
      ]
    }

    it('rejects malformed requests and requests over the limit before writing, once the caller may write', async () => {
      const shapes = malformed().filter(([, , , expected]) => expected)
      for (const [method, body, query, expected] of shapes) {
        const response = await send(method, body, query)
        const label = `${method} ${JSON.stringify(body).slice(0, 80)}: ${JSON.stringify(response.body)}`
        // A query-parameter refusal is a 400, as every query refusal is; a body refusal a 422.
        assert.equal(response.status, expected[1]?.parameter ? 400 : 422, label)
        assert.deepEqual(response.body.errors.map(error => [error.detail, error.source]), [expected], label)
      }
      // Each request was allowed first, once; no row reached its own check.
      assert.deepEqual(asked, shapes.map(([method]) => method.toLowerCase()))
      assert.deepEqual(seen, [])
      assert.deepEqual(await titles(), original)
    })

    it('leaves a query parameter outside JSON:API\'s reserved a-z names to the application on every bulk route', async () => {
      // As on resource routes: utm_source and _t are the application's; atomic (a-z only) is refused above.
      const created = await send('POST', { data: [resource('Tracked')] }, '?returning=minimal&utm_source=mail&_t=1')
      assert.equal(created.status, 201, JSON.stringify(created.body))
      const [{ id }] = created.body.data
      const patched = await send('PATCH', { data: [resource('Tracked again', id)] }, '?utm_source=mail')
      assert.equal(patched.status, 200, JSON.stringify(patched.body))
      assert.equal(patched.body.data[0].attributes.title, 'Tracked again')
      const deleted = await send('DELETE', { data: [{ type: 'policy_tasks', id }] }, '?_t=1')
      assert.deepEqual([deleted.status, deleted.body], [200, { data: [{ type: 'policy_tasks', id }] }])
      assert.deepEqual(await titles(), original)
    })

    it('refuses a caller who may not write before it checks the body, its rows or the stored records', async () => {
      for (const [method, body, query] of malformed()) {
        const response = await send(method, body, query, true)
        const label = `${method} ${JSON.stringify(body).slice(0, 80)}: ${JSON.stringify(response.body)}`
        assert.equal(response.status, 403, label)
        assert.deepEqual(response.body.errors.map(error => [error.status, error.detail, error.source]), [['403', 'Forbidden', undefined]], label)
      }
      assert.deepEqual(seen, [])
      assert.deepEqual(await titles(), original)
    })

    it('refuses a caller without its owner before it checks the body, its rows or the stored records', async () => {
      // A well-formed body gets the owner refusal; a malformed one gets the same answer.
      const wellFormed = {
        POST: { data: [resource('Owned')] },
        PATCH: { data: [resource('Owned', seeded.task.id)] },
        DELETE: { data: [{ type: 'policy_tasks', id: seeded.task.id }] }
      }
      for (const [method, body, query] of malformed()) {
        const refusal = await send(method, wellFormed[method], '', false, false)
        assert.notEqual(refusal.status, 422, JSON.stringify(refusal.body))
        const response = await send(method, body, query, false, false)
        assert.deepEqual(response, refusal, `${method} ${JSON.stringify(body).slice(0, 80)}`)
      }
      assert.deepEqual(seen, [])
      assert.deepEqual(await titles(), original)
    })

    it('answers 403, naming no field, to a caller without its owner on single writes, bulk writes and reads', async () => {
      const client = connectorClient(app, connector)
      const headers = { accept: 'application/vnd.api+json', 'content-type': 'application/vnd.api+json', 'x-no-owner': 'true' }
      const requests = [
        ['POST', '/api/policy_tasks', { data: resource('Owned') }],
        ['PATCH', `/api/policy_tasks/${seeded.task.id}`, { data: resource('Owned', seeded.task.id) }],
        ['PATCH', '/api/policy_tasks/bulk', { data: [resource('Owned', seeded.task.id)] }],
        ['GET', '/api/policy_tasks'],
        ['GET', `/api/policy_tasks/${seeded.task.id}`]
      ]
      for (const [method, url, body] of requests) {
        const response = await client.send(method, url, { body, headers })
        const label = `${method} ${url}: ${JSON.stringify(response.body)}`
        assert.equal(response.status, 403, label)
        assert.deepEqual(response.body.errors.map(({ meta: _, ...error }) => error), [{
          status: '403', code: 'REST_API_AUTOFILTER_CONTEXT', title: 'Forbidden', detail: "'policy_tasks' records belong to an owner, and none was found for this caller (autofilter resolver 'workspace')"
        }], label)
        assert.equal(response.body.errors[0].meta.subtype, 'forbidden', label)
      }
      assert.deepEqual(await titles(), original)
    })
  })
}
