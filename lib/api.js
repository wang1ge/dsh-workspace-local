/**
 * Web routes for dsh-workspace-local: state / action / events (SSE).
 * Shape mirrors the official task board family so the browser half can reuse
 * its battle-tested fetch/EventSource patterns, including document-relative
 * paths (no leading slash client-side — <base href="./"> deployments #1707).
 *
 * @module lib/api
 */

import { isTrustedWorkspaceRequest } from './guard.js'

const BODY_LIMIT = 256 * 1024
const HEARTBEAT_MS = 15_000

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} code
 * @param {unknown} value
 */
function writeJson(res, code, value) {
  const body = JSON.stringify(value)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > BODY_LIMIT) throw new Error('body-too-large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * Build the route list for ctx.webServer.register.
 * @param {import('./service.js').WorkspaceService} service
 */
export function makeWorkspaceRoutes(service) {
  /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
  const guard = (req, res) => {
    if (isTrustedWorkspaceRequest(req)) return true
    writeJson(res, 403, { ok: false, error: 'forbidden' })
    return false
  }

  const state = {
    kind: 'exact',
    path: '/api/dsh-workspace-local/state',
    handler: (req, res) => {
      if (req.method !== 'GET') return writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
      if (!guard(req, res)) return
      writeJson(res, 200, service.snapshot())
    },
  }

  const action = {
    kind: 'exact',
    path: '/api/dsh-workspace-local/action',
    handler: async (req, res) => {
      if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
      if (!guard(req, res)) return
      if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        return writeJson(res, 415, { ok: false, error: 'json-required' })
      }
      try {
        const body = await readBody(req)
        // await: most actions are synchronous, but testWake waits for the FFI
        // attempt so the page can report which method worked.
        const result = await service.apply(body?.action ?? body)
        if (result.ok) writeJson(res, 200, { ...result, state: service.snapshot() })
        else writeJson(res, 400, result)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        writeJson(res, message === 'body-too-large' ? 413 : 400, { ok: false, error: message })
      }
    },
  }

  const events = {
    kind: 'exact',
    path: '/api/dsh-workspace-local/events',
    handler: (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405)
        res.end()
        return
      }
      if (!guard(req, res)) return
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      const push = event => {
        res.write(`data: ${JSON.stringify(event)}\n\n`)
      }
      const unsubscribe = service.subscribe(push)
      const heartbeat = setInterval(() => { res.write(': ping\n\n') }, HEARTBEAT_MS)
      heartbeat.unref?.()
      const close = () => {
        clearInterval(heartbeat)
        unsubscribe()
      }
      req.once('close', close)
      res.once('close', close)
      push({ type: 'snapshot', payload: service.snapshot(), revision: service.revision })
    },
  }

  return [state, action, events]
}
