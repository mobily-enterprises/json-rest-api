import { io as ioClient } from 'socket.io-client'

export function waitForSocketEvent (socket, eventName, timeout = 2000, errorEvent) {
  return new Promise((resolve, reject) => {
    const finish = (error, data) => {
      clearTimeout(timer)
      socket.off(eventName, onEvent)
      if (errorEvent) socket.off(errorEvent, onError)
      if (error) reject(error)
      else resolve(data)
    }
    const onEvent = data => finish(null, data)
    const onError = error => finish(error)
    const timer = setTimeout(() => finish(new Error(`Timeout waiting for ${eventName}`)), timeout)
    socket.once(eventName, onEvent)
    if (errorEvent) socket.once(errorEvent, onError)
  })
}

export function installSocketBarrier (io) {
  io.on('connection', socket => {
    socket.on('test:barrier', callback => callback())
  })
}

// Acknowledgements follow earlier server packets on the same Socket.IO connection.
export async function drainSocketEvents (socket) {
  await socket.timeout(3000).emitWithAck('test:barrier')
}

const openSockets = new Set()

/**
 * A Socket.IO client connected to `server` (an http.Server listening on a port), with `auth` (plus `token`) and
 * one transport. With `expectError` it resolves to the connect_error instead. closeSockets() closes every one.
 * `headers` are sent with the handshake; Node's polling transport refuses to set `Origin`, websocket sends it.
 */
export async function connectSocket (server, { token, auth = {}, transport = 'websocket', path = '/api/socket.io', expectError = false, timeout = 3000, headers } = {}) {
  const socket = ioClient(`http://127.0.0.1:${server.address().port}`, {
    path,
    auth: token === undefined ? auth : { token, ...auth },
    transports: [transport],
    ...(headers ? { extraHeaders: headers } : {}),
    reconnection: false,
    autoConnect: false
  })
  openSockets.add(socket)
  const result = waitForSocketEvent(socket, expectError ? 'connect_error' : 'connect', timeout, expectError ? undefined : 'connect_error')
  socket.connect()
  const outcome = await result
  return expectError ? outcome : socket
}

export function closeSockets () {
  for (const socket of openSockets) socket.disconnect()
  openSockets.clear()
}
