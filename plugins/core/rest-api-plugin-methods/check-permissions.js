// @ts-check
/** @import { HookContext, PermissionHookContext } from '../../../types/hook-context.js' */
import { calledMethod } from '../../../lib/runtime/json-rest-api.js'

const STAGES = new Set(['request', 'record'])

/**
 * Run the resource permission hook with the originating operation context.
 * `stage: 'request'` is the method-level decision every method makes before it
 * answers anything that depends on the request's content or the stored data;
 * `'record'` (the default) is a later check that sees validated input or the
 * stored record.
 * @param {object} request
 * @param {Record<string, unknown>} request.context
 * @param {{ method: string, originalContext: HookContext, stage?: 'request' | 'record' }} request.params
 * @param {(name: 'checkPermissions') => unknown} request.runHooks
 */
export default async function checkPermissionsMethod ({ context, params, runHooks }) {
  const stage = params.stage ?? 'record'
  if (!STAGES.has(stage)) throw new TypeError(`checkPermissions stage must be 'request' or 'record', not ${String(stage)}`)
  const permissionContext = /** @satisfies {PermissionHookContext} */ ({
    method: params.method,
    originalContext: params.originalContext,
    stage,
  })
  Object.assign(context, permissionContext)
  // Not a hook-visible field: only a refusal's wording reads it.
  const asked = /** @type {any} */ (params)[calledMethod]
  if (asked !== undefined) /** @type {any} */ (context)[calledMethod] = asked

  await runHooks('checkPermissions')
}
