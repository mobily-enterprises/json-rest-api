import { it } from 'node:test'

// Prints whether a variable the runner's caller planted reached the test process.
it('reports the planted variable', () => {
  console.log(`ENVIRONMENT_PROBE=${process.env.JRA_PROBE_SECRET ?? 'absent'}`)
})
