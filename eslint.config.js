import neostandard from 'neostandard'

export default [
  ...neostandard({
    ignores: ['node_modules/**', 'docs/**', 'examples/**', 'old/**', '.opencode/**', '.worktrees/**']
  }),
  {
    files: ['index.js'],
    rules: {
      'import-x/export': 'off'
    }
  },
  // Library code reports through the API's logger, never the console of the application that hosts it.
  {
    files: ['index.js', 'lib/**/*.js', 'plugins/**/*.js'],
    rules: {
      'no-console': 'error'
    }
  }
]
