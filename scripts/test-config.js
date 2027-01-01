// Where the Node test parts' files are, their time limits and their concurrency, read by
// scripts/run-tests.js and scripts/test-databases.js. Package scripts name no test files.
import { globSync, readFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { availableParallelism } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { refuse } from './refuse.js'

// Each test's limit, about three times the slowest ordinary test measured: 10.2 s on a loaded
// 2-CPU test machine (review pass, 2026-12-24). A test that needs longer carries a written exception,
// its own `{ timeout }` with its measured time and the reason; `git grep -n "Time-limit exception"` lists them.
export const TEST_TIMEOUT = 30000
// node --test bounds no file, so each invocation is bounded, about four times its slowest measured
// whole run: 135 s for the SQLite suite in one storage mode, 205 s for a native server's (MariaDB, AnyAPI).
export const SQLITE_RUN_TIMEOUT = 600000
export const DATABASE_RUN_TIMEOUT = 900000

// Files run side by side within the machine's test budget: V64_TEST_CONCURRENCY where the host sets it,
// otherwise half the CPUs (the other half serves database servers and the runner), at least one.
export function testConcurrency () {
  const budget = process.env.V64_TEST_CONCURRENCY
  if (budget === undefined || budget === '') return Math.max(1, Math.floor(availableParallelism() / 2))
  const value = Number(budget)
  if (!Number.isInteger(value) || value < 1) refuse(`V64_TEST_CONCURRENCY must be a positive integer (got '${budget}'); unset it to run half the CPUs' worth of files side by side`)
  return value
}

// Test processes get a test-only environment: what Node, npm, the database client libraries and the
// project's own JSON_REST_API_* and generated-case FC_* settings need, never the shell's other variables (keys, database URLs).
// A Vibe64 host's npm runs only for a declared runtime, so its declaration and runtime folder pass too.
const PASSED = /^(PATH|HOME|USER|LOGNAME|TMPDIR|TMP|TEMP|TZ|LANG|LANGUAGE|LC_[A-Z]+|TERM|NO_COLOR|FORCE_COLOR|CI|NODE_OPTIONS|NODE_EXTRA_CA_CERTS|LD_LIBRARY_PATH|SystemRoot|SYSTEMROOT|ComSpec|COMSPEC|PATHEXT|WINDIR|JSON_REST_API_\w+|FC_\w+|V64_TEST_CONCURRENCY|VIBE64_DECLARED_RUNTIMES|VIBE64_RUNTIME_PACK_ROOT)$/
export function testEnvironment (variables = {}) {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => PASSED.test(name))), ...variables }
}

// The whole default suite: every tests/*.test.js, and the disposable-database check, which runs on SQLite too.
export async function defaultTestFiles () {
  const names = (await readdir('tests')).filter(name => name.endsWith('.test.js')).sort()
  return [...names.map(name => `tests/${name}`), 'tests/integration/database-environment.test.js']
}

// Ends the run, naming them, when given files or patterns match no file. node --test drops a missing path
// when another given one exists, and runs nothing for a pattern that matches none, so both runners refuse them first.
export function refuseUnmatchedFiles (files) {
  const unmatched = files.filter(file => !globSync(file).length)
  if (!unmatched.length) return
  refuse(`Given files that match no file: ${unmatched.join(', ')}`)
}

// Files whose tests do the same work in either storage mode although they load storage-aware helpers,
// each with the reason. The AnyAPI part leaves them out, since the default part has run them already.
// A file that later reads the mode anywhere comes off this list.
const anyapiFactory = 'every API comes from a factory that installs AnyAPI storage itself, and every cleanTables passes its storage'
export const FIXED_STORAGE = new Map([
  ['tests/database-runner.test.js', 'its children are runner invocations, which set JSON_REST_API_STORAGE themselves'],
  ['tests/test-runners.test.js', 'its children are listings, or runs given their storage'],
  ['tests/anyapi-concurrent-link-attach.test.js', "its fixture passes storage: 'anyapi'"],
  ['tests/anyapi-declaration-refusals.test.js', 'each API passes its storage'],
  ['tests/anyapi-descriptor-failures.test.js', "both fixtures pass storage: 'anyapi'"],
  ['tests/anyapi-descriptor-transactions.test.js', "its fixture passes storage: 'anyapi'"],
  ['tests/anyapi-field-evolution.test.js', anyapiFactory],
  ['tests/anyapi-field-migration.test.js', anyapiFactory],
  ['tests/anyapi-field-slot-move.test.js', anyapiFactory],
  ['tests/anyapi-indexed-change.test.js', anyapiFactory],
  ['tests/anyapi-indexed-slots.test.js', anyapiFactory],
  ['tests/anyapi-registry-connections.test.js', "its fixture passes storage: 'anyapi'"],
  ['tests/anyapi-registry-failures.test.js', "its fixture passes storage: 'anyapi' and cleanTables storage: 'knex'"],
  ['tests/anyapi-schema-sync.test.js', anyapiFactory],
  ['tests/anyapi-slot-capacity.test.js', "its fixture passes storage: 'anyapi' and cleanTables storage: 'knex'"],
  ['tests/anyapi-temporal-migration.test.js', anyapiFactory],
  ['tests/anyapi-unique-concurrency.test.js', anyapiFactory],
  ['tests/anyapi-unique-declaration.test.js', 'each API passes its storage, and the other cases call the registry directly'],
  ['tests/anyapi-unique-errors.test.js', anyapiFactory],
  ['tests/anyapi-unique-migration.test.js', anyapiFactory],
  ['tests/anyapi-unique-slots.test.js', anyapiFactory],
  ['tests/anyapi-unique-trigger.test.js', 'it runs raw schema and SQL work through no fixture'],
  ['tests/custom-id-mysql-returning-fallback.test.js', "its fixture passes storage: 'knex'"],
  ['tests/full-jsonapi-belongsto-linkage.test.js', 'its factory installs RestApiKnexPlugin itself and it cleans up with raw deletes'],
  ['tests/fastify-plugin.test.js', 'its API installs no storage plugin'],
  ['tests/conformance-canonical-link-deletes.test.js', "every fixture passes storage: 'anyapi'"],
  ['tests/conformance-pivot-reads.test.js', "every fixture passes storage: 'knex'"],
  ['tests/storage-mapping.test.js', "its factories install RestApiKnexPlugin or pass storage: 'knex', and it reads the stored rows"],
  ['tests/virtual-fields.test.js', "its factory passes storage: 'knex', and it reads the stored rows"]
])

// Every literal specifier of a static import, an export ... from, a bare import or a dynamic import (a
// template literal with no substitution counts as literal); COMPUTED finds a dynamic import of anything else.
const IMPORT = /(?:import|export)\s[^'"`]*?from\s*(['"])([^'"]+)\1|import\s*\(\s*(['"`])([^'"`$]+)\3\s*\)|import\s+(['"])([^'"]+)\5/g
const COMPUTED = /import\s*\(\s*(?!(['"`])[^'"`$]+\1\s*\))([^)\n]*\)?)/g
const SPAWNS = /\bnode:child_process\b|['"]child_process['"]/
const imports = new Map()
const directReaders = new Set()
const unfollowed = new Map()

// The file a specifier names, or null for Node's own modules and installed packages, which read no
// project setting. Bare and #-specifiers resolve as from this package, the one every test file is in.
function target (specifier, from) {
  if (/^\.{0,2}\//.test(specifier)) return path.resolve(path.dirname(from), specifier)
  if (specifier.startsWith('file:')) return fileURLToPath(specifier)
  if (specifier.startsWith('node:') || isBuiltin(specifier)) return null
  const resolved = import.meta.resolve(specifier)
  if (!resolved.startsWith('file:')) return null
  const file = fileURLToPath(resolved)
  return file.includes(`${path.sep}node_modules${path.sep}`) ? null : file
}

function load (absolute) {
  if (imports.has(absolute)) return
  let source = ''
  try { source = readFileSync(absolute, 'utf8') } catch {}
  const targets = []
  imports.set(absolute, targets)
  if (source.includes('JSON_REST_API_STORAGE') || SPAWNS.test(source)) directReaders.add(absolute)
  const cannot = [...source.matchAll(COMPUTED)].map(match => `import(${match[2].replace(/\)$/, '')})`)
  for (const match of source.matchAll(IMPORT)) {
    const specifier = match[2] || match[4] || match[6]
    let file
    try { file = target(specifier, absolute) } catch { cannot.push(`'${specifier}'`); continue }
    if (!file) continue
    targets.push(file)
    load(file)
  }
  if (cannot.length) unfollowed.set(absolute, cannot)
}

// Whether a module reads the storage mode: it names JSON_REST_API_STORAGE, starts a child process
// (which inherits it), or imports, directly or through others, a module that does. When none does and a
// module on the way imports something detection cannot follow, the run is refused rather than guessed.
function readsStorageMode (file) {
  const absolute = path.resolve(file)
  load(absolute)
  const seen = new Set([absolute])
  const pending = [absolute]
  while (pending.length) {
    const module = pending.pop()
    if (directReaders.has(module)) return true
    for (const target of imports.get(module) ?? []) {
      if (!seen.has(target)) {
        seen.add(target)
        pending.push(target)
      }
    }
  }
  const blind = [...seen].find(module => unfollowed.has(module))
  if (blind) {
    refuse(`Storage-mode detection cannot follow ${unfollowed.get(blind).join(', ')} in ${path.relative(process.cwd(), blind)}: import a literal path, or list ${file} in FIXED_STORAGE (scripts/test-config.js) with the reason its work does not depend on the storage mode`)
  }
  return false
}

export const storageDependent = file => !FIXED_STORAGE.has(file) && readsStorageMode(file)

const CONNECTOR_FILES = [
  'tests/http-connectors-parity.test.js', 'tests/conformance-bulk-authorization.test.js', 'tests/conformance-related-permissions.test.js',
  'tests/fastify-plugin.test.js', 'tests/connectors-query-parser.test.js', 'tests/multipart-detectors.test.js',
  'tests/multipart-uploads.test.js', 'tests/file-handling.test.js', 'tests/cors.test.js', 'tests/cors-transport.test.js',
  'tests/socketio.test.js', 'tests/socketio-contract.test.js', 'tests/socketio-match-costs.test.js',
  'tests/conformance-socketio-authorization.test.js', 'tests/conformance-include-permissions.test.js', 'tests/conformance-search-authorization.test.js',
  'tests/conformance-reference-sorting.test.js', 'tests/conformance-include-limits.test.js', 'tests/anyapi-descriptor-failures.test.js',
  'tests/conformance-field-callback-failures.test.js', 'tests/conformance-relationship-metadata.test.js',
  'tests/conformance-schema-enrichment.test.js', 'tests/http-connector-diagnostics.test.js', 'tests/conformance-http-validators.test.js',
  'tests/http-validator-client-example.test.js', 'tests/http-validators.test.js', 'tests/http-response-replacement.test.js',
  'tests/conformance-versioned-bulk.test.js', 'tests/conformance-route-transactions.test.js',
  'tests/conformance-empty-includes.test.js', 'tests/conformance-response-metadata.test.js', 'tests/http-early-diagnostics.test.js',
  'tests/structured-query-transport.test.js', 'tests/security-hook-results.test.js'
]
const BOTH = ['knex', 'anyapi']

// Named selections: `node scripts/run-tests.js --selection=<name>` runs one with no files given, and only
// the given files when there are some. `storage` lists the modes it runs in turn; `files` is a list, a
// function of the default suite's files, or one list per mode.
export const SELECTIONS = {
  // The default suite with AnyAPI storage, less the files whose work does not depend on the storage mode.
  anyapi: { storage: ['anyapi'], files: files => files.filter(storageDependent) },
  conformance: { storage: BOTH, files: files => files.filter(file => file.startsWith('tests/conformance-')) },
  multipart: { storage: BOTH, files: ['tests/multipart-detectors.test.js', 'tests/multipart-uploads.test.js', 'tests/file-handling.test.js'] },
  connectors: { storage: BOTH, files: CONNECTOR_FILES },
  // The connector suites on Express 4, picked by the titles of their Express cases. A pattern that selects
  // no test fails the run, and so does a file that runs none, so a renamed title cannot drop out unseen.
  express4: {
    storage: BOTH,
    import: './tests/helpers/select-express4.js',
    namePatterns: [
      'HTTP serialized validators express', 'Conditional HTTP client example express', 'HTTP bulk version conditions express',
      'HTTP diagnostic route metadata express', 'Real express', 'Real Socket.IO', 'Bulk HTTP authorization through express',
      'Related HTTP authorization through express', 'Include HTTP authorization through express',
      'Search HTTP authorization through express', 'Reference sort HTTP authorization through express',
      'Include limit HTTP through express', 'Schema enrichment HTTP express', 'Early HTTP diagnostics express',
      'Structured JSON HTTP express', 'returning false refuses the request express'
    ],
    files: [
      'tests/conformance-bulk-authorization.test.js', 'tests/conformance-related-permissions.test.js', 'tests/http-connectors-parity.test.js',
      'tests/multipart-uploads.test.js', 'tests/cors-transport.test.js', 'tests/socketio-contract.test.js',
      'tests/conformance-socketio-authorization.test.js', 'tests/conformance-include-permissions.test.js',
      'tests/conformance-search-authorization.test.js', 'tests/conformance-reference-sorting.test.js',
      'tests/conformance-include-limits.test.js', 'tests/anyapi-descriptor-failures.test.js',
      'tests/conformance-field-callback-failures.test.js', 'tests/conformance-relationship-metadata.test.js',
      'tests/conformance-schema-enrichment.test.js', 'tests/http-connector-diagnostics.test.js', 'tests/conformance-versioned-bulk.test.js',
      'tests/conformance-http-validators.test.js', 'tests/http-validator-client-example.test.js',
      'tests/conformance-empty-includes.test.js', 'tests/conformance-response-metadata.test.js', 'tests/http-early-diagnostics.test.js',
      'tests/structured-query-transport.test.js', 'tests/security-hook-results.test.js'
    ]
  },
  'id-contracts': {
    storage: BOTH,
    files: {
      // logical-id-write-validation installs RestApiKnexPlugin itself: table storage only.
      knex: ['tests/conformance-ids.test.js', 'tests/id-normalization.test.js', 'tests/logical-id-write-validation.test.js', 'tests/custom-idproperty-relationships.test.js'],
      // anyapi-custom-idproperty runs only under AnyAPI storage (its suite is skipped otherwise).
      anyapi: ['tests/conformance-ids.test.js', 'tests/id-normalization.test.js', 'tests/custom-idproperty-relationships.test.js', 'tests/anyapi-custom-idproperty.test.js']
    }
  },
  temporal: {
    storage: BOTH,
    files: {
      // storage-mapping installs RestApiKnexPlugin itself: table storage only.
      knex: ['tests/conformance-temporal.test.js', 'tests/temporal-boundaries.test.js', 'tests/storage-mapping.test.js', 'tests/field-getters.test.js', 'tests/field-setters.test.js', 'tests/computed-fields.test.js'],
      anyapi: ['tests/conformance-temporal.test.js', 'tests/temporal-boundaries.test.js', 'tests/field-getters.test.js', 'tests/field-setters.test.js', 'tests/computed-fields.test.js']
    }
  },
  socketio: {
    storage: BOTH,
    files: ['tests/socketio.test.js', 'tests/socketio-contract.test.js', 'tests/socketio-match-costs.test.js', 'tests/conformance-socketio-authorization.test.js']
  },
  queries: {
    storage: BOTH,
    files: [
      'tests/conformance-queries.test.js', 'tests/conformance-related.test.js', 'tests/queries.test.js', 'tests/projected-fields.test.js',
      'tests/nested-includes.test.js', 'tests/include-traversal.test.js', 'tests/searchschema-merge.test.js',
      'tests/conformance-search-authorization.test.js', 'tests/conformance-reference-sorting.test.js', 'tests/conformance-include-limits.test.js'
    ]
  },
  authorization: {
    storage: BOTH,
    files: [
      'tests/conformance-authorization.test.js', 'tests/conformance-bulk-authorization.test.js', 'tests/conformance-related-permissions.test.js',
      'tests/conformance-transaction-context.test.js', 'tests/bulk-operations.test.js', 'tests/row-policy.test.js', 'tests/autofilter.test.js',
      'tests/conformance-socketio-authorization.test.js', 'tests/conformance-include-permissions.test.js',
      'tests/conformance-search-authorization.test.js', 'tests/conformance-reference-sorting.test.js', 'tests/conformance-include-limits.test.js'
    ]
  }
}
