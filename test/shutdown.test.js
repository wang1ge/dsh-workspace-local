import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  POWER_ACTIONS,
  normalizePowerAction,
  planPowerAction,
  executePowerAction,
  planShutdownCommand,
  executeShutdown,
  REAL_SHUTDOWN_ARGS,
} from '../lib/shutdown.js'

test('the action list is the one the UI renders', () => {
  assert.deepEqual(POWER_ACTIONS.slice(), ['shutdown', 'restart', 'sleep', 'hibernate', 'lock', 'screenoff'])
})

test('unknown actions fall back to shutdown instead of throwing', () => {
  assert.equal(normalizePowerAction('sleep'), 'sleep')
  assert.equal(normalizePowerAction('explode'), 'shutdown')
  assert.equal(normalizePowerAction(undefined), 'shutdown')
  assert.equal(normalizePowerAction(42), 'shutdown')
})

test('dry-run never builds a spawnable command, whatever the action', () => {
  for (const action of POWER_ACTIONS) {
    const plan = planPowerAction({ dryRun: true, action })
    assert.equal(plan.action, action)
    assert.equal(plan.route, 'dry-run')
    assert.equal(plan.spawn, false)
    assert.match(plan.note, /dry-run/)
  }
})

test('shutdown and restart route through shutdown.exe with a grace window', () => {
  const shutdown = planPowerAction({ dryRun: false, action: 'shutdown' })
  assert.equal(shutdown.command, 'shutdown')
  assert.deepEqual(shutdown.args, REAL_SHUTDOWN_ARGS)
  const restart = planPowerAction({ dryRun: false, action: 'restart' })
  assert.equal(restart.command, 'shutdown')
  assert.deepEqual(restart.args, ['/r', '/t', '20'])
})

test('sleep, hibernate, lock and screenoff stay in process (no child process to flag)', () => {
  for (const action of ['sleep', 'hibernate', 'lock', 'screenoff']) {
    const plan = planPowerAction({ dryRun: false, action })
    assert.equal(plan.route, 'native', `${action} is a native call`)
    assert.equal(plan.spawn, false)
    assert.equal(plan.native, action)
  }
})

test('executePowerAction dry-run does not touch spawn or native', async () => {
  let touched = false
  const result = await executePowerAction({
    dryRun: true,
    action: 'hibernate',
    spawn: () => { touched = true },
    native: () => { touched = true; return { ok: true } },
  })
  assert.equal(result.spawned, false)
  assert.equal(result.route, 'dry-run')
  assert.equal(touched, false)
})

test('executePowerAction real spawns once with exact args', async () => {
  const calls = []
  const result = await executePowerAction({
    dryRun: false,
    action: 'restart',
    spawn: (command, args) => {
      calls.push([command, args])
      return Promise.resolve()
    },
  })
  assert.equal(result.spawned, true)
  assert.equal(result.action, 'restart')
  assert.deepEqual(calls, [['shutdown', ['/r', '/t', '20']]])
})

test('executePowerAction reports spawn failure without throwing', async () => {
  const result = await executePowerAction({
    dryRun: false,
    action: 'shutdown',
    spawn: () => Promise.reject(new Error('denied')),
  })
  assert.equal(result.spawned, false)
  assert.match(result.note, /failed: denied/)
})

test('executePowerAction hands native actions to the injected resolver', async () => {
  const seen = []
  const result = await executePowerAction({
    dryRun: false,
    action: 'sleep',
    native: action => {
      seen.push(action)
      return { ok: true, detail: `SetSuspendState(${action})` }
    },
  })
  assert.deepEqual(seen, ['sleep'])
  assert.equal(result.spawned, true)
  assert.equal(result.route, 'native')
})

test('executePowerAction surfaces a refused native call', async () => {
  const result = await executePowerAction({
    dryRun: false,
    action: 'lock',
    native: () => ({ ok: false, detail: 'native-unavailable' }),
  })
  assert.equal(result.spawned, false)
  assert.match(result.note, /failed: native-unavailable/)
})

test('executePowerAction without a native resolver fails closed', async () => {
  const result = await executePowerAction({ dryRun: false, action: 'hibernate' })
  assert.equal(result.spawned, false)
  assert.match(result.note, /native-unavailable/)
})

test('the shutdown-only aliases still behave', async () => {
  const plan = planShutdownCommand({ dryRun: false })
  assert.equal(plan.action, 'shutdown')
  assert.deepEqual(plan.args, REAL_SHUTDOWN_ARGS)
  const result = await executeShutdown({ dryRun: true })
  assert.equal(result.action, 'shutdown')
  assert.equal(result.spawned, false)
})