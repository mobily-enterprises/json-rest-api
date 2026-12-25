// The tsconfig program again, with the type-contract fixtures' negative lines pinned to their codes
// (scripts/type-contracts.js). Run by `npm run typecheck` after tsc.
import path from 'node:path'
import ts from 'typescript'
import { negativeContractProblems } from './type-contracts.js'

const config = ts.getParsedCommandLineOfConfigFile(path.resolve('tsconfig.json'), {}, {
  ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')) }
})
const contracts = path.resolve('tests/types') + path.sep
const files = config.fileNames.filter(file => path.resolve(file).startsWith(contracts))
const { problems, count } = negativeContractProblems({ rootNames: config.fileNames, options: { ...config.options, noEmit: true }, files })
if (problems.length) {
  console.error(`Type contracts: ${problems.length} problem(s) in ${count} negative check(s):\n${problems.join('\n')}`)
  process.exit(1)
}
console.log(`Type contracts passed: ${count} negative checks in ${files.length} files, each failing with its pinned code`)
