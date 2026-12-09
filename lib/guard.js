/**
 * Route fence for /api/dsh-workspace-local/*. Same three layers the official task
 * board uses (their semantics, our own implementation):
 *
 *  1. browser marker — sec-fetch-site: same-origin, or an Origin header, or
 *     the Host's `dsh-auth-*` browser-auth cookie. The desktop shell strips
 *     the first two but keeps the cookie; the phone tunnel redeems the token
 *     and re-issues inner-auth traffic from 127.0.0.1.
 *  2. loopback socket + Host header + no proxy headers, with origin equality.
 *  3. anything else is refused (403). A LAN-bound server therefore stays
 *     unusable to a bare curl on the network.
 *
 * @module lib/guard
 */

const BROWSER_AUTH_COOKIE_PREFIX = 'dsh-auth-'

const DIGITS = /^[0-9]+$/

/** dotted-quad in the 127/8 block, e.g. 127.0.0.1 or 127.0.0.42 */
function isDottedLoopback(value) {
  const parts = value.split('.')
  if (parts.length !== 4 || parts[0] !== '127') return false
  return parts.every(part => DIGITS.test(part) && Number(part) < 256)
}

/** @param {string} address */
function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false
  if (address === '::1' || address === 'localhost') return true
  const mapped = address.startsWith('::ffff:') ? address.slice(7) : address
  return isDottedLoopback(mapped)
}

/** @param {string} hostname */
export function isLoopbackHostname(hostname) {
  const lower = String(hostname).toLowerCase()
  if (lower === 'localhost' || lower === '[::1]' || lower === '::1') return true
  return isDottedLoopback(lower)
}

/** Host header → hostname, IPv6 brackets honoured. */
function hostnameOfHostHeader(host) {
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    return end === -1 ? host : host.slice(0, end + 1)
  }
  return host.split(':')[0]
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
function browserSameOriginMarker(req) {
  if (req.headers['sec-fetch-site'] === 'same-origin') return true
  if (typeof req.headers.origin === 'string') return true
  const cookie = req.headers.cookie
  if (typeof cookie !== 'string') return false
  return cookie.split(';').some(segment => segment.trim().startsWith(BROWSER_AUTH_COOKIE_PREFIX))
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
function isLoopbackRequest(req) {
  if (req.socket === undefined) return false
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false
  const host = req.headers.host
  if (typeof host !== 'string') return false
  if (!isLoopbackHostname(hostnameOfHostHeader(host))) return false
  // Forwarded requests are never "loopback": a proxy must not launder a remote
  // client into the local control plane.
  if (typeof req.headers['cf-connecting-ip'] === 'string') return false
  if (typeof req.headers['x-forwarded-for'] === 'string') return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/**
 * The full fence: marker first (rejects bare curl), then the loopback check.
 * @param {import('node:http').IncomingMessage} req
 */
export function isTrustedWorkspaceRequest(req) {
  if (!browserSameOriginMarker(req)) return false
  return isLoopbackRequest(req)
}
