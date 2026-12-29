import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { createJsonApiDocument } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { createUniqueFieldsApi } from './fixtures/api-configs.js'

// A refusal for a broken unique key, however it is wrapped.
const clash = error => error?.code === 'REST_API_UNIQUE_VIOLATION'

describe(`AnyAPI unique fields (${databaseClient})`, () => {
  let database, knex, api, other
  const post = (type, attributes, target = api) => target.resources[type].post({ document: createJsonApiDocument(type, attributes) })
  const patch = (type, id, attributes) => api.resources[type].patch({ id, document: { data: { type, id, attributes } } })

  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    api = await createUniqueFieldsApi(knex)
    other = await createUniqueFieldsApi(knex, { tenantId: 'unique_fields_other' })
  })
  after(async () => {
    try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
  })
  beforeEach(async () => { await knex('any_records').delete() })

  it('refuses a second live value on every single-row write, ignoring case only when declared', async () => {
    const first = await post('contacts', { email: 'Ann@Example.com', badge: 7 })
    await assert.rejects(post('contacts', { email: 'ann@example.COM' }), clash)
    await assert.rejects(post('contacts', { badge: 7 }), clash)
    await post('contacts', { badge: 8 })

    const second = await post('contacts', { email: 'bob@example.com' })
    await assert.rejects(patch('contacts', second.data.id, { email: 'ANN@example.com' }), clash)
    await assert.rejects(api.resources.contacts.put({
      id: second.data.id, document: { data: { type: 'contacts', id: second.data.id, attributes: { email: 'ann@EXAMPLE.com' } } }
    }), clash)
    // A record keeps its own value through a write.
    await patch('contacts', first.data.id, { email: 'ANN@example.com', phone: '1' })
    assert.equal((await api.resources.contacts.get({ id: second.data.id })).data.attributes.email, 'bob@example.com')
  })

  it('folds the case of letters beyond ASCII', {
    skip: databaseClient === 'better-sqlite3' && "SQLite's lower() folds ASCII letters only, as the guide says"
  }, async () => {
    await post('notes', { title: 'Crème', whose: 'u1' })
    await assert.rejects(post('notes', { title: 'CRÈME', whose: 'u1' }), clash)
  })

  it('lets empty values and put-away records repeat, and checks again when one is brought back', async () => {
    for (const title of ['', '', null, null]) await post('notes', { title, whose: 'u1' })
    for (const email of [null, null]) await post('contacts', { email })
    const old = await post('contacts', { email: 'cy@example.com', obsolete_at: '2026-01-01T00:00:00.000Z' })
    await post('contacts', { email: 'CY@example.com' })
    await post('contacts', { email: 'cy@example.com', obsolete_at: '2026-02-01T00:00:00.000Z' })
    await assert.rejects(patch('contacts', old.data.id, { obsolete_at: null }), clash)
    await patch('contacts', old.data.id, { email: 'cy2@example.com', obsolete_at: null })
  })

  it('keeps per-person values per person, and other tenants and resources apart', async () => {
    await post('notes', { title: 'Plan', whose: 'u1' })
    await post('notes', { title: 'PLAN', whose: 'u2' })
    await assert.rejects(post('notes', { title: 'plan', whose: 'u1' }), clash)
    await post('notes', { title: 'Plan', whose: 'u1' }, other)
    await post('contacts', { email: 'plan@example.com' })
    await post('notes', { title: 'plan@example.com', whose: 'u1' })
  })

  it('keeps a unique link one-to-one and scopes values by a link', async () => {
    const [ann, bob] = await Promise.all(['ann@example.com', 'bob@example.com'].map(email => post('contacts', { email })))
    const link = contact => ({ contact: { data: { type: 'contacts', id: contact.data.id } } })
    const badge = (attributes, contact) => api.resources.badges.post({ document: createJsonApiDocument('badges', attributes, link(contact)) })
    await badge({ label: 'gold' }, ann)
    await assert.rejects(badge({ label: 'silver' }, ann), clash)
    await badge({ label: 'gold' }, bob)
    await assert.rejects(api.resources.badges.postMany({ data: [{ label: 'gold' }, { label: 'gold' }] }), clash)
  })

  it('refuses duplicates from many-row writes', async () => {
    const created = await api.resources.contacts.postMany({ data: [{ email: 'a@x.com' }, { email: 'b@x.com' }], returning: 'minimal' })
    const b = created.data[1]
    await assert.rejects(api.resources.contacts.postMany({ data: [{ email: 'c@x.com' }, { email: 'C@x.com' }] }), clash)
    await assert.rejects(api.resources.contacts.postMany({ data: [{ email: 'A@x.com' }] }), clash)
    await assert.rejects(api.resources.contacts.patchMany({ data: [{ id: b.id, email: 'a@X.com' }] }), clash)
    await api.resources.contacts.patchWhere({ filters: { phone: null }, data: { phone: '5' } })
    assert.equal((await api.resources.contacts.query({ queryParams: { page: { size: 10 } } })).data.length, 2)
  })

  it('adds no statement to a write', async () => {
    const plain = await createUniqueFieldsApi(knex, { tenantId: 'unique_fields_plain', unique: false })
    const count = async target => {
      let statements = 0
      const listener = () => { statements++ }
      knex.on('query', listener)
      try { await post('contacts', { email: 'same@x.com', badge: 1 }, target) } finally { knex.off('query', listener) }
      return statements
    }
    assert.equal(await count(api), await count(plain))
  })

  it('adds no statement to updates and many-row writes, at 2 and 50 rows', async () => {
    const plain = await createUniqueFieldsApi(knex, { tenantId: 'unique_fields_plain', unique: false })
    const measure = async work => {
      let statements = 0
      const listener = () => { statements++ }
      knex.on('query', listener)
      try { await work() } finally { knex.off('query', listener) }
      return statements
    }
    const rows = (size, prefix) => Array.from({ length: size }, (_, index) => ({ email: `${prefix}${index}@x.com`, badge: index + 1 }))
    const costs = async (target, size) => {
      const contacts = target.resources.contacts
      const seeded = (await contacts.postMany({ data: rows(size, 'seed'), returning: 'minimal' })).data
      const id = seeded[0].id
      return {
        postMany: await measure(() => contacts.postMany({ data: rows(size, 'new').map(row => ({ ...row, badge: row.badge + 1000 })), returning: 'minimal' })),
        patchMany: await measure(() => contacts.patchMany({ data: seeded.map((record, index) => ({ id: record.id, email: `moved${index}@x.com`, badge: index + 2000 })), returning: 'minimal' })),
        patch: await measure(() => contacts.patch({ id, document: { data: { type: 'contacts', id, attributes: { email: 'patched@x.com', badge: 3000 } } } })),
        put: await measure(() => contacts.put({ id, document: { data: { type: 'contacts', id, attributes: { email: 'put@x.com', badge: 3001 } } } }))
      }
    }
    for (const size of [2, 50]) {
      await knex('any_records').delete()
      const unique = await costs(api, size)
      const without = await costs(plain, size)
      assert.ok(unique.postMany > 0 && unique.patch > 0)
      assert.deepEqual(unique, without, `${size} rows: statements with unique fields ${JSON.stringify(unique)}, without ${JSON.stringify(without)}`)
    }
  })
})
