import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
import { JsonRestApi, RestApiPlugin, RestApiKnexPlugin, ExpressPlugin } from '../index.js'
import { introspectKnexTableSnapshot } from '../plugins/core/lib/dbIntrospection.js'
import knexLib from 'knex'
import express from 'express'

const javascriptBlocks = async file => {
  const source = await readFile(new URL(file, import.meta.url), 'utf8')
  return [...source.matchAll(/```javascript\n([\s\S]*?)\n```/g)].map(match => match[1])
}
const blocks = await javascriptBlocks('../docs/QUICKSTART.md')
assert.equal(blocks.length, 3)
// Use an allocated port; every other executable statement comes from the guide.
const code = blocks.join('\n').replace(/^import .*\n/gm, '').replace('app.listen(3000,', 'app.listen(0,')
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
const closeServer = server => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
let database
let state
try {
  state = await new AsyncFunction('JsonRestApi', 'knexLib', 'express', 'RestApiPlugin', 'RestApiKnexPlugin', 'ExpressPlugin', `${code}\nreturn { server, shutdown, publisher, author, found, withAuthors, updated, document }`)(
    JsonRestApi, options => { database = knexLib(options); return database }, express, RestApiPlugin, RestApiKnexPlugin, ExpressPlugin
  )
  assert.equal(state.found.data.length, 1)
  assert.equal(state.found.data[0].name, 'George')
  assert.deepEqual(state.found.meta.pagination, { page: 1, pageSize: 10, pageCount: 1, total: 1, hasMore: false })
  assert.equal(state.withAuthors.authors[0].name, 'George')
  assert.deepEqual(state.updated, { type: 'authors', id: state.author.id })
  assert.equal(state.document.data.attributes.name, 'Oxford University Press')
  // The publisher include reads authors by publisher_id, which the guide says createKnexTable indexes.
  const authorIndexes = (await introspectKnexTableSnapshot(database, { tableName: 'authors', idColumn: 'id' })).indexes
  assert.ok(authorIndexes.some(index => index.columns[0] === 'publisher_id'), JSON.stringify(authorIndexes))
  if (!state.server.listening) await once(state.server, 'listening')
  const base = `http://127.0.0.1:${state.server.address().port}/api`
  for (const path of [
    '/publishers', '/publishers/1?include=authors',
    '/authors?filter[nameContains]=Georg', '/authors?fields[authors]=name,surname',
    '/publishers?page[number]=1&page[size]=10', '/authors?sort=-surname'
  ]) {
    const response = await fetch(`${base}${path}`)
    assert.equal(response.status, 200, path)
    const document = await response.json()
    assert.ok(document.data)
    if (path.includes('include=')) assert.equal(document.included[0].attributes.name, 'George')
    if (path.includes('filter[')) assert.equal(document.data.length, 1)
    if (path.includes('fields[')) assert.deepEqual(Object.keys(document.data[0].attributes).sort(), ['name', 'surname'])
    if (path.includes('page[')) assert.equal(document.meta.pagination.total, 2)
  }
  const headers = { 'Content-Type': 'application/vnd.api+json' }
  const created = await fetch(`${base}/authors`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ data: { type: 'authors', attributes: { name: 'Jane', surname: 'Austen' }, relationships: { publisher: { data: { type: 'publishers', id: '1' } } } } })
  })
  assert.equal(created.status, 201)
  const { data } = await created.json()
  assert.equal(data.id, '2')
  const patched = await fetch(`${base}/authors/${data.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ data: { type: 'authors', id: data.id, attributes: { surname: 'Austen (1775-1817)' } } })
  })
  assert.equal(patched.status, 200)
  assert.equal((await patched.json()).data.attributes.surname, 'Austen (1775-1817)')
  assert.equal((await fetch(`${base}/authors/${data.id}`, { method: 'DELETE' })).status, 204)
  assert.equal((await fetch(`${base}/authors/${data.id}`)).status, 404)
  console.log('Quickstart literal setup, programmatic calls, server and HTTP CRUD passed')
} finally {
  if (state) {
    process.removeListener('SIGINT', state.shutdown)
    process.removeListener('SIGTERM', state.shutdown)
    await closeServer(state.server)
  }
  if (database) await database.destroy()
}

// The README quick start is the package's front page; run it too, refusing any Knex warning.
const readmeBlocks = await javascriptBlocks('../README.md')
assert.equal(readmeBlocks.length, 1)
assert.match(readmeBlocks[0], /app\.listen\(3000,/)
const readmeCode = readmeBlocks[0].replace(/^import .*\n/gm, '').replace('app.listen(3000,', 'const server = app.listen(0,')
const knexWarnings = []
let readmeDatabase
let readmeServer
try {
  readmeServer = await new AsyncFunction('JsonRestApi', 'knexLib', 'express', 'RestApiPlugin', 'RestApiKnexPlugin', 'ExpressPlugin', `${readmeCode}\nreturn server`)(
    JsonRestApi,
    options => { readmeDatabase = knexLib({ ...options, log: { warn: message => knexWarnings.push(message) } }); return readmeDatabase },
    express, RestApiPlugin, RestApiKnexPlugin, ExpressPlugin
  )
  assert.deepEqual(knexWarnings, [])
  if (!readmeServer.listening) await once(readmeServer, 'listening')
  const base = `http://127.0.0.1:${readmeServer.address().port}/api`
  const created = await fetch(`${base}/authors`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/vnd.api+json' },
    body: JSON.stringify({ data: { type: 'authors', attributes: { name: 'Jane', surname: 'Austen' } } })
  })
  assert.equal(created.status, 201)
  const listed = await fetch(`${base}/authors`)
  assert.equal(listed.status, 200)
  assert.equal((await listed.json()).data[0].attributes.surname, 'Austen')
  assert.deepEqual(knexWarnings, [])
  console.log('README quick start passed without Knex warnings')
} finally {
  if (readmeServer) await closeServer(readmeServer)
  if (readmeDatabase) await readmeDatabase.destroy()
}
