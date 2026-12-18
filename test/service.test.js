import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceService } from '../lib/service.js'
import { PHASES } from '../lib/idlewatch.js'

const T0 = Date.parse('2026-11-13T20:00:00+08:00')

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ws-test-'))
  return dir
}

function makeService(options = {}) {
  let now = options.start ?? T0
  const calls = { sessions: [], focus: 0, power: [], powerActions: [], powerOptions: [], logs: [] }
  const service = new WorkspaceService({
    dir: options.dir ?? tempDir(),
    now: () => now,
    startSession: options.startSession ?? (async plan => {
      calls.sessions.push(plan.id)
      return { sessionId: 'sess-' + plan.id }
    }),
    listRunningSessions: options.listRunningSessions ?? (async () => []),
    focusWindow: options.focusWindow ?? (async () => {
      calls.focus += 1
      return { focused: true }
    }),
    diagnoseFocus: options.diagnoseFocus,
    powerDiagnostics: options.powerDiagnostics,
    nativePower: options.nativePower ?? ((action, nativeOptions) => {
      calls.powerActions.push(action)
      calls.powerOptions.push(nativeOptions ?? {})
      return { ok: true, detail: `native ${action}` }
    }),
    power: {
      update: desired => calls.power.push(desired),
      status: () => ({ desired: calls.power.at(-1) ?? false, active: false, platform: 'win32' }),
      dispose: () => {},
    },
    log: message => calls.logs.push(message),
  })
  service.load()
  return { service, calls, tick: (/** @type {number} */ ms) => { now += ms }, now: () => now }
}

/** flush microtasks of the awaited startSession chain */
async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

test('setSettings clamps grace and arms the watchdog', () => {
  const { service } = makeService()
  service.apply({ type: 'setSettings', settings: { features: { sleepTask: true }, sleepTask: { graceMinutes: 0 } } })
  assert.equal(service.settingsFile.value.sleepTask.graceMinutes, 0.1)
  assert.equal(service.watchdog.armed, true)
  service.apply({ type: 'setSettings', settings: { features: { sleepTask: false } } })
  assert.equal(service.watchdog.armed, false)
  assert.equal(service.watchdog.phase, PHASES.DISABLED)
})

test('keep-awake follows the sleep task: on only while it is armed', () => {
  const { service, calls } = makeService()
  assert.deepEqual(calls.power.at(-1), false)
  // Task plans no longer live here; the keep-awake now follows the watchdog:
// switching the feature on arms it (one press), switching it off releases.
  service.apply({ type: 'setSettings', settings: { features: { sleepTask: true } } })
  assert.equal(calls.power.at(-1), true)
  service.apply({ type: 'setSettings', settings: { night: { preventIdleSleep: false } } })
  assert.equal(calls.power.at(-1), false)
  service.apply({ type: 'setSettings', settings: { night: { preventIdleSleep: true } } })
  assert.equal(calls.power.at(-1), true)
  service.apply({ type: 'setSettings', settings: { features: { sleepTask: false } } })
  assert.equal(calls.power.at(-1), false)
})

test('auto-return broadcasts session-ended and wakes window when last session ends', async () => {
  const { service, calls } = makeService()
  service.apply({ type: 'setSettings', settings: { features: { autoReturn: true } } })
  const seen = []
  service.subscribe(event => seen.push(event.type))
  service.onSessionStatus({ sessionId: 'a', running: true })
  service.onSessionStatus({ sessionId: 'b', running: true })
  await flush()
  service.onSessionStatus({ sessionId: 'a', running: false })
  await flush()
  assert.ok(seen.includes('session-ended'))
  assert.ok(!seen.includes('auto-return'), 'no wake while session b still runs')
  assert.equal(calls.focus, 0)
  service.onSessionStatus({ sessionId: 'b', running: false })
  await flush()
  assert.ok(seen.includes('auto-return'))
  assert.equal(calls.focus, 1)
})

test('auto-return records the wake in the visible log', async () => {
  const { service } = makeService()
  service.apply({ type: 'setSettings', settings: { features: { autoReturn: true } } })
  service.onSessionStatus({ sessionId: 'a', running: true })
  service.onSessionStatus({ sessionId: 'a', running: false })
  await flush()
  const events = service.logFile.value.entries.map(entry => entry.event)
  assert.ok(events.includes('session-ended'), 'end is logged')
  assert.ok(events.includes('auto-return-woke'), 'successful wake is logged')
})

test('a failed wake is logged with its reason instead of claiming success', async () => {
  const { service } = makeService({ focusWindow: async () => ({ focused: false, reason: 'no-window' }) })
  service.apply({ type: 'setSettings', settings: { features: { autoReturn: true } } })
  service.onSessionStatus({ sessionId: 'a', running: true })
  service.onSessionStatus({ sessionId: 'a', running: false })
  await flush()
  const entries = service.logFile.value.entries
  const failure = entries.find(entry => entry.event === 'auto-return-wake-failed')
  assert.ok(failure, 'failure is visible in the page log')
  assert.equal(failure.detail, 'no-window')
  assert.ok(!entries.some(entry => entry.event === 'auto-return-woke'))
})

test('api-session/removed ends a tracked session and wakes the window', async () => {
  const { service, calls } = makeService()
  service.apply({ type: 'setSettings', settings: { features: { autoReturn: true } } })
  service.onSessionStatus({ sessionId: 'r1', running: true })
  service.onSessionRemoved('r1')
  await flush()
  assert.equal(service.runningSessions.size, 0)
  assert.equal(calls.focus, 1)
  // an unknown id is ignored rather than waking nothing
  service.onSessionRemoved('never-seen')
  await flush()
  assert.equal(calls.focus, 1)
})

test('watchdog fires dry-run shutdown after full idle grace', async () => {
  const { service, calls, tick } = makeService()
  service.apply({ type: 'setSettings', settings: { features: { sleepTask: true }, sleepTask: { graceMinutes: 5 } } })
  service.onSessionStatus({ sessionId: 'a', running: true })
  service.onSessionStatus({ sessionId: 'a', running: false })
  // graceMs counts from the first fully-idle sample; recentLaunchAt is 0 at T0,
  // so LAUNCH_SETTLE only covers the first minute.
  for (let minute = 0; minute < 7; minute++) {
    tick(60_000)
    service.tickWatchdog()
  }
  assert.equal(service.watchdog.phase, PHASES.FIRED)
  await flush()
  assert.ok(service.logFile.value.entries.some(entry => entry.event === 'power-dryrun-fired'))
  assert.ok(calls.power.includes(false), 'keep-awake released before firing')
})

test('watchdog does not fire while a session runs or state is unknown', () => {
  const { service, tick } = makeService({ listRunningSessions: async () => { throw new Error('no gateway') } })
  service.apply({ type: 'setSettings', settings: { features: { sleepTask: true } } })
  service.onSessionStatus({ sessionId: 'a', running: true })
  for (let minute = 0; minute < 10; minute++) {
    tick(60_000)
    service.tickWatchdog()
  }
  assert.notEqual(service.watchdog.phase, PHASES.FIRED)
})

test('snooze action holds the watchdog off', () => {
  const { service, tick } = makeService()
  service.apply({ type: 'setSettings', settings: { features: { sleepTask: true }, sleepTask: { graceMinutes: 5 } } })
  service.onSessionStatus({ sessionId: 'a', running: true })
  service.onSessionStatus({ sessionId: 'a', running: false })
  tick(4 * 60_000)
  service.tickWatchdog()
  service.apply({ type: 'snoozeShutdown', ms: 10 * 60_000 })
  assert.equal(service.watchdog.phase, PHASES.SNOOZED)
  for (let minute = 0; minute < 6; minute++) {
    tick(60_000)
    service.tickWatchdog()
  }
  assert.notEqual(service.watchdog.phase, PHASES.FIRED)
})

test('snoozeShutdown takes minutes from the bar and rearmWatchdog undoes it', () => {
  const { service, tick, now } = makeService()
  service.apply({ type: 'setSettings', settings: { features: { sleepTask: true } } })
  service.onSessionStatus({ sessionId: 'a', running: true })
  service.onSessionStatus({ sessionId: 'a', running: false })
  const before = now()
  const result = service.apply({ type: 'snoozeShutdown', minutes: 45 })
  assert.equal(result.ok, true)
  assert.equal(service.watchdog.phase, PHASES.SNOOZED)
  assert.equal(result.until, before + 45 * 60_000)
  assert.equal(service.watchdog.status().snoozeUntil, before + 45 * 60_000)
  const rearmed = service.apply({ type: 'rearmWatchdog' })
  assert.equal(rearmed.ok, true)
  assert.equal(service.watchdog.phase, PHASES.ARMED_WAIT)
  assert.equal(service.watchdog.status().snoozeUntil, 0)
  assert.equal(service.watchdog.status().latched, false)
  // and the countdown starts over instead of firing at once
  service.tickWatchdog()
  tick(60_000)
  service.tickWatchdog()
  assert.equal(service.watchdog.phase, PHASES.COUNTDOWN)
})

test('fractional minute settings survive and reach the watchdog in milliseconds', () => {
  const { service, now } = makeService()
  // 0.5 minutes = 30 seconds: short enough to try the whole countdown out.
  service.apply({ type: 'setSettings', settings: { sleepTask: { graceMinutes: 0.5, snoozeMinutes: 0.2 } } })
  const settings = service.settingsFile.value
  assert.equal(settings.sleepTask.graceMinutes, 0.5)
  assert.equal(settings.sleepTask.snoozeMinutes, 0.2)
  assert.equal(service.graceMs(), 30_000)
  assert.equal(service.watchdog.graceMs, 30_000)
  const snoozed = service.apply({ type: 'snoozeShutdown', minutes: 0.5 })
  assert.equal(snoozed.until, now() + 30_000)
})

test('a dwell time below the floor is clamped instead of becoming zero', () => {
  const { service } = makeService()
  // 0.001 min would fire on the very next tick; the floor keeps the countdown
  // observable and stops a typo from shutting the machine down immediately.
  service.apply({ type: 'setSettings', settings: { sleepTask: { graceMinutes: 0.001, snoozeMinutes: -3 } } })
  assert.equal(service.settingsFile.value.sleepTask.graceMinutes, 0.1)
  assert.equal(service.settingsFile.value.sleepTask.snoozeMinutes, 0.1)
  assert.equal(service.graceMs(), 6_000)
})

test('a fired dry run stays latched until the user re-arms it', async () => {
  const { service, calls, tick } = makeService()
  service.apply({ type: 'setSettings', settings: { features: { sleepTask: true }, sleepTask: { graceMinutes: 5 } } })
  service.onSessionStatus({ sessionId: 'a', running: true })
  service.onSessionStatus({ sessionId: 'a', running: false })
  for (let minute = 0; minute < 7; minute++) {
    tick(60_000)
    service.tickWatchdog()
  }
  assert.equal(service.watchdog.phase, PHASES.FIRED)
  await flush()
  assert.equal(service.watchdog.status().latched, true)
  const firesAfterFirst = calls.power.length
  // An hour later, still nothing: a dry run must not shut down behind the
  // user's back (this is what the "paused until ..." line used to hide).
  for (let minute = 0; minute < 60; minute++) {
    tick(60_000)
    service.tickWatchdog()
  }
  assert.equal(service.watchdog.phase, PHASES.FIRED)
  assert.equal(calls.power.length, firesAfterFirst, 'no second keep-awake toggle means no second fire')
  await flush()
  assert.equal(service.logFile.value.entries.filter(entry => entry.event === 'power-dryrun-fired').length, 1)

  service.apply({ type: 'rearmWatchdog' })
  assert.equal(service.watchdog.phase, PHASES.ARMED_WAIT)
  for (let minute = 0; minute < 7; minute++) {
    tick(60_000)
    service.tickWatchdog()
  }
  await flush()
  assert.equal(service.watchdog.phase, PHASES.FIRED)
  assert.equal(service.logFile.value.entries.filter(entry => entry.event === 'power-dryrun-fired').length, 2, 're-arm allows exactly one more fire')
})

test('snooze length is clamped and stored', () => {
  const { service } = makeService()
  service.apply({ type: 'setSettings', settings: { sleepTask: { snoozeMinutes: 0 } } })
  assert.equal(service.settingsFile.value.sleepTask.snoozeMinutes, 0.1)
  service.apply({ type: 'setSettings', settings: { sleepTask: { snoozeMinutes: 5000 } } })
  assert.equal(service.settingsFile.value.sleepTask.snoozeMinutes, 1440)
  service.apply({ type: 'setSettings', settings: { sleepTask: { snoozeMinutes: 45 } } })
  assert.equal(service.settingsFile.value.sleepTask.snoozeMinutes, 45)
  service.apply({ type: 'setSettings', settings: { sleepTask: { snoozeMinutes: 2.5 } } })
  assert.equal(service.settingsFile.value.sleepTask.snoozeMinutes, 2.5)
})

test('refreshRunningFromList marks ended sessions and survives failure', async () => {
  const seen = []
  const { service, calls, tick } = makeService({ listRunningSessions: async () => [] })
  service.subscribe(event => seen.push(event.type))
  // seed as running through the status event, then a refresh where it vanished
  service.onSessionStatus({ sessionId: 'gone', running: true })
  await service.refreshRunningFromList()
  assert.equal(service.runningKnown, true)
  assert.equal(service.runningSessions.size, 0)
  assert.ok(seen.includes('session-ended'))
  const broken = makeService({ listRunningSessions: async () => { throw new Error('nope') } })
  await broken.service.refreshRunningFromList()
  assert.equal(broken.service.runningKnown, false)
  tick(1)
  void calls
})

test('unknown action and bad action shapes are rejected', () => {
  const { service } = makeService()
  assert.equal(service.apply(null).error, 'bad-action')
  assert.equal(service.apply({ type: 'launchTheMissiles' }).error, 'unknown-action:launchTheMissiles')
})

test('onAttention wakes only when feature 1, wakeWindow and wakeOnPrompt allow it', async () => {
  const { service, calls } = makeService()
  // feature 1 off 鈫?nothing
  await service.onAttention('approval')
  assert.equal(calls.focus, 0)
  service.apply({ type: 'setSettings', settings: { features: { autoReturn: true } } })
  await service.onAttention('approval')
  assert.equal(calls.focus, 1)
  // a session must not be considered finished by an attention wake
  service.onSessionStatus({ sessionId: 'busy', running: true })
  await service.onAttention('question')
  assert.equal(calls.focus, 2)
  assert.equal(service.runningSessions.size, 1)
  // the switch opts out
  service.apply({ type: 'setSettings', settings: { autoReturn: { wakeOnPrompt: false } } })
  await service.onAttention('approval')
  assert.equal(calls.focus, 2)
  assert.ok(service.logFile.value.entries.some(entry => entry.event === 'attention-woke' && entry.detail === 'approval'))
})

test('attention keeps the session bookkeeping intact and records failures', async () => {
  const { service } = makeService({ focusWindow: async () => ({ focused: false, reason: 'no-window' }) })
  service.apply({ type: 'setSettings', settings: { features: { autoReturn: true } } })
  service.onSessionStatus({ sessionId: 'a', running: true })
  await service.onAttention('approval')
  assert.equal(service.runningSessions.size, 1, 'attention must not end the session')
  const failed = service.logFile.value.entries.find(entry => entry.event === 'attention-wake-failed')
  assert.ok(failed)
  assert.match(failed.detail, /no-window/)
})

test('testWake reports which method won and logs it', async () => {
  const ok = makeService({ focusWindow: async () => ({ focused: true, method: 'native', attempts: 1, detail: 'hwnd=1 visible restored' }) })
  const result = await ok.service.apply({ type: 'testWake' })
  assert.deepEqual(result, {
    ok: true,
    focused: true,
    method: 'native',
    reason: null,
    detail: 'hwnd=1 visible restored',
  })
  assert.ok(ok.service.logFile.value.entries.some(
    entry => entry.event === 'wake-test-ok' && entry.detail === 'native hwnd=1 visible restored',
  ))
  const bad = makeService({ focusWindow: async () => ({ focused: false, reason: 'no-window', method: 'powershell' }) })
  const failed = await bad.service.apply({ type: 'testWake' })
  assert.equal(failed.focused, false)
  assert.equal(failed.reason, 'no-window')
  assert.ok(bad.service.logFile.value.entries.some(entry => entry.event === 'wake-test-failed'))
})

test('testWake honours a delay so the user can move focus away first', async () => {
  const calls = []
  const { service } = makeService({
    focusWindow: async () => {
      calls.push(Date.now())
      return { focused: true, method: 'native', detail: 'hwnd=9 already in front' }
    },
  })
  const started = Date.now()
  const result = await service.apply({ type: 'testWake', delayMs: 60 })
  const elapsed = Date.now() - started
  assert.equal(result.focused, true)
  assert.equal(calls.length, 1)
  assert.ok(elapsed >= 50, `waited ${elapsed}ms`)
  // Junk in the delay field must not park the request.
  const junk = await service.apply({ type: 'testWake', delayMs: 'soon' })
  assert.equal(junk.focused, true)
})

test('cancelShutdown re-arms at the next 08:00 instead of snoozing for a year', () => {
  const { service, now } = makeService()
  service.apply({ type: 'setSettings', settings: { features: { sleepTask: true } } })
  const result = service.apply({ type: 'cancelShutdown' })
  assert.equal(result.ok, true)
  // 08:00 是本地墙钟目标，断言墙钟而不是写死某个时区的时间戳：
  // 之前钉死 +08:00，在 UTC 的 CI runner 上会差 8 小时（GitHub Actions 就是这么红的）。
  const until = new Date(result.until)
  assert.equal(until.getHours(), 8, `re-armed at ${until.toString()}, not 08:00 local`)
  assert.equal(until.getMinutes(), 0)
  const gap = result.until - now()
  assert.ok(gap > 0 && gap <= 24 * 3600_000, `re-armed in ${gap}ms instead of the coming morning`)
  assert.equal(service.watchdog.phase, PHASES.SNOOZED)
  assert.ok(service.logFile.value.entries.some(entry => entry.event === 'shutdown-cancelled'))
})

test('load() heals a settings file written by an older version', () => {
  const dir = tempDir()
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ version: 1, features: { autoReturn: true } }))
  const { service } = makeService({ dir })
  const settings = service.settingsFile.value
  assert.equal(settings.wake.method, 'auto')
  assert.equal(settings.wake.titleSuffix, 'DeepSeek Harness')
  assert.equal(settings.autoReturn.wakeOnPrompt, true)
  // taskPlans is gone: an old file carrying it must not resurrect the key
  assert.equal('taskPlans' in settings.features, false)
})

test('housekeeping skips the session scan when every feature is off', async () => {
  let scans = 0
  const { service } = makeService({ listRunningSessions: async () => { scans += 1; return [] } })
  await service.tickHousekeeping()
  assert.equal(scans, 0, 'all features off: only keep-awake is refreshed')
  service.apply({ type: 'setSettings', settings: { features: { autoReturn: true } } })
  await service.tickHousekeeping()
  assert.equal(scans, 1)
  await service.tickHousekeeping()
  assert.equal(scans, 1, 'second call inside the 60 s window is skipped')
})

test('diagnose is read-only and passes the wake options through', async () => {
  const seen = []
  const { service } = makeService({
    diagnoseFocus: options => {
      seen.push(options)
      return {
        nativeAvailable: true,
        windowCount: 3,
        picked: { hwnd: '1182092', visible: true, iconic: false, title: '浣犲ソ 鈥?DeepSeek Harness', reachability: { cloaked: 1, onScreen: true } },
        foreground: { hwnd: '68230', title: 'Edge' },
        windows: [{ hwnd: '1182092', visible: true, title: '浣犲ソ 鈥?DeepSeek Harness' }],
      }
    },
  })
  const result = await service.apply({ type: 'diagnose' })
  assert.equal(result.ok, true)
  assert.equal(result.diagnosis.windowCount, 3)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].allowPowerShell, false, 'the scripted route is off by default')
  assert.equal(seen[0].method, 'auto')
  // The page shows the diagnosis, but a failed wake is read after the fact:
  // the log has to carry the picked window and its cloak state.
  const logged = service.logFile.value.entries.find(entry => entry.event === 'diagnose')
  assert.ok(logged, 'diagnose is recorded')
  assert.match(logged.detail, /picked hwnd=1182092 .*cloaked=1/)
  assert.match(logged.detail, /fg=68230/)
})

test('diagnose appends the system power report and logs the sleep states', async () => {
  const { service } = makeService({
    diagnoseFocus: () => ({ nativeAvailable: true, windowCount: 1, windows: [] }),
    powerDiagnostics: async () => ({
      ok: true,
      text: '=== 睡眠状态 powercfg /a ===\n待机 (S0 低电量待机)\n休眠',
      sections: { states: '待机 (S0 低电量待机)\n休眠' },
    }),
  })
  const result = await service.apply({ type: 'diagnose' })
  assert.match(result.diagnosis.power, /待机 \(S0 低电量待机\)/)
  const logged = service.logFile.value.entries.find(entry => entry.event === 'diagnose-power')
  assert.ok(logged, 'the sleep states land in the log for later reading')
  assert.match(logged.detail, /S0/)
})

test('a broken power probe never breaks the diagnosis', async () => {
  const { service } = makeService({
    diagnoseFocus: () => ({ nativeAvailable: false, windowCount: 0, windows: [] }),
    powerDiagnostics: async () => { throw new Error('powercfg missing') },
  })
  const result = await service.apply({ type: 'diagnose' })
  assert.equal(result.ok, true)
  assert.match(result.diagnosis.power, /unavailable: powercfg missing/)
})

test('diagnose degrades when the host wiring is missing', async () => {
  const { service } = makeService()
  const result = await service.apply({ type: 'diagnose' })
  assert.deepEqual(result.diagnosis, { supported: false })
})

test('allowPowerShell is opt-in and persisted', () => {
  const { service } = makeService()
  assert.equal(service.snapshot().settings.wake.allowPowerShell, false)
  service.apply({ type: 'setSettings', settings: { wake: { allowPowerShell: true } } })
  assert.equal(service.snapshot().settings.wake.allowPowerShell, true)
  service.apply({ type: 'setSettings', settings: { wake: { allowPowerShell: 'yes' } } })
  assert.equal(service.snapshot().settings.wake.allowPowerShell, false, 'non-boolean input clamps to false')
})

test('the configured power action is the one that fires', async () => {
  const { service, calls, tick } = makeService()
  service.apply({
    type: 'setSettings',
    settings: { features: { sleepTask: true }, sleepTask: { graceMinutes: 1, dryRun: false, action: 'hibernate' } },
  })
  service.onSessionStatus({ sessionId: 'a', running: true })
  service.onSessionStatus({ sessionId: 'a', running: false })
  for (let minute = 0; minute < 4; minute++) {
    tick(60_000)
    service.tickWatchdog()
  }
  await flush()
  assert.deepEqual(calls.powerActions, ['hibernate'], 'the actuator sees the configured action')
  const entry = service.logFile.value.entries.find(item => item.event === 'power-fired')
  assert.ok(entry, 'a real fire is logged apart from a dry run')
  assert.match(entry.detail, /hibernate/)
  assert.match(entry.detail, /native/)
})

test('an unknown power action is normalised back to shutdown', () => {
  const { service } = makeService()
  service.apply({ type: 'setSettings', settings: { sleepTask: { action: 'explode' } } })
  assert.equal(service.snapshot().settings.sleepTask.action, 'shutdown')
  service.apply({ type: 'setSettings', settings: { sleepTask: { action: 'lock' } } })
  assert.equal(service.snapshot().settings.sleepTask.action, 'lock')
})

test('the sleep route is validated and handed to the actuator', async () => {
  const { service, calls, tick } = makeService()
  service.apply({
    type: 'setSettings',
    settings: { features: { sleepTask: true }, sleepTask: { action: 'sleep', sleepMethod: 'nonsense', graceMinutes: 1, dryRun: false } },
  })
  assert.equal(service.snapshot().settings.sleepTask.sleepMethod, 'suspend', 'unknown routes fall back to suspend')
  service.apply({ type: 'setSettings', settings: { sleepTask: { sleepMethod: 'systempowerstate' } } })
  assert.equal(service.snapshot().settings.sleepTask.sleepMethod, 'systempowerstate')
  service.onSessionStatus({ sessionId: 'a', running: true })
  service.onSessionStatus({ sessionId: 'a', running: false })
  for (let minute = 0; minute < 4; minute++) {
    tick(60_000)
    service.tickWatchdog()
  }
  await flush()
  assert.deepEqual(calls.powerActions, ['sleep'], 'the actuator sees the configured action')
  assert.equal(calls.powerOptions.at(-1).sleepMethod, 'systempowerstate', 'the chosen route reaches the FFI layer')
})

test('a restart does not arm the watchdog unless armOnStart is set', () => {
  const dir = tempDir()
  const first = makeService({ dir })
  first.service.setSettings({ features: { sleepTask: true } })
  // The running app arms as soon as the switch is flipped.
  assert.equal(first.service.watchdog.status().phase, PHASES.ARMED_WAIT)
  first.service.dispose()

  const second = makeService({ dir })
  assert.equal(second.service.watchdog.status().phase, PHASES.DISABLED, 'a relaunch stays idle by default')
  assert.equal(second.service.watchdog.status().armed, false)
  // The user asked for the switch itself to come back off at start: a persisted
  // "on" must not make the page look armed after a restart.
  assert.equal(second.service.settingsFile.value.features.sleepTask, false, 'the switch is off after a restart')
  const persisted = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
  assert.equal(persisted.features.sleepTask, false, 'the reset is persisted, not just in memory')

  second.service.setSettings({ sleepTask: { armOnStart: true } })
  second.service.dispose()
  const third = makeService({ dir })
  assert.equal(third.service.watchdog.status().phase, PHASES.ARMED_WAIT, 'opt-in arms at boot')
  third.service.dispose()
  rmSync(dir, { recursive: true, force: true })
})

test('armShutdown arms a watchdog that boot left idle', () => {
  const dir = tempDir()
  const first = makeService({ dir })
  first.service.setSettings({ features: { sleepTask: true } })
  first.service.dispose()
  const { service, calls } = makeService({ dir })
  assert.equal(service.watchdog.status().phase, PHASES.DISABLED)
  const result = service.apply({ type: 'armShutdown' })
  assert.equal(result.ok, true)
  assert.equal(result.watchdog.phase, PHASES.ARMED_WAIT)
  assert.ok(calls.logs.length >= 0)
  service.dispose()
  rmSync(dir, { recursive: true, force: true })
})

test('armShutdown turns the feature on and arms, so a fresh boot can be armed in one press', () => {
  const { service } = makeService()
  assert.equal(service.settingsFile.value.features.sleepTask, false)
  const result = service.apply({ type: 'armShutdown' })
  assert.equal(result.ok, true)
  assert.equal(service.settingsFile.value.features.sleepTask, true)
  assert.equal(service.watchdog.status().phase, PHASES.ARMED_WAIT)
})

test('armOnStart is coerced to a boolean', () => {
  const { service } = makeService()
  service.setSettings({ sleepTask: { armOnStart: 'yes' } })
  assert.equal(service.settingsFile.value.sleepTask.armOnStart, false)
  service.setSettings({ sleepTask: { armOnStart: true } })
  assert.equal(service.settingsFile.value.sleepTask.armOnStart, true)
})
