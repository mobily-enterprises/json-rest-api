// Unique fields of AnyAPI resources. Every resource shares any_records, so a
// field declared unique takes one of a fixed number of key columns, each with
// a unique index on (tenant_id, resource, unique_key_N). A trigger fills the
// key columns from the row and the resource's mapping in any_unique_keys, so a
// writer whose cached definition predates the mapping writes the keys anyway.
// The same trigger refuses a write to a slot a field moved out of (listed in
// any_moved_slots), so a writer whose definition predates the move cannot put
// a value where no reader looks.

import { normalizeRows } from '../dbIntrospection.js'
import { databaseFamily } from '../querying-writing/database-capabilities.js'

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

/**
 * The slots fields moved out of: each keeps the values it held at the move,
 * for readers whose definition predates it, and refuses writes until a field
 * takes it again.
 * @param {import('knex').Knex.CreateTableBuilder} table
 */
export const defineMovedSlotTable = (table) => {
  table.increments('id').primary()
  table.string('tenant_id').notNullable()
  table.string('resource').notNullable()
  table.string('slot', 64).notNullable()
  table.string('field_name').notNullable()
  table.unique(['tenant_id', 'resource', 'slot'], 'any_moved_slots_resource_slot_unique')
}

// The text the trigger's refusal starts with, which the storage plugin recognises.
export const MOVED_SLOT_MESSAGE = 'AnyAPI slot moved'

// PostgreSQL reads any slot by name from the row as JSON, so its function
// never changes with the layout.
const PG_FUNCTION_BODY = `
DECLARE
  m record;
  doc jsonb;
  v text;
  s text;
  part text;
BEGIN
  PERFORM 1 FROM any_resource_configs WHERE tenant_id = NEW.tenant_id AND resource = NEW.resource FOR KEY SHARE;
  FOR m IN SELECT slot, field_name FROM any_moved_slots WHERE tenant_id = NEW.tenant_id AND resource = NEW.resource LOOP
    doc := coalesce(doc, to_jsonb(NEW));
    IF (TG_OP = 'INSERT' AND doc ->> m.slot IS NOT NULL) OR (TG_OP = 'UPDATE' AND (doc -> m.slot) IS DISTINCT FROM (to_jsonb(OLD) -> m.slot)) THEN
      RAISE EXCEPTION '${MOVED_SLOT_MESSAGE}: %.% moved to another slot; reload the resource''s definition', NEW.resource, m.field_name USING ERRCODE = '55000';
    END IF;
  END LOOP;
${keyIndexes.map(index => `  NEW.unique_key_${index} := NULL;`).join('\n')}
  FOR m IN SELECT * FROM any_unique_keys WHERE tenant_id = NEW.tenant_id AND resource = NEW.resource LOOP
    doc := coalesce(doc, to_jsonb(NEW));
    v := nullif(doc ->> m.value_slot, '');
    IF v IS NOT NULL AND m.live_slot IS NOT NULL AND doc ->> m.live_slot IS NOT NULL THEN v := NULL; END IF;
    IF v IS NOT NULL THEN
      IF m.ignore_case THEN v := lower(v); END IF;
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

// A slot of the new (or old) row, by the name a variable holds, as text.
const slotText = (columns, name, cast, row = 'NEW') => `CASE ${name}${readableSlots(columns)
  .map(column => ` WHEN '${column}' THEN ${TEXT_SLOT.test(column) ? `${row}.${column}` : cast(`${row}.${column}`)}`).join('')} END`

// A write that sets (insert) or changes (update) the slot named by `name`.
const writesSlot = (columns, name, cast, event, same) => event === 'insert'
  ? `(${slotText(columns, name, cast)}) IS NOT NULL`
  : `NOT (${same(slotText(columns, name, cast), slotText(columns, name, cast, 'OLD'))})`

const mysqlTriggerBody = (columns, event) => {
  const text = name => slotText(columns, name, value => `CAST(${value} AS CHAR)`)
  const moved = writesSlot(columns, 'ms.slot', value => `CAST(${value} AS CHAR)`, event, (a, b) => `(${a}) <=> (${b})`)
  return `BEGIN
  DECLARE done INT DEFAULT 0;
  DECLARE locked INT;
  DECLARE k INT;
  DECLARE ic TINYINT;
  DECLARE vs, ls, s1, s2, s3 VARCHAR(64);
  DECLARE v, s, part LONGTEXT;
  DECLARE mf VARCHAR(255);
  DECLARE c CURSOR FOR SELECT key_index, value_slot, ignore_case, scope_slot_1, scope_slot_2, scope_slot_3, live_slot
    FROM any_unique_keys WHERE tenant_id = NEW.tenant_id AND resource = NEW.resource LOCK IN SHARE MODE;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET done = 1;
  SELECT COUNT(*) INTO locked FROM any_resource_configs WHERE tenant_id = NEW.tenant_id AND resource = NEW.resource LOCK IN SHARE MODE;
  SET mf = (SELECT ms.field_name FROM any_moved_slots ms WHERE ms.tenant_id = NEW.tenant_id AND ms.resource = NEW.resource AND ${moved} LIMIT 1);
  IF mf IS NOT NULL THEN
    SET mf = CONCAT('${MOVED_SLOT_MESSAGE}: ', NEW.resource, '.', mf, ' moved to another slot; reload the resource''s definition');
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = mf;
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

// SQLite refuses the write before it happens, in a trigger of its own.
const sqliteMovedSlotSql = (columns, event) => `CREATE TRIGGER any_records_moved_slots_${event} BEFORE ${event.toUpperCase()} ON any_records FOR EACH ROW
WHEN EXISTS (SELECT 1 FROM any_moved_slots WHERE tenant_id = NEW.tenant_id AND resource = NEW.resource)
BEGIN
  SELECT RAISE(ABORT, '${MOVED_SLOT_MESSAGE}: a field of this resource moved to another slot; reload the resource''s definition')
  FROM any_moved_slots ms WHERE ms.tenant_id = NEW.tenant_id AND ms.resource = NEW.resource
    AND ${writesSlot(columns, 'ms.slot', value => `CAST(${value} AS TEXT)`, event, (a, b) => `(${a}) IS (${b})`)};
END`

const ensurePgTrigger = async (knex) => {
  const [installed] = normalizeRows(await knex.raw(`select p.prosrc as body,
      exists (select 1 from pg_trigger t join pg_class c on c.oid = t.tgrelid
        where c.relname = 'any_records' and t.tgname = 'any_records_unique_keys' and not t.tgisinternal) as attached
    from pg_proc p where p.proname = 'any_records_unique_keys'`))
  if (installed?.body === PG_FUNCTION_BODY && installed.attached) return
  // Servers that start together all run this; the definitions are the same.
  await knex.transaction(async (trx) => {
    await trx.raw("select pg_advisory_xact_lock(hashtext('json-rest-api:any_records_unique_keys'))")
    await trx.raw(`create or replace function any_records_unique_keys() returns trigger language plpgsql as $jra$${PG_FUNCTION_BODY}$jra$`)
    await trx.raw('create or replace trigger any_records_unique_keys before insert or update on any_records for each row execute function any_records_unique_keys()')
  })
}

const ensureMysqlTriggers = async (knex, columns) => {
  const body = event => mysqlTriggerBody(columns, event)
  const installed = normalizeRows(await knex.raw(`select trigger_name as name, action_statement as body from information_schema.triggers
    where event_object_schema = database() and event_object_table = 'any_records' and trigger_name like 'any_records_unique_keys_%'`))
  const current = name => installed.find(row => (row.name ?? row.NAME) === name)?.body
  const pending = ['insert', 'update'].filter(event => current(`any_records_unique_keys_${event}`) !== body(event))
  if (!pending.length) return
  // A write between DROP and CREATE would skip its keys, so the table is locked meanwhile.
  const connection = await knex.client.acquireConnection()
  const run = sql => knex.raw(sql).connection(connection)
  try {
    await run('lock tables any_records write')
    try {
      for (const event of pending) {
        await run(`drop trigger if exists any_records_unique_keys_${event}`)
        await run(`create trigger any_records_unique_keys_${event} before ${event} on any_records for each row ${body(event)}`)
      }
    } finally {
      await run('unlock tables')
    }
  } finally {
    await knex.client.releaseConnection(connection)
  }
}

const ensureSqliteTriggers = async (knex, columns) => {
  const installed = normalizeRows(await knex.raw("select name, sql from sqlite_master where type = 'trigger' and tbl_name = 'any_records'"))
  const pending = ['insert', 'update']
    .flatMap(event => [
      { name: `any_records_unique_keys_${event}`, sql: sqliteTriggerSql(columns, event) },
      { name: `any_records_moved_slots_${event}`, sql: sqliteMovedSlotSql(columns, event) }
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
 * Installs the triggers that fill the key columns, or replaces them when the
 * slot columns they read changed. PostgreSQL's reads every slot by name, so
 * only MySQL's and SQLite's depend on the layout.
 * @param {import('knex').Knex} knex
 * @param {Iterable<string>} columns The columns of any_records.
 */
export const ensureUniqueKeyTriggers = async (knex, columns) => {
  columns = [...columns]
  const kind = databaseFamily(knex)
  if (kind === 'pg') return ensurePgTrigger(knex)
  if (kind === 'mysql') return ensureMysqlTriggers(knex, columns)
  return ensureSqliteTriggers(knex, columns)
}

/**
 * The key column a database error says a write broke (1..UNIQUE_KEY_COUNT),
 * found anywhere in the error's cause chain, or null.
 * @param {any} error
 */
export const violatedUniqueKey = (error) => {
  for (let current = error, depth = 0; current && depth < 10; current = current.cause, depth++) {
    const text = String(current.message ?? '')
    const match = (current.code === '23505' && /^any_records_unique_key_(\d+)$/.exec(String(current.constraint ?? ''))) ||
      ([1062, 1586].includes(current.errno) && /for key '(?:any_records\.)?any_records_unique_key_(\d+)'/.exec(text)) ||
      (String(current.code ?? '').startsWith('SQLITE_CONSTRAINT') && /any_records\.unique_key_(\d+)/.exec(text))
    if (match) return Number(match[1])
  }
  return null
}

/**
 * One value that two live rows of the resource share under a key mapping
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
  const scope = scopeIndexes.map(index => mapping[`scope_slot_${index}`]).filter(Boolean)
  const query = db('any_records')
    .where({ tenant_id: mapping.tenant_id, resource: mapping.resource })
    .whereNotNull(value)
    .select(db.raw('min(??) as value', [value]))
    .groupByRaw([...scope.map(() => exact('??')), exact(mapping.ignore_case ? 'lower(??)' : '??')].join(', '), [...scope, value])
    .havingRaw('count(*) > 1')
    .first()
  if (text) query.where(value, '<>', '')
  if (mapping.live_slot) query.whereNull(mapping.live_slot)
  return (await query)?.value ?? null
}

/**
 * Whether an error, anywhere in its cause chain, is the trigger refusing a
 * write to a slot a field moved out of.
 * @param {any} error
 */
export const isMovedSlotRefusal = (error) => {
  for (let current = error, depth = 0; current && depth < 10; current = current.cause, depth++) {
    if (String(current.message ?? '').includes(MOVED_SLOT_MESSAGE)) return true
  }
  return false
}
