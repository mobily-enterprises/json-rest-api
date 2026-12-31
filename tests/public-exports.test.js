import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import * as entry from '../index.js'

const declaredPlugin = /export const (\w+): LibraryPlugin<'([^']+)'>/g

describe('Public exports', () => {
  it("every exported plugin's runtime name matches its declared name", async () => {
    const declarations = [...(await readFile(new URL('../index.d.ts', import.meta.url), 'utf8')).matchAll(declaredPlugin)]
    assert.equal(declarations.length, 12)
    for (const [, exportName, pluginName] of declarations) {
      assert.equal(entry[exportName]?.name, pluginName, exportName)
      assert.equal(typeof entry[exportName].install, 'function', exportName)
    }
    const runtimePlugins = Object.keys(entry).filter(name => typeof entry[name]?.install === 'function').sort()
    assert.deepEqual(runtimePlugins, declarations.map(([, exportName]) => exportName).sort())
  })

  for (const [file, exportName, pluginName, load] of [
    ['plugins/core/bulk-operations-plugin', 'BulkOperationsPlugin', 'bulk-operations', () => import('../plugins/core/bulk-operations-plugin.js')],
    ['plugins/core/rest-api-positioning-plugin', 'PositioningPlugin', 'positioning', () => import('../plugins/core/rest-api-positioning-plugin.js')]
  ]) {
    it(`declares the path-imported ${exportName} with its runtime name`, async () => {
      const declaration = await readFile(new URL(`../${file}.d.ts`, import.meta.url), 'utf8')
      assert.deepEqual([...declaration.matchAll(declaredPlugin)].map(([, name, plugin]) => [name, plugin]), [[exportName, pluginName]])
      const runtime = await load()
      assert.equal(runtime[exportName].name, pluginName)
    })
  }
})
