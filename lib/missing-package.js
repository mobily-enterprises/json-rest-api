/**
 * Refuses a plugin whose optional peer failed to import. Only a peer that is not
 * found is reported as not installed; any other failure (a broken or incompatible
 * install) names its own message, and the import error stays the cause.
 * @param {string} packageName @param {string} pluginName @param {string} [description] @param {unknown} [cause]
 */
export function throwMissingPackage (packageName, pluginName, description = '', cause) {
  const options = cause === undefined ? undefined : { cause }
  if (cause !== undefined && !isNotFound(cause, packageName)) {
    const message = /** @type {{ message?: unknown }} */ (cause)?.message
    throw new Error(`Plugin '${pluginName}' could not load '${packageName}': ${typeof message === 'string' ? message : String(cause)}`, options)
  }
  throw new Error(`Plugin '${pluginName}' requires '${packageName}'. Install it with npm install ${packageName}. ${description}`, options)
}

// Node names the specifier it could not find: "Cannot find package 'busboy' imported from ...".
/** @param {unknown} error @param {string} packageName */
function isNotFound (error, packageName) {
  const { code, message } = /** @type {{ code?: unknown, message?: unknown }} */ (error ?? {})
  return code === 'ERR_MODULE_NOT_FOUND' && typeof message === 'string' && message.includes(`'${packageName}'`)
}
