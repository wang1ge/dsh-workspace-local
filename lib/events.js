/**
 * Host event wiring for the workspace service (feature 1).
 *
 * The Host Event catalog declares these as **positional** signals, not object
 * payloads:
 *
 *   'api-session/status'(sessionId: SessionId, running: boolean): void
 *   'api-session/removed'(sessionId: SessionId): void
 *
 * Reading `event.sessionId` from the first argument therefore yields undefined
 * forever — which is exactly why the first shipped build never detected a
 * finished session. Both shapes are accepted here so a future payload change
 * cannot silently disable the feature again.
 *
 * @module lib/events
 */

/**
 * @param {unknown} first first listener argument
 * @param {unknown} second second listener argument
 * @returns {{ sessionId: string, running: boolean } | null}
 */
export function readStatusSignal(first, second) {
  if (first !== null && typeof first === 'object') {
    const value = /** @type {{ sessionId?: unknown, running?: unknown }} */ (first)
    if (typeof value.sessionId === 'string' && value.sessionId !== '') {
      return { sessionId: value.sessionId, running: value.running === true }
    }
    return null
  }
  if (typeof first !== 'string' || first === '') return null
  return { sessionId: first, running: second === true }
}

/**
 * @param {unknown} first first listener argument
 * @returns {string | null}
 */
export function readRemovedSignal(first) {
  if (first !== null && typeof first === 'object') {
    const value = /** @type {{ sessionId?: unknown }} */ (first)
    return typeof value.sessionId === 'string' && value.sessionId !== '' ? value.sessionId : null
  }
  if (typeof first !== 'string' || first === '') return null
  return first
}

/**
 * @param {any} on host `ctx.on`
 * @param {{ onSessionStatus: (value: { sessionId: string, running: boolean }) => void, onSessionRemoved: (sessionId: string) => void }} service
 * @returns {Array<() => void>} disposers
 */
export function bindHostEvents(on, service) {
  const disposers = []

  disposers.push(on('api-session/status', (first, second) => {
    const signal = readStatusSignal(first, second)
    if (signal === null) return
    service.onSessionStatus(signal)
  }))

  disposers.push(on('api-session/removed', (first) => {
    const sessionId = readRemovedSignal(first)
    if (sessionId === null) return
    service.onSessionRemoved(sessionId)
  }))

  return disposers
}

/**
 * Placement for the two attention waterfalls — keep us at the head of the chain.
 *
 * Both events are Cordis waterfalls: listeners run in registration order and a
 * listener that returns without calling `next()` ends the chain for everyone
 * behind it. The web client's own answerer (`@deepseek-ai/dsh-api-remotes`,
 * shipped in the base/web-app bundles that load before any profile plugin)
 * does exactly that — its `forwardWaterfall` resolves with the browser's answer
 * and never calls `next()`:
 *
 * ```js
 * resolve: (outcome) => {
 *   if (outcome.kind === 'result') { settled.resolve(outcome.value); return }
 *   Promise.resolve().then(next)...
 * }
 * ```
 *
 * Registered normally we therefore sat behind it and were never called: the
 * shipped log held 0 `attention-*` entries while `session-ended` wakes
 * succeeded. `prepend` unshifts the hook to the front of the list (Cordis event
 * kernel `register()`: `options.prepend ? 'unshift' : 'push'`), so we wake the
 * window first and then hand the request down the chain untouched. `global`
 * additionally keeps the hook visible if this plugin is ever mounted from a
 * scope-tagged context (`hook.global || !filter || filter.call(thisArg, hook.ctx)`).
 */
const ATTENTION_HOOK_OPTIONS = { prepend: true, global: true }

/**
 * Bind the "the agent needs a human" waterfalls.
 *
 * Both are waterfalls: the handler MUST call `next()` (returning its value) or
 * it owns the decision and the request stalls forever. We never decide, we only
 * look at the request and wake the window in the background.
 *
 * @param {(name: string, handler: (...args: any[]) => unknown, options?: object) => () => void} on
 *   host `ctx.on`; the hook options travel through it so `prepend` survives
 * @param {{ onAttention: (reason: string) => unknown }} service
 * @param {{ log?: (message: string) => void }} [options]
 * @returns {Array<() => void>} disposers
 */
export function bindAttentionEvents(on, service, options = {}) {
  const disposers = []
  const wake = (reason) => {
    try {
      void service.onAttention(reason)
    } catch (error) {
      options.log?.(`attention wake failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  for (const [name, reason] of [['approval/request', 'approval'], ['user-questions/request', 'question']]) {
    try {
      disposers.push(on(name, (...args) => {
        const next = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null
        wake(reason)
        return next ? next() : undefined
      }, ATTENTION_HOOK_OPTIONS))
    } catch (error) {
      options.log?.(`cannot bind ${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return disposers
}