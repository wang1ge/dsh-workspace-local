import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PowerInhibitor } from '../lib/power.js'

/** Cleanup helper: releases the hold and marks the inhibitor disposed. */
function finish(inhibitor) {
  inhibitor.dispose()
}

test('a spawn option is ignored: keep-awake never creates a child process', () => {
  const logs = []
  let spawned = 0
  const inhibitor = new PowerInhibitor({
    platform: 'win32',
    spawn: () => { spawned += 1; throw new Error('must not spawn') },
    native: () => ({ SetThreadExecutionState: () => 1 }),
    log: message => logs.push(message),
  })
  inhibitor.update(true)
  assert.equal(spawned, 0, 'the hidden PowerShell helper is gone for good')
  assert.equal(inhibitor.status().active, true)
  finish(inhibitor)
})

test('non-win32 platforms degrade with a log and no hold', () => {
  const logs = []
  const inhibitor = new PowerInhibitor({ platform: 'linux', log: message => logs.push(message) })
  inhibitor.update(true)
  assert.equal(inhibitor.desired, true)
  assert.equal(inhibitor.status().active, false)
  assert.match(logs.join('\n'), /unsupported on linux/)
  finish(inhibitor)
})

test('desired holds ES_CONTINUOUS and release clears it', () => {
  const flags = []
  const inhibitor = new PowerInhibitor({
    platform: 'win32',
    native: () => ({ SetThreadExecutionState: value => { flags.push(value); return 1 } }),
  })
  inhibitor.update(true)
  assert.deepEqual(flags, [0x80000001])
  assert.equal(inhibitor.status().active, true)
  assert.equal(inhibitor.status().native, true)
  inhibitor.update(false)
  assert.deepEqual(flags, [0x80000001, 0x80000000], 'release clears ES_CONTINUOUS')
  assert.equal(inhibitor.status().active, false)
  finish(inhibitor)
})

test('a failing native call reports the reason once and stays inactive', () => {
  const logs = []
  const inhibitor = new PowerInhibitor({
    platform: 'win32',
    native: () => ({ SetThreadExecutionState: () => 0 }),
    log: message => logs.push(message),
  })
  inhibitor.update(true)
  assert.equal(inhibitor.status().active, false)
  assert.equal(inhibitor.status().native, false)
  assert.match(logs.join('\n'), /SetThreadExecutionState returned 0/)
  inhibitor.update(true)
  inhibitor.update(true)
  assert.equal(logs.filter(line => /SetThreadExecutionState returned 0/.test(line)).length, 1, 'logged once, not per tick')
  finish(inhibitor)
})

test('a throwing native resolver is caught and logged', () => {
  const logs = []
  const inhibitor = new PowerInhibitor({
    platform: 'win32',
    native: () => { throw new Error('koffi exploded') },
    log: message => logs.push(message),
  })
  inhibitor.update(true)
  assert.equal(inhibitor.status().active, false)
  assert.match(logs.join('\n'), /native load failed: koffi exploded/)
  finish(inhibitor)
})

test('a resolver without SetThreadExecutionState is reported, not crashed', () => {
  const logs = []
  const inhibitor = new PowerInhibitor({
    platform: 'win32',
    native: () => ({}),
    log: message => logs.push(message),
  })
  inhibitor.update(true)
  assert.match(logs.join('\n'), /SetThreadExecutionState missing/)
  assert.equal(inhibitor.status().active, false)
  finish(inhibitor)
})

test('dispose releases the hold and refuses later updates', () => {
  const flags = []
  const inhibitor = new PowerInhibitor({
    platform: 'win32',
    native: () => ({ SetThreadExecutionState: value => { flags.push(value); return 1 } }),
  })
  inhibitor.update(true)
  inhibitor.dispose()
  assert.deepEqual(flags, [0x80000001, 0x80000000])
  inhibitor.update(true)
  assert.equal(inhibitor.status().active, false, 'a disposed inhibitor stays released')
})