// Runs the Node test parts on in-memory SQLite: node --test within the machine's test budget, with
// each test's time limit, the whole invocation bounded, every storage mode run even after one fails,
// and the slowest tests printed. scripts/test-config.js says where each part's files are.
//
//   node scripts/run-tests.js [--selection=<name>] [--storage=knex,anyapi] [--list] [files...]
//
// Given files, it runs only those; given none, the selection's files (the whole suite by default).
// --list prints the files a run would take and their count, and runs no test. Other options go to
// node --test as given (--test-name-pattern=PATTERN, say). A run that runs no test fails, and so does
// a given --test-name-pattern that selects none.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SELECTIONS, SQLITE_RUN_TIMEOUT, defaultTestFiles, refuseUnmatchedFiles, storageDependent, testConcurrency, testEnvironment } from './test-config.js'
import { filesWithoutTests, patternsWithoutTests, printSlowest, readReport, reportArguments } from './test-report.js'
import { refuse } from './refuse.js'

const options = {}
const requestedFiles = []
const runnerArguments = []
for (const argument of process.argv.slice(2)) {
  const option = argument.match(/^--(selection|storage)=(.+)$/)
  if (option) options[option[1]] = option[2]
  else if (argument === '--list') options.list = true
  else if (argument.startsWith('-')) runnerArguments.push(argument)
  else requestedFiles.push(argument.split(path.sep).join('/'))
}
const selection = options.selection ? SELECTIONS[options.selection] : {}
if (!selection) refuse(`Unknown selection '${options.selection}': use one of ${Object.keys(SELECTIONS).join(', ')}`)
// No storage given: one run in the storage the environment selects (table storage by default).
const modes = (options.storage?.split(',') ?? selection.storage ?? [undefined])
if (modes.some(mode => mode !== undefined && !['knex', 'anyapi'].includes(mode))) refuse(`--storage takes knex, anyapi or knex,anyapi (got '${options.storage}')`)

const suite = await defaultTestFiles()
const selected = mode => {
  if (requestedFiles.length) return requestedFiles
  const files = selection.files ?? suite
  if (typeof files === 'function') return files(suite)
  return Array.isArray(files) ? files : files[mode]
}
// A given file or pattern that matches no file fails, naming it, and so does a selection that names a file
// no longer on disk, so a renamed or deleted file cannot drop out of a run unseen.
refuseUnmatchedFiles(requestedFiles)
const missing = [...new Set(modes.flatMap(mode => selected(mode)))].filter(file => !requestedFiles.length && !existsSync(file))
if (missing.length) {
  console.error(`Selection ${options.selection} names files that do not exist: ${missing.join(', ')}`)
  process.exit(1)
}
// After the first storage mode, a run repeats only the files whose work depends on the mode.
const plan = modes.map((mode, index) => ({ mode, files: index === 0 ? selected(mode) : selected(mode).filter(storageDependent) }))

// The listing is written whole before the exit, which would otherwise cut a pipe's unread output.
if (options.list) {
  const files = [...new Set(plan.flatMap(run => run.files))]
  await new Promise(resolve => process.stdout.write(`${[...files, `Total: ${files.length} file(s)`].join('\n')}\n`, resolve))
  process.exit(0)
}
const concurrency = testConcurrency()

let child
// node --test runs each file in a process of its own: a stop signals the whole group.
const stop = signal => {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
  }
}
const interrupt = signal => {
  process.exitCode = 1
  stop(signal)
}
process.once('SIGINT', () => interrupt('SIGINT'))
process.once('SIGTERM', () => interrupt('SIGTERM'))

function runNode (args, env) {
  return new Promise(resolve => {
    child = spawn(process.execPath, args, { env, stdio: 'inherit', detached: process.platform !== 'win32' })
    const timer = setTimeout(() => {
      console.error(`The run exceeded ${SQLITE_RUN_TIMEOUT} ms and was stopped`)
      stop('SIGKILL')
    }, SQLITE_RUN_TIMEOUT)
    child.once('error', error => { clearTimeout(timer); resolve({ error }) })
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }) })
  })
}

const failures = []
const everyTest = []
const directory = await mkdtemp(path.join(tmpdir(), 'jra-test-report-'))
try {
  for (const [index, { mode, files }] of plan.entries()) {
    const part = `${mode ?? process.env.JSON_REST_API_STORAGE ?? 'knex'} storage`
    if (!files.length) {
      console.log(`Skipping ${part}: no given file depends on the storage mode`)
      continue
    }
    if (plan.length > 1) console.log(`Running ${part}`)
    const report = path.join(directory, `${index}.json`)
    const env = testEnvironment(mode ? { JSON_REST_API_STORAGE: mode } : {})
    const result = await runNode([
      ...(selection.import ? [`--import=${selection.import}`] : []),
      '--test',
      ...reportArguments(report),
      ...(selection.namePatterns ?? []).map(pattern => `--test-name-pattern=${pattern}`),
      `--test-concurrency=${concurrency}`,
      ...runnerArguments,
      ...files
    ], env)
    if (process.exitCode) break
    const tests = await readReport(report)
    everyTest.push(...tests)
    printSlowest(tests, plan.length > 1 ? part : '')
    const problems = []
    if (result.error) problems.push(result.error.message)
    else if (result.code !== 0) problems.push(`node --test exited ${result.code ?? result.signal}`)
    // A name-pattern selection fails for each file that ran none of its tests.
    if (selection.namePatterns && !runnerArguments.length) {
      for (const file of filesWithoutTests(tests, files)) problems.push(`${file} ran no test matching the selection's name patterns`)
    }
    if (problems.length) failures.push(`${part}: ${problems.join('; ')}`)
  }
} finally { await rm(directory, { recursive: true, force: true }) }

// Run whole, a name-pattern selection fails for each pattern that selected no test in any storage mode,
// and a given --test-name-pattern does whatever the files.
const givenPatterns = runnerArguments.flatMap(argument => argument.match(/^--test-name-pattern=(.+)$/)?.[1] ?? [])
const checkedPatterns = [...(selection.namePatterns && !requestedFiles.length && !runnerArguments.length ? selection.namePatterns : []), ...givenPatterns]
if (!process.exitCode) {
  for (const pattern of patternsWithoutTests(everyTest, checkedPatterns)) failures.push(`name pattern "${pattern}" selected no test`)
  // A run that ran no test proves nothing: its files define none, or every one was skipped or left out.
  if (!failures.length && !everyTest.some(test => !test.wrapper && test.outcome !== 'skip')) failures.push('the run ran no test')
}
if (failures.length) {
  console.error(`\nFailed (${options.selection ?? 'tests'}):`)
  for (const failure of failures) console.error(`  ${failure}`)
  process.exitCode = 1
}
