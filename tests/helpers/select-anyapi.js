// Runs the given test files on AnyAPI storage, as `npm run test:anyapi` runs them all:
// node --import ./tests/helpers/select-anyapi.js --test <files>
process.env.JSON_REST_API_STORAGE = 'anyapi'
