import { whereInIdentifiers } from '../querying/identifier-query.js'
import { applyScopeFiltersToIncludeQuery } from '../querying/include-query-helpers.js'
import { RestApiResourceError } from '../../../../lib/rest-api-errors.js'
import { lockRelationshipTargets } from '../writing/relationship-processor.js'
import {
  assertVersionedRelationshipTransaction,
  hasVersionedInverse,
  invalidateManyToManyVersions,
} from '../writing/resource-version.js'
import { LINK_VISIBILITY_BATCH_SIZE, RELATIONSHIP_WRITE_BATCH_SIZE, RELATIONSHIP_READ_BATCH_SIZE } from '../querying-writing/knex-constants.js'
import { normalizeId } from './utils/descriptor-helpers.js'

const LINKS_TABLE = 'any_links'

// One instance per API; each operation supplies its own database/transaction.
export function createCanonicalLinkStore ({ api, getDescriptor, getScopeStorageAdapter }) {
  const canonicalizeLinkPair = ({
    tenantId,
    relationshipKey,
    inverseRelationshipKey,
    leftResource,
    leftId,
    rightResource,
    rightId,
  }) => {
    const normalizedLeftId = normalizeId(leftId)
    const normalizedRightId = normalizeId(rightId)

    if (normalizedLeftId == null || normalizedRightId == null) {
      return null
    }

    if (inverseRelationshipKey && inverseRelationshipKey < relationshipKey) {
      return {
        tenant_id: tenantId,
        relationship: inverseRelationshipKey,
        inverse_relationship: relationshipKey,
        left_resource: rightResource,
        left_id: normalizedRightId,
        right_resource: leftResource,
        right_id: normalizedLeftId,
      }
    }

    return {
      tenant_id: tenantId,
      relationship: relationshipKey,
      inverse_relationship: inverseRelationshipKey || null,
      left_resource: leftResource,
      left_id: normalizedLeftId,
      right_resource: rightResource,
      right_id: normalizedRightId,
    }
  }

  const findInverseManyToMany = ({ descriptor, relInfo }) => {
    if (!relInfo?.target) return null

    const targetDescriptor = getDescriptor(relInfo.target)

    const entries = Object.entries(targetDescriptor.manyToMany || {})
    for (const [candidateName, candidateInfo] of entries) {
      const candidateTarget = candidateInfo.target || descriptor.resource
      if (candidateTarget !== descriptor.resource) continue

      if (relInfo.through && candidateInfo.through && relInfo.through !== candidateInfo.through) {
        continue
      }

      if (
        relInfo.foreignKey && relInfo.otherKey &&
        candidateInfo.foreignKey && candidateInfo.otherKey
      ) {
        const foreignMatches = relInfo.foreignKey === candidateInfo.otherKey
        const otherMatches = relInfo.otherKey === candidateInfo.foreignKey
        if (!foreignMatches || !otherMatches) continue
      }

      const relationshipKey = candidateInfo.relationship ||
        `${targetDescriptor.tenant}:${targetDescriptor.resource}:${candidateName}`

      return {
        descriptor: targetDescriptor,
        relName: candidateName,
        relInfo: candidateInfo,
        relationshipKey,
      }
    }

    return null
  }

  const getManyToManyInfo = (scopeName, relName) => {
    const descriptor = getDescriptor(scopeName)
    const relInfo = Object.hasOwn(descriptor.manyToMany || {}, relName) ? descriptor.manyToMany[relName] : undefined
    if (!relInfo) return null
    const relationshipKey = relInfo.relationship || `${descriptor.tenant}:${descriptor.resource}:${relName}`
    const inverse = findInverseManyToMany({ descriptor, relInfo })
    const inverseRelationshipKey = inverse?.relationshipKey || null
    return { descriptor, relInfo, relationshipKey, inverseRelationshipKey }
  }

  const buildRelatedLinkQuery = ({ descriptor, relInfo, relationshipKey, parentIds, db, visibleTargets, allParents = false }) => {
    const forward = db(LINKS_TABLE).select({ parentId: 'left_id', childId: 'right_id' }).where({
      tenant_id: descriptor.tenant,
      relationship: relationshipKey,
      left_resource: descriptor.resource,
      right_resource: relInfo.target
    })
    const reverse = db(LINKS_TABLE).select({ parentId: 'right_id', childId: 'left_id' }).where({
      tenant_id: descriptor.tenant,
      inverse_relationship: relationshipKey,
      right_resource: descriptor.resource,
      left_resource: relInfo.target
    })
    if (!allParents) {
      forward.modify(whereInIdentifiers, 'left_id', parentIds)
      reverse.modify(whereInIdentifiers, 'right_id', parentIds)
    }
    if (visibleTargets) {
      forward.whereIn('right_id', visibleTargets.clone())
      reverse.whereIn('left_id', visibleTargets.clone())
    }
    return forward.union(reverse)
  }

  // The parents' visible link targets, filtered by the target's scope. Without
  // `parentIds` it is every visible target, for a statement that correlates it with
  // each link row it reads (`whereVisibleTarget`).
  const buildVisibleLinkTargets = async ({ descriptor, relInfo, relationshipKey, parentIds, db, context }) => {
    const adapter = getScopeStorageAdapter(relInfo.target)
    if (!adapter) throw new RestApiResourceError(`Related resource '${relInfo.target}' not found`, { subtype: 'related_type_not_found' })
    const tableName = adapter.getTableName()
    const column = `${tableName}.${adapter.getIdColumn()}`
    const query = adapter.buildBaseQuery({ transaction: context.transaction }).distinct(column)
    if (parentIds) {
      const links = buildRelatedLinkQuery({ descriptor, relInfo, relationshipKey, parentIds, db })
      query.whereIn(column, db.select('childId').from(links.as('related_identifiers')))
    }
    const filtered = await applyScopeFiltersToIncludeQuery({
      query,
      scopes: api.resources,
      scopeName: relInfo.target,
      requestContext: context,
      db,
      tableName,
      queryPurpose: 'relationship-identifiers'
    })
    return { ...filtered, column }
  }

  // Keeps link rows whose target (`linkColumn`, qualified) is visible. Each row's
  // target is looked up by its unique ID, so a statement costs its own rows, however
  // many parents the visible targets were read for.
  const whereVisibleTarget = (query, visibleTargets, linkColumn, db) =>
    query.whereExists(visibleTargets.query.clone().where(visibleTargets.column, db.ref(linkColumn)))

  /** @type {import('../storage/storage-types.js').CanonicalDataRelatedIdsQuery} */
  const dataRelatedIdsQuery = async ({ context, scopeName }) => {
    const info = getManyToManyInfo(scopeName, context.relationshipName)
    const query = buildRelatedLinkQuery({ ...info, parentIds: [normalizeId(context.id)], db: context.db })
    return { query: context.db.select('childId').from(query.as('related_links')) }
  }

  const buildLinkMutationQuery = ({ descriptor, relInfo, relationshipKey, inverseRelationshipKey, leftId, db, allParents = false }, constrainIds) => {
    return db(LINKS_TABLE).where('tenant_id', descriptor.tenant).where(owner => {
      owner.where(forward => {
        forward.where({
          relationship: relationshipKey,
          left_resource: descriptor.resource,
          ...(allParents ? {} : { left_id: leftId }),
          right_resource: relInfo.target
        })
        constrainIds(forward, 'right_id')
      }).orWhere(reverse => {
        reverse.where({
          right_resource: descriptor.resource,
          ...(allParents ? {} : { right_id: leftId }),
          left_resource: relInfo.target
        }).where(keys => {
          keys.where('inverse_relationship', relationshipKey)
          // A canonical link can predate publication of its inverse metadata.
          if (inverseRelationshipKey) keys.orWhere('relationship', inverseRelationshipKey)
        })
        constrainIds(reverse, 'left_id')
      })
    })
  }

  const fetchLinksForParents = async ({ descriptor, relationshipKey, targetResource, parentIds, db, visibleTargets }) => {
    const normalizedIds = [...new Set(parentIds
      .map((id) => normalizeId(id))
      .filter((id) => id !== null))]

    if (normalizedIds.length === 0) return []

    const results = []
    for (let offset = 0; offset < normalizedIds.length; offset += RELATIONSHIP_READ_BATCH_SIZE) {
      const batchIds = normalizedIds.slice(offset, offset + RELATIONSHIP_READ_BATCH_SIZE)
      let afterId
      // One parent can have many links; bound returned rows as well as requested IDs.
      while (true) {
        // Aliased so the visibility check names this statement's rows unambiguously.
        const query = db({ parent_links: LINKS_TABLE })
          .where('tenant_id', descriptor.tenant)
          .andWhere((builder) => {
            builder
              .where((q) => {
                q.where('relationship', relationshipKey)
                  .andWhere('left_resource', descriptor.resource)
                  .andWhere('right_resource', targetResource)
                  .whereIn('left_id', batchIds)
                if (visibleTargets) whereVisibleTarget(q, visibleTargets, 'parent_links.right_id', db)
              })
              .orWhere((q) => {
                q.where('inverse_relationship', relationshipKey)
                  .andWhere('right_resource', descriptor.resource)
                  .andWhere('left_resource', targetResource)
                  .whereIn('right_id', batchIds)
                if (visibleTargets) whereVisibleTarget(q, visibleTargets, 'parent_links.left_id', db)
              })
          })
          .select('id', 'relationship', 'inverse_relationship', 'left_resource', 'left_id', 'right_resource', 'right_id')
          .orderBy('id').limit(RELATIONSHIP_READ_BATCH_SIZE + 1)
        if (afterId !== undefined) query.where('id', '>', afterId)
        const rows = await query
        for (const row of rows) {
          let parentId
          let childId
          let childType

          if (row.relationship === relationshipKey && row.left_resource === descriptor.resource) {
            parentId = normalizeId(row.left_id)
            childId = normalizeId(row.right_id)
            childType = row.right_resource
          } else if (row.inverse_relationship === relationshipKey && row.right_resource === descriptor.resource) {
            parentId = normalizeId(row.right_id)
            childId = normalizeId(row.left_id)
            childType = row.left_resource
          } else {
            continue
          }

          if (parentId == null || childId == null) continue

          results.push({ parentId, childId, childType })
        }
        if (rows.length <= RELATIONSHIP_READ_BATCH_SIZE) break
        afterId = rows.at(-1).id
      }
    }

    return results
  }

  const attachLinks = async (options) => {
    const { descriptor, relInfo, relationshipKey, inverseRelationshipKey, leftId, relData, db } = options
    const relArray = Array.isArray(relData) ? relData : []
    if (relArray.length === 0) return
    assertVersionedRelationshipTransaction(api, relInfo, db)

    // The lock answers each database identity once, so the IDs below are distinct
    // under the ID column's collation.
    const targets = await lockRelationshipTargets(api, db, relArray.map(identifier => ({ type: relInfo.target, id: identifier.id })), {
      exclusive: hasVersionedInverse(api, relInfo)
    })

    const ids = [...new Set(targets.map(identifier => normalizeId(identifier.id)).filter(id => id !== null))]
    const readLinks = batchIds => buildLinkMutationQuery(options, (query, column) => query.whereIn(column, batchIds))
      .select('id', 'left_id', 'right_id', 'inverse_relationship', db.raw(
        'case when ?? = ? and ?? = ? and ?? = ? then 1 else 0 end as ??',
        ['relationship', relationshipKey, 'left_resource', descriptor.resource, 'left_id', leftId, 'owner_left']
      )).orderBy('id').forUpdate()
    // The target a stored row of this parent's links names, in the row's own spelling.
    const targetExpression = db.raw('case when ?? = ? and ?? = ? and ?? = ? then ?? else ?? end', [
      'relationship', relationshipKey, 'left_resource', descriptor.resource, 'left_id', leftId, 'right_id', 'left_id'
    ])
    // Pairs each requested ID with the first stored link equal to it under the ID
    // column's collation, in one statement however many IDs there are.
    const pairRespelled = async unmatched => {
      const requestedIds = db.raw(`(${unmatched.map(() => 'select ? as requested_id').join(' union all ')}) as requested`, unmatched)
      const pairs = await buildLinkMutationQuery(options, (query, column) => query.whereIn(column, unmatched))
        .join(requestedIds, join => join.on(db.raw('?? = ?', ['requested.requested_id', targetExpression])))
        .groupBy('requested.requested_id')
        .select('requested.requested_id', db.raw('min(??) as ??', [`${LINKS_TABLE}.id`, 'link_id']))
      return pairs.map(pair => [pair.requested_id, String(pair.link_id)])
    }
    for (let offset = 0; offset < ids.length; offset += RELATIONSHIP_WRITE_BATCH_SIZE) {
      const batch = ids.slice(offset, offset + RELATIONSHIP_WRITE_BATCH_SIZE)
      const requested = new Set(batch)
      const existingById = new Map()
      // The first stored row of each spelling that matched no requested ID as
      // written: under the column's collation it is another spelling of one.
      const respelled = new Map()
      let afterId
      // Duplicate stored edges must not turn a bounded target batch into an unbounded read.
      while (true) {
        const query = readLinks(batch).limit(RELATIONSHIP_READ_BATCH_SIZE + 1)
        if (afterId !== undefined) query.where('id', '>', afterId)
        const rows = await query
        for (const row of rows) {
          const targetId = normalizeId(row.owner_left ? row.right_id : row.left_id)
          if (!requested.has(targetId)) {
            if (!respelled.has(targetId)) respelled.set(targetId, row)
          } else if (!existingById.has(targetId)) existingById.set(targetId, row)
        }
        if (rows.length <= RELATIONSHIP_READ_BATCH_SIZE) break
        afterId = rows.at(-1).id
      }
      const unmatched = batch.filter(id => !existingById.has(id))
      if (respelled.size && unmatched.length) {
        const byLinkId = new Map([...respelled.values()].map(row => [String(row.id), row]))
        for (const [requestedId, linkId] of await pairRespelled(unmatched)) {
          if (byLinkId.has(linkId)) existingById.set(normalizeId(requestedId), byLinkId.get(linkId))
        }
      }
      // Links stored before their inverse was declared get its marker, in one
      // statement per marker.
      const repairs = new Map()
      const inserts = []
      for (const rightId of batch) {
        const existing = existingById.get(rightId)
        if (existing) {
          const inverseKey = existing.owner_left ? inverseRelationshipKey : relationshipKey
          if (!existing.inverse_relationship && inverseKey) {
            existing.inverse_relationship = inverseKey
            if (!repairs.has(inverseKey)) repairs.set(inverseKey, [])
            repairs.get(inverseKey).push(existing.id)
          }
          continue
        }
        const canonical = canonicalizeLinkPair({
          tenantId: descriptor.tenant,
          relationshipKey,
          inverseRelationshipKey,
          leftResource: descriptor.resource,
          leftId,
          rightResource: relInfo.target,
          rightId,
        })
        if (!canonical) continue
        inserts.push({ ...canonical, payload: null, created_at: db.fn.now(), updated_at: db.fn.now() })
      }
      for (const [inverseKey, linkIds] of repairs) {
        await db(LINKS_TABLE).whereIn('id', linkIds).update({ inverse_relationship: inverseKey, updated_at: db.fn.now() })
      }
      if (inserts.length) await db(LINKS_TABLE).insert(inserts)
    }
    await invalidateManyToManyVersions(api, relInfo, ids, db)
  }

  /** @type {import('../storage/storage-types.js').CanonicalLinkHelpers} */
  const methods = {
    attachMany: async ({ context, scopeName, relName, relDef, relData }) => {
      const info = getManyToManyInfo(scopeName, relName)
      if (!info) {
        throw new Error(`Many-to-many relationship '${relName}' not found on '${scopeName}'`)
      }
      const db = context.transaction || context.db || api.knex.instance
      const leftId = normalizeId(context.id)
      await attachLinks({
        descriptor: info.descriptor,
        relInfo: info.relInfo,
        relationshipKey: info.relationshipKey,
        inverseRelationshipKey: info.inverseRelationshipKey,
        leftId,
        relData,
        db,
      })
    },
    syncMany: async ({ context, scopeName, relName, relDef, relData, isUpdate, hiddenTargets }) => {
      const info = getManyToManyInfo(scopeName, relName)
      if (!info) {
        throw new Error(`Many-to-many relationship '${relName}' not found on '${scopeName}'`)
      }
      const db = context.transaction || context.db || api.knex.instance
      const leftId = normalizeId(context.id)
      if (isUpdate) {
        await syncLinks({
          descriptor: info.descriptor,
          relInfo: info.relInfo,
          relationshipKey: info.relationshipKey,
          inverseRelationshipKey: info.inverseRelationshipKey,
          leftId,
          relData,
          db,
          hiddenTargets,
        })
      } else {
        await attachLinks({
          descriptor: info.descriptor,
          relInfo: info.relInfo,
          relationshipKey: info.relationshipKey,
          inverseRelationshipKey: info.inverseRelationshipKey,
          leftId,
          relData,
          db,
        })
      }
    },
    removeMany: async ({ context, scopeName, relName, relData }) => {
      const info = getManyToManyInfo(scopeName, relName)
      if (!info) {
        throw new Error(`Many-to-many relationship '${relName}' not found on '${scopeName}'`)
      }
      const db = context.transaction || context.db || api.knex.instance
      const leftId = normalizeId(context.id)
      await removeLinks({
        descriptor: info.descriptor,
        relInfo: info.relInfo,
        relationshipKey: info.relationshipKey,
        inverseRelationshipKey: info.inverseRelationshipKey,
        leftId,
        relData,
        db,
      })
    },
    listMany: async ({ context, scopeName, relName }) => {
      const info = getManyToManyInfo(scopeName, relName)
      if (!info) {
        throw new Error(`Many-to-many relationship '${relName}' not found on '${scopeName}'`)
      }
      const db = context.transaction || context.db || api.knex.instance
      const leftId = normalizeId(context.id)
      return listLinks({
        descriptor: info.descriptor,
        relInfo: info.relInfo,
        relationshipKey: info.relationshipKey,
        inverseRelationshipKey: info.inverseRelationshipKey,
        leftId,
        db,
        context
      })
    },
    // Only links to targets `context` can see, kept in the link pages' own
    // statements as the relationship reader's are, so hidden links are never read.
    fetchManyToManyRows: async ({ scopeName, relName, parentIds, context }) => {
      const info = getManyToManyInfo(scopeName, relName)
      if (!info || !parentIds.some(id => normalizeId(id) !== null)) return []
      const db = context.db || context.transaction || api.knex.instance
      const visibleTargets = await buildVisibleLinkTargets({ ...info, parentIds: null, db, context })
      return fetchLinksForParents({
        descriptor: info.descriptor,
        relationshipKey: info.relationshipKey,
        targetResource: info.relInfo.target,
        parentIds,
        db,
        visibleTargets,
      })
    },
  }

  const invalidateLinkQueryVersions = async ({ query, db, relDef, resolveId }) => {
    if (!hasVersionedInverse(api, relDef)) return
    let afterId
    while (true) {
      const page = query.clone().orderBy('id').limit(RELATIONSHIP_WRITE_BATCH_SIZE).forUpdate()
        .select('id', 'relationship', 'left_resource', 'left_id', 'right_id')
      if (afterId !== undefined) page.where('id', '>', afterId)
      const rows = await page
      if (!rows.length) break
      await invalidateManyToManyVersions(api, relDef, rows.map(resolveId), db)
      afterId = rows.at(-1).id
    }
  }

  // The target of a link row of the parent `options` names, stored either way round.
  const linkTarget = (options, row) => row.relationship === options.relationshipKey && row.left_resource === options.descriptor.resource && normalizeId(row.left_id) === options.leftId ? row.right_id : row.left_id

  const invalidateRemovedLinkVersions = (options, query) => invalidateLinkQueryVersions({
    query,
    db: options.db,
    relDef: options.relInfo,
    resolveId: row => linkTarget(options, row)
  })

  // Advances the versions of parents linked to a record about to be deleted.
  // When there are such parents, `lockRow` first locks the record's row against
  // link writers, and answers not found when it has gone.
  const invalidateDeletedLinkTargets = async (scopeName, context, lockRow) => {
    const relationships = []
    for (const [parentType, parent] of Object.entries(api.resources)) {
      if (!parent.vars.schemaInfo?.versionField) continue
      for (const [relName, relationship] of Object.entries(parent.vars.schemaInfo.schemaRelationships)) {
        if (relationship.type !== 'manyToMany' || relationship.target !== scopeName) continue
        const inverse = { target: parentType, through: relationship.through, foreignKey: relationship.otherKey, otherKey: relationship.foreignKey }
        relationships.push({ inverse, info: getManyToManyInfo(parentType, relName) })
      }
    }
    if (!relationships.length) return
    assertVersionedRelationshipTransaction(api, relationships[0].inverse, context.transaction)
    await lockRow()
    const id = normalizeId(context.id)
    for (const { inverse, info } of relationships) {
      const query = buildLinkMutationQuery({ ...info, db: context.transaction, allParents: true }, (query, column) => query.where(column, id))
      await invalidateLinkQueryVersions({
        query,
        db: context.transaction,
        relDef: inverse,
        resolveId: row => row.left_resource === scopeName && normalizeId(row.left_id) === id ? row.right_id : row.left_id
      })
    }
  }

  const syncLinks = async (options) => {
    assertVersionedRelationshipTransaction(api, options.relInfo, options.db)
    const relArray = Array.isArray(options.relData) ? options.relData : []
    const ids = [...new Set(relArray.map(identifier => normalizeId(identifier.id)).filter(id => id !== null))]
    await attachLinks(options)
    const outside = keep => buildLinkMutationQuery(options, (query, column) => {
      query.whereNot(removed => removed.modify(whereInIdentifiers, column, keep))
    })
    // Links to the targets `hiddenTargets` (hiddenLinkTargets) keeps stay, as if
    // they had been sent; they are found in pages of the link rows.
    const keep = [...ids]
    let afterId
    while (options.hiddenTargets) {
      const page = outside(ids).orderBy('id').limit(LINK_VISIBILITY_BATCH_SIZE).select('id', 'relationship', 'left_resource', 'left_id', 'right_id')
      if (afterId !== undefined) page.where('id', '>', afterId)
      const rows = await page
      if (rows.length) keep.push(...await options.hiddenTargets([...new Set(rows.map(row => String(linkTarget(options, row))))]))
      if (rows.length < LINK_VISIBILITY_BATCH_SIZE) break
      afterId = rows.at(-1).id
    }
    // The entire keep-list belongs in one predicate, even when it exceeds a read batch.
    const removals = outside(keep)
    await invalidateRemovedLinkVersions(options, removals)
    await removals.delete()
  }

  const removeLinks = async (options) => {
    assertVersionedRelationshipTransaction(api, options.relInfo, options.db)
    const relArray = Array.isArray(options.relData) ? options.relData : []
    const ids = [...new Set(relArray.map(identifier => normalizeId(identifier.id)).filter(id => id !== null))]
    for (let offset = 0; offset < ids.length; offset += RELATIONSHIP_WRITE_BATCH_SIZE) {
      const batch = ids.slice(offset, offset + RELATIONSHIP_WRITE_BATCH_SIZE)
      const removals = buildLinkMutationQuery(options, (query, column) => query.whereIn(column, batch))
      await invalidateRemovedLinkVersions(options, removals)
      await removals.delete()
    }
  }

  const listLinks = async ({ descriptor, relInfo, relationshipKey, leftId, db, context }) => {
    if (leftId == null) return []
    const parentIds = [leftId]
    const { query: visibleTargets } = await buildVisibleLinkTargets({ descriptor, relInfo, relationshipKey, parentIds, db, context })
    const rows = await buildRelatedLinkQuery({ descriptor, relInfo, relationshipKey, parentIds, db, visibleTargets })
    return rows.map(row => ({ type: relInfo.target, id: normalizeId(row.childId) }))
  }

  // The links of deleted records, in one statement.
  const deleteResourceLinks = async ({ descriptor, scopeName, ids: deletedIds, db }) => {
    const ids = deletedIds.map(id => String(id))
    await db(LINKS_TABLE).where('tenant_id', descriptor.tenant).where(query => {
      query.where(side => side.where('left_resource', scopeName).whereIn('left_id', ids))
        .orWhere(side => side.where('right_resource', scopeName).whereIn('right_id', ids))
    }).delete()
  }

  return {
    methods,
    dataRelatedIdsQuery,
    getManyToManyInfo,
    buildRelatedLinkQuery,
    buildVisibleLinkTargets,
    fetchLinksForParents,
    invalidateDeletedLinkTargets,
    deleteResourceLinks
  }
}
