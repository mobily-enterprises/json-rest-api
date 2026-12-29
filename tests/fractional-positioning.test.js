import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { rebalancePositions, isValidPosition, getUnpositionedItems, assignInitialPositions } from '../plugins/core/lib/fractional-positioning.js'

// Pure fractional-key helpers: no database.
describe('Position Rebalancing', () => {
  it('should detect when positions need rebalancing', () => {
    // Create items with increasingly long position strings
    const items = [
      { id: 1, name: 'Item 1', position: 'a0' },
      { id: 2, name: 'Item 2', position: 'a0V' },
      { id: 3, name: 'Item 3', position: 'a0VV' },
      { id: 4, name: 'Item 4', position: 'a0VVV' },
      { id: 5, name: 'Item 5', position: 'a0VVVV' },
      { id: 6, name: 'Item 6', position: 'a0VVVVV' },
      { id: 7, name: 'Item 7', position: 'a0VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' } // 51 chars
    ]

    // Test with default threshold (50)
    const rebalanced = rebalancePositions(items, 'position', 50)

    // Should have rebalanced because item 7 exceeds threshold
    assert.notEqual(rebalanced[6].position, items[6].position)

    // All positions should be shorter after rebalancing
    for (const item of rebalanced) {
      assert(item.position.length <= 50)
    }

    // Order should be preserved
    for (let i = 1; i < rebalanced.length; i++) {
      assert(rebalanced[i - 1].position < rebalanced[i].position)
    }
  })

  it('should not rebalance when not needed', async () => {
    const items = [
      { id: 1, name: 'Item 1', position: 'a0' },
      { id: 2, name: 'Item 2', position: 'a1' },
      { id: 3, name: 'Item 3', position: 'a2' },
      { id: 4, name: 'Item 4', position: 'a3' }
    ]

    const result = rebalancePositions(items, 'position', 50)

    // Should return same items (no rebalancing needed)
    assert.deepEqual(result, items)
  })

  it('should handle position validation', () => {
    // Valid positions
    assert(isValidPosition('a0'))
    assert(isValidPosition('Zz'))
    assert(isValidPosition('a0V'))
    assert(isValidPosition('a0ABC123xyz'))

    // Invalid positions
    assert(!isValidPosition(''))
    assert(!isValidPosition(null))
    assert(!isValidPosition(undefined))
    assert(!isValidPosition('a-0')) // Contains hyphen
    assert(!isValidPosition('a_0')) // Contains underscore
    assert(!isValidPosition('a 0')) // Contains space
    assert(!isValidPosition('!@#')) // Special characters
    assert(!isValidPosition(123)) // Not a string
    assert(!isValidPosition('ABC123xyz')) // Incomplete fractional integer part
    assert(!isValidPosition('a00')) // Fractional parts cannot end in zero
    assert(!isValidPosition('123')) // Fractional keys require a letter prefix
  })

  it('should identify unpositioned items', () => {
    const items = [
      { id: 1, name: 'Item 1', position: 'a0' },
      { id: 2, name: 'Item 2', position: null },
      { id: 3, name: 'Item 3', position: 'a1' },
      { id: 4, name: 'Item 4', position: '' },
      { id: 5, name: 'Item 5', position: undefined },
      { id: 6, name: 'Item 6', position: 'invalid-position' }
    ]

    const unpositioned = getUnpositionedItems(items, 'position')

    assert.equal(unpositioned.length, 4)
    assert.equal(unpositioned[0].id, 2)
    assert.equal(unpositioned[1].id, 4)
    assert.equal(unpositioned[2].id, 5)
    assert.equal(unpositioned[3].id, 6)
  })

  it('should assign initial positions to unpositioned items', () => {
    const items = [
      { id: 1, name: 'Item 1', position: 'a0' },
      { id: 2, name: 'Item 2', position: null },
      { id: 3, name: 'Item 3', position: 'a2' },
      { id: 4, name: 'Item 4', position: '' },
      { id: 5, name: 'Item 5', position: 'a3' }
    ]

    const result = assignInitialPositions(items, 'position', 'id')

    assert.equal(result.length, 5)

    // Previously positioned items should keep their positions
    const item1 = result.find(i => i.id === 1)
    assert.equal(item1.position, 'a0')

    const item3 = result.find(i => i.id === 3)
    assert.equal(item3.position, 'a2')

    const item5 = result.find(i => i.id === 5)
    assert.equal(item5.position, 'a3')

    // Unpositioned items should have valid positions
    const item2 = result.find(i => i.id === 2)
    assert(isValidPosition(item2.position))
    assert(item2.position > 'a3') // Should be after last positioned item

    const item4 = result.find(i => i.id === 4)
    assert(isValidPosition(item4.position))
    assert(item4.position > item2.position) // Should be after item2
  })
})

describe('Position helpers order their input', () => {
  it('rebalances by current position, not input order', () => {
    const items = [
      { id: 3, position: 'a0VV' },
      { id: 1, position: 'a0' },
      { id: 7, position: `a0${'V'.repeat(50)}` },
      { id: 2, position: 'a0V' }
    ]
    const rebalanced = rebalancePositions(items, 'position', 50)
    assert.deepEqual(rebalanced.map(item => [item.id, item.position]), [[1, 'a0'], [2, 'a1'], [3, 'a2'], [7, 'a3']])
  })

  // Guide 31 documents the threshold: below it the call returns its input untouched.
  it('rebalances only when a key is longer than maxLength (default 50), and always with maxLength 0', () => {
    const items = [{ id: 1, position: 'a0V' }, { id: 2, position: `a0${'V'.repeat(48)}` }]
    assert.equal(rebalancePositions(items, 'position'), items)
    assert.deepEqual(rebalancePositions([...items, { id: 3, position: `a0${'V'.repeat(49)}` }], 'position').map(item => item.position), ['a0', 'a1', 'a2'])
    assert.deepEqual(rebalancePositions(items, 'position', 0).map(item => [item.id, item.position]), [[1, 'a0'], [2, 'a1']])
  })

  it('appends unpositioned items after the highest position, in orderByField order', () => {
    const items = [
      { id: 1, position: 'a0' },
      { id: 5, position: null },
      { id: 3, position: 'a2' },
      { id: 4, position: '' },
      { id: 2, position: 'a1' }
    ]
    const result = assignInitialPositions(items, 'position', 'id')
    assert.deepEqual(result.map(item => [item.id, item.position]), [[1, 'a0'], [3, 'a2'], [2, 'a1'], [4, 'a3'], [5, 'a4']])
  })
})
