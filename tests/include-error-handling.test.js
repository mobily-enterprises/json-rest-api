import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { RestApiConfigurationError, RestApiValidationError } from '../lib/rest-api-errors.js'
import { refusalOf } from './helpers/test-utils.js'
import { processIncludes } from '../plugins/core/lib/querying/knex-process-includes.js'
import { loadRelationshipIdentifiers } from '../plugins/core/lib/querying/relationship-identifiers.js'
import { buildJsonApiResponse, toJsonApiRecord } from '../plugins/core/lib/querying/knex-json-api-transformers-querying.js'
import { includeLimitFor } from '../plugins/core/lib/querying/knex-window-queries.js'
import { buildFieldSelection } from '../plugins/core/lib/querying-writing/knex-field-helpers.js'
import { processIncludes as processIncludeTree } from '../plugins/core/lib/querying/knex-relationship-includes.js'

const resource = (tableName, structure = {}, schemaRelationships = {}) => ({
  vars: { schemaInfo: { tableName, idProperty: 'id', schemaStructure: { id: { type: 'integer' }, ...structure }, schemaRelationships } }
})

describe('Relationship metadata error boundaries', () => {
  for (const boundary of ['selection', 'conversion']) {
    for (const original of [new RestApiValidationError('Metadata rejected'), Object.freeze(new Error('Metadata failed')), null]) {
      it(`${boundary} retains ${original?.name || 'null'} metadata failures`, async () => {
        const relationships = {}
        Object.defineProperty(relationships, 'subject', { enumerable: true, get () { throw original } })
        const scope = resource('items', {}, relationships)
        if (boundary === 'conversion') {
          Object.defineProperty(scope.vars.schemaInfo, 'foreignKeyFields', { get () { throw original } })
        }
        await assert.rejects(async () => {
          if (boundary === 'selection') return buildFieldSelection(scope, { context: { scopeName: 'items', queryParams: {} } })
          return toJsonApiRecord(scope, { id: 1 }, 'items')
        }, error => {
          assert.equal(originalCause(error), original)
          if (original instanceof RestApiValidationError) assert.equal(error, original)
          else assert.deepEqual(error.context, { scopeName: 'items', phase: 'relationshipMetadata' })
          return true
        })
      })
    }
  }

  for (const boundary of ['includes', 'identifiers']) {
    for (const empty of [false, true]) {
      it(`${boundary} ${empty ? 'accepts empty work' : 'rejects missing required schema'}`, async () => {
        const records = empty ? [] : [{ id: 1 }]
        const log = { trace () {}, debug () {}, warn () {} }
        const read = () => boundary === 'includes'
          ? processIncludes({}, records, { scopes: {}, log, context: { scopeName: 'items', queryParams: { include: ['subject'] } } })
          : loadRelationshipIdentifiers(records, 'items', {})
        // Empty work reads nothing, so the missing schema is never consulted: no included resources, no linkage.
        if (empty) assert.deepEqual(await read(), boundary === 'includes' ? [] : undefined)
        else {
          await assert.rejects(read(), error => {
            assert.match(error.message, /Missing relationship schema for scope 'items'/)
            if (boundary === 'includes') assert.equal(error.context.phase, 'include')
            return true
          })
        }
      })
    }
  }
})
const originalCause = error => {
  while (error && typeof error === 'object' && Object.hasOwn(error, 'cause')) error = error.cause
  return error
}

for (const scenario of ['missing target', 'unknown relationship']) {
  for (const writer of ['none', 'throw', 'reject']) {
    it(`${scenario === 'missing target' ? 'refuses' : 'retains'} ${scenario} include handling with ${writer} warning writer`, async () => {
      const scopes = { items: resource('items', scenario === 'missing target' ? { groupId: { belongsTo: 'missing', as: 'group' } } : {}) }
      const records = [{ id: 1, groupId: 2 }]
      const calls = []
      const log = {
        trace () {},
        warn: (...args) => {
          calls.push(args)
          if (writer === 'throw') throw new Error('Diagnostic writer failed')
          if (writer === 'reject') return Promise.reject(new Error('Diagnostic writer failed'))
        }
      }
      const include = () => processIncludeTree({
        records, scopeName: 'items', includeTree: { group: {} }, included: new Map(), processedPaths: new Set()
      }, { context: { scopes, log, knex: { client: { config: { client: 'test' } } }, requestContext: { method: 'query' } } })
      if (scenario === 'missing target') {
        // The declaration is at fault: the shared refusal, whatever the log writer does, and nothing logged.
        await assert.rejects(include(), error => {
          const refusal = refusalOf(error, RestApiConfigurationError)
          assert.ok(refusal, `${error?.name}: ${error?.message}`)
          assert.equal(refusal.subtype, 'related_type_not_found')
          assert.equal(refusal.message, "Relationship 'items.group' names 'missing' as its belongsTo, but no resource 'missing' is registered. Add resource 'missing' or correct belongsTo.")
          return true
        })
        assert.deepEqual(calls, [])
        assert.deepEqual(records, [{ id: 1, groupId: 2 }])
        return
      }
      await include()
      assert.equal(calls.length, 1)
      const diagnostic = calls[0][1]
      assert.deepEqual([diagnostic.method, diagnostic.scopeName, diagnostic.phase, diagnostic.backend, diagnostic.transactionOutcome],
        ['query', 'items', 'include', 'test', 'none'])
      assert.deepEqual(records, [{ id: 1, groupId: 2 }])
    })
  }
}

describe('Include failures and secondary logging', () => {
  const scopes = {
    items: resource('items', { groupId: { type: 'integer', belongsTo: 'groups', as: 'group' } }, {
      subject: { belongsToPolymorphic: { types: ['groups'], typeField: 'subjectType', idField: 'subjectId' } }
    }),
    groups: resource('groups', {}, {
      items: { type: 'hasMany', target: 'items', foreignKey: 'groupId' },
      firstItem: { type: 'hasOne', target: 'items', foreignKey: 'groupId' },
      members: { type: 'manyToMany', target: 'items', through: 'memberships', foreignKey: 'groupId', otherKey: 'itemId' },
      mentions: { type: 'hasMany', target: 'items', via: 'subject' }
    }),
    memberships: resource('memberships')
  }
  const primaryValues = [new RestApiValidationError('Database boundary failed'), Object.freeze(new Error('Database boundary failed')), null]
  for (const [scopeName, include] of [['items', 'group'], ['groups', 'items'], ['groups', 'firstItem'], ['groups', 'members'], ['items', 'subject'], ['groups', 'mentions']]) {
    for (const primary of primaryValues) {
      for (const logging of ['success', 'throw', 'reject']) {
        it(`${scopeName}.${include} retains ${primary?.name || 'null'} with ${logging} logging`, async () => {
          let queryAttempts = 0
          const secondary = new Error('Error logger failed')
          const log = {
            trace () {},
            debug () {},
            warn () {},
            child () { return this },
            error () {
              if (logging === 'throw') throw secondary
              if (logging === 'reject') return Promise.reject(secondary)
            }
          }
          const knex = () => { queryAttempts++; throw primary }
          const context = { scopeName, queryParams: { include: [include] } }
          await assert.rejects(processIncludes(scopes[scopeName], [{ id: 1, groupId: 2, subjectType: 'groups', subjectId: 2 }], { scopes, log, knex, context }), error => {
            if (!(primary instanceof RestApiValidationError)) assert.equal(error.context.phase, 'include')
            for (let current = error; current && current !== primary; current = current.cause) {
              if (current.context) assert.equal(current.context.phase, 'include')
            }
            assert.equal(originalCause(error), primary)
            if (primary instanceof RestApiValidationError) assert.equal(error, primary)
            return true
          })
          assert.equal(queryAttempts, 1)
        })
      }
    }
  }
})

describe('Include limits and single-record responses', () => {
  const target = vars => ({ items: { vars } })

  it('takes a configured include limit as it is, or the target default capped by its maximum and 1000', () => {
    assert.equal(includeLimitFor('items', target({}), {}), 20)
    assert.equal(includeLimitFor('items', target({ queryDefaultLimit: 30, queryMaxLimit: 25 }), {}), 25)
    assert.equal(includeLimitFor('items', target({ queryDefaultLimit: 5000, queryMaxLimit: 5000 }), {}), 1000)
    assert.equal(includeLimitFor('items', target({ queryDefaultLimit: 5000, queryMaxLimit: 5000 }), { limit: 1500 }), 1500)
    assert.equal(includeLimitFor('items', target({}), { limit: 0 }), 0)
    for (const limit of [null, false]) assert.equal(includeLimitFor('items', target({}), { limit }), null)
  })

  it('refuses an include limit that is no non-negative integer, as compilation would', () => {
    for (const limit of [-1, 1.5, '10']) {
      assert.throws(() => includeLimitFor('items', target({}), { limit }), { message: 'Invalid include limit for items: expected a non-negative integer or null' }, String(limit))
    }
  })

  it('refuses a single-resource response without its record', async () => {
    await assert.rejects(buildJsonApiResponse(resource('items'), [], [], true, 'items', { queryParams: {} }), { message: 'A single-resource response requires a record' })
    assert.deepEqual((await buildJsonApiResponse(resource('items'), [], [], false, 'items', { queryParams: {} })).data, [])
  })
})
