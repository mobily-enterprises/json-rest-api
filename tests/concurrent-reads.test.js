import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { INDEPENDENT_READS_IN_FLIGHT, readTogether } from '../plugins/core/lib/querying/concurrent-reads.js'

// Reads that each record when they start and end, and end when released.
const recordedReads = (count, { fail = [] } = {}) => {
  const events = []
  let active = 0
  let peak = 0
  const pending = []
  const reads = Array.from({ length: count }, (_, index) => () => {
    events.push(`start ${index}`)
    peak = Math.max(peak, ++active)
    return new Promise((resolve, reject) => pending.push(() => {
      active--
      events.push(`end ${index}`)
      if (fail.includes(index)) reject(new Error(`read ${index} failed`))
      else resolve(`row ${index}`)
    }))
  })
  // Ends the started reads, latest first, until none is pending.
  const drain = async () => {
    for (;;) {
      await new Promise(resolve => setImmediate(resolve))
      if (!pending.length) return
      pending.pop()()
    }
  }
  return { reads, events, drain, peak: () => peak }
}

describe('Independent reads', () => {
  it(`keeps at most ${INDEPENDENT_READS_IN_FLIGHT} in flight, each result in the given order`, async () => {
    const { reads, drain, peak } = recordedReads(INDEPENDENT_READS_IN_FLIGHT + 3)
    const [results] = await Promise.all([readTogether(reads, undefined), drain()])
    assert.deepEqual(results, reads.map((_, index) => `row ${index}`))
    assert.equal(peak(), INDEPENDENT_READS_IN_FLIGHT)
  })

  it('throws the first failure in the given order, after every started read ended, and starts none after it', async () => {
    const { reads, events, drain } = recordedReads(INDEPENDENT_READS_IN_FLIGHT + 2, { fail: [1, 3] })
    const [outcome] = await Promise.all([readTogether(reads, undefined).then(() => null, error => error.message), drain()])
    // The latest started read ends first: read 3's failure comes before read 1's.
    assert.equal(outcome, 'read 1 failed')
    assert.deepEqual(events, ['start 0', 'start 1', 'start 2', 'start 3', 'end 3', 'end 2', 'end 1', 'end 0'])
  })

  it('runs them one after another, in order, on a transaction', async () => {
    const { reads, events, drain, peak } = recordedReads(3, { fail: [1] })
    const [outcome] = await Promise.all([readTogether(reads, { isTransaction: true }).then(() => null, error => error.message), drain()])
    assert.equal(outcome, 'read 1 failed')
    assert.deepEqual(events, ['start 0', 'end 0', 'start 1', 'end 1'])
    assert.equal(peak(), 1)
  })
})
