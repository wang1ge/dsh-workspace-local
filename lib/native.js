/**
 * Native window activation via an in-process FFI (koffi), feature 1.
 *
 * Why: the PowerShell route spawns a hidden script, compiles C# with Add-Type
 * and simulates an Alt keypress to beat the Windows foreground lock. Antivirus
 * products (火绒 and friends) see that exact pattern — child process + Add-Type
 * + keybd_event — as malicious and pop a warning every time a session ends.
 *
 * koffi is already shipped with the desktop app (app.asar.unpacked), so the
 * Host can P/Invoke user32 directly: no child process, no compilation, no
 * synthetic input. Only if no native library can be found does
 * `lib/focus.js` fall back to the scripted route.
 *
 * Everything here is pure/injectable: `api` is a plain object of user32
 * bindings, so the module is unit-testable on any OS.
 *
 * @module lib/native
 */

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

export const DEFAULT_TITLE_SUFFIX = 'DeepSeek Harness'

const SW_SHOWNORMAL = 1
const SW_SHOW = 5
const SW_RESTORE = 9

/**
 * Candidate locations for koffi, most specific first. The desktop app ships it
 * under `<app>/resources/app.asar.unpacked/dsh/node_modules/koffi`; a normal
 * install may resolve it as a plain package.
 * @param {{ execPath?: string, resourcesPath?: string, env?: Record<string,string|undefined> }} [options]
 * @returns {string[]}
 */
export function koffiCandidates(options = {}) {
  const execPath = options.execPath ?? process.execPath
  // Electron main/renderer expose resourcesPath even when execPath points at a
  // helper binary; prefer it when present.
  const resourcesPath = options.resourcesPath ?? process.resourcesPath
  const env = options.env ?? process.env
  const listed = []
  if (env.DSH_WORKSPACE_KOFFI) listed.push(env.DSH_WORKSPACE_KOFFI)
  if (resourcesPath) {
    listed.push(join(resourcesPath, 'app.asar.unpacked', 'dsh', 'node_modules', 'koffi'))
    listed.push(join(resourcesPath, 'app.asar.unpacked', 'node_modules', 'koffi'))
  }
  let dir = dirname(execPath)
  for (let depth = 0; depth <= 4; depth += 1) {
    listed.push(join(dir, 'resources', 'app.asar.unpacked', 'dsh', 'node_modules', 'koffi'))
    listed.push(join(dir, 'resources', 'app.asar.unpacked', 'node_modules', 'koffi'))
    listed.push(join(dir, 'node_modules', 'koffi'))
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  listed.push('koffi')
  return [...new Set(listed)]
}

/**
 * Load the FFI module, or null when it is not installed anywhere we know.
 * @param {{ requireModule?: (id:string)=>any, candidates?: string[], log?: (m:string)=>void }} [options]
 * @returns {any|null}
 */
export function loadKoffi(options = {}) {
  const requireModule = options.requireModule ?? createRequire(import.meta.url)
  const candidates = options.candidates ?? koffiCandidates()
  for (const candidate of candidates) {
    try {
      return requireModule(candidate)
    } catch {
      // try the next location
    }
  }
  options.log?.('native focus: koffi not found, falling back to PowerShell')
  return null
}

/**
 * Declare the user32/kernel32 bindings we need.
 * @param {any} koffi loaded module
 * @returns {any} api object of bound functions
 */
export function createWin32(koffi) {
  const user32 = koffi.load('user32.dll')
  const kernel32 = koffi.load('kernel32.dll')
  const dwmapi = koffi.load('dwmapi.dll')
  const powrprof = koffi.load('powrprof.dll')
  const advapi32 = koffi.load('advapi32.dll')
  // Modern-standby machines answer "suspend unsupported" to both powrprof calls
  // while the Start menu still sleeps fine, because the menu goes through this
  // (undocumented but stable) ntdll entry point instead.
  const ntdll = koffi.load('ntdll.dll')
  const EnumWindowsProc = koffi.proto('bool __stdcall EnumWindowsProc(void *hwnd, intptr_t lParam)')
  return {
    EnumWindowsProc,
    EnumWindows: user32.func('bool __stdcall EnumWindows(EnumWindowsProc *cb, intptr_t lParam)'),
    GetWindowTextW: user32.func('int __stdcall GetWindowTextW(void *hwnd, _Out_ char16_t *buf, int max)'),
    GetWindowThreadProcessId: user32.func('uint32_t __stdcall GetWindowThreadProcessId(void *hwnd, _Out_ uint32_t *pid)'),
    IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(void *hwnd)'),
    IsIconic: user32.func('bool __stdcall IsIconic(void *hwnd)'),
    ShowWindow: user32.func('bool __stdcall ShowWindow(void *hwnd, int cmd)'),
    SetForegroundWindow: user32.func('bool __stdcall SetForegroundWindow(void *hwnd)'),
    BringWindowToTop: user32.func('bool __stdcall BringWindowToTop(void *hwnd)'),
    SwitchToThisWindow: user32.func('void __stdcall SwitchToThisWindow(void *hwnd, bool alt)'),
    GetForegroundWindow: user32.func('void * __stdcall GetForegroundWindow()'),
    AttachThreadInput: user32.func('bool __stdcall AttachThreadInput(uint32_t a, uint32_t b, bool attach)'),
    GetCurrentThreadId: kernel32.func('uint32_t __stdcall GetCurrentThreadId()'),
    // ES_CONTINUOUS|ES_SYSTEM_REQUIRED keeps the machine awake from this thread;
    // 0x80000000 alone clears it. Replaces the PowerShell keep-awake child.
    SetThreadExecutionState: kernel32.func('uint32_t __stdcall SetThreadExecutionState(uint32_t flags)'),
    // MONITOR_DEFAULTTONULL: 0 means "not on any monitor" — the window is parked
    // off-screen, which is a different problem from a foreground lock.
    MonitorFromWindow: user32.func('void * __stdcall MonitorFromWindow(void *hwnd, uint32_t flags)'),
    // DWMWA_CLOAKED (14): 1 = cloaked by its app, 4 = cloaked by the shell.
    // A window on another virtual desktop stays perfectly foreground-able while
    // reporting cloaked, which is exactly why "the raise succeeded but the user
    // sees nothing" can happen.
    DwmGetWindowAttribute: dwmapi.func('int __stdcall DwmGetWindowAttribute(void *hwnd, uint32_t attr, _Out_ uint32_t *value, uint32_t size)'),
    // Power actions that do not need a shutdown.exe child: locking the session
    // and suspending the machine are plain in-process calls.
    LockWorkStation: user32.func('bool __stdcall LockWorkStation()'),
    // BOOLEAN is one byte; say so, so a future koffi default cannot widen it.
    SetSuspendState: powrprof.func('bool __stdcall SetSuspendState(uint8_t hibernate, uint8_t force, uint8_t disableWakeEvent)'),
    // Both answer "may this machine do X right now" — advisory, but they tell a
    // refusal apart from a request the system silently ignores.
    IsPwrSuspendAllowed: powrprof.func('bool __stdcall IsPwrSuspendAllowed()'),
    IsPwrHibernateAllowed: powrprof.func('bool __stdcall IsPwrHibernateAllowed()'),
    // The older sibling of SetSuspendState, kept because on some modern-standby
    // firmware only one of the two actually reaches S0 (see requestSleep).
    SetSystemPowerState: kernel32.func('bool __stdcall SetSystemPowerState(bool suspend, bool force)'),
    // NTSTATUS NtSetSystemPowerState(POWER_ACTION, SYSTEM_POWER_STATE, ULONG).
    // PowerActionSleep=2 / PowerActionHibernate=3; Sleeping1=2 / Hibernate=5.
    NtSetSystemPowerState: ntdll.func('int32_t __stdcall NtSetSystemPowerState(int32_t action, int32_t state, uint32_t flags)'),
    // SC_MONITORPOWER through the broadcast channel is how Windows itself puts
    // a display to sleep; on a Modern Standby (S0) machine the platform enters
    // connected standby from that transition, so it is the honest fallback when
    // every suspend API answers ERROR_NOT_SUPPORTED (50).
    SendMessageTimeoutW: user32.func('intptr_t __stdcall SendMessageTimeoutW(void *hwnd, uint32_t msg, uintptr_t wParam, intptr_t lParam, uint32_t flags, uint32_t timeout, _Out_ uintptr_t *result)'),
    // Suspend and hibernate both require SE_SHUTDOWN_NAME to be enabled on the
    // calling token; without it they fail with ERROR_PRIVILEGE_NOT_HELD (1314).
    GetCurrentProcess: kernel32.func('void * __stdcall GetCurrentProcess()'),
    GetLastError: kernel32.func('uint32_t __stdcall GetLastError()'),
    OpenProcessToken: advapi32.func('bool __stdcall OpenProcessToken(void *process, uint32_t access, _Out_ void **token)'),
    LookupPrivilegeValueW: advapi32.func('bool __stdcall LookupPrivilegeValueW(char16_t *system, char16_t *name, _Out_ uint8_t *luid)'),
    AdjustTokenPrivileges: advapi32.func('bool __stdcall AdjustTokenPrivileges(void *token, bool disableAll, uint8_t *newState, uint32_t len, uint8_t *previous, uint32_t *returned)'),
    CloseHandle: kernel32.func('bool __stdcall CloseHandle(void *handle)'),
  }
}

/** DWMWA_CLOAKED */
export const DWMWA_CLOAKED = 14

/**
 * Ask the system whether it would allow a suspend or hibernate right now. Both
 * are advisory probes; `null` means the API was missing, not "not allowed".
 * @param {any} api
 * @returns {{suspend: boolean|null, hibernate: boolean|null}}
 */
export function powerCapabilities(api) {
  if (!api) return { suspend: null, hibernate: null }
  const probe = fn => {
    if (typeof fn !== 'function') return null
    try { return Boolean(fn()) } catch { return null }
  }
  return { suspend: probe(api.IsPwrSuspendAllowed), hibernate: probe(api.IsPwrHibernateAllowed) }
}

/**
 * Lock, sleep and hibernate without spawning anything. `shutdown.exe` is only
 * needed for shutdown/restart, which want the 20-second grace window; these
 * three are single user32/powrprof calls and cannot raise an antivirus prompt.
 *
 * These are the same entry points the Start menu's power commands use:
 * `SetSuspendState(0, 0, 0)` suspends, `SetSuspendState(1, 0, 0)` hibernates.
 * A machine that resumes from a "sleep" with the firmware logo and a long wait
 * has not swapped the two: its firmware only offers modern standby (S0), and
 * Windows turns that into hibernation. `powercfg /a` in the page diagnostics
 * shows which states are actually available.
 *
 * @param {any} api
 * @param {'sleep'|'hibernate'|'lock'|'screenoff'} action
 * @param {{ sleepMethod?: 'suspend'|'ntsetpowerstate'|'systempowerstate', displayOffFallback?: boolean }} [options]
 * @returns {{ok:boolean, action:string, detail:string}}
 */
export function runPowerAction(api, action, options = {}) {
  if (!api) return { ok: false, action, detail: 'native-unavailable' }
  if (action === 'lock') {
    if (typeof api.LockWorkStation !== 'function') return { ok: false, action, detail: 'no LockWorkStation' }
    const ok = Boolean(api.LockWorkStation())
    return { ok, action, detail: ok ? 'workstation locked' : 'LockWorkStation refused' }
  }
  if (action === 'screenoff') {
    const result = turnOffDisplay(api)
    return { ok: result.ok, action, detail: result.detail }
  }
  if (action === 'sleep' || action === 'hibernate') {
    // IsPwrSuspendAllowed() answers "does this machine support S1-S3 sleep".
    // Modern Standby (S0) machines report false yet still suspend fine, so the
    // probe is reported in the detail and never used to skip the real call:
    // refusing on it turned working sleep into a silent no-op (power-fired
    // failed: IsPwrSuspendAllowed() says no).
    const caps = powerCapabilities(api)
    const allowed = action === 'hibernate' ? caps.hibernate : caps.suspend
    const probe = action === 'hibernate' ? 'IsPwrHibernateAllowed' : 'IsPwrSuspendAllowed'
    const capability = allowed === null
      ? ` (${probe}() unavailable)`
      : ` (${probe}()=${allowed}${allowed ? '' : ' — S1-S3 absent, the call is still authoritative'})`
    const privilege = enableShutdownPrivilege(api)
    return requestSuspend(api, action, {
      sleepMethod: options.sleepMethod,
      capability,
      privilege,
      displayOffFallback: options.displayOffFallback !== false,
    })
  }
  return { ok: false, action, detail: `unsupported action: ${action}` }
}

/**
 * Enable SeShutdownPrivilege on our own token. `shell32`/`shutdown.exe` do the
 * same before they suspend or power off; without it `SetSuspendState` returns
 * zero and nothing happens. `code === 0` means the privilege is now held, while
 * 1300 (ERROR_NOT_ALL_ASSIGNED) means the token never had it.
 * @param {any} api
 * @returns {{ok:boolean, code:number, detail:string}}
 */
export function enableShutdownPrivilege(api) {
  const missing = !api
    || typeof api.OpenProcessToken !== 'function'
    || typeof api.AdjustTokenPrivileges !== 'function'
    || typeof api.LookupPrivilegeValueW !== 'function'
  if (missing) return { ok: false, code: 0, detail: 'token APIs unavailable' }
  const readError = () => {
    try { return Number(api.GetLastError?.() ?? 0) } catch { return 0 }
  }
  let token = null
  try {
    // TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY
    const luid = Buffer.alloc(8)
    if (!api.LookupPrivilegeValueW(null, 'SeShutdownPrivilege', luid)) {
      return { ok: false, code: readError(), detail: 'LookupPrivilegeValue failed' }
    }
    const handle = [null]
    if (!api.OpenProcessToken(api.GetCurrentProcess(), 0x0028, handle) || !handle[0]) {
      return { ok: false, code: readError(), detail: 'OpenProcessToken failed' }
    }
    token = handle[0]
    // TOKEN_PRIVILEGES: DWORD count, LUID, DWORD attributes.
    const state = Buffer.alloc(16)
    state.writeUInt32LE(1, 0)
    luid.copy(state, 4)
    state.writeUInt32LE(0x00000002, 12) // SE_PRIVILEGE_ENABLED
    const adjusted = Boolean(api.AdjustTokenPrivileges(token, false, state, 0, null, null))
    const code = readError()
    if (!adjusted) return { ok: false, code, detail: `AdjustTokenPrivileges failed (${code})` }
    if (code !== 0) return { ok: false, code, detail: `SeShutdownPrivilege not held (${code})` }
    return { ok: true, code: 0, detail: 'SeShutdownPrivilege enabled' }
  } catch (error) {
    return { ok: false, code: 0, detail: `privilege error: ${error?.message ?? error}` }
  } finally {
    if (token) {
      try { api.CloseHandle?.(token) } catch { /* nothing to do */ }
    }
  }
}

/**
 * Suspend (or hibernate) through one of two in-process routes. Both are the
 * APIs behind the Start menu, but on modern-standby firmware only one of them
 * lands in S0 sleep instead of falling back to S4 hibernate, so the setting
 * picks which is tried first; the other is the fallback when the first refuses.
 * @param {any} api
 * @param {'sleep'|'hibernate'} action
 * @param {{ sleepMethod?: string, capability?: string, privilege?: {ok:boolean, detail:string} }} options
 * @returns {{ok:boolean, action:string, detail:string}}
 */
export function requestSuspend(api, action, options = {}) {
  const hibernateFlag = action === 'hibernate' ? 1 : 0
  const capability = options.capability ?? ''
  const privilege = options.privilege ?? { ok: false, detail: 'privilege unknown' }
  const lastError = () => {
    try { return Number(api.GetLastError?.() ?? 0) } catch { return 0 }
  }
  const viaSuspendState = () => {
    if (typeof api.SetSuspendState !== 'function') return { ok: false, detail: 'no SetSuspendState' }
    // Wake events stay enabled (third argument 0), so the keyboard and mouse
    // can still bring the machine back.
    const ok = Boolean(api.SetSuspendState(hibernateFlag, 0, 0))
    return { ok, detail: ok ? `SetSuspendState(${hibernateFlag},0,0)` : `SetSuspendState(${hibernateFlag},0,0) refused (${lastError()})` }
  }
  const viaSystemPowerState = () => {
    if (typeof api.SetSystemPowerState !== 'function') return { ok: false, detail: 'no SetSystemPowerState' }
    // fSuspend TRUE = sleep, FALSE = hibernate.
    const ok = Boolean(api.SetSystemPowerState(hibernateFlag === 0, false))
    return { ok, detail: ok ? `SetSystemPowerState(${hibernateFlag === 0},0)` : `SetSystemPowerState(${hibernateFlag === 0},0) refused (${lastError()})` }
  }
  const viaNtSetSystemPowerState = () => {
    if (typeof api.NtSetSystemPowerState !== 'function') return { ok: false, detail: 'no NtSetSystemPowerState' }
    // PIL: the same transition the Start menu's Sleep item performs. NTSTATUS
    // >= 0 means the kernel accepted the request (0xFFFFFFFF = -1 often just
    // means we woke up again).
    const actionCode = hibernateFlag === 1 ? 3 : 2
    const stateCode = hibernateFlag === 1 ? 5 : 2
    const status = Number(api.NtSetSystemPowerState(actionCode, stateCode, 0))
    const ok = status >= 0
    return {
      ok,
      detail: ok
        ? `NtSetSystemPowerState(${actionCode},${stateCode},0)`
        : `NtSetSystemPowerState(${actionCode},${stateCode},0) status ${status}`,
    }
  }
  const order = options.sleepMethod === 'systempowerstate'
    ? [viaSystemPowerState, viaSuspendState, viaNtSetSystemPowerState]
    : options.sleepMethod === 'ntsetpowerstate'
      ? [viaNtSetSystemPowerState, viaSuspendState, viaSystemPowerState]
      : [viaSuspendState, viaNtSetSystemPowerState, viaSystemPowerState]
  const tried = []
  for (const step of order) {
    const result = step()
    tried.push(result.detail)
    if (result.ok) {
      return {
        ok: true,
        action,
        detail: `${action} requested via ${result.detail}${capability} [${privilege.detail}]`,
      }
    }
  }
  // Every suspend API can answer ERROR_NOT_SUPPORTED (50) on a Modern Standby
  // machine whose firmware has no S1-S3 — which is also where "sleep did
  // nothing at all" came from. The display-off transition is the one path such
  // a platform always accepts, and the OS turns a dark screen into connected
  // standby by itself, so it is the honest last resort for `sleep` (never for
  // `hibernate`, where the user asked for a powered-off state).
  if (action === 'sleep' && options.displayOffFallback !== false) {
    const display = turnOffDisplay(api)
    if (display.ok) {
      return {
        ok: true,
        action,
        detail: `${action}: suspend APIs refused (${tried.join(' | ')}) — ${display.detail}${capability} [${privilege.detail}]`,
      }
    }
    tried.push(display.detail)
  }
  return {
    ok: false,
    action,
    detail: `${action} refused: ${tried.join(' | ')}${capability} [${privilege.detail}]`,
  }
}

/**
 * Put the display to sleep the way Windows' own "turn off display" does:
 * broadcast WM_SYSCOMMAND/SC_MONITORPOWER with lParam 2. On S0 machines the
 * platform follows the dark screen into connected standby, and any input wakes
 * it instantly — which is precisely the behaviour the suspend APIs refused.
 * @param {any} api
 * @returns {{ok:boolean, detail:string}}
 */
export function turnOffDisplay(api) {
  if (!api || typeof api.SendMessageTimeoutW !== 'function') {
    return { ok: false, detail: 'no SendMessageTimeoutW' }
  }
  try {
    const result = Buffer.alloc(8)
    // HWND_BROADCAST 0xFFFF, WM_SYSCOMMAND 0x0112, SC_MONITORPOWER 0xF170,
    // lParam 2 = MONITOR_OFF, SMTO_ABORTIFHUNG|SMTO_BLOCK, 1 s timeout.
    const sent = Number(api.SendMessageTimeoutW(0xFFFF, 0x0112, 0xF170, 2, 0x0002 | 0x0001, 1000, result))
    return sent === 0
      ? { ok: false, detail: `SC_MONITORPOWER refused (${Number(api.GetLastError?.() ?? 0)})` }
      : { ok: true, detail: 'display turned off via SC_MONITORPOWER (S0 machines enter standby from there)' }
  } catch (error) {
    return { ok: false, detail: `SC_MONITORPOWER failed: ${error?.message ?? error}` }
  }
}

/**
 * Why a window may look present yet never reach the user's eyes.
 * @param {any} api
 * @param {any} hwnd
 * @returns {{cloaked:number, onScreen:boolean}}
 */
export function windowReachability(api, hwnd) {
  let cloaked = 0
  let onScreen = true
  try {
    if (api.DwmGetWindowAttribute) {
      const value = Buffer.alloc(4)
      const status = api.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, value, 4)
      if (Number(status) === 0) cloaked = value.readUInt32LE(0)
    }
  } catch {
    cloaked = -1
  }
  try {
    if (api.MonitorFromWindow) onScreen = Boolean(api.MonitorFromWindow(hwnd, 0))
  } catch {
    onScreen = true
  }
  return { cloaked, onScreen }
}

/**
 * Enumerate every top-level window. Hidden (tray) windows are included on
 * purpose: a minimised harness window reports IsWindowVisible false and has to
 * be shown explicitly.
 * @param {any} api
 * @returns {{hwnd:any, pid:number, title:string, visible:boolean, iconic:boolean}[]}
 */
export function listWindows(api) {
  const pidBuffer = Buffer.alloc(4)
  const titleBuffer = Buffer.alloc(2048)
  const windows = []
  api.EnumWindows(hwnd => {
    const threadId = api.GetWindowThreadProcessId(hwnd, pidBuffer)
    void threadId
    const length = Number(api.GetWindowTextW(hwnd, titleBuffer, 1024)) || 0
    const title = length > 0 ? titleBuffer.toString('utf16le', 0, length * 2) : ''
    const reach = windowReachability(api, hwnd)
    windows.push({
      hwnd,
      pid: pidBuffer.readUInt32LE(0),
      title,
      visible: Boolean(api.IsWindowVisible(hwnd)),
      iconic: Boolean(api.IsIconic(hwnd)),
      cloaked: reach.cloaked,
      onScreen: reach.onScreen,
    })
    return true
  }, 0)
  return windows
}

/**
 * Rank the windows that could be the harness, best first.
 *
 * A harness app can own more than one window with the same title (a hidden
 * renderer window plus the real one), and a cloaked window can be made
 * foreground without ever appearing. Scoring therefore has to weigh
 * reachability, not just the title, or the wake silently picks the twin the
 * user cannot see — which is exactly what "foreground was set but nothing
 * happened" looks like.
 * @param {{hwnd:any,pid:number,title:string,visible:boolean,iconic:boolean,cloaked?:number}[]} windows
 * @param {{ titleSuffix?: string, pids?: number[] }} [options]
 * @returns {any[]}
 */
export function rankWindows(windows, options = {}) {
  const suffix = String(options.titleSuffix ?? DEFAULT_TITLE_SUFFIX).toLowerCase()
  const pids = Array.isArray(options.pids) ? options.pids : []
  const ranked = []
  for (const window of windows) {
    const title = String(window.title ?? '').toLowerCase()
    let score = -1
    if (title.endsWith(suffix)) score = 100
    else if (title.includes(suffix)) score = 60
    else if (pids.includes(window.pid)) score = 40
    if (score < 0) continue
    if (window.iconic) score -= 1
    if (!window.visible) score -= 5
    // A cloaked window paints nothing: it must never outrank a reachable twin.
    if (Number(window.cloaked) > 0) score -= 60
    ranked.push({ window, score })
  }
  ranked.sort((left, right) => right.score - left.score)
  return ranked.map(entry => entry.window)
}

/**
 * Choose the harness window: exact title suffix beats a title that merely
 * contains it (a browser tab such as "… — DeepSeek Harness - Microsoft Edge"),
 * which in turn beats ownership by one of our own process ids. Visible,
 * restored and uncloaked windows win ties.
 * @param {{hwnd:any,pid:number,title:string,visible:boolean,iconic:boolean,cloaked?:number}[]} windows
 * @param {{ titleSuffix?: string, pids?: number[] }} [options]
 * @returns {{hwnd:any,pid:number,title:string,visible:boolean,iconic:boolean}|null}
 */
export function pickWindow(windows, options = {}) {
  return rankWindows(windows, options)[0] ?? null
}

/**
 * Restore, show and raise one window.
 *
 * Returns a `detail` string as well as the verdict: when the raise "succeeds"
 * but the user still sees nothing, the only way to tell why is to know which
 * window we touched and whether it ended up visible.
 * @param {any} api
 * @param {any} hwnd
 * @returns {{woke:boolean, reason:string, detail:string}}
 */
export function wakeWindow(api, hwnd) {
  const describe = (verdict, extra = '') => {
    let visible = '?'
    let iconic = '?'
    try {
      visible = api.IsWindowVisible(hwnd) ? 'visible' : 'hidden'
      iconic = api.IsIconic(hwnd) ? 'minimised' : 'restored'
    } catch {
      // keep the placeholders when even the probe throws
    }
    const reach = windowReachability(api, hwnd)
    return `hwnd=${String(hwnd)} ${visible} ${iconic} cloaked=${reach.cloaked} onScreen=${reach.onScreen} fg=${String(api.GetForegroundWindow())}${extra ? ' ' + extra : ''} (${verdict})`
  }
  const foregroundBefore = api.GetForegroundWindow()
  if (sameWindow(foregroundBefore, hwnd)) {
    return { woke: true, reason: 'already-focused', detail: describe('already in front') }
  }
  // A cloaked window can be made foreground without ever becoming visible: the
  // shell keeps it off-screen (another virtual desktop, another session, or the
  // app cloaking it itself). Raising it is then a silent no-op for the user, so
  // report the truth instead of a success they cannot see.
  const reach = windowReachability(api, hwnd)
  if (reach.cloaked > 0) {
    try {
      api.ShowWindow(hwnd, SW_SHOW)
      api.SetForegroundWindow(hwnd)
    } catch {
      // nothing further to try from here
    }
    return {
      woke: false,
      reason: 'cloaked',
      detail: describe(`cloaked by the shell (${reach.cloaked})`),
    }
  }
  try {
    if (api.IsIconic(hwnd)) api.ShowWindow(hwnd, SW_RESTORE)
    api.ShowWindow(hwnd, SW_SHOW)
  } catch {
    // showing may fail for a destroyed window; the focus attempt below decides
  }
  const selfThread = Number(api.GetCurrentThreadId()) || 0
  const foregroundThread = threadOf(api, foregroundBefore)
  const targetThread = threadOf(api, hwnd)
  const attached = []
  // Windows only lets a process raise a window while it owns the foreground
  // input queue. Attaching to the target's own thread (what this used to do)
  // proves nothing to the window manager: the queue that counts is the one of
  // whichever window is in front right now. Joining that queue is the whole
  // reason a spawned PowerShell script managed to steal the foreground while
  // this in-process call kept coming back "foreground-locked".
  for (const thread of [foregroundThread, targetThread]) {
    if (!thread || thread === selfThread || attached.includes(thread)) continue
    try {
      if (api.AttachThreadInput(selfThread, thread, true)) attached.push(thread)
    } catch {
      // a thread that died between the two calls is not worth reporting
    }
  }
  try {
    api.SetForegroundWindow(hwnd)
    api.BringWindowToTop(hwnd)
    if (!sameWindow(api.GetForegroundWindow(), hwnd)) api.SwitchToThisWindow(hwnd, false)
  } catch {
    // fall through to the verification below
  } finally {
    for (const thread of attached) {
      try {
        api.AttachThreadInput(selfThread, thread, false)
      } catch {
        // detaching is best effort
      }
    }
  }
  if (settleForeground(api, hwnd)) {
    // Something else can steal the foreground right after a successful raise;
    // sample again so the log distinguishes "raised" from "raised then taken".
    nap(120)
    const kept = sameWindow(api.GetForegroundWindow(), hwnd)
    return { woke: true, reason: 'woke', detail: describe(kept ? 'raised' : 'raised then taken back') }
  }
  // Raise failed, but a hidden window is worse than a merely unfocused one:
  // ask again for it to be shown, then report both facts.
  try {
    api.ShowWindow(hwnd, SW_SHOW)
  } catch {
    // nothing else to try
  }
  return { woke: false, reason: 'foreground-locked', detail: describe('foreground stayed elsewhere') }
}

/**
 * Block this thread for a few milliseconds. Used only on the wake path, which
 * runs at most a couple of times a minute, so a short sleep is cheaper than a
 * timer that could outlive the window it is watching.
 * @param {number} ms
 */
function nap(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // no Atomics.wait: skip the settle, the caller still has the first verdict
  }
}

/**
 * SwitchToThisWindow only *posts* the activation, so an immediate
 * GetForegroundWindow still reports the old window and an honest caller would
 * report a failure it actually caused. Poll for a short while instead.
 * @returns {boolean}
 */
function settleForeground(api, hwnd, budgetMs = 200) {
  const deadline = Date.now() + budgetMs
  const ticker = new Int32Array(new SharedArrayBuffer(4))
  for (;;) {
    if (sameWindow(api.GetForegroundWindow(), hwnd)) return true
    if (Date.now() >= deadline) return false
    try {
      Atomics.wait(ticker, 0, 0, 25)
    } catch {
      // a runtime without Atomics.wait falls back to a tight poll
    }
  }
}

/**
 * koffi hands back window handles as numbers or pointers depending on the
 * declared type; comparing them as strings keeps one call site from having to
 * know which.
 */
function sameWindow(left, right) {
  return String(left) === String(right)
}

/** @returns {number} owning thread id, 0 when the handle is gone */
function threadOf(api, hwnd) {
  try {
    const pidBuffer = Buffer.alloc(4)
    return Number(api.GetWindowThreadProcessId(hwnd, pidBuffer)) || 0
  } catch {
    return 0
  }
}

/**
 * Find and raise the harness window natively.
 * @param {{ api?: any, titleSuffix?: string, pids?: number[], attempts?: number, log?: (m:string)=>void, delay?: (ms:number)=>Promise<void>, windows?: () => any[] }} [options]
 * @returns {Promise<{focused:boolean, reason?:string, attempts?:number, title?:string}>}
 */
export async function wakeNativeWindow(options = {}) {
  const api = options.api ?? null
  if (!api) return { focused: false, reason: 'native-unavailable' }
  const attempts = Math.max(1, Math.min(5, options.attempts ?? 2))
  const delay = options.delay ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const scan = options.windows ?? (() => listWindows(api))
  const maxCandidates = Math.max(1, Math.min(4, options.candidates ?? 3))
  let last = { focused: false, reason: 'no-attempt' }
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let candidates = []
    try {
      candidates = rankWindows(scan(), { titleSuffix: options.titleSuffix, pids: options.pids })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      options.log?.(`native focus: scan failed: ${message}`)
      return { focused: false, reason: `native-error:${message}` }
    }
    if (candidates.length === 0) {
      last = { focused: false, reason: 'no-window' }
      break
    }
    // The app may own a cloaked twin with the same title; walk the ranking
    // rather than betting everything on the first match.
    const tried = []
    for (const window of candidates.slice(0, maxCandidates)) {
      const result = wakeWindow(api, window.hwnd)
      if (result.woke) {
        options.log?.(`native focus: ${result.reason} ${String(window.title).slice(0, 80)}`)
        return {
          focused: true,
          reason: result.reason,
          detail: result.detail,
          attempts: attempt,
          title: window.title,
        }
      }
      tried.push(`${String(window.hwnd)}${Number(window.cloaked) > 0 ? '/cloaked' : ''}`)
      last = { focused: false, reason: result.reason, detail: result.detail, title: window.title }
    }
    if (tried.length > 1) last = { ...last, detail: `${last.detail} tried=${tried.join(',')}` }
    if (attempt < attempts) await delay(120)
  }
  return { ...last, attempts }
}