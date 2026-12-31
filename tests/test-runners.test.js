import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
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

// A line of a stack trace: a script or helper that refuses a setting prints its message, not where it was thrown.
const STACK_LINE = /^\s+at .+:\d+:\d+\)?$/m
// Only where programs and the home folder are, so no child reads the shell's other settings.
const childEnv = variables => ({ PATH: process.env.PATH, HOME: process.env.HOME, ...variables })

describe('Script refusals', () => {
  const refusals = [
    [['scripts/run-tests.js', '--selection=nosuch'], {}, /^Unknown selection 'nosuch': use one of anyapi, conformance, /],
    [['scripts/run-tests.js', '--storage=tables', 'tests/fixtures/environment-probe-child.js'], {}, /^--storage takes knex, anyapi or knex,anyapi \(got 'tables'\)$/m],
    [['scripts/run-tests.js', 'tests/fixtures/environment-probe-child.js'], { V64_TEST_CONCURRENCY: 'two' }, /^V64_TEST_CONCURRENCY must be a positive integer \(got 'two'\); unset it/],
    [['scripts/test-databases.js', 'better-sqlite3', '--test-name-pattern=zzz', 'tests/fixtures/environment-probe-child.js'], {}, /^Unknown option '--test-name-pattern=zzz': the database runner takes a client list, --list and test files$/m],
    [['scripts/run-parts.js'], {}, /^Usage: node scripts\/run-parts\.js \[--parallel\] <npm script>\.\.\.$/m],
    [['scripts/run-parts.js', '--parallel', 'lint'], { V64_TEST_CONCURRENCY: '-1' }, /^V64_TEST_CONCURRENCY must be a positive integer \(got '-1'\); unset it/],
    [['scripts/check-consumer-package.js'], {}, /^Usage: node scripts\/check-consumer-package\.js --consumer PATH \[--jskit PATH\] \[--timeout MS\] -- COMMAND \[ARGS\.\.\.\]$/m],
    [['scripts/check-consumer-package.js', '--', 'npm', 'test'], {}, /^--consumer is required\nUsage: /],
    [['scripts/check-consumer-package.js', '--consumr', '.', '--', 'npm', 'test'], {}, /^Unknown option '--consumr'[^\n]*\nUsage: /],
    [['scripts/check-consumer-package.js', '--consumer', 'tests/fixtures/absent-consumer', '--', 'npm', 'test'], {}, /^--consumer tests\/fixtures\/absent-consumer: no such folder$/m],
    [['scripts/check-consumer-package.js', '--consumer', '.', '--'], {}, /^An explicit consumer check command is required after --\nUsage: /],
    [['scripts/check-consumer-package.js', '--consumer', '.', '--timeout', 'soon', '--', 'npm', 'test'], {}, /^--timeout must be a positive number of milliseconds \(got 'soon'\)$/m],
    [['scripts/stress-resources.js'], { JSON_REST_API_STRESS_ROWS: '0' }, /^JSON_REST_API_STRESS_ROWS must be an integer between 1 and 1000 \(got '0'\)$/m],
    [['scripts/check-tutorial-guides.js', 'nosuch'], {}, /^Unknown tutorial guide 'nosuch': choose from /],
    // Without Bundler on PATH the docs build says what it needs, not spawn's ENOENT.
    [['scripts/run-docs.js'], { PATH: path.dirname(process.execPath) }, /^Error: bundle was not found on PATH: the documentation needs Ruby 3\.2 and Bundler 2\.6\.9 \(gem install bundler -v 2\.6\.9\)/m]
  ]
  it('refuses bad arguments and settings with the message and usage alone, and a non-zero exit', async () => {
    await Promise.all(refusals.map(async ([args, variables, expected]) => {
      const error = await failure(run(process.execPath, args, { env: childEnv(variables), timeout: 20000 }))
      const label = `${args.join(' ')} ${JSON.stringify(variables)}`
      assert.equal(error.code, 1, `${label}\n${error.stdout}${error.stderr}`)
      assert.match(error.stderr, expected, label)
      assert.doesNotMatch(error.stderr, STACK_LINE, label)
      assert.doesNotMatch(error.stdout, /ENVIRONMENT_PROBE=|Parts:/, label)
    }))
  })
})

describe('Test harness settings', () => {
  const load = (code, variables) => failure(run(process.execPath, ['--input-type=module', '-e', code], { env: childEnv(variables), timeout: 20000 }))
  it('refuses a storage mode or database it does not know, naming the accepted values and the command that sets them', async () => {
    const storage = await load("await import('./tests/helpers/storage-mode.js')", { JSON_REST_API_STORAGE: 'tables' })
    assert.match(storage.stderr, /Unknown JSON_REST_API_STORAGE 'tables': use knex or anyapi \(unset means knex\)/)
    const database = await load("await import('./tests/helpers/test-database.js')", { JSON_REST_API_DATABASE: 'postgres' })
    assert.match(database.stderr, /Unknown JSON_REST_API_DATABASE 'postgres': use better-sqlite3, pg or mysql2 \(MySQL and MariaDB both run as mysql2\); the database runner sets it, as in npm run test:databases:pg, :mariadb or :proven/)
  })
  it('names the database runner command, or the variable holding bad JSON, for a real database without its connection', async () => {
    const open = "const { createTestDatabase } = await import('./tests/helpers/test-database.js'); await createTestDatabase()"
    const missing = await load(open, { JSON_REST_API_DATABASE: 'pg' })
    assert.match(missing.stderr, /Real database tests require JSON_REST_API_TEST_CONNECTION, which the database runner sets: run them as npm run test:databases:pg -- <files> \(or :mariadb, or :proven for both\)/)
    const malformed = await load(open, { JSON_REST_API_DATABASE: 'pg', JSON_REST_API_TEST_CONNECTION: '{host:' })
    assert.match(malformed.stderr, /JSON_REST_API_TEST_CONNECTION is not valid JSON: /)
  })
  it('names the Redis runner command for a Redis file started without it', async () => {
    for (const file of ['tests/integration/socketio-lifecycle.test.js', 'tests/integration/socketio-redis.test.js']) {
      const error = await failure(run(process.execPath, [file], { env: childEnv({}), timeout: 20000 }))
      assert.match(error.stderr, /requires the disposable Redis runner: npm run test:redis/, file)
    }
  })
})

describe('Named-file checks', () => {
  // The Stack's Test files map every test file to the `node tests` runner, `- Files of \`<label>\` matching <globs>: <command>`.
  it("the Stack's named-file commands carry the runner's per-test limit", async () => {
    const stack = await readFile('genesis/stack.md', 'utf8')
    const entries = stack.split('\n').filter(line => line.startsWith('- Files of `'))
    assert.ok(entries.some(line => line.startsWith('- Files of `node tests` ')), entries.join('\n'))
    for (const entry of entries) assert.ok(entry.includes(`\`--test-timeout=${TEST_TIMEOUT}\` \`--test-force-exit\``), entry)
  })

  it("the Stack's Express 4 part runs the selection that carries the Express 4 title patterns", async () => {
    const stack = await readFile('genesis/stack.md', 'utf8')
    assert.ok(stack.split('\n').includes('- Verify `express 4 connectors`: `npm` `run` `test:connectors:express4`'))
    const { scripts } = JSON.parse(await readFile('package.json', 'utf8'))
    assert.equal(scripts['test:connectors:express4'], 'node scripts/run-tests.js --selection=express4')
    assert.ok(SELECTIONS.express4.namePatterns.length > 0)
  })
})

describe('Express 4 selection', () => {
  it('fails, naming the file, when a given file runs no Express 4 test', async () => {
    const error = await failure(run(process.execPath, ['scripts/run-tests.js', '--selection=express4', '--storage=knex', 'tests/fixtures/runner-unselected-child.js']))
    assert.equal(error.code, 1, error.stdout + error.stderr)
    assert.match(error.stderr, /knex storage: tests\/fixtures\/runner-unselected-child\.js ran no test matching the selection's name patterns/)
  })
})

describe('Storage-mode detection', () => {
  let directory
  const module = async (name, source) => {
    const file = path.join(directory, name)
    await writeFile(file, source)
    return file
  }
  const detect = file => run(process.execPath, ['--input-type=module', '-e', "const { storageDependent } = await import('./scripts/test-config.js'); console.log('DEPENDENT=' + storageDependent(process.argv[1]))", file], { timeout: 20000 })
  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'jra-storage-detection-'))
    await module('reader.js', 'export const mode = process.env.JSON_REST_API_STORAGE\n')
  })
  after(async () => { await rm(directory, { recursive: true, force: true }) })

  it('follows absolute paths and file URLs to a module that reads the mode', async () => {
    const reader = path.join(directory, 'reader.js')
    for (const [name, specifier] of [['absolute.js', reader], ['url.js', pathToFileURL(reader).href]]) {
      const { stdout } = await detect(await module(name, `import { mode } from '${specifier}'\nvoid mode\n`))
      assert.match(stdout, /DEPENDENT=true/, name)
    }
  })

  it('refuses, naming the file and specifier, a file it cannot follow, unless the file reads the mode itself', async () => {
    // A computed dynamic import: import(`./${name}.js`).
    const computed = "const name = 'reader'\nawait import(`./" + '$' + '{name}.js`)\n'
    const error = await failure(detect(await module('computed.js', computed)))
    assert.equal(error.code, 1, error.stdout + error.stderr)
    assert.match(error.stderr, /^Storage-mode detection cannot follow import\(`\.\/\$\{name\}\.js`\) in .*computed\.js: /m)
    assert.doesNotMatch(error.stderr, STACK_LINE)
    const { stdout } = await detect(await module('direct.js', `${computed}void process.env.JSON_REST_API_STORAGE\n`))
    assert.match(stdout, /DEPENDENT=true/)
  })

  it('refuses a bare specifier it cannot resolve, and does not follow Node modules or installed packages', async () => {
    const error = await failure(detect(await module('unresolved.js', "import 'jra-no-such-package'\n")))
    assert.equal(error.code, 1, error.stdout + error.stderr)
    assert.match(error.stderr, /^Storage-mode detection cannot follow 'jra-no-such-package' in .*unresolved\.js: /m)
    const { stdout } = await detect(await module('installed.js', "import knex from 'knex'\nimport path from 'path'\nimport 'node:fs'\nvoid knex, path\n"))
    assert.match(stdout, /DEPENDENT=false/)
  })
})

describe('Runs that run nothing', () => {
  it('fails, naming the pattern, when a given test-name pattern selects no test', async () => {
    const error = await failure(run(process.execPath, ['scripts/run-tests.js', '--test-name-pattern=zzz-none', 'tests/fixtures/environment-probe-child.js'], { timeout: 20000 }))
    assert.equal(error.code, 1, error.stdout + error.stderr)
    assert.match(error.stderr, /name pattern "zzz-none" selected no test/)
  })

  it('fails, saying so, when the given files run no test', async () => {
    const error = await failure(run(process.execPath, ['scripts/run-tests.js', 'tests/fixtures/runner-no-test-child.js'], { timeout: 20000 }))
    assert.equal(error.code, 1, error.stdout + error.stderr)
    assert.match(error.stderr, /the run ran no test/)
  })

  it('fails, saying so, when the database runner\'s files run no test', async () => {
    const error = await failure(run(process.execPath, ['scripts/test-databases.js', 'better-sqlite3', 'tests/fixtures/runner-no-test-child.js'], { timeout: 20000 }))
    assert.equal(error.code, 1, error.stdout + error.stderr)
    assert.match(error.stderr, /the run ran no test/)
  })
})

describe('Whole-run parts', () => {
  let directory
  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'jra-run-parts-'))
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({
      private: true,
      scripts: {
        first: 'node -e "process.exit(3)"',
        second: 'node -e "process.exit(0)"',
        third: 'node -e "process.exit(4)"',
        // A part whose program the shell does not replace: it runs as npm's grandchild, writing its pid to the file named.
        lingering: 'node -e "require(\'fs\').writeFileSync(process.env.PID_FILE, String(process.pid)); setInterval(() => {}, 1000)" && echo after'
      }
    }))
  })
  after(async () => { await rm(directory, { recursive: true, force: true }) })

  // Polls, every 50 ms and for at most 10 s, until the condition holds; returns whether it did.
  const eventually = async condition => {
    for (const deadline = Date.now() + 10000; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 50))) {
      if (await condition()) return true
    }
    return false
  }
  // A stopped program whose parent is gone may stay a zombie (state Z) until the host's init reaps it.
  const alive = async pid => {
    try { process.kill(pid, 0) } catch (error) { if (error.code === 'ESRCH') return false; throw error }
    return !/^\d+ \(.*\) Z /.test(await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => ''))
  }

  for (const parallel of [false, true]) {
    it(`stops each part's whole process group when it is stopped${parallel ? ' (side by side)' : ''}`, async () => {
      const pidFile = path.join(directory, `lingering-${parallel}.pid`)
      const child = spawn(process.execPath, [path.resolve('scripts/run-parts.js'), ...(parallel ? ['--parallel'] : []), 'lingering'], { cwd: directory, env: { ...process.env, PID_FILE: pidFile }, stdio: 'ignore' })
      let pid
      try {
        assert.ok(await eventually(async () => { pid = Number(await readFile(pidFile, 'utf8').catch(() => '')); return pid > 0 }), 'the part never started')
        child.kill('SIGTERM')
        // Side by side, a part's output is piped: a program left running holds the pipe and run-parts with it.
        assert.ok(await eventually(() => child.exitCode !== null || child.signalCode !== null), 'run-parts did not exit')
        assert.ok(await eventually(async () => !await alive(pid)), `the part's program ${pid} outlived run-parts`)
      } finally {
        if (pid && await alive(pid)) process.kill(pid, 'SIGKILL')
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }
    })
  }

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
