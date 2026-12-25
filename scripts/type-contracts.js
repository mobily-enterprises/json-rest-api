// Negative type contracts, pinned. tsc accepts a `@ts-expect-error` line whatever error follows it, so a
// contract that starts failing for another reason (a typo, a wrong import) stops guarding its declaration
// unseen. Here each such comment names the diagnostic code it expects (`// @ts-expect-error TS2554 why`),
// the comments are switched off, and the error must be exactly that code on the next line, with no error
// anywhere else.
import path from 'node:path'
import ts from 'typescript'

const EXPECT = /@ts-expect-error(?:[ \t]+TS(\d+)\b)?/

function expectedErrors (source) {
  return source.split('\n').flatMap((line, index) => {
    const match = line.match(EXPECT)
    return match ? [{ comment: index + 1, line: index + 2, code: match[1] ? Number(match[1]) : undefined }] : []
  })
}

// Problems with the negative contracts in `files` (absolute paths) of a program over `rootNames`; empty when
// every pinned line fails with its code and nothing else fails.
export function negativeContractProblems ({ rootNames, options, files }) {
  const pinned = new Set(files.map(file => path.resolve(file)))
  const host = ts.createCompilerHost(options)
  const read = host.readFile.bind(host)
  const sources = new Map()
  host.readFile = file => {
    const source = read(file)
    if (source === undefined || !pinned.has(path.resolve(file))) return source
    sources.set(path.resolve(file), source)
    return source.replace(/@ts-expect-error/g, 'expected-error-disabled')
  }
  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram(rootNames, options, host))
  const found = new Map()
  const problems = []
  const where = (file, line) => `${path.relative(process.cwd(), file)}:${line}`
  for (const diagnostic of diagnostics) {
    const text = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')
    if (!diagnostic.file || diagnostic.start === undefined) {
      problems.push(`TS${diagnostic.code}: ${text}`)
      continue
    }
    const file = path.resolve(diagnostic.file.fileName)
    const line = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1
    const key = `${file}:${line}`
    if (!found.has(key)) found.set(key, [])
    found.get(key).push({ code: diagnostic.code, text, file, line })
  }
  const expectedKeys = new Set()
  let count = 0
  for (const file of pinned) {
    const source = sources.get(file) ?? read(file)
    for (const expected of expectedErrors(source ?? '')) {
      count++
      const key = `${file}:${expected.line}`
      expectedKeys.add(key)
      const got = found.get(key) ?? []
      if (expected.code === undefined) {
        problems.push(`${where(file, expected.comment)}: @ts-expect-error names no diagnostic code (got ${got.map(error => `TS${error.code}`).join(', ') || 'none'})`)
      } else if (!got.length) {
        problems.push(`${where(file, expected.line)}: expected TS${expected.code}, got none`)
      } else if (!got.some(error => error.code === expected.code)) {
        problems.push(`${where(file, expected.line)}: expected TS${expected.code}, got ${got.map(error => `TS${error.code} ${error.text}`).join('; ')}`)
      }
    }
  }
  for (const [key, errors] of found) {
    if (expectedKeys.has(key)) continue
    for (const error of errors) problems.push(`${where(error.file, error.line)}: unexpected TS${error.code} ${error.text}`)
  }
  return { problems, count }
}
