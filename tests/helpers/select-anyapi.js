// Runs the given test files on AnyAPI storage, as `npm run test:anyapi -- <files>` does, for the Stack's named-file checks:
// node --import ./tests/helpers/select-anyapi.js --test <files>
process.env.JSON_REST_API_STORAGE = 'anyapi'
