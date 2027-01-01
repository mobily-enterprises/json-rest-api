import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import { anyApiLinkRows, causesOf, cleanTables, createJsonApiDocument, validateJsonApiStructure } from './helpers/test-utils.js'
import { storageMode } from './helpers/storage-mode.js'
import { createIdNormalizationApi } from './fixtures/api-configs.js'

import { createTestDatabase } from './helpers/test-database.js'

let database, knex

let defaultApi
let overrideApi

const getTenantId = (api) => api?.anyapi?.tenantId || storageMode.defaultTenant

const loadStoredResourceRow = async ({ api, resource, tableName, resourceId }) => {
  if (!storageMode.isAnyApi()) {
    return knex(tableName)
      .where({ id: resourceId })
      .first()
  }

  return knex('any_records')
    .where({
      tenant_id: getTenantId(api),
      resource,
      logical_id: resourceId
    })
    .first()
}

const getStoredFieldValue = async ({ api, resource, row, field }) => {
  if (!row) return undefined

  if (!storageMode.isAnyApi()) {
    return row[field]
  }

  if (field === 'id') {
    return row.logical_id
  }

  const descriptor = await api.anyapi.registry.getDescriptor(getTenantId(api), resource)
  const fieldInfo = descriptor?.fields?.[field]
  if (fieldInfo?.slot) {
    return row[fieldInfo.slot]
  }

  return row[field]
}

// The stored publisher-tag links of one publisher, as pivot rows.
const loadStoredManyToManyLinks = async ({ ownerId }) => {
  const table = 'id_norm_override_publisher_tags'
  if (!storageMode.isAnyApi()) {
    return knex(table).where({ publisher_id: ownerId }).select('publisher_id', 'tag_id')
  }
  const rows = await anyApiLinkRows(knex, table)
    .andWhere(owner => owner.where({ left_resource: 'publishers', left_id: ownerId }).orWhere({ right_resource: 'publishers', right_id: ownerId }))
    .select('left_resource', 'left_id', 'right_resource', 'right_id')
  return rows.map(row => row.left_resource === 'publishers'
    ? { publisher_id: row.left_id, tag_id: row.right_id }
    : { publisher_id: row.right_id, tag_id: row.left_id })
}

describe('Resource ID normalization', () => {
  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    defaultApi = await createIdNormalizationApi(knex, {
      tablePrefix: 'id_norm_default'
    })

    overrideApi = await createIdNormalizationApi(knex, {
      tablePrefix: 'id_norm_override',
      'rest-api': {
        returning: 'full',
        normalizeId: (value) => {
          if (value === null || value === undefined) {
            return null
          }

          const normalized = String(value).trim()
          return normalized ? normalized.toUpperCase() : null
        }
      },
      countryResourceOptions: {
        normalizeId: (value) => {
          if (value === null || value === undefined) {
            return null
          }

          const normalized = String(value).trim()
          return normalized ? normalized.toLowerCase() : null
        }
      },
      tagResourceOptions: {
        normalizeId: (value) => {
          if (value === null || value === undefined) {
            return null
          }

          const normalized = String(value).trim()
          return normalized ? normalized.toLowerCase() : null
        }
      }
    })
  })

  after(async () => {
    try { await database?.close() } finally { storageMode.clearRegistry(knex) }
  })

  beforeEach(async () => {
    await cleanTables(knex, [
      'id_norm_default_countries',
      'id_norm_default_publishers',
      'id_norm_default_tags',
      'id_norm_default_publisher_tags',
      'id_norm_override_countries',
      'id_norm_override_publishers',
      'id_norm_override_tags',
      'id_norm_override_publisher_tags'
    ])
  })

  it('uses the default normalizer to trim surrounding whitespace', async () => {
    const countryId = 'country-default'
    const countryDoc = createJsonApiDocument('countries', {
      name: 'Canada'
    })
    countryDoc.data.id = countryId

    await defaultApi.resources.countries.post({
      document: countryDoc,
      format: 'jsonapi'
    })

    const result = await defaultApi.resources.countries.get({
      id: `  ${countryId}  `,
      format: 'jsonapi'
    })

    validateJsonApiStructure(result)
    assert.equal(result.data.id, countryId)
    assert.equal(result.data.attributes.name, 'Canada')
  })

  it('lets a resource override the global normalizer', async () => {
    const countryId = 'country-override'
    const publisherId = 'publisher-override'
    const countryDoc = createJsonApiDocument('countries', {
      name: 'Spain'
    })
    countryDoc.data.id = countryId
    const publisherDoc = createJsonApiDocument('publishers', {
      name: 'Acme Press'
    })
    publisherDoc.data.id = publisherId

    await overrideApi.resources.countries.post({
      document: countryDoc,
      format: 'jsonapi'
    })

    await overrideApi.resources.publishers.post({
      document: publisherDoc,
      format: 'jsonapi'
    })

    const countryResult = await overrideApi.resources.countries.get({
      id: `  ${countryId.toUpperCase()}  `,
      format: 'jsonapi'
    })

    validateJsonApiStructure(countryResult)
    assert.equal(countryResult.data.id, countryId)

    const publisherResult = await overrideApi.resources.publishers.get({
      id: `  ${publisherId}  `,
      format: 'jsonapi'
    })

    validateJsonApiStructure(publisherResult)
    assert.equal(publisherResult.data.id, publisherId.toUpperCase())
  })

  it('compares path and body IDs after the selected normalizer in both formats', async () => {
    await overrideApi.resources.publishers.post({ format: 'plain', data: { id: 'shared-id', name: 'Original' } })
    for (const format of ['plain', 'jsonapi']) {
      for (const method of ['patch', 'put']) {
        const inputRecord = format === 'plain'
          ? { id: ' shared-id ', name: 'Changed' }
          : { data: { type: 'publishers', id: ' shared-id ', attributes: { name: 'Changed' } } }
        const updated = await overrideApi.resources.publishers[method]({ id: ' SHARED-ID ', format, [format === 'plain' ? 'data' : 'document']: inputRecord })
        assert.equal(format === 'plain' ? updated.id : updated.data.id, 'SHARED-ID')
        if (format === 'plain') inputRecord.id = 'different-id'
        else inputRecord.data.id = 'different-id'
        await assert.rejects(overrideApi.resources.publishers[method]({ id: 'shared-id', format, [format === 'plain' ? 'data' : 'document']: inputRecord }), error => {
          assert.equal(error.code, 'REST_API_VALIDATION')
          assert.equal(error.details.violations[0].rule, 'id_consistency')
          return true
        })
      }
    }
    const country = await overrideApi.resources.countries.post({ format: 'plain', data: { id: ' Country-ID ', name: 'Country' } })
    assert.equal(country.id, 'country-id')
    const updated = await overrideApi.resources.countries.patch({ id: ' COUNTRY-ID ', format: 'plain', data: { id: 'country-id', name: 'Updated' } })
    assert.equal(updated.id, 'country-id')
  })

  it('normalizes explicit POST resource ids before persistence and return fetches', async () => {
    const inputRecord = createJsonApiDocument('publishers', {
      name: 'Explicit ID Press'
    })
    inputRecord.data.id = '  publisher-explicit  '

    const result = await overrideApi.resources.publishers.post({
      document: inputRecord,
      returning: 'none',
      format: 'jsonapi'
    })

    assert.equal(result, undefined)

    const inserted = await loadStoredResourceRow({
      api: overrideApi,
      resource: 'publishers',
      tableName: 'id_norm_override_publishers',
      resourceId: 'PUBLISHER-EXPLICIT'
    })

    assert.equal(await getStoredFieldValue({
      api: overrideApi,
      resource: 'publishers',
      row: inserted,
      field: 'id'
    }), 'PUBLISHER-EXPLICIT')

    const fetched = await overrideApi.resources.publishers.get({
      id: 'publisher-explicit',
      format: 'jsonapi'
    })

    validateJsonApiStructure(fetched)
    assert.equal(fetched.data.id, 'PUBLISHER-EXPLICIT')
  })

  it('rejects explicit POST resource ids that normalize to empty values', async () => {
    const inputRecord = createJsonApiDocument('publishers', {
      name: 'Invalid ID Press'
    })
    inputRecord.data.id = '   '

    await assert.rejects(
      () => overrideApi.resources.publishers.post({
        document: inputRecord,
        format: 'jsonapi'
      }),
      (error) => {
        assert.equal(error.code, 'REST_API_VALIDATION')
        assert.deepEqual(error.details?.fields, ['data.id'])
        assert.equal(error.details?.violations?.[0]?.field, 'data.id')
        assert.equal(error.details?.violations?.[0]?.rule, 'invalid_resource_id')
        return true
      }
    )
  })

  it('treats record ids that normalize to empty values as not found', async () => {
    await assert.rejects(
      () => overrideApi.resources.publishers.get({
        id: '   ',
        format: 'jsonapi'
      }),
      (error) => {
        assert.equal(error.code, 'REST_API_RESOURCE')
        assert.equal(error.subtype, 'not_found')
        assert.equal(error.details?.resourceType, 'publishers')
        assert.equal(error.details?.resourceId, '   ')
        return true
      }
    )
  })

  it('normalizes belongsTo relationship ids using the related resource normalizer before persistence', async () => {
    const countryRecord = createJsonApiDocument('countries', {
      name: 'Spain'
    })
    countryRecord.data.id = 'country-1'

    await overrideApi.resources.countries.post({
      document: countryRecord,
      format: 'jsonapi'
    })

    const publisherRecord = createJsonApiDocument('publishers', {
      name: 'Country Linked Press'
    }, {
      country: {
        data: {
          type: 'countries',
          id: '  COUNTRY-1  '
        }
      }
    })
    publisherRecord.data.id = 'publisher-country'

    await overrideApi.resources.publishers.post({
      document: publisherRecord,
      format: 'jsonapi'
    })

    const inserted = await loadStoredResourceRow({
      api: overrideApi,
      resource: 'publishers',
      tableName: 'id_norm_override_publishers',
      resourceId: 'PUBLISHER-COUNTRY'
    })

    assert.equal(await getStoredFieldValue({
      api: overrideApi,
      resource: 'publishers',
      row: inserted,
      field: 'country_id'
    }), 'country-1')
  })

  it('rejects relationship identifiers that normalize to empty values', async () => {
    const publisherRecord = createJsonApiDocument('publishers', {
      name: 'Invalid Relationship Press'
    })
    publisherRecord.data.id = 'publisher-invalid-relationship'

    await overrideApi.resources.publishers.post({
      document: publisherRecord,
      format: 'jsonapi'
    })

    await assert.rejects(
      () => overrideApi.resources.publishers.postRelationship({
        id: 'publisher-invalid-relationship',
        relationshipName: 'tags',
        relationshipData: [
          {
            type: 'tags',
            id: '   '
          }
        ],
        format: 'jsonapi'
      }),
      (error) => {
        // A malformed identifier, as a blank document id is, not a missing publisher or tag.
        const failure = causesOf(error).find(reason => reason.code === 'REST_API_VALIDATION')
        assert.equal(failure.code, 'REST_API_VALIDATION')
        assert.deepEqual(failure.details.violations, [{ field: 'data.0.id', rule: 'invalid_resource_id', message: "A 'tags' identifier's id must normalize to a non-empty value." }])
        return true
      }
    )
    // In a document, the identifier is named by its relationship.
    await assert.rejects(overrideApi.resources.publishers.patch({
      id: 'publisher-invalid-relationship',
      document: { data: { type: 'publishers', id: 'publisher-invalid-relationship', relationships: { tags: { data: [{ type: 'tags', id: '  ' }] } } } },
      format: 'jsonapi'
    }), error => {
      const failure = causesOf(error).find(reason => reason.code === 'REST_API_VALIDATION')
      assert.equal(failure.code, 'REST_API_VALIDATION')
      assert.deepEqual(failure.details.fields, ['data.relationships.tags.data.0.id'])
      return true
    })
  })

  it('normalizes many-to-many relationship ids before pivot inserts and deletes', async () => {
    const tagRecord = createJsonApiDocument('tags', {
      name: 'Featured'
    })
    tagRecord.data.id = 'tag-1'

    await overrideApi.resources.tags.post({
      document: tagRecord,
      format: 'jsonapi'
    })

    const publisherRecord = createJsonApiDocument('publishers', {
      name: 'Tagged Press'
    })
    publisherRecord.data.id = 'publisher-tags'

    await overrideApi.resources.publishers.post({
      document: publisherRecord,
      format: 'jsonapi'
    })

    await overrideApi.resources.publishers.postRelationship({
      id: ' publisher-tags ',
      relationshipName: 'tags',
      relationshipData: [
        {
          type: 'tags',
          id: '  TAG-1  '
        }
      ],
      format: 'jsonapi'
    })

    let pivotRows = await loadStoredManyToManyLinks({
      api: overrideApi,
      ownerResource: 'publishers',
      relationshipName: 'tags',
      ownerId: 'PUBLISHER-TAGS'
    })

    assert.deepEqual(pivotRows, [{
      publisher_id: 'PUBLISHER-TAGS',
      tag_id: 'tag-1'
    }])

    await overrideApi.resources.publishers.deleteRelationship({
      id: 'publisher-tags',
      relationshipName: 'tags',
      relationshipData: [
        {
          type: 'tags',
          id: ' TAG-1 '
        }
      ],
      format: 'jsonapi'
    })

    pivotRows = await loadStoredManyToManyLinks({
      api: overrideApi,
      ownerResource: 'publishers',
      relationshipName: 'tags',
      ownerId: 'PUBLISHER-TAGS'
    })

    assert.deepEqual(pivotRows, [])
  })
})

describe('Default resource ID normalization', () => {
  it('keeps finite numbers and bigints as text, refuses other values, and normalizes a custom result again', async () => {
    const { defaultNormalizeResourceId, normalizeResourceId, requireExistingResourceId } = await import('../plugins/core/lib/querying-writing/resource-id-normalization.js')
    for (const value of [NaN, Infinity, -Infinity, {}, [], true, false, null, undefined, '', '   ']) {
      assert.equal(defaultNormalizeResourceId(value), null, String(value))
    }
    assert.equal(defaultNormalizeResourceId(0), '0')
    assert.equal(defaultNormalizeResourceId(-7), '-7')
    assert.equal(defaultNormalizeResourceId(10n), '10')
    assert.equal(defaultNormalizeResourceId(' a1 '), 'a1')
    // A custom normalizer's answer goes through the default rules too.
    assert.equal(normalizeResourceId('x', { vars: { normalizeId: () => 42 } }), '42')
    assert.equal(normalizeResourceId('x', { vars: { normalizeId: () => ({ id: 1 }) } }), null)
    assert.equal(normalizeResourceId('x', { vars: { normalizeId: () => ' padded ' } }), 'padded')
    assert.throws(() => requireExistingResourceId(NaN, { scopeName: 'books' }), error => {
      assert.equal(error.subtype, 'not_found')
      assert.deepEqual([error.message, error.details.resourceType, error.details.resourceId], ['books record not found', 'books', null])
      return true
    })
  })
})
