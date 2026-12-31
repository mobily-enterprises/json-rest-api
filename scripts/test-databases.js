import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openSync, closeSync } from 'node:fs'
import { access, constants, mkdtemp, mkdir, readdir, readFile, realpath, rm, statfs } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import knexLib from 'knex'
import { DATABASE_RUN_TIMEOUT, refuseUnmatchedFiles, storageDependent, testConcurrency, testEnvironment } from './test-config.js'
import { printSlowest, readReport, reportArguments } from './test-report.js'
import { refuse } from './refuse.js'

const exec = promisify(execFile)
const listing = process.argv.includes('--list')
const [selected = 'all', ...requestedFiles] = process.argv.slice(2).filter(arg => arg !== '--list')
// node --test options do not pass through: the run's files are the selection.
const unknownOption = requestedFiles.find(arg => arg.startsWith('-'))
if (unknownOption) refuse(`Unknown option '${unknownOption}': the database runner takes a client list, --list and test files`)
// One client, all, or a comma-separated list (pg,mariadb).
const clients = selected === 'all' ? ['better-sqlite3', 'pg', 'mysql2'] : selected.split(',')
const storageModes = process.env.JSON_REST_API_RUNNER_STORAGE
  ? [process.env.JSON_REST_API_RUNNER_STORAGE]
  : ['knex', 'anyapi']
if (storageModes.some(storage => !['knex', 'anyapi'].includes(storage))) {
  refuse(`JSON_REST_API_RUNNER_STORAGE must be knex or anyapi (got '${storageModes[0]}'); unset it to run both`)
}
const unknownClients = clients.filter(client => !['better-sqlite3', 'pg', 'mysql2', 'mariadb', 'redis'].includes(client))
if (unknownClients.length) {
  refuse(`Unknown database client ${unknownClients.map(client => `'${client}'`).join(', ')}\nUsage: node scripts/test-databases.js [all|better-sqlite3|pg|mysql2|mariadb|redis, or a comma-separated list] [--list] [test files...]`)
}
// Test files run side by side, each in databases of its own, within the machine's test budget.
const concurrency = testConcurrency()
// MariaDB speaks the MySQL protocol: its tests use the mysql2 client.
const knexClient = client => client === 'mariadb' ? 'mysql2' : client

// Every test file that opens a database through the driver-aware helpers, directly
// or through a fixture that does, so a file added later runs here without being listed.
async function databaseTests () {
  const reachesDatabase = /\bcreate(TestDatabase|ConformanceFixture)\b/
  const fixtures = []
  for (const name of await readdir('tests/fixtures')) {
    if (name.endsWith('.js') && reachesDatabase.test(await readFile(`tests/fixtures/${name}`, 'utf8'))) fixtures.push(name)
  }
  const tests = []
  for (const name of (await readdir('tests')).filter(name => name.endsWith('.test.js')).sort()) {
    const source = await readFile(`tests/${name}`, 'utf8')
    if (reachesDatabase.test(source) || fixtures.some(fixture => source.includes(`from './fixtures/${fixture}'`))) tests.push(`tests/${name}`)
  }
  return tests
}

refuseUnmatchedFiles(requestedFiles)
const files = requestedFiles.length
  ? requestedFiles
  : selected === 'redis'
    ? ['tests/integration/socketio-lifecycle.test.js', 'tests/integration/socketio-redis.test.js']
    : ['scripts/measure-query-baseline.js', 'tests/integration/database-environment.test.js', ...await databaseTests()]
// --list prints the files a run would take, their count and how many run side by side, and starts no database.
// The listing is written whole before the exit, which would otherwise cut a pipe's unread output.
if (listing) {
  await new Promise(resolve => process.stdout.write(`${[...files, `Side by side: ${concurrency}`, `Total: ${files.length} file(s)`].join('\n')}\n`, resolve))
  process.exit(0)
}
// After the first storage mode, a run repeats only the files whose work depends on the mode; a mode left
// with none is skipped, saying so, and is not counted as a run.
const modePlan = storageModes.map((storage, index) => ({ storage, files: index === 0 ? files : files.filter(storageDependent) }))
const plannedModes = modePlan.filter(mode => mode.files.length)
const jobs = new Set()
let interrupted
let temporaryRoot

function signal (job, value) {
  if (job.finished || !job.child.pid) return
  try { process.kill(process.platform === 'win32' ? job.child.pid : -job.child.pid, value) } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

// Where each server's programs come from, for the message when one cannot be started.
const SERVER_PROGRAMS = {
  pg: { name: 'PostgreSQL', fix: 'set JSON_REST_API_POSTGRES_BIN to the folder holding initdb and postgres, or put postgres on PATH' },
  mariadb: { name: 'MariaDB', fix: 'set JSON_REST_API_MARIADB_BASE to an unpacked MariaDB release, or put mariadbd on PATH' },
  mysql2: { name: 'MySQL', fix: 'set JSON_REST_API_MYSQL_BIN to the mysqld program, or put mysqld on PATH' },
  redis: { name: 'Redis', fix: 'set JSON_REST_API_REDIS_BIN to the redis-server program, or put redis-server on PATH' }
}
function programError (server, command, error) {
  const problem = { ENOENT: 'was not found', EACCES: 'is not executable' }[error.code]
  if (!SERVER_PROGRAMS[server] || !problem) return error
  const where = command.includes(path.sep) ? `at ${command}` : 'on PATH'
  return new Error(`${SERVER_PROGRAMS[server].name}'s ${path.basename(command)} ${problem} ${where}: ${SERVER_PROGRAMS[server].fix}`, { cause: error })
}

// A started program; `server` names the database whose program it is, so a missing one says what to set.
function launch (command, args, { log, env = process.env, server } = {}) {
  if (interrupted) throw interrupted
  const fd = log ? openSync(log, 'a', 0o600) : undefined
  let child
  try {
    child = spawn(command, args, { env, detached: process.platform !== 'win32', stdio: log ? ['ignore', fd, fd] : 'inherit' })
  } finally { if (fd !== undefined) closeSync(fd) }
  const job = { child, finished: false }
  job.done = new Promise(resolve => {
    const finish = result => {
      job.finished = true
      jobs.delete(job)
      resolve(result)
    }
    child.once('error', error => finish({ error: programError(server, command, error) }))
    child.once('exit', (code, signal) => finish({ code, signal }))
  })
  jobs.add(job)
  return job
}

async function stop (job, value = 'SIGTERM') {
  signal(job, value)
  const timer = setTimeout(() => signal(job, 'SIGKILL'), 5000)
  try { await job.done } finally { clearTimeout(timer) }
}

async function run (command, args, options, timeout = 120000) {
  const job = launch(command, args, options)
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; signal(job, 'SIGKILL') }, timeout)
  try {
    const result = await job.done
    if (interrupted) throw interrupted
    if (timedOut) throw new Error(`${path.basename(command)} exceeded ${timeout} ms`)
    if (result.error) throw result.error
    if (result.code !== 0) throw new Error(`${path.basename(command)} exited ${result.code ?? result.signal}`)
  } finally { clearTimeout(timer) }
}

function interrupt (signalName) {
  interrupted ||= new Error(`Database verification interrupted by ${signalName}`)
  for (const job of jobs) signal(job, 'SIGTERM')
}
const onInt = () => interrupt('SIGINT')
const onTerm = () => interrupt('SIGTERM')
process.once('SIGINT', onInt)
process.once('SIGTERM', onTerm)

async function startRedis (directory) {
  const { createClient } = await import('redis')
  await mkdir(directory, { mode: 0o700 })
  const connection = { socket: { path: path.join(directory, 'redis.sock') } }
  const server = launch(process.env.JSON_REST_API_REDIS_BIN || 'redis-server', [
    '--port', '0', '--unixsocket', connection.socket.path, '--unixsocketperm', '700',
    '--save', '', '--appendonly', 'no', '--dir', directory, '--daemonize', 'no'
  ], { log: path.join(directory, 'server.log'), server: 'redis' })
  let lastError
  const deadline = Date.now() + 60000
  while (Date.now() < deadline) {
    if (interrupted) throw interrupted
    if (server.finished) {
      const result = await server.done
      throw result.error || new Error('Redis exited before readiness')
    }
    const probe = createClient({ socket: { ...connection.socket, connectTimeout: 1000, reconnectStrategy: false } })
    probe.on('error', () => {})
    try {
      await probe.connect()
      if (await probe.ping() !== 'PONG') throw new Error('Redis did not answer PING')
      const version = (await probe.info('server')).match(/^redis_version:(.+)$/m)?.[1].trim()
      if (!version) throw new Error('Redis did not report its version')
      console.log(`Database ready: Redis ${version}`)
      console.log(`Database server PID: ${server.child.pid}`)
      return { server, connection }
    } catch (error) { lastError = error } finally { if (probe.isOpen) probe.destroy() }
    await delay(100)
  }
  throw new Error(`Redis did not become ready: ${lastError?.message}`)
}

// The servers are disposable, so none of them waits for a disk flush: a commit, a
// CREATE DATABASE or a CREATE TABLE costs its own work, not the disk's latency.
// Isolation, locking and constraints are unchanged. Their data goes to a memory
// file system when one has room for it, since MariaDB still flushes its DDL log
// and new table files to disk; not in a run with MySQL, whose system mysqld runs
// under a profile (AppArmor on Ubuntu) that refuses it /dev/shm.
const MEMORY_DIRECTORY = '/dev/shm'
const MEMORY_ROOM = 2 * 1024 ** 3
const disposableParent = async () => {
  if (clients.includes('mysql2')) return tmpdir()
  try {
    const { bavail, bsize } = await statfs(MEMORY_DIRECTORY)
    await access(MEMORY_DIRECTORY, constants.W_OK)
    if (bavail * bsize >= MEMORY_ROOM) return MEMORY_DIRECTORY
  } catch {}
  return tmpdir()
}
const NO_FLUSH = {
  pg: ['-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off'],
  mysql: ['--skip-log-bin', '--innodb-flush-log-at-trx-commit=0', '--innodb-doublewrite=OFF', '--innodb-flush-method=nosync']
}

// A program on PATH, or null.
async function findOnPath (name) {
  for (const directory of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const file = path.join(directory, name)
    try {
      await access(file, constants.X_OK)
      return file
    } catch {}
  }
  return null
}

// The folder holding PostgreSQL's initdb and postgres: the variable, pg_config's answer, or postgres on PATH.
async function postgresBin () {
  if (process.env.JSON_REST_API_POSTGRES_BIN) return process.env.JSON_REST_API_POSTGRES_BIN
  try { return (await exec('pg_config', ['--bindir'], { timeout: 5000 })).stdout.trim() } catch {}
  const postgres = await findOnPath('postgres')
  if (!postgres) throw new Error('PostgreSQL verification needs postgres on PATH, pg_config, or JSON_REST_API_POSTGRES_BIN')
  return path.dirname(postgres)
}

// A MariaDB installation: the variable, or the one whose bin holds the mariadbd on PATH.
async function mariadbBase () {
  if (process.env.JSON_REST_API_MARIADB_BASE) return process.env.JSON_REST_API_MARIADB_BASE
  const server = await findOnPath('mariadbd')
  if (!server) throw new Error('MariaDB verification needs mariadbd on PATH or JSON_REST_API_MARIADB_BASE (an unpacked MariaDB release)')
  return path.dirname(path.dirname(await realpath(server)))
}

async function startDatabase (client, directory) {
  if (client === 'redis') return startRedis(directory)
  await mkdir(directory, { mode: 0o700 })
  const data = path.join(directory, 'data')
  const log = path.join(directory, 'server.log')
  let server, connection
  if (client === 'pg') {
    const bin = await postgresBin()
    await run(path.join(bin, 'initdb'), ['-D', data, '--username=jra_test', '--auth-local=trust', '--auth-host=reject', '--encoding=UTF8', '--locale=C', '--no-instructions'], { log, server: client })
    server = launch(path.join(bin, 'postgres'), ['-D', data, '-k', directory, '-c', 'listen_addresses=', '-c', 'unix_socket_permissions=0700', ...NO_FLUSH.pg], { log, server: client })
    connection = { host: directory, user: 'jra_test', database: 'postgres', connectionTimeoutMillis: 1000 }
  } else if (client === 'mariadb') {
    // Each server keeps its temporary tables in its own directory: servers started side by side, by
    // parallel runs whose processes can share pids, would otherwise name the same files in the system's.
    const base = await mariadbBase()
    // A release keeps the installer in scripts/, a packaged server in bin/.
    const scripts = path.join(base, 'scripts', 'mariadb-install-db')
    const installer = await access(scripts, constants.X_OK).then(() => scripts, () => path.join(base, 'bin', 'mariadb-install-db'))
    await run(installer, ['--no-defaults', `--basedir=${base}`, `--datadir=${data}`, '--auth-root-authentication-method=normal', '--skip-test-db'], { log, server: client })
    const socketPath = path.join(directory, 'mysql.sock')
    server = launch(path.join(base, 'bin', 'mariadbd'), ['--no-defaults', `--basedir=${base}`, `--datadir=${data}`, `--socket=${socketPath}`, `--pid-file=${path.join(directory, 'mysql.pid')}`, `--tmpdir=${directory}`, '--skip-networking', '--default-time-zone=+00:00', ...NO_FLUSH.mysql], { log, server: client })
    connection = { socketPath, user: 'root', connectTimeout: 1000, timezone: 'Z' }
  } else {
    const binary = process.env.JSON_REST_API_MYSQL_BIN || 'mysqld'
    await run(binary, ['--no-defaults', '--initialize-insecure', `--datadir=${data}`], { log, server: client })
    const socketPath = path.join(directory, 'mysql.sock')
    server = launch(binary, ['--no-defaults', `--datadir=${data}`, `--socket=${socketPath}`, `--pid-file=${path.join(directory, 'mysql.pid')}`, `--tmpdir=${directory}`, '--secure-file-priv=NULL', '--skip-networking', '--mysqlx=OFF', '--default-time-zone=+00:00', ...NO_FLUSH.mysql], { log, server: client })
    connection = { socketPath, user: 'root', connectTimeout: 1000, timezone: 'Z' }
  }

  const probe = knexLib({ client: knexClient(client), connection, pool: { min: 0, max: 1 }, acquireConnectionTimeout: 1500 })
  let lastError
  try {
    const deadline = Date.now() + 60000
    while (Date.now() < deadline) {
      if (interrupted) throw interrupted
      if (server.finished) throw (await server.done).error || new Error(`${client} exited before readiness`)
      try {
        const row = await probe.first(probe.raw('version() as version'))
        if (client === 'mysql2' && /mariadb/i.test(row.version)) throw new Error('MySQL verification requires MySQL; the selected binary is MariaDB')
        if (client === 'mariadb' && !/mariadb/i.test(row.version)) throw new Error('MariaDB verification requires MariaDB')
        console.log(`Database ready: ${row.version}`)
        console.log(`Database server PID: ${server.child.pid}`)
        return { server, connection }
      } catch (error) { lastError = error }
      await delay(100)
    }
    throw new Error(`${client} did not become ready: ${lastError?.message}`)
  } finally { await probe.destroy() }
}

// Every client and storage mode runs, even after one fails; the run then names each failed one.
const failures = []
const everyTest = []
try {
  temporaryRoot = await mkdtemp(path.join(await disposableParent(), 'jra-db-'))
  console.log(`Disposable database directory: ${temporaryRoot}`)
  for (const client of clients) {
    let database
    try {
      try {
        if (client !== 'better-sqlite3') database = await startDatabase(client, path.join(temporaryRoot, client))
      } catch (error) {
        if (interrupted) throw interrupted
        for (const { storage } of plannedModes) failures.push({ client, storage, message: `the server did not start: ${error.message}` })
        continue
      }
      for (const { storage, files: modeFiles } of modePlan) {
        if (!modeFiles.length) {
          console.log(`Skipping ${client} / ${storage}: no given file depends on the storage mode`)
          continue
        }
        console.log(`Running ${client} / ${storage}`)
        const testEnv = testEnvironment({
          JSON_REST_API_DATABASE: client === 'redis' ? 'better-sqlite3' : knexClient(client),
          JSON_REST_API_STORAGE: storage,
          JSON_REST_API_TEST_CONNECTION: JSON.stringify(client === 'redis' ? {} : database?.connection || {}),
          ...(client === 'redis' ? { JSON_REST_API_REDIS_CONNECTION: JSON.stringify(database.connection) } : {})
        })
        const report = path.join(temporaryRoot, `${client}-${storage}.json`)
        try {
          await run(process.execPath, ['--test', ...reportArguments(report), `--test-concurrency=${concurrency}`, ...modeFiles], {
            env: testEnv
          }, DATABASE_RUN_TIMEOUT)
        } catch (error) {
          if (interrupted) throw interrupted
          failures.push({ client, storage, message: error.message })
        } finally {
          const tests = await readReport(report)
          everyTest.push(...tests)
          printSlowest(tests, `${client} / ${storage}`)
        }
      }
    } finally {
      if (database) await stop(database.server, client === 'pg' ? 'SIGINT' : 'SIGTERM')
    }
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  try {
    // A run that ran no test proves nothing: its files define none, or every one was skipped. A check
    // script that defines no test of its own is reported as its file, and counts as run.
    if (!process.exitCode && !failures.length && !interrupted && !everyTest.some(test => test.outcome !== 'skip')) {
      console.error('\nFailed: the run ran no test')
      process.exitCode = 1
    }
    for (const client of new Set(failures.map(failure => failure.client))) {
      try { console.error(`${client} server log (end):\n${(await readFile(path.join(temporaryRoot, client, 'server.log'), 'utf8')).slice(-12000)}`) } catch {}
    }
    if (failures.length) {
      console.error(`\nFailed: ${failures.length} of ${clients.length * plannedModes.length} client and storage run(s)`)
      for (const { client, storage, message } of failures) console.error(`  ${client} / ${storage}: ${message}`)
      process.exitCode = 1
    }
    await Promise.all([...jobs].map(job => stop(job)))
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true })
  } finally {
    process.off('SIGINT', onInt)
    process.off('SIGTERM', onTerm)
    if (interrupted) process.exitCode = 1
  }
}
