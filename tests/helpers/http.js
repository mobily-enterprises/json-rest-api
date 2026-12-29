// One way to build an Express or Fastify app and send it requests, for the connector test files. `express` is
// imported here as the tests import it, so `--import ./tests/helpers/select-express4.js` swaps in Express 4.
import express from 'express'
import fastify from 'fastify'
import request from 'supertest'

export async function createConnectorApp (connector, options = {}) {
  const app = connector === 'fastify' ? fastify(options) : express()
  return {
    app,
    async ready () { if (connector === 'fastify') await app.ready() },
    async close () { if (connector === 'fastify') await app.close() }
  }
}

// send(method, url, { body, headers }) answers { status, headers, body, text }; body is the parsed JSON, if any.
// A request that gets no answer within the deadline fails, naming it, on either connector.
export function connectorClient (app, connector, { timeout = { response: 3000, deadline: 5000 } } = {}) {
  return {
    async send (method, url, { body, headers = {} } = {}) {
      if (connector === 'fastify') {
        let timer
        const deadline = new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`Fastify ${method} ${url} did not answer within ${timeout.deadline} ms`)), timeout.deadline)
        })
        const result = await Promise.race([
          app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body }) }),
          deadline
        ]).finally(() => clearTimeout(timer))
        let parsed
        try { parsed = result.body ? JSON.parse(result.body) : undefined } catch {}
        return { status: result.statusCode, headers: result.headers, body: parsed, text: result.body }
      }
      let pending = request(app)[method.toLowerCase()](url).set(headers).timeout(timeout)
      if (body !== undefined) pending = pending.send(body)
      const result = await pending.catch(error => {
        if (error.timeout === undefined) throw error
        throw new Error(`Express ${method} ${url} did not answer within ${error.timeout} ms`, { cause: error })
      })
      return { status: result.status, headers: result.headers, body: result.text ? result.body : undefined, text: result.text }
    }
  }
}
