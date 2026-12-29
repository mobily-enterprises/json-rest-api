import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createWebSocketApi, closeWebSocketApi } from './fixtures/api-configs.js'
import { createJsonApiDocument } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { closeSockets, connectSocket, installSocketBarrier, drainSocketEvents, waitForSocketEvent } from './helpers/socketio.js'

// The statements subscription matching adds to writes, on every database the native runner selects.
describe(`Socket.IO subscription match costs (${storageMode.mode})`, () => {
  let fixture, api, server

  before(async () => {
    fixture = await createConformanceFixture({
      createApi: async (knex, options) => {
        const result = await createWebSocketApi(knex, options)
        server = result.server
        return result.api
      },
      apiOptions: {
        socketio: { auth: { authenticate: ({ socket }) => ({ userId: socket.handshake.auth.user, roles: ['user'] }) } }
      },
      tables: {
        bookAuthors: 'basic_book_authors', books: 'basic_books', authors: 'basic_authors', publishers: 'basic_publishers', countries: 'basic_countries'
      }
    })
    api = fixture.api
    installSocketBarrier(api.io)
  })

  after(async () => {
    closeSockets()
    try { await closeWebSocketApi(api, server) } finally { await fixture.close() }
  })

  beforeEach(async () => {
    closeSockets()
    await fixture.reset()
  })

  const connectAs = user => connectSocket(server, { auth: { user } })
  const subscribe = async (socket, resource, filters) => {
    const response = await socket.timeout(5000).emitWithAck('subscribe', { resource, filters })
    assert.ok(response.success, JSON.stringify(response))
    return response.data.subscriptionId
  }
  const listen = socket => {
    const events = []
    socket.on('subscription.update', event => events.push(event))
    return events
  }
  const seedBooks = async (count, title) => {
    const country = await api.resources.countries.post({ document: createJsonApiDocument('countries', { name: 'Cost Country', code: 'CC' }), format: 'jsonapi' })
    const created = await api.resources.books.postMany({
      data: Array.from({ length: count }, () => ({ title, country: country.data.id })), returning: 'minimal'
    })
    return created.data.map(item => String(item.id))
  }

  it('each distinct subscription adds two statements to a write, whatever the resource links', async () => {
    const [id, ...others] = await seedBooks(3, 'Cost')
    const ids = [id, ...others]
    const writes = {
      patch: () => api.resources.books.patch({ id, document: { data: { type: 'books', id, attributes: { title: 'Cost' } } }, format: 'jsonapi' }),
      patchWhereIds: () => api.resources.books.patchWhereIds({ ids, data: { title: 'Cost' } })
    }
    const measureWrites = async () => {
      const counted = {}
      for (const [name, write] of Object.entries(writes)) counted[name] = await fixture.measure(write)
      return counted
    }
    // The first writes may read metadata once; the baseline is a repeat.
    await measureWrites()
    const base = await measureWrites()
    const added = (counted, name) => counted[name].statements - base[name].statements

    // One subscriber, then 50 subscribers of distinct users with the same filters, then one more filter set.
    const sockets = [await connectAs('user-0')]
    const events = [listen(sockets[0])]
    await subscribe(sockets[0], 'books', { title: 'Cost' })
    const one = await measureWrites()
    for (let index = 1; index < 50; index++) {
      const socket = await connectAs(`user-${index}`)
      sockets.push(socket)
      events.push(listen(socket))
      await subscribe(socket, 'books', { title: 'Cost' })
    }
    const fifty = await measureWrites()
    await subscribe(sockets[0], 'books', { title: 'Other' })
    const fiftyOne = await measureWrites()

    for (const name of Object.keys(writes)) {
      assert.equal(added(one, name), 2, `${name}: one subscription; its statements:\n${one[name].sql.join('\n')}`)
      assert.equal(added(fifty, name), 2 * 50, `${name}: 50 distinct subscribers`)
      assert.equal(added(fiftyOne, name), 2 * 51, `${name}: 51 distinct subscriptions`)
    }
    for (const socket of sockets) await drainSocketEvents(socket)
    // Each of the three rounds sends user-0 one patch notification plus one per patchWhereIds row.
    assert.equal(events[0].length, 3 * (1 + ids.length))
    for (const received of events.slice(1)) assert.equal(received.length, 2 * (1 + ids.length))
  })

  it('a many-row write adds the same statements at 3 and at 300 rows', async () => {
    const socket = await connectAs('user-0')
    const events = listen(socket)
    const added = {}
    for (const count of [3, 300]) {
      await fixture.reset()
      const ids = await seedBooks(count, 'Batch')
      const write = () => api.resources.books.patchMany({ data: ids.map(id => ({ id, title: 'Batch' })) })
      await fixture.measure(write)
      const base = await fixture.measure(write)
      const subscriptionId = await subscribe(socket, 'books', { title: 'Batch' })
      const subscribed = await fixture.measure(write)
      await drainSocketEvents(socket)
      assert.equal(events.length, count, `${count} rows notify once each`)
      events.length = 0
      assert.equal((await socket.timeout(5000).emitWithAck('unsubscribe', { subscriptionId })).success, true)
      added[count] = subscribed.statements - base.statements
    }
    assert.deepEqual(added, { 3: 2, 300: 2 })
  })

  // Room fetches (fetchSockets calls) during `work`; with the Redis adapter each is a round trip to every server.
  const countFetches = async (t, work) => {
    let fetches = 0
    const original = api.io.in.bind(api.io)
    const counting = t.mock.method(api.io, 'in', (...args) => {
      const operator = original(...args)
      const fetch = operator.fetchSockets.bind(operator)
      operator.fetchSockets = () => { fetches++; return fetch() }
      return operator
    })
    try { await work() } finally { counting.mock.restore() }
    return fetches
  }

  it('a commit fetches the room once to deliver its notices, at 3 and at 300 changed rows', async t => {
    const socket = await connectAs('user-0')
    const events = listen(socket)
    const fetches = {}
    for (const count of [3, 300]) {
      await fixture.reset()
      const ids = await seedBooks(count, 'Fetch')
      const subscriptionId = await subscribe(socket, 'books', { title: 'Fetch' })
      const many = await countFetches(t, () => api.resources.books.patchMany({ data: ids.map(id => ({ id, title: 'Fetch' })) }))
      // Single writes in one transaction: each captures its candidates before its data call (one fetch each).
      const single = await countFetches(t, () => api.transaction(async transaction => {
        for (const id of ids) await api.resources.books.patch({ id, document: { data: { type: 'books', id, attributes: { title: 'Fetch' } } }, format: 'jsonapi', transaction })
      }))
      await drainSocketEvents(socket)
      assert.equal(events.length, 2 * count, `${count} rows notify once per write each`)
      events.length = 0
      assert.equal((await socket.timeout(5000).emitWithAck('unsubscribe', { subscriptionId })).success, true)
      fetches[count] = { many, single }
    }
    assert.deepEqual(fetches, { 3: { many: 2, single: 3 + 1 }, 300: { many: 2, single: 300 + 1 } })
  })

  // Resolves once the server has dropped `room`, as it does when the room's last socket leaves or disconnects.
  const roomGone = room => {
    const adapter = api.io.sockets.adapter
    if (!adapter.rooms.has(room)) return Promise.resolve()
    return new Promise(resolve => {
      const deleted = name => {
        if (name !== room) return
        adapter.off('delete-room', deleted)
        resolve()
      }
      adapter.on('delete-room', deleted)
    })
  }
  const unsubscribe = async (socket, subscriptionId) =>
    assert.equal((await socket.timeout(5000).emitWithAck('unsubscribe', { subscriptionId })).success, true)
  // One patch in a transaction: with a subscriber, one fetch to capture and one to deliver.
  const patchBook = (t, id, title) => countFetches(t, () => api.transaction(transaction =>
    api.resources.books.patch({ id, document: { data: { type: 'books', id, attributes: { title } } }, format: 'jsonapi', transaction })))

  it('a write fetches no room while nobody subscribes to its resource, at 3 and at 300 rows', async t => {
    await roomGone('books:updates')
    const sockets = [await connectAs('user-0'), await connectAs('user-1')]
    const events = sockets.map(listen)
    // A subscription to another resource holds another room only.
    await subscribe(sockets[0], 'authors', {})
    const fetches = {}
    for (const count of [3, 300]) {
      await fixture.reset()
      const ids = await seedBooks(count, 'Index')
      const writes = {
        many: () => api.resources.books.patchMany({ data: ids.map(id => ({ id, title: 'Index' })) }),
        single: () => api.transaction(async transaction => {
          for (const id of ids) await api.resources.books.patch({ id, document: { data: { type: 'books', id, attributes: { title: 'Index' } } }, format: 'jsonapi', transaction })
        })
      }
      const measure = async () => {
        const counted = {}
        for (const [name, write] of Object.entries(writes)) counted[name] = await countFetches(t, write)
        for (const socket of sockets) await drainSocketEvents(socket)
        return counted
      }
      const nobody = await measure()
      assert.deepEqual(events, [[], []], `${count} rows: nobody is notified`)
      const subscriptionIds = []
      for (const socket of sockets) subscriptionIds.push(await subscribe(socket, 'books', { title: 'Index' }))
      const subscribed = await measure()
      // Capture order: the patchMany's rows, then each single patch.
      for (const received of events) assert.deepEqual(received.map(event => event.id), [...ids, ...ids], `${count} rows notify in capture order`)
      for (const received of events) received.length = 0
      for (const [index, socket] of sockets.entries()) await unsubscribe(socket, subscriptionIds[index])
      fetches[count] = { nobody, subscribed }
    }
    const nobody = { many: 0, single: 0 }
    assert.deepEqual(fetches, {
      3: { nobody, subscribed: { many: 2, single: 3 + 1 } },
      300: { nobody, subscribed: { many: 2, single: 300 + 1 } }
    })
  })

  it('a room is fetched while any socket in it subscribes, and not once the last one leaves', async t => {
    await roomGone('books:updates')
    const [id] = await seedBooks(1, 'Shared')
    const first = await connectAs('user-0')
    const second = await connectAs('user-1')
    const [firstEvents, secondEvents] = [listen(first), listen(second)]
    const leaving = await subscribe(first, 'books', {})
    const kept = await subscribe(second, 'books', {})
    const dropped = await subscribe(second, 'books', { title: 'Shared' })
    await unsubscribe(first, leaving)
    await unsubscribe(second, dropped)
    assert.equal(await patchBook(t, id, 'Shared'), 2, 'the second socket still subscribes')
    await drainSocketEvents(first)
    await drainSocketEvents(second)
    assert.deepEqual([firstEvents.map(event => event.subscriptionId), secondEvents.map(event => event.subscriptionId)], [[], [kept]])
    const gone = roomGone('books:updates')
    second.disconnect()
    await gone
    assert.equal(await patchBook(t, id, 'Shared'), 0, 'the last subscriber disconnected')
    await drainSocketEvents(first)
    assert.deepEqual(firstEvents, [])
  })

  it('a reconnected socket that restores its subscription is fetched and notified again', async t => {
    await roomGone('books:updates')
    const [id] = await seedBooks(1, 'Again')
    const socket = await connectAs('user-0')
    const events = listen(socket)
    const subscriptionId = await subscribe(socket, 'books', { title: 'Again' })
    assert.equal(await patchBook(t, id, 'Again'), 2)
    await drainSocketEvents(socket)
    const gone = roomGone('books:updates')
    socket.disconnect()
    await gone
    assert.equal(await patchBook(t, id, 'Again'), 0, 'while disconnected')
    const connected = waitForSocketEvent(socket, 'connect', 3000, 'connect_error')
    socket.connect()
    await connected
    const restored = await socket.timeout(5000).emitWithAck('restore-subscriptions', { subscriptions: [{ resource: 'books', filters: { title: 'Again' }, subscriptionId }] })
    assert.deepEqual([restored.restored, restored.failed], [[subscriptionId], []])
    assert.equal(await patchBook(t, id, 'Again'), 2, 'after the restore')
    await drainSocketEvents(socket)
    assert.deepEqual(events.map(event => [event.id, event.subscriptionId]), [[id, subscriptionId], [id, subscriptionId]])
  })

  it('a write costs the same statements with 1 and 50 identical subscriptions', async () => {
    const socket = await connectAs('test-user')
    const [id] = await seedBooks(1, 'Cost')
    const notifications = listen(socket)
    const subscribeTimes = async count => {
      for (let index = 0; index < count; index++) await subscribe(socket, 'books', { title: 'Cost' })
    }
    // A single patch and a many-row patch that keep the book in the filter.
    const writes = async () => {
      const counted = {}
      for (const [name, write] of [
        ['patch', () => api.resources.books.patch({ id, document: { data: { type: 'books', id, attributes: { title: 'Cost' } } }, format: 'jsonapi' })],
        ['patchWhereIds', () => api.resources.books.patchWhereIds({ ids: [id], data: { title: 'Cost' } })]
      ]) counted[name] = (await fixture.measure(write)).statements
      await drainSocketEvents(socket)
      const delivered = new Set(notifications.map(item => item.subscriptionId)).size
      const total = notifications.length
      notifications.length = 0
      return { counted, delivered, total }
    }

    await subscribeTimes(1)
    const one = await writes()
    await subscribeTimes(49)
    const fifty = await writes()
    assert.deepEqual([one.delivered, one.total], [1, 2])
    assert.deepEqual([fifty.delivered, fifty.total], [50, 100], 'every subscription is still notified of each write')
    assert.deepEqual(fifty.counted, one.counted)
  })

  it('an upsert that merges a row costs the same statements with 1 and 50 identical subscriptions', async () => {
    const socket = await connectAs('test-user')
    // Books, which have no unique field: MySQL and MariaDB refuse an AnyAPI upsert of a resource with one, such as countries.
    const country = (await api.resources.countries.post({ document: createJsonApiDocument('countries', { name: 'Cost Country', code: 'CC' }), format: 'jsonapi' })).data.id
    const created = await api.resources.books.postMany({ data: [{ title: 'Cost', country }], returning: 'minimal' })
    const id = String(created.data[0].id)
    const notifications = listen(socket)
    const subscribeTimes = async count => {
      for (let index = 0; index < count; index++) await subscribe(socket, 'books', { title: 'Cost' })
    }
    const upsert = async () => {
      const { statements } = await fixture.measure(() =>
        api.resources.books.postMany({ data: [{ id, title: 'Cost', country }], onConflict: { keys: ['id'], action: 'merge' } }))
      await drainSocketEvents(socket)
      const delivered = new Set(notifications.map(item => item.subscriptionId)).size
      notifications.length = 0
      return { statements, delivered }
    }

    // The first upsert also reads the unique indexes that cover its conflict keys.
    await upsert()
    await subscribeTimes(1)
    const one = await upsert()
    await subscribeTimes(49)
    const fifty = await upsert()
    assert.deepEqual([one.delivered, fifty.delivered], [1, 50], 'every subscription is notified of the merge')
    assert.equal(fifty.statements, one.statements)
  })
})
