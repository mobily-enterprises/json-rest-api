// Unique fields of AnyAPI resources. Every resource shares any_records, so a
// field declared unique takes one of a fixed number of key columns, each with
// a unique index on (tenant_id, resource, unique_key_N). A trigger fills the
// key columns from the row and the resource's mapping in any_unique_keys, so a
// writer whose cached definition predates the mapping writes the keys anyway.
//
// The same trigger checks the schema version a write names (SCHEMA_VERSION_COLUMN)
// against the resource's config row, which it reads under a shared lock: a write
// that waited for a schema change, or that a server planned from a descriptor
// it has not reloaded, is refused with ANYAPI_SCHEMA_CHANGED_MESSAGE instead of
// writing slots the change moved or retired. PostgreSQL's and MySQL's clear the
// column once checked, so an UPDATE that does not name it is never checked
// against a version an earlier write left; SQLite's check only a statement that
// names it (UPDATE OF), and the column keeps the value. An earlier release's
// trigger, put back by a server of that release that starts during an upgrade,
// clears nothing, so replacing one also clears the versions stored meanwhile.

import { normalizeRows } from '../dbIntrospection.js'
import { databaseFamily } from '../querying-writing/database-capabilities.js'
import { RestApiUniqueViolationError } from '../../../../lib/rest-api-errors.js'
import { causeChain } from '../../../../lib/error-context.js'
import { ANYAPI_SCHEMA_CHANGED_MESSAGE } from '../../../../lib/database-errors.js'

export const SCHEMA_VERSION_COLUMN = 'schema_version'
export const UNIQUE_KEY_COUNT = 5
export const UNIQUE_SCOPE_SLOTS = 3
export const UNIQUE_KEY_LENGTH = 64

/** @param {number} index */
export const uniqueKeyColumn = index => `unique_key_${index}`
export const UNIQUE_KEY_COLUMNS = Array.from({ length: UNIQUE_KEY_COUNT }, (_, index) => uniqueKeyColumn(index + 1))
/** @param {string} column */
export const uniqueKeyIndexName = column => `any_records_${column}`

const keyIndexes = Array.from({ length: UNIQUE_KEY_COUNT }, (_, index) => index + 1)
const scopeIndexes = Array.from({ length: UNIQUE_SCOPE_SLOTS }, (_, index) => index + 1)

// Slot columns a key may read: values, scopes and the field that marks a row put away.
const READABLE_SLOT = /^((indexed_)?(string|number|boolean|date)_\d+|rel_\d+_id)$/
const TEXT_SLOT = /^((indexed_)?string_\d+|rel_\d+_id)$/

/** @param {Iterable<string>} columns */
const readableSlots = columns => [...columns].filter(column => READABLE_SLOT.test(column)).sort()

/**
 * The key-mapping table: one row per unique field, naming its key column and
 * the slot columns its key reads.
 * @param {import('knex').Knex.CreateTableBuilder} table
 */
export const defineUniqueKeyTable = (table) => {
  table.increments('id').primary()
  table.string('tenant_id').notNullable()
  table.string('resource').notNullable()
  table.integer('key_index').notNullable()
  table.string('field_name').notNullable()
  table.string('value_slot', 64).notNullable()
  table.boolean('ignore_case').notNullable().defaultTo(false)
  for (const index of scopeIndexes) table.string(`scope_slot_${index}`, 64)
  table.string('live_slot', 64)
  table.unique(['tenant_id', 'resource', 'key_index'], 'any_unique_keys_resource_key_unique')
  table.unique(['tenant_id', 'resource', 'field_name'], 'any_unique_keys_resource_field_unique')
}

// PostgreSQL's lower() follows the database's LC_CTYPE, which in a C-locale
// database lowers A-Z only. Through a collation of its own the fold is the
// same on every database: the builtin C.UTF-8 (PostgreSQL 17+), else ICU's root.
const PG_FOLD_COLLATIONS = ['pg_c_utf8', 'und-x-icu']
/**
 * @param {string | null} collation
 * @param {string} value
 */
const pgFold = (collation, value) => collation ? `lower(${value} COLLATE pg_catalog."${collation}")` : `lower(${value})`

// PostgreSQL reads any slot by name from the row as JSON, so its function
// never changes with the layout, only with the fold.
/** @param {string | null} collation */
const pgFunctionBody = collation => `
DECLARE
  m record;
  doc jsonb;
  v text;
  s text;
  part text;
  cv integer;
BEGIN
  SELECT schema_version INTO cv FROM any_resource_configs WHERE tenant_id = NEW.tenant_id AND resource = NEW.resource FOR KEY SHARE;
  IF NEW.${SCHEMA_VERSION_COLUMN} IS NOT NULL THEN
    IF FOUND AND NEW.${SCHEMA_VERSION_COLUMN} <> cv THEN
      RAISE EXCEPTION USING ERRCODE = 'JR001', MESSAGE = '${ANYAPI_SCHEMA_CHANGED_MESSAGE}';
    END IF;
    NEW.${SCHEMA_VERSION_COLUMN} := NULL;
  END IF;
${keyIndexes.map(index => `  NEW.unique_key_${index} := NULL;`).join('\n')}
  FOR m IN SELECT * FROM any_unique_keys WHERE tenant_id = NEW.tenant_id AND resource = NEW.resource LOOP
    doc := coalesce(doc, to_jsonb(NEW));
    v := nullif(doc ->> m.value_slot, '');
    IF v IS NOT NULL AND m.live_slot IS NOT NULL AND doc ->> m.live_slot IS NOT NULL THEN v := NULL; END IF;
    IF v IS NOT NULL THEN
      IF m.ignore_case THEN v := ${pgFold(collation, 'v')}; END IF;
      s := '';
${scopeIndexes.map(index => `      IF m.scope_slot_${index} IS NOT NULL THEN
        part := doc ->> m.scope_slot_${index};
        s := s || coalesce(length(part) || ':' || part, '~') || chr(31);
      END IF;`).join('\n')}
      v := encode(sha256(convert_to(s || chr(30) || v, 'UTF8')), 'hex');
    END IF;
    CASE m.key_index
${keyIndexes.map(index => `      WHEN ${index} THEN NEW.unique_key_${index} := v;`).join('\n')}
      ELSE NULL;
    END CASE;
  END LOOP;
  RETURN NEW;
END
`

// A slot of the new row, by the name a variable holds, as text.
const slotText = (columns, name, cast) => `CASE ${name}${readableSlots(columns)
  .map(column => ` WHEN '${column}' THEN ${TEXT_SLOT.test(column) ? `NEW.${column}` : cast(`NEW.${column}`)}`).join('')} END`

const mysqlTriggerBody = columns => {
  // A cast takes the trigger's connection collation, which can differ from the columns'; an explicit
  // binary collation keeps the CASE from mixing them, and the bytes the key hashes are the same.
  const text = name => slotText(columns, name, value => `CAST(${value} AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_bin`)
  return `BEGIN
  DECLARE done INT DEFAULT 0;
  DECLARE cv INT;
  DECLARE k INT;
  DECLARE ic TINYINT;
  DECLARE vs, ls, s1, s2, s3 VARCHAR(64);
  DECLARE v, s, part LONGTEXT;
  DECLARE c CURSOR FOR SELECT key_index, value_slot, ignore_case, scope_slot_1, scope_slot_2, scope_slot_3, live_slot
    FROM any_unique_keys WHERE tenant_id = NEW.tenant_id AND resource = NEW.resource LOCK IN SHARE MODE;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET done = 1;
  SELECT MAX(schema_version) INTO cv FROM any_resource_configs WHERE tenant_id = NEW.tenant_id AND resource = NEW.resource LOCK IN SHARE MODE;
  IF NEW.${SCHEMA_VERSION_COLUMN} IS NOT NULL THEN
    IF cv IS NOT NULL AND NEW.${SCHEMA_VERSION_COLUMN} <> cv THEN
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${ANYAPI_SCHEMA_CHANGED_MESSAGE}';
    END IF;
    SET NEW.${SCHEMA_VERSION_COLUMN} = NULL;
  END IF;
${keyIndexes.map(index => `  SET NEW.unique_key_${index} = NULL;`).join('\n')}
  OPEN c;
  each_key: LOOP
    FETCH c INTO k, vs, ic, s1, s2, s3, ls;
    IF done = 1 THEN LEAVE each_key; END IF;
    SET v = NULLIF(${text('vs')}, '');
    IF v IS NOT NULL AND ls IS NOT NULL AND (${text('ls')}) IS NOT NULL THEN SET v = NULL; END IF;
    IF v IS NOT NULL THEN
      IF ic = 1 THEN SET v = LOWER(v); END IF;
      SET s = '';
${scopeIndexes.map(index => `      IF s${index} IS NOT NULL THEN
        SET part = ${text(`s${index}`)};
        SET s = CONCAT(s, COALESCE(CONCAT(CHAR_LENGTH(part), ':', part), '~'), CHAR(31 USING utf8mb4));
      END IF;`).join('\n')}
      SET v = SHA2(CONCAT(s, CHAR(30 USING utf8mb4), v), 256);
    END IF;
    CASE k
${keyIndexes.map(index => `      WHEN ${index} THEN SET NEW.unique_key_${index} = v;`).join('\n')}
      ELSE BEGIN END;
    END CASE;
  END LOOP;
  CLOSE c;
END`
}

// SQLite cannot change NEW, so its triggers run after the write and set the
// keys with an UPDATE of the row (recursive triggers are off by default).
const sqliteTriggerSql = (columns, event) => {
  const text = name => slotText(columns, name, value => `CAST(${value} AS TEXT)`)
  const scope = scopeIndexes.map(index =>
    `CASE WHEN m.scope_slot_${index} IS NULL THEN '' ELSE coalesce(length(${text(`m.scope_slot_${index}`)}) || ':' || ${text(`m.scope_slot_${index}`)}, '~') || char(31) END`
  ).join(' || ')
  const key = `CASE WHEN nullif(${text('m.value_slot')}, '') IS NULL THEN NULL
      WHEN m.live_slot IS NOT NULL AND (${text('m.live_slot')}) IS NOT NULL THEN NULL
      ELSE ${scope} || char(30) || CASE WHEN m.ignore_case THEN lower(${text('m.value_slot')}) ELSE ${text('m.value_slot')} END END`
  return `CREATE TRIGGER any_records_unique_keys_${event} AFTER ${event.toUpperCase()} ON any_records FOR EACH ROW
WHEN ${UNIQUE_KEY_COLUMNS.map(column => `NEW.${column} IS NOT NULL OR `).join('')}EXISTS (SELECT 1 FROM any_unique_keys WHERE tenant_id = NEW.tenant_id AND resource = NEW.resource)
BEGIN
  UPDATE any_records SET (${UNIQUE_KEY_COLUMNS.join(', ')}) = (
    SELECT ${keyIndexes.map(index => `max(CASE WHEN k = ${index} THEN kv END)`).join(', ')}
    FROM (SELECT m.key_index AS k, ${key} AS kv
      FROM any_unique_keys m WHERE m.tenant_id = NEW.tenant_id AND m.resource = NEW.resource)
  ) WHERE id = NEW.id;
END`
}

// SQLite's check of the schema version runs before the write; an UPDATE is
// checked only when it names the column.
const sqliteVersionTriggerSql = event => `CREATE TRIGGER any_records_schema_version_${event} BEFORE ${event === 'update' ? `UPDATE OF ${SCHEMA_VERSION_COLUMN}` : 'INSERT'} ON any_records FOR EACH ROW
WHEN NEW.${SCHEMA_VERSION_COLUMN} IS NOT NULL AND NEW.${SCHEMA_VERSION_COLUMN} <> (SELECT schema_version FROM any_resource_configs WHERE tenant_id = NEW.tenant_id AND resource = NEW.resource)
BEGIN
  SELECT RAISE(ABORT, '${ANYAPI_SCHEMA_CHANGED_MESSAGE}');
END`

// What an earlier release's trigger left in the column: under this release's, an
// UPDATE that names no version would be checked against it, and refused.
const clearStoredVersions = db => db('any_records').whereNotNull(SCHEMA_VERSION_COLUMN).update({ [SCHEMA_VERSION_COLUMN]: null })

const PG_INSTALLED_BODY = "(select p.prosrc from pg_proc p where p.proname = 'any_records_unique_keys' and pg_function_is_visible(p.oid) limit 1)"
/** @param {string | null | undefined} body */
const pgCollationOf = body => PG_FOLD_COLLATIONS.find(collation => body?.includes(pgFold(collation, 'v'))) ?? null

// Keys of case-insensitive fields, recomputed by the trigger after its fold changed.
const refoldKeys = async (trx) => {
  const mappings = await trx('any_unique_keys').where({ ignore_case: true })
  if (!mappings.length) return
  try {
    // In a savepoint, so the transaction can still find the shared value after the refusal.
    await trx.transaction(savepoint => savepoint('any_records')
      .whereIn(['tenant_id', 'resource'], mappings.map(row => [row.tenant_id, row.resource]))
      .update(Object.fromEntries([...new Set(mappings.map(row => uniqueKeyColumn(Number(row.key_index))))].map(column => [column, null]))))
  } catch (error) {
    const keyIndex = violatedUniqueKey(error)
    for (const mapping of mappings.filter(row => Number(row.key_index) === keyIndex)) {
      const value = await findDuplicateValue(trx, mapping)
      if (value !== null) {
        throw new RestApiUniqueViolationError({
          resourceType: mapping.resource,
          field: mapping.field_name,
          value,
          message: `Cannot recompute the case-insensitive unique keys of '${mapping.resource}.${mapping.field_name}' (tenant '${mapping.tenant_id}'): live records share the value ${describeStoredValue(value)} under the new case folding. Make those values differ, then run ensureAnyApiSchema again`
        })
      }
    }
    throw error
  }
}

const ensurePgTrigger = async (knex, { storedVersions }) => {
  const [installed] = normalizeRows(await knex.raw(`select ${PG_INSTALLED_BODY} as body,
      exists (select 1 from pg_trigger t join pg_class c on c.oid = t.tgrelid
        where c.relname = 'any_records' and t.tgname = 'any_records_unique_keys' and not t.tgisinternal) as attached,
      (select collname from pg_collation where collname in (${PG_FOLD_COLLATIONS.map(() => '?').join(', ')})
        and collencoding in (-1, (select encoding from pg_database where datname = current_database()))
        order by collname <> ? limit 1) as collation`, [...PG_FOLD_COLLATIONS, PG_FOLD_COLLATIONS[0]]))
  const body = pgFunctionBody(installed.collation ?? null)
  if (installed.body === body && installed.attached) return
  // Servers that start together all run this; the definitions are the same.
  await knex.transaction(async (trx) => {
    await trx.raw("select pg_advisory_xact_lock(hashtext('json-rest-api:any_records_unique_keys'))")
    // Read again under the lock: the server that held it may have replaced the function.
    const [{ body: previous }] = normalizeRows(await trx.raw(`select ${PG_INSTALLED_BODY} as body`))
    await trx.raw(`create or replace function any_records_unique_keys() returns trigger language plpgsql as $jra$${body}$jra$`)
    await trx.raw('create or replace trigger any_records_unique_keys before insert or update on any_records for each row execute function any_records_unique_keys()')
    if (storedVersions && previous && !previous.includes(SCHEMA_VERSION_COLUMN)) await clearStoredVersions(trx)
    if (previous && pgCollationOf(previous) !== pgCollationOf(body)) await refoldKeys(trx)
  })
}

const ensureMysqlTriggers = async (knex, columns, { storedVersions }) => {
  const body = mysqlTriggerBody(columns)
  const installed = normalizeRows(await knex.raw(`select trigger_name as name, action_statement as body from information_schema.triggers
    where event_object_schema = database() and event_object_table = 'any_records' and trigger_name like 'any_records_unique_keys_%'`))
  const current = name => installed.find(row => (row.name ?? row.NAME) === name)?.body
  const pending = ['insert', 'update'].filter(event => current(`any_records_unique_keys_${event}`) !== body)
  if (!pending.length) return
  const replacesEarlier = storedVersions && pending.some(event => current(`any_records_unique_keys_${event}`)?.includes(SCHEMA_VERSION_COLUMN) === false)
  // A write between DROP and CREATE would skip its keys, so the table is locked meanwhile.
  const connection = await knex.client.acquireConnection()
  const run = sql => knex.raw(sql).connection(connection)
  try {
    await run('lock tables any_records write')
    try {
      for (const event of pending) {
        await run(`drop trigger if exists any_records_unique_keys_${event}`)
        await run(`create trigger any_records_unique_keys_${event} before ${event} on any_records for each row ${body}`)
      }
    } finally {
      await run('unlock tables')
    }
  } finally {
    await knex.client.releaseConnection(connection)
  }
  if (replacesEarlier) await clearStoredVersions(knex)
}

const ensureSqliteTriggers = async (knex, columns) => {
  const installed = normalizeRows(await knex.raw("select name, sql from sqlite_master where type = 'trigger' and tbl_name = 'any_records'"))
  const pending = ['insert', 'update']
    .flatMap(event => [
      { name: `any_records_unique_keys_${event}`, sql: sqliteTriggerSql(columns, event) },
      { name: `any_records_schema_version_${event}`, sql: sqliteVersionTriggerSql(event) }
    ])
    .filter(({ name, sql }) => installed.find(row => row.name === name)?.sql !== sql)
  if (!pending.length) return
  await knex.transaction(async (trx) => {
    for (const { name, sql } of pending) {
      await trx.raw(`drop trigger if exists ${name}`)
      await trx.raw(sql)
    }
  })
}

/**
 * Installs the triggers that fill the key columns and check the schema version
 * a write names, or replaces them when the slot columns they read changed. PostgreSQL's reads every slot by name, so
 * only MySQL's and SQLite's depend on the layout; PostgreSQL's changes with the
 * collations the server has, and then recomputes the case-insensitive keys.
 * @param {import('knex').Knex} knex
 * @param {Iterable<string>} columns The columns of any_records.
 * @param {{ storedVersions?: boolean }} [options] false when any_records cannot hold a stored
 *   schema version yet (its column was added just now), so no earlier trigger left one.
 */
export const ensureUniqueKeyTriggers = async (knex, columns, { storedVersions = true } = {}) => {
  columns = [...columns]
  const kind = databaseFamily(knex)
  if (kind === 'pg') return ensurePgTrigger(knex, { storedVersions })
  if (kind === 'mysql') return ensureMysqlTriggers(knex, columns, { storedVersions })
  return ensureSqliteTriggers(knex, columns)
}

/**
 * The field and value slot a resource's unique key reads, or undefined.
 * @param {import('knex').Knex | import('knex').Knex.Transaction} db
 * @param {{ tenant: string, resource: string, keyIndex: number }} key
 */
export const readUniqueKeyMapping = (db, { tenant, resource, keyIndex }) =>
  db('any_unique_keys').where({ tenant_id: tenant, resource, key_index: keyIndex }).first('field_name', 'value_slot')

/**
 * The key column a database error says a write broke (1..UNIQUE_KEY_COUNT),
 * found anywhere in the error's cause chain, or null.
 * @param {any} error
 */
export const violatedUniqueKey = (error) => {
  for (const current of causeChain(error)) {
    const text = String(current.message ?? '')
    const match = (current.code === '23505' && /^any_records_unique_key_(\d+)$/.exec(String(current.constraint ?? ''))) ||
      ([1062, 1586].includes(current.errno) && /for key '(?:any_records\.)?any_records_unique_key_(\d+)'/.exec(text)) ||
      (String(current.code ?? '').startsWith('SQLITE_CONSTRAINT') && /any_records\.unique_key_(\d+)/.exec(text))
    if (match) return Number(match[1])
  }
  return null
}

/** A stored value as a refusal quotes it. @param {unknown} value */
export const describeStoredValue = value => typeof value === 'string' ? `'${value}'` : JSON.stringify(value)

/**
 * The smallest value that two live rows of the resource share under a key mapping
 * (`any_unique_keys` row), found with a plain query: the value a key backfill
 * stopped at, for the error that names it.
 * @param {import('knex').Knex | import('knex').Knex.Transaction} db
 * @param {Record<string, any>} mapping
 */
export const findDuplicateValue = async (db, mapping) => {
  const kind = databaseFamily(db)
  const value = mapping.value_slot
  const text = TEXT_SLOT.test(value)
  // MySQL compares strings by collation, which also folds accents: compare bytes, as the key's hash does.
  const exact = sql => kind === 'mysql' ? `cast(${sql} as binary)` : sql
  // Folded as the installed trigger folds, so the query finds what its keys refused.
  const fold = kind === 'pg' && mapping.ignore_case
    ? pgFold(pgCollationOf(normalizeRows(await db.raw(`select ${PG_INSTALLED_BODY} as body`))[0]?.body), '??')
    : 'lower(??)'
  const scope = scopeIndexes.map(index => mapping[`scope_slot_${index}`]).filter(Boolean)
  const query = db('any_records')
    .where({ tenant_id: mapping.tenant_id, resource: mapping.resource })
    .whereNotNull(value)
    .select(db.raw('min(??) as value', [value]))
    .groupByRaw([...scope.map(() => exact('??')), exact(mapping.ignore_case ? fold : '??')].join(', '), [...scope, value])
    .havingRaw('count(*) > 1')
    // Several values can be shared; the smallest is named, the same on every database.
    .orderBy('value')
    .first()
  if (text) query.where(value, '<>', '')
  if (mapping.live_slot) query.whereNull(mapping.live_slot)
  return (await query)?.value ?? null
}
