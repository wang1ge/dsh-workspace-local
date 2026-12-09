/**
 * Bring the DSH desktop window to the front (feature 1, host side).
 *
 * The Host half cannot call the Electron shell directly, so it runs a tiny
 * PowerShell that P/Invokes user32: EnumWindows → first top-level window whose
 * title ends with the harness suffix (`— DeepSeek Harness`) → SW_RESTORE when
 * minimized → SW_SHOW → SetForegroundWindow with the classic
 * AttachThreadInput + Alt-key trick so a background process may steal focus.
 *
 * Two details matter in the field:
 *  - a window minimized to the tray is *hidden* (IsWindowVisible false), so the
 *    scan must not filter on visibility; SW_SHOW is what brings it back.
 *  - SetForegroundWindow is silently refused while the foreground lock is held,
 *    so the script verifies GetForegroundWindow and reports FOCUSFAIL instead of
 *    claiming success.
 *
 * Everything is injectable (`runPowerShell`) so the module is unit-testable
 * without a desktop session; spawn failures are returned, never thrown —
 * a headless service host simply reports "not focused".
 *
 * @module lib/focus
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createWin32, koffiCandidates, listWindows, loadKoffi, pickWindow, rankWindows, wakeNativeWindow, windowReachability } from './native.js'

const DEFAULT_TITLE_SUFFIX = 'DeepSeek Harness'

/**
 * The native (koffi) binding object, resolved once per process. `undefined`
 * means "not resolved yet", `null` means "unavailable on this machine".
 * @type {any|undefined}
 */
let cachedNativeApi

/**
 * Resolve the user32 bindings once; returns null on non-Windows hosts or when
 * koffi is nowhere to be found.
 * @param {{ requireModule?: (id:string)=>any, koffiCandidates?: string[], log?: (m:string)=>void }} [options]
 * @returns {any|null}
 */
export function resolveNativeApi(options = {}) {
  if (cachedNativeApi !== undefined) return cachedNativeApi
  if (process.platform !== 'win32') {
    cachedNativeApi = null
    return null
  }
  const koffi = loadKoffi({ requireModule: options.requireModule, candidates: options.koffiCandidates, log: options.log })
  if (!koffi) {
    cachedNativeApi = null
    return null
  }
  try {
    cachedNativeApi = createWin32(koffi)
  } catch (error) {
    options.log?.(`native focus: binding failed: ${error instanceof Error ? error.message : String(error)}`)
    cachedNativeApi = null
  }
  return cachedNativeApi
}

/**
 * The script text. Kept as one function returning a string so tests can
 * assert its shape and users can read exactly what PowerShell will execute.
 * @param {string} titleSuffix window-title suffix to match (case-insensitive)
 * @param {boolean} flash additionally flash the taskbar button once
 */
export function buildFocusScript(titleSuffix = DEFAULT_TITLE_SUFFIX, flash = false) {
  const escaped = String(titleSuffix).replace(/'/g, "''")
  const lines = [
    'Add-Type -Namespace DshWorkspace -Name WinFocus -MemberDefinition @"',
    '[DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);',
    'public delegate bool EnumProc(IntPtr h, IntPtr l);',
    '[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, System.Text.StringBuilder s, int n);',
    '[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
    '[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);',
    '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);',
    '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);',
    '[DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool f);',
    '[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, IntPtr extra);',
    '[DllImport("user32.dll")] public static extern bool FlashWindow(IntPtr h, bool invert);',
    '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);',
    '[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
    '[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);',
    '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '"@',
    "$needle = '" + escaped + "'",
    '$script:titleHit = [IntPtr]::Zero',
    '$script:procHit = [IntPtr]::Zero',
    '[DshWorkspace.WinFocus]::EnumWindows({ param($h, $l)',
    '  $sb = New-Object System.Text.StringBuilder 512',
    '  [void][DshWorkspace.WinFocus]::GetWindowTextW($h, $sb, 512)',
    '  $t = $sb.ToString()',
    '  if (-not $t) { return $true }',
    '  if ($t.ToLower().EndsWith($needle.ToLower())) { $script:titleHit = $h; return $false }',
    '  if ($script:procHit -eq [IntPtr]::Zero) {',
    '    $owner = [uint32]0',
    '    [void][DshWorkspace.WinFocus]::GetWindowThreadProcessId($h, [ref]$owner)',
    '    try { if ((Get-Process -Id $owner -ErrorAction Stop).ProcessName -match "deepseek|dsh-") { $script:procHit = $h } } catch { }',
    '  }',
    '  return $true }, [IntPtr]::Zero) | Out-Null',
    '$target = $script:titleHit',
    'if ($target -eq [IntPtr]::Zero) { $target = $script:procHit }',
    'if ($target -eq [IntPtr]::Zero) { Write-Output NOMATCH; exit 2 }',
    'if ([DshWorkspace.WinFocus]::IsIconic($target)) { [void][DshWorkspace.WinFocus]::ShowWindow($target, 9) }',
    '[void][DshWorkspace.WinFocus]::ShowWindow($target, 5)',
    // The Alt-key nudge is what actually beats the foreground lock, but a
    // synthetic keypress is exactly the pattern antivirus heuristics flag.
    // Only used when the caller explicitly asks for it (native route failed).
    ...(flash ? [
      '[void][DshWorkspace.WinFocus]::keybd_event(0x12, 0, 0, [IntPtr]::Zero)',
      '[void][DshWorkspace.WinFocus]::keybd_event(0x12, 0, 2, [IntPtr]::Zero)',
    ] : []),
    '$fgWnd = [DshWorkspace.WinFocus]::GetForegroundWindow()',
    '$fg = [uint32]0',
    '[void][DshWorkspace.WinFocus]::GetWindowThreadProcessId($fgWnd, [ref]$fg)',
    '$cur = [DshWorkspace.WinFocus]::GetCurrentThreadId()',
    '[void][DshWorkspace.WinFocus]::AttachThreadInput($cur, $fg, $true)',
    '[void][DshWorkspace.WinFocus]::SetForegroundWindow($target)',
    // fAltTab=TRUE makes Windows treat the raise as an Alt-Tab navigation, which
    // on some builds parks the window it thinks you came from — the window the
    // user then reports as "closed". FALSE is the plain "bring this one forward".
    '[void][DshWorkspace.WinFocus]::SwitchToThisWindow($target, $false)',
    '[void][DshWorkspace.WinFocus]::AttachThreadInput($cur, $fg, $false)',
    // A window that is still hidden after all of that looks exactly like "the
    // app closed itself". Ask once more, then report what is actually on screen.
    'if (-not [DshWorkspace.WinFocus]::IsWindowVisible($target)) { [void][DshWorkspace.WinFocus]::ShowWindow($target, 5) }',
  ]
  if (flash) lines.push('[void][DshWorkspace.WinFocus]::FlashWindow($target, $true)')
  lines.push(
    'Start-Sleep -Milliseconds 120',
    '$vis = if ([DshWorkspace.WinFocus]::IsWindowVisible($target)) { "visible" } else { "hidden" }',
    '$iconic = if ([DshWorkspace.WinFocus]::IsIconic($target)) { "minimised" } else { "restored" }',
    'if ([DshWorkspace.WinFocus]::GetForegroundWindow() -eq $target) {',
    '  Write-Output ("FOCUSED:" + $target + ":" + $vis + ":" + $iconic)',
    '  exit 0',
    '}',
    'Write-Output ("FOCUSFAIL:" + $target + ":" + $vis + ":" + $iconic)',
    'exit 3',
  )
  return lines.join('\r\n')
}

/**
 * The PowerShell executable: the absolute System32 path when present (the Host
 * process may run with a stripped PATH), else the bare name.
 * @returns {string}
 */
export function defaultPowerShellPath() {
  const root = process.env.SystemRoot ?? process.env.windir
  if (root) {
    const candidate = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if (existsSync(candidate)) return candidate
  }
  return 'powershell.exe'
}

/**
 * Default runner: one powershell.exe -WindowStyle Hidden -Command <script>.
 * @param {string} script
 * @param {{ execPath?: string }} [options]
 * @returns {Promise<{code:number, stdout:string, stderr:string}>}
 */
export function runPowerShell(script, options = {}) {
  const execPath = options.execPath ?? defaultPowerShellPath()
  return new Promise((resolve, reject) => {
    let settled = false
    const child = spawn(
      execPath,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', error => {
      settled = true
      reject(error)
    })
    child.on('close', code => {
      if (settled) return
      resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() })
    })
  })
}

/**
 * Activate the DSH window.
 *
 * Strategy (`method`):
 *  - `native`      in-process P/Invoke through koffi, no child process
 *  - `auto`        (default) native first; the scripted route only when the
 *                  user opted in with `allowPowerShell`
 *  - `powershell`  the scripted route (Add-Type + user32), explicit consent
 *
 * The scripted route spawns a hidden powershell.exe; antivirus "system
 * hardening" rules flag exactly that as 隐藏执行PowerShell, so it must never run
 * behind the user's back. Default `auto` therefore behaves like `native` and
 * reports `powershell-disabled` instead of silently opening a pop-up window.
 *
 * @param {{ titleSuffix?: string, method?: 'auto'|'native'|'powershell', allowPowerShell?: boolean, flash?: boolean, attempts?: number, runner?: (script:string)=>Promise<{code:number,stdout:string,stderr:string}>, api?: any, pids?: number[], log?: (message:string)=>void }} [options]
 * @returns {Promise<{focused:boolean, reason?:string, attempts?:number, method?:string}>}
 */
export async function activateDshWindow(options = {}) {
  const titleSuffix = options.titleSuffix ?? DEFAULT_TITLE_SUFFIX
  const method = options.method === 'native' || options.method === 'powershell' ? options.method : 'auto'
  const allowScript = method === 'powershell' || options.allowPowerShell === true
  let nativeReason = ''
  let nativeDetail = ''
  if (method !== 'powershell') {
    const api = options.api !== undefined ? options.api : resolveNativeApi(options)
    if (api) {
      const native = await wakeNativeWindow({
        api,
        titleSuffix,
        pids: options.pids,
        attempts: options.attempts ?? 2,
        log: options.log,
      })
      if (native.focused) {
        return {
          focused: true,
          reason: native.reason,
          detail: native.detail,
          attempts: native.attempts,
          method: 'native',
        }
      }
      nativeReason = native.reason ?? 'unknown'
      nativeDetail = native.detail ?? ''
    } else {
      nativeReason = 'native-unavailable'
    }
    if (method === 'native' || !allowScript) {
      // No child process, ever: report why instead of spawning PowerShell.
      const reason = nativeReason === 'native-unavailable' && !allowScript
        ? 'native-unavailable'
        : nativeReason === 'no-window' ? 'no-window' : nativeReason
      return {
        focused: false,
        reason,
        detail: nativeDetail,
        attempts: 0,
        method: 'native',
        powerShellAllowed: allowScript,
      }
    }
  }
  const scripted = await activateWithPowerShell({ ...options, titleSuffix })
  if (scripted.focused) return { ...scripted, method: 'powershell' }
  // Only explain the native attempt when it actually ran: "native-unavailable"
  // is the normal shape of a test/CI box and would just be noise, and both
  // paths reporting "no-window" is the same fact twice.
  const explain = nativeReason && nativeReason !== 'no-window' && nativeReason !== 'native-unavailable'
  return {
    ...scripted,
    method: 'powershell',
    reason: explain ? `${scripted.reason} (native: ${nativeReason})` : scripted.reason,
    detail: scripted.detail ?? (nativeDetail ? `native: ${nativeDetail}` : ''),
  }
}

/**
 * What this Host can actually see, for the page's "diagnose" button.
 *
 * Deliberately read-only: it never raises a window, so it is safe to press
 * while the user watches. Reports the koffi search paths (with existence), the
 * top-level windows and which one the matcher would pick.
 *
 * @param {{ api?: any, candidates?: string[], titleSuffix?: string, pids?: number[], listWindows?: (api:any)=>any[] }} [options]
 * @returns {object}
 */
export function diagnoseFocus(options = {}) {
  const suffix = options.titleSuffix ?? DEFAULT_TITLE_SUFFIX
  const api = options.api !== undefined ? options.api : resolveNativeApi(options)
  const candidates = options.candidates ?? koffiCandidates({})
  const scan = options.listWindows ?? listWindows
  let windows = []
  let error = null
  if (api) {
    try {
      windows = scan(api)
    } catch (issue) {
      error = issue instanceof Error ? issue.message : String(issue)
    }
  }
  const picked = windows.length > 0 ? pickWindow(windows, { titleSuffix: suffix, pids: options.pids }) : null
  const brief = window => ({
    hwnd: String(window.hwnd),
    pid: window.pid,
    title: String(window.title ?? '').slice(0, 120),
    visible: Boolean(window.visible),
    iconic: Boolean(window.iconic),
  })
  // What the user is actually looking at. When a "successful" wake still shows
  // nothing new, the interesting question is which window holds the foreground.
  let foreground = null
  if (api) {
    try {
      const handle = api.GetForegroundWindow()
      const match = windows.find(window => String(window.hwnd) === String(handle))
      foreground = match ? brief(match) : { hwnd: String(handle), title: null }
    } catch {
      foreground = null
    }
  }
  return {
    platform: process.platform,
    execPath: process.execPath,
    resourcesPath: process.resourcesPath ?? null,
    titleSuffix: suffix,
    nativeAvailable: Boolean(api),
    candidates: candidates.map(path => ({ path, exists: existsSync(path) })),
    windowCount: windows.length,
    picked: picked ? { ...brief(picked), reachability: api ? windowReachability(api, picked.hwnd) : null } : null,
    foreground,
    // Ranked, not raw z-order: the interesting windows are the ones whose
    // title matches and their twins, and they may sit deep in the enumeration.
    windows: rankWindows(windows, { titleSuffix: suffix, pids: options.pids })
      .slice(0, 12)
      .map(window => ({
        ...brief(window),
        cloaked: api ? windowReachability(api, window.hwnd).cloaked : null,
      })),
    error,
  }
}

/**
 * The script prints one verdict line, `FOCUSED:<hwnd>:<visible|hidden>:<restored|minimised>`
 * or the same shape behind FOCUSFAIL. Parsing it (instead of a substring test)
 * keeps the visibility facts available to the log.
 * @param {string} stdout
 * @returns {{ok:boolean, line:string}|null}
 */
function readMarker(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/).map(line => line.trim())
  const line = lines.find(entry => entry.startsWith('FOCUSED:') || entry.startsWith('FOCUSFAIL:'))
  if (!line) return null
  return { ok: line.startsWith('FOCUSED:'), line: line.slice(0, 160) }
}

/**
 * The scripted route, kept as-is for machines where koffi is unavailable.
 * @param {{ titleSuffix?: string, flash?: boolean, attempts?: number, runner?: (script:string)=>Promise<{code:number,stdout:string,stderr:string}>, log?: (message:string)=>void }} [options]
 * @returns {Promise<{focused:boolean, reason?:string, attempts?:number}>}
 */
async function activateWithPowerShell(options = {}) {
  const titleSuffix = options.titleSuffix ?? DEFAULT_TITLE_SUFFIX
  const runner = options.runner ?? runPowerShell
  const attempts = Math.max(1, Math.min(5, options.attempts ?? 2))
  let last = { focused: false, reason: 'no-attempt' }
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const result = await runner(buildFocusScript(titleSuffix, options.flash === true))
      const marker = readMarker(result.stdout)
      if (marker?.ok) {
        return { focused: true, attempts: attempt, detail: marker.line }
      }
      if (result.stdout.includes('NOMATCH')) {
        last = { focused: false, reason: 'no-window' }
        break
      }
      if (marker || result.stdout.includes('FOCUSFAIL')) {
        last = {
          focused: false,
          reason: `foreground-locked:${(marker?.line ?? result.stdout).replace(/\s+/g, ' ').slice(0, 120)}`,
          detail: marker?.line ?? '',
        }
      } else {
        last = { focused: false, reason: `exit:${result.code}:${(result.stderr || 'unknown').slice(0, 200)}` }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      options.log?.(`focus failed: ${message}`)
      last = { focused: false, reason: `spawn-error:${message}` }
      break
    }
  }
  return { ...last, attempts }
}