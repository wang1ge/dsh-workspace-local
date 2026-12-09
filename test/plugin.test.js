import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, inject } from '../index.js'

/**
 * Boots the Host half against a fake ctx. Feature switches stay at their
 * defaults (all off), so nothing spawns a session or PowerShell; this validates
 * the wiring: inject list, route registration, event binding and teardown.
 */
function bootPlugin() {
  const previousHome = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'dsh-ws-plugin-'))
  process.env.DSH_HOME = home

  const routes = []
  const listeners = new Map()
  const hookOptions = new Map()
  const effects = []
  const ctx = {
    logger: { debug: () => {} },
    get: () => undefined,
    webServer: {
      register: (route) => {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    },
    on: (name, handler, options) => {
      listeners.set(name, handler)
      hookOptions.set(name, options)
      return () => {
        listeners.delete(name)
        hookOptions.delete(name)
      }
    },
    effect: (factory) => {
      const dispose = factory()
      effects.push(dispose)
      return () => {}
    },
  }

  apply(ctx, {})

  return {
    routes,
    listeners,
    hookOptions,
    effects,
    home,
    stop() {
      for (const dispose of effects) dispose()
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
    },
  }
}

test('the Host half injects webServer and registers state/action/events routes', () => {
  assert.deepEqual(inject, ['webServer'])
  const booted = bootPlugin()
  try {
    assert.deepEqual(
      booted.routes.map(route => route.path).sort(),
      ['/api/dsh-workspace-local/action', '/api/dsh-workspace-local/events', '/api/dsh-workspace-local/state'],
    )
    assert.equal(booted.routes.every(route => route.kind === 'exact'), true)
  } finally {
    booted.stop()
  }
})

test('every lifecycle signal is bound and unbound on teardown', () => {
  const booted = bootPlugin()
  try {
    // two session-lifecycle signals plus the two attention signals that let
    // feature 1 wake the window for approvals/questions
    assert.deepEqual([...booted.listeners.keys()].sort(), [
      'api-session/removed',
      'api-session/status',
      'approval/request',
      'user-questions/request',
    ])
  } finally {
    booted.stop()
  }
  assert.equal(booted.listeners.size, 0, 'teardown unregisters the listeners')
  assert.equal(booted.routes.length, 0, 'teardown unregisters the routes')
})

test('the attention waterfalls reach ctx.on with prepend so the web answerer cannot starve them', () => {
  const booted = bootPlugin()
  try {
    // Without the options object the listener sits behind api-remotes, which
    // resolves with the browser's answer instead of calling next().
    assert.deepEqual(booted.hookOptions.get('approval/request'), { prepend: true, global: true })
    assert.deepEqual(booted.hookOptions.get('user-questions/request'), { prepend: true, global: true })
    // The lifecycle signals are emit-mode events: no chain, no options.
    assert.equal(booted.hookOptions.get('api-session/status'), undefined)
    assert.equal(booted.hookOptions.get('api-session/removed'), undefined)
  } finally {
    booted.stop()
  }
})

test('the data directory is created under DSH_HOME', () => {
  const booted = bootPlugin()
  try {
    // load() creates the data directory (JsonFile mkdirs lazily, on load).
    // settings.json is only written when healing changes something; nothing
    // writes a plans file any more (task plans moved to their own plugin).
    assert.equal(existsSync(join(booted.home, 'dsh-workspace-local')), true)
    assert.equal(existsSync(join(booted.home, 'dsh-workspace-local', 'plans.json')), false)
  } finally {
    booted.stop()
  }
})

test('a positional status signal reaches the service without throwing', () => {
  const booted = bootPlugin()
  try {
    const handler = booted.listeners.get('api-session/status')
    assert.doesNotThrow(() => handler('session-x', true))
    assert.doesNotThrow(() => handler('session-x', false))
    assert.doesNotThrow(() => handler({ sessionId: 'session-y', running: true }))
    assert.doesNotThrow(() => handler(undefined, undefined))
  } finally {
    booted.stop()
  }
})