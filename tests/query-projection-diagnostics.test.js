import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { QueryProjectionsPlugin } from '../plugins/core/rest-api-query-projections-plugin.js'

// Migration: query projection input on writes was stripped with an advisory log warning
// ('Query projection input fields ignored'). It is now refused by the attribute validation,
// as computed-field input is (tests/projected-fields.test.js), so the plugin neither strips
// write input nor logs about it.
describe('Projection input diagnostics (removed)', () => {
  it('installs no write hook and logs nothing', () => {
    const hooks = []
    const events = []
    const log = new Proxy({}, { get: (_, level) => (...args) => events.push([level, ...args]) })
    QueryProjectionsPlugin.install({ log, addHook: (name, label) => hooks.push([name, label]) })
    assert.deepEqual(hooks, [['schema:enrich', 'declare-query-projections']])
    assert.deepEqual(events, [])
  })
})
