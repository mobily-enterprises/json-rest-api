import type { LibraryPlugin } from '../../types/runtime.js'

// Plugins mark per-record hooks batch-safe, or many-row writes refuse the resource.
export const BatchSafePlugin: LibraryPlugin<'batch-safe'> = {
  name: 'batch-safe',
  install ({ addHook }) {
    addHook('finishPost', 'notify', { batch: true }, () => {})
    addHook('finishPost', 'first', { beforeFunction: 'notify', batch: false }, () => {})
    addHook('finishPost', 'last', { afterFunction: 'notify' }, () => {})
    addHook('finishPost', 'plain', {}, () => {})
    // @ts-expect-error TS2322 batch is a boolean
    addHook('finishPost', 'wrong', { batch: 'yes' }, () => {})
    // @ts-expect-error TS2345 A hook takes at most one anchor
    addHook('finishPost', 'both', { beforeFunction: 'notify', afterFunction: 'notify' }, () => {})
  }
}
