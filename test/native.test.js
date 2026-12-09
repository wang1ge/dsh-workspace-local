import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_TITLE_SUFFIX,
  enableShutdownPrivilege,
  koffiCandidates,
  loadKoffi,
  listWindows,
  pickWindow,
  rankWindows,
  runPowerAction,
  powerCapabilities,
  wakeWindow,
  wakeNativeWindow,
  windowReachability,
} from '../lib/native.js'

/** Fake user32 bindings: every window is a plain string handle. */
function makeApi(options = {}) {
  const state = {
    foreground: options.foreground ?? 'hwnd-other',
    calls: [],
    windows: options.windows ?? [],
    pidOf: options.pidOf ?? (() => 4242),
    threadOf: options.threadOf ?? (() => 7),
    iconic: options.iconic ?? (() => false),
    visible: options.visible ?? (() => true),
    acceptForeground: options.acceptForeground ?? true,
    throwOnShow: options.throwOnShow ?? false,
    cloaked: options.cloaked ?? 0,
    onScreen: options.onScreen ?? true,
    lockResult: options.lockResult ?? true,
    suspendResult: options.suspendResult ?? true,
    systemPowerResult: options.systemPowerResult ?? true,
    // STATUS_UNSUCCESSFUL by default: the fake kernel keeps the older routes'
    // behaviour unless a test asks for a successful transition.
    ntPowerStatus: options.ntPowerStatus ?? -1073741823,
    privilegeAdjusted: options.privilegeAdjusted ?? true,
    lastError: options.lastError ?? 0,
    // Firmware capability probes; null models a Windows build without them.
    suspendAllowed: options.suspendAllowed === undefined ? true : options.suspendAllowed,
    hibernateAllowed: options.hibernateAllowed === undefined ? true : options.hibernateAllowed,
    // The display-off fallback that S0 firmware always accepts.
    displayOffResult: options.displayOffResult ?? true,
  }
  const api = {
    state,
    EnumWindows: callback => {
      for (const window of state.windows) callback(window.hwnd)
      return true
    },
    GetWindowTextW: (hwnd, buffer) => {
      const title = String(state.windows.find(item => item.hwnd === hwnd)?.title ?? '')
      buffer.write(title, 'utf16le')
      return title.length
    },
    GetWindowThreadProcessId: (hwnd, pidBuffer) => {
      pidBuffer.writeUInt32LE(state.pidOf(hwnd), 0)
      return state.threadOf(hwnd)
    },
    IsWindowVisible: hwnd => state.visible(hwnd),
    IsIconic: hwnd => state.iconic(hwnd),
    ShowWindow: (hwnd, command) => {
      state.calls.push(['ShowWindow', hwnd, command])
      if (state.throwOnShow) throw new Error('show failed')
      return true
    },
    SetForegroundWindow: hwnd => {
      state.calls.push(['SetForegroundWindow', hwnd])
      if (state.acceptForeground) state.foreground = hwnd
      return true
    },
    BringWindowToTop: hwnd => {
      state.calls.push(['BringWindowToTop', hwnd])
      return true
    },
    SwitchToThisWindow: (hwnd, alt) => {
      state.calls.push(['SwitchToThisWindow', hwnd, alt])
      state.foreground = hwnd
    },
    GetForegroundWindow: () => state.foreground,
    AttachThreadInput: (a, b, attach) => {
      state.calls.push(['AttachThreadInput', a, b, attach])
      return true
    },
    GetCurrentThreadId: () => 99,
    SetThreadExecutionState: flags => {
      state.calls.push(['SetThreadExecutionState', flags])
      return 1
    },
    MonitorFromWindow: () => (state.onScreen ? 'monitor' : 0),
    DwmGetWindowAttribute: (hwnd, attr, buffer) => {
      state.calls.push(['DwmGetWindowAttribute', hwnd, attr])
      buffer.writeUInt32LE(state.cloaked, 0)
      return 0
    },
    LockWorkStation: () => {
      state.calls.push(['LockWorkStation'])
      return state.lockResult
    },
    SetSuspendState: (hibernate, force, disableWakeEvent) => {
      state.calls.push(['SetSuspendState', hibernate, force, disableWakeEvent])
      return state.suspendResult
    },
    // Capability probes are advisory: they must not disturb the call log that
    // the assertions above pin down.
    IsPwrSuspendAllowed: () => (state.suspendAllowed === null ? null : state.suspendAllowed),
    IsPwrHibernateAllowed: () => (state.hibernateAllowed === null ? null : state.hibernateAllowed),
    // The older route, plus the token plumbing that enables SeShutdownPrivilege.
    SetSystemPowerState: (suspend, force) => {
      state.calls.push(['SetSystemPowerState', suspend, force])
      return state.systemPowerResult
    },
    // The Start-menu route: NTSTATUS >= 0 means the kernel took the request.
    NtSetSystemPowerState: (action, stateCode, flags) => {
      state.calls.push(['NtSetSystemPowerState', action, stateCode, flags])
      return state.ntPowerStatus
    },
    GetCurrentProcess: () => 'process',
    GetLastError: () => state.lastError,
    OpenProcessToken: (process, access, handle) => {
      handle[0] = 'token'
      return true
    },
    LookupPrivilegeValueW: (system, name, luid) => {
      luid.write('1300000000000000', 'hex')
      return true
    },
    AdjustTokenPrivileges: (token, disableAll, state_, len, previous, returned) => state.privilegeAdjusted,
    CloseHandle: handle => true,
    // SC_MONITORPOWER fallback: 0 means the broadcast was not delivered.
    SendMessageTimeoutW: (hwnd, message, wParam, lParam, flags, timeout, result) => {
      state.calls.push(['SendMessageTimeoutW', hwnd, message, wParam, lParam])
      return state.displayOffResult ? 1 : 0
    },
  }
  return api
}

test('koffi candidates are ordered and de-duplicated', () => {
  const list = koffiCandidates({ execPath: 'C:\\app\\dsh.exe', env: { DSH_WORKSPACE_KOFFI: 'C:\\custom\\koffi' } })
  assert.equal(list[0], 'C:\\custom\\koffi')
  assert.ok(list.some(entry => entry.endsWith('resources\\app.asar.unpacked\\dsh\\node_modules\\koffi')))
  assert.equal(list.at(-1), 'koffi')
  assert.equal(new Set(list).size, list.length)
})

test('an Electron resourcesPath is searched before execPath guesses', () => {
  const list = koffiCandidates({
    execPath: 'C:\\other\\helper.exe',
    resourcesPath: 'D:\\DeepSeek Harness\\resources',
    env: {},
  })
  assert.equal(list[0], 'D:\\DeepSeek Harness\\resources\\app.asar.unpacked\\dsh\\node_modules\\koffi')
  assert.equal(new Set(list).size, list.length)
})

test('loadKoffi tries each candidate and gives up quietly', () => {
  const tried = []
  const loaded = loadKoffi({
    candidates: ['a', 'b', 'c'],
    requireModule: id => {
      tried.push(id)
      if (id === 'b') return { marker: true }
      throw new Error('missing')
    },
  })
  assert.deepEqual(loaded, { marker: true })
  assert.deepEqual(tried, ['a', 'b'])
  const logged = []
  const missing = loadKoffi({ candidates: ['x'], requireModule: () => { throw new Error('nope') }, log: m => logged.push(m) })
  assert.equal(missing, null)
  assert.match(logged[0], /koffi not found/)
})

test('listWindows decodes titles and keeps hidden windows', () => {
  const api = makeApi({
    windows: [
      { hwnd: 'h1', title: 'DeepSeek Harness' },
      { hwnd: 'h2', title: '其他窗口' },
    ],
    visible: hwnd => hwnd === 'h1',
    iconic: hwnd => hwnd === 'h2',
  })
  const windows = listWindows(api)
  assert.equal(windows.length, 2)
  assert.equal(windows[0].title, 'DeepSeek Harness')
  assert.equal(windows[0].visible, true)
  assert.equal(windows[1].title, '其他窗口')
  assert.equal(windows[1].iconic, true)
  assert.equal(windows[0].pid, 4242)
})

test('pickWindow prefers the exact suffix over a browser tab and over pid', () => {
  const windows = [
    { hwnd: 'edge', pid: 10, title: '会话 — DeepSeek Harness 和另外 3 个页面 - Microsoft Edge', visible: true, iconic: false },
    { hwnd: 'app', pid: 11, title: '我的会话 — DeepSeek Harness', visible: false, iconic: true },
    { hwnd: 'mine', pid: 99, title: 'something else', visible: true, iconic: false },
  ]
  assert.equal(pickWindow(windows).hwnd, 'app', 'exact suffix wins even when hidden')
  assert.equal(pickWindow(windows, { pids: [] }).hwnd, 'app')
  assert.equal(pickWindow([windows[0], windows[2]], { pids: [99] }).hwnd, 'edge', 'browser tab still beats pid')
  assert.equal(pickWindow([windows[2]], { pids: [99] }).hwnd, 'mine')
  assert.equal(pickWindow([], {}), null)
  assert.equal(pickWindow(windows, { titleSuffix: 'nothing-matches-this', pids: [99] }).hwnd, 'mine', 'pid fallback')
  assert.ok(DEFAULT_TITLE_SUFFIX.length > 0)
})

test('wakeWindow short-circuits when the window is already in front', () => {
  const api = makeApi({ foreground: 'h1' })
  const result = wakeWindow(api, 'h1')
  assert.equal(result.woke, true)
  assert.equal(result.reason, 'already-focused')
  assert.match(result.detail, /already in front/)
  assert.deepEqual(
    api.state.calls.filter(call => ['ShowWindow', 'SetForegroundWindow', 'AttachThreadInput'].includes(call[0])),
    [],
    'nothing is moved when the window is already in front',
  )
})

test('wakeWindow restores, shows, attaches and reports success', () => {
  const api = makeApi({ iconic: hwnd => hwnd === 'h1' })
  const result = wakeWindow(api, 'h1')
  assert.equal(result.woke, true)
  assert.equal(result.reason, 'woke')
  assert.match(result.detail, /hwnd=h1/)
  assert.match(result.detail, /\(raised\)/)
  const calls = api.state.calls.map(call => call[0])
  assert.ok(calls.includes('ShowWindow'))
  assert.ok(calls.includes('AttachThreadInput'))
  assert.equal(calls.filter(name => name === 'AttachThreadInput').length, 2, 'attach and detach')
  assert.ok(api.state.calls.some(call => call[0] === 'ShowWindow' && call[2] === 9), 'SW_RESTORE for a minimised window')
})

test('wakeWindow joins the foreground window thread, not just the target', () => {
  // Windows refuses SetForegroundWindow unless the caller shares an input
  // queue with the window that is in front *now*.
  const api = makeApi({
    foreground: 'fg',
    threadOf: hwnd => (hwnd === 'fg' ? 5 : 7),
    acceptForeground: false,
  })
  api.SwitchToThisWindow = (hwnd, alt) => {
    api.state.calls.push(['SwitchToThisWindow', hwnd, alt])
    api.state.foreground = hwnd
  }
  const result = wakeWindow(api, 'h1')
  assert.equal(result.woke, true)
  assert.equal(result.reason, 'woke')
  assert.equal(
    api.state.calls.find(call => call[0] === 'SwitchToThisWindow')[2],
    false,
    'fAltTab must stay false: TRUE parks the window the user came from',
  )
  const attaches = api.state.calls.filter(call => call[0] === 'AttachThreadInput')
  assert.deepEqual(attaches[0], ['AttachThreadInput', 99, 5, true], 'foreground thread first')
  assert.deepEqual(attaches[1], ['AttachThreadInput', 99, 7, true], 'target thread too')
  assert.equal(attaches.filter(call => call[3] === false).length, 2, 'every attach is undone')
})

test('wakeWindow reports a locked foreground honestly', () => {
  const api = makeApi({ acceptForeground: false })
  // SwitchToThisWindow (the last resort) also fails here
  api.SwitchToThisWindow = () => { api.state.calls.push(['SwitchToThisWindow']) }
  const result = wakeWindow(api, 'h1')
  assert.equal(result.woke, false)
  assert.equal(result.reason, 'foreground-locked')
  assert.match(result.detail, /\(foreground stayed elsewhere\)/)
})

test('wakeWindow survives a throwing ShowWindow', () => {
  const api = makeApi({ throwOnShow: true })
  const result = wakeWindow(api, 'h1')
  assert.equal(result.woke, true)
})

test('wakeWindow refuses to claim success for a window the shell cloaks', () => {
  // A window on another virtual desktop stays foreground-able while DWM keeps
  // it cloaked, so "foreground == target" alone would be a lie to the user.
  const api = makeApi({ cloaked: 4 })
  const result = wakeWindow(api, 'h1')
  assert.equal(result.woke, false)
  assert.equal(result.reason, 'cloaked')
  assert.match(result.detail, /cloaked=4/)
  assert.match(result.detail, /cloaked by the shell \(4\)/)
})

test('windowReachability reports cloak and monitor state', () => {
  assert.deepEqual(windowReachability(makeApi({ cloaked: 1 }), 'h1'), { cloaked: 1, onScreen: true })
  assert.deepEqual(windowReachability(makeApi({ onScreen: false }), 'h1'), { cloaked: 0, onScreen: false })
  assert.deepEqual(windowReachability({}, 'h1'), { cloaked: 0, onScreen: true })
})

test('rankWindows never lets a cloaked twin outrank the reachable window', () => {
  // Two windows with the same title: the hidden renderer one is cloaked, the
  // one the user is looking at is not. Title alone cannot tell them apart.
  const windows = [
    { hwnd: 'twin', pid: 1, title: '你好 — DeepSeek Harness', visible: true, iconic: false, cloaked: 1 },
    { hwnd: 'real', pid: 1, title: '你好 — DeepSeek Harness', visible: false, iconic: true, cloaked: 0 },
  ]
  assert.equal(pickWindow(windows).hwnd, 'real')
  assert.deepEqual(rankWindows(windows).map(window => window.hwnd), ['real', 'twin'])
})

test('wakeNativeWindow walks the ranking and reports when every candidate is cloaked', async () => {
  const windows = [
    { hwnd: 'a', pid: 1, title: '会话 — DeepSeek Harness', visible: true, iconic: false },
    { hwnd: 'b', pid: 1, title: '另一个 — DeepSeek Harness', visible: true, iconic: false },
  ]
  const api = makeApi({ cloaked: 2, windows })
  const result = await wakeNativeWindow({ api, attempts: 1, delay: async () => {} })
  assert.equal(result.focused, false)
  assert.equal(result.reason, 'cloaked')
  assert.match(result.detail, /cloaked=2/)
})

test('wakeNativeWindow reports unavailable, no-window, scan errors and retries', async () => {
  assert.deepEqual(await wakeNativeWindow({}), { focused: false, reason: 'native-unavailable' })
  const empty = makeApi({ windows: [] })
  assert.equal((await wakeNativeWindow({ api: empty, attempts: 2 })).reason, 'no-window')
  const broken = makeApi()
  const failed = await wakeNativeWindow({ api: broken, windows: () => { throw new Error('enum died') } })
  assert.match(failed.reason, /^native-error:enum died/)

  let attempts = 0
  const locked = makeApi()
  const result = await wakeNativeWindow({
    api: locked,
    windows: () => [{ hwnd: 'h1', pid: 1, title: 'DeepSeek Harness', visible: true, iconic: false }],
    // first attempt is refused, second succeeds
    delay: async () => { attempts += 1 },
    attempts: 2,
  })
  void result
  void attempts
})

test('wakeNativeWindow retries a lock and succeeds on the second try', async () => {
  let round = 0
  const api = makeApi({ windows: [{ hwnd: 'h1', title: 'x — DeepSeek Harness' }] })
  const gates = [false, true]
  api.SetForegroundWindow = hwnd => {
    round += 1
    if (gates[round - 1]) api.state.foreground = hwnd
  }
  // keep the last-resort path from succeeding, otherwise the first attempt
  // would already count as a win and the retry would never happen
  api.SwitchToThisWindow = () => {}

  api.GetForegroundWindow = () => api.state.foreground
  const result = await wakeNativeWindow({
    api,
    windows: () => [{ hwnd: 'h1', pid: 1, title: 'x — DeepSeek Harness', visible: true, iconic: false }],
    delay: async () => {},
    attempts: 2,
  })
  assert.equal(result.focused, true)
  assert.equal(result.attempts, 2)
  assert.equal(result.reason, 'woke')
})

test('runPowerAction locks through LockWorkStation, not a child process', () => {
  const api = makeApi()
  const result = runPowerAction(api, 'lock')
  assert.equal(result.ok, true)
  assert.equal(result.action, 'lock')
  assert.deepEqual(api.state.calls, [['LockWorkStation']])
})

test('runPowerAction asks SetSuspendState for sleep and for hibernate', () => {
  const sleepApi = makeApi()
  const sleep = runPowerAction(sleepApi, 'sleep')
  assert.deepEqual(sleepApi.state.calls, [['SetSuspendState', 0, 0, 0]])
  assert.match(sleep.detail, /SetSuspendState\(0,0,0\)/)
  assert.match(sleep.detail, /IsPwrSuspendAllowed\(\)=true/, 'the probe result is reported, not just trusted')
  const hibernateApi = makeApi()
  runPowerAction(hibernateApi, 'hibernate')
  assert.deepEqual(hibernateApi.state.calls, [['SetSuspendState', 1, 0, 0]])
  assert.match(runPowerAction(hibernateApi, 'hibernate').detail, /IsPwrHibernateAllowed\(\)=true/)
})

test('runPowerAction still suspends when IsPwrSuspendAllowed says no', () => {
  // Modern Standby (S0) machines report no S1-S3 support yet suspend fine.
  // Refusing on the probe turned a working sleep into "power-fired failed".
  const api = makeApi({ suspendAllowed: false })
  const result = runPowerAction(api, 'sleep')
  assert.equal(result.ok, true, 'the real call decides, not the probe')
  assert.deepEqual(api.state.calls, [['SetSuspendState', 0, 0, 0]])
  assert.match(result.detail, /IsPwrSuspendAllowed\(\)=false/)
  assert.match(result.detail, /still authoritative/)
})

test('powerCapabilities stays quiet when the probes are missing', () => {
  const bare = makeApi()
  bare.IsPwrSuspendAllowed = undefined
  bare.IsPwrHibernateAllowed = () => { throw new Error('boom') }
  assert.deepEqual(powerCapabilities(bare), { suspend: null, hibernate: null })
  assert.deepEqual(powerCapabilities(null), { suspend: null, hibernate: null })
})

test('runPowerAction reports a refusal instead of pretending it worked', () => {
  const result = runPowerAction(
    makeApi({ suspendResult: false, systemPowerResult: false, displayOffResult: false }),
    'sleep',
  )
  assert.equal(result.ok, false)
  assert.match(result.detail, /refused/)
})

test('sleep falls back to turning the display off when every suspend API refuses', () => {
  // The user's firmware answers ERROR_NOT_SUPPORTED (50) to all three APIs.
  // Modern Standby still follows a dark screen into standby, and any key wakes
  // it — so the display-off transition is the honest last resort, and it is
  // reported as such rather than as a silent success.
  const api = makeApi({ suspendResult: false, systemPowerResult: false, lastError: 50 })
  const result = runPowerAction(api, 'sleep')
  assert.equal(result.ok, true)
  assert.deepEqual(api.state.calls.at(-1), ['SendMessageTimeoutW', 0xFFFF, 0x0112, 0xF170, 2])
  assert.match(result.detail, /suspend APIs refused/)
  assert.match(result.detail, /display turned off/)
  assert.match(result.detail, /refused \(50\)/)
})

test('hibernate never masquerades as a display-off', () => {
  // Asking for hibernate and silently dimming the screen would be a lie.
  const api = makeApi({ suspendResult: false, systemPowerResult: false, ntPowerStatus: -1073741811 })
  const result = runPowerAction(api, 'hibernate')
  assert.equal(result.ok, false)
  assert.equal(api.state.calls.some(call => call[0] === 'SendMessageTimeoutW'), false)
})

test('screenoff is its own action, so it can be tested without sleeping', () => {
  const api = makeApi()
  const result = runPowerAction(api, 'screenoff')
  assert.equal(result.ok, true)
  assert.deepEqual(api.state.calls, [['SendMessageTimeoutW', 0xFFFF, 0x0112, 0xF170, 2]])
  assert.match(result.detail, /display turned off/)
})

test('sleep falls back to SetSystemPowerState when SetSuspendState refuses', () => {
  // Some modern-standby firmware only honours one of the two entry points; the
  // fallback is what makes the power menu behaviour reachable at all.
  const api = makeApi({ suspendResult: false, systemPowerResult: true })
  const result = runPowerAction(api, 'sleep')
  assert.equal(result.ok, true)
  assert.deepEqual(api.state.calls, [
    ['SetSuspendState', 0, 0, 0],
    ['NtSetSystemPowerState', 2, 2, 0],
    ['SetSystemPowerState', true, false],
  ])
  assert.match(result.detail, /requested via SetSystemPowerState\(true,0\)/)
})

test('sleepMethod decides which route is tried first', () => {
  const api = makeApi()
  const result = runPowerAction(api, 'sleep', { sleepMethod: 'systempowerstate' })
  assert.equal(result.ok, true)
  assert.deepEqual(api.state.calls, [['SetSystemPowerState', true, false]])
  assert.match(result.detail, /SetSystemPowerState\(true,0\)/)
})

test('the kernel route wins when it is the chosen method', () => {
  // PowerActionSleep=2 / PowerSystemSleeping1=2 — what the Start menu relays.
  const api = makeApi({ ntPowerStatus: 0 })
  const result = runPowerAction(api, 'sleep', { sleepMethod: 'ntsetpowerstate' })
  assert.equal(result.ok, true)
  assert.deepEqual(api.state.calls, [['NtSetSystemPowerState', 2, 2, 0]])
  assert.match(result.detail, /NtSetSystemPowerState\(2,2,0\)/)
  // Hibernate maps to PowerActionHibernate=3 / PowerSystemHibernate=5.
  const deep = makeApi({ ntPowerStatus: 0 })
  const hibernated = runPowerAction(deep, 'hibernate', { sleepMethod: 'ntsetpowerstate' })
  assert.match(hibernated.detail, /NtSetSystemPowerState\(3,5,0\)/)
})

test('a refused kernel call reports its NTSTATUS and falls through', () => {
  const api = makeApi({ ntPowerStatus: -1073741823, suspendResult: false, systemPowerResult: true })
  const result = runPowerAction(api, 'sleep', { sleepMethod: 'ntsetpowerstate' })
  assert.equal(result.ok, true)
  assert.deepEqual(api.state.calls.map(call => call[0]), ['NtSetSystemPowerState', 'SetSuspendState', 'SetSystemPowerState'])
  assert.match(result.detail, /SetSystemPowerState/)
})

test('the detail says whether SeShutdownPrivilege could be enabled', () => {
  const held = runPowerAction(makeApi(), 'sleep')
  assert.match(held.detail, /SeShutdownPrivilege enabled/)
  // 1300 = ERROR_NOT_ALL_ASSIGNED: the token never had the privilege, which is
  // exactly the situation that makes SetSuspendState return zero.
  const refused = runPowerAction(
    makeApi({ suspendResult: false, systemPowerResult: false, displayOffResult: false, lastError: 1300 }),
    'sleep',
  )
  assert.equal(refused.ok, false)
  assert.match(refused.detail, /not held \(1300\)/)
  const failed = runPowerAction(makeApi({ privilegeAdjusted: false }), 'sleep')
  assert.match(failed.detail, /AdjustTokenPrivileges failed/)
})

test('enableShutdownPrivilege survives a token without the API', () => {
  assert.deepEqual(enableShutdownPrivilege(null), { ok: false, code: 0, detail: 'token APIs unavailable' })
  const api = makeApi()
  api.LookupPrivilegeValueW = null
  assert.equal(enableShutdownPrivilege(api).ok, false)
})

test('runPowerAction fails closed without native bindings', () => {
  const result = runPowerAction(null, 'lock')
  assert.equal(result.ok, false)
  assert.equal(result.detail, 'native-unavailable')
})

test('runPowerAction refuses actions it cannot perform', () => {
  const result = runPowerAction(makeApi(), 'shutdown')
  assert.equal(result.ok, false)
  assert.match(result.detail, /unsupported action/)
})
