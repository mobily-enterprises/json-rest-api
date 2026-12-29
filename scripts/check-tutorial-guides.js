import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { JsonRestApi } from '../index.js'
import { createTestDatabase, databaseClient } from '../tests/helpers/test-database.js'
import { storageMode } from '../tests/helpers/storage-mode.js'
import { refuse } from './refuse.js'
import fastify from 'fastify'
import * as library from '../index.js'
import { ensureAnyApiSchema } from '../plugins/core/lib/anyapi/schema-utils.js'
import { PositioningPlugin } from '../plugins/core/rest-api-positioning-plugin.js'
import { hasKnexTableIndex } from '../plugins/core/lib/dbIntrospection.js'
import express from 'express'
import knexLib from 'knex'
import { once } from 'node:events'

const guides = {
  policies: {
    filename: '17-row-policies.md',
    names: 'acmePage, otherPage, deniedPage',
    blockCount: 3
  },
  projections: {
    filename: '15-query-projections.md',
    names: 'jane, sparse, firstPage, nextPage, included',
    blockCount: 6
  },
  fastify: {
    filename: '23-fastify.md',
    names: 'createdResponse, listResponse, invalidResponse, malformedResponse',
    blockCount: 3
  },
  'many-row': {
    filename: '27-many-row-writes.md',
    names: 'created, restocked, updated, emptied, invalidRow, deleted, remaining',
    blockCount: 4,
    modes: ['knex']
  },
  'scoped-reads': {
    filename: '34-scoped-reads-and-locks.md',
    names: 'acmeCategories, otherCategories, sharedEdit, byState, everyJob, claimed, locked, outsideTransaction, everyOwner, forged',
    blockCount: 5,
    modes: ['knex']
  },
  temporal: {
    filename: '32-date-and-time.md',
    names: 'januaryArticle, onDate, inJanuary',
    blockCount: 3
  },
  service: {
    filename: '14-custom-resource-methods.md',
    names: 'serviceApi, availability',
    blockCount: 3,
    modes: ['none']
  },
  updates: {
    filename: '10-put-and-patch.md',
    names: 'publisher, book, patched, incompletePutError, afterRejectedPut, replaced, retainedBooks, clearedBooks, detachedBook, reattachedBooks, unchangedPublisher',
    blockCount: 6
  },
  search: {
    filename: '04-creating-and-querying.md',
    names: 'patched, replaced, exact, byCode, contains, range, allWords, custom, page',
    blockCount: 5
  },
  pagination: {
    filename: '09-pagination-and-sorting.md',
    names: 'defaultPage, numbered, emptyPage, firstCursorPage, secondCursorPage, sparse, nextSparse',
    blockCount: 4
  },
  'relationship-urls': {
    filename: '11-relationship-endpoints.md',
    names: 'linkage, related, replaced, empty, peterPublisher, cleared',
    blockCount: 4
  },
  transformations: {
    filename: '12-field-transformations.md',
    names: 'created, fetched, marginOnly, selectedCost, included, minimal, afterPriceChange',
    blockCount: 5
  },
  hooks: {
    filename: '13-hooks-and-lifecycle.md',
    names: 'fullNote, minimalNote, fullEvents, minimalEvents, noteContext, permissionContext, editedNote, lookupsAfterEdit, editableNote, readOnlyNote, notifications, notificationsBeforeCommit, notificationsAfterCommit',
    blockCount: 6
  },
  autofilter: {
    filename: '16-autofiltering.md',
    names: 'acmeProject, acmePage, replacedProject, otherPage',
    blockCount: 3
  },
  plugins: {
    filename: '29-writing-plugins.md',
    names: 'authorDescription, publisherDescription, createdAuthor',
    blockCount: 3
  }
}
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
const selectedGuides = new Set(process.argv.slice(2))
// Chapters whose examples build their own API, run after the others with checks of their own.
const ownApiGuides = ['cors', 'positioning']
for (const guide of selectedGuides) {
  if (!Object.hasOwn(guides, guide) && !ownApiGuides.includes(guide)) refuse(`Unknown tutorial guide '${guide}': choose from ${[...Object.keys(guides), ...ownApiGuides].join(', ')}`)
}
for (const [guide, { filename, names, blockCount, modes = ['knex', 'anyapi'] }] of Object.entries(guides)) {
  if (selectedGuides.size && !selectedGuides.has(guide)) continue
  const source = await readFile(new URL(`../docs/GUIDE/${filename}`, import.meta.url), 'utf8')
  const blocks = [...source.matchAll(/```javascript\n([\s\S]*?)\n```/g)].map(match => match[1])
  assert.equal(blocks.length, blockCount, `${guide}: review changed executable blocks`)
  const selectedModes = process.env.JSON_REST_API_STORAGE ? modes.filter(mode => mode === 'none' || mode === storageMode.mode) : modes
  for (const mode of selectedModes) {
    const database = mode === 'none' ? null : await createTestDatabase()
    const knex = database?.knex
    try {
      const api = new JsonRestApi({ name: `guide-${guide}-${mode}` })
      await api.use(library.RestApiPlugin)
      if (mode === 'anyapi') {
        await ensureAnyApiSchema(knex)
        await api.use(library.RestApiAnyapiKnexPlugin, { knex, tenantId: 'guide' })
      } else if (knex) await api.use(library.RestApiKnexPlugin, { knex })
      const bindings = {
        api,
        console: { log () {} },
        RestApiValidationError: library.RestApiValidationError,
        RestApiResourceError: library.RestApiResourceError,
        AutoFilterPlugin: library.AutoFilterPlugin,
        createSystemContext: library.createSystemContext,
        JsonRestApi,
        RestApiPlugin: library.RestApiPlugin,
        fastify,
        FastifyPlugin: library.FastifyPlugin,
        QueryProjectionsPlugin: library.QueryProjectionsPlugin,
        RowPolicyPlugin: library.RowPolicyPlugin
      }
      const code = `${blocks.join('\n').replace(/^import .*\n/gm, '')}\nreturn { ${names} }`
      const runExample = new AsyncFunction(...Object.keys(bindings), code)
      const result = await runExample(...Object.values(bindings))
      const namesOf = collection => collection.data.map(record => record.name)
      if (guide === 'policies') {
        assert.deepEqual(result.acmePage.data.map(record => record.attributes.title), ['Alpha'])
        assert.equal(result.acmePage.meta.pagination.total, 2)
        assert.deepEqual(result.otherPage.data.map(record => record.title), ['Other workspace'])
        assert.deepEqual(result.deniedPage.data, [])
        assert.deepEqual(api.rowPolicies.getScopeConfig('documents'), { policy: 'workspaceMember', source: 'registry' })
        assert.deepEqual(api.rowPolicies.getConfig(), { policies: ['workspaceMember'] })
      } else if (guide === 'projections') {
        assert.equal(result.jane.full_name, 'Jane Doe')
        assert.deepEqual(result.sparse.data.attributes, { first_name: 'Jane', full_name: 'Jane Doe' })
        assert.deepEqual(result.firstPage.data.map(record => record.attributes.full_name), ['Jane Doe', 'Jane Smith'])
        assert.deepEqual(result.nextPage.data.map(record => record.attributes.full_name), ['John Adams'])
        assert.deepEqual(result.included.included[0].attributes, { full_name: 'Jane Doe' })
      } else if (guide === 'fastify') {
        assert.equal(result.createdResponse.statusCode, 201)
        assert.equal(result.createdResponse.headers['content-type'], 'application/vnd.api+json')
        assert.equal(result.createdResponse.json().data.attributes.title, 'Fastify example')
        assert.equal(result.listResponse.statusCode, 200)
        assert.equal(result.listResponse.json().meta.pagination.total, 1)
        assert.equal(result.invalidResponse.statusCode, 422)
        assert.ok(result.invalidResponse.json().errors.length)
        assert.equal(result.malformedResponse.statusCode, 400)
        assert.ok(result.malformedResponse.json().errors.length)
        const remaining = await api.resources.books.query({})
        assert.equal(remaining.data.length, 1)
      } else if (guide === 'many-row') {
        assert.deepEqual(result.created.data.map(record => [record.title, record.stock]), [['Alpha', 3], ['Beta', 0]])
        assert.equal(result.restocked.data.length, 2)
        assert.deepEqual(result.updated.data, result.created.data.map(record => ({ type: 'books', id: String(record.id) })))
        assert.equal(result.emptied.data.length, 1)
        assert.equal(result.invalidRow.details.index, 1)
        assert.deepEqual(result.deleted.data, [{ type: 'books', id: String(result.created.data[1].id) }])
        const stock = Object.fromEntries(result.remaining.data.map(record => [record.title, record.stock]))
        assert.deepEqual(stock, { 'Alpha, 2nd edition': 9, Gamma: 0 })
      } else if (guide === 'scoped-reads') {
        assert.deepEqual(result.acmeCategories.data.map(record => record.name), ['General', 'Acme only'])
        assert.deepEqual(result.otherCategories.data.map(record => record.name), ['General'])
        assert.equal(result.sharedEdit.subtype, 'forbidden')
        assert.deepEqual(result.byState.map(row => [row.state, Number(row.total)]), [['done', 1], ['queued', 2]])
        assert.deepEqual(result.everyJob.data.map(record => record.title), ['Resize images', 'Send digest', 'Rebuild index'])
        assert.deepEqual(result.claimed.map(record => record.title), ['Resize images'])
        assert.equal(result.locked.state, 'running')
        assert.equal(result.locked.lock_version, 1)
        assert.equal(result.outsideTransaction.name, 'RestApiLockOutsideTransactionError')
        assert.equal(result.everyOwner.data.length, 4)
        assert.equal(result.forged.code, 'REST_API_SYSTEM_CONTEXT_FORGED')
      } else if (guide === 'temporal') {
        assert.equal(result.januaryArticle.publishedDate, '2024-01-15')
        assert.equal(result.januaryArticle.createdAt, '2024-01-15T14:30:00.000Z')
        assert.equal(result.januaryArticle.dailyPostTime, '14:30:00')
        assert.equal(result.januaryArticle.publishedEpoch, 1705329000000)
        assert.deepEqual(result.onDate.data.map(record => record.title), ['January'])
        assert.deepEqual(result.inJanuary.data.map(record => record.title), ['January'])
      } else if (guide === 'service') {
        assert.deepEqual(result.availability, { sku: 'BOOK-1', available: true })
        const catalog = result.serviceApi.resources.catalog
        await assert.rejects(catalog.lookupAvailability({ sku: 'BOOK-1' }), error => error instanceof library.RestApiResourceError && error.subtype === 'forbidden' && /Availability access denied/.test(error.message))
        await assert.rejects(catalog.lookupAvailability({ sku: '' }, { auth: { canCheckAvailability: true } }), error => error instanceof library.RestApiValidationError && /sku is required/.test(error.message))
        assert.deepEqual(await catalog.lookupAvailability({ sku: 'BOOK-2' }, { auth: { canCheckAvailability: true } }), { sku: 'BOOK-2', available: false })
        assert.equal(result.serviceApi.knex, undefined)
      } else if (guide === 'updates') {
        assert.equal(result.patched.data.attributes.note, 'Keep me')
        assert.equal(result.patched.data.attributes.title, 'Second edition')
        assert.deepEqual(result.patched.data.relationships.publisher.data, { type: 'publishers', id: result.publisher.id })
        assert.ok(result.incompletePutError.cause instanceof library.RestApiValidationError)
        assert.equal(result.incompletePutError.transactionOutcome, 'rolledBack')
        assert.equal(result.afterRejectedPut.title, 'Second edition')
        assert.equal(result.replaced.data.attributes.note, null)
        assert.equal(result.replaced.data.attributes.title, 'Third edition')
        const members = [{ type: 'books', id: result.book.id }]
        assert.deepEqual(result.retainedBooks.data, members)
        assert.deepEqual(result.clearedBooks.data, [])
        assert.equal(result.detachedBook.title, 'Third edition')
        assert.equal(Object.hasOwn(result.detachedBook, 'publisher'), false)
        assert.deepEqual(result.reattachedBooks.data, members)
        assert.equal(result.unchangedPublisher.name, 'Empty Press')
      } else if (guide === 'plugins') {
        assert.deepEqual(result.authorDescription, { scopeName: 'authors', enabled: true })
        assert.equal(result.createdAuthor.name, 'Ada')
        assert.equal((await api.resources.authors.get({ id: result.createdAuthor.id, format: 'plain' })).name, 'Ada')
        assert.deepEqual(result.publisherDescription, { scopeName: 'publishers', enabled: false })
      } else if (guide === 'autofilter') {
        // Every scoped read filters by the owner field, so the guide gives it an index.
        if (mode === 'anyapi') assert.match(api.resources.projects.vars.schemaInfo.descriptor.fields.workspace_id.slot, /^indexed_string_\d+$/)
        assert.equal(result.acmeProject.workspace_id, 'acme')
        assert.equal(result.acmePage.meta.pagination.total, 1)
        assert.deepEqual(result.acmePage.data.map(record => record.attributes.name), ['Roadmap'])
        assert.equal(result.replacedProject.workspace_id, 'acme')
        assert.equal(result.replacedProject.name, 'Updated roadmap')
        assert.deepEqual(namesOf(result.otherPage), ['Other workspace'])
        await assert.rejects(api.resources.projects.post({ data: { name: 'Mismatch', workspace_id: 'other' } }, { session: { workspaceId: 'acme' } }), error => error.cause instanceof library.RestApiValidationError && error.transactionOutcome === 'rolledBack')
        await assert.rejects(api.resources.projects.query({}), { code: 'REST_API_AUTOFILTER_CONTEXT' })
        const after = await api.resources.projects.query({}, { session: { workspaceId: 'acme' } })
        assert.deepEqual(namesOf(after), ['Updated roadmap'])
      } else if (guide === 'hooks') {
        assert.equal(result.fullNote.title, 'First note')
        assert.deepEqual(result.fullEvents, ['validate:post', 'write:post', 'read:get', 'finish:post', 'commit:post'])
        assert.deepEqual(result.minimalEvents, ['validate:post', 'write:post', 'finish:post', 'commit:post'])
        assert.deepEqual(result.minimalNote, { type: 'notes', id: result.minimalNote.id })
        assert.ok(result.minimalNote.id)
        assert.equal(result.noteContext.savedNoteId, result.fullNote.id)
        assert.equal(result.editedNote.title, 'Edited note')
        assert.deepEqual(result.permissionContext.notePermissions, { canEdit: true })
        assert.equal(result.lookupsAfterEdit, 1)
        assert.equal(result.editableNote.canEdit, true)
        assert.equal(result.readOnlyNote.canEdit, false)
        assert.equal(result.notificationsBeforeCommit, 0)
        assert.deepEqual(result.notificationsAfterCommit, [{ id: result.fullNote.id, title: 'Ready to share' }])
        const sparse = await api.resources.notes.get({
          id: result.fullNote.id, queryParams: { fields: { notes: 'title' } }
        }, { auth: { userId: 'editor' } })
        assert.deepEqual(sparse, { id: result.fullNote.id, title: 'Ready to share' })
        const deniedContext = { auth: { userId: 'reader' } }
        await assert.rejects(api.resources.notes.patch({
          id: result.fullNote.id, data: { title: 'Denied edit' }
        }, deniedContext), error => error.cause instanceof library.RestApiResourceError && error.subtype === 'forbidden' && error.transactionOutcome === 'rolledBack')
        assert.deepEqual(deniedContext.notePermissions, { canEdit: false })
        // The recipe gates every edit, not PATCH alone.
        const forbidden = error => error.cause instanceof library.RestApiResourceError && error.subtype === 'forbidden' && error.transactionOutcome === 'rolledBack'
        await assert.rejects(api.resources.notes.put({ id: result.fullNote.id, data: { title: 'Denied replace' } }, { auth: { userId: 'reader' } }), forbidden)
        await assert.rejects(api.resources.notes.delete({ id: result.fullNote.id }, { auth: { userId: 'reader' } }), forbidden)
        const cancellation = new Error('Cancel the notification example')
        await assert.rejects(api.transaction(async transaction => {
          await api.resources.notes.patch({
            id: result.fullNote.id, data: { title: 'Rolled back edit' }, transaction
          }, { auth: { userId: 'editor' } })
          throw cancellation
        }), error => error.cause === cancellation && error.transactionOutcome === 'rolledBack')
        assert.deepEqual(result.notifications, result.notificationsAfterCommit)
        assert.equal((await api.resources.notes.get({ id: result.fullNote.id })).title, 'Ready to share')
        const stored = await api.resources.notes.get({ id: result.minimalNote.id })
        assert.equal(stored.title, 'Second note')
      } else if (guide === 'transformations') {
        assert.equal(result.created.name, 'WIDGET')
        assert.equal(result.created.code, 'W01:WIDGET')
        assert.equal(result.created.marginPercent, 75)
        assert.equal(result.created.previewLabel, 'Preview')
        assert.equal(Object.hasOwn(result.fetched, 'previewLabel'), false)
        for (const field of ['cost', 'profit', 'privateNote']) assert.equal(Object.hasOwn(result.fetched, field), false)
        assert.deepEqual(result.marginOnly, { id: result.created.id, marginPercent: 75 })
        assert.deepEqual(result.selectedCost, { id: result.created.id, cost: 5 })
        assert.deepEqual(result.included.products[0], { id: result.created.id, code: 'W01:WIDGET', marginPercent: 75 })
        assert.deepEqual(result.minimal, { type: 'products', id: result.created.id })
        assert.equal(result.afterPriceChange.marginPercent, 80)
        const adapter = api.knex.helpers.getStorageAdapter('products')
        const stored = await adapter.buildBaseQuery().select({ storedName: adapter.translateColumn('name'), storedCode: adapter.translateColumn('code') }).first()
        assert.deepEqual(stored, { storedName: 'Widget', storedCode: 'W01' })
        await assert.rejects(api.resources.products.post({ data: { name: 'Rejected', code: 'R', price: 1, cost: 0, previewLabel: 'x'.repeat(21) } }), error => error.cause instanceof library.RestApiValidationError && error.transactionOutcome === 'rolledBack' &&
          // The guide's refusal names the input path, which HTTP answers as /data/attributes/previewLabel.
          error.cause.details.violations.length === 1 && error.cause.details.violations[0].field === 'data.attributes.previewLabel')
      } else if (guide === 'relationship-urls') {
        assert.equal(result.linkage.data.length, 2)
        assert.deepEqual(namesOf(result.related), ['Peter Straub', 'Stephen King'])
        assert.equal(result.replaced.data.length, 1)
        assert.deepEqual(result.empty.data, [])
        assert.equal(result.peterPublisher.name, 'Scribner')
        assert.equal(result.cleared.data, null)
      } else if (guide === 'search') {
        assert.equal(result.patched.code, 'DE')
        assert.equal(result.replaced.code, null)
        assert.equal(result.replaced.population, null)
        assert.deepEqual(namesOf(result.exact), ['France'])
        assert.deepEqual(namesOf(result.byCode), ['Germany'])
        assert.deepEqual(namesOf(result.contains), ['United Kingdom', 'United States'])
        assert.deepEqual(namesOf(result.range), ['France', 'Germany', 'United Kingdom'])
        assert.deepEqual(namesOf(result.allWords), ['United States'])
        assert.deepEqual(namesOf(result.custom), ['Austria', 'United States'])
        assert.deepEqual(namesOf(result.page), ['Austria', 'France'])
        assert.equal(result.page.meta.pagination.total, 5)
        assert.equal(Object.hasOwn(result.page.data[0], 'population'), false)
      } else {
        assert.deepEqual(namesOf(result.defaultPage), ['Austria', 'France'])
        assert.equal(result.defaultPage.meta.pagination.hasMore, true)
        assert.equal(result.defaultPage.meta.pagination.total, undefined)
        assert.ok(result.defaultPage.links.next)
        assert.deepEqual(namesOf(result.numbered), ['Germany', 'Italy'])
        assert.deepEqual(result.numbered.meta.pagination, { page: 2, pageSize: 2, pageCount: 3, total: 5, hasMore: true })
        assert.deepEqual(result.emptyPage.data, [])
        assert.deepEqual(namesOf(result.firstCursorPage), ['Austria', 'France'])
        assert.deepEqual(namesOf(result.secondCursorPage), ['Germany', 'Italy'])
        assert.equal(result.firstCursorPage.meta.pagination.total, undefined)
        assert.deepEqual(result.sparse.data.map(record => record.code), ['AT', 'FR'])
        assert.deepEqual(result.nextSparse.data.map(record => record.code), ['DE', 'IT'])
        assert.equal(Object.hasOwn(result.sparse.data[0], 'name'), false)
      }
      console.log(`Literal ${guide} guide passed: ${mode} / ${mode === 'none' ? 'no database' : databaseClient}`)
    } finally { await database?.close() }
  }
}

const codeBlocks = (source, language) => [...source.matchAll(new RegExp(`\`\`\`${language}\\n([\\s\\S]*?)\\n\`\`\``, 'g'))].map(match => match[1])

// Chapter 24: the runnable Express example's preflight, and the 403 document for a disallowed origin.
if (!selectedGuides.size || selectedGuides.has('cors')) {
  const source = await readFile(new URL('../docs/GUIDE/24-cors.md', import.meta.url), 'utf8')
  const blocks = codeBlocks(source, 'js')
  assert.equal(blocks.length, 4, 'The CORS guide keeps its Express example, Fastify swap, wildcard and predicate blocks')
  assert.ok(blocks[0].includes('app.listen(3000)'), 'The Express example listens on 3000, which the check rebinds to a free port')
  const code = blocks[0].replace(/^import .*\n/gm, '').replace('app.listen(3000)', "app.listen(0, '127.0.0.1')")
  const { api, server, db } = await new AsyncFunction('JsonRestApi', 'RestApiPlugin', 'RestApiKnexPlugin', 'ExpressPlugin', 'CorsPlugin', 'express', 'knex', `${code}\nreturn { api, server, db }`)(
    JsonRestApi, library.RestApiPlugin, library.RestApiKnexPlugin, library.ExpressPlugin, library.CorsPlugin, express, knexLib
  )
  try {
    if (!server.listening) await once(server, 'listening')
    const url = `http://127.0.0.1:${server.address().port}/api/countries`
    const preflight = await fetch(url, { method: 'OPTIONS', headers: { Origin: 'https://app.example.com', 'Access-Control-Request-Method': 'POST' } })
    assert.ok(preflight.status < 300, `preflight status ${preflight.status}`)
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://app.example.com')
    assert.equal(preflight.headers.get('access-control-max-age'), '600')
    assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true')
    const denied = await fetch(url, { method: 'OPTIONS', headers: { Origin: 'https://evil.example.com', 'Access-Control-Request-Method': 'POST' } })
    assert.equal(denied.status, 403)
    assert.equal(denied.headers.get('access-control-allow-origin'), null)
    assert.deepEqual(await denied.json(), JSON.parse(codeBlocks(source, 'json')[0]))
    assert.equal(api.vars.cors.maxAge, 600)
    console.log('Literal cors guide passed: knex / better-sqlite3')
  } finally {
    server.close()
    await db.destroy()
  }
}

// Chapter 31: the setup and resource calls, on table storage as the setup installs it.
if (!selectedGuides.size || selectedGuides.has('positioning')) {
  const source = await readFile(new URL('../docs/GUIDE/31-positioning.md', import.meta.url), 'utf8')
  const blocks = codeBlocks(source, 'javascript')
  assert.equal(blocks.length, 3, 'The positioning guide keeps its setup, lock-table and resource-call blocks')
  const database = await createTestDatabase()
  try {
    // The plugin creates its lock table itself, so the provisioning block (blocks[1]) is not run.
    const code = `${[blocks[0], blocks[2]].join('\n').replace(/^import .*\n/gm, '')}\nreturn { api, first, last }`
    const { api, first, last } = await new AsyncFunction('JsonRestApi', 'RestApiPlugin', 'RestApiKnexPlugin', 'PositioningPlugin', 'knex', code)(
      JsonRestApi, library.RestApiPlugin, library.RestApiKnexPlugin, PositioningPlugin, database.knex
    )
    const ordered = await api.resources.tasks.query({ queryParams: { filters: { status: 'todo' }, sort: ['position'] } })
    assert.deepEqual(ordered.data.map(task => task.title), ['Last task', 'First task', 'Middle task'])
    assert.ok(first.id && last.id)
    assert.ok(await hasKnexTableIndex(database.knex, 'tasks', 'idx_tasks_positioning'), 'The positioning guide creates its index with the table')
    console.log(`Literal positioning guide passed: knex / ${databaseClient}`)
  } finally { await database.close() }
}
