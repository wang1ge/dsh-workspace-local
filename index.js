/**
 * dsh-workspace-local — Host half.
 *
 * Two independently switchable features, all runtime state in
 * `dshHome()/dsh-workspace-local/*.json` (edited through the UI page,
 * mirrored by SSE to every client):
 *
 *  1. auto-return: on `api-session/status` flipping a session to idle,
 *     broadcast `session-ended` (the browser half switches back to the
 *     conversation panel + notification) and, when the last session ends,
 *     wake the DSH desktop window via koffi P/Invoke (lib/native.js).
 *  2. sleep task: when every session is idle for `graceMinutes` (default 5),
 *     fire the configured power action (shutdown by default, dry-run by
 *     default).
 *
 * Scheduled tasks now live in their own plugin (dsh-workplan-local): moving
 * them out keeps each bundle small and lets them be installed, switched off
 * or debugged on their own.
 *
 * The row mount switch (`config.enabled`) only controls the Host engines and
 * routes; the feature switches live in settings.json and the UI.
 *
 * NOTE: no schemastery import on purpose. This bundle is installed by link:
 * the profile links the source directory, and a linked package cannot resolve
 * the harness's own `@deepseek-ai/*` dependencies (pnpm warns about it), so a
 * peer import here fails at boot ("import failed"). Config is therefore a
 * plain optional object read in apply(), not an exported schema.
 *
 * @module index
 */

import { spawn } from 'node:child_process'
import { WorkspaceService, defaultSettings } from './lib/service.js'
import { makeWorkspaceRoutes } from './lib/api.js'
import { bindAttentionEvents, bindHostEvents } from './lib/events.js'
import { activateDshWindow, diagnoseFocus, resolveNativeApi } from './lib/focus.js'
import { PowerInhibitor } from './lib/power.js'
import { runPowerAction } from './lib/native.js'
import { collectPowerDiagnostics } from './lib/powerdiag.js'

export const inject = ['webServer']

/**
 * One shared signal that never aborts. `AbortSignal.never()` is a stage-3
 * proposal the Host runtime may or may not ship (Node 20 lacks it), and its
 * remote methods call `signal.throwIfAborted()` unconditionally, so a plain
 * controller signal is the portable equivalent.
 */
const NEVER_ABORT = typeof AbortSignal.never === 'function'
  ? AbortSignal.never()
  : new AbortController().signal

/**
 * Resolve the row config without a schema dependency.
 * @param {unknown} raw
 * @returns {{ enabled: boolean }}
 */
function resolveConfig(raw) {
  const value = raw !== null && typeof raw === 'object' ? raw : {}
  return { enabled: value.enabled !== false }
}

function makeLogger(ctx) {
  return (message) => {
    try {
      ctx.logger?.debug?.(`dsh-workspace-local: ${message}`)
    } catch {
      // logger shape varies across hosts; logging must never break behavior
    }
  }
}

/**
 * Adapter: ids of currently running sessions. Used by the idle detector so
 * an unknown session cannot accidentally block or trigger the shutdown.
 * @param {any} ctx
 */
function makeListRunning(ctx) {
  return async () => {
    const controller = ctx.get('sessionController')
    if (controller === undefined || typeof controller.list !== 'function') throw new Error('list unavailable')
    const value = await controller.list({}, NEVER_ABORT)
    const items = Array.isArray(value?.items) ? value.items : []
    return items.filter((item) => item.running === true).map((item) => item.sessionId)
  }
}

export function apply(ctx, config = {}) {
  const resolved = resolveConfig(config)
  if (!resolved.enabled) return

  const log = makeLogger(ctx)
  const service = new WorkspaceService({
    listRunningSessions: makeListRunning(ctx),
    // Native (koffi P/Invoke) first: it runs inside this process, so no child
    // process, no Add-Type and no synthetic keypress for antivirus to flag.
    // resolveNativeApi() is memoised and returns null when koffi is absent, in
    // which case activateDshWindow falls back to the PowerShell script.
    focusWindow: (options = {}) => activateDshWindow({
      ...options,
      api: resolveNativeApi({ log }),
      pids: [process.pid, process.ppid].filter(Number.isInteger),
      log,
    }),
    // Read-only view for the page's "diagnose" button (koffi paths + windows).
    diagnoseFocus: (options = {}) => diagnoseFocus({
      ...options,
      api: resolveNativeApi({ log }),
      pids: [process.pid, process.ppid].filter(Number.isInteger),
    }),
    power: new PowerInhibitor({ log, native: () => resolveNativeApi({ log }) }),
    // Lock/sleep/hibernate go straight to user32/powrprof, in process.
    nativePower: (action, options) => runPowerAction(resolveNativeApi({ log }), action, options),
    // What the firmware actually offers (S0 vs S3, hibernate, wake devices).
    powerDiagnostics: () => collectPowerDiagnostics({
      spawn: (command, args, options) => spawn(command, args, options),
      log,
    }),
    log,
  })

  ctx.effect(() => {
    service.load().start()

    /** @type {Array<() => void>} */
    const disposers = []
    for (const route of makeWorkspaceRoutes(service)) {
      disposers.push(ctx.webServer.register(route))
    }

    // session lifecycle: track the running set and drive feature 1.
    // The catalog signals are positional — see lib/events.js for why that
    // matters (reading event.sessionId made feature 1 a no-op).
    disposers.push(...bindHostEvents((name, handler) => ctx.on(name, handler), service))

    // feature 1b: the agent is asking for approval / an answer — the session is
    // not over, but the user still has to come back to the window.
    // The hook options must reach ctx.on: both events are waterfalls and the web
    // client's own answerer (loaded earlier) swaps `next()` for its answer, so
    // without { prepend: true } this listener never runs. See lib/events.js.
    disposers.push(...bindAttentionEvents(
      (name, handler, options) => ctx.on(name, handler, options),
      service,
      { log },
    ))

    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // unregister must not block teardown
        }
      }
      service.dispose()
    }
  })
}

export { WorkspaceService, defaultSettings }
