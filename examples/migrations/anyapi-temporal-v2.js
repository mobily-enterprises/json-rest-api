import { SLOT_POOLS } from '../../plugins/core/lib/anyapi/schema-utils.js'
import { applyDatabaseReadOptions, normalizeValueForDatabaseStorage } from '../../plugins/core/lib/querying-writing/database-value-normalizers.js'

// One-off migration example. Stop writers, back up, and choose conversions before calling.
// The caller owns the transaction; native timestamp precision DDL is a separate step.
// Each move reads its records in batches of 100 and writes each batch's values in one UPDATE.
export async function migrateAnyApiTemporalFields (transaction, moves) {
  if (!transaction?.isTransaction) throw new Error('A caller-owned Knex transaction is required')
  if (!Array.isArray(moves)) throw new Error('Expected an explicit list of temporal field moves')
  const plans = []
  // The move (numbered from 1) that took each target and each field.
  const reserved = new Map()
  const fields = new Map()
  const range = pool => `${SLOT_POOLS[pool][0]} to ${SLOT_POOLS[pool].at(-1)}`

  for (const [index, { tenant, resource, field, from, to, convert }] of moves.entries()) {
    const move = `Move ${index + 1}`
    if (!tenant || !resource || !field) throw new Error(`${move} needs its tenant, resource and field`)
    const named = `${move} (${resource}.${field})`
    if (!SLOT_POOLS.date.includes(from)) throw new Error(`${named}: source '${from}' is not a date slot; use one of ${range('date')}`)
    if (!SLOT_POOLS.string.includes(to)) throw new Error(`${named}: target '${to}' is not a string slot; use one of ${range('string')}`)
    if (typeof convert !== 'function') throw new Error(`${named} needs a convert function that returns the value to store as text`)
    const config = await transaction('any_resource_configs').where({ tenant_id: tenant, resource }).first()
    const definition = config && JSON.parse(config.schema_json)[field]
    if (!['date', 'time'].includes(definition?.type)) throw new Error(`Unknown calendar/time field '${resource}.${field}'`)
    const rows = await transaction('any_field_configs').where({ resource_config_id: config.id })
    const metadata = rows.find(row => row.field_name === field)
    if (metadata?.slot_type !== 'date' || metadata.slot_column !== from || Number(metadata.slot_index) !== SLOT_POOLS.date.indexOf(from) + 1) {
      throw new Error(`Source mapping changed for '${resource}.${field}'; inspect metadata before retrying`)
    }
    const targetKey = JSON.stringify([tenant, resource, to])
    if (fields.has(metadata.id)) throw new Error(`${move} moves '${resource}.${field}' again, as move ${fields.get(metadata.id)} does; move each field once`)
    if (reserved.has(targetKey)) {
      throw new Error(`${named} targets '${resource}.${to}', which move ${reserved.get(targetKey)} already targets; give each move its own string slot`)
    }
    const occupant = rows.find(row => row.slot_column === to)
    if (occupant) throw new Error(`${named}: target '${resource}.${to}' is already mapped to field '${occupant.field_name}'; choose a free string slot`)
    const scope = { tenant_id: tenant, resource }
    // The target is a plain slot, so when it is empty this reads every record of the resource, once per move.
    if (await transaction('any_records').where(scope).whereNotNull(to).first('id')) {
      throw new Error(`Target '${resource}.${to}' already contains data`)
    }
    fields.set(metadata.id, index + 1)
    reserved.set(targetKey, index + 1)
    plans.push({ field, from, to, convert, definition, metadata, scope })
  }

  const results = []
  for (const { field, from, to, convert, definition, metadata, scope } of plans) {
    let lastId = 0
    let count = 0
    while (true) {
      const rows = await applyDatabaseReadOptions(transaction('any_records')
        .where(scope).where('id', '>', lastId).select('id', 'logical_id', from).orderBy('id').limit(100))
      if (rows.length === 0) break
      // The target is empty (checked above), so a NULL source needs no write.
      const ids = []
      let sql = 'case ??'
      const bindings = ['id']
      for (const row of rows) {
        if (row[from] === null) continue
        let value = await convert(row[from], { tenant: scope.tenant_id, resource: scope.resource, field, id: row.logical_id })
        if (typeof value !== 'string') throw new Error(`Conversion must return a string for '${scope.resource}.${field}'`)
        value = normalizeValueForDatabaseStorage(value, definition.type, {
          textStorage: true,
          temporalPrecision: definition.temporalPrecision,
          fieldName: field,
          resourceType: scope.resource
        })
        ids.push(row.id)
        sql += ' when ? then ?'
        bindings.push(row.id, value)
      }
      if (ids.length) {
        await transaction('any_records').where(scope).whereIn('id', ids).update({ [to]: transaction.raw(`${sql} else ?? end`, [...bindings, to]) })
      }
      count += rows.length
      lastId = rows.at(-1).id
    }
    await transaction('any_field_configs').where({ id: metadata.id }).update({
      slot_type: 'string',
      slot_index: SLOT_POOLS.string.indexOf(to) + 1,
      slot_column: to
    })
    results.push({ tenant: scope.tenant_id, resource: scope.resource, field, from, to, rows: count })
  }
  return results
}

// Once the copies are verified, empty the old date slots, in a caller-owned
// transaction. A field added later takes the first free slot and must find it empty.
// Each UPDATE clears at most 100 records, found in logical_id order through the
// (tenant_id, resource, logical_id) unique index; its row locks last until the caller commits.
export async function clearAnyApiTemporalSourceSlots (transaction, results) {
  if (!transaction?.isTransaction) throw new Error('A caller-owned Knex transaction is required')
  if (!Array.isArray(results)) throw new Error('Expected the results migrateAnyApiTemporalFields returned')
  for (const { tenant, resource, from } of results) {
    if (!tenant || !resource || !SLOT_POOLS.date.includes(from)) throw new Error('Each result requires tenant, resource and a date_N source')
    const config = await transaction('any_resource_configs').where({ tenant_id: tenant, resource }).first()
    if (!config || await transaction('any_field_configs').where({ resource_config_id: config.id, slot_column: from }).first('id')) {
      throw new Error(`Slot '${resource}.${from}' is mapped to a field again; inspect metadata before clearing it`)
    }
    for (let last = null; ;) {
      const query = transaction('any_records').where({ tenant_id: tenant, resource }).whereNotNull(from)
        .select('id', 'logical_id').orderBy('logical_id').limit(100)
      if (last !== null) query.where('logical_id', '>', last)
      const rows = await query
      if (rows.length) await transaction('any_records').whereIn('id', rows.map(row => row.id)).update({ [from]: null })
      if (rows.length < 100) break
      last = rows.at(-1).logical_id
    }
  }
}
