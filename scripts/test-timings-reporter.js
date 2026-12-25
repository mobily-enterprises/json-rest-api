// A node:test reporter that writes one JSON document: every completed test with its file, the titles
// of its suites, its outcome and its time. scripts/run-tests.js and scripts/test-databases.js read it
// to print the slowest tests and to check what a name-pattern selection ran.
import path from 'node:path'

// node:test loads a custom reporter from its default export.
export default async function * timings (source) {
  const open = new Map()
  const tests = []
  const flatten = (node, titles, file) => {
    const titlesHere = [...titles, node.name]
    if (node.kind === 'suite') for (const child of node.children) flatten(child, titlesHere, file)
    else tests.push({ file, titles: titlesHere, outcome: node.outcome, durationMs: node.durationMs, ...(node.wrapper ? { wrapper: true } : {}) })
  }
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue
    const file = data.file ?? ''
    const pending = open.get(file) ?? []
    open.set(file, pending)
    // A suite completes after its children, so the nodes deeper than it that are still open are its own.
    const children = []
    while (pending.length && pending.at(-1).nesting > data.nesting) children.unshift(pending.pop())
    const outcome = type === 'test:fail' ? 'fail' : data.skip !== undefined ? 'skip' : data.todo !== undefined ? 'todo' : 'pass'
    const node = { name: data.name, nesting: data.nesting, kind: data.details?.type === 'suite' ? 'suite' : 'test', outcome, durationMs: data.details?.duration_ms ?? 0, children }
    // A file that reports no test of its own (it failed to load, or ran none) is reported as one test named after it.
    if (data.nesting === 0 && file && path.resolve(data.name) === path.resolve(file)) node.wrapper = true
    if (data.nesting === 0) flatten(node, [], file)
    else pending.push(node)
  }
  for (const [file, pending] of open) for (const node of pending) flatten(node, [], file)
  yield `${JSON.stringify({ tests })}\n`
}
