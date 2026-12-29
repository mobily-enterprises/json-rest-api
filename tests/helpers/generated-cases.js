import * as fc from 'fast-check'

export const itemValues = fc.record({
  name: fc.array(fc.constantFrom('a', 'b', 'Z', ':', ',', '~'), { minLength: 1, maxLength: 12 }).map(chars => chars.join('')),
  note: fc.option(fc.string({ maxLength: 20 }), { nil: null }),
  rank: fc.option(fc.integer({ min: -2, max: 2 }), { nil: null }),
  active: fc.boolean(),
  score: fc.integer({ min: -10, max: 10 })
})

// FC_SEED and FC_RUNS replay a failing case. A set but empty or non-decimal value is refused, never read as
// Number('') === 0: an unset variable means the test's own seed and run count.
export function generatedCaseOptions (defaultSeed, numRuns = 40) {
  const { FC_SEED, FC_RUNS } = process.env
  const seed = FC_SEED === undefined ? defaultSeed : /^-?\d+$/.test(FC_SEED) ? Number(FC_SEED) : NaN
  const runs = FC_RUNS === undefined ? numRuns : /^\d+$/.test(FC_RUNS) ? Number(FC_RUNS) : NaN
  if (!Number.isInteger(seed) || seed < -2147483648 || seed > 2147483647) {
    throw new Error(`FC_SEED must be a signed 32-bit integer (got '${FC_SEED}'); unset it to use the test's own seed`)
  }
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error(`FC_RUNS must be a positive integer (got '${FC_RUNS}'); unset it to use the test's own run count`)
  return { seed, numRuns: runs, verbose: true, includeErrorInReport: true, ...(process.env.FC_PATH ? { path: process.env.FC_PATH } : {}) }
}
