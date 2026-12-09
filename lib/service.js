/**
 * WorkspaceService: the whole plugin state + the bedtime watchdog.
 *
 * Everything external is injected (clock, session APIs, focus, shutdown,
 * power, filesystem dir) so `node --test` exercises real logic on fakes.
 * The Cordis wiring in index.js only adapts host services to this shape.
 *
 * Persisted docs (dir = dshHome()/dsh-workspace-local):
 *   settings.json  feature switches and sub-options (UI is the author)
 *   log.json       recent event log (capped)
 *
 * Scheduled tasks used to live here too; they moved to their own plugin
 * (dsh-workplan-local) so the two features ship and fail independently.
 *
 * @module lib/service
 */

import { JsonFile, defaultDataDir } from './store.js'
import { IdleWatchdog, PHASES } from './idlewatch.js'
import { executePowerAction, normalizePowerAction } from './shutdown.js'

/** cheap watchdog sample: only walks a few numbers while armed */
const WATCHDOG_TICK_MS = 10_000
/** housekeeping tick; the session-list refresh inside is rate-limited further */
const HOUSEKEEPING_TICK_MS = 30_000
/** minimum spacing between sessionController.list calls (the costly one) */
const REFRESH_INTERVAL_MS = 60_000
const LOG_CAP = 200
/**
 * Smallest dwell the UI may ask for, in minutes. 0.1 min = 6 s: short enough to
 * try the countdown out, long enough that the watchdog tick (10 s) can see it.
 */
export const MIN_MINUTES = 0.1

export const API_PREFIX = '/api/dsh-workspace-local'

export function defaultSettings() {
  return {
    version: 1,
    features: {
      autoReturn: false,
      sleepTask: false,
    },
    autoReturn: {
      wakeWindow: true,
      switchPanel: true,
      notify: true,
      sound: false,
      // also wake the window when the agent asks the user something
      wakeOnPrompt: true,
    },
    wake: {
      // 'auto' = in-process FFI only (default); 'native' = same, explicit;
      // 'powershell' = the scripted route, explicit consent.
      method: 'auto',
      // The scripted route spawns a hidden powershell.exe, which antivirus
      // "system hardening" flags as 隐藏执行PowerShell. Off unless chosen.
      allowPowerShell: false,
      titleSuffix: 'DeepSeek Harness',
      flash: false,
    },
    sleepTask: {
      graceMinutes: 5,
      // how long the "snooze" button holds the shutdown off
      snoozeMinutes: 30,
      // shutdown | restart | sleep | hibernate | lock
      action: 'shutdown',
      dryRun: true,
      // Whether a freshly started Host arms the watchdog on its own. Off by
      // default: turning the feature on once must not keep firing a power
      // action after every restart behind the user's back.
      armOnStart: false,
      // Which in-process route sleep/hibernate prefers. Modern-standby firmware
      // sometimes lands one of them in S4 hibernate instead of S0 sleep, so the
      // user can flip this and compare against the Start menu.
      sleepMethod: 'suspend',
    },
    night: {
      preventIdleSleep: true,
    },
  }
}

function defaultLog() {
  return { version: 1, entries: [] }
}

let idCounter = 0
function makeId(prefix) {
  idCounter += 1
  return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}`
}

/**
 * The next 08:00 in local time — "cancel tonight" wakes the countdown again the
 * following morning instead of pushing it 365 days out.
 * @param {number} nowMs
 * @returns {number}
 */
export function nextMorning(nowMs, hour = 8) {
  const date = new Date(nowMs)
  const target = new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, 0, 0, 0)
  if (target.getTime() <= nowMs) target.setDate(target.getDate() + 1)
  return target.getTime()
}

/** @param {unknown} value */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export class WorkspaceService {
  /**
   * @param {{
   *   dir?: string,
   *   now?: () => number,
   *   listRunningSessions?: () => Promise<string[]>,
   *   focusWindow?: () => Promise<{ focused: boolean, reason?: string }>,
   *   power?: { update(desired: boolean): void, status(): object, dispose(): void },
   *   platform?: string,
   *   log?: (message: string) => void,
   * }} [options]
   */
  constructor(options = {}) {
    this.now = options.now ?? Date.now
    this.listRunningSessions = options.listRunningSessions ?? (async () => { throw new Error('unavailable') })
    this.focusWindow = options.focusWindow ?? (async () => ({ focused: false, reason: 'not-wired' }))
    this.diagnoseFocus = options.diagnoseFocus ?? null
    this.powerDiagnostics = options.powerDiagnostics ?? null
    this.power = options.power ?? null
    /** @type {((action: string) => {ok:boolean, detail?:string}) | null} */
    this.nativePower = options.nativePower ?? null
    this.hostLog = options.log ?? (() => {})

    const dir = options.dir ?? defaultDataDir()
    this.settingsFile = new JsonFile(dir, 'settings', defaultSettings)
    this.logFile = new JsonFile(dir, 'log', defaultLog)

    this.revision = 0
    this.subscribers = new Set()
    this.runningSessions = new Set()
    this.runningKnown = false
    this.timers = []
    this.disposed = false

    this.watchdog = new IdleWatchdog({
      graceMs: this.graceMs(),
      now: this.now,
      onFire: info => this.fireShutdown(info),
      onPhase: (phase, remainingMs) => this.broadcast('shutdown-phase', { phase, remainingMs, at: this.now() }),
      log: message => this.hostLog(message),
    })
  }

  graceMs() {
    // Fractions are allowed on purpose: 0.5 means "thirty seconds", which is
    // what makes the countdown testable without waiting a full minute.
    const minutes = Number(this.settingsFile.value?.sleepTask?.graceMinutes ?? 5)
    const safe = Number.isFinite(minutes) && minutes > 0 ? minutes : 5
    return Math.max(1_000, Math.round(safe * 60_000))
  }

  load() {
    this.settingsFile.load()
    this.logFile.load()
    this.healSettings()
    // "睡前最后一个任务" is opt-in per session: unless the user asked for
    // auto-arming, a persisted `features.sleepTask: true` from yesterday is
    // turned back off at boot, so the switch never comes up already live after
    // a restart (the user asked for exactly that).
    if (this.settingsFile.value.sleepTask.armOnStart !== true
      && this.settingsFile.value.features.sleepTask === true) {
      this.settingsFile.value.features.sleepTask = false
      this.settingsFile.save()
    }
    this.syncFromSettings()
    // syncFromSettings arms on the feature flag because that is what the UI
    // switch means while the app is running. At boot the persisted
    // armOnStart decides: an arm left over from yesterday's session must not
    // silently fire a power action after a restart.
    if (this.settingsFile.value.sleepTask.armOnStart !== true) {
      this.watchdog.setArmed(false)
      this.refreshPower()
    }
    return this
  }

  /**
   * Fill in settings keys added by newer versions, so an old settings.json
   * never produces `undefined` reads in the UI or the engines.
   */
  healSettings() {
    const defaults = defaultSettings()
    const current = this.settingsFile.value
    if (!isPlainObject(current)) {
      this.settingsFile.value = defaults
      return
    }
    for (const [key, value] of Object.entries(defaults)) {
      if (isPlainObject(value)) {
        if (!isPlainObject(current[key])) current[key] = {}
        for (const [innerKey, innerValue] of Object.entries(value)) {
          if (current[key][innerKey] === undefined) current[key][innerKey] = innerValue
        }
      } else if (current[key] === undefined) {
        current[key] = value
      }
    }
    this.settingsFile.value = current
  }

  /** Window-focus options handed to the host wiring. */
  wakeOptions() {
    const wake = this.settingsFile.value.wake ?? {}
    const method = wake.method === 'native' || wake.method === 'powershell' ? wake.method : 'auto'
    return {
      method,
      allowPowerShell: wake.allowPowerShell === true,
      titleSuffix: String(wake.titleSuffix ?? 'DeepSeek Harness'),
      flash: wake.flash === true,
    }
  }

  /**
   * Read-only view of what the host can see (native bindings, windows) plus the
   * system's own answer about power states. The host wiring injects
   * `diagnoseFocus` / `powerDiagnostics`; without them this stays empty.
   */
  async diagnose() {
    if (typeof this.diagnoseFocus !== 'function') return { supported: false }
    let diagnosis;
    try {
      diagnosis = this.diagnoseFocus(this.wakeOptions());
      // The page shows this, but a failed wake is usually debugged after the
      // fact: keep a compact copy in the event log so it can be read later.
      this.appendLog('diagnose', summariseDiagnosis(diagnosis));
    } catch (error) {
      return { supported: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (typeof this.powerDiagnostics === 'function') {
      try {
        const power = await this.powerDiagnostics();
        diagnosis.power = power?.text ?? String(power ?? '');
        // Only the compact facts go into the log; the full text is on the page.
        const states = power?.sections?.states ?? ''
        if (states) this.appendLog('diagnose-power', clipText(states, 700))
        const requests = String(power?.sections?.requests ?? '').trim()
        // "None." is powercfg's way of saying nothing is holding the machine up.
        if (requests && !/^none\.?$/i.test(requests)) {
          this.appendLog('diagnose-power-requests', clipText(requests, 500))
        }
      } catch (error) {
        diagnosis.power = 'unavailable: ' + (error instanceof Error ? error.message : String(error));
      }
    }
    return diagnosis;
  }

  /** apply persisted settings into engine state (called on load + every change) */
  syncFromSettings() {
    const settings = this.settingsFile.value
    this.watchdog.setGrace(this.graceMs())
    this.watchdog.setArmed(Boolean(settings.features.sleepTask))
    this.refreshPower()
  }

  /**
   * Arm/disarm after the feature switch itself changed. Changing an unrelated
   * setting must not silently un-arm a running session, so this only runs when
   * the caller says the feature flag moved.
   */
  applyArmState() {
    this.watchdog.setGrace(this.graceMs())
    this.watchdog.setArmed(Boolean(this.settingsFile.value.features.sleepTask))
    this.refreshPower()
  }

  // ── events / snapshot ────────────────────────────────────────────────

  subscribe(listener) {
    this.subscribers.add(listener)
    return () => this.subscribers.delete(listener)
  }

  broadcast(type, payload) {
    this.revision += 1
    for (const listener of this.subscribers) {
      try {
        listener({ type, payload, revision: this.revision })
      } catch {
        // a broken SSE sink must not corrupt state
      }
    }
  }

  appendLog(event, detail) {
    const entries = this.logFile.value.entries
    entries.unshift({ at: this.now(), event, detail })
    if (entries.length > LOG_CAP) entries.length = LOG_CAP
    this.logFile.save()
  }

  snapshot() {
    const now = this.now()
    return {
      revision: this.revision,
      serverTime: now,
      settings: this.settingsFile.value,
      watchdog: { ...this.watchdog.status(), runningCount: this.runningSessions.size, runningKnown: this.runningKnown },
      log: this.logFile.value.entries.slice(0, 50),
      platform: process.platform,
    }
  }

  // ── session tracking ────────────────────────────────────────────────

  /** Host event api-session/status: { sessionId, running } */
  onSessionStatus({ sessionId, running }) {
    const had = this.runningSessions.has(sessionId)
    if (running) {
      this.runningSessions.add(sessionId)
      this.runningKnown = true
    } else {
      this.runningSessions.delete(sessionId)
      this.runningKnown = true
      if (had) void this.onSessionEnded(sessionId)
    }
    this.refreshPower()
  }

  /** Host event api-session/removed: the session left the live registry. */
  onSessionRemoved(sessionId) {
    if (!this.runningSessions.has(sessionId)) return
    this.runningSessions.delete(sessionId)
    void this.onSessionEnded(sessionId, 'removed')
  }

  /**
   * The agent needs the user (approval request, question). Wake the window when
   * feature 1 and its `wakeOnPrompt` switch are on — the session is *not* over,
   * so this must not touch the running-session bookkeeping.
   * @param {string} reason short tag, e.g. 'approval' | 'question'
   */
  async onAttention(reason = 'attention') {
    const settings = this.settingsFile.value
    if (!settings.features.autoReturn) return
    if (settings.autoReturn.wakeOnPrompt === false) return
    if (!settings.autoReturn.wakeWindow) return
    if (this.focusInFlight) return
    this.focusInFlight = true
    try {
      const result = await this.focusWindow(this.wakeOptions())
      const woke = result.focused === true
      const extra = result.detail ? ` ${result.detail}` : ''
      this.appendLog(woke ? 'attention-woke' : 'attention-wake-failed', woke ? `${reason}${extra}` : `${reason}: ${String(result.reason ?? 'unknown')}${extra}`)
      this.broadcast('attention', { reason, woke, at: this.now() })
    } catch (error) {
      this.appendLog('attention-wake-failed', `${reason}: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      this.focusInFlight = false
    }
  }

  /**
   * "Test wake" button: run exactly the configured wake path once and report
   * which method won, so the user can verify feature 1 without waiting for a
   * session to end.
   * @returns {Promise<{ok:boolean, focused:boolean, method:(string|null), reason:(string|null)}>}
   */
  async testWake(options = {}) {
    if (this.focusInFlight) return { ok: false, error: 'focus-in-flight' }
    // Testing from this page is the worst case: the app is in front, so every
    // wake trivially reports "already in front". A short delay lets the user
    // alt-tab to another window and see what really happens.
    const delayMs = clampNumber(options?.delayMs ?? 0, 0, 15000, 0)
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
    this.focusInFlight = true
    try {
      const result = await this.focusWindow(this.wakeOptions())
      const focused = result.focused === true
      const extra = result.detail ? ` ${result.detail}` : ''
      this.appendLog(focused ? 'wake-test-ok' : 'wake-test-failed', focused
        ? `${String(result.method ?? '')}${extra}`
        : `${String(result.method ?? this.wakeOptions().method)}: ${String(result.reason ?? 'unknown')}${extra}`)
      this.broadcast('state-changed', {})
      return {
        ok: true,
        focused,
        method: result.method ?? null,
        reason: result.reason ?? null,
        detail: result.detail ?? null,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.appendLog('wake-test-failed', message)
      return { ok: true, focused: false, method: null, reason: message }
    } finally {
      this.focusInFlight = false
    }
  }

  async refreshRunningFromList() {
    try {
      const ids = await this.listRunningSessions()
      const previous = new Set(this.runningSessions)
      this.runningSessions = new Set(ids)
      this.runningKnown = true
      for (const id of previous) {
        if (!this.runningSessions.has(id)) void this.onSessionEnded(id, 'list')
      }
    } catch (error) {
      this.runningKnown = false
    }
    this.refreshPower()
  }

  /** feature 1: session finished → notify client; optionally wake the desktop window */
  async onSessionEnded(sessionId, source = 'status') {
    this.appendLog('session-ended', `${sessionId} (${source})`)
    this.broadcast('session-ended', { sessionId, at: this.now() })
    const settings = this.settingsFile.value
    if (!settings.features.autoReturn) return
    // Wake once, when nothing else is running (and skip double-fire when the
    // list refresh and the status event both observed the same end).
    if (this.runningSessions.size === 0) {
      let woke = false
      if (settings.autoReturn.wakeWindow && !this.focusInFlight) {
        this.focusInFlight = true
        try {
          const result = await this.focusWindow(this.wakeOptions())
          woke = result.focused === true
          const extra = result.detail ? ` ${result.detail}` : ''
          if (woke) {
            this.appendLog('auto-return-woke', `desktop window focused (attempts ${result.attempts ?? 1})${extra}`)
          } else {
            this.appendLog('auto-return-wake-failed', `${String(result.reason ?? 'unknown')}${extra}`)
            this.hostLog(`auto-return focus failed: ${result.reason}`)
          }
        } finally {
          this.focusInFlight = false
        }
      } else if (!settings.autoReturn.wakeWindow) {
        this.appendLog('auto-return-skipped', 'wakeWindow disabled')
      }
      this.broadcast('auto-return', { sessionId, wakeWindow: Boolean(settings.autoReturn.wakeWindow), woke, at: this.now() })
    } else {
      this.appendLog('auto-return-skipped', `${this.runningSessions.size} session(s) still running`)
    }
  }

  // ── actions (the only mutation door, used by routes) ────────────────

  /**
   * @param {{type:string} & Record<string, unknown>} action
   * @returns {{ok:boolean, error?:string, [key:string]:unknown} | Promise<{ok:boolean, error?:string, [key:string]:unknown}>}
   */
  apply(action) {
    if (!isPlainObject(action) || typeof action.type !== 'string') return { ok: false, error: 'bad-action' }
    switch (action.type) {
      case 'setSettings':
        return this.setSettings(action.settings)
      case 'snoozeShutdown': {
        // `minutes` is the UI path (the bar has a duration box); `ms` stays
        // supported so older clients keep working.
        const minutes = Number.isFinite(Number(action.minutes))
          ? clampMinutes(action.minutes, MIN_MINUTES, 1440, 30)
          : clampMinutes(Number(action.ms) / 60_000, MIN_MINUTES, 1440, 30)
        this.watchdog.snooze(Math.round(minutes * 60_000))
        this.appendLog('shutdown-snooze', `${minutes}m`)
        this.broadcast('state-changed', {})
        return { ok: true, until: this.watchdog.status().snoozeUntil }
      }
      case 'rearmWatchdog': {
        // Clears either a snooze or the post-fire latch ("I saw the dry run,
        // keep watching"). Also un-latches after a real run was cancelled by
        // `shutdown /a`.
        this.watchdog.rearm()
        this.appendLog('watchdog-rearmed', '')
        this.broadcast('state-changed', {})
        return { ok: true, watchdog: this.watchdog.status() }
      }
      case 'armShutdown': {
        // The watchdog is not armed on start (armOnStart is off by default),
        // so the page needs an explicit way to begin counting now. Pressing it
        // is also a request for the feature itself: a boot that left the switch
        // off must not make the button a no-op.
        const settings = this.settingsFile.value
        if (!settings.features.sleepTask) {
          settings.features.sleepTask = true
          this.settingsFile.save()
        }
        // rearm() only clears a snooze/latch; it deliberately does not arm.
        // Arming is a separate decision, so do both here.
        this.watchdog.setArmed(true)
        this.watchdog.rearm()
        this.appendLog('watchdog-armed', 'manual')
        this.refreshPower()
        this.broadcast('state-changed', {})
        return { ok: true, watchdog: this.watchdog.status() }
      }
      case 'cancelShutdown': {
        // "not tonight": stop counting until the next morning, then re-evaluate.
        // A snooze (not a disarm) keeps the feature switch untouched.
        const until = nextMorning(this.now())
        const ms = Math.max(0, until - this.now())
        this.watchdog.snooze(ms)
        this.appendLog('shutdown-cancelled', new Date(until).toISOString())
        this.broadcast('state-changed', {})
        return { ok: true, until }
      }
      case 'clearLog':
        this.logFile.value.entries = []
        this.logFile.save()
        this.broadcast('state-changed', {})
        return { ok: true }
      case 'testWake':
        return this.testWake(action)
      case 'diagnose':
        // Read-only: never raises a window, safe while the user watches.
        // Async because the power report shells out to powercfg; callers await.
        return this.diagnose().then(diagnosis => ({ ok: true, diagnosis }))
      default:
        return { ok: false, error: `unknown-action:${action.type}` }
    }
  }

  setSettings(patch) {
    if (!isPlainObject(patch)) return { ok: false, error: 'settings-object-required' }
    const current = this.settingsFile.value
    for (const section of ['features', 'autoReturn', 'sleepTask', 'night', 'wake']) {
      if (section in patch && isPlainObject(patch[section])) Object.assign(current[section] ??= {}, patch[section])
    }
    if (!isPlainObject(current.sleepTask)) return { ok: false, error: 'settings-shape' }
    current.sleepTask.graceMinutes = clampMinutes(current.sleepTask.graceMinutes, MIN_MINUTES, 720, 5)
    current.sleepTask.snoozeMinutes = clampMinutes(current.sleepTask.snoozeMinutes, MIN_MINUTES, 1440, 30)
    current.sleepTask.action = normalizePowerAction(current.sleepTask.action)
    current.sleepTask.armOnStart = current.sleepTask.armOnStart === true
    // "arm on start" without the feature on would arm nothing: keep the two
    // consistent so the checkbox means what it says.
    if (current.sleepTask.armOnStart === true) current.features.sleepTask = true
    if (!['suspend', 'ntsetpowerstate', 'systempowerstate'].includes(current.sleepTask.sleepMethod)) {
      current.sleepTask.sleepMethod = 'suspend'
    }
    if (!isPlainObject(current.wake)) current.wake = defaultSettings().wake
    if (!['auto', 'native', 'powershell'].includes(current.wake.method)) current.wake.method = 'auto'
    current.wake.titleSuffix = String(current.wake.titleSuffix ?? 'DeepSeek Harness').slice(0, 120) || 'DeepSeek Harness'
    current.wake.flash = current.wake.flash === true
    current.wake.allowPowerShell = current.wake.allowPowerShell === true
    this.settingsFile.value = current
    this.settingsFile.save()
    // The dwell time can always be re-applied: it does not touch the arm state,
    // so a running countdown simply adopts the new length.
    this.watchdog.setGrace(this.graceMs())
    // Only a change to the feature flag itself may move the arm state: a grace
    // or snooze edit must not un-arm a session that is already counting.
    const switchedFeature = isPlainObject(patch.features) && ('sleepTask' in patch.features)
    if (switchedFeature) this.applyArmState()
    else this.refreshPower()
    this.broadcast('state-changed', {})
    this.appendLog('settings-changed', JSON.stringify(patch).slice(0, 200))
    return { ok: true }
  }

  // ── watchdog engine ──────────────────────────────────────────────────

  isBusy() {
    // A scheduled task (dsh-workplan-local) runs as an ordinary session, so the
    // running-session set already covers "something is working".
    if (!this.runningKnown) return true // unknown state keeps the machine awake, never shuts down blind
    return this.runningSessions.size > 0
  }

  tickWatchdog() {
    if (this.disposed) return
    try {
      this.watchdog.sample(this.isBusy())
    } catch (error) {
      this.hostLog(`watchdog tick failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** @param {{idleSinceMs:number}} info */
  async fireShutdown(info) {
    const settings = this.settingsFile.value
    const dryRun = settings.sleepTask.dryRun !== false
    const action = normalizePowerAction(settings.sleepTask.action)
    // Release keep-awake first so an issued shutdown is not blocked, and so a
    // dry run simply stops holding the machine awake.
    this.power?.update(false)
    const result = await executePowerAction({
      dryRun,
      action,
      spawn: undefined,
      native: this.nativePower,
      nativeOptions: { sleepMethod: settings.sleepTask.sleepMethod },
      log: message => this.hostLog(message),
    })
    this.appendLog(dryRun ? 'power-dryrun-fired' : 'power-fired',
      `${result.action} · ${result.spawned ? result.route + ' · ' + result.note : result.note}`)
    this.broadcast('shutdown-fired', {
      dryRun,
      action: result.action,
      route: result.route,
      spawned: result.spawned,
      idleSinceMs: info.idleSinceMs,
      at: this.now(),
    })
    // After a real issue the host exits with the machine; nothing else to do.
  }

  refreshPower() {
    const settings = this.settingsFile.value
    // Holding the machine awake is only justified while a sleep task is armed.
    // An unarmed (or switched-off) sleep task must not stop the user's own
    // screen-off/sleep.
    const sleepTaskWantsIt = Boolean(settings.features.sleepTask) && this.watchdog.status().armed
    const desired = settings.night?.preventIdleSleep !== false && sleepTaskWantsIt
    try {
      this.power?.update(desired)
      this.powerError = null
    } catch (error) {
      // A failing keep-awake child (spawn denied, antivirus) must never take the
      // plugin down: log once per distinct message and carry on.
      const message = error instanceof Error ? error.message : String(error)
      if (this.powerError !== message) {
        this.powerError = message
        this.hostLog(`keep-awake failed: ${message}`)
      }
    }
  }

  // ── lifecycle ────────────────────────────────────────────────────────

  start() {
    const watchdog = setInterval(() => this.tickWatchdog(), WATCHDOG_TICK_MS)
    const housekeeping = setInterval(() => this.tickHousekeeping(), HOUSEKEEPING_TICK_MS)
    watchdog.unref?.()
    housekeeping.unref?.()
    this.timers = [watchdog, housekeeping]
    // prime running state once, then start the loop immediately for UX
    void this.refreshRunningFromList()
    return this
  }

  /**
   * Cheap 30 s tick. The expensive part (sessionController.list) runs at most
   * once a minute and only while a feature actually needs the running set —
   * with everything off the plugin costs one empty function call per tick.
   */
  tickHousekeeping() {
    if (this.disposed) return
    const settings = this.settingsFile.value
    const needsRunning = Boolean(settings.features.autoReturn) || Boolean(settings.features.sleepTask)
    if (!needsRunning) {
      this.refreshPower()
      return
    }
    if (this.refreshInFlight) return
    if (this.now() - (this.lastRefreshAt ?? 0) < REFRESH_INTERVAL_MS) return
    this.lastRefreshAt = this.now()
    this.refreshInFlight = true
    void this.refreshRunningFromList().finally(() => {
      this.refreshInFlight = false
    })
  }

  dispose() {
    this.disposed = true
    for (const timer of this.timers) clearInterval(timer)
    this.timers = []
    this.power?.dispose()
    this.subscribers.clear()
  }
}

/** @param {unknown} value @param {number} lo @param {number} hi @param {number} fallback */
function clampNumber(value, lo, hi, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(hi, Math.max(lo, Math.round(number)))
}

/**
 * Same clamping, but keeps fractions so a dwell time can be 0.5 minutes (30 s)
 * instead of the whole minute the round-tripped integer used to force.
 * Two decimals is enough: 0.01 min = 0.6 s.
 * @param {unknown} value @param {number} lo @param {number} hi @param {number} fallback
 */
function clampMinutes(value, lo, hi, fallback) {
  const number = Number(value)
  if (value === '' || value === null || !Number.isFinite(number)) return fallback
  // Out-of-range values are pulled to the nearest boundary (0 → lo), only a
  // non-number falls back: that keeps "0 means as soon as possible" honest.
  return Math.round(Math.min(hi, Math.max(lo, number)) * 100) / 100
}

/**
 * One-line version of a diagnosis for the event log: which window would be
 * woken, and whether any harness-title window exists at all.
 * @param {any} diagnosis
 * @returns {string}
 */
function summariseDiagnosis(diagnosis) {
  if (!diagnosis || typeof diagnosis !== 'object') return 'no-diagnosis'
  if (diagnosis.supported === false) return `unsupported${diagnosis.error ? ': ' + diagnosis.error : ''}`
  const picked = diagnosis.picked
  const target = picked
    ? `picked hwnd=${picked.hwnd} visible=${picked.visible} iconic=${picked.iconic} cloaked=${picked.reachability ? picked.reachability.cloaked : '?'} "${String(picked.title ?? '').slice(0, 60)}"`
    : 'picked none'
  const foreground = diagnosis.foreground
    ? `fg=${diagnosis.foreground.hwnd} "${String(diagnosis.foreground.title ?? '').slice(0, 40)}"`
    : 'fg unknown'
  const titles = (diagnosis.windows ?? [])
    .slice(0, 8)
    .map(window => `${window.hwnd}:${window.visible ? 'v' : 'h'}${window.cloaked ? '/c' + window.cloaked : ''}:${String(window.title ?? '').slice(0, 24)}`)
    .join(' | ')
  return `native=${diagnosis.nativeAvailable ? 'yes' : 'no'} windows=${diagnosis.windowCount} ${target} ${foreground} :: ${titles}`.slice(0, 900)
}

/** Trim a multi-line block for the event log without cutting mid-line noise. */
function clipText(text, limit) {
  const value = String(text ?? '').replace(/\r\n/g, '\n').trim()
  return value.length <= limit ? value : value.slice(0, limit) + '…'
}
