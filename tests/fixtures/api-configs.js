import { JsonRestApi } from '../../lib/runtime/json-rest-api.js'
import {
  AutoFilterPlugin,
  FastifyPlugin,
  FileHandlingPlugin,
  LabelPlugin,
  QueryProjectionsPlugin,
  RestApiAnyapiKnexPlugin,
  RestApiKnexPlugin,
  RestApiPlugin,
  RowPolicyPlugin,
  SocketIOPlugin,
  readOnlyQueryBuilder
} from '../../index.js'
import { ExpressPlugin } from '../../plugins/core/connectors/express-plugin.js'
import express from 'express'
import { createServer } from 'http'
import { once } from 'node:events'
import { storageMode } from '../helpers/storage-mode.js'
import { createStorageAdapter } from '../../plugins/core/lib/storage/storage-adapter.js'

export async function useStoragePlugin (api, knex, { tenantId, storage = storageMode.mode, pluginOptions = {} } = {}) {
  if (storage === 'anyapi') {
    // The plugin's own start checks the canonical tables once (ensureSchema
    // defaults to true); ensureSchema: false models a deployment whose
    // migrations own the tables.
    const sanitizedName = api?.name ? api.name.replace(/[^A-Za-z0-9]+/g, '_').toLowerCase() : 'tenant'
    const effectiveTenantId = tenantId || api?.anyapi?.tenantId || `${sanitizedName}_tenant`
    api.anyapi = api.anyapi || {}
    api.anyapi.tenantId = effectiveTenantId
    await api.use(RestApiAnyapiKnexPlugin, { ...pluginOptions, knex, tenantId: effectiveTenantId })
    storageMode.setCurrentTenant(effectiveTenantId)
  } else if (storage === 'knex') {
    await api.use(RestApiKnexPlugin, { knex })
  } else {
    throw new Error(`Unknown fixture storage '${storage}'`)
  }
}

// Installs only the REST and storage plugins on the given Knex, without creating AnyAPI tables.
export async function installStorageOnKnex (knex, storage) {
  const api = new JsonRestApi({ name: 'storage-install-probe' })
  await api.use(RestApiPlugin)
  await useStoragePlugin(api, knex, { storage, tenantId: 'storage_install_probe', pluginOptions: { ensureSchema: false } })
  return api
}

export function mapTable (knex, api, tableName, resourceName) {
  if (api.anyapi) {
    storageMode.registerTable(knex, tableName, resourceName, api.anyapi?.tenantId)
  }
}

// The RestApiPlugin options a conformance caller may set, removed ones included so their refusals stay reachable;
// the factory's callers pass other fixtures' options too.
const CONFORMANCE_REST_OPTIONS = [
  'format', 'returning', 'queryDefaultLimit', 'queryMaxLimit', 'includeDepthLimit', 'enablePaginationCounts', 'idProperty', 'normalizeId',
  'inputRecord', 'inputRecords', 'simplified', 'simplifiedApi', 'simplifiedTransport', 'returnFullRecord', 'returnRecordApi', 'returnRecordTransport', 'isTransport'
]

export async function createConformanceApi (knex, { storage = storageMode.mode, itemOptions = {}, groupOptions = {}, groupFieldOptions = {}, itemNameOptions = {}, queryProjections = false, labelOptions, includeExpress = false, ...options } = {}) {
  const api = new JsonRestApi({ name: 'conformance', logger: options.logging?.logger })
  await api.use(RestApiPlugin, {
    format: 'jsonapi',
    returning: 'full',
    queryDefaultLimit: 20,
    queryMaxLimit: 50,
    ...Object.fromEntries(Object.entries(options).filter(([name]) => CONFORMANCE_REST_OPTIONS.includes(name)))
  })
  if (queryProjections) await api.use(QueryProjectionsPlugin)
  if (labelOptions) await api.use(LabelPlugin, labelOptions)
  await useStoragePlugin(api, knex, { storage, tenantId: 'conformance' })
  if (includeExpress) await api.use(ExpressPlugin, { mountPath: '/api' })
  await api.addResource('groups', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true } },
    relationships: { items: { type: 'hasMany', target: 'items', foreignKey: 'groupId' } },
    tableName: 'conformance_groups',
    ...groupOptions
  })
  await api.resources.groups.createKnexTable()
  mapTable(knex, api, 'conformance_groups', 'groups')
  await api.addResource('items', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true, maxLength: 60, search: true, ...itemNameOptions },
      note: { type: 'string', nullable: true },
      rank: { type: 'number', nullable: true, search: true },
      active: { type: 'boolean', defaultTo: true, search: true },
      score: { type: 'number', defaultTo: 0 },
      secret: { type: 'string', hidden: true },
      internal: { type: 'string', normallyHidden: true },
      transient: { type: 'string', virtual: true },
      groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true, search: true, ...groupFieldOptions }
    },
    // A schema of the caller's keeps the sortable names it still declares: table storage refuses the others.
    sortableFields: ['id', 'name', 'rank', 'active'].filter(name => name === 'id' || !itemOptions.schema || Object.hasOwn(itemOptions.schema, name)),
    tableName: 'conformance_items',
    ...itemOptions
  })
  await api.resources.items.createKnexTable()
  mapTable(knex, api, 'conformance_items', 'items')
  return api
}

// A resource added before the row-policy or autofilter plugin is installed.
// declare puts that plugin's own option (rowPolicy or autofilter) on the resource.
export async function createLatePolicyPluginApi (knex, { plugin, declare = false, tableName = 'late_policy_notes' }) {
  const api = new JsonRestApi({ name: `late-${plugin}` })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { tenantId: `late_${plugin.replace('-', '_')}` })
  const declaration = plugin === 'row-policy' ? { rowPolicy: 'workspace' } : { autofilter: 'workspace' }
  await api.addResource('late_notes', {
    schema: { id: { type: 'id' }, title: { type: 'string', required: true }, workspace_id: { type: 'string', nullable: true } },
    ...(declare ? declaration : {}),
    tableName
  })
  await api.resources.late_notes.createKnexTable()
  mapTable(knex, api, tableName, 'late_notes')
  if (plugin === 'row-policy') {
    await api.use(RowPolicyPlugin, {
      policies: {
        workspace: ({ query, context, column, value }) => {
          query.where(column('workspace_id'), value('workspace_id', context.workspace))
          return true
        }
      }
    })
  } else {
    await api.use(AutoFilterPlugin, {
      resolvers: { workspace: ({ context }) => context.workspace },
      presets: { workspace: { filters: [{ field: 'workspace_id', resolver: 'workspace' }] } }
    })
  }
  return api
}

export async function createAggregateApi (knex, { storage = storageMode.mode } = {}) {
  const api = new JsonRestApi({ name: 'aggregate' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full', queryDefaultLimit: 2, queryMaxLimit: 4 })
  await useStoragePlugin(api, knex, { storage, tenantId: 'aggregate' })
  await api.use(RowPolicyPlugin, {
    policies: {
      region: ({ query, context, queryPurpose, column, value }) => {
        context.policyPurposes?.push(queryPurpose)
        if (context.region === undefined) return true
        query.where(column('region'), value('region', context.region))
        return true
      }
    }
  })
  await api.use(AutoFilterPlugin, {
    resolvers: { workspace: ({ context }) => context.workspace },
    presets: { workspace: { filters: [{ field: 'workspace', resolver: 'workspace', required: false }] } }
  })
  await api.addResource('customers', {
    // A hidden ownership field, as an application hides its owner columns.
    schema: { id: { type: 'id' }, name: { type: 'string', required: true, indexed: true }, workspace: { type: 'string', nullable: true, hidden: true } },
    relationships: { sales: { type: 'hasMany', target: 'sales', foreignKey: 'customerId' } },
    searchSchema: { saleRegion: { type: 'string', actualField: 'sales.region' } },
    autofilter: 'workspace',
    tableName: 'aggregate_customers'
  })
  await api.resources.customers.createKnexTable()
  mapTable(knex, api, 'aggregate_customers', 'customers')
  await api.addResource('sales', {
    schema: {
      id: { type: 'id' },
      salesperson: { type: 'string', nullable: true, search: true },
      // An index of its own in table storage; an indexed slot on AnyAPI.
      region: { type: 'string', required: true, index: true, indexed: true, search: true },
      amount: { type: 'number', required: true },
      units: { type: 'integer', required: true },
      // A decimal: a product with it keeps the database's exact value.
      price: { type: 'number', precision: 12, scale: 2, nullable: true },
      closed: { type: 'boolean', defaultTo: false, search: true },
      closedOn: { type: 'date', nullable: true },
      closedAt: { type: 'dateTime', nullable: true },
      // Stored to whole seconds by a storage serializer.
      loggedAt: { type: 'dateTime', nullable: true, storage: { serialize: value => value == null ? null : new Date(Math.floor(Date.parse(value) / 1000) * 1000) } },
      workspace: { type: 'string', nullable: true },
      secret: { type: 'number', nullable: true, hidden: true },
      internal: { type: 'number', nullable: true, normallyHidden: true },
      cents: { type: 'integer', nullable: true, getter: value => value == null ? null : value / 100 },
      customerId: { type: 'id', belongsTo: 'customers', as: 'customer', nullable: true, search: true }
    },
    // A filter on the customer's name joins the customers table.
    searchSchema: { customerName: { type: 'string', actualField: 'customers.name' } },
    rowPolicy: 'region',
    autofilter: 'workspace',
    tableName: 'aggregate_sales'
  })
  await api.resources.sales.createKnexTable()
  mapTable(knex, api, 'aggregate_sales', 'sales')
  return api
}

// `fields` adds fields to the contacts resource, for registration checks.
export async function createFieldTypesApi (knex, { storage = storageMode.mode, fields = {} } = {}) {
  const api = new JsonRestApi({ name: 'field-types' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { storage, tenantId: 'field_types' })
  await api.addResource('contacts', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true },
      email: { type: 'email', nullable: true, search: true },
      token: { type: 'uuid', nullable: true, search: true },
      phone: { type: 'string', retired: true, required: true, defaultTo: 'unknown', nullable: true, search: true },
      score: { type: 'number', nullable: true },
      ...fields
    },
    searchSchema: { emailContains: { type: 'email', actualField: 'email', filterOperator: 'contains' } },
    tableName: 'field_type_contacts'
  })
  await api.resources.contacts.createKnexTable()
  mapTable(knex, api, 'field_type_contacts', 'contacts')
  return api
}

// An API in the selected storage on which addXid8Messages declares xid8_messages.
export async function createXid8Api (knex) {
  const api = new JsonRestApi({ name: 'xid8-api' })
  await api.use(RestApiPlugin, { format: 'plain' })
  await useStoragePlugin(api, knex)
  return api
}

// Declares messages with an xid8 `changed` field (PostgreSQL's transaction id) and its comparison filters, plus
// `searchSchema`'s fields, as resource `name`; registration refuses xid8 off Knex storage on PostgreSQL.
export function addXid8Messages (api, { name = 'xid8_messages', searchSchema = {} } = {}) {
  return api.addResource(name, {
    schema: { id: { type: 'id' }, body: { type: 'string', required: true }, changed: { type: 'xid8', nullable: true } },
    searchSchema: {
      changedSince: { type: 'xid8', actualField: 'changed', filterOperator: '>=' },
      changedBefore: { type: 'xid8', actualField: 'changed', filterOperator: '<' },
      changedIn: { type: 'array', actualField: 'changed', filterOperator: 'in' },
      changedBetween: { type: 'array', actualField: 'changed', filterOperator: 'between' },
      ...searchSchema
    },
    tableName: 'xid8_messages'
  })
}

export async function createFieldDependenciesApi (knex, { storage = storageMode.mode, onCall = () => {} } = {}) {
  const options = resourceType => ({
    idProperty: 'record_key',
    sortableFields: ['id', 'name'],
    queryFields: {
      projected: { type: 'string', normallyHidden: true, select: ({ knex, column }) => knex.raw('upper(??)', [column('base')]) }
    },
    schema: {
      record_key: { type: 'id' },
      name: { type: 'string', required: true },
      final: {
        type: 'string',
        computed: true,
        dependencies: ['middle', 'upperSource', 'projected'],
        compute: async ({ id, attributes }) => {
          await onCall({ resourceType, id, field: 'final' })
          return `${attributes.middle}|${attributes.upperSource}|${attributes.projected}`
        }
      },
      middle: {
        type: 'string',
        computed: true,
        normallyHidden: true,
        dependencies: ['upperSource'],
        compute: async ({ id, attributes }) => {
          await onCall({ resourceType, id, field: 'middle' })
          return `<${attributes.upperSource}>`
        }
      },
      side: {
        type: 'string',
        computed: true,
        dependencies: ['upperSource'],
        compute: async ({ id, attributes }) => {
          await onCall({ resourceType, id, field: 'side' })
          return attributes.upperSource
        }
      },
      upperSource: {
        type: 'string',
        runGetterAfter: ['suffix'],
        getter: async (value, { id, attributes }) => {
          await onCall({ resourceType, id, field: 'upperSource' })
          return `${attributes.suffix}:${value}`
        }
      },
      suffix: {
        type: 'string',
        normallyHidden: true,
        runGetterAfter: ['base', 'projected'],
        getter: async (value, { id, attributes }) => {
          await onCall({ resourceType, id, field: 'suffix' })
          return `${attributes.base}:${value}:${attributes.projected}`
        }
      },
      base: { type: 'string', normallyHidden: true, storage: { column: 'source_text' } },
      secret: { type: 'string', hidden: true },
      hiddenIntermediate: {
        type: 'string',
        computed: true,
        hidden: true,
        dependencies: ['secret'],
        compute: async ({ id, attributes }) => {
          await onCall({ resourceType, id, field: 'hiddenIntermediate' })
          return String(attributes.secret?.length ?? 0)
        }
      },
      secretLength: {
        type: 'string',
        computed: true,
        normallyHidden: true,
        dependencies: ['hiddenIntermediate'],
        compute: ({ attributes }) => attributes.hiddenIntermediate
      },
      identity: { type: 'string', computed: true, normallyHidden: true, dependencies: ['id', 'record_key'], compute: ({ id }) => id },
      ...(resourceType === 'items' ? { groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true } } : {})
    }
  })
  return createConformanceApi(knex, {
    storage,
    queryProjections: true,
    groupOptions: options('groups'),
    itemOptions: options('items')
  })
}

export async function createQueryConformanceApi (knex, { storage = storageMode.mode, counts = true, includeExpress = false, groupOptions = {}, pivotOnDelete, membershipOptions = {} } = {}) {
  const api = await createConformanceApi(knex, {
    storage,
    includeExpress,
    queryProjections: true,
    itemNameOptions: { indexed: true },
    enablePaginationCounts: counts,
    queryDefaultLimit: 2,
    queryMaxLimit: 3,
    groupOptions: {
      schema: { id: { type: 'id' }, name: { type: 'string', required: true, indexed: true } },
      queryFields: {
        sortLabel: {
          type: 'string',
          nullable: true,
          sortable: true,
          normallyHidden: true,
          select: ({ knex, column }) => knex.raw('CASE WHEN ?? = ? THEN NULL ELSE upper(??) END', [column('name'), 'First', column('name')])
        }
      },
      searchSchema: { childName: { type: 'string', actualField: 'items.name', filterOperator: 'contains' } },
      relationships: {
        items: { type: 'hasMany', target: 'items', foreignKey: 'groupId' },
        members: { type: 'manyToMany', target: 'items', through: 'memberships', foreignKey: 'groupId', otherKey: 'itemId' }
      },
      ...groupOptions
    },
    itemOptions: {
      defaultSort: ['rank'],
      relationships: {
        collections: { type: 'manyToMany', target: 'groups', through: 'memberships', foreignKey: 'itemId', otherKey: 'groupId' }
      },
      searchSchema: {
        nameContains: { type: 'string', actualField: 'name', filterOperator: 'contains' },
        nameStarts: { type: 'string', actualField: 'name', filterOperator: 'startsWith' },
        nameEnds: { type: 'string', actualField: 'name', filterOperator: 'endsWith' },
        above: { type: 'number', actualField: 'rank', filterOperator: '>' },
        range: { type: 'array', actualField: 'rank', filterOperator: 'between' },
        ranks: { type: 'array', actualField: 'rank', filterOperator: 'in' },
        otherRank: { type: 'number', nullable: true, actualField: 'rank', filterOperator: '!=' },
        eitherText: { type: 'string', oneOf: ['name', 'note'], filterOperator: 'contains' },
        allWords: { type: 'string', oneOf: ['name', 'note'], filterOperator: 'contains', splitBy: ',', matchAll: true },
        anyWords: { type: 'string', oneOf: ['name', 'note'], filterOperator: 'contains', splitBy: ',', matchAll: false },
        relatedWords: { type: 'string', oneOf: ['name', 'groups.name'], filterOperator: 'contains', splitBy: ',', matchAll: false },
        relatedAllWords: { type: 'string', oneOf: ['name', 'groups.name'], filterOperator: 'contains', splitBy: ',', matchAll: true },
        eitherRange: { type: 'array', oneOf: ['rank', 'score'], filterOperator: 'between' },
        customRank: { type: 'number', applyFilter: (query, input, { column, value }) => query.where(column('rank'), '>=', value('rank', input)) }
      },
      queryFields: {
        displayName: {
          type: 'string',
          sortable: true,
          select: ({ knex, column }) => knex.raw(
            knex.client.config.client === 'mysql2' ? 'concat(lower(??), ?)' : 'lower(??) || ?', [column('name'), ' ·']
          )
        },
        doubleRank: { type: 'number', sortable: true, select: ({ knex, column }) => knex.raw('?? * ?', [column('rank'), 2]) },
        privateRank: { type: 'number', hidden: true, select: ({ knex, column }) => knex.raw('??', [column('rank')]) },
        internalRank: { type: 'number', normallyHidden: true, select: ({ knex, column }) => knex.raw('??', [column('rank')]) }
      }
    }
  })
  await api.addResource('memberships', {
    tableName: 'conformance_memberships',
    schema: {
      id: { type: 'id' },
      groupId: { type: 'id', required: true, belongsTo: 'groups', as: 'group', storage: { column: 'parent_key' } },
      itemId: { type: 'id', required: true, belongsTo: 'items', as: 'item', storage: { column: 'child_key' } }
    },
    ...membershipOptions
  })
  await api.resources.memberships.createKnexTable()
  if (pivotOnDelete && storage === 'knex') {
    await knex.schema.alterTable('conformance_memberships', table => {
      table.foreign('child_key').references('id').inTable('conformance_items').onDelete(pivotOnDelete)
    })
  }
  mapTable(knex, api, 'conformance_memberships', 'memberships')
  if (storage === 'anyapi') {
    const items = await api.anyapi.registry.getDescriptor(api.anyapi.tenantId, 'items')
    const groups = await api.anyapi.registry.getDescriptor(api.anyapi.tenantId, 'groups')
    storageMode.registerLink(knex, 'conformance_memberships', 'items', 'collections', items.manyToMany.collections.relationship, groups.manyToMany.members.relationship, api.anyapi.tenantId)
  }
  return api
}

export async function createSearchPolicyApi (knex, { storage = storageMode.mode, app, connector, referenceSortDefaults = false, referenceSortCollisions = false } = {}) {
  const api = new JsonRestApi({ name: 'search-policy' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full', enablePaginationCounts: true })
  await useStoragePlugin(api, knex, { storage, tenantId: 'search_policy' })
  if (referenceSortCollisions) await api.use(QueryProjectionsPlugin)
  if (connector) await api.use(connector === 'fastify' ? FastifyPlugin : ExpressPlugin, { ...(connector === 'fastify' ? { app } : {}), mountPath: '/api' })
  await api.use(RowPolicyPlugin, {
    policies: {
      visible: ({ query, context, column, value }) => {
        if (context.visibility?.all) return true
        if (!context.visibility?.groups?.length) return false
        query.whereIn(column('access_group'), context.visibility.groups.map(group => value('access_group', group)))
        return true
      }
    }
  })
  await api.use(AutoFilterPlugin, {
    resolvers: { workspace: ({ context }) => context.scopeValues?.workspaceId },
    presets: { workspace: { filters: [{ field: 'workspace_id', resolver: 'workspace' }] } }
  })
  for (const [type, extra] of [
    ['teams', {
      sortableFields: ['id', 'name', 'parent', 'parent_id'],
      schema: { parent_id: { type: 'id', nullable: true, search: true, belongsTo: 'teams', as: 'parent', storage: { column: 'parent_ref' } } },
      relationships: { groups: { type: 'hasMany', target: 'groups', foreignKey: 'team_id' } },
      searchSchema: { groupName: { type: 'string', actualField: 'groups.name' } }
    }],
    ['groups', {
      schema: { team_id: { type: 'id', nullable: true, indexed: true, belongsTo: 'teams', as: 'team', storage: { column: 'team_ref' } } },
      relationships: { items: { type: 'hasMany', target: 'items', foreignKey: 'group_id' } },
      searchSchema: { itemName: { type: 'string', actualField: 'items.name' } }
    }],
    ['items', {
      sortableFields: ['id', 'name', 'group', 'group_id', 'groupRef'],
      ...(referenceSortDefaults ? { defaultSort: ['group_id', 'group', 'groupRef'] } : {}),
      ...(referenceSortCollisions
        ? {
            queryFields: { __jra_sort_value_2: { type: 'string', select: ({ knex, column }) => knex.raw('??', [column('name')]) } }
          }
        : {}),
      schema: {
        group_id: { type: 'id', nullable: true, search: true, belongsTo: 'groups', as: 'group', storage: { column: 'group_ref' } },
        ...(referenceSortCollisions ? { __jra_sort_value_0: { type: 'string', nullable: true, storage: { column: '__jra_sort_value_1' } } } : {})
      },
      searchSchema: {
        groupName: { type: 'string', actualField: 'groups.name' },
        groupNote: { type: 'string', nullable: true, actualField: 'groups.note' },
        eitherName: { type: 'string', oneOf: ['name', 'groups.name'], filterOperator: 'contains' },
        teamName: { type: 'string', actualField: 'groups.teams.name' },
        groupRef: { type: 'id', nullable: true, actualField: 'group_id' },
        groupRefNot: { type: 'id', nullable: true, actualField: 'group_id', filterOperator: '!=' },
        groupContains: { type: 'string', actualField: 'group_id', filterOperator: 'contains' },
        groupStarts: { type: 'string', actualField: 'group_id', filterOperator: 'startsWith' },
        groupEnds: { type: 'string', actualField: 'group_id', filterOperator: 'endsWith' },
        groupLike: { type: 'string', actualField: 'group_id', filterOperator: 'like' },
        teamContains: { type: 'string', actualField: 'groups.team_id', filterOperator: 'contains' },
        groupRefs: { type: 'array', actualField: 'group_id', filterOperator: 'in' },
        groupRange: { type: 'array', actualField: 'group_id', filterOperator: 'between' },
        eitherReference: { type: 'string', oneOf: ['name', 'group_id'], filterOperator: 'contains' },
        eitherJoinedReference: { type: 'string', oneOf: ['name', 'group_id', 'groups.name'], filterOperator: 'contains' },
        teamRef: { type: 'id', nullable: true, actualField: 'groups.team_id' }
      }
    }],
    ['notes', {
      sortableFields: ['id', 'name', 'subject_id', 'subject_type'],
      schema: {
        subject_id: { type: 'id', nullable: true, indexed: true, search: true, storage: { column: 'subject_ref' } },
        subject_type: { type: 'string', nullable: true, indexed: true, search: true, storage: { column: 'kind' } },
        external_id: { type: 'id', nullable: true, indexed: true, search: true, storage: { column: 'external_ref' } }
      },
      relationships: { subject: { belongsToPolymorphic: { types: ['items', 'groups'], typeField: 'subject_type', idField: 'subject_id' } } },
      searchSchema: {
        subjectName: { type: 'string', polymorphicField: 'subject', targetFields: { items: 'name', groups: 'name' } },
        subjectNote: { type: 'string', nullable: true, polymorphicField: 'subject', targetFields: { items: 'note', groups: 'note' } },
        subjectTeam: { type: 'string', polymorphicField: 'subject', targetFields: { items: 'group.team.name', groups: 'team.name' } },
        subjectTeamRef: { type: 'id', nullable: true, polymorphicField: 'subject', targetFields: { items: 'group.team_id', groups: 'team_id' } },
        subjectReferenceText: { type: 'string', polymorphicField: 'subject', targetFields: { items: 'group_id', groups: 'team_id' }, filterOperator: 'contains' },
        eitherSubject: { type: 'string', oneOf: ['name', 'subject_type'], filterOperator: 'contains' }
      }
    }]
  ]) {
    await api.addResource(type, {
      ...extra,
      idProperty: `${type}_key`,
      schema: {
        id: { type: 'id', storage: { column: `${type}_key` } },
        name: { type: 'string', required: true, indexed: true, search: true, storage: { column: 'label' } },
        note: { type: 'string', nullable: true, indexed: true, storage: { column: 'memo' } },
        access_group: { type: 'string', required: true, storage: { column: 'access_key' } },
        workspace_id: { type: 'string', required: true, storage: { column: 'workspace_key' } },
        ...extra.schema
      },
      rowPolicy: 'visible',
      autofilter: 'workspace',
      tableName: `search_policy_${type}`
    })
    await api.resources[type].createKnexTable()
    mapTable(knex, api, `search_policy_${type}`, type)
  }
  if (connector === 'express') api.http.express.mount(app)
  return api
}

export async function createManagedTransactionApi (knex, options = {}) {
  await knex.schema.createTable('managed_transaction_audit', table => {
    table.increments('id')
    table.string('message').notNullable()
  })
  return createIdConformanceApi(knex, options)
}

export async function createIdConformanceApi (knex, { storage = storageMode.mode, idType = 'integer', idColumnType, generatedIds = false, mappedIds = true, idCaseInsensitive = false, app, connector, bulk = false, membershipPolicy, manyToManyInclude, referenceCollation, collectionInclude, reversePolymorphicInclude = collectionInclude, polymorphicTargets = ['groups'], resourcePolicy, includeProjection = false, projectionSelect, inverseMembership = false, pivotCaseInsensitive = false, fieldCallback, relationshipSetter, computedDependencies = ['name'], queryMaxLimit, versioned = [], uniqueMembership = false, logging } = {}) {
  const api = new JsonRestApi({ name: 'id-conformance', logger: logging?.logger })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full', ...(queryMaxLimit === undefined ? {} : { queryMaxLimit }) })
  await useStoragePlugin(api, knex, { storage, tenantId: 'conformance' })
  let referenceColumnType
  if (storage === 'knex' && (referenceCollation === 'case-insensitive' || idCaseInsensitive || pivotCaseInsensitive)) {
    const client = knex.client.config.client
    if (client === 'pg') {
      await knex.raw("CREATE COLLATION jra_case_insensitive (provider = icu, locale = 'und-u-ks-level2', deterministic = false)")
      referenceColumnType = 'text collate jra_case_insensitive'
    } else referenceColumnType = client === 'mysql2' ? 'varchar(255) collate utf8mb4_unicode_ci' : 'text collate nocase'
  }
  if (membershipPolicy || resourcePolicy) await api.use(RowPolicyPlugin)
  if (includeProjection) await api.use(QueryProjectionsPlugin)
  if (bulk) {
    const { BulkOperationsPlugin } = await import('../../plugins/core/bulk-operations-plugin.js')
    await api.use(BulkOperationsPlugin, bulk === true ? {} : bulk)
  }
  if (connector) {
    await api.use(connector === 'fastify' ? FastifyPlugin : ExpressPlugin, {
      ...(connector === 'fastify' ? { app } : {}), mountPath: '/api'
    })
  }
  for (const type of ['groups', 'items']) {
    const idProperty = mappedIds ? `${type}_key` : 'id'
    await api.addResource(type, {
      idProperty,
      tableName: `conformance_${type}`,
      ...(referenceCollation && type === 'items' ? { sortableFields: ['id', 'name', 'group', 'groupId'] } : {}),
      ...(resourcePolicy ? { rowPolicy: resourcePolicy } : {}),
      ...(versioned.includes(type) ? { versionField: 'revision' } : {}),
      ...(includeProjection ? { queryFields: { displayName: { type: 'string', sortable: true, select: projectionSelect || (({ knex, column }) => knex.raw('upper(??)', [column('name')])) } } } : {}),
      schema: {
        id: { type: idType, required: !generatedIds, storage: { column: idProperty } },
        name: {
          type: 'string',
          required: true,
          search: true,
          storage: { column: 'display_name' },
          ...(fieldCallback
            ? {
                setter: (value, context) => fieldCallback('setter', type, value, context),
                getter: (value, context) => fieldCallback('getter', type, value, context)
              }
            : {})
        },
        ...(versioned.includes(type) ? { revision: { type: 'string', required: true } } : {}),
        ...(fieldCallback
          ? {
              derivedName: {
                type: 'string',
                computed: true,
                dependencies: computedDependencies,
                compute: context => fieldCallback('computed', type, context.attributes.name, context)
              }
            }
          : {}),
        ...(type === 'items'
          ? {
              active: { type: 'boolean', defaultTo: true },
              score: { type: 'number', defaultTo: 0 },
              groupId: { type: idType, nullable: true, belongsTo: 'groups', as: 'group', search: true, storage: { column: 'group_key' }, ...(relationshipSetter ? { setter: relationshipSetter } : {}) },
              subjectType: { type: 'string', nullable: true, storage: { column: 'subject_type' } },
              subjectId: { type: idType, nullable: true, storage: { column: 'subject_key' } }
            }
          : {})
      },
      relationships: type === 'groups'
        ? {
            items: { type: 'hasMany', target: 'items', foreignKey: 'groupId', ...(collectionInclude ? { include: collectionInclude } : {}) },
            firstItem: { type: 'hasOne', target: 'items', foreignKey: 'groupId' },
            ...(inverseMembership ? { members: { type: 'manyToMany', target: 'items', through: 'memberships', foreignKey: 'groupId', otherKey: 'itemId', ...(manyToManyInclude ? { include: manyToManyInclude } : {}) } } : {}),
            mentions: { type: 'hasMany', target: 'items', via: 'subject', ...(reversePolymorphicInclude ? { include: reversePolymorphicInclude } : {}) }
          }
        : {
            subject: { belongsToPolymorphic: { types: polymorphicTargets, typeField: 'subjectType', idField: 'subjectId' } },
            groups: { type: 'manyToMany', through: 'memberships', foreignKey: 'itemId', otherKey: 'groupId', ...(manyToManyInclude ? { include: manyToManyInclude } : {}) }
          }
    })
    if (storage === 'anyapi') {
      await api.resources[type].createKnexTable()
    } else {
      await knex.schema.createTable(`conformance_${type}`, table => {
        if (generatedIds) table.bigIncrements(idProperty)
        else if (idColumnType || idCaseInsensitive) table.specificType(idProperty, idColumnType || referenceColumnType).primary()
        else table[idType](idProperty).primary()
        table.string('display_name').notNullable()
        if (versioned.includes(type)) table.string('revision').notNullable()
        if (type === 'items') {
          table.boolean('active')
          table.float('score')
          if (referenceColumnType || idColumnType) table.specificType('group_key', referenceColumnType || idColumnType).nullable()
          else table[idType]('group_key').nullable()
          table.string('subject_type').nullable()
          if (idColumnType) table.specificType('subject_key', idColumnType).nullable()
          else table[idType]('subject_key').nullable()
        }
      })
    }
    mapTable(knex, api, `conformance_${type}`, type)
  }
  await api.addResource('memberships', {
    tableName: 'conformance_memberships',
    ...(membershipPolicy ? { rowPolicy: membershipPolicy } : {}),
    // A store that keeps each (item, group) edge once; other suites keep duplicate edges on purpose.
    ...(uniqueMembership ? { indexes: [{ unique: true, columns: ['itemId', 'groupId'] }] } : {}),
    schema: {
      id: { type: 'id' },
      itemId: { type: idType, required: true, belongsTo: 'items', as: 'item', storage: { column: 'item_key' } },
      groupId: { type: idType, required: true, belongsTo: 'groups', as: 'group', storage: { column: 'group_key' } }
    }
  })
  if (storage === 'knex' && (pivotCaseInsensitive || idColumnType)) {
    await knex.schema.createTable('conformance_memberships', table => {
      table.increments('id')
      table.specificType('item_key', pivotCaseInsensitive ? referenceColumnType : idColumnType).notNullable()
      table.specificType('group_key', pivotCaseInsensitive ? referenceColumnType : idColumnType).notNullable()
    })
  } else await api.resources.memberships.createKnexTable()
  mapTable(knex, api, 'conformance_memberships', 'memberships')
  if (connector === 'express') api.http.express.mount(app)
  if (storage === 'anyapi') {
    const descriptor = await api.anyapi.registry.getDescriptor(api.anyapi.tenantId, 'items')
    const groupsDescriptor = await api.anyapi.registry.getDescriptor(api.anyapi.tenantId, 'groups')
    storageMode.registerLink(knex, 'conformance_memberships', 'items', 'groups', descriptor.manyToMany.groups.relationship, groupsDescriptor.manyToMany?.members?.relationship, api.anyapi.tenantId)
  }
  return api
}

// Without knex the resources have no storage: only the routes and their transport schemas exist.
export async function createFastifySchemaApi (app, { knex } = {}) {
  const api = new JsonRestApi({ name: 'fastify-schema-test' })
  await api.use(RestApiPlugin, { format: 'jsonapi' })
  if (knex) await useStoragePlugin(api, knex)
  await api.use(FastifyPlugin, { app, mountPath: '/api' })
  await api.addResource('users', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true } },
    tableName: 'fastify_users'
  })
  await api.addResource('articles', {
    schema: {
      id: { type: 'id' },
      title: { type: 'string', required: true },
      body: { type: 'string' },
      author_id: { type: 'id', belongsTo: 'users', as: 'author' },
      internal_summary: { type: 'string', computed: true }
    },
    tableName: 'fastify_articles'
  })
  if (knex) {
    for (const [resource, table] of [['users', 'fastify_users'], ['articles', 'fastify_articles']]) {
      await api.resources[resource].createKnexTable()
      mapTable(knex, api, table, resource)
    }
  }
  await api.addRoute({ method: 'POST', path: '/api/custom-endpoint', handler: async ({ body }) => ({ echo: body }) })
  return api
}

export async function createConnectorParityApi (knex, { app, connector, returning = 'none', publicBaseUrl = '', transportHooks = true, logging, connectorOptions = {}, mount = true, fileHandling = false }) {
  const api = new JsonRestApi({ name: `connector-${connector}-${returning}`, logger: logging?.logger })
  await api.use(RestApiPlugin, {
    format: 'plain', returning, queryDefaultLimit: 2, queryMaxLimit: 5
  })
  await useStoragePlugin(api, knex)
  // The connector registers its file detector only where file handling is installed first.
  if (fileHandling) await api.use(FileHandlingPlugin)
  // A Fastify server takes its body limit from the Fastify instance (bodyLimit), not from the connector.
  await api.use(connector === 'fastify' ? FastifyPlugin : ExpressPlugin, {
    ...(connector === 'fastify' ? { app } : { requestSizeLimit: 1024 }), mountPath: '/api', publicBaseUrl, ...connectorOptions
  })
  if (transportHooks) {
    await api.customize({
      hooks: {
        'transport:request': {
          functionName: 'connector-parity-request',
          handler: async ({ context }) => {
            const headers = context.transport.request.headers
            if (headers['x-use-public-url-override'] === 'yes') context.urlPrefixOverride = 'https://trusted.example/api'
            if (headers['x-block-request'] === 'yes') context.reject(401, 'Blocked by connector parity hook', { title: 'Unauthorized' })
            if (headers['x-throw-request'] === 'yes') {
              await Promise.resolve()
              throw new Error('Connector request hook failed')
            }
            // Another library's error carrying an HTTP status (`status` or `statusCode`, as the header names).
            const statusField = headers['x-throw-status']
            if (statusField === 'status' || statusField === 'statusCode') {
              throw Object.assign(new Error('Upstream http://10.0.0.5/internal failed'), { [statusField]: 404 })
            }
            context.marker = headers['x-marker']
          }
        },
        'transport:response': {
          functionName: 'connector-parity-response',
          handler: ({ context }) => {
            context.transport.response.headers['x-connector-test'] = 'enabled'
            context.transport.response.headers.Vary = 'Origin'
          }
        }
      }
    })
  }
  await api.addResource('countries', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true, maxLength: 60, search: true },
      code: { type: 'string', maxLength: 2 },
      rank: { type: 'number', nullable: true, search: true },
      active: { type: 'boolean', defaultTo: true, search: true }
    },
    searchSchema: { rankBetween: { type: 'array', actualField: 'rank', filterOperator: 'between' } },
    relationships: { cities: { type: 'hasMany', target: 'cities', foreignKey: 'country_id' } },
    tableName: 'connector_countries'
  })
  await api.resources.countries.createKnexTable()
  mapTable(knex, api, 'connector_countries', 'countries')
  await api.addResource('cities', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true, search: true },
      country_id: { type: 'id', belongsTo: 'countries', as: 'country', nullable: true, storage: { column: 'country_ref' } }
    },
    tableName: 'connector_cities',
    format: 'jsonapi',
    returning: 'minimal'
  })
  await api.resources.cities.createKnexTable()
  mapTable(knex, api, 'connector_cities', 'cities')
  if (connector === 'express' && mount) api.http.express.mount(app)
  return api
}

// `count` resources with every route a resource gets (scope, relationship and bulk), for route-lookup costs.
export async function createRouteDispatchApi (knex, { app, count }) {
  const { BulkOperationsPlugin } = await import('../../plugins/core/bulk-operations-plugin.js')
  const api = new JsonRestApi({ name: `route-dispatch-${count}` })
  await api.use(RestApiPlugin, { format: 'jsonapi' })
  await useStoragePlugin(api, knex)
  await api.use(ExpressPlugin, { mountPath: '/api' })
  await api.use(BulkOperationsPlugin)
  for (let index = 0; index < count; index++) {
    await api.addResource(`dispatch_${index}`, {
      schema: { id: { type: 'id' }, name: { type: 'string' } },
      tableName: `route_dispatch_${index}`
    })
    await api.resources[`dispatch_${index}`].createKnexTable()
    mapTable(knex, api, `route_dispatch_${index}`, `dispatch_${index}`)
  }
  api.http.express.mount(app)
  return api
}

async function withTenantContext (tenantId, fn) {
  if (!storageMode.isAnyApi()) {
    return await fn()
  }

  const previousTenant = storageMode.currentTenant
  storageMode.setCurrentTenant(tenantId || storageMode.defaultTenant)
  try {
    return await fn()
  } finally {
    storageMode.setCurrentTenant(previousTenant)
  }
}

export async function createRegularSchemaApi (knex, resourceOptions = {}, pluginOptions = {}) {
  const api = new JsonRestApi({ name: 'regular-schema' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full', ...pluginOptions })
  await useStoragePlugin(api, knex, { storage: 'knex' })
  await api.addResource('items', { tableName: 'schema_records', idProperty: 'record_key', ...resourceOptions })
  return api
}

// Table storage: profiles keyed by user_id, the logical id field stored in that column (logical_id_profiles).
export async function createLogicalIdProfilesApi (knex) {
  const api = new JsonRestApi({ name: 'logical-id-write-validation-test' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { storage: 'knex' })
  await api.addResource('profiles', {
    tableName: 'logical_id_profiles',
    idProperty: 'user_id',
    schema: {
      id: { type: 'id', required: true, storage: { column: 'user_id' } },
      name: { type: 'string', required: true }
    }
  })
  await api.resources.profiles.createKnexTable()
  return api
}

export const PUT_CREATE_TENANT = 'put_create_parity_tenant'

// Either storage: profiles with the default id (put_create_profiles) and accounts keyed by account_id, which the
// schema does not declare (put_create_accounts).
export async function createPutCreateParityApi (knex, { storage = storageMode.mode } = {}) {
  const api = new JsonRestApi({ name: 'put-create-parity-test' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { storage, tenantId: PUT_CREATE_TENANT })
  await api.addResource('profiles', {
    tableName: 'put_create_profiles',
    schema: { id: { type: 'id' }, name: { type: 'string', required: true }, code: { type: 'string', required: true } }
  })
  await api.resources.profiles.createKnexTable()
  mapTable(knex, api, 'put_create_profiles', 'profiles')
  await api.addResource('accounts', {
    tableName: 'put_create_accounts',
    idProperty: 'account_id',
    schema: { name: { type: 'string', required: true }, code: { type: 'string', required: true } }
  })
  await api.resources.accounts.createKnexTable()
  mapTable(knex, api, 'put_create_accounts', 'accounts')
  return api
}

// Either storage, for patchWhereIds and patchWhere, whose rows share one record: tasks declare their id, which
// successor's validator compares it with (shared_patch_tasks); notes declare none (shared_patch_notes).
export async function createSharedPatchApi (knex, { storage = storageMode.mode } = {}) {
  const api = new JsonRestApi({ name: 'shared-patch-test' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { storage, tenantId: 'shared_patch_tenant' })
  await api.addResource('tasks', {
    tableName: 'shared_patch_tasks',
    schema: {
      id: { type: 'id' },
      title: { type: 'string', required: true, maxLength: 40 },
      successor: {
        type: 'string',
        nullable: true,
        validator: (value, record) => value != null && String(value) === String(record.id) ? 'A task cannot succeed itself' : undefined
      }
    }
  })
  await api.resources.tasks.createKnexTable()
  mapTable(knex, api, 'shared_patch_tasks', 'tasks')
  await api.addResource('notes', {
    tableName: 'shared_patch_notes',
    schema: { title: { type: 'string', required: true, maxLength: 40 } }
  })
  await api.resources.notes.createKnexTable()
  mapTable(knex, api, 'shared_patch_notes', 'notes')
  return api
}

export async function createAnyApiFieldEvolutionApi (knex, {
  fields = {}, canonicalFieldsMap, searchSchema, sortableFields, createTable = true, tenantId = 'field_evolution',
  pluginOptions, declare = true, logger, includeExpress = false, codeOnlyResource = false,
  groupRelationships, related = false, extraResources = 0
} = {}) {
  const api = new JsonRestApi({ name: 'field-evolution', logger })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { storage: 'anyapi', tenantId, pluginOptions })
  if (includeExpress) await api.use(ExpressPlugin, { mountPath: '/api' })
  // Stored JSON cannot carry normalizeId, so only code can declare this resource.
  if (codeOnlyResource) {
    await api.addResource('scored', {
      schema: { id: { type: 'id' }, name: { type: 'string' } },
      normalizeId: value => String(value)
    })
  }
  // Undeclared instances load stored resources on demand.
  if (!declare) return api
  await api.addResource('groups', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true } },
    ...(groupRelationships ? { relationships: groupRelationships } : {})
  })
  await api.addResource('items', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true }, ...fields },
    ...(canonicalFieldsMap ? { canonicalFieldsMap } : {}),
    ...(searchSchema ? { searchSchema } : {}),
    ...(sortableFields ? { sortableFields } : {}),
    // Items reach tags through the item_tags pivot.
    ...(related ? { relationships: { tags: { type: 'manyToMany', target: 'tags', through: 'item_tags', foreignKey: 'item_id', otherKey: 'tag_id' } } } : {})
  })
  if (related) {
    await api.addResource('tags', { schema: { id: { type: 'id' }, name: { type: 'string', required: true } } })
    await api.addResource('item_tags', {
      schema: {
        id: { type: 'id' },
        item_id: { type: 'id', belongsTo: 'items', as: 'item' },
        tag_id: { type: 'id', belongsTo: 'tags', as: 'tag' }
      }
    })
    // Notes point at an item or a group.
    await api.addResource('notes', {
      schema: {
        id: { type: 'id' },
        body: { type: 'string', required: true },
        subject_type: { type: 'string', nullable: true },
        subject_id: { type: 'id', nullable: true }
      },
      relationships: { subject: { belongsToPolymorphic: { types: ['items', 'groups'], typeField: 'subject_type', idField: 'subject_id' } } }
    })
  }
  // Plain resources `extra_1` .. `extra_<n>`, for costs that follow the number of stored resources.
  for (let index = 1; index <= extraResources; index++) {
    await api.addResource(`extra_${index}`, { schema: { id: { type: 'id' }, name: { type: 'string', required: true } } })
  }
  if (createTable) await api.resources.items.createKnexTable()
  return api
}

// One `items` resource whose fields declare `unique`, on either storage; `options` adds resource options.
// Without `declare`, an AnyAPI server loads the stored resource on demand.
export async function createUniqueDeclarationApi (knex, { storage, fields = {}, options = {}, declare = true, logger }) {
  const api = new JsonRestApi({ name: 'unique-declaration', logger })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { storage, tenantId: 'unique_declaration' })
  if (!declare) return api
  await api.addResource('items', { schema: { id: { type: 'id' }, name: { type: 'string' }, ...fields }, ...options })
  return api
}

// One `items` resource whose `lock_version` field, declared as given, is its lockVersionField; table storage by default.
export async function createLockVersionDeclarationApi (knex, { lockVersion, storage = 'knex', lockVersionField = 'lock_version', versionField }) {
  const api = new JsonRestApi({ name: 'lock-version-declaration' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { storage, tenantId: 'lock_version_declaration' })
  await api.addResource('items', {
    schema: { id: { type: 'id' }, name: { type: 'string' }, ...(lockVersion ? { lock_version: lockVersion } : {}) },
    lockVersionField,
    ...(versionField === undefined ? {} : { versionField })
  })
  return api
}

// AnyAPI resources with unique fields, shaped like mercbot's tables: a shared
// contacts table and per-person notes, both put away through obsolete_at.
const UNIQUE_FIELD_RESOURCES = {
  contacts: {
    email: { type: 'email', nullable: true, unique: { ignoreCase: true, liveWhenNull: 'obsolete_at' } },
    badge: { type: 'integer', nullable: true, unique: true },
    phone: { type: 'string', nullable: true, search: true },
    obsolete_at: { type: 'dateTime', nullable: true },
    met_at: { type: 'dateTime', nullable: true, unique: { liveWhenNull: 'obsolete_at' } }
  },
  // One badge per contact (a one-to-one link), each label once per contact.
  badges: {
    contact_id: { type: 'id', belongsTo: 'contacts', as: 'contact', nullable: true, unique: true },
    label: { type: 'string', nullable: true, unique: { scope: ['contact_id'] } }
  },
  notes: {
    title: { type: 'string', nullable: true, unique: { scope: ['whose'], ignoreCase: true, liveWhenNull: 'obsolete_at' } },
    whose: { type: 'string', nullable: true, indexed: true, search: true },
    obsolete_at: { type: 'dateTime', nullable: true }
  }
}

export const DECLARED_UNIQUE_TABLES = { badges: 'declared_unique_badges', holders: 'declared_unique_holders', badgeHolders: 'declared_unique_badge_holders', projects: 'declared_unique_projects', holderCards: 'declared_unique_holder_cards' }

// Badges with two declared unique fields, `code` and `number` (stored in `badge_number`), and an undeclared `label`,
// in either storage mode; `app` mounts the Express connector under /api. Holders hold badges through a pivot whose
// (holder, badge) pair is a declared unique index on table storage. Projects belong to the context's workspace
// (`scopeValues.workspaceId`), their name unique within it: an index on table storage, a scoped key on AnyAPI.
// A holder has at most one holder card: its unique belongs-to field is sent as the `holder` relationship. With
// `app`, the bulk routes (/api/<type>/bulk) are mounted too.
export async function createDeclaredUniqueApi (knex, { storage = storageMode.mode, app } = {}) {
  const api = new JsonRestApi({ name: 'declared-unique' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { storage, tenantId: 'declared_unique' })
  await api.use(AutoFilterPlugin, {
    resolvers: { workspace: ({ context }) => context.scopeValues?.workspaceId },
    presets: { workspace: { filters: [{ field: 'workspace_id', resolver: 'workspace' }] } }
  })
  if (app) {
    await api.use(ExpressPlugin, { mountPath: '/api' })
    const { BulkOperationsPlugin } = await import('../../plugins/core/bulk-operations-plugin.js')
    await api.use(BulkOperationsPlugin)
  }
  const anyapi = storage === 'anyapi'
  await api.addResource('badges', {
    schema: {
      id: { type: 'id' },
      code: { type: 'string', required: true, unique: true },
      number: { type: 'integer', nullable: true, unique: true, storage: { column: 'badge_number' } },
      label: { type: 'string', nullable: true }
    },
    tableName: 'declared_unique_badges'
  })
  await api.resources.badges.createKnexTable()
  mapTable(knex, api, 'declared_unique_badges', 'badges')
  await api.addResource('holders', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true } },
    relationships: { badges: { type: 'manyToMany', target: 'badges', through: 'badge_holders', foreignKey: 'holder_id', otherKey: 'badge_id' } },
    tableName: DECLARED_UNIQUE_TABLES.holders
  })
  await api.resources.holders.createKnexTable()
  mapTable(knex, api, DECLARED_UNIQUE_TABLES.holders, 'holders')
  await api.addResource('badge_holders', {
    schema: {
      id: { type: 'id' },
      holder_id: { type: 'id', required: true, belongsTo: 'holders', as: 'holder' },
      badge_id: { type: 'id', required: true, belongsTo: 'badges', as: 'badge' }
    },
    // The pair is unique on table storage only: AnyAPI refuses unique indexes.
    ...(anyapi ? {} : { indexes: [{ columns: ['holder_id', 'badge_id'], unique: true }] }),
    tableName: DECLARED_UNIQUE_TABLES.badgeHolders
  })
  await api.resources.badge_holders.createKnexTable()
  mapTable(knex, api, DECLARED_UNIQUE_TABLES.badgeHolders, 'badge_holders')
  await api.addResource('projects', {
    schema: {
      id: { type: 'id' },
      workspace_id: { type: 'string', required: true },
      name: { type: 'string', required: true, ...(anyapi ? { unique: { scope: ['workspace_id'] } } : {}) }
    },
    autofilter: 'workspace',
    ...(anyapi ? {} : { indexes: [{ columns: ['workspace_id', 'name'], unique: true }] }),
    tableName: DECLARED_UNIQUE_TABLES.projects
  })
  await api.resources.projects.createKnexTable()
  mapTable(knex, api, DECLARED_UNIQUE_TABLES.projects, 'projects')
  await api.addResource('holder_cards', {
    schema: {
      id: { type: 'id' },
      holder_id: { type: 'id', required: true, unique: true, belongsTo: 'holders', as: 'holder' },
      label: { type: 'string', nullable: true }
    },
    tableName: DECLARED_UNIQUE_TABLES.holderCards
  })
  await api.resources.holder_cards.createKnexTable()
  mapTable(knex, api, DECLARED_UNIQUE_TABLES.holderCards, 'holder_cards')
  if (app) api.http.express.mount(app)
  return api
}

export const NULL_KEY_LABELS_TABLE = 'null_key_labels'

// Labels whose (owner, name) key is unique with a null owner counting as one value: `indexes` declares it
// with `nullsDistinct: false` (or the `indexes` given). The table is created when `createTable` is set.
// `serverVersion` replaces the version the API observed, as another server would have answered it.
export async function createNullKeyLabelsApi (knex, { storage = storageMode.mode, indexes, createTable = true, serverVersion } = {}) {
  const api = new JsonRestApi({ name: 'null-key-labels' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { storage, tenantId: 'null_key_labels' })
  if (serverVersion) api.knex.capabilities.dbInfo = { ...api.knex.capabilities.dbInfo, version: serverVersion }
  await api.addResource('null_key_labels', {
    schema: {
      id: { type: 'id' },
      owner: { type: 'string', nullable: true },
      name: { type: 'string', required: true }
    },
    indexes: indexes ?? [{ columns: ['owner', 'name'], unique: true, nullsDistinct: false }],
    tableName: NULL_KEY_LABELS_TABLE
  })
  if (createTable) await api.resources.null_key_labels.createKnexTable()
  mapTable(knex, api, NULL_KEY_LABELS_TABLE, 'null_key_labels')
  return api
}

export async function createUniqueFieldsApi (knex, { tenantId = 'unique_fields', unique = true, includeExpress = false } = {}) {
  const api = new JsonRestApi({ name: `unique-fields-${tenantId}` })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { storage: 'anyapi', tenantId })
  if (includeExpress) await api.use(ExpressPlugin, { mountPath: '/api' })
  const withoutUnique = fields => Object.fromEntries(Object.entries(fields).map(([name, { unique: _unique, ...definition }]) => [name, definition]))
  for (const [name, fields] of Object.entries(UNIQUE_FIELD_RESOURCES)) {
    await api.addResource(name, { schema: { id: { type: 'id' }, ...(unique ? fields : withoutUnique(fields)) } })
  }
  return api
}

export async function createSchemaEnrichmentApi (knex, {
  storage = storageMode.mode, hooks = {}, fields = {}, searchSchema, resourceOptions = {},
  app, connector = 'express', label = false, projections = false, resourceName = 'items',
  autofilterOptions, rowPolicyOptions, logging, bulk = false, createTable = true, connectorOptions = {}
} = {}) {
  const api = new JsonRestApi({ name: 'schema-enrichment', logger: logging?.logger })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { storage, tenantId: 'schema_enrichment' })
  if (autofilterOptions !== undefined) await api.use(AutoFilterPlugin, autofilterOptions)
  if (rowPolicyOptions !== undefined) await api.use(RowPolicyPlugin, rowPolicyOptions)
  if (label) await api.use(LabelPlugin, typeof label === 'object' ? label : {})
  if (projections) await api.use(QueryProjectionsPlugin)
  if (bulk) {
    const { BulkOperationsPlugin } = await import('../../plugins/core/bulk-operations-plugin.js')
    await api.use(BulkOperationsPlugin)
  }
  await api.customize({ hooks })
  if (app) {
    if (connector === 'fastify') await api.use(FastifyPlugin, { app, mountPath: '/api', ...connectorOptions })
    else {
      await api.use(ExpressPlugin, { mountPath: '/api', ...connectorOptions })
      api.http.express.mount(app)
    }
  }
  await api.addResource(resourceName, {
    schema: {
      name: { type: 'string', search: true },
      amount: { type: 'string', search: true },
      obsolete: { type: 'string', search: true },
      ...fields
    },
    searchSchema,
    tableName: 'schema_enrichment_items',
    ...resourceOptions
  })
  if (createTable) await api.resources[resourceName].createKnexTable()
  mapTable(knex, api, 'schema_enrichment_items', resourceName)
  return api
}

export async function createAnyApiTemporalMigrationApi (knex, { tenantId = 'migration_a' } = {}) {
  const api = new JsonRestApi({ name: 'temporal-migration' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full', queryDefaultLimit: 2, queryMaxLimit: 5 })
  await useStoragePlugin(api, knex, { storage: 'anyapi', tenantId })
  await api.addResource('people', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true } },
    canonicalFieldsMap: { name: 'string_1' },
    relationships: { events: { type: 'hasMany', target: 'events', foreignKey: 'personId' } }
  })
  await api.resources.people.createKnexTable()
  await api.addResource('events', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true },
      day: { type: 'date', nullable: true, search: true },
      atTime: { type: 'time', temporalPrecision: 6, nullable: true, search: true },
      occurredAt: { type: 'dateTime', nullable: true, search: true },
      personId: { type: 'id', belongsTo: 'people', as: 'person', nullable: true }
    },
    sortableFields: ['id', 'day', 'atTime', 'occurredAt'],
    canonicalFieldsMap: { name: 'string_1', day: 'string_8', atTime: 'string_10', occurredAt: 'date_3', personId: 'rel_1_id' },
    relationships: { guests: { type: 'manyToMany', target: 'people', through: 'attendance', foreignKey: 'eventId', otherKey: 'personId' } }
  })
  await api.resources.events.createKnexTable()
  return api
}

export async function seedLegacyAnyApiTemporalData (knex, { count = 4 } = {}) {
  const sqlite = knex.client.config.client === 'better-sqlite3'
  const timestamp = value => knex.client.config.client === 'pg' ? `${value}Z` : value
  for (const tenant of ['migration_a', 'migration_b']) {
    const config = await knex('any_resource_configs').where({ tenant_id: tenant, resource: 'events' }).first()
    for (const [field, index] of [['day', 1], ['atTime', 2]]) {
      await knex('any_field_configs').where({ resource_config_id: config.id, field_name: field })
        .update({ slot_type: 'date', slot_index: index, slot_column: `date_${index}` })
    }
    await knex('any_records').insert({ tenant_id: tenant, resource: 'people', logical_id: '1', string_1: tenant, date_1: timestamp('1999-01-01 00:00:00') })
    for (let index = 1; index <= count; index++) {
      const day = index < 3 ? '2024-02-29' : '2024-03-01'
      const isNull = index === 4
      await knex('any_records').insert({
        tenant_id: tenant,
        resource: 'events',
        logical_id: String(index),
        string_1: `${tenant} event ${index}`,
        date_1: isNull ? null : sqlite ? Date.parse(`${day}T00:00:00Z`) : timestamp(`${day} 00:00:00`),
        date_2: isNull ? null : sqlite ? '12:34:56.123' : timestamp('2000-01-01 12:34:56.123'),
        date_3: isNull ? null : timestamp('2024-02-29 23:59:59.987'),
        rel_1_id: '1',
        rel_1_type: 'people'
      })
    }
    await knex('any_links').insert({
      tenant_id: tenant,
      relationship: `${tenant}:events:guests`,
      left_resource: 'events',
      left_id: '1',
      right_resource: 'people',
      right_id: '1',
      payload: JSON.stringify({ note: tenant })
    })
  }
}

export const STORAGE_MAPPING_CREATED_AT = '2026-08-25T12:34:56.789Z'
const STORAGE_MAPPING_CALCULATED_AT = new Date('2026-08-25T23:45:01.987Z')

// Writes an RFC 3339 dateTime as SQL's 'YYYY-MM-DD HH:MM:SS'.
const serializeDateTimeForSql = (value) => {
  if (value == null) return null
  if (typeof value !== 'string') {
    throw new Error('serializeDateTimeForSql expects an RFC 3339 string after schema validation')
  }
  return new Date(value).toISOString().replace('T', ' ').slice(0, 19)
}

// Table storage only: countries (mapped_countries) and profiles (mapped_profiles) whose fields map to other
// columns or serialize temporal values for storage, and verbatim_profiles, stored under its exact field names.
// mapped_profiles also has an undeclared is_admin column, and profiles writes add context.undeclaredAttributes.
export async function createStorageMappingApi (knex) {
  const api = new JsonRestApi({ name: 'storage-mapping-test' })
  await api.use(RestApiPlugin, {
    format: 'jsonapi',
    returning: 'full'
  })
  await api.use(RestApiKnexPlugin, { knex })
  await api.addResource('countries', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true } },
    relationships: { profiles: { type: 'hasMany', target: 'profiles', foreignKey: 'countryId' } },
    tableName: 'mapped_countries'
  })
  await api.resources.countries.createKnexTable()
  await api.addResource('profiles', {
    schema: {
      id: { type: 'id' },
      displayName: { type: 'string', required: true, search: true },
      loginCount: { type: 'number', defaultTo: 0 },
      lastSeenAt: {
        type: 'dateTime',
        nullable: true,
        temporalPrecision: 0,
        getter: (value) => value == null ? value : new Date(value),
        storage: { serialize: serializeDateTimeForSql }
      },
      createdAt: { type: 'dateTime', temporalPrecision: 3, defaultTo: () => new Date(STORAGE_MAPPING_CREATED_AT).toISOString() },
      calculatedAt: { type: 'dateTime', temporalPrecision: 0, computed: true, compute: () => new Date(STORAGE_MAPPING_CALCULATED_AT) },
      birthDate: { type: 'date', nullable: true },
      openingTime: { type: 'time', nullable: true, temporalPrecision: 2 },
      observedAtMs: { type: 'epochMilliseconds', nullable: true },
      observedAtSeconds: { type: 'epochSeconds', nullable: true },
      countryId: { type: 'id', nullable: true, belongsTo: 'countries', as: 'country' },
      externalRef: { type: 'string', nullable: true, search: true, storage: { column: 'legacy_ref' } },
      confirmationToken: { type: 'string', virtual: true }
    },
    // A hook that copies keys the schema does not declare into the write, as a careless application hook might.
    hooks: {
      beforeDataCall: { functionName: 'add-undeclared-attributes', handler: ({ context }) => { Object.assign(context.inputRecord.data.attributes, context.undeclaredAttributes) } }
    },
    tableName: 'mapped_profiles'
  })
  await api.resources.profiles.createKnexTable()
  // A column no field declares.
  await knex.schema.alterTable('mapped_profiles', table => { table.boolean('is_admin').defaultTo(false) })
  await api.addResource('verbatim_profiles', {
    storage: { naming: 'exact' },
    schema: { id: { type: 'id' }, displayName: { type: 'string', required: true }, loginCount: { type: 'number', defaultTo: 0 } },
    tableName: 'verbatim_profiles'
  })
  await api.resources.verbatim_profiles.createKnexTable()
  return api
}

export async function createTemporalBoundaryApi (knex, { storage = storageMode.mode, transforms = false, onSerialize, collectionInclude } = {}) {
  const serializeTemporal = (value, details) => {
    onSerialize?.(value, details)
    if (knex.client.config.client === 'pg') return value
    return value == null ? null : value.replace('T', ' ').replace(/Z$/, '')
  }
  const api = new JsonRestApi({ name: 'temporal-boundaries' })
  await api.use(RestApiPlugin, {
    format: 'jsonapi',
    returning: 'full',
    queryDefaultLimit: 2,
    queryMaxLimit: 3
  })
  await api.use(QueryProjectionsPlugin)
  await useStoragePlugin(api, knex, { storage })
  const producedAt = {
    type: 'dateTime',
    temporalPrecision: 0,
    computed: true,
    compute: () => new Date('2026-09-08T01:02:03.456Z')
  }
  await api.addResource('people', {
    schema: { id: { type: 'id' }, name: { type: 'string' }, producedAt },
    relationships: { events: { type: 'hasMany', target: 'events', foreignKey: 'personId', ...(collectionInclude ? { include: collectionInclude } : {}) } },
    tableName: 'temporal_people'
  })
  await api.resources.people.createKnexTable()
  mapTable(knex, api, 'temporal_people', 'people')
  await api.addResource('events', {
    sortableFields: ['id', 'name', 'occurredAt', 'day', 'atTime', 'observedAtMs', 'observedAtSeconds', 'serializedAt'],
    searchSchema: {
      serializedIn: { type: 'array', actualField: 'serializedAt', filterOperator: 'in' },
      occurredIn: { type: 'array', actualField: 'occurredAt', filterOperator: 'in' },
      daysIn: { type: 'array', actualField: 'day', filterOperator: 'in' },
      timesIn: { type: 'array', actualField: 'atTime', filterOperator: 'in' }
    },
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true },
      occurredAt: { type: 'dateTime', temporalPrecision: 6, nullable: true, search: true },
      day: { type: 'date', nullable: true, search: true },
      atTime: { type: 'time', temporalPrecision: 3, nullable: true, search: true },
      defaultOccurredAt: { type: 'dateTime', nullable: true, search: true },
      defaultTime: { type: 'time', nullable: true, search: true },
      observedAtMs: { type: 'epochMilliseconds', nullable: true, search: true },
      observedAtSeconds: { type: 'epochSeconds', nullable: true, search: true },
      serializedAt: {
        type: 'dateTime',
        temporalPrecision: 6,
        nullable: true,
        search: true,
        storage: { serialize: serializeTemporal }
      },
      personId: { type: 'id', belongsTo: 'people', as: 'person', nullable: true },
      subjectId: { type: 'number', nullable: true },
      subjectType: { type: 'string', nullable: true },
      producedAt,
      ...(transforms
        ? {
            transformedAt: {
              type: 'dateTime',
              nullable: true,
              temporalPrecision: 3,
              setter: async value => value == null ? null : new Date(new Date(value).getTime() + 60000),
              getter: async value => value == null ? null : new Date(new Date(value).getTime() + 1000)
            },
            computedDay: { type: 'date', computed: true, compute: () => new Date('2024-02-29T23:59:59.987Z') },
            computedTime: { type: 'time', temporalPrecision: 2, computed: true, compute: () => new Date('2024-02-29T23:59:59.987Z') },
            computedEpoch: { type: 'epochMilliseconds', computed: true, compute: () => 1709251199987n }
          }
        : {})
    },
    queryFields: {
      projectedDay: {
        type: 'date',
        sortable: true,
        normallyHidden: true,
        select: ({ knex, column }) => knex.raw('??', [column('day')])
      },
      projectedTime: {
        type: 'time',
        temporalPrecision: 3,
        sortable: true,
        normallyHidden: true,
        select: ({ knex, column }) => knex.raw('??', [column('atTime')])
      },
      projectedSerializedAt: {
        type: 'dateTime',
        temporalPrecision: 6,
        sortable: true,
        normallyHidden: true,
        select: ({ knex, column }) => knex.raw('??', [column('serializedAt')])
      },
      projectedAt: {
        type: 'dateTime',
        temporalPrecision: 3,
        sortable: true,
        select: ({ knex, column }) => knex.raw('??', [column('occurredAt')])
      }
    },
    relationships: {
      subject: { belongsToPolymorphic: { types: ['people'], typeField: 'subjectType', idField: 'subjectId' } }
    },
    tableName: 'temporal_events'
  })
  await api.resources.events.createKnexTable()
  mapTable(knex, api, 'temporal_events', 'events')
  return api
}

/**
 * Creates a basic API configuration with Countries, Publishers, Authors, Books
 */
export async function createBasicApi (knex, pluginOptions = {}) {
  const apiName = pluginOptions.apiName || 'basic-test-api'
  const tablePrefix = pluginOptions.tablePrefix || 'basic'
  const api = new JsonRestApi({
    logger: pluginOptions.logging?.logger,
    name: apiName,
  })

  const previousTenant = storageMode.currentTenant
  const tenantId = storageMode.isAnyApi()
    ? (pluginOptions.tenantId || `${tablePrefix}_tenant`)
    : storageMode.defaultTenant
  if (storageMode.isAnyApi()) {
    storageMode.setCurrentTenant(tenantId)
  }

  const restApiOptions = {
    format: 'jsonapi',
    returning: 'full',
    ...pluginOptions['rest-api']  // Merge any custom options for rest-api plugin
  }

  await api.use(RestApiPlugin, restApiOptions)
  await useStoragePlugin(api, knex, { tenantId })

  // Add Express plugin if requested
  if (pluginOptions.includeExpress) {
    await api.use(ExpressPlugin, {
      mountPath: '/api',  // Default mount path for tests
      ...(pluginOptions.express || {})
    })
  }
  if (pluginOptions.bulk) {
    const { BulkOperationsPlugin } = await import('../../plugins/core/bulk-operations-plugin.js')
    await api.use(BulkOperationsPlugin, pluginOptions.bulk)
  }

  try {
  // Countries table
    await api.addResource('countries', {
      schema: {
        id: { type: 'id' },
        name: { type: 'string', required: true, search: true },
        code: { type: 'string', unique: true },
        ...pluginOptions.countryFields
      },
      relationships: {
        publishers: { type: 'hasMany', target: 'publishers', foreignKey: 'country_id' },
        books: { type: 'hasMany', target: 'books', foreignKey: 'country_id' }
      },
      tableName: `${tablePrefix}_countries`
    })
    await api.resources.countries.createKnexTable()
    mapTable(knex, api, `${tablePrefix}_countries`, 'countries')

    // Publishers table
    await api.addResource('publishers', {
      schema: {
        id: { type: 'id' },
        name: { type: 'string', required: true },
        country_id: { type: 'number', nullable: true, belongsTo: 'countries', as: 'country' }
      },
      relationships: {
        books: { type: 'hasMany', target: 'books', foreignKey: 'publisher_id' },
        authors: { type: 'hasMany', target: 'authors', foreignKey: 'publisher_id' }
      },
      tableName: `${tablePrefix}_publishers`
    })
    await api.resources.publishers.createKnexTable()
    mapTable(knex, api, `${tablePrefix}_publishers`, 'publishers')

    // Authors table
    await api.addResource('authors', {
      schema: {
        id: { type: 'id' },
        name: { type: 'string', required: true },
        publisher_id: { type: 'number', nullable: true, belongsTo: 'publishers', as: 'publisher' }
      },
      relationships: {
        books: { type: 'manyToMany', through: 'book_authors', foreignKey: 'author_id', otherKey: 'book_id' }
      },
      tableName: `${tablePrefix}_authors`
    })
    await api.resources.authors.createKnexTable()
    mapTable(knex, api, `${tablePrefix}_authors`, 'authors')

    // Books table
    await api.addResource('books', {
      schema: {
        id: { type: 'id' },
        title: { type: 'string', required: true, search: true },
        country_id: { type: 'number', required: true, belongsTo: 'countries', as: 'country', search: true },
        publisher_id: { type: 'number', nullable: true, belongsTo: 'publishers', as: 'publisher', search: true }
      },
      relationships: {
        authors: { type: 'manyToMany', through: 'book_authors', foreignKey: 'book_id', otherKey: 'author_id' }
      },
      ...(pluginOptions.bookSearchSchema ? { searchSchema: pluginOptions.bookSearchSchema } : {}),
      tableName: `${tablePrefix}_books`
    })
    await api.resources.books.createKnexTable()
    mapTable(knex, api, `${tablePrefix}_books`, 'books')

    // Book-Authors pivot table
    await api.addResource('book_authors', {
      schema: {
        id: { type: 'id' },
        book_id: { type: 'number', required: true, belongsTo: 'books', as: 'book', ...(pluginOptions.mappedPivot ? { storage: { column: 'volume_ref' } } : {}) },
        author_id: { type: 'number', required: true, belongsTo: 'authors', as: 'author', ...(pluginOptions.mappedPivot ? { storage: { column: 'writer_ref' } } : {}) }
      },
      tableName: `${tablePrefix}_book_authors`
    })
    await api.resources.book_authors.createKnexTable()
    mapTable(knex, api, `${tablePrefix}_book_authors`, 'book_authors')
    if (storageMode.isAnyApi()) {
      const descriptorTenant = api.anyapi?.tenantId || tenantId
      const booksDescriptor = await api.anyapi.registry.getDescriptor(descriptorTenant, 'books')
      const authorsDescriptor = await api.anyapi.registry.getDescriptor(descriptorTenant, 'authors')
      const relationshipKey = booksDescriptor?.manyToMany?.authors?.relationship
      const inverseRelationshipKey = authorsDescriptor?.manyToMany?.books?.relationship
      storageMode.registerLink(
        knex, `${tablePrefix}_book_authors`,
        'books',
        'authors',
        relationshipKey,
        inverseRelationshipKey, api.anyapi.tenantId
      )
    }

    return api
  } finally {
    if (storageMode.isAnyApi()) {
      storageMode.setCurrentTenant(previousTenant)
    }
  }
}

export async function createReturnRecordApi (knex, pluginOptions = {}) {
  const apiName = pluginOptions.apiName || 'return-record-test-api'
  const tablePrefix = pluginOptions.tablePrefix || 'return'

  const api = new JsonRestApi({
    name: apiName,
  })

  const previousTenant = storageMode.currentTenant
  const tenantId = storageMode.isAnyApi()
    ? (pluginOptions.tenantId || `${tablePrefix}_tenant`)
    : storageMode.defaultTenant
  if (storageMode.isAnyApi()) {
    storageMode.setCurrentTenant(tenantId)
  }

  await api.use(RestApiPlugin, {
    format: 'jsonapi',
    returning: 'full',
    ...pluginOptions['rest-api']
  })
  await useStoragePlugin(api, knex, { tenantId })

  try {
    await api.addResource('global_items', {
      schema: {
        id: { type: 'id' },
        name: { type: 'string', required: true },
        format: { type: 'string' },
        returning: { type: 'string' },
        queryParams: { type: 'string' },
        data: { type: 'object', getter: value => typeof value === 'string' ? JSON.parse(value) : value }
      },
      tableName: `${tablePrefix}_global_items`
    })
    await api.resources.global_items.createKnexTable()
    mapTable(knex, api, `${tablePrefix}_global_items`, 'global_items')

    await api.addResource('scope_items', {
      schema: {
        id: { type: 'id' },
        name: { type: 'string', required: true },
        format: { type: 'string' },
        returning: { type: 'string' },
        queryParams: { type: 'string' },
        data: { type: 'object', getter: value => typeof value === 'string' ? JSON.parse(value) : value }
      },
      tableName: `${tablePrefix}_scope_items`,
      returning: 'minimal',

    })
    await api.resources.scope_items.createKnexTable()
    mapTable(knex, api, `${tablePrefix}_scope_items`, 'scope_items')
  } finally {
    if (storageMode.isAnyApi()) {
      storageMode.setCurrentTenant(previousTenant)
    }
  }

  return api
}

export async function createFixtureIsolationApis (sharedDb, separateDb) {
  const first = await createBasicApi(sharedDb, { tablePrefix: 'isolation_left', tenantId: 'isolation_first' })
  await first.resources.countries.post({
    format: 'jsonapi',
    document: { data: { type: 'countries', attributes: { name: 'Before another API' } } }
  })
  const second = await createBasicApi(sharedDb, { tablePrefix: 'isolation_right', tenantId: 'isolation_second' })
  const third = await createBasicApi(separateDb, { tablePrefix: 'isolation_left', tenantId: 'isolation_third' })
  const afterSetup = await first.resources.countries.query({ format: 'jsonapi' })
  return { first, second, third, afterSetup }
}

export async function seedFixtureIsolationApis ({ first, second, third }) {
  for (const [api, name] of [[first, 'First'], [second, 'Second'], [third, 'Third']]) {
    await api.resources.countries.post({
      format: 'jsonapi',
      document: { data: { type: 'countries', attributes: { name } } }
    })
  }
}

/**
 * Creates a small API that uses logical camelCase belongsTo fields with default snake_case storage mapping.
 * This reproduces the full JSON:API linkage path where storage column names differ from logical field names.
 */
export async function createCamelCaseBelongsToApi (knex, { storage = storageMode.mode, ...pluginOptions } = {}) {
  const apiName = pluginOptions.apiName || 'camelcase-belongsto-test-api'
  const tablePrefix = pluginOptions.tablePrefix || 'camel_fk'

  const api = new JsonRestApi({
    name: apiName,
  })

  await api.use(RestApiPlugin, {
    format: 'jsonapi',
    returning: 'full',
    ...(pluginOptions['rest-api'] || {})
  })

  await useStoragePlugin(api, knex, { storage, tenantId: 'camel_fk' })

  await api.addResource('countries', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true }
    },
    tableName: `${tablePrefix}_countries`
  })

  await api.addResource('publishers', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true },
      countryId: { type: 'number', nullable: true, belongsTo: 'countries', as: 'country' }
    },
    tableName: `${tablePrefix}_publishers`
  })
  for (const resource of ['countries', 'publishers']) {
    if (storage === 'knex') await api.resources[resource].createKnexTable()
    mapTable(knex, api, `${tablePrefix}_${resource}`, resource)
  }

  return api
}

// Items link to owners, whose rows carry a JSON profile, and to tags, which a
// row policy hides once archived. On table storage the items table declares a
// database foreign key to each. `ownerPermission` is a checkPermissions hook
// for owners alone.
export async function createLinkCheckApi (knex, { storage = storageMode.mode, ownerPermission, app } = {}) {
  const api = new JsonRestApi({ name: 'link-checks' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'none' })
  await useStoragePlugin(api, knex, { storage, tenantId: 'link_checks' })
  if (app) {
    await api.use(ExpressPlugin, { mountPath: '/api' })
    const { BulkOperationsPlugin } = await import('../../plugins/core/bulk-operations-plugin.js')
    await api.use(BulkOperationsPlugin)
  }
  await api.use(RowPolicyPlugin, {
    policies: { notArchived: ({ query, column }) => { query.where(column('archived'), false); return true } }
  })
  await api.addResource('lc_owners', {
    schema: { id: { type: 'id' }, name: { type: 'string' }, profile: { type: 'object', nullable: true } },
    ...(ownerPermission ? { hooks: { checkPermissions: { functionName: 'lc-owner-permission', handler: ownerPermission } } } : {})
  })
  await api.addResource('lc_tags', {
    schema: { id: { type: 'id' }, name: { type: 'string' }, archived: { type: 'boolean', defaultTo: false } },
    rowPolicy: 'notArchived'
  })
  const foreignKey = (column, table) => ({ name: `lc_items_${column}_fk`, columns: [column], referencedTableName: table, referencedColumns: ['id'] })
  await api.addResource('lc_items', {
    schema: {
      id: { type: 'id' },
      title: { type: 'string' },
      owner_id: { type: 'id', nullable: true, belongsTo: 'lc_owners', as: 'owner' },
      tag_id: { type: 'id', nullable: true, belongsTo: 'lc_tags', as: 'tag' }
    },
    ...(storage === 'knex' ? { foreignKeys: [foreignKey('owner_id', 'lc_owners'), foreignKey('tag_id', 'lc_tags')] } : {})
  })
  for (const name of ['lc_owners', 'lc_tags', 'lc_items']) {
    await api.resources[name].createKnexTable()
    mapTable(knex, api, name, name)
  }
  if (app) api.http.express.mount(app)
  return api
}

// Table storage: sl_things linking, through columns a declared foreign key protects, to targets that narrow
// nothing (sl_owners), that a row policy narrows (sl_secrets, archived rows hidden from every context), that a
// filtering hook of the app's own narrows (sl_hooked, which calls onHookedLinkRead for each linkage read) and that
// an ownership autofilter narrows (sl_teamed); loose_owner_id links sl_owners without a foreign key.
export async function createSystemLinkageApi (knex, { onHookedLinkRead = () => {} } = {}) {
  const api = new JsonRestApi({ name: 'system-linkage-api' })
  await api.use(RestApiPlugin)
  await api.use(RestApiKnexPlugin, { knex })
  await api.use(RowPolicyPlugin, {
    policies: {
      notArchived: ({ query, column }) => { query.where(column('archived'), false); return true }
    }
  })
  await api.use(AutoFilterPlugin, {
    resolvers: { team: ({ context }) => context.scopeValues?.teamId },
    presets: { team: { filters: [{ field: 'team_id', resolver: 'team' }] } }
  })
  await api.addResource('sl_owners', { schema: { id: { type: 'id' }, name: { type: 'string' } } })
  await api.addResource('sl_secrets', {
    schema: { id: { type: 'id' }, name: { type: 'string' }, archived: { type: 'boolean', defaultTo: false } },
    rowPolicy: 'notArchived'
  })
  await api.addResource('sl_hooked', {
    schema: { id: { type: 'id' }, name: { type: 'string' } },
    hooks: {
      knexQueryFiltering: {
        functionName: 'sl-hooked-filter',
        handler: ({ context }) => { if (context.knexQuery?.queryPurpose === 'relationship-identifiers') onHookedLinkRead() }
      }
    }
  })
  await api.addResource('sl_teamed', {
    schema: { id: { type: 'id' }, name: { type: 'string' }, team_id: { type: 'string' } },
    autofilter: 'team'
  })
  const link = (target, as) => ({ type: 'id', nullable: true, belongsTo: target, as, references: { table: target } })
  await api.addResource('sl_things', {
    schema: {
      id: { type: 'id' },
      title: { type: 'string' },
      owner_id: link('sl_owners', 'owner'),
      loose_owner_id: { type: 'id', nullable: true, belongsTo: 'sl_owners', as: 'loose_owner' },
      secret_id: link('sl_secrets', 'secret'),
      hooked_id: link('sl_hooked', 'hooked'),
      teamed_id: link('sl_teamed', 'teamed')
    }
  })
  for (const name of ['sl_owners', 'sl_secrets', 'sl_hooked', 'sl_teamed', 'sl_things']) await api.resources[name].createKnexTable()
  return api
}

// Two things: the first links one target of each kind; the second an archived secret, the other team's row and,
// through loose_owner_id, an owner that does not exist. Written to the tables directly, since the API refuses a
// link to a row that is gone.
export async function seedSystemLinkage (knex) {
  await knex('sl_owners').insert([{ id: 1, name: 'one' }])
  await knex('sl_secrets').insert([{ id: 1, name: 'kept', archived: false }, { id: 2, name: 'archived', archived: true }])
  await knex('sl_hooked').insert([{ id: 1, name: 'hooked' }])
  await knex('sl_teamed').insert([{ id: 1, name: 'ours', team_id: 't1' }, { id: 2, name: 'theirs', team_id: 't2' }])
  await knex('sl_things').insert([
    { id: 1, title: 'first', owner_id: 1, loose_owner_id: 1, secret_id: 1, hooked_id: 1, teamed_id: 1 },
    { id: 2, title: 'second', owner_id: 1, loose_owner_id: 99, secret_id: 2, hooked_id: null, teamed_id: 2 }
  ])
}

// `count` more things from id 101, each linking targets of its own: every other one an archived secret and the
// other team's row.
export async function seedMoreSystemLinkage (knex, count) {
  for (let offset = 0; offset < count; offset += 100) {
    const ids = Array.from({ length: Math.min(100, count - offset) }, (_, index) => 101 + offset + index)
    await knex('sl_owners').insert(ids.map(id => ({ id, name: `owner ${id}` })))
    await knex('sl_secrets').insert(ids.map(id => ({ id, name: `secret ${id}`, archived: id % 2 === 0 })))
    await knex('sl_hooked').insert(ids.map(id => ({ id, name: `hooked ${id}` })))
    await knex('sl_teamed').insert(ids.map(id => ({ id, name: `teamed ${id}`, team_id: id % 2 ? 't1' : 't2' })))
    await knex('sl_things').insert(ids.map(id => ({ id, title: `thing ${id}`, owner_id: id, loose_owner_id: id, secret_id: id, hooked_id: id, teamed_id: id })))
  }
}

export const FORCE_INDEX_OWNER_INDEX = 'fi_paths_owner'

// Units a caller sees through stored paths: the policy reads the paths of the
// caller's workspace, nested in a whereIn, through a read-only view of the
// table (context.nested 'view', as an owned-table reader builds) or a scoped
// query ('scoped', as a join source), hinted with the owner index when
// context.forced. The one index on the paths' owner leaves the unit read out,
// so for an owner that holds nearly every path the planner scans the table.
async function pathedUnits ({ query, context, db, column, system, api }) {
  if (system) return true
  const paths = context.nested === 'scoped'
    ? (await api.resources.fi_paths.scopedQuery({ transaction: db, alias: 'p' }, { scopeValues: context.scopeValues })).query.select('p.unit_id')
    : readOnlyQueryBuilder(db('fi_paths')).select('unit_id').where('workspace_id', context.scopeValues.workspaceId)
  query.whereIn(column('id'), context.forced ? paths.forceIndex(FORCE_INDEX_OWNER_INDEX) : paths)
  return true
}

// Table storage: fi_paths, owned by workspaces and indexed by owner alone, and fi_units, read through pathedUnits.
export async function createForceIndexApi (knex) {
  const api = new JsonRestApi({ name: 'force-index-test-api' })
  await api.use(RestApiPlugin, { format: 'plain', returning: 'full', queryMaxLimit: 100 })
  await useStoragePlugin(api, knex, { storage: 'knex' })
  await api.use(RowPolicyPlugin, { policies: { pathed: pathedUnits } })
  await api.use(AutoFilterPlugin, {
    resolvers: { workspace: ({ context }) => context.scopeValues?.workspaceId },
    presets: { workspace: { filters: [{ field: 'workspace_id', resolver: 'workspace' }] } }
  })
  await api.addResource('fi_paths', {
    schema: {
      id: { type: 'id' },
      workspace_id: { type: 'string', required: true },
      unit_id: { type: 'integer', required: true },
      depth: { type: 'integer', required: true }
    },
    autofilter: 'workspace',
    indexes: [{ columns: ['workspace_id'], name: FORCE_INDEX_OWNER_INDEX }],
    tableName: 'fi_paths'
  })
  await api.addResource('fi_units', {
    schema: { id: { type: 'id' }, workspace_id: { type: 'string', required: true }, name: { type: 'string', required: true } },
    autofilter: 'workspace',
    rowPolicy: 'pathed',
    indexes: [{ columns: ['workspace_id', 'name'] }],
    tableName: 'fi_units'
  })
  for (const table of ['fi_paths', 'fi_units']) await api.resources[table].createKnexTable()
  return api
}

// Units 1-3 in ws-a and 4 in ws-b; 300 paths of ws-a's units with ws-b's two paths between them, so a scan of the
// table passes them. Answers ws-b's path ids.
export async function seedForceIndexApi (knex) {
  await knex('fi_units').insert([1, 2, 3].map(id => ({ id, workspace_id: 'ws-a', name: `U${id}` })).concat({ id: 4, workspace_id: 'ws-b', name: 'U4' }))
  const paths = (from, count) => Array.from({ length: count }, (_, index) => ({ workspace_id: 'ws-a', unit_id: 1 + (from + index) % 3, depth: from + index }))
  await knex('fi_paths').insert(paths(0, 150))
  await knex('fi_paths').insert([{ workspace_id: 'ws-b', unit_id: 4, depth: 0 }, { workspace_id: 'ws-b', unit_id: 4, depth: 1 }])
  await knex('fi_paths').insert(paths(150, 150))
  return (await knex('fi_paths').where({ workspace_id: 'ws-b' }).orderBy('id').pluck('id')).map(String)
}

// People a row policy narrows to the caller's workspace, hiding archived people,
// on ordinary tables people listed in tc_blocked and the person a session value
// names (on PostgreSQL the setting tc.hidden_person by name; on MySQL and
// MariaDB ordinary tables, the user variable @tc_hidden_person by id); notes
// link to them.
export async function createTransactionCheckApi (knex, { storage = storageMode.mode } = {}) {
  const api = new JsonRestApi({ name: 'transaction-checks' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'none' })
  await useStoragePlugin(api, knex, { storage, tenantId: 'transaction_checks' })
  if (storage === 'knex') {
    await knex.schema.createTable('tc_blocked', table => {
      table.increments('id')
      table.integer('person_id').notNullable()
    })
  }
  const sameWorkspace = ({ query, context, system, column, value }) => {
    if (system) return true
    if (context.workspace === undefined) return false
    query.where(column('workspace'), value('workspace', context.workspace))
    return true
  }
  await api.use(RowPolicyPlugin, {
    policies: {
      workspaceNotes: sameWorkspace,
      workspacePeople: params => {
        if (params.system) return true
        if (!sameWorkspace(params)) return false
        params.query.where(params.column('archived'), false)
        if (storage === 'knex') params.query.whereNotIn(params.column('id'), params.db('tc_blocked').select('person_id'))
        if (knex.client.config.client === 'pg') {
          params.query.whereRaw("?? is distinct from nullif(current_setting('tc.hidden_person', true), '')", [params.column('name')])
        }
        if (knex.client.config.client === 'mysql2' && storage === 'knex') params.query.whereRaw('?? <> coalesce(@tc_hidden_person, 0)', [params.column('id')])
        return true
      }
    }
  })
  await api.addResource('tc_people', {
    schema: { id: { type: 'id' }, name: { type: 'string' }, workspace: { type: 'string' }, archived: { type: 'boolean', defaultTo: false } },
    rowPolicy: 'workspacePeople'
  })
  await api.addResource('tc_notes', {
    schema: {
      id: { type: 'id' },
      title: { type: 'string' },
      workspace: { type: 'string' },
      author_id: { type: 'id', nullable: true, belongsTo: 'tc_people', as: 'author' },
      editor_id: { type: 'id', nullable: true, belongsTo: 'tc_people', as: 'editor' }
    },
    rowPolicy: 'workspaceNotes'
  })
  for (const name of ['tc_people', 'tc_notes']) {
    await api.resources[name].createKnexTable()
    mapTable(knex, api, name, name)
  }
  return api
}

export async function seedCanonicalLinkRows (knex, rows) {
  for (let offset = 0; offset < rows.length; offset += 100) {
    await knex('any_links').insert(rows.slice(offset, offset + 100))
  }
}

export async function seedStorageAdapterRecords (knex, schemaInfo, records) {
  const adapter = createStorageAdapter({ knex, schemaInfo })
  const rows = records.map(({ id, ...attributes }) => {
    const row = { ...adapter.toStorageRow(attributes), [adapter.getIdColumn()]: id }
    const descriptor = schemaInfo.descriptor
    if (descriptor) {
      row[descriptor.canonical.tenantColumn] = descriptor.tenant
      row[descriptor.canonical.resourceColumn] = descriptor.resource
    }
    return row
  })
  await knex(adapter.getTableName()).insert(rows)
}

// PostgreSQL plans from table statistics, and a table created empty keeps an
// estimate of no rows until autovacuum analyzes it. A test that seeds thousands
// of rows and reads them at once refreshes the statistics, so that its reads are
// not planned as reads of a handful of rows.
export async function analyzeSeededTables (knex) {
  if (knex.client.config.client === 'pg') await knex.raw('analyze')
}

export async function seedUnqueriedIdConformanceApi (knex, api, ids = ['0', '1']) {
  const insert = (type, id, attributes) => seedStorageAdapterRecords(knex, api.resources[type].vars.schemaInfo, [{ id, ...attributes }])
  for (const id of ids) {
    await insert('groups', id, { name: `Group ${id}` })
    await insert('items', id, { name: `Item ${id}`, groupId: id, subjectType: 'groups', subjectId: id, active: true, score: 0 })
    if (api.anyapi) {
      await api.anyapi.links.attachMany({
        scopeName: 'items',
        relName: 'groups',
        context: { id, db: knex },
        relData: [{ type: 'groups', id }]
      })
    } else await insert('memberships', String(Number(id) + 1), { itemId: id, groupId: id })
  }
}

// The rows of seedUnqueriedIdConformanceApi, a hundred per statement: canonical links copy the
// row attachMany writes for the first ID.
export async function seedUnqueriedIdConformanceRows (knex, api, ids) {
  const schemaInfo = type => api.resources[type].vars.schemaInfo
  for (let offset = 0; offset < ids.length; offset += 100) {
    const chunk = ids.slice(offset, offset + 100)
    await seedStorageAdapterRecords(knex, schemaInfo('groups'), chunk.map(id => ({ id, name: `Group ${id}` })))
    await seedStorageAdapterRecords(knex, schemaInfo('items'), chunk.map(id => ({ id, name: `Item ${id}`, groupId: id, subjectType: 'groups', subjectId: id, active: true, score: 0 })))
    if (!api.anyapi) await seedStorageAdapterRecords(knex, schemaInfo('memberships'), chunk.map(id => ({ id: String(Number(id) + 1), itemId: id, groupId: id })))
  }
  if (!api.anyapi || ids.length === 0) return
  const [first, ...rest] = ids
  await api.anyapi.links.attachMany({ scopeName: 'items', relName: 'groups', context: { id: first, db: knex }, relData: [{ type: 'groups', id: first }] })
  const { id: _, ...template } = await knex('any_links').where({ left_id: first, right_id: first }).first()
  await seedCanonicalLinkRows(knex, rest.map(id => ({ ...template, left_id: id, right_id: id })))
}

export async function createRelationshipIncludeStorageAdapterApi (knex) {
  const api = new JsonRestApi({
    name: 'relationship-include-storage-adapter-test',
  })

  await api.use(RestApiPlugin, {
    format: 'jsonapi',

  })
  await api.use(RestApiKnexPlugin, { knex })

  await knex.schema.createTable('uninitialized_pets', table => {
    table.increments('id').primary()
    table.string('first_name').notNullable()
    table.string('last_name').notNullable()
  })
  await knex.schema.createTable('uninitialized_bookings', table => {
    table.increments('id').primary()
    table.string('reference').notNullable()
    table.integer('pet_id').notNullable()
  })

  await api.addResource('pets', {
    schema: {
      id: { type: 'id' },
      firstName: { type: 'string', required: true },
      lastName: { type: 'string', required: true }
    },
    tableName: 'uninitialized_pets'
  })

  await api.addResource('bookings', {
    schema: {
      id: { type: 'id' },
      reference: { type: 'string', required: true },
      petId: {
        type: 'id',
        required: true,
        belongsTo: 'pets',
        as: 'pet'
      }
    },
    tableName: 'uninitialized_bookings'
  })

  return api
}

export async function seedRelationshipIncludeStorageAdapterApi (knex) {
  await knex('uninitialized_pets').insert({
    id: 7,
    first_name: 'Coco',
    last_name: 'Spaniel'
  })
  await knex('uninitialized_bookings').insert({
    id: 41,
    reference: 'BOOK-41',
    pet_id: 7
  })
}

// Cross-table filter paths: two foreign keys to the same resource, and an unindexed target field.
// misconfigured adds filters whose configuration only a query can find wrong: a belongsTo to an undeclared
// resource and a polymorphic path with an unknown segment. (Registration refuses an ambiguous or unindexed
// path and a polymorphic filter naming no relationship.)
// searchPaths adds working filters of each kind: a plain one, a belongsTo path and a polymorphic path.
export async function createCrossTableFilterApi (knex, { storage = storageMode.mode, misconfigured = false, searchPaths = false } = {}) {
  const api = new JsonRestApi({ name: 'cross-table-filters' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { storage, tenantId: 'cross_table_filters' })
  const definitions = {
    people: {
      // An object field: PostgreSQL has no equality for its json column, so a DISTINCT over the row fails.
      schema: { nickname: { type: 'string', nullable: true }, profile: { type: 'object', nullable: true } },
      // The only route to remarks is the reverse of their polymorphic subject; memos keep theirs as a number.
      relationships: {
        remarks: { type: 'hasMany', target: 'remarks', via: 'subject' },
        memos: { type: 'hasMany', target: 'memos', via: 'about' },
        notes: { type: 'hasMany', target: 'notes', foreignKey: 'personId' }
      },
      searchSchema: {
        remarkName: { type: 'string', actualField: 'remarks.name' },
        memoName: { type: 'string', actualField: 'memos.name' },
        noteName: { type: 'string', actualField: 'notes.name' },
        nameOrNote: { type: 'string', oneOf: ['name', 'notes.name'] }
      }
    },
    documents: {
      schema: {
        authorId: { type: 'id', belongsTo: 'people', as: 'author', nullable: true },
        editorId: { type: 'id', belongsTo: 'people', as: 'editor', nullable: true }
      },
      searchSchema: {}
    },
    notes: {
      schema: { personId: { type: 'id', belongsTo: 'people', as: 'person', nullable: true } },
      searchSchema: {}
    },
    remarks: {
      schema: { subjectType: { type: 'string', nullable: true }, subjectId: { type: 'string', nullable: true, search: true } },
      relationships: { subject: { belongsToPolymorphic: { types: ['people', 'notes'], typeField: 'subjectType', idField: 'subjectId' } } }
    },
    memos: {
      schema: { aboutType: { type: 'string', nullable: true }, aboutId: { type: 'integer', nullable: true } },
      relationships: { about: { belongsToPolymorphic: { types: ['people'], typeField: 'aboutType', idField: 'aboutId' } } }
    }
  }
  if (misconfigured) {
    definitions.documents.schema.ghostId = { type: 'id', belongsTo: 'ghosts', as: 'ghost', nullable: true, search: true }
    definitions.remarks.searchSchema = {
      lostPath: { type: 'string', polymorphicField: 'subject', targetFields: { people: 'missing.name', notes: 'name' } }
    }
  }
  if (searchPaths) {
    definitions.notes.searchSchema.personName = { type: 'string', actualField: 'people.name' }
    definitions.remarks.searchSchema = {
      ...definitions.remarks.searchSchema,
      label: { type: 'string', actualField: 'name' },
      subjectPersonName: { type: 'string', polymorphicField: 'subject', targetFields: { notes: 'person.name', people: 'name' } }
    }
  }
  for (const [name, definition] of Object.entries(definitions)) {
    await api.addResource(name, {
      ...definition,
      schema: { id: { type: 'id' }, name: { type: 'string', required: true, indexed: true }, ...definition.schema },
      tableName: `cross_table_${name}`
    })
    await api.resources[name].createKnexTable()
    mapTable(knex, api, `cross_table_${name}`, name)
  }
  return api
}

export async function createIncludeTraversalApi (knex, { queryMaxLimit } = {}) {
  const api = new JsonRestApi({ name: 'include-traversal' })
  await api.use(RestApiPlugin, { format: 'jsonapi', includeDepthLimit: 5, ...(queryMaxLimit === undefined ? {} : { queryMaxLimit }) })
  await useStoragePlugin(api, knex)
  const definitions = {
    countries: {},
    publishers: {
      schema: { countryId: { type: 'id', belongsTo: 'countries', as: 'country' } },
      relationships: { books: { type: 'hasMany', target: 'books', foreignKey: 'publisherId' } }
    },
    writers: {
      schema: { publisherId: { type: 'id', belongsTo: 'publishers', as: 'publisher' } },
      relationships: {
        profile: { type: 'hasOne', target: 'profiles', foreignKey: 'writerId' },
        comments: { type: 'hasMany', target: 'comments', via: 'subject' }
      }
    },
    profiles: {
      schema: {
        writerId: { type: 'id', belongsTo: 'writers', as: 'writer' },
        countryId: { type: 'id', belongsTo: 'countries', as: 'country' }
      }
    },
    books: { schema: { publisherId: { type: 'id', belongsTo: 'publishers', as: 'publisher' } } },
    comments: {
      schema: {
        subjectId: { type: 'number' },
        subjectType: { type: 'string' },
        reviewerId: { type: 'id', belongsTo: 'writers', as: 'reviewer' }
      },
      relationships: {
        subject: { belongsToPolymorphic: { types: ['writers', 'books'], typeField: 'subjectType', idField: 'subjectId' } }
      }
    }
  }
  for (const [name, definition] of Object.entries(definitions)) {
    await api.addResource(name, {
      ...definition,
      schema: { id: { type: 'id' }, name: { type: 'string', required: true }, ...definition.schema },
      tableName: `traversal_${name}`
    })
    await api.resources[name].createKnexTable()
    mapTable(knex, api, `traversal_${name}`, name)
  }
  return api
}

// `count` branches, each type written in one postMany through the public API.
export async function seedIncludeTraversalApi (api, { count = 2 } = {}) {
  const indexes = Array.from({ length: count }, (_, index) => index + 1)
  const names = { countries: 'Country', publishers: 'Publisher', writers: 'Writer', profiles: 'Profile', books: 'Book', comments: 'Comment' }
  const postAll = async (type, relationshipsFor) => (await api.resources[type].postMany({
    returning: 'minimal',
    document: { data: indexes.map(i => ({ type, attributes: { name: `${names[type]} ${i}` }, relationships: relationshipsFor(i - 1) })) }
  })).data.map(({ id }) => ({ type, id: String(id) }))
  const countries = await postAll('countries', () => ({}))
  const publishers = await postAll('publishers', i => ({ country: { data: countries[i] } }))
  const writers = await postAll('writers', i => ({ publisher: { data: publishers[i] } }))
  const profiles = await postAll('profiles', i => ({ writer: { data: writers[i] }, country: { data: countries[i] } }))
  const books = await postAll('books', i => ({ publisher: { data: publishers[i] } }))
  const comments = await postAll('comments', i => ({ subject: { data: i === 0 ? writers[i] : books[i] }, reviewer: { data: writers[i] } }))
  return indexes.map((_, i) => ({ country: countries[i], publisher: publishers[i], writer: writers[i], profile: profiles[i], book: books[i], comment: comments[i] }))
}

// Countries, publishers, authors, books, their pivot and reviews, with a window limit of 5 on an author's books,
// for the nested include suite. Tables are named nested_<resource>.
export async function createNestedIncludesApi (knex) {
  const api = new JsonRestApi({ name: 'test-nested-includes' })
  await api.use(RestApiPlugin, { queryDefaultLimit: 10, queryMaxLimit: 50, format: 'jsonapi' })
  await useStoragePlugin(api, knex, { tenantId: 'nested_includes' })
  const definitions = {
    countries: {
      schema: { name: { type: 'string', required: true }, code: { type: 'string' } }
    },
    publishers: {
      schema: {
        name: { type: 'string', required: true },
        country_id: { type: 'number', belongsTo: 'countries', as: 'country' }
      },
      relationships: { books: { type: 'hasMany', target: 'books', foreignKey: 'publisher_id' } }
    },
    authors: {
      schema: {
        name: { type: 'string', required: true, search: true },
        country_id: { type: 'number', belongsTo: 'countries', as: 'country' }
      },
      relationships: {
        books: {
          type: 'manyToMany',
          through: 'book_authors',
          foreignKey: 'author_id',
          otherKey: 'book_id',
          include: { limit: 5, strategy: 'window' }
        }
      }
    },
    books: {
      schema: {
        title: { type: 'string', required: true },
        isbn: { type: 'string', nullable: true },
        publisher_id: { type: 'number', belongsTo: 'publishers', as: 'publisher' }
      },
      relationships: {
        authors: { type: 'manyToMany', through: 'book_authors', foreignKey: 'book_id', otherKey: 'author_id' },
        reviews: { type: 'hasMany', target: 'reviews', foreignKey: 'book_id' }
      }
    },
    book_authors: {
      schema: {
        book_id: { type: 'number', belongsTo: 'books', as: 'book' },
        author_id: { type: 'number', belongsTo: 'authors', as: 'author' }
      }
    },
    reviews: {
      schema: {
        content: { type: 'string', required: true },
        rating: { type: 'number', required: true },
        book_id: { type: 'number', belongsTo: 'books', as: 'book' }
      }
    }
  }
  for (const [name, definition] of Object.entries(definitions)) {
    await api.addResource(name, { ...definition, schema: { id: { type: 'id' }, ...definition.schema }, tableName: `nested_${name}` })
    await api.resources[name].createKnexTable()
    mapTable(knex, api, `nested_${name}`, name)
  }
  // On canonical storage the books-authors links live in any_links, cleaned under the pivot's table name.
  if (api.anyapi) {
    const descriptor = await api.anyapi.registry.getDescriptor(api.anyapi.tenantId, 'books')
    storageMode.registerLink(knex, 'nested_book_authors', 'books', 'authors', descriptor?.manyToMany?.authors?.relationship, null, api.anyapi.tenantId)
  }
  return api
}

// Countries, publishers (books by window), authors (books by window, limit 3), books, their pivot and polymorphic
// reviews, under queryDefaultLimit 10 and queryMaxLimit 50, for the query limit suite. Tables are named limits_<resource>.
export async function createQueryLimitsApi (knex) {
  const api = new JsonRestApi({ name: 'test-api-limits' })
  await api.use(RestApiPlugin, { queryDefaultLimit: 10, queryMaxLimit: 50, format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { tenantId: 'query_limits' })
  const definitions = {
    countries: { schema: { name: { type: 'string', required: true }, code: { type: 'string', required: true } } },
    publishers: {
      schema: { name: { type: 'string', required: true }, country_id: { type: 'number', belongsTo: 'countries', as: 'country' } },
      relationships: { books: { type: 'hasMany', target: 'books', foreignKey: 'publisher_id', include: { strategy: 'window' } } }
    },
    authors: {
      schema: { name: { type: 'string', required: true }, country_id: { type: 'number', belongsTo: 'countries', as: 'country' } },
      relationships: {
        books: { type: 'manyToMany', through: 'book_authors', foreignKey: 'author_id', otherKey: 'book_id', include: { limit: 3, strategy: 'window' } }
      }
    },
    books: {
      schema: { title: { type: 'string', required: true }, publisher_id: { type: 'number', belongsTo: 'publishers', as: 'publisher' } },
      relationships: {
        authors: { type: 'manyToMany', through: 'book_authors', foreignKey: 'book_id', otherKey: 'author_id' },
        reviews: { type: 'hasMany', target: 'reviews', via: 'reviewable' }
      }
    },
    book_authors: {
      schema: {
        book_id: { type: 'number', belongsTo: 'books', as: 'book' },
        author_id: { type: 'number', belongsTo: 'authors', as: 'author' }
      }
    },
    reviews: {
      schema: {
        content: { type: 'string', required: true },
        rating: { type: 'number', required: true },
        reviewer_name: { type: 'string', required: true },
        reviewable_type: { type: 'string', required: true },
        reviewable_id: { type: 'number', required: true }
      },
      relationships: {
        reviewable: { belongsToPolymorphic: { types: ['books', 'authors', 'publishers'], typeField: 'reviewable_type', idField: 'reviewable_id' } }
      }
    }
  }
  for (const [name, definition] of Object.entries(definitions)) {
    await api.addResource(name, { ...definition, schema: { id: { type: 'id' }, ...definition.schema }, tableName: `limits_${name}` })
    await api.resources[name].createKnexTable()
    mapTable(knex, api, `limits_${name}`, name)
  }
  // On canonical storage the books-authors links live in any_links, cleaned under the pivot's table name.
  if (api.anyapi) {
    const descriptor = await api.anyapi.registry.getDescriptor(api.anyapi.tenantId, 'books')
    storageMode.registerLink(knex, 'limits_book_authors', 'books', 'authors', descriptor?.manyToMany?.authors?.relationship, null, api.anyapi.tenantId)
  }
  return api
}

export async function createReverseRelationshipApi (knex, { childIdProperty = 'id' } = {}) {
  const api = new JsonRestApi({ name: 'reverse-relationships' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full', queryDefaultLimit: 2, queryMaxLimit: 3 })
  await useStoragePlugin(api, knex)
  const parentField = { type: 'id', belongsTo: 'parents', as: 'parent', nullable: true, storage: { column: 'parent_key' } }
  const definitions = {
    parents: {
      relationships: {
        children: { type: 'hasMany', target: 'children', foreignKey: 'parentId' },
        profile: { type: 'hasOne', target: 'profiles', foreignKey: 'parentId' },
        comments: { type: 'hasMany', target: 'comments', via: 'subject' },
        requiredChildren: { type: 'hasMany', target: 'requiredChildren', foreignKey: 'parentId' }
      }
    },
    others: {},
    children: { idProperty: childIdProperty, schema: { parentId: parentField } },
    profiles: { schema: { parentId: { ...parentField, unique: true } } },
    requiredChildren: { schema: { parentId: { ...parentField, nullable: false, required: true } } },
    comments: {
      schema: { subjectType: { type: 'string', nullable: true }, subjectId: { type: 'string', nullable: true } },
      relationships: { subject: { belongsToPolymorphic: { types: ['parents', 'others'], typeField: 'subjectType', idField: 'subjectId' } } }
    }
  }
  for (const [name, definition] of Object.entries(definitions)) {
    const idProperty = definition.idProperty || 'id'
    await api.addResource(name, {
      ...definition,
      schema: { [idProperty]: { type: 'id' }, name: { type: 'string', required: true }, ...definition.schema },
      tableName: `reverse_${name}`
    })
    await api.resources[name].createKnexTable()
    mapTable(knex, api, `reverse_${name}`, name)
  }
  return api
}

export async function seedReverseRelationshipRecord (api, type, name, relationships) {
  return (await api.resources[type].post({
    document: { data: { type, attributes: { name }, ...(relationships ? { relationships } : {}) } },
    format: 'jsonapi',
    returning: 'full'
  })).data
}

/**
 * Creates a small API focused on resource ID normalization behavior.
 */
export async function createIdNormalizationApi (knex, pluginOptions = {}) {
  const apiName = pluginOptions.apiName || 'id-normalization-test-api'
  const tablePrefix = pluginOptions.tablePrefix || 'id_norm'

  const api = new JsonRestApi({
    name: apiName,
  })

  const previousTenant = storageMode.currentTenant
  const tenantId = storageMode.isAnyApi()
    ? (pluginOptions.tenantId || `${tablePrefix}_tenant`)
    : storageMode.defaultTenant
  if (storageMode.isAnyApi()) {
    storageMode.setCurrentTenant(tenantId)
  }

  await api.use(RestApiPlugin, {
    format: 'jsonapi',
    returning: 'full',
    ...(pluginOptions['rest-api'] || {})
  })

  try {
    await withTenantContext(tenantId, async () => {
      await useStoragePlugin(api, knex, { tenantId })

      await api.addResource('countries', {
        schema: {
          id: { type: 'string', required: true },
          name: { type: 'string', required: true }
        },
        tableName: `${tablePrefix}_countries`,
        ...(pluginOptions.countryResourceOptions || {})
      })
      await knex.schema.dropTableIfExists(`${tablePrefix}_countries`)
      await knex.schema.createTable(`${tablePrefix}_countries`, (table) => {
        table.string('id').primary()
        table.string('name').notNullable()
      })
      mapTable(knex, api, `${tablePrefix}_countries`, 'countries')

      await api.addResource('publishers', {
        schema: {
          id: { type: 'string', required: true },
          name: { type: 'string', required: true },
          country_id: { type: 'string', nullable: true, belongsTo: 'countries', as: 'country' }
        },
        relationships: {
          tags: { type: 'manyToMany', through: 'publisher_tags', foreignKey: 'publisher_id', otherKey: 'tag_id' }
        },
        tableName: `${tablePrefix}_publishers`,
        ...(pluginOptions.publisherResourceOptions || {})
      })
      await knex.schema.dropTableIfExists(`${tablePrefix}_publishers`)
      await knex.schema.createTable(`${tablePrefix}_publishers`, (table) => {
        table.string('id').primary()
        table.string('name').notNullable()
        table.string('country_id').nullable()
      })
      mapTable(knex, api, `${tablePrefix}_publishers`, 'publishers')

      await api.addResource('tags', {
        schema: {
          id: { type: 'string', required: true },
          name: { type: 'string', required: true }
        },
        tableName: `${tablePrefix}_tags`,
        ...(pluginOptions.tagResourceOptions || {})
      })
      await knex.schema.dropTableIfExists(`${tablePrefix}_tags`)
      await knex.schema.createTable(`${tablePrefix}_tags`, (table) => {
        table.string('id').primary()
        table.string('name').notNullable()
      })
      mapTable(knex, api, `${tablePrefix}_tags`, 'tags')

      await api.addResource('publisher_tags', {
        schema: {
          id: { type: 'id' },
          publisher_id: { type: 'string', required: true, belongsTo: 'publishers', as: 'publisher' },
          tag_id: { type: 'string', required: true, belongsTo: 'tags', as: 'tag' }
        },
        tableName: `${tablePrefix}_publisher_tags`
      })
      await knex.schema.dropTableIfExists(`${tablePrefix}_publisher_tags`)
      await knex.schema.createTable(`${tablePrefix}_publisher_tags`, (table) => {
        table.increments('id').primary()
        table.string('publisher_id').notNullable()
        table.string('tag_id').notNullable()
      })
      mapTable(knex, api, `${tablePrefix}_publisher_tags`, 'publisher_tags')
      if (storageMode.isAnyApi()) {
        const descriptorTenant = api.anyapi?.tenantId || tenantId
        const publishersDescriptor = await api.anyapi.registry.getDescriptor(descriptorTenant, 'publishers')
        const tagsDescriptor = await api.anyapi.registry.getDescriptor(descriptorTenant, 'tags')
        const relationshipKey = publishersDescriptor?.manyToMany?.tags?.relationship
        const inverseRelationshipKey = tagsDescriptor?.manyToMany?.publishers?.relationship
        storageMode.registerLink(
          knex, `${tablePrefix}_publisher_tags`,
          'publishers',
          'tags',
          relationshipKey,
          inverseRelationshipKey, api.anyapi.tenantId
        )
      }
    })

    return api
  } finally {
    if (storageMode.isAnyApi()) {
      storageMode.setCurrentTenant(previousTenant)
    }
  }
}

/**
 * Creates a basic API with bulk operations enabled
 */
export async function createBulkOperationsApi (knex, pluginOptions = {}) {
  // Installed before the resources are declared, so they get bulk routes.
  const api = await createBasicApi(knex, {
    ...pluginOptions,
    tenantId: pluginOptions.tenantId || 'bulk_ops_tenant',
    bulk: { ...pluginOptions['bulk-operations'] }
  })

  return api
}

/**
 * Creates an extended API with additional fields for more complex testing
 */
export async function createExtendedApi (knex) {
  const api = new JsonRestApi({
    name: 'extended-test-api',
  })

  const tenantId = storageMode.isAnyApi() ? 'extended_tenant' : storageMode.defaultTenant

  await api.use(RestApiPlugin, {
    format: 'jsonapi',
    returning: 'full'
  })
  await withTenantContext(tenantId, async () => {
    await useStoragePlugin(api, knex, { tenantId })

    // Countries with extended fields
    await api.addResource('countries', {
      schema: {
        id: { type: 'id' },
        name: { type: 'string', required: true },
        code: { type: 'string', unique: true },
        capital: { type: 'string' },
        population: { type: 'number' },
        currency: { type: 'string' }
      },
      relationships: {
        publishers: { type: 'hasMany', target: 'publishers', foreignKey: 'country_id' },
        books: { type: 'hasMany', target: 'books', foreignKey: 'country_id' },
        authors: { type: 'hasMany', target: 'authors', foreignKey: 'nationality_id' }
      },
      tableName: 'ext_countries'
    })
    await api.resources.countries.createKnexTable()
    mapTable(knex, api, 'ext_countries', 'countries')

    // Publishers with extended fields
    await api.addResource('publishers', {
      schema: {
        id: { type: 'id' },
        name: { type: 'string', required: true },
        country_id: { type: 'number', nullable: true, belongsTo: 'countries', as: 'country' },
        founded_year: { type: 'number' },
        website: { type: 'string' },
        active: { type: 'boolean', defaultTo: true }
      },
      relationships: {
        books: { type: 'hasMany', target: 'books', foreignKey: 'publisher_id' },
        reviews: {
          type: 'hasMany',
          target: 'reviews',
          via: 'reviewable'
        }
      },
      tableName: 'ext_publishers'
    })
    await api.resources.publishers.createKnexTable()
    mapTable(knex, api, 'ext_publishers', 'publishers')

    // Authors with extended fields
    await api.addResource('authors', {
      schema: {
        id: { type: 'id' },
        name: { type: 'string', required: true },
        birth_date: { type: 'date' },
        biography: { type: 'string' },
        nationality_id: { type: 'number', belongsTo: 'countries', as: 'nationality' }
      },
      relationships: {
        books: { type: 'manyToMany', through: 'book_authors', foreignKey: 'author_id', otherKey: 'book_id' },
        reviews: {
          type: 'hasMany',
          target: 'reviews',
          via: 'reviewable'
        }
      },
      tableName: 'ext_authors'
    })
    await api.resources.authors.createKnexTable()
    mapTable(knex, api, 'ext_authors', 'authors')

    // Books with extended fields
    await api.addResource('books', {
      schema: {
        id: { type: 'id' },
        title: { type: 'string', required: true, search: true },
        isbn: { type: 'string' },
        pages: { type: 'number' },
        price: { type: 'number', search: true },
        published_date: { type: 'date' },
        language: { type: 'string', defaultTo: 'en', search: true },
        country_id: { type: 'number', required: true, belongsTo: 'countries', as: 'country', search: true },
        publisher_id: { type: 'number', belongsTo: 'publishers', as: 'publisher', search: true }
      },
      relationships: {
        authors: { type: 'manyToMany', through: 'book_authors', foreignKey: 'book_id', otherKey: 'author_id' },
        reviews: {
          type: 'hasMany',
          target: 'reviews',
          via: 'reviewable'
        }
      },
      tableName: 'ext_books'
    })
    await api.resources.books.createKnexTable()
    mapTable(knex, api, 'ext_books', 'books')

    // Book-Authors pivot with extended fields
    await api.addResource('book_authors', {
      schema: {
        id: { type: 'id' },
        book_id: { type: 'number', required: true, belongsTo: 'books', as: 'book' },
        author_id: { type: 'number', required: true, belongsTo: 'authors', as: 'author' },
        contribution_type: { type: 'string' },
        order: { type: 'number' }
      },
      tableName: 'ext_book_authors'
    })
    await api.resources.book_authors.createKnexTable()
    mapTable(knex, api, 'ext_book_authors', 'book_authors')
    if (storageMode.isAnyApi()) {
      const booksDescriptor = await api.anyapi.registry.getDescriptor(tenantId, 'books')
      const authorsDescriptor = await api.anyapi.registry.getDescriptor(tenantId, 'authors')
      const relationshipKey = booksDescriptor?.manyToMany?.authors?.relationship
      const inverseRelationshipKey = authorsDescriptor?.manyToMany?.books?.relationship
      storageMode.registerLink(knex, 'ext_book_authors', 'books', 'authors', relationshipKey, inverseRelationshipKey, api.anyapi.tenantId)
    }

    // Polymorphic reviews (can go on authors, books and publishers)
    await api.addResource('reviews', {
      schema: {
        id: { type: 'id' },
        rating: { type: 'number', required: true, min: 1, max: 5 },
        title: { type: 'string' },
        content: { type: 'string', required: true },
        reviewer_name: { type: 'string', required: true },
        review_date: { type: 'dateTime', temporalPrecision: 3, defaultTo: () => new Date().toISOString() },
        helpful_count: { type: 'number', defaultTo: 0 },
        reviewable_type: { type: 'string', required: true },
        reviewable_id: { type: 'number', required: true }
      },
      relationships: {
        reviewable: {
          belongsToPolymorphic: {
            types: ['books', 'authors', 'publishers'],
            typeField: 'reviewable_type',
            idField: 'reviewable_id'
          }
        }
      },
      tableName: 'ext_reviews'
    })
    await api.resources.reviews.createKnexTable()
    mapTable(knex, api, 'ext_reviews', 'reviews')
  })

  return api
}

/**
 * Creates an API with limited include depth for testing depth validation
 * Uses 'limited_' prefix for all tables to avoid conflicts
 */
export async function createLimitedDepthApi (knex) {
  return createBasicApi(knex, {
    apiName: 'limited-depth-api',
    tablePrefix: 'limited',
    tenantId: 'limited_depth_tenant',
    'rest-api': { includeDepthLimit: 2 }
  })
}

// On createBasicApi or createLimitedDepthApi: a country, two publishers in it, an author at the first publisher
// and a book of the first publisher in the country. Answers each record's id.
export async function seedIncludeDepthChain (api, { code = 'US' } = {}) {
  const post = async (type, attributes, relationships = {}) => (await api.resources[type].post({
    document: { data: { type, attributes, relationships } }
  })).data.id
  const to = (type, id) => ({ data: { type, id } })
  const country = await post('countries', { name: `Country ${code}`, code })
  const publisher = await post('publishers', { name: `Publisher ${code}` }, { country: to('countries', country) })
  const otherPublisher = await post('publishers', { name: `Other publisher ${code}` }, { country: to('countries', country) })
  const author = await post('authors', { name: `Author ${code}` }, { publisher: to('publishers', publisher) })
  const book = await post('books', { title: `Book ${code}` }, { country: to('countries', country), publisher: to('publishers', publisher) })
  return { country, publisher, otherPublisher, author, book }
}

/**
 * Creates an API configuration for pagination testing
 */
export async function createPaginationApi (knex, options = {}) {
  const api = new JsonRestApi({
    name: 'pagination-test-api',
  })

  const tenantId = storageMode.isAnyApi() ? 'pagination_tenant' : storageMode.defaultTenant

  const restApiOptions = {
    format: 'jsonapi',
    returning: 'full',
    ...options  // RestApiPlugin options such as enablePaginationCounts
  }

  await api.use(RestApiPlugin, restApiOptions)
  await withTenantContext(tenantId, async () => {
    await useStoragePlugin(api, knex, { tenantId })

    // Countries table
    await api.addResource('countries', {
      schema: {
        id: { type: 'id' },
        name: { type: 'string', required: true },
        code: { type: 'string', unique: true }
      },
      relationships: {
        publishers: { type: 'hasMany', target: 'publishers', foreignKey: 'country_id' },
        books: { type: 'hasMany', target: 'books', foreignKey: 'country_id' }
      },
      tableName: 'pagination_countries'
    })
    await api.resources.countries.createKnexTable()
    mapTable(knex, api, 'pagination_countries', 'countries')

    // Publishers table
    await api.addResource('publishers', {
      schema: {
        id: { type: 'id' },
        name: { type: 'string', required: true },
        country_id: { type: 'number', nullable: true, belongsTo: 'countries', as: 'country' }
      },
      relationships: {
        books: { type: 'hasMany', target: 'books', foreignKey: 'publisher_id' }
      },
      tableName: 'pagination_publishers'
    })
    await api.resources.publishers.createKnexTable()
    mapTable(knex, api, 'pagination_publishers', 'publishers')

    // Books table
    await api.addResource('books', {
      schema: {
        id: { type: 'id' },
        title: { type: 'string', required: true, search: true },
        country_id: { type: 'number', required: true, belongsTo: 'countries', as: 'country', search: true },
        publisher_id: { type: 'number', belongsTo: 'publishers', as: 'publisher', search: true }
      },
      tableName: 'pagination_books'
    })
    await api.resources.books.createKnexTable()
    mapTable(knex, api, 'pagination_books', 'books')
  })

  return api
}

/**
 * Creates an API with WebSocket/Socket.IO support for testing
 */
export async function createWebSocketApi (knex, pluginOptions = {}) {
  const { jwtVerify } = await import('jose')

  const { createApi = createBasicApi, startSockets = true, ...apiOptions } = pluginOptions
  const api = await createApi(knex, {
    ...apiOptions,
    tenantId: pluginOptions.tenantId || 'socketio_tenant',
    includeExpress: true
  })

  // sharedSecret is this fixture's, not a plugin option: the plugin refuses options it does not know.
  const { sharedSecret: optionSecret, ...socketioOptions } = pluginOptions['socketio'] || {}
  const { sharedSecret: authSecret, ...authOptions } = socketioOptions.auth || {}
  const sharedSecret = authSecret || optionSecret || 'test-secret-key'

  // authenticate: null installs no authenticator, for the identity options that apply without one.
  if (authOptions.authenticate === undefined) {
    authOptions.authenticate = async ({ socket }) => {
      const token = socket.handshake.auth?.token
      if (!token) {
        throw new Error('Authentication required')
      }

      const encoder = new TextEncoder()
      const key = encoder.encode(sharedSecret)
      const { payload } = await jwtVerify(token, key)

      const roles = Array.isArray(payload.roles)
        ? payload.roles
        : payload.role ? [payload.role] : []

      const authContext = {
        userId: payload.userId || payload.sub,
        roles,
        token: payload
      }

      if (!authContext.userId) {
        throw new Error('Token is missing required user identifier')
      }

      return authContext
    }
  }

  socketioOptions.auth = authOptions

  await api.use(SocketIOPlugin, socketioOptions)

  // Create and start Express server
  const app = express()

  // Mount the API routes
  api.http.express.mount(app)

  // Create HTTP server
  const server = createServer(app)

  try {
    if (startSockets) await api.startSocketServer(server)
    const listening = once(server, 'listening')
    server.listen(0)
    await listening
    return { api, server, app }
  } catch (error) {
    try {
      await closeWebSocketApi(api, server)
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Socket fixture startup and cleanup failed', { cause: error })
    }
    throw error
  }
}

export async function closeWebSocketApi (api, server) {
  const errors = []
  const cleanup = async action => {
    try { await action() } catch (error) { errors.push(error) }
  }
  // close() disconnects every socket and drops its connection at once. Disconnecting
  // the sockets first would close each connection politely instead, and a polling
  // client that has stopped polling keeps such a connection, and the process, alive
  // for engine.io's 30-second close timeout.
  if (api?.vars.socketIO) {
    await cleanup(async () => {
      await new Promise((resolve, reject) => {
        api.vars.socketIO.close(error => {
          if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error)
          else resolve()
        })
      })
    })
  }
  for (const client of Object.values(api?.vars.socketIORedisClients || {})) {
    await cleanup(() => client.quit())
  }
  if (server?.listening) {
    await cleanup(async () => {
      const closing = new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closing
    })
  }
  if (errors.length) throw new AggregateError(errors, 'Socket fixture cleanup failed')
}

/**
 * Creates an API with computed fields for testing
 */
export async function createComputedFieldsApi (knex, pluginOptions = {}) {
  const api = new JsonRestApi({
    name: 'computed-fields-test-api',
  })

  const tenantId = storageMode.isAnyApi() ? 'computed_fields_tenant' : storageMode.defaultTenant

  await api.use(RestApiPlugin, {
    format: 'plain',

  })

  await withTenantContext(tenantId, async () => {
    await useStoragePlugin(api, knex, { tenantId })

    // Products resource with computed fields
    await api.addResource('products', {
      schema: {
        id: { type: 'id' },
        name: { type: 'string', required: true },
        price: { type: 'number', required: true, min: 0 },
        cost: { type: 'number', required: true, min: 0, normallyHidden: true },
        internal_notes: { type: 'string', normallyHidden: true },
        profit_margin: {
          type: 'number',
          computed: true,
          dependencies: ['price', 'cost'],
          compute: ({ attributes }) => {
            if (!attributes.price || attributes.price === 0) return 0
            return Number(((attributes.price - attributes.cost) / attributes.price * 100).toFixed(2))
          }
        },
        profit_amount: {
          type: 'number',
          computed: true,
          dependencies: ['price', 'cost'],
          compute: ({ attributes }) => {
            return Number((attributes.price - attributes.cost).toFixed(2))
          }
        },
        calculated_at: {
          type: 'dateTime',
          temporalPrecision: 0,
          computed: true,
          compute: () => new Date('2026-08-25T23:45:01.987Z')
        },
        calculated_time: {
          type: 'time',
          temporalPrecision: 3,
          computed: true,
          compute: () => new Date('2026-08-25T23:45:01.987Z')
        }
      },
      relationships: {
        reviews: { type: 'hasMany', target: 'reviews', foreignKey: 'product_id' }
      },
      tableName: 'test_products'
    })
    await api.resources.products.createKnexTable()
    mapTable(knex, api, 'test_products', 'products')

    // Reviews resource with computed fields
    await api.addResource('reviews', {
      schema: {
        id: { type: 'id' },
        product_id: { type: 'number', required: true, belongsTo: 'products', as: 'product' },
        reviewer_name: { type: 'string', required: true },
        rating: { type: 'number', required: true, min: 1, max: 5 },
        comment: { type: 'string' },
        helpful_votes: { type: 'number', defaultTo: 0 },
        total_votes: { type: 'number', defaultTo: 0 },
        spam_score: { type: 'number', defaultTo: 0, normallyHidden: true },
        helpfulness_score: {
          type: 'number',
          computed: true,
          dependencies: ['helpful_votes', 'total_votes'],
          compute: ({ attributes }) => {
            if (attributes.total_votes === 0) return null
            return Number(((attributes.helpful_votes / attributes.total_votes) * 100).toFixed(0))
          }
        },
        is_helpful: {
          type: 'boolean',
          computed: true,
          dependencies: ['helpful_votes', 'total_votes', 'spam_score'],
          compute: ({ attributes }) => {
            if (attributes.total_votes < 10) return null
            const helpfulnessScore = (attributes.helpful_votes / attributes.total_votes) * 100
            return helpfulnessScore > 70 && attributes.spam_score < 0.5
          }
        },
        calculated_at: {
          type: 'dateTime',
          temporalPrecision: 0,
          computed: true,
          compute: () => new Date('2026-08-25T23:46:02.654Z')
        }
      },
      tableName: 'test_reviews'
    })
    await api.resources.reviews.createKnexTable()
    mapTable(knex, api, 'test_reviews', 'reviews')

    for (const [resource, field, compute] of [
      ['faulty_products', 'bad_compute', () => { throw new Error('Computation failed') }],
      ['failing_async_products', 'failing_async', async () => { throw new Error('Async computation failed') }]
    ]) {
      const tableName = `test_${resource}`
      await api.addResource(resource, {
        schema: {
          id: { type: 'id' },
          value: { type: 'number' },
          [field]: { type: 'string', computed: true, dependencies: ['value'], compute }
        },
        tableName
      })
      await api.resources[resource].createKnexTable()
      mapTable(knex, api, tableName, resource)
    }

    // Resolves on a later turn of the event loop, as an outside lookup would.
    const later = value => new Promise(resolve => setImmediate(() => resolve(value)))
    await api.addResource('async_products', {
      schema: {
        id: { type: 'id' },
        name: { type: 'string', required: true },
        external_id: { type: 'string' },
        external_data: { type: 'string', computed: true, dependencies: ['external_id'], compute: ({ attributes }) => later(`fetched-${attributes.external_id}`) },
        computed_name: { type: 'string', computed: true, dependencies: ['name'], compute: ({ attributes }) => later(attributes.name.toUpperCase()) }
      },
      tableName: 'test_async_products'
    })
    await api.resources.async_products.createKnexTable()
    mapTable(knex, api, 'test_async_products', 'async_products')
  })

  return api
}

/**
 * Creates an API with field getters for testing
 */
export async function createFieldGettersApi (knex, pluginOptions = {}) {
  const tenantId = storageMode.isAnyApi() ? 'field_getters_tenant' : storageMode.defaultTenant
  return withTenantContext(tenantId, () => buildFieldGettersApi(knex, pluginOptions, tenantId))
}

async function buildFieldGettersApi (knex, pluginOptions, tenantId) {
  const api = new JsonRestApi({
    name: 'field-getters-test-api',
  })

  await api.use(RestApiPlugin, {
    format: 'plain',

  })

  await useStoragePlugin(api, knex, { tenantId })

  // Users resource with basic getters
  await api.addResource('users', {
    schema: {
      id: { type: 'id' },
      email: {
        type: 'string',
        nullable: true,
        getter: (value) => value?.toLowerCase().trim()
      },
      name: {
        type: 'string',
        nullable: true,
        getter: (value) => value?.trim()
      },
      phone: {
        type: 'string',
        nullable: true,
        getter: (value) => {
          if (!value) return null
          // Remove all non-digits and format
          const digits = value.replace(/\D/g, '')
          if (digits.length === 10) {
            return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`
          }
          return value
        }
      },
      metadata_json: {
        type: 'string',
        nullable: true,
        getter: (value) => {
          if (!value) return {}
          try {
            return JSON.parse(value)
          } catch {
            return {}
          }
        }
      },
      tags_csv: {
        type: 'string',
        nullable: true,
        getter: (value) => {
          if (!value) return []
          return value.split(',').map(t => t.trim()).filter(t => t)
        }
      }
    },
    tableName: 'getter_users'
  })
  await api.resources.users.createKnexTable()
  mapTable(knex, api, 'getter_users', 'users')

  // Products resource with getters and computed fields
  await api.addResource('products', {
    schema: {
      id: { type: 'id' },
      name: {
        type: 'string',
        getter: (value) => value?.toUpperCase()
      },
      description: {
        type: 'string',
        getter: (value) => {
          // Truncate long descriptions
          if (!value) return ''
          return value.length > 50 ? value.substring(0, 47) + '...' : value
        }
      },
      price_str: {
        type: 'string',
        getter: (value) => parseFloat(value) || 0
      },
      tax_rate_str: {
        type: 'string',
        getter: (value) => parseFloat(value) || 0
      },
      total_price: {
        type: 'number',
        computed: true,
        dependencies: ['price_str', 'tax_rate_str'],
        compute: ({ attributes }) => {
          // Should see numbers from getters, not strings
          return attributes.price_str * (1 + attributes.tax_rate_str)
        }
      }
    },
    relationships: {
      reviews: { type: 'hasMany', target: 'reviews', foreignKey: 'product_id' }
    },
    tableName: 'getter_products'
  })
  await api.resources.products.createKnexTable()
  mapTable(knex, api, 'getter_products', 'products')

  // Reviews resource with getters
  await api.addResource('reviews', {
    schema: {
      id: { type: 'id' },
      product_id: { type: 'id', belongsTo: 'products', as: 'product' },
      content: {
        type: 'string',
        getter: (value) => `[REVIEW] ${value}`
      },
      rating: { type: 'number' }
    },
    tableName: 'getter_reviews'
  })
  await api.resources.reviews.createKnexTable()
  mapTable(knex, api, 'getter_reviews', 'reviews')

  // Resource with getter dependencies
  await api.addResource('formatted_data', {
    schema: {
      id: { type: 'id' },
      step1: {
        type: 'string',
        nullable: true,
        getter: (value) => value?.trim()
      },
      step2: {
        type: 'string',
        nullable: true,
        getter: (value, { attributes }) => {
          if (!value) return value // Return null/undefined as-is
          // Depends on step1 being trimmed first
          return `${value} [step1: ${attributes.step1}]`
        },
        runGetterAfter: ['step1']
      },
      step3: {
        type: 'string',
        getter: (value, { attributes }) => {
          if (!value) return value // Return null/undefined as-is
          // Depends on step2
          return `${value} [step2: ${attributes.step2}]`
        },
        runGetterAfter: ['step2']
      }
    },
    tableName: 'getter_formatted'
  })
  await api.resources.formatted_data.createKnexTable()
  mapTable(knex, api, 'getter_formatted', 'formatted_data')

  // Async getters example
  await api.addResource('encrypted_data', {
    schema: {
      id: { type: 'id' },
      secret: {
        type: 'string',
        nullable: true,
        getter: async (value) => {
          if (!value) return null
          // Simulate async decryption
          await new Promise(resolve => setImmediate(resolve))
          return Buffer.from(value, 'base64').toString()
        }
      },
      data: {
        type: 'string',
        nullable: true,
        getter: async (value, context) => {
          if (!value) return null
          await new Promise(resolve => setImmediate(resolve))
          const decrypted = Buffer.from(value, 'base64').toString()
          return `[${context.scopeName}] ${decrypted}`
        }
      }
    },
    tableName: 'getter_encrypted'
  })
  await api.resources.encrypted_data.createKnexTable()
  mapTable(knex, api, 'getter_encrypted', 'encrypted_data')

  await api.addResource('error_test', {
    schema: {
      id: { type: 'id' },
      good_field: { type: 'string', getter: value => value?.toUpperCase() },
      bad_field: { type: 'string', getter: () => { throw new Error('Getter failed!') } }
    },
    tableName: 'getter_errors'
  })
  await api.resources.error_test.createKnexTable()
  mapTable(knex, api, 'getter_errors', 'error_test')

  return api
}

export async function createProjectedFieldsApi (knex, pluginOptions = {}) {
  const tenantId = storageMode.isAnyApi() ? 'projected_fields_tenant' : storageMode.defaultTenant
  return withTenantContext(tenantId, () => buildProjectedFieldsApi(knex, pluginOptions, tenantId))
}

async function buildProjectedFieldsApi (knex, pluginOptions, tenantId) {
  const api = new JsonRestApi({
    name: 'projected-fields-test-api',
    logger: pluginOptions.logger
  })

  await api.use(RestApiPlugin, {
    format: 'jsonapi',
    returning: 'full',
    ...pluginOptions['rest-api']
  })
  await api.use(QueryProjectionsPlugin)

  await useStoragePlugin(api, knex, { tenantId })
  if (pluginOptions.includeExpress) await api.use(ExpressPlugin, { mountPath: '/api' })

  await api.addResource('authors', {
    schema: {
      id: { type: 'id' },
      first_name: { type: 'string', required: true },
      last_name: { type: 'string', required: true }
    },
    queryFields: {
      full_name: {
        type: 'string',
        sortable: true,
        select: ({ knex, column }) => knex.raw(
          "trim(coalesce(??, '') || ' ' || coalesce(??, ''))",
          [column('first_name'), column('last_name')]
        )
      },
      sort_name: {
        type: 'string',
        sortable: true,
        normallyHidden: true,
        select: ({ knex, column }) => knex.raw(
          "trim(coalesce(??, '') || ' ' || coalesce(??, ''))",
          [column('first_name'), column('last_name')]
        )
      }
    },
    relationships: {
      books: { type: 'hasMany', target: 'books', foreignKey: 'author_id' }
    },
    sortableFields: ['id', 'first_name', 'last_name'],
    defaultSort: ['full_name'],
    tableName: 'projected_authors'
  })
  await api.resources.authors.createKnexTable()
  mapTable(knex, api, 'projected_authors', 'authors')

  await api.addResource('books', {
    schema: {
      id: { type: 'id' },
      title: { type: 'string', required: true },
      author_id: { type: 'id', required: true, belongsTo: 'authors', as: 'author' }
    },
    tableName: 'projected_books'
  })
  await api.resources.books.createKnexTable()
  mapTable(knex, api, 'projected_books', 'books')

  return api
}

// Table-storage query projection declarations, each on an API of its own: 'plainString' registers an author whose
// projection returns SQL text instead of a Knex expression (refused when read); 'relationshipConflict' and
// 'labelConflict' name a projection like a relationship or like the label LabelPlugin computes (refused at
// registration).
export async function createProjectionDeclarationApi (knex, { declaration }) {
  const api = new JsonRestApi({ name: `${declaration}-projection-test-api` })
  await api.use(RestApiPlugin, { format: 'plain', returning: 'full' })
  if (declaration === 'labelConflict') await api.use(LabelPlugin)
  await api.use(QueryProjectionsPlugin)
  await api.use(RestApiKnexPlugin, { knex })
  if (declaration === 'plainString') {
    await api.addResource('string_projection_authors', {
      schema: { id: { type: 'id' }, first_name: { type: 'string', required: true }, last_name: { type: 'string', required: true } },
      queryFields: { full_name: { type: 'string', select: () => "trim(coalesce(first_name, '') || ' ' || coalesce(last_name, ''))" } },
      tableName: 'projected_authors_string_expr'
    })
    await api.resources.string_projection_authors.createKnexTable()
  } else if (declaration === 'relationshipConflict') {
    await api.addResource('conflicting_projection_authors', {
      schema: { id: { type: 'id' }, name: { type: 'string', required: true } },
      queryFields: { books: { type: 'string', select: ({ knex }) => knex.raw("'X'") } },
      relationships: { books: { type: 'hasMany', target: 'books', foreignKey: 'author_id' } },
      tableName: 'projected_authors_conflict'
    })
  } else if (declaration === 'labelConflict') {
    await api.addResource('labeled_projection_authors', {
      schema: { id: { type: 'id' }, name: { type: 'string', required: true } },
      queryFields: { label: { type: 'string', select: ({ knex }) => knex.raw("'X'") } },
      tableName: 'projected_authors_label_conflict'
    })
  } else throw new Error(`Unknown projection declaration '${declaration}'`)
  return api
}

/**
 * Creates an API with field setters for testing
 */
export async function createFieldSettersApi (knex, pluginOptions = {}) {
  const tenantId = storageMode.isAnyApi() ? 'field_setters_tenant' : storageMode.defaultTenant
  return withTenantContext(tenantId, () => buildFieldSettersApi(knex, pluginOptions, tenantId))
}

async function buildFieldSettersApi (knex, pluginOptions, tenantId) {
  const api = new JsonRestApi({
    name: 'field-setters-test-api',
  })

  await api.use(RestApiPlugin, {
    format: 'plain',
    returning: 'full'
  })

  await useStoragePlugin(api, knex, { tenantId })

  // Users resource with basic setters
  await api.addResource('users', {
    schema: {
      id: { type: 'id' },
      email: {
        type: 'string',
        required: true,
        setter: (value) => value?.toLowerCase().trim()
      },
      username: {
        type: 'string',
        required: true,
        setter: (value) => value?.toLowerCase().replace(/\s+/g, '')
      },
      tags: {
        type: 'string',  // Accepts string, stored as string
        setter: (value) => value  // Pass through
      },
      preferences: {
        type: 'string',  // Accepts string, stored as string
        setter: (value) => value  // Pass through
      }
    },
    tableName: 'setter_users'
  })
  await api.resources.users.createKnexTable()
  mapTable(knex, api, 'setter_users', 'users')

  // Products with type conversion setters
  await api.addResource('products', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true },
      price: {
        type: 'number',
        required: true,
        min: 0,
        setter: (value) => {
          // Convert to cents and round
          return Math.round(value * 100)
        }
      },
      discount_percent: {
        type: 'number',
        min: 0,
        max: 100,
        setter: (value) => Math.round(value)
      },
      metadata: {
        type: 'object',
        setter: (value) => value || {}
      }
    },
    tableName: 'setter_products'
  })
  await api.resources.products.createKnexTable()
  mapTable(knex, api, 'setter_products', 'products')

  // Secure data with async setters
  await api.addResource('secure_data', {
    schema: {
      id: { type: 'id' },
      password: {
        type: 'string',
        required: true,
        setter: async (value) => {
          // Simulate async password hashing
          await new Promise(resolve => setImmediate(resolve))
          return `hashed:${value}`
        }
      },
      api_key: {
        type: 'string',
        setter: async (value) => {
          if (!value) return null
          // Simulate encryption
          await new Promise(resolve => setImmediate(resolve))
          return Buffer.from(value).toString('base64')
        }
      },
      data: {
        type: 'string',
        setter: async (value) => {
          if (!value) return null
          return Buffer.from(value).toString('base64')
        }
      }
    },
    tableName: 'setter_secure'
  })
  await api.resources.secure_data.createKnexTable()
  mapTable(knex, api, 'setter_secure', 'secure_data')

  // Resource with setter dependencies
  await api.addResource('computed_data', {
    schema: {
      id: { type: 'id' },
      base_value: {
        type: 'number',
        setter: (value) => value || 0
      },
      multiplier: {
        type: 'number',
        setter: (value) => value || 1
      },
      adjustment: {
        type: 'number',
        setter: (value) => value || 0
      },
      calculated_value: {
        type: 'number',
        setter: (value, { attributes }) => {
          // Calculate based on other fields
          return (attributes.base_value || 0) * (attributes.multiplier || 1)
        },
        runSetterAfter: ['base_value', 'multiplier']
      },
      final_value: {
        type: 'number',
        setter: (value, { attributes }) => {
          // Depends on calculated_value
          return (attributes.calculated_value || 0) + (attributes.adjustment || 0)
        },
        runSetterAfter: ['calculated_value', 'adjustment']
      }
    },
    tableName: 'setter_computed'
  })
  await api.resources.computed_data.createKnexTable()
  mapTable(knex, api, 'setter_computed', 'computed_data')

  // Nullable fields handling
  await api.addResource('nullable_data', {
    schema: {
      id: { type: 'id' },
      field1: {
        type: 'string',
        nullable: true,
        setter: (value) => value === undefined ? null : value
      },
      field2: {
        type: 'string',
        nullable: true,
        setter: (value) => value === undefined ? null : value
      },
      field3: {
        type: 'string',
        setter: (value) => value === '' ? 'empty' : value
      },
      field4: {
        type: 'number',
        setter: (value) => value === 0 ? -1 : value
      }
    },
    tableName: 'setter_nullable'
  })
  await api.resources.nullable_data.createKnexTable()
  mapTable(knex, api, 'setter_nullable', 'nullable_data')

  // Validated data
  await api.addResource('validated_data', {
    schema: {
      id: { type: 'id' },
      email: {
        type: 'string',
        required: true,
        format: 'email',
        setter: (value) => value.toLowerCase().trim()
      },
      age: {
        type: 'number',
        min: 0,
        max: 120,
        setter: (value) => value // No transformation, just to verify it's a number
      },
      score: {
        type: 'number',
        min: 0,
        max: 100,
        setter: (value) => Math.ceil(value) // Round up
      }
    },
    tableName: 'setter_validated'
  })
  await api.resources.validated_data.createKnexTable()
  mapTable(knex, api, 'setter_validated', 'validated_data')

  await api.addResource('error_test', {
    schema: {
      id: { type: 'id' },
      good_field: { type: 'string', setter: value => value?.toLowerCase() },
      bad_field: {
        type: 'string',
        setter: () => { throw new Error('Setter failed!') }
      }
    },
    tableName: 'setter_errors'
  })
  await api.resources.error_test.createKnexTable()
  mapTable(knex, api, 'setter_errors', 'error_test')

  return api
}

// Declares a resource on `api` whose getters or setters (`transform`) depend on each other in a cycle
// (dependency 'circular') or on a field that does not exist ('unknown'), which registration refuses.
export function addFieldDependencyResource (api, { transform, dependency }) {
  const runAfter = transform === 'getter' ? 'runGetterAfter' : 'runSetterAfter'
  const field = after => ({ type: 'string', [transform]: value => value, [runAfter]: after })
  const schema = dependency === 'circular'
    ? { fieldA: field(['fieldB']), fieldB: field(['fieldA']) }
    : { field1: field(['nonexistent']) }
  const name = `${dependency}_${transform}s`
  return api.addResource(name, { schema, tableName: name })
}

export async function createAutoFilterApi (knex, pluginOptions = {}) {
  const tenantId = storageMode.isAnyApi() ? 'autofilter_tenant' : storageMode.defaultTenant
  return withTenantContext(tenantId, () => buildAutoFilterApi(knex, pluginOptions, tenantId))
}

async function buildAutoFilterApi (knex, pluginOptions, tenantId) {
  const { AutoFilterPlugin } = await import('../../plugins/core/rest-api-autofilter-plugin.js')

  const api = new JsonRestApi({
    name: 'autofilter-test-api',
  })

  await api.use(RestApiPlugin, {
    format: 'jsonapi',
    returning: 'full'
  })

  await useStoragePlugin(api, knex, { tenantId })

  // Add Express plugin if requested for transport testing
  if (pluginOptions.includeExpress) {
    await api.use(ExpressPlugin, pluginOptions.express || {})
  }

  const autofilterOptions = pluginOptions.autofilter || {}
  const workspaceField = pluginOptions.workspaceField || 'workspace_id'
  const userField = pluginOptions.userField || 'user_id'

  await api.use(AutoFilterPlugin, {
    ...autofilterOptions,
    resolvers: {
      workspace: ({ context }) => context.scopeValues?.workspaceId,
      user: ({ context }) => context.scopeValues?.userId,
      currentProject: ({ context }) => context.scopeValues?.projectId ?? null,
      ...(autofilterOptions.resolvers || {})
    },
    presets: {
      public: { filters: [] },
      workspace: {
        filters: [{ field: workspaceField, resolver: 'workspace' }]
      },
      user: {
        filters: [{ field: userField, resolver: 'user' }]
      },
      workspace_user: {
        filters: [
          { field: workspaceField, resolver: 'workspace' },
          { field: userField, resolver: 'user' }
        ]
      },
      ...(autofilterOptions.presets || {})
    }
  })

  await api.addResource('workspace_reports', {
    schema: {
      id: { type: 'id' },
      title: { type: 'string', required: true },
      workspace_id: { type: 'string', required: true }
    },
    autofilter: 'workspace',
    tableName: 'autofilter_workspace_reports'
  })
  await api.resources.workspace_reports.createKnexTable()
  mapTable(knex, api, 'autofilter_workspace_reports', 'workspace_reports')

  await api.addResource('user_notes', {
    schema: {
      id: { type: 'id' },
      body: { type: 'string', required: true },
      user_id: { type: 'number', required: true }
    },
    autofilter: 'user',
    tableName: 'autofilter_user_notes'
  })
  await api.resources.user_notes.createKnexTable()
  mapTable(knex, api, 'autofilter_user_notes', 'user_notes')

  await api.addResource('projects', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true },
      description: { type: 'string' },
      status: { type: 'string', defaultTo: 'active' },
      workspace_id: { type: 'string', required: true },
      user_id: { type: 'number', required: true }
    },
    relationships: {
      tasks: { type: 'hasMany', target: 'tasks', foreignKey: 'project_id' }
    },
    autofilter: 'workspace_user',
    tableName: 'autofilter_projects'
  })
  await api.resources.projects.createKnexTable()
  mapTable(knex, api, 'autofilter_projects', 'projects')

  await api.addResource('tasks', {
    schema: {
      id: { type: 'id' },
      title: { type: 'string', required: true },
      completed: { type: 'boolean', defaultTo: false },
      project_id: { type: 'number', belongsTo: 'projects', as: 'project' },
      workspace_id: { type: 'string', required: true },
      user_id: { type: 'number', required: true }
    },
    autofilter: 'workspace_user',
    tableName: 'autofilter_tasks'
  })
  await api.resources.tasks.createKnexTable()
  mapTable(knex, api, 'autofilter_tasks', 'tasks')

  await api.addResource('optional_tasks', {
    schema: {
      id: { type: 'id' },
      title: { type: 'string', required: true },
      project_id: { type: 'number', belongsTo: 'projects', as: 'project', nullable: true }
    },
    autofilter: {
      filters: [{ field: 'project_id', resolver: 'currentProject' }]
    },
    tableName: 'autofilter_optional_tasks'
  })
  await api.resources.optional_tasks.createKnexTable()
  mapTable(knex, api, 'autofilter_optional_tasks', 'optional_tasks')

  await api.addResource('system_settings', {
    schema: {
      id: { type: 'id' },
      key: { type: 'string', required: true, unique: true },
      value: { type: 'string', required: true }
    },
    autofilter: 'public',
    tableName: 'autofilter_system_settings'
  })
  await api.resources.system_settings.createKnexTable()
  mapTable(knex, api, 'autofilter_system_settings', 'system_settings')

  return api
}

/**
 * Workspace-scoped teams and members linked through the pivot `af_team_members`,
 * which declares `pivotAutofilter` (none when undefined). `pivotFirst` registers
 * the pivot before the two linked resources. Registration only: no tables.
 */
export async function createAutoFilterPivotApi (knex, { name, pivotAutofilter, pivotFirst = false }) {
  const api = new JsonRestApi({ name })
  const previousTenant = storageMode.currentTenant
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex)
  await api.use(AutoFilterPlugin, {
    resolvers: { workspace: ({ context }) => context.scopeValues?.workspaceId },
    presets: { public: { filters: [] }, workspace: { filters: [{ field: 'workspace_id', resolver: 'workspace' }] } }
  })
  const linked = (otherKey, foreignKey, target) => ({
    schema: { id: { type: 'id' }, name: { type: 'string', required: true }, workspace_id: { type: 'string', required: true } },
    relationships: { [target]: { type: 'manyToMany', through: 'af_team_members', foreignKey, otherKey } },
    autofilter: 'workspace'
  })
  const pivot = {
    schema: {
      id: { type: 'id' },
      team_id: { type: 'id', belongsTo: 'af_teams', as: 'team', required: true },
      member_id: { type: 'id', belongsTo: 'af_members', as: 'member', required: true },
      workspace_id: { type: 'string', nullable: true }
    },
    ...(pivotAutofilter === undefined ? {} : { autofilter: pivotAutofilter })
  }
  try {
    if (pivotFirst) await api.addResource('af_team_members', pivot)
    await api.addResource('af_teams', linked('member_id', 'team_id', 'af_members'))
    await api.addResource('af_members', linked('team_id', 'member_id', 'af_teams'))
    if (!pivotFirst) await api.addResource('af_team_members', pivot)
  } finally {
    if (storageMode.isAnyApi()) storageMode.setCurrentTenant(previousTenant)
  }
  return api
}

/**
 * Teams and members linked through the pivot `rp_team_members`, which declares
 * `pivotRowPolicy` (none when undefined). `pivotFirst` registers the pivot
 * before the two linked resources. Registration only: no tables.
 */
export async function createRowPolicyPivotApi (knex, { name, pivotRowPolicy, pivotFirst = false }) {
  const api = new JsonRestApi({ name })
  const previousTenant = storageMode.currentTenant
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex)
  await api.use(RowPolicyPlugin, {
    policies: {
      workspace: ({ query, context, column, value }) => {
        query.where(column('workspace_id'), value('workspace_id', context.workspace))
        return true
      }
    }
  })
  const linked = (otherKey, foreignKey, target) => ({
    schema: { id: { type: 'id' }, name: { type: 'string', required: true } },
    relationships: { [target]: { type: 'manyToMany', through: 'rp_team_members', foreignKey, otherKey } }
  })
  const pivot = {
    schema: {
      id: { type: 'id' },
      team_id: { type: 'id', belongsTo: 'rp_teams', as: 'team', required: true },
      member_id: { type: 'id', belongsTo: 'rp_members', as: 'member', required: true },
      workspace_id: { type: 'string', nullable: true }
    },
    ...(pivotRowPolicy === undefined ? {} : { rowPolicy: pivotRowPolicy })
  }
  try {
    if (pivotFirst) await api.addResource('rp_team_members', pivot)
    await api.addResource('rp_teams', linked('member_id', 'team_id', 'rp_members'))
    await api.addResource('rp_members', linked('team_id', 'member_id', 'rp_teams'))
    if (!pivotFirst) await api.addResource('rp_team_members', pivot)
  } finally {
    if (storageMode.isAnyApi()) storageMode.setCurrentTenant(previousTenant)
  }
  return api
}

export async function createRowPolicyApi (knex, pluginOptions = {}) {
  const tenantId = storageMode.isAnyApi() ? 'row_policy_tenant' : storageMode.defaultTenant
  return withTenantContext(tenantId, () => buildRowPolicyApi(knex, pluginOptions, tenantId))
}

async function buildRowPolicyApi (knex, pluginOptions, tenantId) {
  const api = new JsonRestApi({
    name: 'row-policy-test-api',
  })

  await api.use(RestApiPlugin, {
    format: 'jsonapi',
    returning: 'full',
    ...pluginOptions['rest-api']
  })

  await useStoragePlugin(api, knex, { tenantId })

  const rowPolicyOptions = pluginOptions.rowPolicy || {}
  if (pluginOptions.bulk) {
    const { BulkOperationsPlugin } = await import('../../plugins/core/bulk-operations-plugin.js')
    await api.use(BulkOperationsPlugin)
  }
  if (pluginOptions.connector) {
    await api.use(pluginOptions.connector === 'fastify' ? FastifyPlugin : ExpressPlugin, {
      ...(pluginOptions.connector === 'fastify' ? { app: pluginOptions.app } : {}), mountPath: '/api'
    })
  }
  await api.use(RowPolicyPlugin, {
    ...rowPolicyOptions,
    policies: {
      groupVisibility: ({ query, context, column, value, scopeName, queryPurpose }) => {
        pluginOptions.onPolicy?.({ scopeName, queryPurpose })

        if (context.visibility?.all === true) {
          return true
        }

        const groups = context.visibility?.groups
        if (!Array.isArray(groups) || groups.length === 0) {
          return false
        }

        query.where(function visibilityGrants () {
          this.whereRaw('1 = 0')
          this.orWhere(function groupVisibilityGrant () {
            this.whereIn(
              column('access_group'),
              groups.map((group) => value('access_group', group))
            )
          })
        })
        return true
      },
      ...(rowPolicyOptions.policies || {})
    }
  })

  await api.use(AutoFilterPlugin, {
    resolvers: {
      workspace: ({ context }) => context.scopeValues?.workspaceId
    },
    presets: {
      workspace: {
        filters: [{ field: 'workspace_id', resolver: 'workspace' }]
      }
    }
  })

  await api.addResource('policy_projects', {
    schema: {
      id: { type: 'id', ...(pluginOptions.searchIds ? { search: true } : {}) },
      name: { type: 'string', required: true },
      access_group: { type: 'string', required: true },
      workspace_id: { type: 'string', required: true }
    },
    relationships: {
      tasks: { type: 'hasMany', target: 'policy_tasks', foreignKey: 'project_id' },
      shared_tasks: {
        type: 'manyToMany',
        target: 'policy_tasks',
        through: 'policy_project_tasks',
        foreignKey: 'project_id',
        otherKey: 'task_id'
      },
      ...(pluginOptions.polymorphic
        ? {
            mentions: { type: 'hasMany', target: 'policy_tasks', via: 'subject' }
          }
        : {})
    },
    autofilter: 'workspace',
    rowPolicy: 'groupVisibility',
    tableName: 'row_policy_projects'
  })
  if (pluginOptions.createTables !== false) await api.resources.policy_projects.createKnexTable()
  mapTable(knex, api, 'row_policy_projects', 'policy_projects')

  await api.addResource('policy_tasks', {
    schema: {
      id: { type: 'id' },
      title: { type: 'string', required: true, search: true },
      access_group: { type: 'string', required: true },
      workspace_id: { type: 'string', required: true },
      project_id: {
        type: 'number',
        nullable: true,
        belongsTo: 'policy_projects',
        as: 'project',
        search: true
      },
      ...(pluginOptions.polymorphic
        ? {
            subject_id: { type: 'number', nullable: true },
            subject_type: { type: 'string', nullable: true }
          }
        : {})
    },
    relationships: {
      shared_projects: {
        type: 'manyToMany',
        target: 'policy_projects',
        through: 'policy_project_tasks',
        foreignKey: 'task_id',
        otherKey: 'project_id'
      },
      ...(pluginOptions.polymorphic
        ? {
            subject: { belongsToPolymorphic: { types: ['policy_projects', 'policy_tasks'], typeField: 'subject_type', idField: 'subject_id' } }
          }
        : {})
    },
    autofilter: 'workspace',
    rowPolicy: 'groupVisibility',
    // appIndexes: what an application would declare for the reads it runs (a project's tasks in the caller's
    // workspace and groups, by title); scripts/stress-resources.js sets it, so its numbers measure the library.
    ...(pluginOptions.appIndexes ? { indexes: [{ columns: ['workspace_id', 'project_id', 'access_group', 'title'] }] } : {}),
    tableName: 'row_policy_tasks'
  })
  if (pluginOptions.createTables !== false) await api.resources.policy_tasks.createKnexTable()
  mapTable(knex, api, 'row_policy_tasks', 'policy_tasks')

  await api.addResource('policy_project_tasks', {
    schema: {
      id: { type: 'id' },
      project_id: { type: 'number', required: true, belongsTo: 'policy_projects', as: 'project' },
      task_id: { type: 'number', required: true, belongsTo: 'policy_tasks', as: 'task' }
    },
    ...(pluginOptions.appIndexes ? { indexes: [{ columns: ['project_id', 'task_id'] }, { columns: ['task_id'] }] } : {}),
    tableName: 'row_policy_project_tasks'
  })
  if (pluginOptions.createTables !== false) await api.resources.policy_project_tasks.createKnexTable()
  mapTable(knex, api, 'row_policy_project_tasks', 'policy_project_tasks')

  if (storageMode.isAnyApi()) {
    const projectsDescriptor = await api.anyapi.registry.getDescriptor(tenantId, 'policy_projects')
    const tasksDescriptor = await api.anyapi.registry.getDescriptor(tenantId, 'policy_tasks')
    storageMode.registerLink(
      knex, 'row_policy_project_tasks',
      'policy_projects',
      'shared_tasks',
      projectsDescriptor?.manyToMany?.shared_tasks?.relationship,
      tasksDescriptor?.manyToMany?.shared_projects?.relationship, api.anyapi.tenantId
    )
  }

  await api.addResource('policy_broken', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true }
    },
    rowPolicy: () => undefined,
    tableName: 'row_policy_broken'
  })
  if (pluginOptions.createTables !== false) await api.resources.policy_broken.createKnexTable()
  mapTable(knex, api, 'row_policy_broken', 'policy_broken')

  if (pluginOptions.connector === 'express' && pluginOptions.app) api.http.express.mount(pluginOptions.app)

  return api
}

// policy_tasks.shared_projects links, a hundred per statement: canonical links copy the row
// attachMany writes for the first pair.
export async function seedRowPolicySharedProjects (knex, api, pairs) {
  if (pairs.length === 0) return
  if (!api.anyapi) {
    const schemaInfo = api.resources.policy_project_tasks.vars.schemaInfo
    for (let offset = 0; offset < pairs.length; offset += 100) {
      await seedStorageAdapterRecords(knex, schemaInfo, pairs.slice(offset, offset + 100).map(({ task, project }, index) => ({ id: String(offset + index + 1), task_id: Number(task), project_id: Number(project) })))
    }
    return
  }
  const [first, ...rest] = pairs
  await api.anyapi.links.attachMany({ scopeName: 'policy_tasks', relName: 'shared_projects', context: { id: first.task, db: knex }, relData: [{ type: 'policy_projects', id: String(first.project) }] })
  const { id: _, ...template } = await knex('any_links').first()
  const taskColumn = template.left_resource === 'policy_tasks' ? 'left_id' : 'right_id'
  const projectColumn = taskColumn === 'left_id' ? 'right_id' : 'left_id'
  await seedCanonicalLinkRows(knex, rest.map(({ task, project }) => ({ ...template, [taskColumn]: String(task), [projectColumn]: String(project) })))
}

export async function seedQueryPolicyApi (api, size) {
  const admin = { visibility: { all: true }, scopeValues: { workspaceId: 'workspace-a' } }
  const viewer = { visibility: { groups: ['group-a'] }, scopeValues: { workspaceId: 'workspace-a' } }
  const post = async (type, attributes, relationships) => (await api.resources[type].post({
    format: 'jsonapi', returning: 'full', document: { data: { type, attributes, relationships } }
  }, admin)).data
  const project = await post('policy_projects', { name: `Workload ${size}`, access_group: 'group-a' })
  const subject = await post('policy_tasks', { title: 'Task subject', access_group: 'group-a' })
  const linkage = ({ type, id }) => ({ type, id })
  const visible = []
  const hidden = []
  const foreign = []
  const rows = []
  for (let index = 0; index < size; index++) {
    for (const [prefix, accessGroup, records] of [
      ['Visible', 'group-a', visible], ['Hidden', 'group-b', hidden], ['Foreign', 'group-a', foreign]
    ]) {
      rows.push({
        records,
        data: {
          type: 'policy_tasks',
          attributes: { title: `${prefix} ${String(index).padStart(3, '0')}`, access_group: accessGroup },
          relationships: {
            project: { data: linkage(project) },
            subject: { data: linkage(index % 2 === 0 ? project : subject) }
          }
        }
      })
    }
  }
  // One many-row write in the same order as one post per row, so ids interleave as before.
  const created = (await api.resources.policy_tasks.postMany({
    format: 'jsonapi', returning: 'full', document: { data: rows.map(row => row.data) }
  }, admin)).data
  for (const [index, { records }] of rows.entries()) records.push(created[index])
  await api.resources.policy_projects.postRelationship({
    id: project.id,
    relationshipName: 'shared_tasks',
    relationshipData: [...visible, ...hidden, ...foreign].map(linkage)
  }, admin)
  // Move linked rows after seeding so the viewer must filter existing membership.
  const adapter = api.knex.helpers.getStorageAdapter('policy_tasks')
  await adapter.buildBaseQuery().whereIn(adapter.getIdColumn(), foreign.map(row => row.id)).update({
    [adapter.translateColumn('workspace_id')]: 'workspace-b'
  })
  return { admin, viewer, project, subject, visible, hidden, foreign }
}

export async function seedPolicyConformanceApi (api, { hiddenBy = 'policy' } = {}) {
  const admin = { visibility: { all: true }, scopeValues: { workspaceId: 'workspace-a' } }
  const viewer = { visibility: { groups: ['group-a'] }, scopeValues: { workspaceId: 'workspace-a' } }
  const post = async (type, attributes, relationships) => (await api.resources[type].post({
    format: 'jsonapi', returning: 'full', document: { data: { type, attributes, ...(relationships ? { relationships } : {}) } }
  }, admin)).data
  const project = await post('policy_projects', { name: 'Visible parent', access_group: 'group-a' })
  const hiddenProject = await post('policy_projects', { name: 'Hidden parent', access_group: 'group-b' })
  const task = await post('policy_tasks', { title: 'Visible task', access_group: 'group-a' }, { project: { data: { type: project.type, id: project.id } } })
  const hiddenTask = await post('policy_tasks', { title: 'Hidden task', access_group: 'group-b' }, { project: { data: { type: project.type, id: project.id } } })
  const hiddenParentTask = await post('policy_tasks', { title: 'Visible task with hidden parent', access_group: 'group-a' }, { project: { data: { type: hiddenProject.type, id: hiddenProject.id } } })
  await api.resources.policy_projects.postRelationship({
    id: project.id,
    relationshipName: 'shared_tasks',
    relationshipData: [task, hiddenTask, hiddenParentTask].map(({ type, id }) => ({ type, id }))
  }, admin)
  if (api.resources.policy_tasks.vars.schemaInfo.schemaRelationships.subject) {
    for (const record of [hiddenTask, hiddenParentTask]) {
      await api.resources.policy_tasks.patch({
        id: record.id,
        document: { data: { type: record.type, id: record.id, relationships: { subject: { data: { type: hiddenProject.type, id: hiddenProject.id } } } } }
      }, admin)
    }
  }
  if (hiddenBy === 'workspace') {
    for (const record of [hiddenProject, hiddenTask]) {
      const adapter = api.knex.helpers.getStorageAdapter(record.type)
      await adapter.buildBaseQuery().where(adapter.getIdColumn(), record.id).update({
        [adapter.translateColumn('access_group')]: 'group-a',
        [adapter.translateColumn('workspace_id')]: 'workspace-b'
      })
    }
  }
  return { admin, viewer, project, hiddenProject, task, hiddenTask, hiddenParentTask }
}

/**
 * Creates an API with positioning support for testing
 */
export async function createPositioningApi (knex, pluginOptions = {}) {
  const apiName = pluginOptions.apiName || 'positioning-test-api'
  const tablePrefix = pluginOptions.tablePrefix || 'positioning'
  const api = new JsonRestApi({
    name: apiName,
  })

  const restApiOptions = {
    format: 'plain',
    returning: 'full',
    ...pluginOptions['rest-api']
  }

  await api.use(RestApiPlugin, restApiOptions)
  await useStoragePlugin(api, knex)
  const { connector, app } = pluginOptions
  if (connector) await api.use(connector === 'fastify' ? FastifyPlugin : ExpressPlugin, { ...(connector === 'fastify' ? { app } : {}), mountPath: '/api' })
  await pluginOptions.beforeResources?.(api)

  // Categories (for grouping tasks)
  await api.addResource('categories', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true }
    },
    tableName: `${tablePrefix}_categories`
  })
  await api.resources.categories.createKnexTable()
  mapTable(knex, api, `${tablePrefix}_categories`, 'categories')

  // Tasks (main positioning test resource)
  await api.addResource('tasks', {
    schema: {
      id: { type: 'id' },
      title: { type: 'string', required: true },
      category_id: { type: 'number', nullable: true, belongsTo: 'categories', as: 'category', search: true },
      position: { type: 'string', nullable: true, ...pluginOptions.positionFieldOptions },
      beforeId: { type: 'string', virtual: true }, // Virtual field for positioning
      deleted_at: { type: 'dateTime', nullable: true, search: true }, // For soft delete tests
      version: { type: 'number', defaultTo: 1, search: true } // For versioning tests
    },
    tableName: `${tablePrefix}_tasks`
  })
  await api.resources.tasks.createKnexTable()
  mapTable(knex, api, `${tablePrefix}_tasks`, 'tasks')

  // Projects (for multi-filter testing)
  await api.addResource('projects', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true }
    },
    tableName: `${tablePrefix}_projects`
  })
  await api.resources.projects.createKnexTable()
  mapTable(knex, api, `${tablePrefix}_projects`, 'projects')

  // Items (flexible resource for various positioning tests)
  await api.addResource('items', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true },
      project_id: { type: 'number', nullable: true, belongsTo: 'projects', as: 'project', search: true },
      status: { type: 'string', defaultTo: 'active', nullable: true, search: true },
      position: { type: 'string', nullable: true },
      sort_order: { type: 'string', nullable: true }, // Alternative position field
      beforeId: { type: 'string', virtual: true },
      priority: { type: 'string', defaultTo: 'medium', search: true } // For multi-filter tests
    },
    tableName: `${tablePrefix}_items`
  })
  await api.resources.items.createKnexTable()
  mapTable(knex, api, `${tablePrefix}_items`, 'items')
  if (connector === 'express') api.http.express.mount(app)

  return api
}

/**
 * Creates an API with custom idProperty for all resources to test idProperty functionality
 * Uses 'custom_id_' prefix for all tables to avoid conflicts
 */
export async function createCustomIdPropertyApi (knex, pluginOptions = {}) {
  const apiName = pluginOptions.apiName || 'custom-id-test-api'
  const tablePrefix = pluginOptions.tablePrefix || 'custom_id'
  const api = new JsonRestApi({
    name: apiName,
  })

  const restApiOptions = {
    format: 'jsonapi',
    returning: 'full',
    ...pluginOptions['rest-api']  // Merge any custom options for rest-api plugin
  }

  await api.use(RestApiPlugin, restApiOptions)
  await useStoragePlugin(api, knex)

  // Countries table with custom idProperty
  await api.addResource('countries', {
    schema: {
      // NO id: { type: 'id' } - this is key!
      name: { type: 'string', required: true, search: true },
      code: { type: 'string', unique: true }
    },
    relationships: {
      publishers: { type: 'hasMany', target: 'publishers', foreignKey: 'country_id' },
      books: { type: 'hasMany', target: 'books', foreignKey: 'country_id' }
    },
    tableName: `${tablePrefix}_countries`,
    idProperty: 'country_id'  // Custom ID property
  })
  await api.resources.countries.createKnexTable()
  mapTable(knex, api, `${tablePrefix}_countries`, 'countries')

  // Publishers table with custom idProperty
  await api.addResource('publishers', {
    schema: {
      name: { type: 'string', required: true },
      country_id: { type: 'number', nullable: true, belongsTo: 'countries', as: 'country' }
    },
    relationships: {
      books: { type: 'hasMany', target: 'books', foreignKey: 'publisher_id' },
      reviews: {
        type: 'hasMany',
        target: 'reviews',
        via: 'reviewable'
      }
    },
    tableName: `${tablePrefix}_publishers`,
    idProperty: 'publisher_id'
  })
  await api.resources.publishers.createKnexTable()
  mapTable(knex, api, `${tablePrefix}_publishers`, 'publishers')

  // Authors table with custom idProperty
  await api.addResource('authors', {
    schema: {
      name: { type: 'string', required: true },
      biography: { type: 'string' },
      country_id: { type: 'number', nullable: true, belongsTo: 'countries', as: 'country' }
    },
    relationships: {
      books: { type: 'manyToMany', through: 'book_authors', foreignKey: 'author_id', otherKey: 'book_id' },
      reviews: {
        type: 'hasMany',
        target: 'reviews',
        via: 'reviewable'
      }
    },
    tableName: `${tablePrefix}_authors`,
    idProperty: 'author_id'
  })
  await api.resources.authors.createKnexTable()
  mapTable(knex, api, `${tablePrefix}_authors`, 'authors')

  // Books table with custom idProperty
  await api.addResource('books', {
    schema: {
      title: { type: 'string', required: true, search: true },
      isbn: { type: 'string' },
      pages: { type: 'number' },
      published_date: { type: 'date' },
      country_id: { type: 'number', required: true, belongsTo: 'countries', as: 'country', search: true },
      publisher_id: { type: 'number', nullable: true, belongsTo: 'publishers', as: 'publisher', search: true }
    },
    relationships: {
      authors: { type: 'manyToMany', through: 'book_authors', foreignKey: 'book_id', otherKey: 'author_id' },
      reviews: {
        type: 'hasMany',
        target: 'reviews',
        via: 'reviewable'
      }
    },
    tableName: `${tablePrefix}_books`,
    idProperty: 'book_id'
  })
  await api.resources.books.createKnexTable()
  mapTable(knex, api, `${tablePrefix}_books`, 'books')

  // Book-Authors pivot table with custom idProperty
  await api.addResource('book_authors', {
    schema: {
      book_id: { type: 'number', required: true, belongsTo: 'books', as: 'book' },
      author_id: { type: 'number', required: true, belongsTo: 'authors', as: 'author' },
      contribution_type: { type: 'string' },
      order: { type: 'number' }
    },
    tableName: `${tablePrefix}_book_authors`,
    idProperty: 'book_author_id'
  })
  await api.resources.book_authors.createKnexTable()
  mapTable(knex, api, `${tablePrefix}_book_authors`, 'book_authors')

  // Polymorphic reviews with custom idProperty
  await api.addResource('reviews', {
    schema: {
      rating: { type: 'number', required: true, min: 1, max: 5 },
      title: { type: 'string' },
      content: { type: 'string', required: true },
      reviewer_name: { type: 'string', required: true },
      review_date: { type: 'dateTime', temporalPrecision: 3, defaultTo: () => new Date().toISOString() },
      reviewable_type: { type: 'string', required: true, search: true },
      reviewable_id: { type: 'number', required: true }
    },
    relationships: {
      reviewable: {
        belongsToPolymorphic: {
          types: ['books', 'authors', 'publishers'],
          typeField: 'reviewable_type',
          idField: 'reviewable_id'
        }
      }
    },
    tableName: `${tablePrefix}_reviews`,
    idProperty: 'review_id'
  })
  await api.resources.reviews.createKnexTable()
  mapTable(knex, api, `${tablePrefix}_reviews`, 'reviews')

  if (storageMode.isAnyApi()) {
    const tenant = api.anyapi.tenantId
    const booksDescriptor = await api.anyapi.registry.getDescriptor(tenant, 'books')
    const authorsDescriptor = await api.anyapi.registry.getDescriptor(tenant, 'authors')
    const relationshipKey = booksDescriptor?.manyToMany?.authors?.relationship
    const inverseRelationshipKey = authorsDescriptor?.manyToMany?.books?.relationship
    storageMode.registerLink(
      knex, `${tablePrefix}_book_authors`,
      'books',
      'authors',
      relationshipKey,
      inverseRelationshipKey, api.anyapi.tenantId
    )
  }

  return api
}

/**
 * Creates an API configuration for multi-field cursor pagination testing
 * Uses 'cursor_' prefix for all tables to avoid conflicts
 */
export async function createCursorPaginationApi (knex) {
  const api = new JsonRestApi({
    name: 'cursor-pagination-test-api',
  })

  const restApiOptions = {
    format: 'jsonapi',
    queryDefaultLimit: 20,
    queryMaxLimit: 100
  }

  await api.use(RestApiPlugin, restApiOptions)
  await useStoragePlugin(api, knex)

  // Create products table with fields suitable for multi-field sorting
  await api.addResource('products', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true, search: true },
      category: { type: 'string', required: true, search: true, indexed: true },
      brand: { type: 'string', required: true, search: true, indexed: true },
      price: { type: 'number', required: true },
      sku: { type: 'string', required: true, unique: true },
      status: { type: 'string', defaultTo: 'active' },
      createdAt: { type: 'dateTime', temporalPrecision: 3, defaultTo: () => new Date().toISOString() }
    },
    tableName: 'cursor_products'
  })
  await api.resources.products.createKnexTable()
  mapTable(knex, api, 'cursor_products', 'products')

  // Create items table with custom ID property
  await api.addResource('items', {
    schema: {
      item_id: { type: 'id' },
      code: { type: 'string', required: true, unique: true },
      name: { type: 'string', required: true },
      category: { type: 'string', required: true },
      type: { type: 'string', required: true }
    },
    idProperty: 'item_id',
    tableName: 'cursor_items'
  })
  await api.resources.items.createKnexTable()
  mapTable(knex, api, 'cursor_items', 'items')

  return api
}

/**
 * Users and products with virtual fields (and a computed one), on table storage: the virtual field suite reads the
 * stored rows of virtual_users and virtual_products to show virtual fields are never stored.
 */
export async function createVirtualFieldsApi (knex) {
  const api = new JsonRestApi({ name: 'virtual-fields-test' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { storage: 'knex' })
  await api.addResource('users', {
    schema: {
      id: { type: 'id' },
      username: { type: 'string', required: true },
      email: { type: 'string', required: true },
      password: { type: 'string', required: true, hidden: true },
      passwordConfirmation: { type: 'string', virtual: true },
      termsAccepted: { type: 'boolean', virtual: true }
    },
    tableName: 'virtual_users'
  })
  await api.resources.users.createKnexTable()
  await api.addResource('products', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true },
      price: { type: 'number', required: true },
      cost: { type: 'number', required: true, normallyHidden: true },
      priceInCents: { type: 'number', virtual: true },
      discountCode: { type: 'string', virtual: true },
      profitMargin: {
        type: 'number',
        computed: true,
        dependencies: ['price', 'cost'],
        compute: ({ attributes }) => {
          if (!attributes.price || !attributes.cost) return null
          return ((attributes.price - attributes.cost) / attributes.price * 100).toFixed(2)
        }
      }
    },
    tableName: 'virtual_products'
  })
  await api.resources.products.createKnexTable()
  return api
}

/**
 * Creates an API configuration for testing searchSchema merge behavior.
 * Shared suites assert merge/validation behavior across storage backends;
 * backend-specific execution cases live in storage-specific tests.
 */
export async function createSearchSchemaMergeApi (knex, pluginOptions = {}) {
  const api = new JsonRestApi({
    name: 'searchschema-merge-test-api',
  })

  await api.use(RestApiPlugin, {
    format: 'jsonapi',
    returning: 'full',
    ...pluginOptions['rest-api']
  })

  await useStoragePlugin(api, knex)

  if (pluginOptions.hooks) await api.customize({ hooks: pluginOptions.hooks })

  // Test resource with both search:true and searchSchema
  await api.addResource('products', {
    schema: {
      name: { type: 'string', search: true },        // Should be added to searchSchema
      description: { type: 'string', search: true }, // Should be added to searchSchema
      price: { type: 'number', search: true },       // Should be overridden by searchSchema
      category: { type: 'number' },               // Not searchable
      sku: { type: 'string', search: true },         // Should be added to searchSchema
      status: { type: 'string' }                     // Not searchable but added via searchSchema
    },
    searchSchema: {
      // This should override the price field from search:true
      // 'between' operator requires array type for validation [min, max]
      price: {
        type: 'array',
        filterOperator: 'between'
      },
      // Arbitrary public filter name that searches across multiple fields.
      // The key `term` is part of the API contract even though there is no `term` column.
      term: {
        type: 'string',
        oneOf: ['name', 'description'],
        filterOperator: 'like'
      },
      // This is a virtual field
      category_name: {
        type: 'string',
        actualField: 'category.name',
        filterOperator: 'like'
      },
      // Arbitrary public filter name with fully custom server-side meaning.
      // The Knex query layer decides what `availability` means.
      availability: {
        type: 'boolean',
        applyFilter: (query, input, { column, value }) => {
          query.where(column('status'), value('status', input ? 'active' : 'inactive'))
        }
      },
      // This is an explicit field not marked with search:true
      // 'in' operator requires array type for validation
      status: {
        type: 'array',
        filterOperator: 'in'
      }
    },
    tableName: 'searchmerge_products'
  })
  await api.resources.products.createKnexTable()
  mapTable(knex, api, 'searchmerge_products', 'products')

  // Test resource with only search:true fields
  await api.addResource('users', {
    schema: {
      username: { type: 'string', search: true },
      email: { type: 'string', search: true },
      age: { type: 'number' },
      bio: { type: 'string', search: { filterOperator: 'like' } }
    },
    tableName: 'searchmerge_users'
  })
  await api.resources.users.createKnexTable()
  mapTable(knex, api, 'searchmerge_users', 'users')

  // Test resource with only explicit searchSchema
  await api.addResource('orders', {
    schema: {
      order_number: { type: 'string' },
      total: { type: 'number' },
      status: { type: 'string' }
    },
    searchSchema: {
      order_number: { type: 'string', filterOperator: '=' },
      status: { type: 'array', filterOperator: 'in' }  // 'in' operator requires array type
    },
    tableName: 'searchmerge_orders'
  })
  await api.resources.orders.createKnexTable()
  mapTable(knex, api, 'searchmerge_orders', 'orders')

  return api
}

export async function createFileUploadApi (knex, pluginOptions = {}) {
  const apiName = pluginOptions.apiName || 'file-upload-test-api'
  const tableName = pluginOptions.tableName || 'file_documents'
  const tablePrefix = pluginOptions.tablePrefix || 'file'
  const storage = pluginOptions.storage
  const detectorState = pluginOptions.detectorState || { payload: null }
  // fieldStorage: null declares the file field with no storage adapter, which uploads refuse.
  const fieldStorage = pluginOptions.fieldStorage === null ? undefined : storage

  if (!storage && pluginOptions.fieldStorage !== null) {
    throw new Error('createFileUploadApi requires a storage adapter')
  }

  const api = new JsonRestApi({
    name: apiName,
    logger: pluginOptions.logging?.logger,
  })

  const previousTenant = storageMode.currentTenant
  const tenantId = storageMode.isAnyApi()
    ? (pluginOptions.tenantId || `${tablePrefix}_tenant`)
    : storageMode.defaultTenant

  if (storageMode.isAnyApi()) {
    storageMode.setCurrentTenant(tenantId)
  }

  try {
    await api.use(RestApiPlugin, {
      format: 'jsonapi',
      returning: 'full',
      ...pluginOptions['rest-api']
    })
    await useStoragePlugin(api, knex, { tenantId })
    if (pluginOptions.hooks) await api.customize({ hooks: pluginOptions.hooks })
    await api.use(FileHandlingPlugin)
    if (pluginOptions.bulk) {
      const { BulkOperationsPlugin } = await import('../../plugins/core/bulk-operations-plugin.js')
      await api.use(BulkOperationsPlugin)
    }

    if (pluginOptions.app) {
      await api.use(ExpressPlugin, {
        mountPath: '/api',
        fileParser: pluginOptions.fileParser,
        fileParserOptions: pluginOptions.fileParserOptions
      })
      api.http.express.mount(pluginOptions.app)
    } else if (pluginOptions.fastify) {
      await api.use(FastifyPlugin, { app: pluginOptions.fastify, mountPath: '/api' })
    } else {
      api.rest.registerFileDetector({
        name: 'test-file-detector',
        detect: () => Boolean(detectorState.payload),
        parse: async () => detectorState.payload
      })
    }

    await api.addResource('documents', {
      schema: {
        id: { type: 'id' },
        title: { type: 'string', required: true },
        ...Object.fromEntries((pluginOptions.fileFields || ['attachment']).map(field => [field, {
          type: 'file',
          storage: fieldStorage,
          accepts: pluginOptions.fileAccepts || ['image/png'],
          required: pluginOptions.fileRequired ?? false,
          maxSize: pluginOptions.fileMaxSize ?? '1mb',
          ...pluginOptions.fileRules?.[field]
        }])),
        ...(pluginOptions.versioned ? { revision: { type: 'string', required: true } } : {})
      },
      ...(pluginOptions.versioned ? { versionField: 'revision' } : {}),
      ...(pluginOptions.withNotes
        ? {
            relationships: {
              notes: { type: 'hasMany', target: 'notes', foreignKey: 'document_id' }
            }
          }
        : {}),
      tableName
    })
    await api.resources.documents.createKnexTable()
    mapTable(knex, api, tableName, 'documents')

    if (pluginOptions.withNotes) {
      await api.addResource('notes', {
        schema: {
          id: { type: 'id' },
          text: { type: 'string', required: true },
          document_id: { type: 'number', nullable: true, belongsTo: 'documents', as: 'document' }
        },
        tableName: `${tablePrefix}_notes`
      })
      await api.resources.notes.createKnexTable()
      mapTable(knex, api, `${tablePrefix}_notes`, 'notes')
    }

    return api
  } finally {
    if (storageMode.isAnyApi()) {
      storageMode.setCurrentTenant(previousTenant)
    }
  }
}

export async function createCorsBaseUrlApi (knex) {
  const api = new JsonRestApi({ name: 'cors-baseurl-test-api' })
  await api.use(RestApiPlugin, { format: 'jsonapi' })
  await useStoragePlugin(api, knex)
  await api.use(ExpressPlugin, { mountPath: '/api' })
  await api.addResource('countries', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true }, code: { type: 'string', required: true } },
    tableName: 'cors_baseurl_countries'
  })
  await api.resources.countries.createKnexTable()
  mapTable(knex, api, 'cors_baseurl_countries', 'countries')
  return api
}

// Albums with a small cover blob and photos with a 4 MiB and a 1 KiB blob.
let blobApiCount = 0
export async function createBlobFieldsApi (knex, { storage = storageMode.mode, includeExpress = false } = {}) {
  const api = new JsonRestApi({ name: `blob-fields-${blobApiCount++}` })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full', queryDefaultLimit: 20, queryMaxLimit: 50 })
  await useStoragePlugin(api, knex, { storage, tenantId: 'blob_fields' })
  if (includeExpress) await api.use(ExpressPlugin, { mountPath: '/api' })
  await api.addResource('albums', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true }, cover: { type: 'blob', maxBytes: 200, nullable: true } },
    relationships: { photos: { type: 'hasMany', target: 'photos', foreignKey: 'album_id' } },
    tableName: 'blob_albums'
  })
  await api.addResource('photos', {
    schema: {
      id: { type: 'id' },
      code: { type: 'string', required: true, unique: true, maxLength: 40, search: true },
      title: { type: 'string', nullable: true, search: true },
      bytes: { type: 'blob', maxBytes: 4 * 1024 * 1024, nullable: true },
      thumb: { type: 'blob', maxBytes: 1024, nullable: true },
      album_id: { type: 'id', belongsTo: 'albums', as: 'album', nullable: true, search: true }
    },
    tableName: 'blob_photos'
  })
  await api.resources.albums.createKnexTable()
  await api.resources.photos.createKnexTable()
  return api
}

// Registers one resource with `fields` beside its id, creating no table: for registration refusals.
export async function registerBlobResource (knex, fields, resourceOptions = {}) {
  const api = new JsonRestApi({ name: `blob-refusal-${blobApiCount++}` })
  await api.use(RestApiPlugin, { format: 'jsonapi' })
  await useStoragePlugin(api, knex, { tenantId: 'blob_refusals' })
  await api.addResource('scans', { schema: { id: { type: 'id' }, ...fields }, ...resourceOptions, tableName: 'blob_scans' })
  return api
}

// An API on `knex` whose migrations own the tables (ensureSchema: false), so it can
// start while the database is away: for provisional capabilities.
export async function createProvisionalCapabilitiesApi (knex, { logger } = {}) {
  const api = new JsonRestApi({ name: 'provisional-capabilities', logger })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { pluginOptions: { ensureSchema: false } })
  return api
}

// Adds groups, whose items include is a window-strategy limit of one, and items to an
// API that already has its storage, creating no tables: for provisional capabilities.
export async function addProvisionalCapabilityResources (api) {
  await api.addResource('groups', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true } },
    relationships: { items: { type: 'hasMany', target: 'items', foreignKey: 'groupId', include: { strategy: 'window', limit: 1, orderBy: ['name'] } } },
    tableName: 'provisional_groups'
  })
  await api.addResource('items', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true }, groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true } },
    tableName: 'provisional_items'
  })
}

// The conformance groups, versioned, and items, beside `unrelated` versioned resources whose relationships reach only
// each other: a write to an item advances groups' revisions and touches none of theirs.
export async function createVersionedFanApi (knex, { storage = storageMode.mode, unrelated = 0 } = {}) {
  const api = await createConformanceApi(knex, {
    storage,
    groupOptions: {
      schema: { id: { type: 'id' }, name: { type: 'string', required: true }, revision: { type: 'string', required: true } },
      versionField: 'revision'
    }
  })
  for (let index = 0; index < unrelated; index += 1) {
    const name = `shelves_${index}`
    await api.addResource(name, {
      schema: {
        id: { type: 'id' },
        revision: { type: 'string', required: true },
        parentId: { type: 'id', belongsTo: name, as: 'parent', nullable: true }
      },
      relationships: { children: { type: 'hasMany', target: name, foreignKey: 'parentId' } },
      versionField: 'revision',
      tableName: `fan_${name}`
    })
    await api.resources[name].createKnexTable()
    mapTable(knex, api, `fan_${name}`, name)
  }
  return api
}

// A second versioned parent of items, keyed by their groupId too, added to a running API: once it is, a write that moves
// an item between groups advances the revisions of the teams with those ids as well.
// AnyAPI storage refuses this hasMany, as a belongsTo links to the type it names; `target` may name a resource not yet added.
export async function addVersionedTeams (knex, api, { target = 'items' } = {}) {
  await api.addResource('teams', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true }, revision: { type: 'string', required: true } },
    relationships: { [target]: { type: 'hasMany', target, foreignKey: 'groupId' } },
    versionField: 'revision',
    tableName: 'conformance_teams'
  })
  await api.resources.teams.createKnexTable()
  mapTable(knex, api, 'conformance_teams', 'teams')
}

// A versioned resource added to a running API with a many-to-many to its authors, through shelf_authors added
// beside it: from then on deleting an author advances the revision of each shelf it is on. Registration alone
// matters, so no table is created.
export async function addVersionedAuthorShelves (api) {
  await api.addResource('shelves', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true }, revision: { type: 'string', required: true } },
    relationships: { authors: { type: 'manyToMany', target: 'authors', through: 'shelf_authors', foreignKey: 'shelf_id', otherKey: 'author_id' } },
    versionField: 'revision'
  })
  await api.addResource('shelf_authors', {
    schema: { id: { type: 'id' }, shelf_id: { type: 'id', belongsTo: 'shelves', as: 'shelf' }, author_id: { type: 'id', belongsTo: 'authors', as: 'author' } }
  })
}

// Crates keyed by the groups they belong to, for a hasMany on crates declared before them.
export async function addGroupKeyedCrates (knex, api) {
  await api.addResource('crates', {
    schema: { id: { type: 'id' }, groupId: { type: 'id', belongsTo: 'groups', as: 'group', nullable: true } },
    tableName: 'conformance_crates'
  })
  await api.resources.crates.createKnexTable()
  mapTable(knex, api, 'conformance_crates', 'crates')
}

// `unrelated` racks with autofilter and row policy installed, each with a hasMany keyed by a belongsTo to itself and a
// many-to-many through a pivot of its own, added after it: for registration costs that follow what a new resource
// names, not how many resources exist. Registration alone is measured, so no table is created.
export async function createRegistrationFanApi (knex, { storage = storageMode.mode, unrelated = 0 } = {}) {
  const api = new JsonRestApi({ name: 'registration-fan' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { storage, tenantId: 'registration_fan' })
  await api.use(AutoFilterPlugin, {})
  await api.use(RowPolicyPlugin, {})
  for (let index = 0; index < unrelated; index += 1) {
    const name = `racks_${index}`
    const pivot = `rack_links_${index}`
    await api.addResource(name, {
      schema: { id: { type: 'id' }, parentId: { type: 'id', belongsTo: name, as: 'parent', nullable: true } },
      relationships: {
        children: { type: 'hasMany', target: name, foreignKey: 'parentId' },
        peers: { type: 'manyToMany', target: name, through: pivot, foreignKey: 'rackId', otherKey: 'peerId' }
      }
    })
    await api.addResource(pivot, {
      schema: { id: { type: 'id' }, rackId: { type: 'id', belongsTo: name, as: 'rack' }, peerId: { type: 'id', belongsTo: name, as: 'peer' } }
    })
  }
  return api
}

// One more resource for createRegistrationFanApi, named by none of the others.
export async function addRegistrationLatecomer (api) {
  await api.addResource('latecomers', { schema: { id: { type: 'id' }, name: { type: 'string' } } })
}

// A resource with a unique field, added to an AnyAPI API after its start.
export async function addAnyApiUniqueBadges (api) {
  await api.addResource('badges', { schema: { id: { type: 'id' }, code: { type: 'string', unique: true } } })
}

/**
 * Relationships registration accepts but a call cannot follow: a target never
 * registered (to-one and to-many, and on AnyAPI many-to-many) and, on table
 * storage, a many-to-many pivot never registered; and a hasMany whose foreign key has no belongsTo
 * back to the parent. With `connector: 'express'` the API serves /api.
 */
export async function createMisconfiguredRelationshipApi (knex, { storage = storageMode.mode, connector } = {}) {
  const api = new JsonRestApi({ name: 'misconfigured-relationships' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { storage })
  if (connector) await api.use(ExpressPlugin, { mountPath: '/api' })
  const definitions = {
    // Kept apart: a full read of a record with a to-many relationship to an unregistered type fails.
    mis_haunted: {
      schema: { ghostId: { type: 'id', belongsTo: 'mis_ghosts', as: 'ghost', nullable: true } },
      relationships: { ghosts: { type: 'hasMany', target: 'mis_ghosts', foreignKey: 'hauntedId' } }
    },
    // AnyAPI keeps many-to-many links itself and needs no pivot resource, so its target is the one never registered.
    ...(storage === 'knex'
      ? { mis_grouped: { relationships: { members: { type: 'manyToMany', target: 'mis_children', through: 'mis_memberships', foreignKey: 'groupId', otherKey: 'childId' } } } }
      : { mis_tagged: { relationships: { ghostTags: { type: 'manyToMany', target: 'mis_ghosts', through: 'mis_ghost_tags', foreignKey: 'taggedId', otherKey: 'ghostId' } } } }),
    mis_parents: { relationships: { notes: { type: 'hasMany', target: 'mis_notes', foreignKey: 'parentId' } } },
    mis_children: { schema: { parentId: { type: 'id', belongsTo: 'mis_parents', as: 'parent', nullable: true } } },
    mis_notes: { schema: { parentId: { type: 'id', nullable: true } } },
    mis_posts: { schema: { writerId: { type: 'id', belongsTo: 'mis_parents', as: 'writer', nullable: true } } },
    mis_videos: { schema: { writerId: { type: 'id', belongsTo: 'mis_ghosts', as: 'writer', nullable: true } } },
    // A polymorphic path whose next step resolves on one target type (posts' writer) and not on the other.
    mis_comments: {
      schema: { subjectType: { type: 'string', nullable: true }, subjectId: { type: 'id', nullable: true } },
      relationships: { subject: { belongsToPolymorphic: { types: ['mis_posts', 'mis_videos'], typeField: 'subjectType', idField: 'subjectId' } } }
    }
  }
  for (const [name, definition] of Object.entries(definitions)) {
    await api.addResource(name, {
      ...definition,
      schema: { id: { type: 'id' }, name: { type: 'string', required: true }, ...definition.schema },
      tableName: name
    })
    await api.resources[name].createKnexTable()
    mapTable(knex, api, name, name)
  }
  return api
}

let declarationsApiCount = 0
// Registers `[name, resourceOptions]` declarations in the order given on a fresh API over `knex`, creating no
// table: for refusals that need two resources, in either order. Each gets an id and a name field.
export async function registerResourceDeclarations (knex, declarations, { storage = storageMode.mode, capabilities } = {}) {
  const api = new JsonRestApi({ name: `resource-declarations-${declarationsApiCount++}` })
  await api.use(RestApiPlugin, { format: 'jsonapi' })
  await useStoragePlugin(api, knex, { storage, tenantId: 'resource_declarations' })
  // This API's own copy: the Knex instance's capabilities are shared.
  if (capabilities) api.knex.capabilities = { ...api.knex.capabilities, ...capabilities }
  for (const [name, options] of declarations) {
    await api.addResource(name, { tableName: `declared_${name}`, ...options, schema: { id: { type: 'id' }, name: { type: 'string' }, ...options.schema } })
  }
  return api
}

let declarationApiCount = 0
// Registers one 'items' declaration on a fresh API over `knex`, creating no table: for registration refusals.
export async function registerSchemaDeclaration (knex, resourceOptions = {}, { storage = storageMode.mode } = {}) {
  const api = new JsonRestApi({ name: `schema-declaration-${declarationApiCount++}` })
  await api.use(RestApiPlugin, { format: 'jsonapi' })
  await useStoragePlugin(api, knex, { storage, tenantId: 'schema_declarations' })
  await api.use(QueryProjectionsPlugin)
  await api.addResource('items', { tableName: 'schema_declaration_items', ...resourceOptions, schema: { id: { type: 'id' }, name: { type: 'string' }, ...resourceOptions.schema } })
  return api
}

// Every canonical AnyAPI table, children first, so a file that shares one database empties them between cases.
const ANYAPI_TABLES = ['any_links', 'any_unique_keys', 'any_records', 'any_moved_slots', 'any_field_configs', 'any_relationship_configs', 'any_resource_configs']

// Empties every canonical AnyAPI table of every tenant, keeping the layout.
// any_moved_slots exists only while a slot move is under way.
export async function emptyAnyApiTables (knex) {
  for (const table of ANYAPI_TABLES) {
    if (table !== 'any_moved_slots' || await knex.schema.hasTable(table)) await knex(table).delete()
  }
}

// One AnyAPI `countries` resource whose fields take the first string slots.
export async function createAnyApiCountriesApi (knex, { pluginOptions } = {}) {
  const api = new JsonRestApi({ name: 'anyapi-countries' })
  await api.use(RestApiPlugin, { format: 'jsonapi' })
  await useStoragePlugin(api, knex, { storage: 'anyapi', tenantId: 'anyapi_countries', pluginOptions })
  await api.addResource('countries', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true },
      code: { type: 'string', required: true }
    }
  })
  await api.resources.countries.createKnexTable()
  return api
}

// AnyAPI owners and their items, both with a custom idProperty.
export async function createAnyApiCustomIdApi (knex) {
  const api = new JsonRestApi({ name: 'anyapi-custom-idproperty' })
  await api.use(RestApiPlugin, {
    format: 'jsonapi',
    returning: 'full',
    queryDefaultLimit: 20,
    queryMaxLimit: 100
  })
  await useStoragePlugin(api, knex, { storage: 'anyapi', tenantId: 'anyapi_custom_id' })
  await api.addResource('owners', {
    schema: {
      owner_id: { type: 'id' },
      name: { type: 'string', required: true }
    },
    idProperty: 'owner_id',
    tableName: 'custom_id_owners'
  })
  await api.resources.owners.createKnexTable()
  await api.addResource('items', {
    schema: {
      item_id: { type: 'id' },
      code: { type: 'string', required: true, search: true },
      name: { type: 'string', required: true },
      category: { type: 'string', required: true },
      owner_id: { type: 'id', belongsTo: 'owners', as: 'owner' }
    },
    idProperty: 'item_id',
    tableName: 'custom_id_items'
  })
  await api.resources.items.createKnexTable()
  return api
}

// A table-backed memberships resource with a composite unique index and a check
// constraint, for the resource-scope migration helpers.
export async function createMigrationScopeApi (knex) {
  const api = new JsonRestApi({ name: 'migration-scope-test-api' })
  await api.use(RestApiPlugin, { format: 'jsonapi' })
  await api.use(RestApiKnexPlugin, { knex })
  await api.addResource('memberships', {
    schema: {
      id: { type: 'id' },
      workspaceId: { type: 'id', required: true },
      userId: { type: 'id', required: true },
      role: { type: 'string', enum: ['owner', 'member'], required: true, defaultTo: 'member' }
    },
    indexes: [
      { name: 'uq_scope_memberships_workspace_user', unique: true, columns: ['workspaceId', 'userId'] }
    ],
    checkConstraints: [
      { name: 'chk_scope_memberships_workspace_positive', clause: 'workspace_id > 0' }
    ],
    tableName: 'scope_memberships'
  })
  await api.resources.memberships.createKnexTable()
  return api
}

// Self-linked chain nodes, each with two to-one links (left, right) that may point at another node: the shape whose
// plain reads must expand only along the requested include paths.
export async function createChainNodesApi (knex, { storage = storageMode.mode } = {}) {
  const api = new JsonRestApi({ name: 'chain-nodes' })
  await api.use(RestApiPlugin, { format: 'plain', returning: 'full', queryDefaultLimit: 50, queryMaxLimit: 50 })
  await useStoragePlugin(api, knex, { storage, tenantId: 'chain_nodes' })
  await api.addResource('chain_nodes', {
    schema: {
      id: { type: 'id' },
      name: { type: 'string', required: true },
      leftId: { type: 'id', belongsTo: 'chain_nodes', as: 'left', nullable: true },
      rightId: { type: 'id', belongsTo: 'chain_nodes', as: 'right', nullable: true }
    },
    tableName: 'chain_nodes'
  })
  await api.resources.chain_nodes.createKnexTable()
  mapTable(knex, api, 'chain_nodes', 'chain_nodes')
  return api
}

/**
 * `tags`, a resource that only another resource's many-to-many or hasMany links to, for refused registrations: see
 * addResourceRefusedAfterCompile and addVersionedOwnerRefusedAfterCompile.
 */
export async function createRefusalIndexApi (knex, { storage = storageMode.mode } = {}) {
  const api = new JsonRestApi({ name: 'refusal-indexes' })
  await api.use(RestApiPlugin, { format: 'jsonapi', returning: 'full' })
  await useStoragePlugin(api, knex, { storage, tenantId: 'refusal_indexes' })
  await api.addResource('tags', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true }, editionId: { type: 'id', nullable: true } },
    tableName: 'refusal_tags'
  })
  await api.resources.tags.createKnexTable()
  mapTable(knex, api, 'refusal_tags', 'tags')
  return api
}

/**
 * Registers `articles`, a many-to-many owner of `tags`, which a `resource:added` hook that runs after the schema is
 * compiled refuses, once `during()` (for example a read of the relationship indexes, as a concurrent request makes)
 * has run.
 */
export async function addResourceRefusedAfterCompile (api, during) {
  await api.customize({
    hooks: {
      'resource:added': async ({ context }) => {
        if (context.scopeName !== 'articles') return
        await during()
        throw new Error('articles refused after compile')
      }
    }
  })
  await api.addResource('articles', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true } },
    relationships: { tags: { type: 'manyToMany', target: 'tags', through: 'article_tags', foreignKey: 'articleId', otherKey: 'tagId' } },
    tableName: 'refusal_articles'
  })
}

/**
 * Registers `editions`, a versioned resource with a hasMany of `tags` (so a write of a tag advances its edition's
 * version), which a `resource:added` hook that runs after the schema is compiled refuses, once `during()` has run.
 */
export async function addVersionedOwnerRefusedAfterCompile (api, during) {
  await api.customize({
    hooks: {
      'resource:added': async ({ context }) => {
        if (context.scopeName !== 'editions') return
        await during()
        throw new Error('editions refused after compile')
      }
    }
  })
  await api.addResource('editions', {
    schema: { id: { type: 'id' }, name: { type: 'string', required: true }, revision: { type: 'string', required: true } },
    versionField: 'revision',
    relationships: { tags: { type: 'hasMany', target: 'tags', foreignKey: 'editionId' } },
    tableName: 'refusal_editions'
  })
}

let autofilteredDeclarationCount = 0
// Registers `labels` with `schema` on a fresh API over `knex` whose AutoFilterPlugin has the preset `workspace`
// (owner field `workspace_id`), creating no table; `logger` receives the API's log.
export async function registerAutofilteredDeclaration (knex, { schema, indexes, logger, storage = storageMode.mode }) {
  const api = new JsonRestApi({ name: `autofiltered-declarations-${autofilteredDeclarationCount++}`, logger })
  await api.use(RestApiPlugin, { format: 'jsonapi' })
  await useStoragePlugin(api, knex, { storage, tenantId: 'autofiltered_declarations' })
  await api.use(AutoFilterPlugin, {
    resolvers: { workspace: ({ context }) => context.scopeValues?.workspaceId },
    presets: { workspace: { filters: [{ field: 'workspace_id', resolver: 'workspace' }] } }
  })
  await api.addResource('labels', {
    schema: { id: { type: 'id' }, workspace_id: { type: 'string', required: true }, ...schema },
    ...(indexes ? { indexes } : {}),
    autofilter: 'workspace',
    tableName: 'autofiltered_labels'
  })
  return api
}
