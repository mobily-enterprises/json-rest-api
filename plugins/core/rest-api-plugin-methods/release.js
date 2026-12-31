// @ts-check
/**
 * release
 * Runs the hook that tells plugins to release resources
 */
/** @param {import('../../../types/runtime.js').RuntimeArguments} args */
export async function releaseMethod ({ runHooks }) {
  await runHooks('release')
}
