// The node --test arguments both test runners share, and what they read back from each run's report.
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { TEST_TIMEOUT } from './test-config.js'

const timingsReporter = pathToFileURL(path.resolve(import.meta.dirname, 'test-timings-reporter.js')).href

// A test that times out may leave a timer or socket open; --test-force-exit ends its file once every
// test has finished, so the limit ends the run instead of the run's bound.
export const reportArguments = report => [
  `--test-timeout=${TEST_TIMEOUT}`, '--test-force-exit',
  '--test-reporter=spec', '--test-reporter-destination=stdout',
  `--test-reporter=${timingsReporter}`, `--test-reporter-destination=${report}`
]

// A run stopped before its reporter finished leaves no report, or part of one: it has no tests to read.
export async function readReport (report) {
  try {
    return JSON.parse(await readFile(report, 'utf8')).tests
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return []
    throw error
  }
}

const SLOWEST = 10
export function printSlowest (tests, label) {
  const slowest = tests.filter(test => !test.wrapper).sort((left, right) => right.durationMs - left.durationMs).slice(0, SLOWEST)
  if (!slowest.length) return
  console.log(`\nSlowest tests${label ? ` (${label})` : ''}:`)
  for (const test of slowest) {
    console.log(`  ${(test.durationMs / 1000).toFixed(1).padStart(7)} s  ${path.relative(process.cwd(), test.file)}  ${test.titles.join(' > ')}`)
  }
}

// The given files that ran no test of their own: none of their tests matched the run's name patterns,
// or the file failed before it defined any.
export function filesWithoutTests (tests, files) {
  const ran = new Set(tests.filter(test => !test.wrapper).map(test => path.resolve(test.file)))
  return files.filter(file => !ran.has(path.resolve(file)))
}

// The name patterns that selected no test: node runs a test when its title, or one of its suites', matches.
export function patternsWithoutTests (tests, patterns) {
  const titles = tests.filter(test => !test.wrapper).flatMap(test => [...test.titles, test.titles.join(' ')])
  return patterns.filter(pattern => !titles.some(title => new RegExp(pattern).test(title)))
}
