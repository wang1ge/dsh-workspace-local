/* Power diagnostics: the page asks the system what it can actually do.
 *
 * The bug this guards against is a silent one: "sleep" on a machine whose
 * firmware only offers modern standby resumes with the OEM logo and a long
 * wait, which looks exactly like the plugin asking for hibernation by mistake.
 * `powercfg` is the only way to tell the two apart, so its output has to be
 * parsed and shown faithfully.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { collectPowerDiagnostics, decodeConsole, clip, summarisePower, POWERCFG_QUERIES } from '../lib/powerdiag.js'

function fakeChild({ stdout = '', stderr = '', code = 0 } = {}) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = () => {};
  setImmediate(() => {
    if (stdout) child.stdout.emit('data', Buffer.from(stdout, 'utf8'))
    if (stderr) child.stderr.emit('data', Buffer.from(stderr, 'utf8'))
    child.emit('close', code)
  })
  return child
}

test('decodes console output, falling back to the local code page', () => {
  assert.equal(decodeConsole(Buffer.from('待机 (S0)', 'utf8')), '待机 (S0)')
  // zh-CN consoles print GBK; raw bytes are not valid UTF-8 and used to become
  // a wall of replacement characters in the report.
  assert.equal(decodeConsole(Buffer.from([0xcb, 0xaf, 0xc3, 0xdf])), '睡眠')
  assert.equal(decodeConsole(Buffer.alloc(0)), '')
})

test('clip keeps short output untouched and marks truncation', () => {
  assert.equal(clip('  a\r\nb  '), 'a\nb')
  const long = 'x'.repeat(60)
  const cut = clip(long, 20)
  assert.ok(cut.startsWith('x'.repeat(20)))
  assert.match(cut, /40 chars cut/)
})

test('summarisePower labels every section and skips missing ones', () => {
  const text = summarisePower({
    states: '此系统上有以下睡眠状态:\n    待机 (S0 低电量待机)\n    休眠',
    wakeArmed: 'Razer DeathAdder Essential',
  })
  assert.match(text, /=== 睡眠状态 powercfg \/a ===/)
  assert.match(text, /待机 \(S0 低电量待机\)/)
  assert.match(text, /=== 可唤醒设备 powercfg \/devicequery wake_armed ===/)
  assert.doesNotMatch(text, /\/lastwake/, 'a query without output is skipped, not shown empty')
})

test('collectPowerDiagnostics runs every query on the same binary', async () => {
  const calls = []
  const spawn = (command, args) => {
    calls.push({ command, args });
    const text = args.includes('/a')
      ? 's0 standby\nhibernate'
      : args.includes('wake_armed')
        ? 'keyboard'
        : args.includes('/requests')
          ? 'None.'
          : 'wake source count 0'
    return fakeChild({ stdout: text })
  }
  const result = await collectPowerDiagnostics({ spawn })
  assert.equal(result.ok, true)
  assert.equal(calls.length, POWERCFG_QUERIES.length)
  for (const call of calls) assert.equal(call.command, 'powercfg')
  assert.deepEqual(calls.map(call => call.args[0]), ['/a', '/requests', '/devicequery', '/lastwake'])
  assert.match(result.text, /keyboard/)
  assert.match(result.text, /wake source count 0/)
  assert.match(result.text, /阻止睡眠的请求|\/requests/)
  assert.match(result.sections.states, /s0 standby/)
})

test('a refused query is reported inline instead of throwing', async () => {
  const spawn = () => fakeChild({ stderr: 'access denied', code: 5 })
  const result = await collectPowerDiagnostics({ spawn })
  assert.equal(result.ok, true, 'the report still renders')
  assert.match(result.sections.states, /^unavailable: exit 5/)
  assert.match(result.sections.states, /access denied/)
})

test('a spawn that throws degrades to "unavailable"', async () => {
  const spawn = () => { throw new Error('EPERM') }
  const result = await collectPowerDiagnostics({ spawn })
  assert.match(result.sections.wakeArmed, /^unavailable: EPERM/)
})

test('without a spawn the report says so', async () => {
  const result = await collectPowerDiagnostics({})
  assert.equal(result.ok, false)
  assert.match(result.text, /unavailable/)
})