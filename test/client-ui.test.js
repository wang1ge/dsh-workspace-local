/* Client-half regression tests.
 *
 * The expensive bug this suite exists for: `ShutdownBar(...)` was invoked as a
 * plain function inside WorkspacePage. Once the snapshot arrived the page
 * rendered two extra hooks, React threw "Rendered more hooks than during the
 * previous render", the root unmounted and the whole GUI went blank. A static
 * check cannot see that, so this file carries a miniature hook-aware renderer:
 * hooks are remembered per component instance, and a component that renders a
 * different number of hooks than last time fails exactly like React does.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')

// ── miniature hook-aware renderer ───────────────────────────────────────────
function createRuntime() {
  const memories = new Map()
  let active = null
  const pendingEffects = []
  const cleanupQueue = []

  const useHook = initial => {
    const memory = active
    const index = memory.cursor++
    if (index >= memory.hooks.length) {
      // React's own invariant: a component may not grow its hook list.
      if (memory.primed) {
        throw new Error(`${memory.name} rendered more hooks than during the previous render`)
      }
      memory.hooks.push(initial)
    }
    const setter = value => {
      memory.hooks[index] = typeof value === 'function' ? value(memory.hooks[index]) : value
    }
    return [memory.hooks[index], setter]
  }

  class Component {
    constructor(props) {
      this.props = props || {}
      this.state = {}
    }
    setState(patch) {
      this.state = { ...this.state, ...(typeof patch === 'function' ? patch(this.state) : patch) }
    }
  }

  const React = {
    Component,
    createElement(type, props, ...children) {
      const merged = { ...(props || {}) }
      if (children.length > 0) merged.children = children.length === 1 ? children[0] : children
      return { type, props: merged }
    },
    useState(initial) {
      return useHook(typeof initial === 'function' ? initial() : initial)
    },
    useRef(value) { return useHook({ current: value })[0] },
    useCallback(fn) { return useHook(fn)[0] },
    useMemo(fn) { return useHook(undefined)[0] ?? fn() },
    useEffect(fn) { useHook({ fn }) },
  }

  function render(node, path = 'r') {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) {
      return node.map((child, index) => render(child, `${path}.${index}`)).filter(part => part !== null)
    }
    const { type, props } = node
    if (typeof type === 'string') {
      return { tag: type, props, children: render(props.children, `${path}>${type}`) }
    }
    if (typeof type !== 'function') return null

    const name = type.name || 'Anonymous'
    const key = `${path}::${name}`
    let memory = memories.get(key)
    if (!memory) {
      memory = { name, hooks: [], cursor: 0, primed: false, instance: null }
      memories.set(key, memory)
    }
    const previous = active
    active = memory
    memory.cursor = 0
    const isClass = type.prototype && typeof type.prototype.render === 'function'
    let tree
    try {
      if (isClass) {
        const instance = memory.instance ?? (memory.instance = new type(props))
        instance.props = props
        try {
          tree = render(instance.render(), `${path}/${name}`)
        } catch (error) {
          // Mirrors React: a class with getDerivedStateFromError catches its
          // subtree's render errors instead of letting them blank the page.
          if (typeof type.getDerivedStateFromError !== 'function') throw error
          instance.state = { ...instance.state, ...type.getDerivedStateFromError(error) }
          tree = render(instance.render(), `${path}/${name}`)
        }
      } else {
        tree = render(type(props), `${path}/${name}`)
      }
    } finally {
      const used = memory.cursor
      active = previous
      if (memory.primed && used !== memory.hooks.length) {
        throw new Error(`${name} rendered ${used} hooks, expected ${memory.hooks.length}`)
      }
      memory.primed = true
      for (const hook of memory.hooks) {
        if (hook && typeof hook === 'object' && typeof hook.fn === 'function' && !hook.ran) {
          hook.ran = true
          pendingEffects.push(hook.fn)
        }
      }
    }
    return tree
  }

  return {
    React,
    render,
    /** Render, then run the effects the render registered (once). */
    commit(tree) {
      const output = render(tree)
      for (const effect of pendingEffects.splice(0)) {
        const cleanup = effect()
        if (typeof cleanup === 'function') cleanupQueue.push(cleanup)
      }
      return output
    },
    unmount() {
      for (const cleanup of cleanupQueue.splice(0)) cleanup()
    },
  }
}

function flatten(node, sink = { tags: [], text: [] }) {
  if (node === null || node === undefined || typeof node === 'boolean') return sink
  if (typeof node === 'string' || typeof node === 'number') { sink.text.push(String(node)); return sink }
  if (Array.isArray(node)) { node.forEach(child => flatten(child, sink)); return sink }
  if (node.tag) sink.tags.push(node.tag)
  if (node.children) flatten(node.children, sink)
  return sink
}

// ── environment + snapshot ──────────────────────────────────────────────────
const snapshot = {
  revision: 3,
  serverTime: Date.parse('2026-11-13T21:00:00+08:00'),
  platform: 'win32',
  settings: {
    version: 1,
    features: { autoReturn: true, sleepTask: true },
    autoReturn: { wakeWindow: true, switchPanel: true, notify: true, sound: false },
    wake: { method: 'auto', allowPowerShell: false, titleSuffix: 'DeepSeek Harness', flash: false },
    sleepTask: { graceMinutes: 5, dryRun: true, action: 'shutdown', sleepMethod: 'suspend', armOnStart: false, snoozeMinutes: 30 },
    night: { preventIdleSleep: true },
  },
  watchdog: {
    armed: true,
    phase: 'countdown',
    graceMs: 300000,
    idleSince: Date.parse('2026-11-13T20:58:00+08:00'),
    snoozeUntil: null,
    runningCount: 0,
    runningKnown: true,
  },
  log: [{ at: Date.parse('2026-11-13T20:59:00+08:00'), event: 'plan-fired', detail: 'p1' }],
}

function bootClient(options = {}) {
  let captured = null
  const panelCalls = []
  const styleTags = []
  const notifications = []

  class FakeNotification {
    static permission = 'granted'
    constructor(title, options) { notifications.push({ title, options }) }
  }

  // Web Audio stand-in: records the notes the chime schedules and starts life
  // suspended, exactly like a real context before the first user gesture.
  const audio = options.audio ?? createAudioHarness()

  globalThis.window = {
    __ModuleLoader__: { load: mod => { captured = mod } },
    Notification: FakeNotification,
    AudioContext: audio.AudioContext,
    // The floating power card measures the viewport and remembers where it was
    // dropped, so both have to look real to the client module.
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: {
      store: new Map(),
      getItem(key) { return this.store.has(key) ? this.store.get(key) : null; },
      setItem(key, value) { this.store.set(key, String(value)); },
      removeItem(key) { this.store.delete(key); },
    },
    listeners: [],
    addEventListener(type, handler) { this.listeners.push({ type, handler }); },
    removeEventListener(type, handler) {
      this.listeners = this.listeners.filter(entry => !(entry.type === type && entry.handler === handler));
    },
  }
  globalThis.document = {
    documentElement: { lang: options.lang ?? 'en-US' },
    visibilityState: 'visible',
    head: { appendChild: node => styleTags.push(node) },
    getElementById: () => null,
    createElement: () => ({ id: '', textContent: '' }),
    addEventListener() {},
    removeEventListener() {},
  }
  // Node ≥ 21 ships `navigator` as a getter-only global; plain assignment throws
  // ("Cannot set property navigator … which has only a getter"). Redefine it.
  Object.defineProperty(globalThis, 'navigator', {
    value: { language: 'en-US' },
    configurable: true,
    writable: true,
  })
  globalThis.setInterval = options.setInterval ?? (() => 0)
  globalThis.clearInterval = () => {}

  const requests = []
  // A tiny stand-in for the host: setSettings patches really land, so the next
  // render reflects what the user just switched off.
  const server = JSON.parse(JSON.stringify(snapshot))
  if (options.snapshot) {
    const override = JSON.parse(JSON.stringify(options.snapshot))
    Object.assign(server, override, {
      settings: override.settings ? { ...server.settings, ...override.settings } : server.settings,
      watchdog: { ...server.watchdog, ...(override.watchdog ?? {}) },
    })
  }
  globalThis.fetch = async (url, init) => {
    const body = init && init.body ? JSON.parse(init.body) : null
    requests.push({ url, body })
    if (!init || !init.method || init.method === 'GET') {
      return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(server)) }
    }
    const action = body && body.action
    if (action && action.type === 'setSettings' && action.settings) {
      for (const [section, patch] of Object.entries(action.settings)) {
        server.settings[section] = { ...server.settings[section], ...patch }
      }
      server.revision += 1
    }
    if (action && action.type === 'testWake') {
      // the FFI could not find a window on this box (CI / non-desktop)
      return { ok: true, status: 200, json: async () => ({ ok: true, focused: false, reason: 'no-window', state: JSON.parse(JSON.stringify(server)) }) }
    }
    if (action && action.type === 'diagnose') {
      return {
        ok: true, status: 200,
        json: async () => ({
          ok: true,
          diagnosis: { nativeAvailable: true, windowCount: 2, picked: { title: 'x — DeepSeek Harness' } },
          state: JSON.parse(JSON.stringify(server)),
        }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, state: JSON.parse(JSON.stringify(server)) }) }
  }
  globalThis.EventSource = class {
    constructor(url) { this.url = url; this.closed = false; EventSource.all.push(this); EventSource.last = this }
    close() { this.closed = true }
  }
  globalThis.EventSource.all = []
  globalThis.EventSource.last = null

  // Indirect through globalThis so a test can swap the network layer.
  const liveFetch = (...call) => globalThis.fetch(...call)
  new Function(
    'window', 'document', 'navigator', 'Notification', 'AudioContext', 'EventSource', 'fetch', 'setInterval', 'clearInterval', source,
  )(
    globalThis.window, globalThis.document, globalThis.navigator, FakeNotification, audio.AudioContext,
    globalThis.EventSource, liveFetch, globalThis.setInterval, globalThis.clearInterval,
  )

  const runtime = createRuntime()
  const mod = captured.factory(name => {
    if (name === 'react') return runtime.React
    throw new Error(`unexpected require(${name})`)
  })

  const registered = []
  const context = {
    slots: {
      inject(_key, run) { run(); return () => {} },
      register(options, component) { registered.push({ options, component }); return () => {} },
    },
    locale: {
      register() {},
      // The real service's t(key, params) resolves {0} with an `in` check on
      // `params`, so handing it a plain string throws. Reproduce that here:
      // the plugin must only ever hand it the key.
      bind: () => (key, params) => {
        if (typeof params === 'string') {
          throw new TypeError(`Cannot use 'in' operator to search for '0' in ${params}`)
        }
        return key
      },
    },
    layout: { selectPanel: id => panelCalls.push(id) },
    effect(run) { run() },
  }
  mod.apply(context)

  const main = registered.find(entry => entry.options.name === 'main')
  const row = registered.find(entry => entry.options.name === 'sidebar.panellist')
  return { runtime, module: mod, registered, main, row, panelCalls, requests, styleTags, notifications, server, audio }
}

function createAudioHarness() {
  const state = { contexts: 0, resumed: 0, oscillators: [], gains: [] }
  class FakeParam {
    constructor() { this.value = 0; this.events = [] }
    setValueAtTime(value, time) { this.value = value; this.events.push(['set', value, time]) }
    exponentialRampToValueAtTime(value, time) { this.value = value; this.events.push(['ramp', value, time]) }
  }
  class FakeOscillator {
    constructor(ctx) {
      this.ctx = ctx
      this.type = 'sine'
      this.frequency = new FakeParam()
      this.started = null
      this.stopped = null
      state.oscillators.push(this)
    }
    connect() {}
    start(time) { this.started = time }
    stop(time) { this.stopped = time }
  }
  class FakeGain {
    constructor() { this.gain = new FakeParam(); state.gains.push(this) }
    connect() {}
  }
  class FakeAudioContext {
    constructor() {
      this.state = 'suspended'
      this.currentTime = 5
      this.destination = { name: 'destination' }
      state.contexts += 1
    }
    createOscillator() { return new FakeOscillator(this) }
    createGain() { return new FakeGain() }
    resume() { state.resumed += 1; this.state = 'running'; return Promise.resolve() }
    close() { this.state = 'closed'; return Promise.resolve() }
  }
  return { AudioContext: FakeAudioContext, state }
}

const flush = async (times = 6) => {
  for (let index = 0; index < times; index += 1) await Promise.resolve()
}

/** The module-level stream opened in apply() — the one that must always exist. */
const globalSource = () => globalThis.EventSource.all[0]
const emit = event => (globalThis.EventSource.all[0]).onmessage({ data: JSON.stringify(event) })

const nodesOf = (tree, predicate) => {
  const found = []
  const walk = node => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    if (node.props && predicate(node)) found.push(node)
    if (node.children) walk(node.children)
  }
  walk(tree)
  return found
}

const switchesOf = tree => {
  const found = []
  const walk = node => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    if (node.props && typeof node.props.onClick === 'function' && node.props.role === 'switch') found.push(node)
    if (node.children) walk(node.children)
  }
  walk(tree)
  return found
}

test('registers a sidebar row and a main page under one panel id', () => {
  const boot = bootClient()
  assert.equal(boot.row.options.id, 'dsh-workspace-local')
  assert.equal(boot.main.options.key, 'dsh-workspace-local')
  assert.equal(typeof boot.main.component, 'function')
  assert.deepEqual(boot.module.inject, ['slots', 'locale', 'layout'])
})

test('page survives the first paint and the snapshot render (hook order regression)', async () => {
  const boot = bootClient()
  const first = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  // The first paint is a skeleton (not a blank page): it must already show the
  // panel heading so a slow snapshot does not read as "the plugin broke".
  const firstText = flatten(first).text.join('|')
  assert.ok(firstText.includes('工作台') || firstText.includes('Workspace'), 'empty state shows the heading')
  assert.ok(firstText.length > 0, 'empty state renders something')

  await flush()
  const second = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  const text = flatten(second).text.join('|')
  assert.ok(switchesOf(second).length >= 4, 'feature switches render once state arrives')
  assert.ok(text.includes('睡前') || text.includes('Sleep'), 'the sleep task section renders')
  assert.ok(text.includes('shutdown-dryrun') || text.includes('电源') || text.includes('Power'), 'power status renders')
  boot.runtime.unmount()
})

test('the dwell-time inputs accept fractions and say so', async () => {
  const boot = bootClient()
  const first = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  const page = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  // Both minute fields must advertise the decimal range, otherwise the host
  // would happily accept 0.5 while the browser input refuses to type it.
  const inputs = []
  const walk = node => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (node.type === 'input') inputs.push(node.props)
    if (node.props) walk(node.props.children)
  }
  walk(page)
  const numbers = inputs.filter(props => props.type === 'number')
  assert.ok(numbers.length >= 2)
  for (const props of numbers) {
    assert.equal(Number(props.min), 0.1)
    assert.equal(Number(props.step), 0.1)
  }
  const text = flatten(page).text.join('|')
  assert.ok(text.includes('0.1 = 6') || text.includes('0.1 = 6 s'), 'the decimal hint is visible')
  assert.ok(!/\{\d\}/.test(text), 'no raw placeholders leak into the hint')
  void first
  boot.runtime.unmount()
})

test('every switch posts a setSettings patch for its own section', async () => {
  const boot = bootClient()
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  const tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  const switches = switchesOf(tree)
  assert.ok(switches.length >= 6, `feature, auto-return, sleep-task and night switches all render (got ${switches.length})`)
  for (const node of switches) node.props.onClick()
  await flush()
  const posted = boot.requests.filter(request => request.body && request.body.action)
  assert.equal(posted.length, switches.length, 'one POST per toggle, no duplicates')
  const sections = new Set()
  for (const request of posted) {
    const action = request.body.action
    assert.equal(action.type, 'setSettings')
    sections.add(Object.keys(action.settings)[0])
  }
  assert.deepEqual([...sections].sort(), ['autoReturn', 'features', 'night', 'sleepTask', 'wake'])
  boot.runtime.unmount()
})

test('session-ended switches back to the conversation when auto-return is on', async () => {
  const boot = bootClient()
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  assert.ok(globalSource(), 'SSE channel is opened at apply time, before any panel')
  const listener = globalSource().onmessage
  assert.equal(typeof listener, 'function')
  listener({ data: JSON.stringify({ type: 'session-ended', payload: { sessionId: 's9' } }) })
  assert.deepEqual(boot.panelCalls, ['conversation'])
  assert.equal(boot.notifications.length, 1, 'a desktop notification is raised too')
  boot.runtime.unmount()
})

test('session-ended is ignored while auto-return is off', async () => {
  const boot = bootClient()
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  const tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  switchesOf(tree)[0].props.onClick() // first toggle = the auto-return feature switch
  await flush()
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  emit({ type: 'session-ended', payload: { sessionId: 's10' } })
  await flush()
  assert.deepEqual(boot.panelCalls, [], 'no panel switch when the feature is off')
  assert.equal(boot.audio.state.oscillators.length, 0, 'no chime when the feature is off')
  boot.runtime.unmount()
})

test('the chime fires on the conversation page, with system notifications off', async () => {
  // The reported bug: the sound only ever ran from the workspace page's effect
  // and only inside the `notify` branch, so "chime on, notifications off" was
  // silent everywhere and "chime on" was silent on the conversation page.
  const boot = bootClient({
    snapshot: { settings: { autoReturn: { wakeWindow: true, switchPanel: false, notify: false, sound: true } } },
  })
  const dock = dockEntry(boot)
  boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  await flush()
  emit({ type: 'session-ended', payload: { sessionId: 's1' } })
  await flush()
  assert.equal(boot.notifications.length, 0, 'notifications stay off')
  assert.deepEqual(boot.panelCalls, [], 'panel switching stays off')
  assert.equal(boot.audio.state.oscillators.length, 2, 'two beats are scheduled')
  assert.deepEqual(boot.audio.state.oscillators.map(osc => osc.frequency.value), [880, 660])
  assert.equal(boot.audio.state.contexts, 1, 'one shared AudioContext, not one per chime')
  boot.runtime.unmount()
})

test('one session-end plays one chime even with the workspace page open', async () => {
  const boot = bootClient({ snapshot: { settings: { autoReturn: { wakeWindow: true, switchPanel: true, notify: true, sound: true } } } })
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  assert.equal(globalThis.EventSource.all.length >= 2, true, 'page and module both hold a stream')
  // Fan the event out to every stream: only the module-level handler may react,
  // otherwise the page's own listener would double the chime and the switch.
  for (const source of globalThis.EventSource.all) {
    source.onmessage({ data: JSON.stringify({ type: 'session-ended', payload: { sessionId: 's2' } }) })
  }
  await flush()
  assert.deepEqual(boot.panelCalls, ['conversation'], 'exactly one switch')
  assert.equal(boot.notifications.length, 1, 'exactly one notification')
  assert.equal(boot.audio.state.oscillators.length, 2, 'exactly one two-beat chime')
  boot.runtime.unmount()
})

test('the preview button plays the chime without waiting for a session', async () => {
  const boot = bootClient()
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  let tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  const preview = buttonWithText(tree, /(Preview|试听)/)[0]
  assert.ok(preview, 'the chime row offers a preview button')
  preview.props.onClick()
  await flush()
  assert.equal(boot.audio.state.oscillators.length, 2, 'the preview plays the same two beats')
  assert.ok(boot.audio.state.resumed >= 1, 'a user gesture unlocks the suspended context')

  tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  buttonWithText(tree, /(Preview|试听)/)[0].props.onClick()
  await flush()
  assert.equal(boot.audio.state.oscillators.length, 4, 'a second preview plays again')
  assert.equal(boot.audio.state.contexts, 1, 'the context is reused, never rebuilt')
  boot.runtime.unmount()
})

test('a browser without Web Audio degrades to a visible hint, not a crash', async () => {
  const boot = bootClient({ audio: { AudioContext: undefined, state: { contexts: 0, resumed: 0, oscillators: [], gains: [] } } })
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  let tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  buttonWithText(tree, /(Preview|试听)/)[0].props.onClick()
  await flush()
  tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  assert.match(flatten(tree).text.join('|'), /not allowed audio|还没允许音频/, 'the page explains why it is silent')
  boot.runtime.unmount()
})

test('the wake controls post the chosen method and report a test-wake failure', async () => {
  const boot = bootClient()
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  const tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  const select = nodesOf(tree, node => node.tag === 'select')
    .find(node => Array.isArray(node.children) && node.children.length === 3)
  assert.ok(select, 'wake-method select renders')
  assert.equal(select.props.value, 'auto', 'defaults to auto when the snapshot predates the switch')
  select.props.onChange({ target: { value: 'powershell' } })
  await flush()
  assert.ok(
    boot.requests.some(request => request.body?.action?.settings?.wake?.method === 'powershell'),
    'select posts a wake patch',
  )

  const testButton = nodesOf(tree, node => node.tag === 'button')
    .find(node => flatten(node).text.join('').includes('Test wake'))
  assert.ok(testButton, 'test-wake button renders')
  testButton.props.onClick()
  await flush()
  assert.ok(boot.requests.some(request => request.body?.action?.type === 'testWake'))
  const after = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  assert.ok(flatten(after).text.join('|').includes('Wake failed: no-window'), 'failure reason is shown')
  boot.runtime.unmount()
})

test('a paused countdown shows an absolute time instead of a day-long counter', async () => {
  const boot = bootClient({
    snapshot: {
      watchdog: { phase: 'snoozed', snoozeUntil: Date.parse('2026-11-14T08:00:00+08:00') },
    },
  })
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  const tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  const text = flatten(tree).text.join('|')
  assert.ok(text.includes('paused until'), 'snoozed state is labelled')
  assert.ok(text.includes('2026-11-14'), 'the absolute re-arm time is shown')
  assert.ok(!/8759:/.test(text), 'no year-long countdown')
  boot.runtime.unmount()
})

test('a live countdown renders its remaining time instead of crashing the panel', async () => {
  // Regression: the countdown used to hand the formatted duration ("2:00") to
  // the locale service as if it were a params object, which threw
  // "Cannot use 'in' operator to search for '0' in 2:00" during render.
  const boot = bootClient({
    snapshot: {
      watchdog: { phase: 'countdown', graceMs: 300_000, idleSince: Date.now() - 180_000 },
    },
  })
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  let tree
  assert.doesNotThrow(() => { tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {})) })
  const text = flatten(tree).text.join('|')
  assert.ok(text.includes('shutdown in'), 'countdown is labelled')
  assert.match(text, /\b\d+:\d{2}\b/, 'the remaining time is substituted into the label')
  assert.ok(!text.includes("Cannot use 'in' operator"), 'no locale exception leaked into the page')
  boot.runtime.unmount()
})

test('a fired bar explains the latch and offers an explicit re-arm', async () => {
  const boot = bootClient({
    snapshot: {
      watchdog: { phase: 'fired', latched: true, firedAt: Date.parse('2026-11-13T20:59:00+08:00') },
    },
  })
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  const tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  const text = flatten(tree).text.join('|')
  assert.ok(text.includes('latched'), 'the bar says the run will not repeat')
  assert.ok(text.includes('dry run'), 'the dry-run suffix is kept')
  const rearm = nodesOf(tree, node => node.tag === 'button')
    .find(node => flatten(node).text.join('').includes('Re-arm'))
  assert.ok(rearm, 're-arm button renders while latched')
  rearm.props.onClick()
  await flush()
  assert.ok(boot.requests.some(request => request.body?.action?.type === 'rearmWatchdog'))
  boot.runtime.unmount()
})

test('the snooze button uses the configured length', async () => {
  const boot = bootClient({
    snapshot: {
      settings: { sleepTask: { graceMinutes: 5, snoozeMinutes: 45, dryRun: true } },
      watchdog: { phase: 'armed-wait' },
    },
  })
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  const tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  const snooze = nodesOf(tree, node => node.tag === 'button')
    .find(node => flatten(node).text.join('').includes('Snooze 45m'))
  assert.ok(snooze, 'the button shows the configured duration')
  snooze.props.onClick()
  await flush()
  const posted = boot.requests.filter(request => request.body?.action?.type === 'snoozeShutdown')
  assert.equal(posted.length, 1)
  assert.equal(posted[0].body.action.minutes, 45)
  boot.runtime.unmount()
})

test('a shutdown-phase event refetches so the countdown has a real idleSince', async () => {
  const boot = bootClient({ snapshot: { watchdog: { phase: 'armed-wait', idleSince: null } } })
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  const before = boot.requests.length

  // The host moved on to the countdown: phase patch alone would leave idleSince
  // null, and the bar would then render a frozen "1:00" (grace - now cancels out)
  // until some unrelated event happened to refresh the snapshot.
  boot.server.watchdog = {
    ...boot.server.watchdog,
    phase: 'countdown',
    graceMs: 60_000,
    // idleSince is on the host clock; the bar corrects with the snapshot's
    // serverTime, so a 10 s remainder must show as 0:1x, not as hours.
    idleSince: snapshot.serverTime - 50_000,
  }
  globalThis.EventSource.last.onmessage({
    data: JSON.stringify({ type: 'shutdown-phase', payload: { phase: 'countdown', remainingMs: 10_000 } }),
  })
  await flush()
  const tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  const text = flatten(tree).text.join('|')
  assert.ok(boot.requests.length > before, 'the phase event triggers a snapshot fetch')
  assert.match(text, /0:0\d|0:1\d/, `the remaining time follows idleSince, got: ${text}`)
  boot.runtime.unmount()
})

test('a broken snapshot renders an inline error card instead of blanking the panel', async () => {
  const boot = bootClient()
  // settings === null makes the page body throw; the boundary must catch it so
  // the shell keeps a mounted, readable panel (this is what "blank GUI" was).
  const original = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ...snapshot, settings: null }) })
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  let tree
  assert.doesNotThrow(() => { tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {})) })
  const flat = flatten(tree)
  assert.ok(flat.tags.includes('div'), 'boundary still renders a container')
  assert.ok(flat.text.join('|').length > 0, 'boundary renders human-readable text')
  globalThis.fetch = original
  boot.runtime.unmount()
})
test('the diagnose button renders the host report and never raises a window', async () => {
  const boot = bootClient()
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  let tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  const button = nodesOf(tree, node => node.tag === 'button' && node.children === 'Diagnose')[0]
  assert.ok(button, 'the diagnose button renders next to the wake controls')
  button.props.onClick()
  await flush()
  const posted = boot.requests.filter(request => request.body && request.body.action)
  assert.equal(posted.at(-1).body.action.type, 'diagnose')
  tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  const report = nodesOf(tree, node => node.tag === 'textarea')[0]
  assert.ok(report, 'the JSON report shows up in a read-only textarea')
  assert.match(report.props.value, /"nativeAvailable"/)
  assert.equal(report.props.readOnly, true)
  assert.equal(boot.panelCalls.length, 0, 'diagnose is read-only, no panel switching')
  boot.runtime.unmount()
})

test('the power bar also docks above the composer', async () => {
  const boot = bootClient()
  const dock = boot.registered.find(entry => entry.options.name === 'conversation.composer.dock')
  assert.ok(dock, 'the dock registers into conversation.composer.dock')
  assert.equal(dock.options.id, 'dsh-workspace-local-power')
  boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  await flush()
  const tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  const text = flatten(tree).text.join('|')
  assert.ok(text.includes('shutdown in'), 'the countdown is readable on the conversation page')
  assert.ok(/\b\d+:\d{2}\b/.test(text), 'a live remaining time is shown')
  boot.runtime.unmount()
})

test('the dock disappears when feature 3 is off', async () => {
  const boot = bootClient({ snapshot: { settings: { features: { autoReturn: true, taskPlans: true, sleepTask: false } } } })
  const dock = boot.registered.find(entry => entry.options.name === 'conversation.composer.dock')
  boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  await flush()
  const tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  assert.equal(tree, null, 'nothing is rendered while the feature is disabled')
  boot.runtime.unmount()
})

test('the power action picker posts the chosen action', async () => {
  const boot = bootClient()
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  const tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  const select = nodesOf(tree, node => node.tag === 'select' && typeof node.props.onChange === 'function')
    .find(node => node.props.value === 'shutdown')
  assert.ok(select, 'the picker starts on shutdown')
  const options = flatten(select).text.join(' ')
  for (const label of ['shutdown', 'restart', 'sleep', 'hibernate', 'lock screen']) {
    assert.ok(options.includes(label), `${label} is offered`)
  }
  select.props.onChange({ target: { value: 'hibernate' } })
  await flush()
  const posted = boot.requests.filter(request => request.body?.action?.type === 'setSettings'
    && request.body.action.settings?.sleepTask?.action === 'hibernate')
  assert.equal(posted.length, 1, 'the choice is persisted through setSettings')
  boot.runtime.unmount()
})

// ── floating card ───────────────────────────────────────────────────────────

const dockEntry = boot => boot.registered.find(entry => entry.options.name === 'conversation.composer.dock')
const floatNode = tree => nodesOf(tree, node => typeof node.props.class === 'string' && node.props.class.includes('dw-float'))[0]
const headNode = tree => nodesOf(tree, node => node.props.class === 'dw-float-head')[0]

function pointer(id, x, y) {
  return {
    pointerId: id, button: 0, clientX: x, clientY: y,
    preventDefault() {},
    currentTarget: { setPointerCapture() {} },
  }
}

test('no rendered text leaks an unfilled {n} placeholder', async () => {
  // The cancel button used to call translate('shutting.cancel') without the
  // action word, so the card literally showed "今晚不{0}". The Chinese copy is
  // where the placeholder surfaces, so render both languages.
  for (const lang of ['zh-CN', 'en-US']) {
    const boot = bootClient({ lang })
    boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
    await flush()
    const page = flatten(boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))).text.join('\n')
    const dock = dockEntry(boot)
    boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
    await flush()
    const floating = flatten(boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))).text.join('\n')
    for (const [where, text] of [['page', page], ['dock', floating]]) {
      assert.doesNotMatch(text, /\{\d+\}/, `${where} (${lang}) must not show a raw placeholder`)
    }
    assert.match(floating + page, /(Not tonight|今晚不)/, `the cancel label still renders (${lang})`)
    boot.runtime.unmount()
  }
})

test('the power card floats and can be dragged to a remembered spot', async () => {
  const boot = bootClient()
  const dock = dockEntry(boot)
  boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  await flush()
  let tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  const card = floatNode(tree)
  assert.ok(card, 'the card renders as a floating element')
  assert.match(String(card.props.style.left), /^\d+px$/, 'position is explicit, not layout flow')
  assert.match(String(card.props.style.top), /^\d+px$/, 'position is explicit, not layout flow')

  const startLeft = Number.parseInt(card.props.style.left, 10)
  const startTop = Number.parseInt(card.props.style.top, 10)
  headNode(tree).props.onPointerDown(pointer(1, 400, 400))
  tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  headNode(tree).props.onPointerMove(pointer(1, 300, 340))
  tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  headNode(tree).props.onPointerUp(pointer(1, 300, 340))
  tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  const moved = floatNode(tree)
  assert.equal(Number.parseInt(moved.props.style.left, 10), startLeft - 100, 'dragging left moves the card left')
  assert.equal(Number.parseInt(moved.props.style.top, 10), startTop - 60, 'dragging up moves the card up')

  const saved = JSON.parse(globalThis.window.localStorage.getItem('dsh-workspace-local:dock'))
  assert.equal(typeof saved.x, 'number')
  assert.equal(saved.x, startLeft - 100, 'the drop position is remembered')
  boot.runtime.unmount()
})

test('the card clamps itself into the viewport and can be collapsed', async () => {
  const boot = bootClient()
  const dock = dockEntry(boot)
  boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  await flush()
  let tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  headNode(tree).props.onPointerDown(pointer(1, 100, 100))
  tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  // Drag far past the right/bottom edge: the card must stay fully on screen.
  headNode(tree).props.onPointerMove(pointer(1, 99999, 99999))
  tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  headNode(tree).props.onPointerUp(pointer(1, 99999, 99999))
  tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  const card = floatNode(tree)
  assert.ok(Number.parseInt(card.props.style.left, 10) < 1280, 'the card cannot leave the viewport horizontally')
  assert.ok(Number.parseInt(card.props.style.top, 10) < 800, 'the card cannot leave the viewport vertically')

  const collapse = nodesOf(tree, node => node.tag === 'button' && node.props.class === 'dw-icon')[0]
  assert.ok(collapse, 'a collapse control sits in the title bar')
  collapse.props.onClick()
  tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  assert.equal(nodesOf(tree, node => node.props.class === 'dw-float-body').length, 0, 'collapsed hides the body')
  const saved = JSON.parse(globalThis.window.localStorage.getItem('dsh-workspace-local:dock'))
  assert.equal(saved.collapsed, true, 'the collapsed state survives a reload')
  boot.runtime.unmount()
})

test('a collapsed card still shows the countdown and expands from its title', async () => {
  const boot = bootClient({
    snapshot: {
      watchdog: {
        armed: true, phase: 'countdown', graceMs: 300_000,
        idleSince: snapshot.serverTime - 180_000, snoozeUntil: null,
      },
    },
  })
  const dock = dockEntry(boot)
  boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  await flush()
  let tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  const collapse = nodesOf(tree, node => node.tag === 'button' && node.props.class === 'dw-icon')[0]
  collapse.props.onClick()
  tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  // Minimised is not "hidden": the pill keeps the remaining time readable.
  const title = flatten(tree).text.join('\n')
  assert.match(title, /\b\d+:\d{2}\b/, 'the minimised pill still shows the countdown')
  const titleNode = nodesOf(tree, node => node.props.class === 'dw-float-title')[0]
  assert.equal(typeof titleNode.props.onClick, 'function', 'the minimised title is the expand target')
  titleNode.props.onClick()
  tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  assert.equal(nodesOf(tree, node => node.props.class === 'dw-float-body').length, 1, 'clicking the title restores the bar')
  boot.runtime.unmount()
})

test('pressing a button inside the title bar does not start a drag', async () => {
  const boot = bootClient()
  const dock = dockEntry(boot)
  boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  await flush()
  let tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  const before = floatNode(tree).props.style.left
  // The event target is the collapse button itself, as it is in a real click.
  const button = nodesOf(tree, node => node.tag === 'button' && node.props.class === 'dw-icon')[0]
  headNode(tree).props.onPointerDown({
    ...pointer(1, 900, 60), target: { closest: selector => (selector === 'button' ? button : null) },
  })
  tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  assert.equal(floatNode(tree).props.style.left, before, 'no grab state was entered')
  assert.equal(/dragging/.test(floatNode(tree).props.class), false, 'the card does not look dragged')
  boot.runtime.unmount()
})

test('a collapsed card ticks its own countdown instead of freezing', async () => {
  // Regression: the pill drew the remaining time from the snapshot's serverTime,
  // which never moves between polls, so it sat on the same "0:50" until some
  // unrelated event refetched the state.
  const clock = { now: Date.now() };
  const realNow = Date.now;
  Date.now = () => clock.now;
  const intervals = [];
  try {
    const boot = bootClient({
      setInterval: (callback, ms) => { intervals.push({ callback, ms }); return intervals.length },
      snapshot: {
        watchdog: {
          armed: true, phase: 'countdown', graceMs: 300_000,
          idleSince: snapshot.serverTime - 180_000, snoozeUntil: null,
        },
      },
    });
    const dock = dockEntry(boot)
    boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
    await flush()
    let tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
    nodesOf(tree, node => node.tag === 'button' && node.props.class === 'dw-icon')[0].props.onClick()
    tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
    assert.match(flatten(tree).text.join('\n'), /2:00|1:5\d/, 'starts from the remaining grace')
    // One and a half minutes later the pill must show less time, from its own
    // ticker rather than from a host snapshot.
    clock.now += 90_000
    const ticker = intervals.filter(entry => entry.ms === 1000).at(-1)
    assert.ok(ticker, 'the collapsed countdown owns a 1s ticker')
    ticker.callback()
    tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
    const later = flatten(tree).text.join('\n')
    assert.match(later, /0:[0-5]\d/, 'the pill counted down while it was minimised')
    assert.ok(!later.includes('2:00'), 'the stale time is gone')
    boot.runtime.unmount()
  } finally {
    Date.now = realNow
  }
})

test('the sleep route list exposes the kernel entry point', async () => {
  const boot = bootClient()
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  const tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  const route = nodesOf(tree, node => node.tag === 'select'
    && nodesOf(node, child => child.tag === 'option' && child.props.value === 'ntsetpowerstate').length === 1)[0]
  assert.ok(route, 'the sleep route dropdown offers NtSetSystemPowerState')
  boot.runtime.unmount()
})

test('the action dropdown offers a display-off-only entry', async () => {
  // Display-off is the fallback for firmware that refuses every suspend API, so
  // it has to be selectable and testable on its own.
  const boot = bootClient()
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  const tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  const option = nodesOf(tree, node => node.tag === 'option' && node.props.value === 'screenoff')[0]
  assert.ok(option, 'screenoff is offered next to sleep/hibernate')
  const [select] = nodesOf(tree, node => node.tag === 'select'
    && nodesOf(node, child => child.tag === 'option' && child.props.value === 'screenoff').length === 1)
  select.props.onChange({ target: { value: 'screenoff' } })
  await flush()
  const posted = boot.requests.filter(request => request.body && request.body.action.type === 'setSettings')
  assert.equal(posted.at(-1).body.action.settings.sleepTask.action, 'screenoff')
  boot.runtime.unmount()
})

const buttonWithText = (tree, pattern) => nodesOf(tree, node => {
  if (node.tag !== 'button' || typeof node.props.onClick !== 'function') return false
  const label = flatten(node).text.join('')
  return pattern.test(label)
})

test('an unarmed watchdog renders the arm button and posts armShutdown', async () => {
  const boot = bootClient({ snapshot: { watchdog: { armed: false, phase: 'disabled', idleSince: null, snoozeUntil: null } } })
  const dock = dockEntry(boot)
  boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  await flush()
  const tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  const text = flatten(tree).text.join('\n')
  assert.match(text, /(Arm now|现在布防)/, 'the card says it is not counting yet')
  const [arm] = buttonWithText(tree, /(Arm now|现在布防)/)
  assert.ok(arm, 'the arm button is rendered instead of hiding the card')
  arm.props.onClick()
  await flush()
  const posted = boot.requests.filter(request => request.body && request.body.action.type === 'armShutdown')
  assert.equal(posted.length, 1, 'clicking it asks the host to arm')
  boot.runtime.unmount()
})

test('the Chinese countdown keeps the duration before the action', async () => {
  const boot = bootClient({ lang: 'zh-CN' })
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  const tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  const text = flatten(tree).text.join('\n')
  // "1:00 后关机", never "关机 后1:00"
  assert.match(text, /\d+:\d{2}\s*后关机/, 'duration first, then the action')
  assert.doesNotMatch(text, /关机\s*后\s*\d+:\d{2}/)
  boot.runtime.unmount()
})

test('the summary strip reports the wake, the watch and the last event', async () => {
  const boot = bootClient()
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  const tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  const text = flatten(tree).text.join('|')
  assert.ok(/Wake|唤窗/.test(text), 'the wake tile renders')
  assert.ok(/Watch|守夜/.test(text), 'the watch tile renders')
  assert.ok(/(Last event|最近事件)/.test(text), 'the last-event tile renders')
  boot.runtime.unmount()
})

test('arming the watch asks first and respects a "no"', async () => {
  const boot = bootClient({ snapshot: { watchdog: { armed: false, phase: 'disabled', idleSince: null, snoozeUntil: null } } })
  const dock = dockEntry(boot)
  boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  await flush()
  let tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
  const asked = []
  globalThis.window.confirm = message => { asked.push(message); return false }
  try {
    const armNow = () => buttonWithText(tree, /Arm now|现在布防/)[0]
    const first = armNow()
    assert.ok(first, 'the arm button renders for an unarmed watchdog')
    first.props.onClick()
    await flush()
    assert.equal(asked.length, 1, 'the user is asked once')
    assert.match(asked[0], /dry run|演练/, 'the prompt says whether it is a dry run')
    assert.ok(!boot.requests.some(request => request.body?.action?.type === 'armShutdown'), 'a "no" posts nothing')

    globalThis.window.confirm = () => true
    tree = boot.runtime.commit(boot.runtime.React.createElement(dock.component, {}))
    armNow().props.onClick()
    await flush()
    assert.ok(boot.requests.some(request => request.body?.action?.type === 'armShutdown'), 'a "yes" arms it')
  } finally {
    delete globalThis.window.confirm
  }
  boot.runtime.unmount()
})

test('the event log can hide the healthy lines', async () => {
  const boot = bootClient({
    snapshot: {
      log: [
        { at: Date.parse('2026-11-14T23:01:00+08:00'), event: 'wake-failed', detail: 'cloaked' },
        { at: Date.parse('2026-11-14T23:00:00+08:00'), event: 'woke-dsh', detail: 'native' },
      ],
    },
  })
  boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  await flush()
  const tree = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  assert.ok(flatten(tree).text.join('|').includes('woke-dsh'), 'healthy line shows by default')
  buttonWithText(tree, /^(Problems only|只看问题)$/)[0].props.onClick()
  await flush()
  const filtered = boot.runtime.commit(boot.runtime.React.createElement(boot.main.component, {}))
  const text = flatten(filtered).text.join('|')
  assert.ok(text.includes('wake-failed'), 'the problem line survives the filter')
  assert.ok(!text.includes('woke-dsh'), 'the healthy line is hidden')
  boot.runtime.unmount()
})
