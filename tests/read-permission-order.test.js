import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { RestApiResourceError } from '../index.js'
import { createConformanceFixture } from './fixtures/conformance.js'
import { storageMode } from './helpers/storage-mode.js'
import { causesOf } from './helpers/test-utils.js'

// A caller without permission to read a resource is refused before the read
// validates its id, relationship name, filters, sort, page, includes or sparse
// fields, and before it reads a row, so a probing request learns nothing.
// conformance-search-authorization sends the same probes over HTTP.
const denial = 'Reads denied'

describe(`Reads refuse a caller without permission before validation (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture()
    await fixture.api.customize({
      hooks: {
        checkPermissions: {
          functionName: 'read-order-permission',
          // Relationship reads pass their operation; the other reads a wrapper.
          handler: ({ context, scopeName }) => {
            if ((context.originalContext ?? context).denyReads) throw new RestApiResourceError(denial, { subtype: 'forbidden' })
            if (context.method === 'query' && context.originalContext?.denyQueryOf === scopeName) throw new RestApiResourceError(`No queries of ${scopeName}`, { subtype: 'forbidden' })
          }
        }
      }
    })
    await fixture.reset()
    await fixture.seed('groups', { name: 'Group' })
    await fixture.seed('items', { name: 'Item', secret: 's' }, { group: { data: { type: 'groups', id: '1' } } })
  })
  after(async () => { await fixture?.close() })

  // Each probe's answer and the statements it sent.
  const answersOf = async probes => {
    const answers = {}
    for (const [name, run] of Object.entries(probes)) {
      const { result: answer, statements } = await fixture.measure(() => run().then(() => 'answered', error =>
        causesOf(error).map(reason => `${reason.name}: ${reason.subtype ?? ''}: ${reason.message}${reason.details?.fields ? ` ${reason.details.fields}` : ''}`).join(' <- ')))
      answers[name] = { answer, statements }
    }
    return answers
  }
  const allRefused = (probes, answer) => Object.fromEntries(Object.keys(probes).map(name => [name, { answer, statements: 0 }]))

  it('refuses query, get, getRelated and getRelationship whatever the request probes', async () => {
    const { items } = fixture.api.resources
    const denied = { denyReads: true }
    const probes = {
      'query unknown filter': () => items.query({ queryParams: { filters: { nope: 1 } } }, denied),
      'query bad filter value': () => items.query({ queryParams: { filters: { rank: { nope: 1 } } } }, denied),
      'query unknown sort': () => items.query({ queryParams: { sort: ['secret'] } }, denied),
      // A size of 0 is refused for a permitted caller (a size above the limit is only capped).
      'query bad page': () => items.query({ queryParams: { page: { size: 0 } } }, denied),
      'query unknown include': () => items.query({ queryParams: { include: ['nope'] } }, denied),
      'query unknown sparse field': () => items.query({ queryParams: { fields: { items: 'secret' } } }, denied),
      'get hidden or missing id': () => items.get({ id: '999' }, denied),
      'get malformed id': () => items.get({ id: null }, denied),
      'get unknown include': () => items.get({ id: '1', queryParams: { include: ['nope'] } }, denied),
      'get unknown sparse field': () => items.get({ id: '1', queryParams: { fields: { items: 'nope' } } }, denied),
      'getRelated unknown relationship': () => items.getRelated({ id: '1', relationshipName: 'nope' }, denied),
      'getRelated hidden or missing id': () => items.getRelated({ id: '999', relationshipName: 'group' }, denied),
      'getRelated malformed id': () => items.getRelated({ id: null, relationshipName: 'group' }, denied),
      'getRelationship unknown relationship': () => items.getRelationship({ id: '1', relationshipName: 'nope' }, denied),
      'getRelationship hidden or missing id': () => items.getRelationship({ id: '999', relationshipName: 'group' }, denied),
      'getRelationship malformed id': () => items.getRelationship({ id: null, relationshipName: 'group' }, denied)
    }
    assert.deepEqual(await answersOf(probes), allRefused(probes, `RestApiResourceError: forbidden: ${denial}`))
  })

  // Probes that name another resource type, groups, in a sparse fieldset or an include path.
  const namedTypeProbes = context => {
    const { items } = fixture.api.resources
    return {
      'query fieldset of groups': () => items.query({ queryParams: { fields: { groups: 'nope' } } }, context),
      'query include path through groups': () => items.query({ queryParams: { include: ['group.nope'] } }, context),
      'get fieldset of groups': () => items.get({ id: '1', queryParams: { fields: { groups: 'nope' } } }, context),
      'get include path through groups': () => items.get({ id: '1', queryParams: { include: ['group.nope'] } }, context),
      'getRelated include on groups': () => items.getRelated({ id: '1', relationshipName: 'group', queryParams: { include: ['nope'] } }, context),
      'getRelated fieldset of groups': () => items.getRelated({ id: '1', relationshipName: 'group', queryParams: { fields: { groups: 'nope' } } }, context)
    }
  }

  it('refuses a caller who may not query a type the request names before validating its fields or relationships', async () => {
    const probes = namedTypeProbes({ denyQueryOf: 'groups' })
    assert.deepEqual(await answersOf(probes), allRefused(probes, 'RestApiResourceError: forbidden: No queries of groups'))
  })

  it('still answers a caller who may query the named type with the validation details', async () => {
    const answers = await answersOf(namedTypeProbes({}))
    for (const [name, { answer }] of Object.entries(answers)) assert.match(answer, /^RestApi(Fieldset|Include)Error: /, name)
  })

  it('still answers a permitted caller with the validation details', async () => {
    const { items } = fixture.api.resources
    await assert.rejects(items.query({ queryParams: { filters: { nope: 1 } } }), error => causesOf(error).some(reason => reason.details?.fields?.length > 0))
    await assert.rejects(items.query({ queryParams: { page: { size: 0 } } }), error => causesOf(error).some(reason => reason.code === 'REST_API_VALIDATION' && reason.details.fields.some(field => field.startsWith('queryParams.page'))))
    await assert.rejects(items.get({ id: '999' }), { subtype: 'not_found' })
    await assert.rejects(items.getRelated({ id: '1', relationshipName: 'nope' }), { subtype: 'relationship_not_found' })
    // An include that is no list of paths is refused at the parameter, which HTTP reports as its source.
    await assert.rejects(items.getRelated({ id: '1', relationshipName: 'group', queryParams: { include: 'nope' } }), error =>
      causesOf(error).some(reason => reason.code === 'REST_API_VALIDATION' && reason.details.fields.includes('queryParams.include')))
    await assert.rejects(items.getRelationship({ id: '1', relationshipName: 'nope' }), { subtype: 'relationship_not_found' })
  })
})
