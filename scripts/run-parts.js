// Runs each named npm script, every one even after another fails, then names each failed part and
// exits non-zero if any failed.
//
//   node scripts/run-parts.js [--parallel] <npm script>...
//
// Parts run one after another, since each test part already fills the machine's test budget; --parallel
// runs them side by side, as many at a time as the budget, for parts that are each one small process.
import { spawn } from 'node:child_process'
import { refuse } from './refuse.js'
import { testConcurrency } from './test-config.js'

const parallel = process.argv.includes('--parallel')
const parts = process.argv.slice(2).filter(argument => argument !== '--parallel')
if (!parts.length) refuse('Usage: node scripts/run-parts.js [--parallel] <npm script>...')
const concurrency = parallel ? Math.min(testConcurrency(), parts.length) : 1
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'

const children = new Set()
let interrupted
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    interrupted = signal
    for (const child of children) child.kill(signal)
  })
}

function runPart (part) {
  const started = Date.now()
  return new Promise(resolve => {
    // Side by side, each part's output is collected and printed whole when it ends.
    const child = spawn(npm, ['run', part], { stdio: parallel ? ['ignore', 'pipe', 'pipe'] : 'inherit', shell: process.platform === 'win32' })
    children.add(child)
    let output = ''
    child.stdout?.on('data', data => { output += data })
    child.stderr?.on('data', data => { output += data })
    const finish = result => {
      children.delete(child)
      if (parallel) process.stdout.write(`\n=== ${part} ===\n${output}`)
      resolve({ part, seconds: (Date.now() - started) / 1000, ...result })
    }
    child.once('error', error => finish({ error }))
    child.once('exit', (code, signal) => finish({ code, signal }))
  })
}

const results = []
const queue = [...parts]
async function worker () {
  while (queue.length) {
    if (interrupted) return
    results.push(await runPart(queue.shift()))
  }
}
await Promise.all(Array.from({ length: concurrency }, worker))

const failed = parts.map(part => results.find(result => result.part === part)).filter(result => result && (result.error || result.code !== 0))
const skipped = parts.filter(part => !results.some(result => result.part === part))
console.log('\nParts:')
for (const part of parts) {
  const result = results.find(entry => entry.part === part)
  const status = !result ? 'not run' : result.error ? `failed: ${result.error.message}` : result.code === 0 ? 'passed' : `failed (exit ${result.code ?? result.signal})`
  console.log(`  ${part}: ${status}${result ? ` in ${result.seconds.toFixed(1)} s` : ''}`)
}
if (failed.length || skipped.length || interrupted) {
  console.error(`\nFailed parts: ${[...failed.map(result => result.part), ...skipped].join(', ') || interrupted}`)
  process.exitCode = 1
}
