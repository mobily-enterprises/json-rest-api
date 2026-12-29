// @ts-check

// Found once per compiled map: a row's conversion reads these, never the whole schema. A
// recompiled resource publishes new maps, so its facts are found again.
/** @type {WeakMap<object, ReadonlyArray<[string, any]>>} */
const belongsToByStructure = new WeakMap()
/** @type {WeakMap<object, Map<string, { fieldName: string, belongsTo: string }>>} */
const belongsToByAliasOfStructure = new WeakMap()
/** @type {WeakMap<object, ReadonlyArray<[string, any]>>} */
const entriesByRelationships = new WeakMap()
/** @type {WeakMap<object, ReadonlyArray<[string, any]>>} */
const polymorphicByRelationships = new WeakMap()
/** @type {WeakMap<object, ReadonlyMap<string, string>>} */
const polymorphicFieldsByRelationships = new WeakMap()
/** @type {ReadonlyArray<never>} */
const NONE = Object.freeze([])
/** @type {ReadonlyMap<string, string>} */
const NO_FIELDS = new Map()

/**
 * The fields of a compiled field map that declare belongsTo, in declaration order.
 * @template {{ belongsTo?: unknown }} Definition
 * @param {Record<string, Definition> | null | undefined} schemaStructure
 * @returns {ReadonlyArray<[string, Definition & { belongsTo: NonNullable<Definition['belongsTo']> }]>}
 */
export function belongsToFields (schemaStructure) {
  if (!schemaStructure) return NONE
  let fields = belongsToByStructure.get(schemaStructure)
  if (!fields) {
    fields = Object.freeze(Object.entries(schemaStructure).filter(([, definition]) => definition.belongsTo))
    belongsToByStructure.set(schemaStructure, fields)
  }
  return fields
}

/**
 * Each belongsTo field of a compiled field map by its `as` name, the first declared for a name.
 * @param {Record<string, any>} schemaStructure
 * @returns {ReadonlyMap<string, { fieldName: string, belongsTo: string }>}
 */
export function belongsToFieldsByAlias (schemaStructure) {
  let fields = belongsToByAliasOfStructure.get(schemaStructure)
  if (!fields) {
    fields = new Map()
    for (const [fieldName, definition] of belongsToFields(schemaStructure)) {
      if (!fields.has(definition.as)) fields.set(definition.as, { fieldName, belongsTo: definition.belongsTo })
    }
    belongsToByAliasOfStructure.set(schemaStructure, fields)
  }
  return fields
}

/**
 * The entries of a compiled relationship map, in declaration order.
 * @param {Record<string, any> | null | undefined} relationships
 * @returns {ReadonlyArray<[string, any]>}
 */
export function relationshipEntries (relationships) {
  if (!relationships) return NONE
  let entries = entriesByRelationships.get(relationships)
  if (!entries) {
    entries = Object.freeze(Object.entries(relationships))
    entriesByRelationships.set(relationships, entries)
  }
  return entries
}

/**
 * The relationships of a compiled relationship map that declare belongsToPolymorphic, in declaration order.
 * @param {Record<string, any> | null | undefined} relationships
 * @returns {ReadonlyArray<[string, any]>}
 */
export function polymorphicRelationships (relationships) {
  if (!relationships) return NONE
  let found = polymorphicByRelationships.get(relationships)
  if (!found) {
    found = Object.freeze(relationshipEntries(relationships).filter(([, definition]) => definition.belongsToPolymorphic))
    polymorphicByRelationships.set(relationships, found)
  }
  return found
}

/**
 * The type and id fields behind each polymorphic belongs-to of a compiled relationship map, each to its relationship's name.
 * @param {Record<string, any> | null | undefined} relationships
 * @returns {ReadonlyMap<string, string>}
 */
export function polymorphicLinkFields (relationships) {
  if (!relationships) return NO_FIELDS
  let fields = polymorphicFieldsByRelationships.get(relationships)
  if (!fields) {
    fields = new Map(polymorphicRelationships(relationships).flatMap(([name, { belongsToPolymorphic: { typeField, idField } }]) => [[typeField, name], [idField, name]]))
    polymorphicFieldsByRelationships.set(relationships, fields)
  }
  return fields
}

/** @type {WeakMap<object, Map<string, [string, any]>>} */
const fieldsByAlias = new WeakMap()

/**
 * The field of a compiled field map that stores the relationship `alias` (its `as`), the first declared for it.
 * @param {Record<string, any>} schemaStructure
 * @param {string} alias
 * @returns {[string, any] | undefined}
 */
export function fieldOfAlias (schemaStructure, alias) {
  let index = fieldsByAlias.get(schemaStructure)
  if (!index) {
    index = new Map()
    for (const entry of Object.entries(schemaStructure)) {
      if (entry[1].as !== undefined && !index.has(entry[1].as)) index.set(entry[1].as, entry)
    }
    fieldsByAlias.set(schemaStructure, index)
  }
  return index.get(alias)
}
