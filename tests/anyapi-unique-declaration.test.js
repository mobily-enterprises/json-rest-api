import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase, databaseClient } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { createUniqueDeclarationApi } from './fixtures/api-configs.js'
import { AnyapiRegistry } from '../plugins/core/lib/anyapi/anyapi-registry.js'
import { ensureAnyApiSchema } from '../plugins/core/lib/anyapi/schema-utils.js'
import { RestApiValidationError } from '../lib/rest-api-errors.js'

const tenant = 'unique_declaration'
const WRITE = /^\s*(insert|update|delete|replace)\b/i

const capture = async (knex, run) => {
  const statements = []
  const listener = ({ sql }) => statements.push(sql)
  knex.on('query', listener)
  try { await run() } finally { knex.off('query', listener) }
  return statements
}

const declarationRefusal = (field, pattern) => error => {
  assert.ok(error instanceof RestApiValidationError, `expected RestApiValidationError, got ${error?.name}: ${error?.message}`)
  assert.deepEqual(error.details.fields, [field])
  assert.equal(error.details.violations[0].rule, 'unique_declaration')
  assert.match(error.message, pattern)
  return true
}

const BASE = {
  id: { type: 'id' },
  name: { type: 'string' },
  count: { type: 'integer' },
  active: { type: 'boolean' },
  meta: { type: 'object' },
  starts_at: { type: 'dateTime' },
  group_id: { type: 'id', belongsTo: 'groups', as: 'group' },
  label: { type: 'string', computed: true }
}

describe(`AnyAPI unique declarations (${databaseClient})`, () => {
  let database, knex, registry
  let resources = 0
  const nextResource = () => `items_${++resources}`
  const register = (fields, resource = nextResource()) =>
    registry.register({ tenant, resource, schema: { ...BASE, ...fields }, idProperty: 'id' })
  const storedSchema = async resource =>
    JSON.parse((await knex('any_resource_configs').where({ tenant_id: tenant, resource }).first()).schema_json)

  const refuses = async (fields, field, pattern) => {
    const statements = await capture(knex, () => assert.rejects(register(fields), declarationRefusal(field, pattern)))
    assert.deepEqual(statements.filter(sql => WRITE.test(sql)), [])
  }

  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    await ensureAnyApiSchema(knex)
    registry = new AnyapiRegistry({ knex })
  })
  after(async () => {
    try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
  })

  it('refuses a unique that is neither true nor an options object', () =>
    refuses({ code: { type: 'string', unique: 'yes' } }, 'code', /neither true nor/))
  it('refuses unknown unique options', () =>
    refuses({ code: { type: 'string', unique: { scope: [], caseless: true } } }, 'code', /unknown unique options: caseless/))
  it('refuses a unique boolean field', () =>
    refuses({ flag: { type: 'boolean', unique: true } }, 'flag', /cannot be unique.*type 'boolean'/))
  it('refuses a unique json field', () =>
    refuses({ tags: { type: 'array', unique: true } }, 'tags', /cannot be unique.*type 'array'/))
  it('refuses a unique blob field', () =>
    refuses({ bytes: { type: 'blob', maxBytes: 10, unique: true } }, 'bytes', /cannot be unique.*type 'blob'/))
  // Changed in review: a unique belongsTo field is a one-to-one link (hasOne's foreign key), enforced since.
  it('accepts a unique belongsTo field', async () => {
    const resource = nextResource()
    await register({ owner_id: { type: 'id', belongsTo: 'owners', as: 'owner', unique: true } }, resource)
    assert.equal((await storedSchema(resource)).owner_id.unique, true)
  })
  it('refuses a unique polymorphic id field', () =>
    refuses({ subject_id: { type: 'id', unique: true } }, 'subject_id', /cannot be unique/))
  it('refuses a unique computed field', () =>
    refuses({ total: { type: 'number', computed: true, unique: true } }, 'total', /cannot be unique.*computed/))
  it('refuses a unique virtual field', () =>
    refuses({ draft: { type: 'string', virtual: true, unique: true } }, 'draft', /cannot be unique.*virtual/))
  it('refuses a unique field with storage.serialize', () =>
    refuses({ code: { type: 'string', storage: { serialize: value => value }, unique: true } }, 'code', /storage\.serialize/))
  it('refuses a unique field with a getter', () =>
    refuses({ code: { type: 'string', getter: value => value, unique: true } }, 'code', /getter/))
  it('refuses a non-boolean ignoreCase', () =>
    refuses({ code: { type: 'string', unique: { ignoreCase: 'yes' } } }, 'code', /ignoreCase, which must be a boolean/))
  it('refuses ignoreCase on a number field', () =>
    refuses({ rank: { type: 'number', unique: { ignoreCase: true } } }, 'rank', /ignoreCase, which only text fields take/))
  it('refuses a scope that is not an array', () =>
    refuses({ code: { type: 'string', unique: { scope: 'name' } } }, 'code', /scope, which must be an array/))
  it('refuses a scope naming the field itself', () =>
    refuses({ code: { type: 'string', unique: { scope: ['code'] } } }, 'code', /scope 'code'/))
  it('refuses a scope naming a json field', () =>
    refuses({ code: { type: 'string', unique: { scope: ['meta'] } } }, 'code', /scope 'meta'/))
  it('refuses a scope naming a computed field', () =>
    refuses({ code: { type: 'string', unique: { scope: ['label'] } } }, 'code', /scope 'label'/))
  it('refuses a scope naming an unknown field', () =>
    refuses({ code: { type: 'string', unique: { scope: ['missing'] } } }, 'code', /scope 'missing'/))
  it('refuses a scope listing a field twice', () =>
    refuses({ code: { type: 'string', unique: { scope: ['name', 'name'] } } }, 'code', /listed twice/))
  it('refuses a scope of more than 3 fields', () =>
    refuses({ code: { type: 'string', unique: { scope: ['name', 'count', 'active', 'starts_at'] } } }, 'code', /more than 3 fields/))
  it('refuses liveWhenNull naming a json field', () =>
    refuses({ code: { type: 'string', unique: { liveWhenNull: 'meta' } } }, 'code', /liveWhenNull 'meta'/))
  it('refuses liveWhenNull naming the field itself', () =>
    refuses({ code: { type: 'string', unique: { liveWhenNull: 'code' } } }, 'code', /liveWhenNull 'code'/))
  it('refuses liveWhenNull naming an unknown field', () =>
    refuses({ code: { type: 'string', unique: { liveWhenNull: 'missing' } } }, 'code', /liveWhenNull 'missing'/))

  it('refuses a sixth unique field and accepts five', async () => {
    const five = Object.fromEntries([1, 2, 3, 4, 5].map(index => [`key_${index}`, { type: 'string', unique: true }]))
    await refuses({ ...five, key_6: { type: 'number', unique: true } }, 'key_6', /at most 5 unique fields/)
    const resource = nextResource()
    await register(five, resource)
    assert.deepEqual(Object.keys(await storedSchema(resource)).filter(name => name.startsWith('key_')), Object.keys(five))
  })

  it('registers valid declarations and keeps unique in the stored schema', async () => {
    const fields = {
      code: { type: 'string', unique: true },
      email: { type: 'email', unique: { scope: ['group_id', 'count'], ignoreCase: true, liveWhenNull: 'starts_at' } },
      rank: { type: 'integer', unique: { scope: [] } },
      day: { type: 'date', unique: { liveWhenNull: 'group_id' } },
      seen_at: { type: 'dateTime', unique: { scope: ['active'] } },
      off: { type: 'string', unique: false }
    }
    const resource = nextResource()
    await register(fields, resource)
    const stored = await storedSchema(resource)
    for (const [name, definition] of Object.entries(fields)) assert.deepEqual(stored[name].unique, definition.unique)
  })

  it('refuses an allocated field before writing, counting the stored unique fields', async () => {
    const resource = nextResource()
    const four = Object.fromEntries([1, 2, 3, 4].map(index => [`key_${index}`, { type: 'string', unique: true }]))
    await register(four, resource)
    const allocate = fields => registry.allocateFields({
      tenant, resource, fields: Object.fromEntries(Object.entries(fields).map(([name, definition]) => [name, { definition }]))
    })

    const statements = await capture(knex, () => assert.rejects(
      allocate({ extra: { type: 'string', unique: { scope: ['missing'] } } }),
      declarationRefusal('extra', /scope 'missing'/)
    ))
    assert.deepEqual(statements.filter(sql => WRITE.test(sql)), [])
    await assert.rejects(
      allocate({ key_5: { type: 'string', unique: true }, key_6: { type: 'string', unique: true } }),
      declarationRefusal('key_6', /at most 5 unique fields/)
    )

    await allocate({ key_5: { type: 'string', unique: { scope: ['key_1'] } } })
    assert.deepEqual((await storedSchema(resource)).key_5.unique, { scope: ['key_1'] })
  })
})

describe(`Unique declarations through addResource (${databaseClient})`, () => {
  let database
  before(async () => { database = await createTestDatabase() })
  after(async () => {
    try { await database?.close() } finally { if (database) storageMode.clearRegistry(database.knex) }
  })

  it('AnyAPI storage stores unique with the field and refuses added fields that misdeclare it', async () => {
    const api = await createUniqueDeclarationApi(database.knex, {
      storage: 'anyapi', fields: { code: { type: 'string', unique: { scope: ['name'], ignoreCase: true } } }
    })
    const row = await database.knex('any_resource_configs').where({ tenant_id: tenant, resource: 'items' }).first()
    assert.deepEqual(JSON.parse(row.schema_json).code.unique, { scope: ['name'], ignoreCase: true })

    await assert.rejects(
      api.resources.items.addKnexFields({ fields: { flag: { type: 'boolean', unique: true } } }),
      declarationRefusal('flag', /cannot be unique/)
    )
  })

  it('table storage refuses unique options and points at indexes', async () => {
    await assert.rejects(
      createUniqueDeclarationApi(database.knex, { storage: 'knex', fields: { code: { type: 'string', unique: { scope: ['name'] } } } }),
      declarationRefusal('code', /indexes: \[\{ columns: \[\.\.\.\], unique: true \}\]/)
    )
  })
})
