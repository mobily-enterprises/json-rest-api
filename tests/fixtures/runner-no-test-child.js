import { describe, it } from 'node:test'

// A file whose only suite is skipped: a run given it alone runs no test, and the runner must refuse it.
describe('a suite that never runs', { skip: 'the runner must refuse a run that runs no test' }, () => {
  it('is never run', () => {})
})
