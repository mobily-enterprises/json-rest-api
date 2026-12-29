// @ts-check
/** @import { DataWriteHelpers, DataReadHelpers } from '../storage/storage-types.js' */
/**
 * Missing-storage placeholders installed by RestApiPlugin.
 * Storage plugins replace these helpers. They are not a complete custom-backend
 * interface: resource operations also require transaction and query integration.
 * Earlier lifecycle validation may reject a call before one of these runs.
 * @satisfies {DataWriteHelpers<never, never> & DataReadHelpers<never>}
 */
export const defaultDataHelpers = {
  dataExists: async function (request) {
    throw new Error('No storage implementation for exists: install RestApiKnexPlugin or RestApiAnyapiKnexPlugin before adding resources')
  },

  dataGet: async function (request) {
    throw new Error('No storage implementation for get: install RestApiKnexPlugin or RestApiAnyapiKnexPlugin before adding resources')
  },

  dataGetMinimal: async function (request) {
    throw new Error('No storage implementation for getMinimal: install RestApiKnexPlugin or RestApiAnyapiKnexPlugin before adding resources')
  },

  dataQuery: async function (request) {
    throw new Error('No storage implementation for query: install RestApiKnexPlugin or RestApiAnyapiKnexPlugin before adding resources')
  },

  dataAggregate: async function (request) {
    throw new Error('No storage implementation for aggregate: install RestApiKnexPlugin or RestApiAnyapiKnexPlugin before adding resources')
  },

  dataPost: async function (request) {
    throw new Error('No storage implementation for post: install RestApiKnexPlugin or RestApiAnyapiKnexPlugin before adding resources')
  },

  dataPatch: async function (request) {
    throw new Error('No storage implementation for patch: install RestApiKnexPlugin or RestApiAnyapiKnexPlugin before adding resources')
  },

  dataPut: async function (request) {
    throw new Error('No storage implementation for put: install RestApiKnexPlugin or RestApiAnyapiKnexPlugin before adding resources')
  },

  dataDelete: async function (request) {
    throw new Error('No storage implementation for delete: install RestApiKnexPlugin or RestApiAnyapiKnexPlugin before adding resources')
  }
}
