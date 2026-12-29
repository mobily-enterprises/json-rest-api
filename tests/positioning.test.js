import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'
import { cleanTables } from './helpers/test-utils.js'
import { createPositioningApi } from './fixtures/api-configs.js'
import { PositioningPlugin } from '../plugins/core/rest-api-positioning-plugin.js'

let database, knex
// A configured API's tables, cleaned before each of its describe's tests
const tablesOf = prefix => ['categories', 'tasks', 'projects', 'items'].map(name => `${prefix}_${name}`)

// API instance that persists across tests
let api

describe('Positioning Plugin Tests', { timeout: 30000 }, () => {
  // IMPORTANT: before() runs ONCE for the entire test suite
  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    // Initialize API once
    api = await createPositioningApi(knex)

    // Install positioning plugin with default configuration
    await api.use(PositioningPlugin, {
      field: 'position',
      filters: ['category'], // Tasks will be grouped by category
      excludeResources: ['categories', 'projects', 'items'], // the resources without a position field or a category
      defaultPosition: 'last',
      autoIndex: true
    })
  })

  // IMPORTANT: after() cleans up resources
  after(async () => {
    try { await database?.close() } finally { storageMode.clearRegistry(knex) }
  })

  // IMPORTANT: beforeEach() cleans data but does NOT recreate API
  beforeEach(async () => {
    // Clean all tables - list ALL tables your tests use
    await cleanTables(knex, [
      'positioning_categories',
      'positioning_tasks',
      'positioning_projects',
      'positioning_items'
    ])
  })

  describe('Basic Positioning', () => {
    it('should add position field to first item automatically', async () => {
      // Create a category first
      const category = await api.resources.categories.post({ format: 'plain', data: { name: 'Work Tasks' } })

      // Create first task
      const result = await api.resources.tasks.post({ format: 'plain', data: { title: 'First Task', category: category.id } })

      assert.equal(result.title, 'First Task')
      // Should have position assigned
      assert.equal(result.position, 'a0', 'The first task gets the first position')
      assert.equal(typeof result.position, 'string')
    })

    it('should position items at the end by default', async () => {
      // Create a category
      const category = await api.resources.categories.post({ format: 'plain', data: { name: 'Test Category' } })

      // Create multiple tasks
      const task1 = await api.resources.tasks.post({ format: 'plain', data: { title: 'Task 1', category: category.id } })

      const task2 = await api.resources.tasks.post({ format: 'plain', data: { title: 'Task 2', category: category.id } })

      const task3 = await api.resources.tasks.post({ format: 'plain', data: { title: 'Task 3', category: category.id } })

      // Verify positions are in order
      const pos1 = task1.position
      const pos2 = task2.position
      const pos3 = task3.position

      assert(pos1 < pos2, 'Task 1 should be before Task 2')
      assert(pos2 < pos3, 'Task 2 should be before Task 3')
    })

    it('should maintain separate position sequences per filter group', async () => {
      // Create two categories
      const category1 = await api.resources.categories.post({ format: 'plain', data: { name: 'Category 1' } })
      const category2 = await api.resources.categories.post({ format: 'plain', data: { name: 'Category 2' } })

      // Create tasks in different categories
      const task1Cat1 = await api.resources.tasks.post({ format: 'plain', data: { title: 'Cat1 Task 1', category: category1.id } })

      const task1Cat2 = await api.resources.tasks.post({ format: 'plain', data: { title: 'Cat2 Task 1', category: category2.id } })

      const task2Cat1 = await api.resources.tasks.post({ format: 'plain', data: { title: 'Cat1 Task 2', category: category1.id } })

      // Positions should be independent per category
      assert.equal(task2Cat1.position, 'a1')

      // Task 2 in category 1 should be after task 1 in category 1
      assert(task1Cat1.position < task2Cat1.position)

      // Each category starts its own sequence, so both first tasks hold the first position
      assert.equal(task1Cat1.position, 'a0')
      assert.equal(task1Cat2.position, task1Cat1.position)
    })
  })

  describe('Positioning with beforeId', () => {
    it('should position item before specified id', async () => {
      // Create category
      const category = await api.resources.categories.post({ format: 'plain', data: { name: 'Test Category' } })

      // Create initial tasks
      const task1 = await api.resources.tasks.post({ format: 'plain', data: { title: 'Task 1', category: category.id } })

      const task2 = await api.resources.tasks.post({ format: 'plain', data: { title: 'Task 2', category: category.id } })

      // Create task that should go between 1 and 2
      const taskMiddle = await api.resources.tasks.post({ format: 'plain', data: { title: 'Middle Task', category: category.id, beforeId: task2.id } })

      // Verify positioning
      const pos1 = task1.position
      const posMiddle = taskMiddle.position
      const pos2 = task2.position

      assert(pos1 < posMiddle, 'Task 1 should be before Middle Task')
      assert(posMiddle < pos2, 'Middle Task should be before Task 2')
    })

    it('should position at beginning when beforeId is first item', async () => {
      // Create category
      const category = await api.resources.categories.post({ format: 'plain', data: { name: 'Test Category' } })

      // Create initial tasks
      const task1 = await api.resources.tasks.post({ format: 'plain', data: { title: 'Task 1', category: category.id } })

      const task2 = await api.resources.tasks.post({ format: 'plain', data: { title: 'Task 2', category: category.id } })

      // Create task at beginning
      const taskFirst = await api.resources.tasks.post({ format: 'plain', data: { title: 'First Task', category: category.id, beforeId: task1.id } })

      // Verify it's first
      const posFirst = taskFirst.position
      const pos1 = task1.position
      const pos2 = task2.position

      assert(posFirst < pos1, 'First Task should be before Task 1')
      assert(pos1 < pos2, 'Task 1 should be before Task 2')
    })
  })

  describe('Position Updates', () => {
    it('should reposition item when updated with beforeId', async () => {
      // Create category
      const category = await api.resources.categories.post({ format: 'plain', data: { name: 'Test Category' } })

      // Create three tasks
      await api.resources.tasks.post({ format: 'plain', data: { title: 'Task 1', category: category.id } })

      const task2 = await api.resources.tasks.post({ format: 'plain', data: { title: 'Task 2', category: category.id } })

      const task3 = await api.resources.tasks.post({ format: 'plain', data: { title: 'Task 3', category: category.id } })

      // Move task 3 before task 2
      await api.resources.tasks.patch({ id: task3.id, format: 'plain', data: { beforeId: task2.id } })

      // Get fresh data
      const { data: allTasks } = await api.resources.tasks.query({
        queryParams: {
          filters: { category: category.id },
          sort: ['position']
        }
      })

      // Verify order is now: Task 1, Task 3, Task 2
      assert.equal(allTasks[0].title, 'Task 1')
      assert.equal(allTasks[1].title, 'Task 3')
      assert.equal(allTasks[2].title, 'Task 2')
    })
  })

  describe('Manual Position Override', () => {
    it('should ignore manual position and use beforeId', async () => {
      // Create category
      const category = await api.resources.categories.post({ format: 'plain', data: { name: 'Test Category' } })

      // Create initial task
      const task1 = await api.resources.tasks.post({ format: 'plain', data: { title: 'Task 1', category: category.id } })

      // Create task with both manual position and beforeId
      const task2 = await api.resources.tasks.post({ format: 'plain', data: { title: 'Task 2', category: category.id, position: 'zzz', beforeId: task1.id } })

      // Manual position should be ignored, beforeId should work
      assert.notEqual(task2.position, 'zzz')
      assert(task2.position < task1.position) // Should be positioned before task1
    })
  })

  describe('Position Configuration', () => {
    let multiFilterApi

    before(async () => {
      multiFilterApi = await createPositioningApi(knex, {
        apiName: 'positioning-multi-filter-test',
        tablePrefix: 'pos_multi'
      })
      await multiFilterApi.use(PositioningPlugin, {
        field: 'position',
        filters: ['project', 'status'], // Multiple filters
        excludeResources: ['categories', 'tasks', 'projects'],
        defaultPosition: 'last'
      })
    })
    beforeEach(() => cleanTables(knex, tablesOf('pos_multi')))

    it('should handle multiple filter fields', async () => {
      // Create project
      const project = await multiFilterApi.resources.projects.post({ format: 'plain', data: { name: 'Multi Filter Project' } })

      // Create items with different statuses
      const item1Active = await multiFilterApi.resources.items.post({ format: 'plain', data: { name: 'Active Item 1', project: project.id, status: 'active' } })

      const item2Active = await multiFilterApi.resources.items.post({ format: 'plain', data: { name: 'Active Item 2', project: project.id, status: 'active' } })

      const item1Archived = await multiFilterApi.resources.items.post({ format: 'plain', data: { name: 'Archived Item 1', project: project.id, status: 'archived' } })

      // Active items should be in sequence
      assert(item1Active.position < item2Active.position)

      // The archived item starts its own sequence, at the same first position as active item 1
      assert.equal(item1Archived.position, item1Active.position)
    })
  })

  describe('Excluded Resources', () => {
    let excludeApi

    before(async () => {
      excludeApi = await createPositioningApi(knex, {
        apiName: 'positioning-exclude-test',
        tablePrefix: 'pos_exclude'
      })
      await excludeApi.use(PositioningPlugin, {
        field: 'position',
        filters: [],
        excludeResources: ['categories', 'projects'] // Exclude categories (and projects, which declare no position) from positioning
      })
    })
    beforeEach(() => cleanTables(knex, tablesOf('pos_exclude')))

    it('should not add positioning to excluded resources', async () => {
      // Create category - should not have position
      const category = await excludeApi.resources.categories.post({ format: 'plain', data: { name: 'Excluded Category' } })

      assert.equal(Object.hasOwn(category, 'position'), false, 'Category should not have position')

      // Create task - should have position
      const task = await excludeApi.resources.tasks.post({ format: 'plain', data: { title: 'Task with Position', category: category.id } })

      assert.equal(task.position, 'a0', 'Task should have position')
    })
  })

  describe('Query Ordering', () => {
    it('should allow sorting by position field', async () => {
      // Create category
      const category = await api.resources.categories.post({ format: 'plain', data: { name: 'Sort Test Category' } })

      // Create tasks in specific order
      const taskC = await api.resources.tasks.post({ format: 'plain', data: { title: 'C Task', category: category.id } })

      await api.resources.tasks.post({ format: 'plain', data: { title: 'A Task', category: category.id, beforeId: taskC.id } })

      await api.resources.tasks.post({ format: 'plain', data: { title: 'B Task', category: category.id, beforeId: taskC.id } })

      // Query with position sort
      const { data: sorted } = await api.resources.tasks.query({
        queryParams: {
          filters: { category: category.id },
          sort: ['position']
        }
      })

      // Should be in position order: A, B, C
      // Note: When both A and B are positioned before C, they maintain creation order
      assert.equal(sorted.length, 3)
      assert.equal(sorted[0].title, 'A Task')
      assert.equal(sorted[1].title, 'B Task')
      assert.equal(sorted[2].title, 'C Task')

      // Query with reverse position sort
      const { data: reverseSorted } = await api.resources.tasks.query({
        queryParams: {
          filters: { category: category.id },
          sort: ['-position']
        }
      })

      // Should be in reverse order: C, B, A
      assert.equal(reverseSorted[0].title, 'C Task')
      assert.equal(reverseSorted[1].title, 'B Task')
      assert.equal(reverseSorted[2].title, 'A Task')
    })
  })
})
