import { it } from 'node:test'
import assert from 'node:assert/strict'
import { getUrlPrefix } from '../index.js'

it('getUrlPrefix takes the first of override, prefix, public base URL and mount path', () => {
  const transport = { publicBaseUrl: 'https://public.example/api', mountPath: '/api' }
  const scope = { vars: { transport } }
  const context = { urlPrefixOverride: 'https://override.example/api', urlPrefix: 'https://prefix.example/api' }
  assert.equal(getUrlPrefix(context, scope), 'https://override.example/api')
  assert.equal(getUrlPrefix({ urlPrefix: context.urlPrefix }, scope), 'https://prefix.example/api')
  assert.equal(getUrlPrefix({}, scope), 'https://public.example/api')
  assert.equal(getUrlPrefix({}, { vars: { transport: { mountPath: '/api' } } }), '/api')
  assert.equal(getUrlPrefix(undefined, { vars: {} }), '')
})
