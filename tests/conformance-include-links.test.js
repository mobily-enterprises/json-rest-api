import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createIdConformanceApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { createJsonApiDocument } from './helpers/test-utils.js'

const tables = { memberships: 'conformance_memberships', items: 'conformance_items', groups: 'conformance_groups' }
// A client-chosen string id with a path separator, a query start and a space.
const id = 'a/b?c d'
const encoded = encodeURIComponent(id)
const includes = {
  items: ['group', 'subject', 'groups'],
  groups: ['items', 'firstItem', 'mentions', 'members']
}

describe(`Relationship links of included relationships (${storageMode.mode})`, () => {
  let fixture
  before(async () => {
    fixture = await createConformanceFixture({ createApi: createIdConformanceApi, tables, apiOptions: { idType: 'string', inverseMembership: true } })
  })
  beforeEach(async () => {
    await fixture.reset()
    const post = (type, attributes, relationships) => {
      const document = createJsonApiDocument(type, attributes, relationships)
      document.data.id = id
      return fixture.api.resources[type].post({ document, format: 'jsonapi', returning: 'none' })
    }
    await post('groups', { name: 'Group' })
    await post('items', { name: 'Item' }, {
      group: { data: { type: 'groups', id } },
      subject: { data: { type: 'groups', id } },
      groups: { data: [{ type: 'groups', id }] }
    })
  })
  after(async () => { await fixture?.close() })

  for (const [type, names] of Object.entries(includes)) {
    for (const method of ['get', 'query']) {
      it(`${method} ${type} with include encodes the id in each relationship link`, async () => {
        const document = await fixture.api.resources[type][method]({ id, queryParams: { include: names } })
        const record = method === 'get' ? document.data : document.data.find(row => row.id === id)
        assert.equal(record.id, id)
        const linked = names.filter(name => record.relationships[name].links)
        // A canonical-storage collection read links only belongsTo relationships; every other read links each one.
        const required = fixture.storage === 'anyapi' && method === 'query' ? names.filter(name => ['group', 'subject'].includes(name)) : names
        for (const name of required) assert.ok(linked.includes(name), name)
        for (const name of linked) {
          assert.deepEqual(record.relationships[name].links, {
            self: `/${type}/${encoded}/relationships/${name}`,
            related: `/${type}/${encoded}/${name}`
          }, name)
        }
        assert.ok(document.included.some(row => row.id === id))
      })
    }
  }
})
