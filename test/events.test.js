import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bindHostEvents, bindAttentionEvents } from '../lib/events.js'

function makeOn() {
  const listeners = new Map()
  const hookOptions = new Map()
  const on = (name, handler, options) => {
    listeners.set(name, handler)
    hookOptions.set(name, options)
    return () => {
      listeners.delete(name)
      hookOptions.delete(name)
    }
  }
  return { listeners, hookOptions, on }
}

function makeService() {
  const status = []
  const removed = []
  return {
    status,
    removed,
    onSessionStatus: value => status.push(value),
    onSessionRemoved: id => removed.push(id),
  }
}

test('api-session/status is read as positional (sessionId, running)', () => {
  const { listeners, on } = makeOn()
  const service = makeService()
  bindHostEvents(on, service)
  const handler = listeners.get('api-session/status')
  handler('session-1', true)
  handler('session-1', false)
  assert.deepEqual(service.status, [
    { sessionId: 'session-1', running: true },
    { sessionId: 'session-1', running: false },
  ])
})

test('a truthiness-free running flag defaults to idle', () => {
  const { listeners, on } = makeOn()
  const service = makeService()
  bindHostEvents(on, service)
  listeners.get('api-session/status')('session-2')
  assert.deepEqual(service.status, [{ sessionId: 'session-2', running: false }])
})

test('an object-shaped payload still works (forward compatibility)', () => {
  const { listeners, on } = makeOn()
  const service = makeService()
  bindHostEvents(on, service)
  listeners.get('api-session/status')({ sessionId: 'x', running: true })
  assert.deepEqual(service.status, [{ sessionId: 'x', running: true }])
  // an object without a usable id is ignored
  listeners.get('api-session/status')({ running: true })
  assert.equal(service.status.length, 1)
})

test('api-session/removed ends the session and ignores empty ids', () => {
  const { listeners, on } = makeOn()
  const service = makeService()
  bindHostEvents(on, service)
  const handler = listeners.get('api-session/removed')
  handler('session-3')
  handler('')
  handler(undefined)
  assert.deepEqual(service.removed, ['session-3'])
})

test('disposers unregister both events', () => {
  const { listeners, on } = makeOn()
  const disposers = bindHostEvents(on, makeService())
  assert.equal(listeners.size, 2)
  for (const dispose of disposers) dispose()
  assert.equal(listeners.size, 0)
})

test('approval and question waterfalls wake the window and always call next', () => {
  const { listeners, on } = makeOn()
  const reasons = []
  bindAttentionEvents(on, { onAttention: reason => reasons.push(reason) })
  const waterfall = (name, value) => {
    let seen = null
    // waterfall signature: (...request, next) — the tail function is next()
    const result = listeners.get(name)({ id: 'r1' }, () => { seen = 'next'; return value })
    return { seen, result }
  }
  assert.deepEqual(waterfall('approval/request', 'approved'), { seen: 'next', result: 'approved' })
  assert.deepEqual(waterfall('user-questions/request', 'answered'), { seen: 'next', result: 'answered' })
  assert.deepEqual(reasons, ['approval', 'question'])
})

test('an attention handler that throws does not break the waterfall', () => {
  const { listeners, on } = makeOn()
  const logged = []
  bindAttentionEvents(on, {
    onAttention: () => { throw new Error('boom') },
  }, { log: message => logged.push(message) })
  let next = false
  const result = listeners.get('approval/request')({}, () => { next = true; return 'ok' })
  assert.equal(next, true)
  assert.equal(result, 'ok')
  assert.equal(logged.length, 1)
})

test('attention disposers unregister both waterfalls', () => {
  const { listeners, on } = makeOn()
  const disposers = bindAttentionEvents(on, { onAttention: () => {} })
  assert.equal(listeners.size, 2)
  for (const dispose of disposers) dispose()
  assert.equal(listeners.size, 0)
})

test('both attention waterfalls are registered at the head of the chain', () => {
  const { hookOptions, on } = makeOn()
  bindAttentionEvents(on, { onAttention: () => {} })
  for (const name of ['approval/request', 'user-questions/request']) {
    assert.deepEqual(hookOptions.get(name), { prepend: true, global: true }, `${name} hook options`)
  }
})

/**
 * Minimal Cordis event kernel for the ordering claim: hooks keep insertion
 * order and `prepend` unshifts, exactly like `register()` in the real kernel.
 */
function makeWaterfallKernel() {
  const hooks = new Map()
  return {
    on(name, listener, options = {}) {
      const list = hooks.get(name) ?? []
      if (options.prepend === true) list.unshift(listener)
      else list.push(listener)
      hooks.set(name, list)
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    /** Run the chain the way the kernel does: each listener gets (…args, next). */
    run(name, request) {
      const chain = [...(hooks.get(name) ?? [])]
      const step = () => (chain.shift() ?? (() => 'unavailable'))(request, step)
      return step()
    },
  }
}

test('a listener behind the web answerer never runs — that was the bug', () => {
  const kernel = makeWaterfallKernel()
  const reasons = []
  // The Host's api-remotes forwarder: answers with the browser's choice and
  // never calls next(), so everything registered after it is starved.
  kernel.on('approval/request', () => 'approved-in-browser')
  kernel.on('approval/request', (...args) => {
    reasons.push('approval')
    const next = args[args.length - 1]
    return next()
  })
  assert.equal(kernel.run('approval/request', {}), 'approved-in-browser')
  assert.deepEqual(reasons, [])
})

test('prepending the hook wakes the window before the answerer claims the request', () => {
  const kernel = makeWaterfallKernel()
  const reasons = []
  kernel.on('approval/request', () => 'approved-in-browser')
  bindAttentionEvents(kernel.on, { onAttention: reason => reasons.push(reason) })
  assert.equal(kernel.run('approval/request', {}), 'approved-in-browser')
  assert.deepEqual(reasons, ['approval'])
  // the request still reaches the answerer untouched: no decision changed
  assert.equal(kernel.run('user-questions/request', {}), 'unavailable', 'no answerer registered')
  assert.deepEqual(reasons, ['approval', 'question'])
})