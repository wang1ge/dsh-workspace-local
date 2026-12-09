import { test } from 'node:test'
import assert from 'node:assert/strict'
import { IdleWatchdog, PHASES } from '../lib/idlewatch.js'

/** Controllable clock. */
function clockAt(start = 1_000_000) {
  let now = start
  return {
    now: () => now,
    advance: (/** @type {number} */ ms) => { now += ms },
    set: (/** @type {number} */ ms) => { now = ms },
  }
}

test('disabled until armed', () => {
  const clock = clockAt()
  const watch = new IdleWatchdog({ graceMs: 300_000, now: clock.now })
  watch.sample(false)
  assert.equal(watch.phase, PHASES.DISABLED)
})

test('busy resets the idle accumulation', () => {
  const fired = []
  const clock = clockAt()
  const watch = new IdleWatchdog({ graceMs: 300_000, now: clock.now, onFire: info => fired.push(info) })
  watch.setArmed(true)
  watch.sample(false)
  clock.advance(200_000)
  watch.sample(true) // busy → reset
  clock.advance(200_000)
  watch.sample(false)
  clock.advance(100_000)
  watch.sample(false) // only 100s idle so far
  assert.deepEqual(fired, [])
  assert.equal(watch.phase, PHASES.COUNTDOWN)
  clock.advance(200_000)
  watch.sample(false) // 300s idle total
  assert.equal(fired.length, 1)
  assert.equal(watch.phase, PHASES.FIRED)
})

test('grace boundary fires at exactly graceMs', () => {
  const fired = []
  const clock = clockAt()
  const watch = new IdleWatchdog({ graceMs: 300_000, now: clock.now, onFire: () => fired.push(1) })
  watch.setArmed(true)
  watch.sample(false)
  clock.advance(299_999)
  watch.sample(false)
  assert.equal(fired.length, 0)
  clock.advance(1)
  watch.sample(false)
  assert.equal(fired.length, 1)
})

test('snooze holds the countdown off, then re-arms from zero', () => {
  const fired = []
  const phases = []
  const clock = clockAt()
  const watch = new IdleWatchdog({
    graceMs: 300_000,
    now: clock.now,
    onFire: () => fired.push(1),
    onPhase: phase => phases.push(phase),
  })
  watch.setArmed(true)
  watch.sample(false)
  clock.advance(100_000)
  watch.sample(false)
  watch.snooze(250_000)
  clock.advance(100_000)
  watch.sample(false) // still snoozed
  assert.equal(watch.phase, PHASES.SNOOZED)
  clock.advance(200_000) // snooze expired at +250s
  watch.sample(false)
  assert.equal(watch.phase, PHASES.COUNTDOWN)
  assert.equal(fired.length, 0, 'idle clock restarts after snooze')
  clock.advance(300_000)
  watch.sample(false)
  assert.equal(fired.length, 1)
})

test('disarming cancels pending countdown', () => {
  const fired = []
  const clock = clockAt()
  const watch = new IdleWatchdog({ graceMs: 300_000, now: clock.now, onFire: () => fired.push(1) })
  watch.setArmed(true)
  watch.sample(false)
  clock.advance(100_000)
  watch.setArmed(false)
  clock.advance(500_000)
  watch.sample(false)
  assert.deepEqual(fired, [])
  assert.equal(watch.phase, PHASES.DISABLED)
})

test('setGrace applies to ongoing wait', () => {
  const fired = []
  const clock = clockAt()
  const watch = new IdleWatchdog({ graceMs: 600_000, now: clock.now, onFire: () => fired.push(1) })
  watch.setArmed(true)
  watch.sample(false)
  clock.advance(500_000)
  watch.setGrace(120_000)
  watch.sample(false)
  assert.equal(fired.length, 1)
})

test('onPhase sees countdown remaining', () => {
  const seen = []
  const clock = clockAt()
  const watch = new IdleWatchdog({ graceMs: 300_000, now: clock.now, onPhase: (p, r) => seen.push([p, r]) })
  watch.setArmed(true)
  watch.sample(false)
  clock.advance(100_000)
  watch.sample(false)
  const countdown = seen.filter(([p, r]) => p === PHASES.COUNTDOWN && r !== null)
  assert.ok(countdown.length >= 1)
  assert.equal(countdown[countdown.length - 1][1], 200_000)
})

test('fire awaits async onFire; samples during fire are ignored', async () => {
  const clock = clockAt()
  let resolveFire
  const watch = new IdleWatchdog({
    graceMs: 100,
    now: clock.now,
    onFire: () => new Promise(resolve => { resolveFire = resolve }),
  })
  watch.setArmed(true)
  watch.sample(false)
  clock.advance(200)
  watch.sample(false)
  assert.notEqual(watch.firing, null)
  watch.sample(true) // busy during fire must not double-fire
  resolveFire()
  await watch.firing.catch(() => {})
  assert.equal(watch.firing, null)
})

test('a fire latches: no silent re-fire until rearm()', async () => {
  const clock = clockAt()
  const fired = []
  const watch = new IdleWatchdog({ graceMs: 100, now: clock.now, onFire: info => { fired.push(info) } })
  watch.setArmed(true)
  watch.sample(false)
  clock.advance(200)
  watch.sample(false)
  await watch.firing
  assert.equal(watch.status().latched, true)
  // Ten minutes of idling must not fire a second time behind the user's back.
  for (let index = 0; index < 60; index += 1) {
    clock.advance(10_000)
    watch.sample(false)
  }
  assert.equal(fired.length, 1)
  assert.equal(watch.phase, PHASES.FIRED)

  watch.rearm()
  assert.equal(watch.status().latched, false)
  assert.equal(watch.phase, PHASES.ARMED_WAIT)
  watch.sample(false)
  clock.advance(200)
  watch.sample(false)
  await watch.firing
  assert.equal(fired.length, 2, 're-arm allows exactly one more fire')
})

test('snoozing or disarming clears the post-fire latch', async () => {
  const clock = clockAt()
  const watch = new IdleWatchdog({ graceMs: 100, now: clock.now })
  watch.setArmed(true)
  watch.sample(false)
  clock.advance(200)
  watch.sample(false)
  await watch.firing
  watch.snooze(60_000)
  assert.equal(watch.status().latched, false)
  assert.equal(watch.phase, PHASES.SNOOZED)
  watch.setArmed(false)
  assert.equal(watch.phase, PHASES.DISABLED)
  assert.equal(watch.status().snoozeUntil, 0)
})
