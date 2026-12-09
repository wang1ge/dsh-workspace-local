/**
 * Power execution (feature 3). Dry-run by default: the state machine, the UI
 * countdown and the logs all behave identically, only the actual system call
 * is gated on `dryRun === false`.
 *
 * Two routes:
 * - shutdown/restart: `shutdown.exe /s|/r /t 20` — the 20-second Windows-side
 *   grace keeps the console broadcast visible and lets `shutdown /a` veto it.
 * - sleep/hibernate/lock: in-process `SetSuspendState` / `LockWorkStation`
 *   (see lib/native.js). No child process, so no antivirus "hidden PowerShell"
 *   prompt and nothing to kill before the machine suspends.
 *
 * The file is still called shutdown.js because feature 3 started as "shut down
 * after the last task"; the action is now a setting.
 *
 * @module lib/shutdown
 */

export const POWER_ACTIONS = Object.freeze(['shutdown', 'restart', 'sleep', 'hibernate', 'lock', 'screenoff'])

/** @param {unknown} value */
export function normalizePowerAction(value) {
  return POWER_ACTIONS.includes(value) ? value : 'shutdown'
}

/** Actions that go through shutdown.exe (they have a cancel window). */
const SPAWN_ARGS = Object.freeze({
  shutdown: Object.freeze(['/s', '/t', '20']),
  restart: Object.freeze(['/r', '/t', '20']),
})

export const REAL_SHUTDOWN_ARGS = SPAWN_ARGS.shutdown
export const ABORT_ARGS = Object.freeze(['/a'])

/**
 * @param {{ dryRun: boolean, action?: string, reason?: string }} decision
 * @returns {{ action:string, route:'dry-run'|'spawn'|'native', spawn:boolean, command:string|null, args:string[], native:string|null, note:string }}
 */
export function planPowerAction(decision) {
  const action = normalizePowerAction(decision.action)
  const note = decision.reason ? `${action} (${decision.reason})` : action
  if (decision.dryRun) {
    return { action, route: 'dry-run', spawn: false, command: null, args: [], native: null, note: `dry-run: ${note}` }
  }
  const args = SPAWN_ARGS[action]
  if (args) {
    return { action, route: 'spawn', spawn: true, command: 'shutdown', args: args.slice(), native: null, note }
  }
  return { action, route: 'native', spawn: false, command: null, args: [], native: action, note }
}

/**
 * Run one power action.
 * @param {{
 *   dryRun: boolean,
 *   action?: string,
 *   reason?: string,
 *   spawn?: (command:string, args:string[]) => Promise<unknown>,
 *   native?: (action:string, options?:object) => {ok:boolean, detail?:string} | Promise<{ok:boolean, detail?:string}>,
 *   nativeOptions?: object,
 *   log?: (message:string) => void,
 * }} options
 * @returns {Promise<{spawned:boolean, action:string, route:string, note:string}>}
 */
export async function executePowerAction(options) {
  const plan = planPowerAction(options)
  if (plan.route === 'dry-run') {
    options.log?.(`${plan.action} skipped: ${plan.note}`)
    return { spawned: false, action: plan.action, route: 'dry-run', note: plan.note }
  }
  if (plan.route === 'spawn') {
    const spawn = options.spawn ?? defaultSpawn
    try {
      await spawn(plan.command, plan.args)
      options.log?.(`${plan.action} issued: ${plan.command} ${plan.args.join(' ')}`)
      return { spawned: true, action: plan.action, route: 'spawn', note: plan.note }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      options.log?.(`${plan.action} failed: ${message}`)
      return { spawned: false, action: plan.action, route: 'spawn', note: `failed: ${message}` }
    }
  }
  if (!options.native) {
    options.log?.(`${plan.action} failed: native-unavailable`)
    return { spawned: false, action: plan.action, route: 'native', note: 'failed: native-unavailable' }
  }
  try {
    const result = await options.native(plan.action, options.nativeOptions)
    if (result && result.ok === false) {
      options.log?.(`${plan.action} failed: ${result.detail ?? 'refused'}`)
      return { spawned: false, action: plan.action, route: 'native', note: `failed: ${result.detail ?? 'refused'}` }
    }
    options.log?.(`${plan.action} issued: ${result?.detail ?? 'native call'}`)
    return { spawned: true, action: plan.action, route: 'native', note: plan.note }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    options.log?.(`${plan.action} failed: ${message}`)
    return { spawned: false, action: plan.action, route: 'native', note: `failed: ${message}` }
  }
}

/** Backwards-compatible alias: the shutdown-only entry point. */
export function planShutdownCommand(decision) {
  return planPowerAction({ ...decision, action: decision?.action ?? 'shutdown' })
}

/** Backwards-compatible alias. */
export function executeShutdown(options) {
  return executePowerAction({ ...options, action: options?.action ?? 'shutdown' })
}

/** fire-and-forget spawn that resolves when the process exits with 0 */
function defaultSpawn(command, args) {
  return new Promise((resolve, reject) => {
    // Imported lazily so unit tests can inject a fake before touching node:child_process.
    import('node:child_process').then(({ spawn }) => {
      const child = spawn(command, args, { windowsHide: true, stdio: 'ignore' })
      child.on('error', reject)
      child.on('close', code => {
        if (code === 0) resolve()
        else reject(new Error(`${command} exited ${code}`))
      })
    }, reject)
  })
}