import { describe, it, before, beforeEach, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import knexLib from 'knex'
import { createWebSocketApi, closeWebSocketApi } from './fixtures/api-configs.js'
import { causesOf, cleanTables, createJsonApiDocument, createRelationship, resourceIdentifier } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { closeSockets, connectSocket, installSocketBarrier, drainSocketEvents, waitForSocketEvent } from './helpers/socketio.js'

for (const transport of ['websocket', 'polling']) {
  describe(`Real Socket.IO ${transport} contracts (${storageMode.mode})`, { timeout: 20000 }, () => {
    // Checks that do not depend on the transport run once, over websocket; polling repeats only what it carries.
    const onceIt = (name, fn) => it(name, { skip: transport !== 'websocket' && 'transport-independent: proved over websocket' }, fn)
    let api, server, knex, denyQuery, failFinish, subscriptionGate, gateEntered, authFailure, authHookFailure, observedAuthFailure
    const commits = []
    let diagnosticFailureKind, rejectNotification, resourceFailure, failAdmissionLog, failDiagnosticLog, rejectDiagnosticLog, rejectAuth
    let nullSubscriptionContext
    const diagnosticEvents = []
    const captureDiagnostic = (...args) => {
      if (failDiagnosticLog && String(args[0]).includes(failDiagnosticLog)) throw new Error('Authentication diagnostic sink failed')
      if (rejectDiagnosticLog && String(args[0]).includes(rejectDiagnosticLog)) return Promise.reject(new Error('Diagnostic sink rejected'))
      if (failAdmissionLog && String(args[0]).includes('Socket.IO subscribe error')) throw new Error('Diagnostic sink failed')
      diagnosticEvents.push(args)
    }
    // The client also claims an identity, which the server must ignore.
    const connect = (token = 'valid', expectError = false) =>
      connectSocket(server, { token, auth: { userId: 'client-spoof', roles: ['admin'] }, transport, expectError })
    const subscribe = (socket, payload) => socket.timeout(3000).emitWithAck('subscribe', payload)
    const record = async (resource, attributes, relationships) => (await api.resources[resource].post({
      document: createJsonApiDocument(resource, attributes, relationships), format: 'jsonapi'
    })).data
    const bookFixture = async () => {
      const country = await record('countries', { name: 'Country', code: 'AA' })
      const book = await record('books', { title: 'Book' }, { country: createRelationship(resourceIdentifier('countries', country.id)) })
      const author = await record('authors', { name: 'Author' })
      return { country, book, author }
    }
    const notifications = socket => {
      const events = []
      socket.on('subscription.update', value => events.push(value))
      return events
    }

    before(async () => {
      knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
      const applyTitleFilter = (query, value) => {
        const adapter = api.knex.helpers.getStorageAdapter('books')
        query.where(adapter.translateColumn('title'), adapter.translateFilterValue('title', value))
      }
      const result = await createWebSocketApi(knex, {
        apiName: `socket-contract-${transport}`,
        countryFields: { accessKey: { type: 'string', hidden: true }, privateNote: { type: 'string', normallyHidden: true } },
        logging: { level: 'info', format: 'pretty', logger: { info: captureDiagnostic, log: captureDiagnostic, warn: captureDiagnostic, error: captureDiagnostic } },
        bookSearchSchema: {
          customTitle: {
            type: 'string',
            applyFilter: applyTitleFilter
          }
        },
        socketio: {
          subscriptions: { maxPerSocket: 2 },
          auth: {
            authenticate: async ({ socket }) => {
              if (rejectAuth || authFailure) throw authFailure
              if (socket.handshake.auth?.token !== 'valid') throw new Error('Authentication required')
              return { userId: 'server-user', roles: ['reader'] }
            },
            onAuthenticationFailed: async ({ error }) => {
              observedAuthFailure = error
              if (authHookFailure) throw authHookFailure
            }
          }
        }
      })
      api = result.api
      server = result.server
      assert.equal(api.anyapi ? 'anyapi' : 'knex', storageMode.mode)
      installSocketBarrier(api.io)
      await api.customize({
        hooks: {
          checkPermissions: {
            functionName: 'socket-query-permission',
            handler: ({ context }) => {
              if (rejectNotification && context.method === 'query' && context.originalContext?.auth?.userId === 'server-user') throw resourceFailure
              if (denyQuery && context.method === 'query' && context.originalContext?.auth?.userId === 'server-user') {
                throw Object.assign(new Error('Subscription query denied'), { code: 'QUERY_DENIED' })
              }
            }
          },
          beforeDataQuery: {
            functionName: 'socket-resource-diagnostic-query',
            handler: ({ context }) => {
              if (diagnosticFailureKind === 'query' && context.auth?.userId === 'server-user') throw resourceFailure
            }
          },
          subscriptionFilters: {
            functionName: 'socket-subscription-gate',
            handler: async ({ context }) => {
              if (nullSubscriptionContext) context.subscription.context = null
              if (subscriptionGate) {
                gateEntered?.()
                await subscriptionGate
              }
            }
          },
          finish: {
            functionName: 'socket-finish-failure',
            afterFunction: 'socketio-broadcast',
            handler: ({ context }) => {
              if (failFinish && context.method === failFinish) throw new Error('Finish failed before commit')
            }
          },
          afterCommit: {
            functionName: 'socket-commit-observer',
            beforeFunction: 'socketio-broadcast-deferred',
            handler: ({ context }) => {
              commits.push({ method: context.method, completed: context.transaction.isCompleted() })
              if (diagnosticFailureKind === 'permission') rejectNotification = true
            }
          }
        }
      })
    })
    beforeEach(async () => {
      await cleanTables(knex, ['basic_book_authors', 'basic_books', 'basic_authors', 'basic_publishers', 'basic_countries'])
      denyQuery = false
      failFinish = false
      subscriptionGate = undefined
      gateEntered = undefined
      commits.length = 0
      diagnosticEvents.length = 0
      authFailure = undefined
      authHookFailure = undefined
      observedAuthFailure = undefined
      diagnosticFailureKind = undefined
      rejectNotification = false
      resourceFailure = undefined
      failAdmissionLog = false
      failDiagnosticLog = undefined
      rejectDiagnosticLog = undefined
      rejectAuth = false
      nullSubscriptionContext = false
    })
    afterEach(() => {
      closeSockets()
    })
    after(async () => {
      try { await closeWebSocketApi(api, server) } finally {
        try { await knex.destroy() } finally { storageMode.clearRegistry(knex) }
      }
    })

    it('rejects failed authentication and uses server-authenticated identity', async () => {
      assert.match((await connect('invalid', true)).message, /Authentication required/)
      const socket = await connect()
      assert.deepEqual(api.io.sockets.sockets.get(socket.id).data.auth, { userId: 'server-user', roles: ['reader'] })
      const diagnostic = diagnosticEvents.find(([message]) => message === `Socket connected: ${socket.id}`)?.[1]
      assert.deepEqual(diagnostic, {
        method: 'socketConnect', scopeName: null, phase: 'socketConnected', backend: 'socketio', transactionOutcome: 'none', userId: 'server-user'
      })
    })

    for (const failure of ['throws', 'rejects']) {
      it(`retains connection when info writer ${failure}`, async () => {
        if (failure === 'throws') failDiagnosticLog = 'Socket connected:'
        else rejectDiagnosticLog = 'Socket connected:'
        const socket = await connect()
        assert.equal((await subscribe(socket, { resource: 'countries' })).success, true)
      })

      it(`retains disconnection cleanup when info writer ${failure}`, async () => {
        const socket = await connect()
        const serverSocket = api.io.sockets.sockets.get(socket.id)
        await subscribe(socket, { resource: 'countries' })
        if (failure === 'throws') failDiagnosticLog = 'Socket disconnected:'
        else rejectDiagnosticLog = 'Socket disconnected:'
        const disconnected = waitForSocketEvent(serverSocket, 'disconnect')
        socket.disconnect()
        await disconnected
        // The plugin's cleanup runs after the disconnect event: wait for it, capped only to end a hang.
        const cleaned = () => !api.io.sockets.sockets.has(serverSocket.id) && api.io.sockets.adapter.rooms.get('countries:updates') === undefined
        for (const deadline = Date.now() + 2000; !cleaned() && Date.now() < deadline;) await new Promise(resolve => setImmediate(resolve))
        assert.equal(api.io.sockets.sockets.has(serverSocket.id), false)
        assert.equal(api.io.sockets.adapter.rooms.get('countries:updates'), undefined)
      })
    }

    for (const value of [null, undefined]) {
      it(`rejects authentication when the callback throws ${value}`, async () => {
        rejectAuth = true
        authFailure = value
        const error = await connect('valid', true)
        assert.equal(error.message, 'Authentication failed')
        assert.equal(observedAuthFailure, value)
        assert.equal(api.io.sockets.sockets.size, 0)
      })
    }

    for (const message of ['auth failure handler', 'authentication failed']) {
      it(`preserves authentication rejection when ${message} logging throws`, async () => {
        authFailure = new Error('Original authentication rejection')
        authHookFailure = new Error('Failure hook rejection')
        failDiagnosticLog = message
        assert.equal((await connect('valid', true)).message, authFailure.message)
        assert.equal(observedAuthFailure, authFailure)
        assert.equal(api.io.sockets.sockets.size, 0)
      })
    }

    it('bounds authentication and failure-hook diagnostics while retaining the primary error', async () => {
      authFailure = new Error('Authentication rejected')
      authFailure.details = { upload: Buffer.from('PRIVATE_SOCKET_BYTES'), text: 'x'.repeat(100000) }
      authHookFailure = new Error('Failure hook rejected')
      authHookFailure.details = { text: 'y'.repeat(100000) }
      assert.equal((await connect('valid', true)).message, authFailure.message)
      assert.equal(observedAuthFailure, authFailure)
      const events = diagnosticEvents.filter(args => /authentication failed|auth failure handler/.test(String(args[0])))
      assert.equal(events.length, 2)
      for (const event of events) {
        assert.equal(event[1].method, 'socketAuthenticate')
        assert.equal(event[1].scopeName, null)
        assert.equal(event[1].backend, 'socketio')
        assert.equal(event[1].transactionOutcome, 'none')
        const output = JSON.stringify(event)
        assert.ok(output.length < 30000, `Diagnostic length: ${output.length}`)
        assert.doesNotMatch(output, /PRIVATE_SOCKET_BYTES/)
      }
      assert.equal(authFailure.details.upload.toString(), 'PRIVATE_SOCKET_BYTES')
      assert.equal(authFailure.details.text.length, 100000)
      assert.equal(authHookFailure.details.text.length, 100000)
    })

    it('keeps application error details separate from raw authentication input and resource policy', async () => {
      authFailure = new Error('Authentication rejected', { cause: new Error('Application-owned diagnostic text') })
      authFailure.details = { accessKey: 'APPLICATION_DIAGNOSTIC_FIELD' }
      assert.equal((await connect('PRIVATE_HANDSHAKE_TOKEN', true)).message, authFailure.message)
      const diagnostic = diagnosticEvents.find(([message]) => message === 'Socket.IO authentication failed')?.[1]
      assert.equal(diagnostic.scopeName, null)
      assert.equal(diagnostic.phase, 'authentication')
      assert.equal(diagnostic.error.details.accessKey, 'APPLICATION_DIAGNOSTIC_FIELD')
      assert.equal(diagnostic.error.cause.message, 'Application-owned diagnostic text')
      assert.doesNotMatch(JSON.stringify(diagnosticEvents), /PRIVATE_HANDSHAKE_TOKEN/)
    })

    it('rejects a subscription denied by resource query permissions', async () => {
      const socket = await connect()
      denyQuery = true
      const result = await subscribe(socket, { resource: 'countries' })
      assert.equal(result.error?.code, 'QUERY_DENIED')
      const events = notifications(socket)
      await record('countries', { name: 'Hidden', code: 'AA' })
      await drainSocketEvents(socket)
      assert.deepEqual(events, [])
    })

    it('retains the admission rejection when its diagnostic sink throws', async () => {
      const socket = await connect()
      denyQuery = true
      failAdmissionLog = true
      const response = await subscribe(socket, { resource: 'countries' })
      assert.equal(response.error.code, 'QUERY_DENIED')
      assert.equal(response.error.message, 'Subscription query denied')
      assert.deepEqual(api.io.sockets.sockets.get(socket.id).data.subscriptions, [])
    })

    for (const admission of ['subscribe', 'subscribe-event', 'restore-subscriptions']) {
      it(`retains successful ${admission} when its success diagnostic throws`, async () => {
        const socket = await connect()
        failDiagnosticLog = ' subscribed to '
        const subscription = { resource: 'countries', subscriptionId: 'logged-success' }
        if (admission === 'subscribe-event') {
          const event = waitForSocketEvent(socket, 'subscription.created', 2000, 'subscription.error')
          socket.emit('subscribe', subscription)
          assert.equal((await event).subscriptionId, subscription.subscriptionId)
        } else if (admission === 'subscribe') {
          const result = await subscribe(socket, subscription)
          assert.equal(result.success, true)
          assert.equal(result.data.subscriptionId, subscription.subscriptionId)
        } else {
          const result = await socket.timeout(3000).emitWithAck(admission, { subscriptions: [subscription] })
          assert.deepEqual(result, { success: true, restored: [subscription.subscriptionId], failed: [] })
        }
        const serverSocket = api.io.sockets.sockets.get(socket.id)
        assert.deepEqual(serverSocket.data.subscriptions.map(item => item.id), [subscription.subscriptionId])
        assert.equal(serverSocket.rooms.has('countries:updates'), true)
      })
    }

    for (const value of [null, undefined]) {
      for (const admission of ['subscribe', 'subscribe-event', 'restore-subscriptions']) {
        it(`reports ${value} room-join rejection through ${admission}`, async () => {
          const socket = await connect()
          const serverSocket = api.io.sockets.sockets.get(socket.id)
          const originalJoin = serverSocket.join
          serverSocket.join = async () => { throw value }
          const subscription = { resource: 'countries', subscriptionId: 'join-rejection' }
          try {
            let failure
            if (admission === 'subscribe-event') {
              const event = waitForSocketEvent(socket, 'subscription.error')
              socket.emit('subscribe', subscription)
              failure = await event
            } else if (admission === 'subscribe') {
              failure = (await subscribe(socket, subscription)).error
            } else {
              const response = await socket.timeout(3000).emitWithAck(admission, { subscriptions: [subscription] })
              assert.equal(response.success, true)
              assert.deepEqual(response.restored, [])
              assert.equal(response.failed[0].subscriptionId, subscription.subscriptionId)
              failure = response.failed[0].error
            }
            assert.deepEqual(failure, { code: 'SUBSCRIBE_ERROR', message: 'Subscription failed' })
            assert.deepEqual(serverSocket.data.subscriptions, [])
            assert.equal(serverSocket.rooms.has('countries:updates'), false)
          } finally {
            serverSocket.join = originalJoin
          }
          assert.equal((await subscribe(socket, subscription)).success, true)
        })
      }
    }

    it('cleans a room join that completes after disconnection', async () => {
      const socket = await connect()
      const serverSocket = api.io.sockets.sockets.get(socket.id)
      const adapter = api.io.sockets.adapter
      const originalAddAll = adapter.addAll
      const entered = Promise.withResolvers()
      const release = Promise.withResolvers()
      const completed = Promise.withResolvers()
      const handler = serverSocket.listeners('subscribe')[0]
      serverSocket.removeListener('subscribe', handler)
      serverSocket.on('subscribe', async (...args) => {
        try { await handler(...args) } finally { completed.resolve() }
      })
      adapter.addAll = async (id, rooms) => {
        if (id === socket.id && rooms.has('countries:updates')) {
          entered.resolve()
          await release.promise
        }
        return originalAddAll.call(adapter, id, rooms)
      }
      try {
        socket.emit('subscribe', { resource: 'countries', subscriptionId: 'disconnected-join' })
        await entered.promise
        serverSocket.disconnect(true)
        release.resolve()
        await completed.promise
        assert.equal(serverSocket.connected, false)
        assert.deepEqual({
          subscriptions: serverSocket.data.subscriptions.length,
          roomMember: adapter.rooms.get('countries:updates')?.has(serverSocket.id) || false,
          trackedSocket: adapter.sids.has(serverSocket.id)
        }, { subscriptions: 0, roomMember: false, trackedSocket: false })
      } finally {
        release.resolve()
        adapter.addAll = originalAddAll
      }
    })

    it('waits for room departure before acknowledging unsubscribe and preserves a concurrent subscription', async () => {
      const socket = await connect()
      const serverSocket = api.io.sockets.sockets.get(socket.id)
      await subscribe(socket, { resource: 'countries', subscriptionId: 'old' })
      const originalLeave = serverSocket.leave
      const entered = Promise.withResolvers()
      const release = Promise.withResolvers()
      serverSocket.leave = async room => {
        entered.resolve()
        await release.promise
        return originalLeave.call(serverSocket, room)
      }
      let acknowledged = false
      const removal = socket.timeout(3000).emitWithAck('unsubscribe', { subscriptionId: 'old' })
        .then(result => { acknowledged = true; return result })
      try {
        await entered.promise
        await drainSocketEvents(socket)
        assert.equal(acknowledged, false)
        const replacement = subscribe(socket, { resource: 'countries', subscriptionId: 'new' })
        await drainSocketEvents(socket)
        release.resolve()
        assert.deepEqual(await removal, { success: true })
        assert.equal((await replacement).success, true)
        assert.equal(serverSocket.rooms.has('countries:updates'), true)
        assert.deepEqual(serverSocket.data.subscriptions.map(item => item.id), ['new'])
      } finally {
        release.resolve()
        await removal
        serverSocket.leave = originalLeave
      }
    })

    it('reports a failed room departure while retaining logical unsubscribe', async () => {
      const socket = await connect()
      const serverSocket = api.io.sockets.sockets.get(socket.id)
      await subscribe(socket, { resource: 'countries', subscriptionId: 'old' })
      const originalLeave = serverSocket.leave
      const rejection = null
      serverSocket.leave = async () => { throw rejection }
      failDiagnosticLog = 'Socket.IO unsubscribe error'
      try {
        const result = await socket.timeout(3000).emitWithAck('unsubscribe', { subscriptionId: 'old' })
        assert.deepEqual(result.error, { code: 'UNSUBSCRIBE_ERROR', message: 'Unsubscribe failed' })
        assert.deepEqual(serverSocket.data.subscriptions, [])
      } finally {
        serverSocket.leave = originalLeave
        failDiagnosticLog = undefined
      }
      assert.equal((await subscribe(socket, { resource: 'countries', subscriptionId: 'new' })).success, true)
      assert.deepEqual(await socket.timeout(3000).emitWithAck('unsubscribe', { subscriptionId: 'new' }), { success: true })
      assert.equal(serverSocket.rooms.has('countries:updates'), false)
    })

    it('reports a room-join error even when its code accessor throws', async () => {
      const socket = await connect()
      const serverSocket = api.io.sockets.sockets.get(socket.id)
      const originalJoin = serverSocket.join
      const error = Object.defineProperty(new Error('Room join failed'), 'code', {
        get () { throw new Error('Invalid error code accessor') }
      })
      serverSocket.join = async () => { throw error }
      try {
        const response = await subscribe(socket, { resource: 'countries' })
        assert.deepEqual(response.error, { code: 'SUBSCRIBE_ERROR', message: 'Room join failed' })
        assert.deepEqual(serverSocket.data.subscriptions, [])
      } finally {
        serverSocket.join = originalJoin
      }
    })

    onceIt('redacts hidden resource details when room departure fails', async () => {
      const socket = await connect()
      const serverSocket = api.io.sockets.sockets.get(socket.id)
      await subscribe(socket, { resource: 'countries', subscriptionId: 'private-removal' })
      const failure = new Error('Room departure failed', { cause: new Error('Adapter failure') })
      failure.details = { accessKey: 'PRIVATE_REMOVAL_KEY', privateNote: 'PRIVATE_REMOVAL_NOTE', visible: 'retained' }
      const originalLeave = serverSocket.leave
      serverSocket.leave = async () => { throw failure }
      try {
        const response = await socket.timeout(3000).emitWithAck('unsubscribe', { subscriptionId: 'private-removal' })
        assert.equal(response.error.message, failure.message)
        const diagnostic = diagnosticEvents.find(([message]) => message === 'Socket.IO unsubscribe error')?.[1]
        assert.deepEqual([diagnostic.method, diagnostic.scopeName, diagnostic.phase, diagnostic.backend, diagnostic.transactionOutcome],
          ['unsubscribe', 'countries', 'subscriptionRemoval', 'socketio', 'none'])
        assert.equal(diagnostic.error.cause.message, 'Adapter failure')
        assert.doesNotMatch(JSON.stringify(diagnostic), /PRIVATE_REMOVAL_KEY|PRIVATE_REMOVAL_NOTE/)
        assert.equal(diagnostic.error.details.visible, 'retained')
        assert.equal(failure.details.accessKey, 'PRIVATE_REMOVAL_KEY')
      } finally { serverSocket.leave = originalLeave }
    })

    for (const admission of ['subscribe', 'restore-subscriptions']) {
      onceIt(`redacts hidden resource fields in ${admission} admission diagnostics`, async () => {
        const socket = await connect()
        resourceFailure = new Error('Subscription admission rejected')
        resourceFailure.details = { accessKey: 'PRIVATE_ADMISSION_KEY', privateNote: 'PRIVATE_ADMISSION_NOTE', visible: 'retained' }
        rejectNotification = true
        const subscription = { resource: 'countries', subscriptionId: 'private-admission' }
        const response = await socket.timeout(3000).emitWithAck(admission, admission === 'subscribe'
          ? subscription
          : { subscriptions: [subscription] })
        assert.equal(admission === 'subscribe' ? response.error.message : response.failed[0].error.message, resourceFailure.message)
        assert.deepEqual(api.io.sockets.sockets.get(socket.id).data.subscriptions, [])
        const event = diagnosticEvents.find(args => String(args[0]).includes('Socket.IO subscribe error'))
        assert.ok(event, 'Expected subscription admission diagnostic')
        assert.equal(event[1].scopeName, 'countries')
        assert.equal(event[1].operation, 'subscribe')
        assert.equal(event[1].phase, 'admission')
        assert.equal(event[1].method, 'subscribe')
        assert.equal(event[1].backend, 'socketio')
        assert.equal(event[1].transactionOutcome, 'none')
        const output = JSON.stringify(event)
        assert.doesNotMatch(output, /PRIVATE_ADMISSION_KEY|PRIVATE_ADMISSION_NOTE/)
        assert.match(output, /retained/)
        assert.equal(resourceFailure.details.accessKey, 'PRIVATE_ADMISSION_KEY')
        assert.equal(resourceFailure.details.privateNote, 'PRIVATE_ADMISSION_NOTE')
      })
    }

    for (const phase of ['query', 'permission']) {
      onceIt(`redacts hidden resource fields in notification ${phase} diagnostics`, async () => {
        const socket = await connect()
        assert.equal((await subscribe(socket, { resource: 'countries' })).success, true)
        const events = notifications(socket)
        resourceFailure = new Error('Subscription read rejected')
        resourceFailure.details = { accessKey: 'PRIVATE_SOCKET_KEY', privateNote: 'PRIVATE_SOCKET_NOTE', visible: 'retained' }
        diagnosticFailureKind = phase
        await record('countries', { name: 'Country', code: 'AA' })
        await drainSocketEvents(socket)
        assert.deepEqual(events, [])
        const event = diagnosticEvents.find(args => String(args[0]).includes(phase === 'query'
          ? 'Socket.IO subscription query failed'
          : 'Socket.IO notification permission check failed'))
        assert.ok(event, 'Expected the selected Socket.IO diagnostic boundary')
        assert.deepEqual([event[1].method, event[1].scopeName, event[1].phase, event[1].backend, event[1].transactionOutcome],
          ['query', 'countries', phase === 'query' ? 'subscriptionMatch' : 'notificationPermission', knex.client.config.client, phase === 'query' ? 'pending' : 'none'])
        const output = JSON.stringify(event)
        assert.doesNotMatch(output, /PRIVATE_SOCKET_KEY|PRIVATE_SOCKET_NOTE/)
        assert.match(output, /retained/)
        assert.equal(resourceFailure.details.accessKey, 'PRIVATE_SOCKET_KEY')
        assert.equal(resourceFailure.details.privateNote, 'PRIVATE_SOCKET_NOTE')
      })
    }

    for (const phase of ['query', 'permission']) {
      onceIt(`retains resource success when notification ${phase} warning logging throws`, async () => {
        const socket = await connect()
        assert.equal((await subscribe(socket, { resource: 'countries' })).success, true)
        const events = notifications(socket)
        const permitted = await connect()
        api.io.sockets.sockets.get(permitted.id).data.auth.userId = 'other-user'
        assert.equal((await subscribe(permitted, { resource: 'countries' })).success, true)
        const permittedEvents = notifications(permitted)
        resourceFailure = new Error('Notification access rejected')
        diagnosticFailureKind = phase
        failDiagnosticLog = phase === 'query'
          ? 'Socket.IO subscription query failed'
          : 'Socket.IO notification permission check failed'
        const created = await record('countries', { name: 'Persisted despite notification failure', code: 'AA' })
        await drainSocketEvents(socket)
        await drainSocketEvents(permitted)
        assert.deepEqual(events, [])
        assert.equal(permittedEvents.length, 1)
        assert.equal(permittedEvents[0].id, created.id)
        const result = await api.resources.countries.get({ id: created.id, format: 'jsonapi' })
        assert.equal(result.data.attributes.name, 'Persisted despite notification failure')
        assert.equal(commits.some(entry => entry.method === 'post' && entry.completed), true)
      })
    }

    it('rechecks query permission before sending a later notification', async () => {
      const socket = await connect()
      assert.equal((await subscribe(socket, { resource: 'countries' })).success, true)
      const events = notifications(socket)
      denyQuery = true
      await record('countries', { name: 'Hidden after subscription', code: 'AA' })
      await drainSocketEvents(socket)
      assert.deepEqual(events, [])
    })

    for (const resource of ['missing', '__proto__', 'constructor', 'toString']) {
      onceIt(`rejects unknown resource ${resource}`, async () => {
        const socket = await connect()
        assert.equal((await subscribe(socket, { resource })).error?.code, 'RESOURCE_NOT_FOUND')
      })
    }
    for (const filters of [null, [], 'name', true, 7]) {
      onceIt(`rejects non-object filters ${JSON.stringify(filters)}`, async () => {
        const socket = await connect()
        assert.equal((await subscribe(socket, { resource: 'countries', filters })).error?.code, 'INVALID_FILTERS')
      })
    }
    for (const option of ['include', 'fields']) {
      onceIt(`rejects unused notification option ${option} explicitly`, async () => {
        const socket = await connect()
        assert.equal((await subscribe(socket, { resource: 'countries', [option]: option === 'include' ? [] : {} })).error?.code, 'UNSUPPORTED_OPTION')
      })
    }

    onceIt('rejects unknown and prototype-like filters without installing a subscription', async () => {
      const socket = await connect()
      for (const name of ['missing', '__proto__', 'constructor', 'toString']) {
        const filters = Object.fromEntries([[name, 'value']])
        assert.equal((await subscribe(socket, { resource: 'countries', filters })).error?.code, 'INVALID_FILTERS')
      }
      assert.equal((await subscribe(socket, { resource: 'countries' })).success, true)
    })

    onceIt('refuses incomplete subscribe, unsubscribe and restore requests by code and message', async () => {
      const socket = await connect()
      const ask = async (event, payload) => (await socket.timeout(3000).emitWithAck(event, payload)).error
      const refusals = [
        await ask('subscribe', {}),
        await ask('subscribe', { resource: 7 }),
        await ask('subscribe', { resource: 'publishers', filters: { name: 'x' } }),
        await ask('unsubscribe', {}),
        await ask('unsubscribe', { subscriptionId: 'never-subscribed' }),
        await ask('restore-subscriptions', { subscriptions: 'countries' })
      ]
      nullSubscriptionContext = true
      refusals.push(await ask('subscribe', { resource: 'countries' }))
      assert.deepEqual(refusals.map(error => [error?.code, error?.message]), [
        ['RESOURCE_REQUIRED', 'Resource is required'],
        ['RESOURCE_REQUIRED', 'Resource is required'],
        // publishers declares no search fields: its search schema is empty, so every filter is unknown.
        ['INVALID_FILTERS', "Unknown filter 'name'"],
        ['MISSING_SUBSCRIPTION_ID', 'Subscription ID is required'],
        ['SUBSCRIPTION_NOT_FOUND', 'Subscription not found'],
        ['INVALID_DATA', 'Subscriptions must be an array'],
        ['INVALID_SUBSCRIPTION_CONTEXT', 'Subscription context must be an object']
      ])
    })

    onceIt('rejects invalid and duplicate subscription IDs without replacing existing subscriptions', async () => {
      const socket = await connect()
      for (const subscriptionId of ['', 0, false, {}, []]) {
        assert.equal((await subscribe(socket, { resource: 'countries', subscriptionId })).error?.code, 'INVALID_SUBSCRIPTION_ID')
      }
      assert.equal((await subscribe(socket, { resource: 'countries', subscriptionId: 'original' })).success, true)
      assert.equal((await subscribe(socket, { resource: 'books', subscriptionId: 'original' })).error?.code, 'SUBSCRIPTION_EXISTS')
      const events = notifications(socket)
      await record('countries', { name: 'Country', code: 'AA' })
      await drainSocketEvents(socket)
      assert.deepEqual(events.map(event => [event.resource, event.subscriptionId]), [['countries', 'original']])
    })

    it('enforces the subscription limit after concurrent async admission hooks', async () => {
      const socket = await connect()
      let release
      subscriptionGate = new Promise(resolve => { release = resolve })
      let entered = 0
      const allEntered = new Promise(resolve => { gateEntered = () => { if (++entered === 3) resolve() } })
      const pending = ['one', 'two', 'three'].map(subscriptionId => subscribe(socket, { resource: 'countries', subscriptionId }))
      await allEntered
      release()
      const results = await Promise.all(pending)
      assert.equal(results.filter(result => result.success).length, 2)
      assert.equal(results.filter(result => result.error?.code === 'SUBSCRIPTION_LIMIT').length, 1)
    })

    it('notifies every matching subscription on one socket', async () => {
      const socket = await connect()
      await subscribe(socket, { resource: 'countries', subscriptionId: 'one' })
      await subscribe(socket, { resource: 'countries', subscriptionId: 'two', filters: { name: 'Country' } })
      const events = notifications(socket)
      await record('countries', { name: 'Country', code: 'AA' })
      await drainSocketEvents(socket)
      assert.deepEqual(events.map(event => event.subscriptionId).sort(), ['one', 'two'])
    })

    onceIt('uses explicit change names and string IDs for CRUD and both PUT outcomes', async () => {
      const socket = await connect()
      await subscribe(socket, { resource: 'countries' })
      const events = notifications(socket)
      await record('countries', { name: 'Posted', code: 'AA' })
      for (const name of ['PUT-created', 'PUT-replaced']) {
        await api.resources.countries.put({ id: '701', document: createJsonApiDocument('countries', { name }), format: 'jsonapi' })
      }
      await api.resources.countries.patch({ id: '701', document: createJsonApiDocument('countries', { name: 'Patched' }), format: 'jsonapi' })
      await api.resources.countries.delete({ id: '701' })
      await drainSocketEvents(socket)
      assert.deepEqual(events.map(event => [event.type, event.action]), [
        ['resource.created', 'post'], ['resource.created', 'put'], ['resource.updated', 'put'],
        ['resource.updated', 'patch'], ['resource.deleted', 'delete']
      ])
      assert.ok(events.every(event => typeof event.id === 'string'))
      assert.deepEqual(events.at(-1).deletedRecord, { id: '701' })
    })

    onceIt('preserves subscription records across the JSON encoding used by the Redis adapter', async () => {
      const socket = await connect()
      await subscribe(socket, { resource: 'countries', subscriptionId: 'serializable', filters: { name: 'Country' } })
      const data = JSON.parse(JSON.stringify(api.io.sockets.sockets.get(socket.id).data))
      const saved = Object.values(data.subscriptions).find(item => item.id === 'serializable')
      assert.equal(saved?.resource, 'countries')
      assert.deepEqual(saved?.filters, { name: 'Country' })
      assert.equal(saved?.auth.userId, 'server-user')
    })

    it('notifies when an update enters or leaves a filtered result', async () => {
      const { book } = await bookFixture()
      const socket = await connect()
      await subscribe(socket, { resource: 'books', filters: { title: 'Book' } })
      const events = notifications(socket)
      for (const title of ['Other', 'Book']) {
        await api.resources.books.patch({ id: book.id, document: createJsonApiDocument('books', { title }), format: 'jsonapi' })
        await drainSocketEvents(socket)
      }
      assert.deepEqual(events.map(event => [String(event.id), event.action]), [[book.id, 'patch'], [book.id, 'patch']])
    })

    it('uses the actual custom SQL predicate without a separate record predicate', async () => {
      const socket = await connect()
      assert.equal((await subscribe(socket, { resource: 'books', subscriptionId: 'matching', filters: { customTitle: 'Book' } })).success, true)
      assert.equal((await subscribe(socket, { resource: 'books', subscriptionId: 'different', filters: { customTitle: 'Other' } })).success, true)
      const events = notifications(socket)
      const { book } = await bookFixture()
      await drainSocketEvents(socket)
      assert.deepEqual(events.map(event => event.subscriptionId), ['matching'])
      for (const title of ['Book', 'Other']) {
        const result = await api.resources.books.query({ format: 'jsonapi', queryParams: { filters: { customTitle: title } } })
        assert.deepEqual(result.data.map(row => row.id), title === 'Book' ? [book.id] : [])
      }
    })

    it('keeps remaining subscriptions active when one is removed', async () => {
      const socket = await connect()
      for (const subscriptionId of ['one', 'two']) await subscribe(socket, { resource: 'countries', subscriptionId })
      assert.equal((await socket.timeout(3000).emitWithAck('unsubscribe', { subscriptionId: 'one' })).success, true)
      const events = notifications(socket)
      await record('countries', { name: 'Country', code: 'AA' })
      await drainSocketEvents(socket)
      assert.deepEqual(events.map(event => event.subscriptionId), ['two'])
      assert.equal((await socket.timeout(3000).emitWithAck('unsubscribe', { subscriptionId: 'two' })).success, true)
      await record('countries', { name: 'Another', code: 'BB' })
      await drainSocketEvents(socket)
      assert.equal(events.length, 1)
    })

    it('reports restored and failed subscriptions individually', async () => {
      const socket = await connect()
      const result = await socket.timeout(3000).emitWithAck('restore-subscriptions', {
        subscriptions: [
          { resource: 'countries', subscriptionId: 'valid' },
          { resource: 'missing', subscriptionId: 'missing' },
          { resource: 'countries', subscriptionId: 'valid' }
        ]
      })
      assert.equal(result.success, true)
      assert.deepEqual(result.restored, ['valid'])
      assert.deepEqual(result.failed.map(item => item.error.code), ['RESOURCE_NOT_FOUND', 'SUBSCRIPTION_EXISTS'])
    })

    for (const failure of [null, undefined, Object.freeze(new Error('Restore input failed'))]) {
      for (const loggerFailure of ['none', 'throw', 'reject']) {
        onceIt(`acknowledges a ${String(failure)} restore failure with a ${loggerFailure} diagnostic sink`, async () => {
          const socket = await connect()
          const handler = api.io.sockets.sockets.get(socket.id).listeners('restore-subscriptions')[0]
          const message = 'Socket.IO restore subscriptions error'
          if (loggerFailure === 'throw') failDiagnosticLog = message
          if (loggerFailure === 'reject') rejectDiagnosticLog = message
          const responses = []
          // Invoke the installed handler directly to exercise its outer failure boundary.
          await handler({ get subscriptions () { throw failure } }, response => responses.push(response))
          assert.deepEqual(responses, [{
            error: {
              code: 'RESTORE_ERROR',
              message: failure == null ? 'Subscription restore failed' : failure.message
            }
          }])
          if (loggerFailure === 'none') {
            const diagnostic = diagnosticEvents.find(([event]) => event === message)?.[1]
            assert.deepEqual([diagnostic.method, diagnostic.scopeName, diagnostic.phase, diagnostic.backend, diagnostic.transactionOutcome],
              ['restoreSubscriptions', null, 'subscriptionRestore', 'socketio', 'none'])
          }
          assert.equal((await subscribe(socket, { resource: 'countries' })).success, true)
        })
      }
    }

    it('does not mistake a non-function event argument for an acknowledgement', async () => {
      const socket = await connect()
      const event = waitForSocketEvent(socket, 'subscription.created')
      socket.emit('subscribe', { resource: 'countries' }, 'not-an-acknowledgement')
      assert.equal((await event).resource, 'countries')
    })

    it('emits no change when a finish hook fails before commit', async () => {
      const socket = await connect()
      await subscribe(socket, { resource: 'countries' })
      const events = notifications(socket)
      failFinish = 'post'
      await assert.rejects(record('countries', { name: 'Rejected', code: 'AA' }), /Finish failed before commit/)
      assert.deepEqual((await api.resources.countries.query()).data, [])
      await drainSocketEvents(socket)
      assert.deepEqual(events, [])
      assert.deepEqual(commits, [])
      failFinish = false
      await record('countries', { name: 'Committed', code: 'AA' })
      await drainSocketEvents(socket)
      assert.equal(events.length, 1)
      assert.ok(commits.every(entry => entry.completed))
    })

    it('notifies HTTP writes while HTTP validation failures emit nothing', async () => {
      const socket = await connect()
      await subscribe(socket, { resource: 'countries' })
      const events = notifications(socket)
      const url = `http://127.0.0.1:${server.address().port}/api/countries`
      const send = attributes => fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/vnd.api+json' },
        body: JSON.stringify(createJsonApiDocument('countries', attributes))
      })
      const created = await send({ name: 'HTTP-created', code: 'AA' })
      const createdText = await created.text()
      assert.equal(created.status, 201)
      const body = JSON.parse(createdText)
      await drainSocketEvents(socket)
      assert.deepEqual(events.map(event => [event.id, event.type]), [[body.data.id, 'resource.created']])
      const rejected = await send({})
      const rejectedText = await rejected.text()
      assert.equal(rejected.status, 422)
      assert.ok(Array.isArray(JSON.parse(rejectedText).errors))
      await drainSocketEvents(socket)
      assert.equal(events.length, 1)
    })

    for (const operation of ['postRelationship', 'patchRelationship', 'deleteRelationship']) {
      onceIt(`notifies the parent once after ${operation} commits`, async () => {
        const { book, author } = await bookFixture()
        if (operation === 'deleteRelationship') await api.resources.books.postRelationship({ id: book.id, relationshipName: 'authors', relationshipData: [resourceIdentifier('authors', author.id)] })
        const socket = await connect()
        await subscribe(socket, { resource: 'books', filters: { title: 'Book' } })
        const events = notifications(socket)
        commits.length = 0
        await api.resources.books[operation]({ id: book.id, relationshipName: 'authors', relationshipData: [resourceIdentifier('authors', author.id)] })
        await drainSocketEvents(socket)
        assert.deepEqual(events.map(event => [event.resource, String(event.id), event.action]), [['books', book.id, 'patch']])
        const linkage = await api.resources.books.getRelationship({ id: book.id, relationshipName: 'authors' })
        assert.deepEqual(linkage.data.map(item => item.id), operation === 'deleteRelationship' ? [] : [author.id])
        assert.deepEqual(commits, (operation === 'patchRelationship' ? [operation, 'patch'] : [operation]).map(method => ({ method, completed: true })))
      })
    }

    onceIt('does not notify rejected relationship mutations', async () => {
      const { book } = await bookFixture()
      const socket = await connect()
      await subscribe(socket, { resource: 'books' })
      const events = notifications(socket)
      await assert.rejects(api.resources.books.postRelationship({ id: book.id, relationshipName: 'authors', relationshipData: [resourceIdentifier('authors', '9999')] }),
        error => causesOf(error).some(current => current.subtype === 'not_found' && current.details?.resourceType === 'authors' && String(current.details.resourceId) === '9999'))
      await drainSocketEvents(socket)
      assert.deepEqual(events, [])
      assert.deepEqual((await api.resources.books.getRelationship({ id: book.id, relationshipName: 'authors' })).data, [])
    })

    for (const operation of ['postRelationship', 'patchRelationship', 'deleteRelationship']) {
      onceIt(`notifies parent and changed child once for reverse ${operation}`, async () => {
        const { book } = await bookFixture()
        const publisher = await record('publishers', { name: 'Publisher' })
        if (operation === 'deleteRelationship') await api.resources.publishers.postRelationship({ id: publisher.id, relationshipName: 'books', relationshipData: [resourceIdentifier('books', book.id)] })
        const socket = await connect()
        await subscribe(socket, { resource: 'publishers' })
        await subscribe(socket, { resource: 'books' })
        const events = notifications(socket)
        commits.length = 0
        await api.resources.publishers[operation]({ id: publisher.id, relationshipName: 'books', relationshipData: [resourceIdentifier('books', book.id)] })
        await drainSocketEvents(socket)
        assert.deepEqual(events.map(event => [event.resource, String(event.id), event.action]).sort(), [['books', book.id, 'patch'], ['publishers', publisher.id, 'patch']].sort())
        assert.deepEqual(commits, (operation === 'patchRelationship' ? [operation, 'patch', 'patch'] : [operation, 'patch']).map(method => ({ method, completed: true })))
      })
    }

    onceIt('rolls back a relationship and its child changes without any queued events', async () => {
      const { book } = await bookFixture()
      const publisher = await record('publishers', { name: 'Publisher' })
      const socket = await connect()
      await subscribe(socket, { resource: 'publishers' })
      await subscribe(socket, { resource: 'books' })
      const events = notifications(socket)
      failFinish = 'postRelationship'
      commits.length = 0
      await assert.rejects(api.resources.publishers.postRelationship({ id: publisher.id, relationshipName: 'books', relationshipData: [resourceIdentifier('books', book.id)] }), /Finish failed before commit/)
      await drainSocketEvents(socket)
      assert.deepEqual(events, [])
      assert.deepEqual(commits, [])
      assert.deepEqual((await api.resources.publishers.getRelationship({ id: publisher.id, relationshipName: 'books' })).data, [])
    })

    onceIt('does not notify a filtered subscriber about a nonmatching relationship parent', async () => {
      const { book, author } = await bookFixture()
      const socket = await connect()
      await subscribe(socket, { resource: 'books', filters: { title: 'Other' } })
      const events = notifications(socket)
      for (const operation of ['postRelationship', 'deleteRelationship']) {
        await api.resources.books[operation]({ id: book.id, relationshipName: 'authors', relationshipData: [resourceIdentifier('authors', author.id)] })
        await drainSocketEvents(socket)
      }
      assert.deepEqual(events, [])
    })
  })
}

describe('Socket.IO identity without an authenticator', storageMode.only('knex', 'identity options read no storage'), () => {
  afterEach(() => closeSockets())
  // Each identity option is fixed when the plugin installs, so each gets its own server.
  const withIdentityServer = async (name, auth, check) => {
    const knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
    let api, server
    try {
      ({ api, server } = await createWebSocketApi(knex, { apiName: `socket-identity-${name}`, socketio: { auth: { authenticate: null, requireAuth: false, ...auth } } }))
      installSocketBarrier(api.io)
      const seen = []
      const counts = { matchQueries: 0 }
      await api.customize({
        hooks: {
          subscriptionFilters: { functionName: 'record-identity', handler: ({ context }) => { seen.push(context.auth) } },
          // Only subscription matching queries with the subscriber's identity.
          beforeDataQuery: { functionName: 'count-match-queries', handler: ({ context }) => { if (context.auth?.userId === claimed.userId) counts.matchQueries++ } }
        }
      })
      await check({ api, server, seen, counts })
    } finally {
      closeSockets()
      try { if (api) await closeWebSocketApi(api, server) } finally {
        try { await knex.destroy() } finally { storageMode.clearRegistry(knex) }
      }
    }
  }
  const claimed = { userId: 'client-spoof', roles: ['admin'] }
  const subscribeAs = async server => {
    const socket = await connectSocket(server, { auth: claimed })
    assert.equal((await socket.timeout(3000).emitWithAck('subscribe', { resource: 'countries' })).success, true)
  }

  it('ignores the identity a client claims by default', async () => {
    await withIdentityServer('default', {}, async ({ server, seen }) => {
      await subscribeAs(server)
      assert.deepEqual(seen, [null])
    })
  })

  it('uses the claimed identity only with allowClientProvidedAuth', async () => {
    await withIdentityServer('client', { allowClientProvidedAuth: true }, async ({ server, seen }) => {
      await subscribeAs(server)
      assert.deepEqual(seen, [claimed])
    })
  })

  it('matches a many-row write against a subscription in chunks of 1000 ids', async () => {
    await withIdentityServer('chunks', { allowClientProvidedAuth: true }, async ({ api, server, counts }) => {
      const socket = await connectSocket(server, { auth: claimed })
      assert.equal((await socket.timeout(3000).emitWithAck('subscribe', { resource: 'countries', subscriptionId: 'many' })).success, true)
      const events = []
      socket.on('subscription.update', event => events.push(event))
      for (const [count, queries] of [[3, 1], [1001, 2]]) {
        events.length = 0
        counts.matchQueries = 0
        await api.resources.countries.postMany({
          document: { data: Array.from({ length: count }, (_, index) => ({ type: 'countries', attributes: { name: `Many ${count} ${index}` } })) },
          format: 'jsonapi',
          returning: 'none'
        })
        await drainSocketEvents(socket)
        assert.equal(counts.matchQueries, queries, `${count} rows`)
        assert.equal(events.length, count)
        assert.equal(new Set(events.map(event => event.id)).size, count)
      }
    })
  })

  it('gives anonymousContext, not the claim, and it satisfies requireAuth', async () => {
    await withIdentityServer('anonymous', { anonymousContext: { userId: 42, roles: 'guest' }, requireAuth: true }, async ({ server, seen }) => {
      await subscribeAs(server)
      assert.deepEqual(seen, [{ userId: '42', roles: ['guest'] }])
    })
  })

  it('refuses every connection under requireAuth when nothing authenticates', async () => {
    await withIdentityServer('required', { requireAuth: true }, async ({ server, seen }) => {
      const error = await connectSocket(server, { auth: claimed, expectError: true })
      assert.equal(error.message, 'Authentication required')
      assert.deepEqual(seen, [])
    })
  })
})
