import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  validateJsonApiStructure,
  cleanTables,
  createJsonApiDocument,
  assertResourceAttributes
} from './helpers/test-utils.js'
import { createVirtualFieldsApi } from './fixtures/api-configs.js'

import { createTestDatabase } from './helpers/test-database.js'
import { storageMode } from './helpers/storage-mode.js'

let database, knex

let api

describe('Virtual Fields Tests', () => {
  before(async () => {
    database = await createTestDatabase()
    knex = database.knex
    api = await createVirtualFieldsApi(knex)
  })

  after(async () => {
    try { await database?.close() } finally { storageMode.clearRegistry(knex) }
  })

  beforeEach(async () => {
    await cleanTables(knex, ['virtual_users', 'virtual_products'])
  })

  describe('Virtual field validation', () => {
    it('should accept virtual fields in POST request', async () => {
      const doc = createJsonApiDocument('users', {
        username: 'testuser',
        email: 'test@example.com',
        password: 'secret123',
        passwordConfirmation: 'secret123',
        termsAccepted: true
      })

      const result = await api.resources.users.post({
        document: doc,
        format: 'jsonapi'
      })

      // Validate response structure - POST returns single resource, not array
      validateJsonApiStructure(result)
      assert.equal(result.data.type, 'users')
      assert.ok(result.data.id)

      // Virtual fields should be returned in response
      assertResourceAttributes(result.data, {
        username: 'testuser',
        email: 'test@example.com',
        passwordConfirmation: 'secret123',
        termsAccepted: true
      })

      // Password should NOT be in response (security)
      assert.ok(!('password' in result.data.attributes))
    })

    it('should not store virtual fields in database', async () => {
      const doc = createJsonApiDocument('users', {
        username: 'testuser2',
        email: 'test2@example.com',
        password: 'secret456',
        passwordConfirmation: 'secret456',
        termsAccepted: false
      })

      const createResult = await api.resources.users.post({
        document: doc,
        format: 'jsonapi'
      })

      // Verify data was created
      const userId = createResult.data.id

      // Check database directly - virtual fields should not be stored
      const dbRecord = await knex('virtual_users').where('id', userId).first()
      assert.ok(dbRecord)
      assert.equal(dbRecord.username, 'testuser2')
      assert.equal(dbRecord.email, 'test2@example.com')
      assert.ok(dbRecord.password) // Password is stored

      // Virtual fields should NOT exist in database
      assert.ok(!('passwordConfirmation' in dbRecord))
      assert.ok(!('termsAccepted' in dbRecord))
    })

    it('should handle virtual fields in PATCH request', async () => {
      // Create a user first
      const createDoc = createJsonApiDocument('users', {
        username: 'patchuser',
        email: 'patch@example.com',
        password: 'oldpassword'
      })

      const createResult = await api.resources.users.post({
        document: createDoc,
        format: 'jsonapi'
      })

      const userId = createResult.data.id

      // Update with virtual field
      const patchDoc = {
        data: {
          type: 'users',
          id: userId,
          attributes: {
            password: 'newpassword',
            passwordConfirmation: 'newpassword'
          }
        }
      }

      const patchResult = await api.resources.users.patch({
        id: userId,
        document: patchDoc,
        format: 'jsonapi'
      })

      // Virtual field should be in response
      assert.equal(patchResult.data.attributes.passwordConfirmation, 'newpassword')
      // The hidden password the patch wrote is not
      assert.ok(!('password' in patchResult.data.attributes))

      // Check database - passwordConfirmation should not be stored
      const dbRecord = await knex('virtual_users').where('id', userId).first()
      assert.ok(!('passwordConfirmation' in dbRecord))
    })

    it('should respect sparse fieldsets with virtual fields on PATCH', async () => {
      // Create a user first
      const createDoc = createJsonApiDocument('users', {
        username: 'sparseuser',
        email: 'sparse@example.com',
        password: 'password123'
      })

      const createResult = await api.resources.users.post({
        document: createDoc,
        format: 'jsonapi'
      })

      const userId = createResult.data.id

      // Update with virtual field and request specific fields in response
      const patchDoc = {
        data: {
          type: 'users',
          id: userId,
          attributes: {
            email: 'newemail@example.com',
            passwordConfirmation: 'password123'
          }
        }
      }

      const patchResult = await api.resources.users.patch({
        id: userId,
        document: patchDoc,
        queryParams: {
          fields: {
            users: 'email,passwordConfirmation'
          }
        },
        format: 'jsonapi'
      })

      // Should only have requested fields
      assert.equal(Object.keys(patchResult.data.attributes).length, 2)
      assert.equal(patchResult.data.attributes.email, 'newemail@example.com')
      assert.equal(patchResult.data.attributes.passwordConfirmation, 'password123')

      // Other fields should not be present
      assert.ok(!('username' in patchResult.data.attributes))
    })

    it('leaves a hidden field out of a PATCH response even when the fieldset names it', async () => {
      const created = await api.resources.users.post({
        document: createJsonApiDocument('users', { username: 'hiddenuser', email: 'hidden@example.com', password: 'oldsecret' }),
        format: 'jsonapi'
      })
      const patchResult = await api.resources.users.patch({
        id: created.data.id,
        document: { data: { type: 'users', id: created.data.id, attributes: { password: 'newsecret' } } },
        queryParams: { fields: { users: 'username,password' } },
        format: 'jsonapi',
        returning: 'full'
      })
      assert.deepEqual(patchResult.data.attributes, { username: 'hiddenuser' })
      assert.equal((await knex('virtual_users').where('id', created.data.id).first()).password, 'newsecret')
    })

    it('should exclude virtual fields when not requested in sparse fieldsets', async () => {
      // Create a user
      const doc = createJsonApiDocument('users', {
        username: 'excludeuser',
        email: 'exclude@example.com',
        password: 'password123',
        passwordConfirmation: 'password123',
        termsAccepted: true
      })

      const createResult = await api.resources.users.post({
        document: doc,
        format: 'jsonapi'
      })

      const userId = createResult.data.id

      // Fetch with sparse fieldsets NOT including virtual fields
      const getResult = await api.resources.users.get({
        id: userId,
        queryParams: {
          fields: {
            users: 'username,email'
          }
        },
        format: 'jsonapi'
      })

      // Should only have requested fields
      assert.equal(Object.keys(getResult.data.attributes).length, 2)
      assert.equal(getResult.data.attributes.username, 'excludeuser')
      assert.equal(getResult.data.attributes.email, 'exclude@example.com')

      // Virtual fields should not be present
      assert.ok(!('passwordConfirmation' in getResult.data.attributes))
      assert.ok(!('termsAccepted' in getResult.data.attributes))
    })

    it('should handle PUT requests with virtual fields', async () => {
      // Create initial record
      const createDoc = createJsonApiDocument('users', {
        username: 'putuser',
        email: 'put@example.com',
        password: 'initialpass'
      })

      const createResult = await api.resources.users.post({
        document: createDoc,
        format: 'jsonapi'
      })

      const userId = createResult.data.id

      // Replace entire record with PUT, including virtual fields
      const putDoc = {
        data: {
          type: 'users',
          id: userId,
          attributes: {
            username: 'updateduser',
            email: 'updated@example.com',
            password: 'newpass',
            passwordConfirmation: 'newpass',
            termsAccepted: false
          }
        }
      }

      const putResult = await api.resources.users.put({
        id: userId,
        document: putDoc,
        format: 'jsonapi'
      })

      // Virtual fields should be in response
      assertResourceAttributes(putResult.data, {
        username: 'updateduser',
        email: 'updated@example.com',
        passwordConfirmation: 'newpass',
        termsAccepted: false
      })
      assert.ok(!('password' in putResult.data.attributes))

      // Check database - virtual fields should not be stored
      const dbRecord = await knex('virtual_users').where('id', userId).first()
      assert.equal(dbRecord.username, 'updateduser')
      assert.equal(dbRecord.email, 'updated@example.com')
      assert.ok(!('passwordConfirmation' in dbRecord))
      assert.ok(!('termsAccepted' in dbRecord))
    })
  })

  describe('Virtual fields vs computed fields', () => {
    it('should handle both virtual and computed fields correctly', async () => {
      // Create product with virtual fields
      const doc = createJsonApiDocument('products', {
        name: 'Test Product',
        price: 100,
        cost: 60,
        priceInCents: 10000,
        discountCode: 'SAVE20'
      })

      const result = await api.resources.products.post({
        document: doc,
        format: 'jsonapi'
      })

      // Check response
      assertResourceAttributes(result.data, {
        name: 'Test Product',
        price: 100,
        profitMargin: '40.00', // Computed field
        priceInCents: 10000,   // Virtual field
        discountCode: 'SAVE20' // Virtual field
      })

      // Cost should not be in response (normallyHidden)
      assert.ok(!('cost' in result.data.attributes))

      // Check database
      const dbRecord = await knex('virtual_products').where('id', result.data.id).first()
      assert.equal(dbRecord.name, 'Test Product')
      assert.equal(dbRecord.price, 100)
      assert.equal(dbRecord.cost, 60) // Cost is stored in DB

      // Neither virtual nor computed fields should be in DB
      assert.ok(!('profitMargin' in dbRecord))
      assert.ok(!('priceInCents' in dbRecord))
      assert.ok(!('discountCode' in dbRecord))
    })

    it('should calculate computed fields when no value for them is supplied', async () => {
      // Create product without trying to set computed field
      const doc = createJsonApiDocument('products', {
        name: 'Test Product 2',
        price: 200,
        cost: 50
      })

      const result = await api.resources.products.post({
        document: doc,
        format: 'jsonapi'
      })

      // Computed field should have calculated value
      assert.equal(result.data.attributes.profitMargin, '75.00')

      // Virtual fields were not provided, so they shouldn't be in response
      assert.ok(!('priceInCents' in result.data.attributes))
      assert.ok(!('discountCode' in result.data.attributes))
    })
  })
})
