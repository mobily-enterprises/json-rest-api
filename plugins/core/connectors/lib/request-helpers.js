/**
 * Helper functions for HTTP request context creation
 * Used by the Express and Fastify connectors
 */

/**
 * Copy HTTP header fields, including repeated-value arrays, for a separate view.
 * @param {import('node:http').IncomingHttpHeaders} [headers]
 * @returns {import('node:http').IncomingHttpHeaders}
 */
export function cloneRequestHeaders (headers = {}) {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, Array.isArray(value) ? [...value] : value]))
}

/**
 * The client address as the framework reports it. Express `req.ip` and Fastify
 * `request.ip` read forwarding headers only when the host trusts its proxy
 * (`trust proxy`, `trustProxy`); a client can send any of those headers.
 * @param {Object} req - The request object
 * @returns {string} The client IP address
 */
export function getClientIP (req) {
  return req.ip || req.socket?.remoteAddress || 'unknown'
}

/**
 * Whether the request arrived over HTTPS, as the framework reports it (proxy
 * trust applies as for the address).
 * @param {Object} req - The request object
 * @returns {boolean} True if the request is secure
 */
export function isSecure (req) {
  if (typeof req.secure === 'boolean') return req.secure
  if (typeof req.protocol === 'string') return req.protocol === 'https'
  return req.socket?.encrypted === true
}

/**
 * Get the hostname from the request
 * @param {Object} req - The request object
 * @returns {string} The hostname
 */
export function getHostname (req) {
  // Express-specific property
  if (req.hostname) {
    return req.hostname
  }

  // Check Host header
  const hostHeader = req.headers.host
  if (hostHeader) {
    // Remove port if present
    const colonIndex = hostHeader.indexOf(':')
    return colonIndex === -1 ? hostHeader : hostHeader.substring(0, colonIndex)
  }

  // Fall back
  return 'localhost'
}

/**
 * Get the port from the request
 * @param {Object} req - The request object
 * @returns {number|null} The port number or null
 */
export function getPort (req) {
  // Check Host header for port
  const hostHeader = req.headers.host
  if (hostHeader) {
    const colonIndex = hostHeader.indexOf(':')
    if (colonIndex !== -1) {
      const port = parseInt(hostHeader.substring(colonIndex + 1), 10)
      if (!isNaN(port)) {
        return port
      }
    }
  }

  // Check connection local port
  if (req.connection?.localPort) {
    return req.connection.localPort
  }

  if (req.socket?.localPort) {
    return req.socket.localPort
  }

  // Default ports based on protocol
  return isSecure(req) ? 443 : 80
}

/**
 * Parse cookies from cookie header string
 * @param {string} cookieString - The cookie header value
 * @returns {Object} Parsed cookies as key-value pairs
 */
export function parseCookies (cookieString) {
  const cookies = {}

  if (!cookieString || typeof cookieString !== 'string') {
    return cookies
  }

  // Split by semicolons and parse each cookie
  cookieString.split(';').forEach(cookie => {
    const trimmedCookie = cookie.trim()
    if (trimmedCookie) {
      const eqIndex = trimmedCookie.indexOf('=')
      if (eqIndex !== -1) {
        const name = trimmedCookie.substring(0, eqIndex).trim()
        const value = trimmedCookie.substring(eqIndex + 1).trim()
        if (name) {
          // Remove quotes if present
          cookies[name] = value.replace(/^"(.*)"$/, '$1')
        }
      }
    }
  })

  return cookies
}

/**
 * Find the request token and where it came from
 * @param {Object} req - The request object
 * @returns {{ token: string|null, tokenSource: 'header'|'cookie'|undefined }}
 */
export function findRequestToken (req) {
  // Check Authorization header for Bearer token
  const authHeader = req.headers.authorization || req.headers.Authorization
  if (authHeader && typeof authHeader === 'string') {
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i)
    if (bearerMatch) {
      return { token: bearerMatch[1], tokenSource: 'header' }
    }
  }

  // Check cookies for session token (Auth.js pattern); a browser sends these with cross-site requests too.
  const cookies = parseCookies(req.headers.cookie || '')
  const cookieToken = cookies['__Secure-authjs.session-token'] || cookies['authjs.session-token']
  if (cookieToken) {
    return { token: cookieToken, tokenSource: 'cookie' }
  }

  return { token: null, tokenSource: undefined }
}

/**
 * Extract token from request based on common patterns
 * @param {Object} req - The request object
 * @returns {string|null} The extracted token or null
 */
export function extractToken (req) {
  return findRequestToken(req).token
}

/**
 * Create a context object for the request
 * @param {Object} req - The request object
 * @param {Object} res - The response object
 * @param {string} source - The source connector ('express' or 'fastify')
 * @returns {Object} The context object
 */
export function createContext (req, res, source) {
  const context = {
    source,
    auth: {
      userId: null,
      claims: null
    },
    request: {
      ip: getClientIP(req),
      userAgent: req.headers['user-agent'] || null,
      protocol: isSecure(req) ? 'https' : 'http',
      hostname: getHostname(req),
      port: getPort(req),
      method: req.method,
      path: req.url || req.path,
      headers: req.headers,
      cookies: parseCookies(req.headers.cookie || ''),
      ...findRequestToken(req)
    },
    raw: { req, res },
    handled: false,
    rejection: null
  }

  // Add reject function
  context.reject = (status, message, details = {}) => {
    context.handled = true
    context.rejection = {
      status,
      message,
      ...details
    }
  }

  return context
}
