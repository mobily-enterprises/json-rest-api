import { describe, it, before, beforeEach, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import knexLib from 'knex'
import { createWebSocketApi, closeWebSocketApi } from './fixtures/api-configs.js'
import { causesOf, cleanTables, createJsonApiDocument, createRelationship, resourceIdentifier } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { closeSockets, connectSocket, installSocketBarrier, drainSocketEvents, waitForSocketEvent } from './helpers/socketio.js'
import { RestApiResourceError, RestApiValidationError, RestApiWriteError } from '../lib/rest-api-errors.js'

for (const transport of ['websocket', 'polling']) {
  describe(`Real Socket.IO ${transport} contracts (${storageMode.mode})`, { timeout: 20000 }, () => {
    // Checks that do not depend on the transport run once, over websocket; polling repeats only what it carries.
    const onceIt = (name, fn) => it(name, { skip: transport !== 'websocket' && 'transport-independent: proved over websocket' }, fn)
    let api, server, knex, denyQuery, failFinish, subscriptionGate, gateEntered, authFailure, authHookFailure, observedAuthFailure
    const commits = []
    let diagnosticFailureKind, rejectNotification, resourceFailure, failAdmissionLog, failDiagnosticLog, rejectDiagnosticLog, rejectAuth
    let nullSubscriptionContext, refuseQuery
    let subscriptionFilterRuns = 0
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
              // true refuses at every stage; 'request' only at the method-level check, as a role rule may.
              if (refuseQuery && (refuseQuery === true || context.stage === refuseQuery) && context.method === 'query' && context.originalContext?.auth?.userId === 'server-user') return false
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
              subscriptionFilterRuns++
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
      refuseQuery = false
      subscriptionFilterRuns = 0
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
      assert.equal((await connect('invalid', true)).message, 'Authentication failed')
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
        assert.equal((await connect('valid', true)).message, 'Authentication failed')
        assert.equal(observedAuthFailure, authFailure)
        assert.equal(api.io.sockets.sockets.size, 0)
      })
    }

    it('bounds authentication and failure-hook diagnostics while retaining the primary error', async () => {
      authFailure = new Error('Authentication rejected')
      authFailure.details = { upload: Buffer.from('PRIVATE_SOCKET_BYTES'), text: 'x'.repeat(100000) }
      authHookFailure = new Error('Failure hook rejected')
      authHookFailure.details = { text: 'y'.repeat(100000) }
      assert.equal((await connect('valid', true)).message, 'Authentication failed')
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
      assert.equal((await connect('PRIVATE_HANDSHAKE_TOKEN', true)).message, 'Authentication failed')
      const diagnostic = diagnosticEvents.find(([message]) => message === 'Socket.IO authentication failed')?.[1]
      assert.equal(diagnostic.scopeName, null)
      assert.equal(diagnostic.phase, 'authentication')
      assert.equal(diagnostic.error.details.accessKey, 'APPLICATION_DIAGNOSTIC_FIELD')
      assert.equal(diagnostic.error.cause.message, 'Application-owned diagnostic text')
      assert.doesNotMatch(JSON.stringify(diagnosticEvents), /PRIVATE_HANDSHAKE_TOKEN/)
    })

    const sqlFailure = () => Object.assign(new Error('select * from `secret_table` - SQLITE_ERROR: no such column: x'), { code: 'SQLITE_ERROR' })

    onceIt('answers an internal handshake failure generically and a library refusal with its code and message', async () => {
      const refusal = async () => {
        const error = await connect('valid', true)
        return { message: error.message, data: error.data }
      }
      authFailure = sqlFailure()
      assert.deepEqual(await refusal(), { message: 'Authentication failed', data: { code: 'AUTHENTICATION_FAILED' } })
      authFailure = new RestApiValidationError('Session expired')
      assert.deepEqual(await refusal(), { message: 'Session expired', data: { code: 'REST_API_VALIDATION' } })
      authFailure = new RestApiResourceError('Account suspended', { subtype: 'forbidden' })
      assert.deepEqual(await refusal(), { message: 'Account suspended', data: { code: 'REST_API_RESOURCE', subtype: 'forbidden' } })
    })

    for (const admission of ['subscribe', 'restore-subscriptions']) {
      onceIt(`answers an internal ${admission} failure generically and a library refusal with its code and message`, async () => {
        const socket = await connect()
        const admit = async subscriptionId => {
          const subscription = { resource: 'countries', subscriptionId }
          if (admission === 'subscribe') return (await subscribe(socket, subscription)).error
          return (await socket.timeout(3000).emitWithAck(admission, { subscriptions: [subscription] })).failed[0].error
        }
        rejectNotification = true
        resourceFailure = sqlFailure()
        const internal = await admit('internal')
        assert.deepEqual(internal, { code: 'SUBSCRIBE_ERROR', message: 'Subscription failed' })
        resourceFailure = new RestApiResourceError('Countries are closed', { subtype: 'forbidden' })
        assert.deepEqual(await admit('library'), { code: 'REST_API_RESOURCE', subtype: 'forbidden', message: 'Countries are closed' })
        assert.deepEqual(api.io.sockets.sockets.get(socket.id).data.subscriptions, [])
      })
    }

    onceIt('gives a library refusal\'s subtype, fields and violation texts, never its other details', async () => {
      const socket = await connect()
      rejectNotification = true
      // A resource refusal's resourceType and resourceId, and a violation's stored value, stay on the server.
      resourceFailure = new RestApiResourceError('Country is closed', { subtype: 'forbidden', resourceType: 'countries', resourceId: 'PRIVATE_ID' })
      assert.deepEqual((await subscribe(socket, { resource: 'countries' })).error, { code: 'REST_API_RESOURCE', subtype: 'forbidden', message: 'Country is closed' })
      resourceFailure = new RestApiValidationError('Name is taken', {
        fields: ['data.attributes.name'],
        violations: [{ field: 'data.attributes.name', rule: 'unique', message: 'Name is taken', value: 'PRIVATE_VALUE' }]
      })
      resourceFailure.details.value = 'PRIVATE_VALUE'
      assert.deepEqual((await subscribe(socket, { resource: 'countries' })).error, {
        code: 'REST_API_VALIDATION',
        message: 'Name is taken',
        details: { fields: ['data.attributes.name'], violations: [{ field: 'data.attributes.name', rule: 'unique', message: 'Name is taken' }] }
      })
      assert.deepEqual(api.io.sockets.sockets.get(socket.id).data.subscriptions, [])
    })

    // What a failed write inside a hook throws: the library's write error, carrying the driver's message.
    const failedWrite = () => new RestApiWriteError(sqlFailure().message, { cause: sqlFailure(), transactionOutcome: 'rolledBack' })

    onceIt('answers generically a write error that wraps an internal failure', async () => {
      authFailure = failedWrite()
      assert.equal((await connect('valid', true)).message, 'Authentication failed')
      authFailure = undefined
      const socket = await connect()
      rejectNotification = true
      resourceFailure = failedWrite()
      const generic = { code: 'SUBSCRIBE_ERROR', message: 'Subscription failed' }
      assert.deepEqual((await subscribe(socket, { resource: 'countries', subscriptionId: 'write' })).error, generic)
      const restored = await socket.timeout(3000).emitWithAck('restore-subscriptions', { subscriptions: [{ resource: 'countries', subscriptionId: 'write' }] })
      assert.deepEqual(restored.failed.map(item => item.error), [generic])
    })

    onceIt('answers a permission refusal before resource-specific filter validation', async () => {
      const socket = await connect()
      refuseQuery = true
      const refusal = { code: 'REST_API_RESOURCE', subtype: 'forbidden', message: "query on 'countries' is not permitted for this caller" }
      for (const filters of [{}, { missing: 1 }, { __proto__: null, constructor: 'x' }]) {
        assert.deepEqual((await subscribe(socket, { resource: 'countries', filters })).error, refusal, JSON.stringify(filters))
      }
      const restored = await socket.timeout(3000).emitWithAck('restore-subscriptions', {
        subscriptions: [{ resource: 'countries', subscriptionId: 'a', filters: { missing: 1 } }, { resource: 'books', subscriptionId: 'b', filters: { missing: 1 } }]
      })
      assert.deepEqual(restored.failed.map(item => item.error), [refusal, { ...refusal, message: "query on 'books' is not permitted for this caller" }])
      const serverSocket = api.io.sockets.sockets.get(socket.id)
      assert.deepEqual(serverSocket.data.subscriptions, [])
      assert.equal(serverSocket.rooms.has('countries:updates'), false)
      refuseQuery = false
      assert.equal((await subscribe(socket, { resource: 'countries', filters: { missing: 1 } })).error.code, 'INVALID_FILTERS')
    })

    onceIt('answers a refusal made at the request stage before filter validation', async () => {
      const socket = await connect()
      refuseQuery = 'request'
      const refusal = { code: 'REST_API_RESOURCE', subtype: 'forbidden', message: "query on 'countries' is not permitted for this caller" }
      assert.deepEqual((await subscribe(socket, { resource: 'countries', filters: { missing: 1 } })).error, refusal)
      const restored = await socket.timeout(3000).emitWithAck('restore-subscriptions', {
        subscriptions: [{ resource: 'countries', subscriptionId: 'a', filters: { missing: 1 } }]
      })
      assert.deepEqual(restored.failed.map(item => item.error), [refusal])
      assert.deepEqual(api.io.sockets.sockets.get(socket.id).data.subscriptions, [])
      refuseQuery = false
    })

    it('rejects a subscription denied by resource query permissions', async () => {
      const socket = await connect()
      denyQuery = true
      const result = await subscribe(socket, { resource: 'countries' })
      assert.deepEqual(result.error, { code: 'SUBSCRIBE_ERROR', message: 'Subscription failed' })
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
      assert.deepEqual(response.error, { code: 'SUBSCRIBE_ERROR', message: 'Subscription failed' })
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
        assert.deepEqual(response.error, { code: 'SUBSCRIBE_ERROR', message: 'Subscription failed' })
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
        assert.deepEqual(response.error, { code: 'UNSUBSCRIBE_ERROR', message: 'Unsubscribe failed' })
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
        assert.deepEqual(admission === 'subscribe' ? response.error : response.failed[0].error, { code: 'SUBSCRIBE_ERROR', message: 'Subscription failed' })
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

    onceIt('names a refused filter value with its field and rule, as HTTP does', async () => {
      const socket = await connect()
      const reason = 'Value could not be cast to the required type.'
      const refusal = {
        code: 'INVALID_FILTERS',
        message: `Invalid filter 'name': ${reason}`,
        details: { fields: ['filters.name'], violations: [{ field: 'filters.name', rule: 'TYPE_CAST_FAILED', message: reason }] }
      }
      const filters = { name: { nested: true } }
      assert.deepEqual((await subscribe(socket, { resource: 'countries', filters })).error, refusal)
      const restored = await socket.timeout(3000).emitWithAck('restore-subscriptions', { subscriptions: [{ resource: 'countries', subscriptionId: 'typed', filters }] })
      assert.deepEqual(restored.failed, [{ subscriptionId: 'typed', error: refusal }])
      assert.deepEqual(api.io.sockets.sockets.get(socket.id).data.subscriptions, [])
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

    onceIt('refuses subscriptions past the limit before running filters, hooks or permission checks', async () => {
      const socket = await connect()
      const restore = subscriptions => socket.timeout(3000).emitWithAck('restore-subscriptions', { subscriptions })
      const entries = (prefix, count) => Array.from({ length: count }, (_, index) => ({ resource: 'countries', subscriptionId: `${prefix}-${index}` }))
      // A fresh socket restores up to its limit; each entry past it is refused without its hook running.
      const first = await restore(entries('first', 3))
      assert.deepEqual(first.restored, ['first-0', 'first-1'])
      assert.deepEqual(first.failed, [{ subscriptionId: 'first-2', error: { code: 'SUBSCRIPTION_LIMIT', message: 'Subscription limit reached for this connection' } }])
      assert.equal(subscriptionFilterRuns, 2)
      // At its limit, a long restore list and a subscribe do no work at all.
      const full = await restore([...entries('more', 1000), { resource: 'countries', subscriptionId: 'bad', filters: { missing: 1 } }])
      assert.deepEqual(full.restored, [])
      assert.equal(full.failed.length, 1001)
      assert.ok(full.failed.every(item => item.error.code === 'SUBSCRIPTION_LIMIT'), JSON.stringify(full.failed.slice(-1)))
      assert.equal((await subscribe(socket, { resource: 'countries', filters: { missing: 1 } })).error?.code, 'SUBSCRIPTION_LIMIT')
      assert.equal(subscriptionFilterRuns, 2)
      assert.equal(diagnosticEvents.filter(([event]) => String(event).includes('Socket.IO subscribe error')).length, 1)
    })

    onceIt('admits at most the limit of entries per restore, failed ones included', async () => {
      const socket = await connect()
      const failing = Array.from({ length: 1000 }, (_, index) => ({ resource: 'countries', subscriptionId: `bad-${index}`, filters: { missing: 1 } }))
      const result = await socket.timeout(3000).emitWithAck('restore-subscriptions', { subscriptions: failing })
      assert.deepEqual(result.restored, [])
      assert.deepEqual(result.failed.slice(0, 3).map(item => item.error.code), ['INVALID_FILTERS', 'INVALID_FILTERS', 'SUBSCRIPTION_LIMIT'])
      assert.ok(result.failed.slice(2).every(item => item.error.code === 'SUBSCRIPTION_LIMIT'))
      assert.equal(subscriptionFilterRuns, 2)
      assert.equal(diagnosticEvents.filter(([event]) => String(event).includes('Socket.IO subscribe error')).length, 2)
      // The bound is per message: the socket, still empty, restores its subscriptions next.
      const next = await socket.timeout(3000).emitWithAck('restore-subscriptions', { subscriptions: [{ resource: 'countries', subscriptionId: 'good' }] })
      assert.deepEqual(next.restored, ['good'])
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
              message: 'Subscription restore failed'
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

    onceIt('answers unsubscribe and restore without an acknowledgement with events of their own', async () => {
      const socket = await connect()
      const answer = async (event, payload, reply) => {
        const arrived = waitForSocketEvent(socket, reply)
        socket.emit(event, payload)
        return arrived
      }
      assert.deepEqual(await answer('unsubscribe', { subscriptionId: 'never-subscribed' }, 'unsubscribe.error'),
        { code: 'SUBSCRIPTION_NOT_FOUND', message: 'Subscription not found' })
      assert.deepEqual(await answer('unsubscribe', {}, 'unsubscribe.error'), { code: 'MISSING_SUBSCRIPTION_ID', message: 'Subscription ID is required' })
      await subscribe(socket, { resource: 'countries', subscriptionId: 'removable' })
      assert.deepEqual(await answer('unsubscribe', { subscriptionId: 'removable' }, 'subscription.removed'), { subscriptionId: 'removable' })
      assert.equal(api.io.sockets.sockets.get(socket.id).data.subscriptions.some(item => item.id === 'removable'), false)
      assert.deepEqual(await answer('restore-subscriptions', { subscriptions: 'countries' }, 'restore-subscriptions.error'),
        { code: 'INVALID_DATA', message: 'Subscriptions must be an array' })
      const restore = { subscriptions: [{ resource: 'countries', subscriptionId: 'kept' }, { resource: 'missing', subscriptionId: 'gone' }] }
      assert.deepEqual(await answer('restore-subscriptions', restore, 'subscriptions.restored'), {
        restored: ['kept'],
        failed: [{ subscriptionId: 'gone', error: { code: 'RESOURCE_NOT_FOUND', message: "Resource 'missing' not found" } }]
      })
    })

    onceIt('keeps a library error\'s code when unsubscribe or restore fails', async () => {
      const socket = await connect()
      const serverSocket = api.io.sockets.sockets.get(socket.id)
      await subscribe(socket, { resource: 'countries', subscriptionId: 'closing' })
      const originalLeave = serverSocket.leave
      serverSocket.leave = async () => { throw new RestApiResourceError('Rooms are closing', { subtype: 'conflict' }) }
      try {
        const result = await socket.timeout(3000).emitWithAck('unsubscribe', { subscriptionId: 'closing' })
        assert.deepEqual(result.error, { code: 'REST_API_RESOURCE', subtype: 'conflict', message: 'Rooms are closing' })
      } finally { serverSocket.leave = originalLeave }
      const handler = serverSocket.listeners('restore-subscriptions')[0]
      const responses = []
      await handler({ get subscriptions () { throw new RestApiValidationError('Restore refused') } }, response => responses.push(response))
      assert.deepEqual(responses, [{ error: { code: 'REST_API_VALIDATION', message: 'Restore refused' } }])
    })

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
  // `startAuth`, when given, is passed to startSocketServer, over the plugin's `auth`.
  const withIdentityServer = async (name, auth, check, startAuth) => {
    const knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
    let api, server
    try {
      ({ api, server } = await createWebSocketApi(knex, { apiName: `socket-identity-${name}`, startSockets: !startAuth, socketio: { auth: { authenticate: null, requireAuth: false, ...auth } } }))
      if (startAuth) await api.startSocketServer(server, { auth: startAuth })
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

  it('refuses an unauthenticated socket when requireAuth is not set', async () => {
    await withIdentityServer('default-required', { requireAuth: undefined }, async ({ api, server, seen }) => {
      const error = await connectSocket(server, { auth: claimed, expectError: true })
      assert.equal(error.message, 'Authentication required')
      assert.equal(api.io.sockets.sockets.size, 0)
      assert.deepEqual(seen, [])
    })
  })

  it('reads startSocketServer auth options as strictly as plugin options', async () => {
    await withIdentityServer('start-required', { requireAuth: true }, async ({ api, server, seen }) => {
      const error = await connectSocket(server, { auth: claimed, expectError: true })
      assert.equal(error.message, 'Authentication required')
      assert.equal(api.io.sockets.sockets.size, 0)
      assert.deepEqual(seen, [])
    }, { requireAuth: undefined })
    await withIdentityServer('start-claims', {}, async ({ server, seen }) => {
      await subscribeAs(server)
      assert.deepEqual(seen, [null])
    }, { requireAuth: false, allowClientProvidedAuth: false })
  })

  it('refuses ill-typed and unknown startSocketServer options, naming each, and starts once they are right', async () => {
    const knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
    let api, server
    try {
      ({ api, server } = await createWebSocketApi(knex, { apiName: 'socket-start-options', startSockets: false, socketio: { auth: { authenticate: null, requireAuth: false } } }))
      for (const [field, options, pattern] of [
        ['auth.allowClientProvidedAuth', { auth: { allowClientProvidedAuth: 'false' } }, /^auth\.allowClientProvidedAuth must be true or false$/],
        ['auth.requireAuh', { auth: { requireAuh: false } }, /^Unsupported auth options: requireAuh \(supported: authenticate, requireAuth, allowClientProvidedAuth, anonymousContext, onAuthenticationFailed\)$/],
        ['auth', { auth: 'token' }, /^auth must be an object$/],
        ['paht', { paht: '/events/socket.io' }, /^Unsupported startSocketServer options: paht \(supported: auth, path, cors, redis, redisAdapter\)$/],
        ['path', { path: 7 }, /^path must be a nonempty string$/],
        ['cors', { cors: 'https://app.example.com' }, /^cors must be an object, such as \{ origin: \['https:\/\/app\.example\.com'\] \}$/],
        ['redis', { redis: 'redis://localhost:6379' }, /^redis must be an object of Redis createClient options, such as \{ url: 'redis:\/\/localhost:6379' \}, or null$/]
      ]) {
        await assert.rejects(api.startSocketServer(server, options), error => {
          assert.ok(error instanceof RestApiValidationError, field)
          assert.deepEqual(error.details.fields, [field])
          assert.match(error.message, pattern)
          return true
        })
        assert.equal(api.io, undefined, field)
      }
      await api.startSocketServer(server, { auth: { allowClientProvidedAuth: false }, path: '/api/socket.io' })
      assert.ok(api.io)
    } finally {
      closeSockets()
      try { if (api) await closeWebSocketApi(api, server) } finally {
        try { await knex.destroy() } finally { storageMode.clearRegistry(knex) }
      }
    }
  })

  it('refuses every connection under requireAuth when nothing authenticates', async () => {
    await withIdentityServer('required', { requireAuth: true }, async ({ server, seen }) => {
      const error = await connectSocket(server, { auth: claimed, expectError: true })
      assert.equal(error.message, 'Authentication required')
      assert.deepEqual(error.data, { code: 'AUTHENTICATION_REQUIRED' })
      assert.deepEqual(seen, [])
    })
  })
})

describe('Real Socket.IO handshake origins', storageMode.only('knex', 'origin checks read no storage'), () => {
  afterEach(() => closeSockets())
  const evil = 'https://evil.example'
  const withOriginServer = async (name, startOptions, check) => {
    const knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
    let api, server
    try {
      ({ api, server } = await createWebSocketApi(knex, { apiName: `socket-origin-${name}`, startSockets: false, socketio: { auth: { authenticate: null, requireAuth: false } } }))
      await api.startSocketServer(server, startOptions)
      const connections = []
      api.io.on('connection', socket => connections.push(socket.handshake.headers.origin))
      const base = `http://127.0.0.1:${server.address().port}`
      // Node's polling client cannot set Origin, so the polling handshake is sent directly.
      const pollingHandshake = async origin => {
        const response = await fetch(`${base}/api/socket.io/?EIO=4&transport=polling`, { headers: origin ? { origin } : {} })
        return { status: response.status, allowOrigin: response.headers.get('access-control-allow-origin'), body: await response.text() }
      }
      const websocket = (origin, expectError = false) => connectSocket(server, { headers: origin ? { origin } : undefined, expectError })
      await check({ api, base, connections, pollingHandshake, websocket })
    } finally {
      closeSockets()
      try { if (api) await closeWebSocketApi(api, server) } finally {
        try { await knex.destroy() } finally { storageMode.clearRegistry(knex) }
      }
    }
  }
  const assertRefused = async ({ api, connections, pollingHandshake, websocket }, origin) => {
    assert.equal((await websocket(origin, true)).message, 'websocket error')
    const polling = await pollingHandshake(origin)
    assert.deepEqual({ status: polling.status, allowOrigin: polling.allowOrigin }, { status: 403, allowOrigin: null }, `polling ${origin}`)
    assert.deepEqual(JSON.parse(polling.body), { code: 4, message: 'Origin not allowed' })
    assert.deepEqual(connections, [])
    assert.equal(api.io.engine.clientsCount, 0)
  }

  it('refuses a cross-origin handshake on both transports by default', async () => {
    await withOriginServer('default-refuses', {}, async state => {
      await assertRefused(state, evil)
      await assertRefused(state, 'null')
    })
  })

  it('admits clients without an Origin and same-origin pages by default', async () => {
    await withOriginServer('default-admits', {}, async ({ base, connections, pollingHandshake, websocket }) => {
      await websocket()
      await websocket(base)
      assert.deepEqual(connections, [undefined, base])
      const polling = await pollingHandshake(base)
      assert.equal(polling.status, 200)
      assert.equal(polling.allowOrigin, null)
      assert.match(polling.body, /^0\{"sid"/)
    })
  })

  for (const [name, origin] of [['list', ['https://app.example.com']], ['callback', (value, callback) => callback(null, /^https:\/\/app\.example\.com$/)]]) {
    it(`admits only the configured origins (${name})`, async () => {
      await withOriginServer(`configured-${name}`, { cors: { origin, methods: ['GET', 'POST'] } }, async state => {
        await assertRefused(state, evil)
        const polling = await state.pollingHandshake('https://app.example.com')
        assert.deepEqual({ status: polling.status, allowOrigin: polling.allowOrigin }, { status: 200, allowOrigin: 'https://app.example.com' })
        await state.websocket('https://app.example.com')
        assert.deepEqual(state.connections, ['https://app.example.com'])
      })
    })
  }

  it('refuses a malformed Origin even when every origin is allowed', async () => {
    await withOriginServer('malformed', { cors: { origin: '*' } }, async ({ pollingHandshake, websocket, connections }) => {
      assert.equal((await pollingHandshake('not an origin')).status, 403)
      assert.equal((await websocket('https://any.example/path', true)).message, 'websocket error')
      await websocket('https://any.example')
      assert.deepEqual(connections, ['https://any.example'])
    })
  })
})

describe('Socket.IO subscription caps across sockets', storageMode.only('knex', 'caps count subscriptions, not storage'), () => {
  afterEach(() => closeSockets())
  // Clients name their user here (allowClientProvidedAuth), so one test can be several users.
  const withCapServer = async (name, subscriptions, check) => {
    const knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
    let api, server
    try {
      ({ api, server } = await createWebSocketApi(knex, {
        apiName: `socket-caps-${name}`,
        socketio: { auth: { authenticate: null, requireAuth: false, allowClientProvidedAuth: true }, ...(subscriptions && { subscriptions }) }
      }))
      await check({ api, server })
    } finally {
      closeSockets()
      try { if (api) await closeWebSocketApi(api, server) } finally {
        try { await knex.destroy() } finally { storageMode.clearRegistry(knex) }
      }
    }
  }
  const as = (server, userId) => connectSocket(server, { auth: userId === undefined ? {} : { userId } })
  const subscribe = (socket, subscriptionId) => socket.timeout(3000).emitWithAck('subscribe', { resource: 'countries', subscriptionId })
  const outcome = async (socket, subscriptionId) => {
    const result = await subscribe(socket, subscriptionId)
    return result.success ? 'active' : `${result.error.code}: ${result.error.message}`
  }
  const disconnected = async (api, socket) => {
    const gone = once(api.io.sockets.sockets.get(socket.id), 'disconnect')
    socket.disconnect()
    await gone
  }

  it('caps one user across sockets and gives a slot back on unsubscribe and disconnect', async () => {
    await withCapServer('per-user', { maxPerUser: 3 }, async ({ api, server }) => {
      const first = await as(server, 'u1')
      const second = await as(server, 'u1')
      assert.equal(await outcome(first, 'a1'), 'active')
      assert.equal(await outcome(first, 'a2'), 'active')
      assert.equal(await outcome(second, 'b1'), 'active')
      assert.equal(await outcome(second, 'b2'), 'SUBSCRIPTION_LIMIT: Subscription limit reached for this user')
      // Another user, and a socket with no user id, have their own room.
      assert.equal(await outcome(await as(server, 'u2'), 'c1'), 'active')
      const anonymous = await as(server)
      for (const id of ['d1', 'd2', 'd3', 'd4']) assert.equal(await outcome(anonymous, id), 'active')

      assert.deepEqual(await first.timeout(3000).emitWithAck('unsubscribe', { subscriptionId: 'a1' }), { success: true })
      assert.equal(await outcome(second, 'b2'), 'active')
      assert.equal(await outcome(second, 'b3'), 'SUBSCRIPTION_LIMIT: Subscription limit reached for this user')

      await disconnected(api, first)
      // Restored entries count as subscribes do: one slot came back, so one of two is restored.
      const restored = await second.timeout(3000).emitWithAck('restore-subscriptions', {
        subscriptions: [{ resource: 'countries', subscriptionId: 'b3' }, { resource: 'countries', subscriptionId: 'b4' }]
      })
      assert.deepEqual(restored, {
        success: true,
        restored: ['b3'],
        failed: [{ subscriptionId: 'b4', error: { code: 'SUBSCRIPTION_LIMIT', message: 'Subscription limit reached for this user' } }]
      })
    })
  })

  it('refuses subscriptions past the server-wide total and frees them on disconnect', async () => {
    await withCapServer('total', { maxTotal: 2 }, async ({ api, server }) => {
      const first = await as(server, 'u1')
      assert.equal(await outcome(first, 'a1'), 'active')
      assert.equal(await outcome(await as(server, 'u2'), 'b1'), 'active')
      const third = await as(server)
      assert.equal(await outcome(third, 'c1'), 'SUBSCRIPTION_LIMIT: Subscription limit reached for this server')
      await disconnected(api, first)
      assert.equal(await outcome(third, 'c1'), 'active')
      assert.equal(await outcome(third, 'c2'), 'SUBSCRIPTION_LIMIT: Subscription limit reached for this server')
    })
  })

  it('keeps the per-socket default of 100 for one user socket', async () => {
    await withCapServer('defaults', undefined, async ({ server }) => {
      const socket = await as(server, 'u1')
      const subscriptions = Array.from({ length: 101 }, (_, index) => ({ resource: 'countries', subscriptionId: `s${index}` }))
      const result = await socket.timeout(10000).emitWithAck('restore-subscriptions', { subscriptions })
      assert.equal(result.restored.length, 100)
      assert.deepEqual(result.failed, [{ subscriptionId: 's100', error: { code: 'SUBSCRIPTION_LIMIT', message: 'Subscription limit reached for this connection' } }])
    })
  })

  for (const [option, value] of [
    ['maxPerUser', 0], ['maxPerUser', 2.5], ['maxPerUser', '500'], ['maxPerUser', null],
    ['maxTotal', 0], ['maxTotal', -1], ['maxTotal', Infinity], ['maxTotal', null],
    ['maxPerSocket', 0], ['maxPerSocket', 'many'], ['maxPerIdentity', 5]
  ]) {
    it(`refuses subscriptions.${option} = ${String(value)} at install`, async () => {
      const knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
      try {
        await assert.rejects(
          createWebSocketApi(knex, { apiName: `socket-caps-invalid-${option}`, startSockets: false, socketio: { subscriptions: { [option]: value } } }),
          error => error instanceof RestApiValidationError && error.details?.fields?.[0] === `subscriptions.${option}`
        )
      } finally {
        try { await knex.destroy() } finally { storageMode.clearRegistry(knex) }
      }
    })
  }

  for (const [field, socketio, pattern] of [
    ['auth.authenticate', { auth: { authenticate: 'verifyToken' } }, /^auth\.authenticate must be a function or null$/],
    ['auth.requireAuth', { auth: { requireAuth: 'yes' } }, /^auth\.requireAuth must be true or false$/],
    ['auth.allowClientProvidedAuth', { auth: { allowClientProvidedAuth: 'true' } }, /^auth\.allowClientProvidedAuth must be true or false$/],
    ['auth.anonymousContext', { auth: { anonymousContext: 'guest' } }, /^auth\.anonymousContext must be an object, such as \{ userId: 'guest' \}, or null$/],
    ['auth.onAuthenticationFailed', { auth: { onAuthenticationFailed: true } }, /^auth\.onAuthenticationFailed must be a function or null$/],
    ['auth.requireAuh', { auth: { requireAuh: false } }, /^Unsupported auth options: requireAuh \(supported: /],
    ['subscription', { subscription: { maxPerSocket: 5 } }, /^Unsupported SocketIOPlugin options: subscription \(supported: auth, subscriptions, transport, redis, redisAdapter\)$/],
    ['subscriptions', { subscriptions: 5 }, /^subscriptions must be an object$/],
    ['transport.corss', { transport: { corss: {} } }, /^Unsupported transport options: corss \(supported: path, cors\)$/],
    ['transport.path', { transport: { path: '' } }, /^transport\.path must be a nonempty string$/],
    ['transport.cors', { transport: { cors: true } }, /^transport\.cors must be an object/],
    ['redis', { redis: 'redis://localhost:6379' }, /^redis must be an object of Redis createClient options/],
    ['redisAdapter', { redisAdapter: 'billing' }, /^redisAdapter must be an object, such as \{ key: 'billing' \}$/]
  ]) {
    it(`refuses ${field} = ${JSON.stringify(socketio)} at install, naming the option`, async () => {
      const knex = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
      try {
        await assert.rejects(
          createWebSocketApi(knex, { apiName: `socket-invalid-${field}`, startSockets: false, socketio }),
          error => {
            assert.ok(error instanceof RestApiValidationError, String(error))
            assert.deepEqual(error.details.fields, [field])
            assert.match(error.message, pattern)
            return true
          }
        )
      } finally {
        try { await knex.destroy() } finally { storageMode.clearRegistry(knex) }
      }
    })
  }
})
