import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import timings from '../scripts/test-timings-reporter.js'
import { filesWithoutTests, patternsWithoutTests } from '../scripts/test-report.js'
import { existsSync } from 'node:fs'
import { FIXED_STORAGE, SELECTIONS, TEST_TIMEOUT, defaultTestFiles } from '../scripts/test-config.js'
import ts from 'typescript'
import { negativeContractProblems } from '../scripts/type-contracts.js'

const run = promisify(execFile)
const failure = promise => promise.then(() => assert.fail('the command must fail'), error => error)
const listed = stdout => stdout.trim().split('\n')

async function report (events) {
  let output = ''
  for await (const chunk of timings((async function * () { yield * events })())) output += chunk
  return JSON.parse(output).tests
}
const event = (type, name, nesting, extra = {}) => ({ type, data: { name, nesting, file: '/repo/tests/a.test.js', details: { duration_ms: 5, type: 'test' }, ...extra } })

describe('Test timings reporter', () => {
  it('records each test with the titles of its suites, its outcome and its time', async () => {
    const tests = await report([
      event('test:pass', 'inner', 2),
      { type: 'test:diagnostic', data: { message: 'ignored' } },
      event('test:fail', 'nested suite', 1, { details: { duration_ms: 9, type: 'suite' } }),
      event('test:pass', 'skipped', 1, { skip: 'not here' }),
      event('test:pass', 'outer suite', 0, { details: { duration_ms: 20, type: 'suite' } }),
      event('test:pass', 'top-level', 0, { details: { duration_ms: 7, type: 'test' } })
    ])
    assert.deepEqual(tests, [
      { file: '/repo/tests/a.test.js', titles: ['outer suite', 'nested suite', 'inner'], outcome: 'pass', durationMs: 5 },
      { file: '/repo/tests/a.test.js', titles: ['outer suite', 'skipped'], outcome: 'skip', durationMs: 5 },
      { file: '/repo/tests/a.test.js', titles: ['top-level'], outcome: 'pass', durationMs: 7 }
    ])
  })

  it('marks the entry node reports for a file that ran no test of its own', async () => {
    const tests = await report([event('test:fail', '/repo/tests/a.test.js', 0)])
    assert.deepEqual(tests, [{ file: '/repo/tests/a.test.js', titles: ['/repo/tests/a.test.js'], outcome: 'fail', durationMs: 5, wrapper: true }])
  })
})

describe('Name-pattern selection checks', () => {
  const tests = [
    { file: path.resolve('tests/a.test.js'), titles: ['Real express CORS (knex)', 'answers preflight'], outcome: 'pass', durationMs: 1 },
    { file: path.resolve('tests/b.test.js'), titles: ['tests/b.test.js'], outcome: 'pass', durationMs: 1, wrapper: true }
  ]

  it('names each given file that ran no test', () => {
    assert.deepEqual(filesWithoutTests(tests, ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js']), ['tests/b.test.js', 'tests/c.test.js'])
  })

  it('names each pattern that matched no test or suite title', () => {
    assert.deepEqual(patternsWithoutTests(tests, ['Real express', 'answers preflight', 'CORS \\(knex\\) answers', 'Real fastify']), ['Real fastify'])
  })
})

describe('Test runner file selection', () => {
  it('every file a named selection lists exists', async () => {
    const suite = await defaultTestFiles()
    for (const [name, { files = [] }] of Object.entries(SELECTIONS)) {
      const lists = typeof files === 'function' ? [files(suite)] : Array.isArray(files) ? [files] : Object.values(files)
      for (const file of lists.flat()) assert.ok(existsSync(file), `${name} names ${file}, which does not exist`)
    }
  })

  it('lists the four HTTP files missing before in the connector and Express 4 selections', async () => {
    const http = ['tests/conformance-empty-includes.test.js', 'tests/conformance-response-metadata.test.js', 'tests/http-early-diagnostics.test.js', 'tests/structured-query-transport.test.js']
    for (const selection of ['connectors', 'express4']) {
      const { stdout } = await run(process.execPath, ['scripts/run-tests.js', `--selection=${selection}`, '--storage=knex', '--list'])
      for (const file of http) assert.ok(listed(stdout).includes(file), `${selection}: ${file}`)
    }
  })

  it('runs only the files it is given', async () => {
    const { stdout } = await run(process.execPath, ['scripts/run-tests.js', '--list', 'tests/cors.test.js'])
    assert.deepEqual(listed(stdout), ['tests/cors.test.js', 'Total: 1 file(s)'])
  })

  // node --test drops a given path that does not exist when another one does, and runs nothing for a pattern no file matches.
  it('fails, naming it, for a given file that does not exist or a pattern no file matches', async () => {
    const given = ['tests/fixtures/environment-probe-child.js', 'tests/fixtures/renamed-away-child.js', 'tests/fixtures/no-such-*-child.js']
    for (const args of [['scripts/run-tests.js', ...given], ['scripts/test-databases.js', 'better-sqlite3', '--list', ...given]]) {
      const error = await failure(run(process.execPath, args, { timeout: 20000 }))
      assert.equal(error.code, 1, error.stdout + error.stderr)
      assert.match(error.stderr, /match no file: tests\/fixtures\/renamed-away-child\.js, tests\/fixtures\/no-such-\*-child\.js/, args[0])
      assert.doesNotMatch(error.stdout, /ENVIRONMENT_PROBE=/, args[0])
    }
  })

  it('runs every suite file and the disposable-database check by default', async () => {
    const { stdout } = await run(process.execPath, ['scripts/run-tests.js', '--list'])
    const suite = (await readdir('tests')).filter(name => name.endsWith('.test.js')).map(name => `tests/${name}`).sort()
    assert.deepEqual(listed(stdout), [...suite, 'tests/integration/database-environment.test.js', `Total: ${suite.length + 1} file(s)`])
  })

  it('gives tests a test-only environment, not the shell\'s other variables', async () => {
    const { stdout } = await run(process.execPath, ['scripts/run-tests.js', 'tests/fixtures/environment-probe-child.js'], { env: { ...process.env, JRA_PROBE_SECRET: 'planted' } })
    assert.match(stdout, /ENVIRONMENT_PROBE=absent/)
  })

  it('leaves out of the AnyAPI part only the files whose work does not depend on the storage mode', async () => {
    const { stdout } = await run(process.execPath, ['scripts/run-tests.js', '--selection=anyapi', '--list'])
    const files = listed(stdout)
    for (const file of ['tests/conformance-ids.test.js', 'tests/anyapi-custom-idproperty.test.js', 'tests/storage-object-values.test.js', 'tests/integration/database-environment.test.js']) {
      assert.ok(files.includes(file), file)
    }
    for (const file of ['tests/error-formatter.test.js', 'tests/public-exports.test.js', 'tests/virtual-fields.test.js', 'tests/storage-mapping.test.js', ...FIXED_STORAGE.keys()]) assert.ok(!files.includes(file), file)
  })
})

describe('Named-file checks', () => {
  it("the Stack's named-file commands for the Node parts carry the runner's per-test limit", async () => {
    const stack = await readFile('genesis/stack.md', 'utf8')
    for (const label of ['node tests', 'express 4 connectors', 'anyapi tests']) {
      const entry = stack.split('\n').find(line => line.startsWith(`- Files of \`${label}\`:`))
      assert.ok(entry?.includes(`\`--test-timeout=${TEST_TIMEOUT}\` \`--test-force-exit\``), label)
    }
  })

  it("the Stack's Express 4 named-file command selects the Express 4 part's title patterns", async () => {
    const stack = await readFile('genesis/stack.md', 'utf8')
    const entry = stack.split('\n').find(line => line.startsWith('- Files of `express 4 connectors`:'))
    assert.deepEqual([...entry.matchAll(/`--test-name-pattern=([^`]+)`/g)].map(match => match[1]), SELECTIONS.express4.namePatterns)
  })
})

describe('Express 4 selection', () => {
  it('fails, naming the file, when a given file runs no Express 4 test', async () => {
    const error = await failure(run(process.execPath, ['scripts/run-tests.js', '--selection=express4', '--storage=knex', 'tests/fixtures/runner-unselected-child.js']))
    assert.equal(error.code, 1, error.stdout + error.stderr)
    assert.match(error.stderr, /knex storage: tests\/fixtures\/runner-unselected-child\.js ran no test matching the selection's name patterns/)
  })
})

describe('Whole-run parts', () => {
  let directory
  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'jra-run-parts-'))
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({
      private: true,
      scripts: { first: 'node -e "process.exit(3)"', second: 'node -e "process.exit(0)"', third: 'node -e "process.exit(4)"' }
    }))
  })
  after(async () => { await rm(directory, { recursive: true, force: true }) })

  for (const parallel of [false, true]) {
    it(`runs every part after one fails and names each failed part${parallel ? ' (side by side)' : ''}`, async () => {
      const error = await failure(run(process.execPath, [path.resolve('scripts/run-parts.js'), ...(parallel ? ['--parallel'] : []), 'first', 'second', 'third'], { cwd: directory }))
      assert.equal(error.code, 1, error.stdout + error.stderr)
      assert.match(error.stdout, /first: failed \(exit 3\)/)
      assert.match(error.stdout, /second: passed/)
      assert.match(error.stdout, /third: failed \(exit 4\)/)
      assert.match(error.stderr, /Failed parts: first, third/)
    })
  }
})

describe('Type contracts', () => {
  let directory
  const options = { strict: true, noEmit: true, target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, types: [] }
  const contract = async (name, body) => {
    const file = path.join(directory, name)
    await writeFile(file, `export class WriteError { constructor (message: string, outcome: 'committed' | 'rolledBack') { void message; void outcome } }\n${body}`)
    return file
  }
  const plainTsc = file => ts.getPreEmitDiagnostics(ts.createProgram([file], options)).length
  before(async () => { directory = await mkdtemp(path.join(tmpdir(), 'jra-type-contracts-')) })
  after(async () => { await rm(directory, { recursive: true, force: true }) })

  it('passes a negative line that fails with its pinned code, and nothing else fails', async () => {
    const file = await contract('pinned.ts', "// @ts-expect-error TS2554 The outcome is required.\nnew WriteError('Missing outcome')\n")
    assert.deepEqual(negativeContractProblems({ rootNames: [file], options, files: [file] }), { problems: [], count: 1 })
  })

  it('names a negative line that fails for another reason, which tsc accepts', async () => {
    const file = await contract('typo.ts', "// @ts-expect-error TS2554 The outcome is required.\nnew WriteErorr('Missing outcome')\n")
    assert.equal(plainTsc(file), 0)
    const { problems } = negativeContractProblems({ rootNames: [file], options, files: [file] })
    assert.equal(problems.length, 1)
    assert.match(problems[0], /typo\.ts:3: expected TS2554, got TS2552 Cannot find name 'WriteErorr'/)
  })

  it('names an unpinned negative line, one that no longer fails, and an error with no negative line', async () => {
    const file = await contract('loose.ts', "// @ts-expect-error The outcome is required.\nnew WriteError('Missing outcome')\n// @ts-expect-error TS2554 Fixed long ago.\nvoid new WriteError('Fine', 'committed')\nconst count: number = 'one'\nvoid count\n")
    const { problems, count } = negativeContractProblems({ rootNames: [file], options, files: [file] })
    assert.equal(count, 2)
    assert.equal(problems.length, 3, problems.join('\n'))
    assert.match(problems[0], /loose\.ts:2: @ts-expect-error names no diagnostic code \(got TS2554\)/)
    assert.match(problems[1], /loose\.ts:5: expected TS2554, got none/)
    assert.match(problems[2], /loose\.ts:6: unexpected TS2322/)
  })
})
