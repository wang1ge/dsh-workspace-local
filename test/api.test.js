import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { makeWorkspaceRoutes } from '../lib/api.js'
import { WorkspaceService } from '../lib/service.js'

function makeRoutes() {
  const service = new WorkspaceService({ dir: mkdtempSync(join(tmpdir(), 'dsh-ws-api-')) })
  service.load()
  return { service, routes: makeWorkspaceRoutes(service) }
}

/** minimal res double */
function fakeRes() {
  const res = new EventEmitter()
  res.statusCode = 0
  res.chunks = []
  res.headers = {}
  res.ended = false
  res.writeHead = (code, headers) => {
    res.statusCode = code
    Object.assign(res.headers, headers ?? {})
    return res
  }
  res.write = chunk => { res.chunks.push(String(chunk)); return true }
  res.end = chunk => {
    if (chunk !== undefined) res.chunks.push(String(chunk))
    res.ended = true
  }
  res.json = () => JSON.parse(res.chunks.join(''))
  return res
}

/** @param {{remoteAddress?:string, method?:string, headers?:Record<string,string>, body?:string}} [parts] */
function fakeReq({ remoteAddress = '127.0.0.1', method = 'GET', headers = {}, body } = {}) {
  const req = new EventEmitter()
  req.method = method
  req.socket = { remoteAddress }
  req.headers = { host: '127.0.0.1:8748', 'sec-fetch-site': 'same-origin', ...headers }
  req[Symbol.asyncIterator] = async function* iterate() {
    if (body !== undefined) yield Buffer.from(body)
  }
  return req
}

/** method each route answers */
function methodOf(path) {
  return path.endsWith('/action') ? 'POST' : 'GET'
}

test('state route returns the snapshot', async () => {
  const { service, routes } = makeRoutes()
  const state = routes.find(route => route.path.endsWith('/state'))
  const res = fakeRes()
  await state.handler(fakeReq(), res)
  assert.equal(res.statusCode, 200)
  const payload = res.json()
  assert.equal(payload.settings.features.sleepTask, false)
  assert.equal('taskPlans' in payload.settings.features, false)
  assert.equal('plans' in payload, false)
  void service
})

test('routes refuse unmarked (curl) requests with 403', async () => {
  const { routes } = makeRoutes()
  for (const route of routes) {
    const res = fakeRes()
    const req = fakeReq({ method: methodOf(route.path), headers: { 'sec-fetch-site': undefined } })
    delete req.headers['sec-fetch-site']
    await route.handler(req, res)
    assert.equal(res.statusCode, 403, route.path)
  }
})

test('action route applies and echoes state', async () => {
  const { service, routes } = makeRoutes()
  const action = routes.find(route => route.path.endsWith('/action'))
  const body = JSON.stringify({ action: { type: 'setSettings', settings: { sleepTask: { graceMinutes: 7 } } } })
  const res = fakeRes()
  await action.handler(fakeReq({ method: 'POST', headers: { 'content-type': 'application/json' }, body }), res)
  assert.equal(res.statusCode, 200)
  const payload = res.json()
  assert.equal(payload.ok, true)
  assert.equal(payload.state.settings.sleepTask.graceMinutes, 7)
  assert.equal(JSON.parse(readFileSync(join(service.settingsFile.dir, 'settings.json'), 'utf8')).sleepTask.graceMinutes, 7)
})

test('action route rejects bad json and unknown actions', async () => {
  const { routes } = makeRoutes()
  const action = routes.find(route => route.path.endsWith('/action'))
  const badType = fakeRes()
  await action.handler(fakeReq({ method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' }), badType)
  assert.equal(badType.statusCode, 415)
  const junk = fakeRes()
  await action.handler(fakeReq({ method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' }), junk)
  assert.equal(junk.statusCode, 400)
  const unknown = fakeRes()
  await action.handler(
    fakeReq({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: { type: 'nope' } }) }),
    unknown,
  )
  assert.equal(unknown.statusCode, 400)
  assert.match(unknown.json().error, /unknown-action/)
})

test('events route streams snapshot then broadcasts, cleans up on close', async () => {
  const { service, routes } = makeRoutes()
  const events = routes.find(route => route.path.endsWith('/events'))
  const req = fakeReq()
  const res = fakeRes()
  events.handler(req, res)
  assert.equal(res.statusCode, 200)
  assert.match(res.headers['content-type'], /text\/event-stream/)
  const first = res.chunks[0]
  assert.match(first, /^data: /)
  assert.match(first, /"type":"snapshot"/)
  assert.equal(service.subscribers.size, 1)
  service.broadcast('state-changed', {})
  assert.match(res.chunks.at(-1), /"type":"state-changed"/)
  res.emit('close')
  assert.equal(service.subscribers.size, 0)
})
