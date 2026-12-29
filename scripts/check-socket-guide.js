import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { JsonRestApi, RestApiPlugin, RestApiKnexPlugin, ExpressPlugin, SocketIOPlugin } from '../index.js'
import express from 'express'
import knex from 'knex'
import { io } from 'socket.io-client'
import { waitForSocketEvent, installSocketBarrier, drainSocketEvents } from '../tests/helpers/socketio.js'

const source = await readFile(new URL('../docs/GUIDE/28-socketio.md', import.meta.url), 'utf8')
const setup = [...source.matchAll(/```js\n([\s\S]*?)\n```/g)].find(match => match[1].includes("name: 'socket-example'"))?.[1]
assert.ok(setup, 'The guide must retain its complete public setup example')
assert.equal(setup.split('server.listen(3000)').length, 2, 'The setup listens once on 3000, which the check rebinds to a free port')
const code = setup.replace(/^import .*\n/gm, '').replace('server.listen(3000)', "server.listen(0, '127.0.0.1')")
const anonymous = 'auth: { requireAuth: false }, '
assert.equal(code.split(anonymous).length, 2, 'The public setup admits anonymous sockets explicitly')
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
const start = async (setupCode, opened) => {
  const started = await new AsyncFunction('JsonRestApi', 'express', 'knex', 'createServer', 'RestApiPlugin', 'RestApiKnexPlugin', 'ExpressPlugin', 'SocketIOPlugin', `${setupCode}\nreturn { api, server }`)(
    JsonRestApi, express, config => { const db = knex(config); opened.database = db; return db }, createServer, RestApiPlugin, RestApiKnexPlugin, ExpressPlugin, SocketIOPlugin
  )
  if (!started.server.listening) await once(started.server, 'listening')
  return started
}
const client = server => io(`http://127.0.0.1:${server.address().port}`, { path: '/api/socket.io', transports: ['websocket'], reconnection: false, autoConnect: false })
const stop = async (started, opened) => {
  try {
    if (started?.api.io) await new Promise(resolve => started.api.io.close(resolve))
    else if (started?.server.listening) await new Promise(resolve => started.server.close(resolve))
  } finally { await opened.database?.destroy() }
}
const opened = {}
let state, socket
try {
  state = await start(code, opened)
  installSocketBarrier(state.api.io)
  socket = client(state.server)
  const connected = waitForSocketEvent(socket, 'connect', 5000, 'connect_error')
  socket.connect()
  await connected
  const subscription = { resource: 'countries', subscriptionId: 'country-list', filters: { name: 'Australia' } }
  const subscribed = await socket.timeout(5000).emitWithAck('subscribe', subscription)
  assert.equal(subscribed.success, true)
  assert.equal(subscribed.data.subscriptionId, 'country-list')
  assert.equal(subscribed.data.status, 'active')
  assert.equal((await socket.timeout(5000).emitWithAck('subscribe', subscription)).error.code, 'SUBSCRIPTION_EXISTS')
  const changes = []
  socket.on('subscription.update', change => changes.push(change))
  const countries = state.api.resources.countries
  const country = await countries.post({ data: { name: 'Australia' } })
  await drainSocketEvents(socket)
  assert.equal(changes.length, 1)
  assert.equal(changes[0].type, 'resource.created')
  assert.equal(changes[0].id, country.id)
  assert.equal(changes[0].subscriptionId, 'country-list')
  await countries.post({ data: { name: 'Canada' } })
  await drainSocketEvents(socket)
  assert.equal(changes.length, 1, 'A nonmatching write must not notify this subscription')
  await countries.patch({ id: country.id, data: { name: 'New Zealand' } })
  await drainSocketEvents(socket)
  assert.equal(changes.at(-1).type, 'resource.updated')
  assert.equal(changes.length, 2, 'Leaving the filtered result must notify')
  await countries.patch({ id: country.id, data: { name: 'Australia' } })
  await drainSocketEvents(socket)
  assert.equal(changes.length, 3, 'Entering the filtered result must notify')
  await countries.delete({ id: country.id })
  await drainSocketEvents(socket)
  assert.equal(changes.length, 4)
  assert.equal(changes.at(-1).type, 'resource.deleted')
  assert.deepEqual(changes.at(-1).deletedRecord, { id: country.id })
  assert.equal((await socket.timeout(5000).emitWithAck('unsubscribe', { subscriptionId: 'country-list' })).success, true)
  await countries.post({ data: { name: 'Australia' } })
  await drainSocketEvents(socket)
  assert.equal(changes.length, 4)
  const restored = await socket.timeout(5000).emitWithAck('restore-subscriptions', { subscriptions: [subscription] })
  assert.deepEqual(restored.restored, ['country-list'])
  assert.deepEqual(restored.failed, [])
  const refused = await socket.timeout(5000).emitWithAck('subscribe', { resource: 'countries', filters: { missing: 1 } })
  assert.deepEqual(refused.error, { code: 'INVALID_FILTERS', message: "Unknown filter 'missing'" })
} finally {
  socket?.disconnect()
  await stop(state, opened)
}

// Without the explicit option, the same setup refuses a socket nothing authenticates.
const strictOpened = {}
let strict, anonymousSocket
try {
  strict = await start(code.replace(anonymous, ''), strictOpened)
  anonymousSocket = client(strict.server)
  const refusal = waitForSocketEvent(anonymousSocket, 'connect_error', 5000)
  anonymousSocket.connect()
  const refused = await refusal
  assert.equal(refused.message, 'Authentication required')
  assert.deepEqual(refused.data, { code: 'AUTHENTICATION_REQUIRED' })
  console.log('Literal Socket.IO server guide passed: subscription, filtered changes, deletion, unsubscribe, restore, refusals and the requireAuth default')
} finally {
  anonymousSocket?.disconnect()
  await stop(strict, strictOpened)
}
