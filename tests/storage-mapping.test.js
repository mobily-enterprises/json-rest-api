import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import knexLib from 'knex'
import {
  REST_API_TEMPORAL_DATA_ERROR_CODE,
  RestApiTemporalDataError
} from '../lib/rest-api-errors.js'
import { mapRestApiErrorToHttp } from '../plugins/core/connectors/lib/transport-http-helpers.js'
import {
  cleanTables,
  createJsonApiDocument,
  createRelationship,
  resourceIdentifier,
  assertResourceAttributes,
  assertResourceRelationship,
  validateJsonApiStructure,
} from './helpers/test-utils.js'
import { STORAGE_MAPPING_CREATED_AT, createStorageMappingApi } from './fixtures/api-configs.js'

// A fixed-backend SQLite fixture: column mapping is a table-storage feature, checked here against raw SQLite rows.
// The AnyAPI invocation leaves it out (FIXED_STORAGE in scripts/test-config.js), and the native runner does not select this file.
const knex = knexLib({
  client: 'better-sqlite3',
  connection: {
    filename: ':memory:'
  },
  useNullAsDefault: true
})

let api

describe('Storage mapping', () => {
  before(async () => {
    api = await createStorageMappingApi(knex)
  })

  after(async () => {
    await knex.destroy()
  })

  beforeEach(async () => {
    await cleanTables(knex, ['mapped_profiles', 'mapped_countries', 'verbatim_profiles'])
  })

  it('persists mapped columns while exposing logical field names', async () => {
    const country = await api.resources.countries.post({
      document: createJsonApiDocument('countries', {
        name: 'Australia'
      })
    })

    const createResult = await api.resources.profiles.post({
      document: createJsonApiDocument(
        'profiles',
        {
          displayName: 'Mercury',
          loginCount: 7,
          lastSeenAt: '2026-01-02T11:04:05+08:00',
          birthDate: '2020-02-29',
          openingTime: '09:30:15.12',
          observedAtMs: '1767323045000',
          observedAtSeconds: '1767323045',
          externalRef: 'legacy-001',
          confirmationToken: 'secret-token'
        },
        {
          country: createRelationship(resourceIdentifier('countries', country.data.id))
        }
      )
    })

    validateJsonApiStructure(createResult)
    assertResourceAttributes(createResult.data, {
      displayName: 'Mercury',
      loginCount: 7
    })
    assert.equal(createResult.data.attributes.confirmationToken, 'secret-token')
    assert.equal(createResult.data.attributes.lastSeenAt, '2026-01-02T03:04:05Z')
    assert.equal(createResult.data.attributes.createdAt, STORAGE_MAPPING_CREATED_AT)
    assert.equal(createResult.data.attributes.calculatedAt, '2026-08-25T23:45:01Z')
    assert.equal(createResult.data.attributes.birthDate, '2020-02-29')
    assert.equal(createResult.data.attributes.openingTime, '09:30:15.12')
    assert.equal(createResult.data.attributes.observedAtMs, 1767323045000)
    assert.equal(createResult.data.attributes.observedAtSeconds, 1767323045)
    assert.ok(!('display_name' in createResult.data.attributes))
    assert.ok(!('country_id' in createResult.data.attributes))

    const dbRecord = await knex('mapped_profiles').first()
    assert.equal(dbRecord.display_name, 'Mercury')
    assert.equal(dbRecord.login_count, 7)
    assert.equal(dbRecord.last_seen_at, '2026-01-02 03:04:05')
    assert.equal(dbRecord.observed_at_ms, 1767323045000)
    assert.equal(dbRecord.observed_at_seconds, 1767323045)
    assert.equal(String(dbRecord.country_id), country.data.id)
    assert.equal(dbRecord.legacy_ref, 'legacy-001')
    assert.ok(!('displayName' in dbRecord))
    assert.ok(!('countryId' in dbRecord))
    assert.ok(!('confirmationToken' in dbRecord))

    const getResult = await api.resources.profiles.get({
      id: createResult.data.id,
      queryParams: {
        include: ['country']
      }
    })

    validateJsonApiStructure(getResult)
    assertResourceAttributes(getResult.data, {
      displayName: 'Mercury',
      loginCount: 7
    })
    assert.equal(getResult.data.attributes.lastSeenAt, '2026-01-02T03:04:05Z')
    assert.equal(getResult.data.attributes.createdAt, STORAGE_MAPPING_CREATED_AT)
    assert.equal(getResult.data.attributes.calculatedAt, '2026-08-25T23:45:01Z')
    assert.equal(getResult.data.attributes.birthDate, '2020-02-29')
    assert.equal(getResult.data.attributes.openingTime, '09:30:15.12')
    assert.equal(getResult.data.attributes.observedAtMs, 1767323045000)
    assert.equal(getResult.data.attributes.observedAtSeconds, 1767323045)
    assert.ok(!('display_name' in getResult.data.attributes))
    assertResourceRelationship(
      getResult.data,
      'country',
      resourceIdentifier('countries', country.data.id)
    )

    const queryResult = await api.resources.profiles.query({
      queryParams: {
        filters: {
          displayName: 'Mercury',
          externalRef: 'legacy-001'
        }
      }
    })

    validateJsonApiStructure(queryResult, true)
    assert.equal(queryResult.data.length, 1)
    assertResourceAttributes(queryResult.data[0], {
      displayName: 'Mercury',
      externalRef: 'legacy-001'
    })
    assert.equal(queryResult.data[0].attributes.createdAt, STORAGE_MAPPING_CREATED_AT)
    assert.equal(queryResult.data[0].attributes.calculatedAt, '2026-08-25T23:45:01Z')
  })

  it('applies storage mapping on PATCH updates and sparse fieldsets', async () => {
    const created = await api.resources.profiles.post({
      document: createJsonApiDocument('profiles', {
        displayName: 'Before',
        loginCount: 1,
        lastSeenAt: '2026-01-01T00:00:00Z'
      })
    })

    const patchResult = await api.resources.profiles.patch({
      id: created.data.id,
      document: {
        data: {
          type: 'profiles',
          id: created.data.id,
          attributes: {
            displayName: 'After',
            lastSeenAt: '2026-02-03T04:05:06Z',
            confirmationToken: 'updated-token'
          }
        }
      },
      queryParams: {
        fields: {
          profiles: 'displayName,lastSeenAt,confirmationToken'
        }
      }
    })

    validateJsonApiStructure(patchResult)
    assert.deepEqual(Object.keys(patchResult.data.attributes).sort(), ['confirmationToken', 'displayName', 'lastSeenAt'])
    assert.equal(patchResult.data.attributes.displayName, 'After')
    assert.equal(patchResult.data.attributes.confirmationToken, 'updated-token')
    assert.equal(patchResult.data.attributes.lastSeenAt, '2026-02-03T04:05:06Z')

    const dbRecord = await knex('mapped_profiles').where('id', created.data.id).first()
    assert.equal(dbRecord.display_name, 'After')
    assert.equal(dbRecord.last_seen_at, '2026-02-03 04:05:06')
    assert.ok(!('displayName' in dbRecord))
  })

  it('rejects temporal values outside the public JSON contract before storage', async () => {
    const invalidTemporalValues = [
      { lastSeenAt: '2026-01-02 03:04:05' },
      { lastSeenAt: new Date('2026-01-02T03:04:05Z') },
      { birthDate: '2026-02-30' },
      { openingTime: '09:30Z' }
    ]

    for (const [index, temporalAttributes] of invalidTemporalValues.entries()) {
      await assert.rejects(
        api.resources.profiles.post({
          document: createJsonApiDocument('profiles', {
            displayName: `Invalid temporal value ${index}`,
            ...temporalAttributes
          })
        }),
        (error) => error?.code === 'REST_API_VALIDATION'
      )
    }
  })

  it('fails loudly when storage returns an invalid non-null temporal value', async () => {
    const insertedIds = await knex('mapped_profiles').insert({
      display_name: 'Corrupt temporal row',
      login_count: 0,
      last_seen_at: 'not-a-date',
      created_at: new Date(STORAGE_MAPPING_CREATED_AT)
    })
    const profileId = insertedIds[0]

    await assert.rejects(
      api.resources.profiles.get({ id: profileId }),
      (error) => {
        assert(error instanceof RestApiTemporalDataError)
        assert.equal(error.code, REST_API_TEMPORAL_DATA_ERROR_CODE)
        assert.equal(
          error.message,
          "Invalid database value for dateTime field 'profiles.lastSeenAt'."
        )
        assert.deepEqual(error.details, {
          field: 'lastSeenAt',
          resourceType: 'profiles',
          fieldType: 'dateTime',
          source: 'database'
        })
        assert.deepEqual(mapRestApiErrorToHttp(error), {
          status: 500,
          body: {
            errors: [{
              status: '500',
              code: REST_API_TEMPORAL_DATA_ERROR_CODE,
              title: 'Invalid Temporal Data',
              detail: "Invalid database value for dateTime field 'profiles.lastSeenAt'."
            }]
          }
        })
        return true
      }
    )
  })

  it('writes only declared fields, whatever keys a hook adds to the attributes', async () => {
    // is_admin is a column no field declares; legacy_ref is the column of externalRef, not a field name.
    const undeclaredAttributes = { is_admin: true, legacy_ref: 'smuggled' }
    const document = (attributes, id) => ({ data: { type: 'profiles', ...(id ? { id } : {}), attributes } })
    const created = await api.resources.profiles.post({ document: document({ displayName: 'Posted', externalRef: 'own-ref' }) }, { undeclaredAttributes })
    const id = created.data.id
    const stored = async () => {
      const { is_admin: isAdmin, legacy_ref: legacyRef, display_name: displayName } = await knex('mapped_profiles').where('id', id).first()
      return { isAdmin: Boolean(isAdmin), legacyRef, displayName }
    }
    assert.deepEqual(await stored(), { isAdmin: false, legacyRef: 'own-ref', displayName: 'Posted' })

    await api.resources.profiles.patch({ id, document: document({ displayName: 'Patched' }, id) }, { undeclaredAttributes })
    assert.deepEqual(await stored(), { isAdmin: false, legacyRef: 'own-ref', displayName: 'Patched' })

    await api.resources.profiles.put({ id, document: document({ displayName: 'Put', externalRef: 'own-ref', loginCount: 0, createdAt: STORAGE_MAPPING_CREATED_AT }, id) }, { undeclaredAttributes })
    assert.deepEqual(await stored(), { isAdmin: false, legacyRef: 'own-ref', displayName: 'Put' })
  })

  it('can opt out of snake_case translation for an entire resource', async () => {
    const created = await api.resources.verbatim_profiles.post({
      document: createJsonApiDocument('verbatim_profiles', {
        displayName: 'Exact Mode',
        loginCount: 3
      })
    })

    validateJsonApiStructure(created)
    assertResourceAttributes(created.data, {
      displayName: 'Exact Mode',
      loginCount: 3
    })

    const dbRecord = await knex('verbatim_profiles').where('id', created.data.id).first()
    assert.equal(dbRecord.displayName, 'Exact Mode')
    assert.equal(dbRecord.loginCount, 3)
    assert.equal(Object.hasOwn(dbRecord, 'display_name'), false)
    assert.equal(Object.hasOwn(dbRecord, 'login_count'), false)
  })
})

describe('Storage mapping configuration refusals', () => {
  it('refuses storage metadata that is not an object, a bad column or serializer, and columns two fields or the id would share', async () => {
    const { buildStorageInfo, normalizeStorageConfig } = await import('../plugins/core/lib/storage/storage-mapping.js')
    for (const storage of ['snake_case', [], 5]) {
      assert.throws(() => normalizeStorageConfig(storage), { message: 'Resource storage metadata must be an object.' }, JSON.stringify(storage))
    }
    const build = schemaStructure => () => buildStorageInfo({ schemaStructure })
    assert.throws(build({ name: { type: 'string', storage: 'name_col' } }), { message: "Field 'name' has invalid storage metadata. Expected an object." })
    for (const column of ['', '  ', 5]) {
      assert.throws(build({ name: { type: 'string', storage: { column } } }), { message: "Field 'name' has an invalid storage.column value." }, JSON.stringify(column))
    }
    assert.throws(build({ id: { type: 'id', storage: { column: 'pk' } } }), { message: "Field 'id' must use storage.column 'id' to match the resource id column." })
    assert.throws(build({ name: { type: 'string', storage: { serialize: 'upper' } } }), { message: "Field 'name' has an invalid storage.serialize value. Expected a function." })
    assert.throws(build({ name: { type: 'string', storage: { column: 'id' } } }), { message: "Field 'name' cannot use storage.column 'id' because it is reserved for the resource id." })
    assert.throws(build({ firstName: { type: 'string' }, other: { type: 'string', storage: { column: 'first_name' } } }),
      { message: "Fields 'firstName' and 'other' both map to storage column 'first_name'." })
    assert.deepEqual(Object.keys(buildStorageInfo({ schemaStructure: { firstName: { type: 'string' }, other: { type: 'string', storage: { column: 'other_name' } } } }).columns).sort(), ['first_name', 'other_name'])
  })

  it('refuses a storage adapter without the schema it maps', async () => {
    const { createStorageAdapter } = await import('../plugins/core/lib/storage/storage-adapter.js')
    for (const schemaInfo of [undefined, null]) {
      assert.throws(() => createStorageAdapter({ knex: null, schemaInfo }), { message: 'createStorageAdapter requires schemaInfo' })
    }
  })

  it('refuses two fields mapped to one column when the resource is added', async () => {
    const db = knexLib({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
    try {
      const { registerSchemaDeclaration } = await import('./fixtures/api-configs.js')
      await assert.rejects(registerSchemaDeclaration(db, { schema: { label: { type: 'string', storage: { column: 'name' } } } }, { storage: 'knex' }),
        { message: "Fields 'name' and 'label' both map to storage column 'name'." })
    } finally { await db.destroy() }
  })
})
