import { it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { access, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

const client = process.env.JSON_REST_API_RUNNER_DATABASE || 'better-sqlite3'

// The child runner's environment: where programs, the home folder and temporary files are, and where the test
// machine keeps its database servers, nothing else of the shell's; each case adds its own variables.
const SERVER_LOCATIONS = ['JSON_REST_API_POSTGRES_BIN', 'JSON_REST_API_MARIADB_BASE', 'JSON_REST_API_MYSQL_BIN', 'JSON_REST_API_REDIS_BIN']
const runnerEnv = (variables, { servers = true } = {}) => Object.fromEntries(Object.entries({
  ...Object.fromEntries(['PATH', 'HOME', 'TMPDIR', ...(servers ? SERVER_LOCATIONS : [])].map(name => [name, process.env[name]])),
  ...variables
}).filter(([, value]) => value !== undefined))

async function checkFailure ({ signal, missingBinary, missingTest = false, wrongDriver = false } = {}) {
  const testFile = missingTest ? 'tests/fixtures/absent-database-test.js' : 'tests/fixtures/database-runner-child.js'
  const child = spawn(process.execPath, ['scripts/test-databases.js', missingBinary || client, testFile], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // A missing server gets no location but the absent one.
    env: runnerEnv({
      JSON_REST_API_RUNNER_CASE: signal ? 'wait' : wrongDriver ? 'wrong-driver' : 'failure',
      ...(missingBinary === 'pg' ? { JSON_REST_API_POSTGRES_BIN: path.resolve('tests/fixtures/absent-postgres-bin') } : {}),
      ...(missingBinary === 'mysql2' ? { JSON_REST_API_MYSQL_BIN: path.resolve('tests/fixtures/absent-mysqld') } : {}),
      ...(missingBinary === 'redis' ? { JSON_REST_API_REDIS_BIN: path.resolve('tests/fixtures/absent-redis-server') } : {})
    }, { servers: !missingBinary })
  })
  let output = ''
  let signalled = false
  const capture = data => {
    output += data.toString()
    if (signal && !signalled && output.includes('DATABASE_RUNNER_CHILD_READY')) {
      signalled = true
      child.kill(signal)
    }
  }
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)
  const timer = setTimeout(() => child.kill('SIGTERM'), 90000)
  let result
  try {
    result = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
  } finally { clearTimeout(timer) }
  assert.equal(result.code, 1, output)
  assert.equal(result.signal, null, output)
  if (signal) {
    assert.equal(signalled, true, output)
    assert.match(output, /Database verification interrupted/)
  } else if (missingBinary) assert.match(output, /ENOENT/)
  else if (missingTest) {
    // Refused before any database exists, so there is nothing to clean up.
    assert.match(output, /Given files that match no file: tests\/fixtures\/absent-database-test\.js/)
    assert.doesNotMatch(output, /Disposable database directory|Database server PID/)
    return
  } else if (wrongDriver) assert.match(output, /verification cannot use a .* fixture/)
  else assert.match(output, /Injected database runner failure/)
  const directory = output.match(/Disposable database directory: (.+)/)?.[1]
  assert.ok(directory, output)
  await assert.rejects(access(directory), { code: 'ENOENT' })
  if (!missingBinary && client !== 'better-sqlite3') {
    const pid = Number(output.match(/Database server PID: (\d+)/)?.[1])
    assert.ok(pid > 0, output)
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  }
}

it(`database runner removes its environment after test failure (${client})`, () => checkFailure())
for (const signal of ['SIGINT', 'SIGTERM']) {
  it(`database runner stops active tests and removes its environment on ${signal} (${client})`, () => checkFailure({ signal }))
}
for (const missingBinary of ['pg', 'mysql2', 'redis']) {
  it(`database runner fails explicitly and cleans up when ${missingBinary} is missing`, () => checkFailure({ missingBinary }))
}
it(`database runner refuses a selected test file that is missing before it starts a database (${client})`, () => checkFailure({ missingTest: true }))
it(`database runner rejects a fixture that selects a different driver (${client})`, () => checkFailure({ wrongDriver: true }))

const run = promisify(execFile)
it('database runner runs every storage mode after one fails and names the failed one', async () => {
  const error = await run(process.execPath, ['scripts/test-databases.js', 'better-sqlite3', 'tests/fixtures/database-runner-child.js'], {
    env: { ...process.env, JSON_REST_API_RUNNER_STORAGE: '', JSON_REST_API_RUNNER_CASE: 'knex-failure' },
    timeout: 90000
  }).then(() => null, error => error)
  assert.ok(error, 'the run must fail')
  const output = `${error.stdout}${error.stderr}`
  assert.equal(error.code, 1, output)
  assert.deepEqual([...error.stdout.matchAll(/Running better-sqlite3 \/ (knex|anyapi)/g)].map(match => match[1]), ['knex', 'anyapi'], output)
  assert.deepEqual([...error.stderr.matchAll(/^ {2}(better-sqlite3 \/ \w+): /gm)].map(match => match[1]), ['better-sqlite3 / knex'], output)
})
it('database runner gives tests a test-only environment, not the shell\'s other variables', async () => {
  const { stdout } = await run(process.execPath, ['scripts/test-databases.js', 'better-sqlite3', 'tests/fixtures/environment-probe-child.js'], {
    env: { ...process.env, JSON_REST_API_RUNNER_STORAGE: 'knex', JRA_PROBE_SECRET: 'planted' },
    timeout: 90000
  })
  assert.match(stdout, /ENVIRONMENT_PROBE=absent/)
  assert.doesNotMatch(stdout, /ENVIRONMENT_PROBE=planted/)
})
it('database runner repeats in its second storage mode only the files whose work depends on the mode', async () => {
  const { stdout } = await run(process.execPath, [
    'scripts/test-databases.js', 'better-sqlite3', 'tests/fixtures/environment-probe-child.js', 'tests/fixtures/database-runner-child.js'
  ], {
    env: { ...process.env, JSON_REST_API_RUNNER_STORAGE: '', JSON_REST_API_RUNNER_CASE: 'success' },
    timeout: 90000
  })
  assert.deepEqual([...stdout.matchAll(/Running better-sqlite3 \/ (knex|anyapi)/g)].map(match => match[1]), ['knex', 'anyapi'], stdout)
  assert.equal((stdout.match(/DATABASE_RUNNER_CHILD_READY/g) || []).length, 2, stdout)
  assert.equal((stdout.match(/ENVIRONMENT_PROBE=/g) || []).length, 1, stdout)
})
for (const storage of ['knex', 'anyapi']) {
  it(`database runner selects only explicit ${storage} storage and cleans up`, async () => {
    const { stdout } = await run(process.execPath, [
      'scripts/test-databases.js', 'better-sqlite3', 'tests/fixtures/database-runner-child.js'
    ], {
      env: runnerEnv({ JSON_REST_API_RUNNER_STORAGE: storage, JSON_REST_API_RUNNER_CASE: 'success' }),
      timeout: 90000
    })
    assert.deepEqual([...stdout.matchAll(/Running better-sqlite3 \/ (knex|anyapi)/g)].map(match => match[1]), [storage])
    assert.equal((stdout.match(/DATABASE_RUNNER_CHILD_READY/g) || []).length, 1)
    const directory = stdout.match(/Disposable database directory: (.+)/)?.[1]
    assert.ok(directory, stdout)
    await assert.rejects(access(directory), { code: 'ENOENT' })
  })
}
it('database runner selects by default every test that reaches the selected database', async () => {
  const { stdout } = await run(process.execPath, ['scripts/test-databases.js', 'pg', '--list'], { env: runnerEnv({}), timeout: 10000 })
  const listed = new Set(stdout.split('\n'))
  const reachesDatabase = /\bcreate(TestDatabase|ConformanceFixture)\b/
  const fixtures = []
  for (const name of await readdir('tests/fixtures')) {
    if (name.endsWith('.js') && reachesDatabase.test(await readFile(`tests/fixtures/${name}`, 'utf8'))) fixtures.push(name)
  }
  const expected = ['tests/integration/database-environment.test.js']
  for (const name of (await readdir('tests')).filter(name => name.endsWith('.test.js'))) {
    const source = await readFile(`tests/${name}`, 'utf8')
    if (reachesDatabase.test(source) || fixtures.some(fixture => source.includes(`from './fixtures/${fixture}'`))) expected.push(`tests/${name}`)
  }
  assert.ok(expected.includes('tests/xid8-fields.test.js') && expected.includes('tests/locked-in-lists.test.js'))
  assert.deepEqual(expected.filter(file => !listed.has(file)), [])
})
it('database runner runs the Redis files side by side within the test budget', async () => {
  const { stdout } = await run(process.execPath, ['scripts/test-databases.js', 'redis', '--list'], {
    env: runnerEnv({ V64_TEST_CONCURRENCY: '3' }), timeout: 10000
  })
  assert.match(stdout, /^Side by side: 3$/m, stdout)
  // The Stack's file-listing contract reads the file list up to a last line `Total: N file(s)`.
  assert.match(stdout.trimEnd().split('\n').at(-1), /^Total: \d+ file\(s\)$/, stdout)
})
it('database runner rejects invalid storage selection before creating its environment', async () => {
  await assert.rejects(run(process.execPath, ['scripts/test-databases.js', 'better-sqlite3'], {
    env: runnerEnv({ JSON_REST_API_RUNNER_STORAGE: 'unknown' }),
    timeout: 10000
  }), error => {
    assert.equal(error.code, 1)
    assert.match(error.stderr, /JSON_REST_API_RUNNER_STORAGE must be knex or anyapi/)
    assert.doesNotMatch(error.stdout, /Disposable database directory/)
    return true
  })
})
