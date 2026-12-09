import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildFocusScript, activateDshWindow, defaultPowerShellPath, diagnoseFocus } from '../lib/focus.js'

test('diagnosis ranks matching windows and reports the cloak state of each', () => {
  const windows = [
    { hwnd: 'twin', pid: 1, title: '你好 — DeepSeek Harness', visible: true, iconic: false, cloaked: 1 },
    { hwnd: 'real', pid: 1, title: 'DeepSeek Harness', visible: true, iconic: false, cloaked: 0 },
    { hwnd: 'edge', pid: 2, title: 'Microsoft Edge', visible: true, iconic: false, cloaked: 0 },
  ]
  const api = {
    GetForegroundWindow: () => 'edge',
    DwmGetWindowAttribute: (hwnd, _attr, out) => {
      out.writeUInt32LE(String(hwnd) === 'twin' ? 1 : 0, 0)
      return 0
    },
    MonitorFromWindow: () => 1,
  }
  const diagnosis = diagnoseFocus({ api, listWindows: () => windows, candidates: [], pids: [] })
  assert.equal(diagnosis.picked.hwnd, 'real', 'the cloaked twin must not be picked')
  assert.equal(diagnosis.foreground.hwnd, 'edge')
  assert.deepEqual(diagnosis.windows.slice(0, 2).map(window => window.hwnd), ['real', 'twin'])
  assert.equal(diagnosis.windows.find(window => window.hwnd === 'twin').cloaked, 1)
})

test('script matches by title suffix and restores minimized', () => {
  const script = buildFocusScript()
  assert.match(script, /EnumWindows/)
  assert.match(script, /IsIconic/)
  assert.match(script, /ShowWindow\(\$target, 9\)/) // SW_RESTORE
  assert.match(script, /SetForegroundWindow/)
  assert.match(script, /AttachThreadInput/)
  assert.match(script, /DeepSeek Harness/)
})

test('script shows hidden tray windows and verifies the foreground change', () => {
  const script = buildFocusScript()
  assert.match(script, /ShowWindow\(\$target, 5\)/) // SW_SHOW for hidden windows
  assert.match(script, /keybd_event/) // Alt-key trick for the foreground lock
  assert.match(script, /SwitchToThisWindow/)
  assert.match(script, /GetForegroundWindow\(\) -eq \$target/)
  assert.match(script, /FOCUSFAIL/)
})

test('script falls back to a deepseek/dsh process window when the title differs', () => {
  const script = buildFocusScript()
  assert.match(script, /deepseek\|dsh-/)
  assert.match(script, /\$script:procHit/)
})

test('flash adds a FlashWindow call only when asked', () => {
  assert.doesNotMatch(buildFocusScript(), /FlashWindow\(\$target/)
  assert.match(buildFocusScript('DeepSeek Harness', true), /FlashWindow\(\$target, \$true\)/)
})

test('the here-string terminator is a bare line start (a stray quote breaks PowerShell)', () => {
  const lines = buildFocusScript().split('\r\n')
  // PowerShell 5.1 parses the whole file before running anything, so a single
  // unbalanced quote turns every later line into "missing the terminator".
  const terminator = lines.filter(line => line.startsWith('"@'))
  assert.equal(terminator.length, 1, 'exactly one here-string terminator')
  assert.equal(terminator[0], '"@', 'the terminator carries no trailing character')
  const quotes = lines.reduce((sum, line) => sum + (line.split('"').length - 1), 0)
  assert.equal(quotes % 2, 0, 'double quotes stay balanced outside the here-string')
})

test('title suffix is single-quote escaped', () => {
  const script = buildFocusScript("it's mine")
  assert.match(script, /'it''s mine'/)
})

test('activateDshWindow maps FOCUSED/NOMATCH/throwing runner', async () => {
  const hit = await activateDshWindow({ method: 'powershell', runner: async () => ({ code: 0, stdout: 'FOCUSED:131234', stderr: '' }) })
  assert.equal(hit.focused, true)
  assert.equal(hit.attempts, 1)
  const miss = await activateDshWindow({ method: 'powershell', runner: async () => ({ code: 2, stdout: 'NOMATCH', stderr: '' }) })
  assert.equal(miss.focused, false)
  assert.equal(miss.reason, 'no-window')
  const boom = await activateDshWindow({ method: 'powershell', runner: async () => { throw new Error('no powershell') } })
  assert.equal(boom.focused, false)
  assert.match(boom.reason, /spawn-error/)
  const weird = await activateDshWindow({ method: 'powershell', runner: async () => ({ code: 1, stdout: '', stderr: 'Add-Type failed' }) })
  assert.equal(weird.focused, false)
  assert.match(weird.reason, /Add-Type failed/)
})

test('a foreground-locked attempt is retried and reported honestly', async () => {
  let calls = 0
  const locked = await activateDshWindow({
    attempts: 2,
    method: 'powershell',
    runner: async () => {
      calls += 1
      return { code: 3, stdout: 'FOCUSFAIL:131234', stderr: '' }
    },
  })
  assert.equal(calls, 2)
  assert.equal(locked.focused, false)
  assert.match(locked.reason, /foreground-locked/)
})

test('a second attempt can succeed after a lock', async () => {
  let calls = 0
  const result = await activateDshWindow({
    attempts: 2,
    method: 'powershell',
    runner: async () => {
      calls += 1
      return calls === 1
        ? { code: 3, stdout: 'FOCUSFAIL:99', stderr: '' }
        : { code: 0, stdout: 'FOCUSED:99', stderr: '' }
    },
  })
  assert.deepEqual({ focused: result.focused, attempts: result.attempts }, { focused: true, attempts: 2 })
})

test('auto without allowPowerShell never spawns the script', async () => {
  let spawned = 0
  const result = await activateDshWindow({
    api: null,
    runner: async () => {
      spawned += 1
      return { code: 0, stdout: 'FOCUSED:1', stderr: '' }
    },
  })
  assert.equal(spawned, 0, 'hidden PowerShell is the antivirus trigger, so it is opt-in')
  assert.equal(result.focused, false)
  assert.equal(result.reason, 'native-unavailable')
  assert.equal(result.powerShellAllowed, false)
})

test('auto falls back to the script only when the user opted in', async () => {
  let spawned = 0
  const result = await activateDshWindow({
    api: null,
    allowPowerShell: true,
    runner: async () => {
      spawned += 1
      return { code: 0, stdout: 'FOCUSED:1', stderr: '' }
    },
  })
  assert.equal(spawned, 1)
  assert.equal(result.focused, true)
  assert.equal(result.method, 'powershell')
})

test('an explicit powershell method counts as consent', async () => {
  let spawned = 0
  const result = await activateDshWindow({
    api: null,
    method: 'powershell',
    runner: async () => {
      spawned += 1
      return { code: 0, stdout: 'FOCUSED:7', stderr: '' }
    },
  })
  assert.equal(spawned, 1)
  assert.equal(result.focused, true)
})

test('defaultPowerShellPath prefers the absolute System32 executable', () => {
  const path = defaultPowerShellPath()
  assert.match(path, /powershell\.exe$/i)
})