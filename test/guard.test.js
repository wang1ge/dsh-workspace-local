import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isTrustedWorkspaceRequest, isLoopbackHostname } from '../lib/guard.js'

/**
 * @param {{remoteAddress?:string, headers?:Record<string,string>}} [parts]
 */
function fakeReq({ remoteAddress = '127.0.0.1', headers = {} } = {}) {
  return { socket: { remoteAddress }, headers }
}

test('bare curl from loopback is refused (no browser marker)', () => {
  assert.equal(isTrustedWorkspaceRequest(fakeReq({ headers: { host: '127.0.0.1:8748' } })), false)
})

test('same-origin fetch from the GUI passes', () => {
  assert.equal(isTrustedWorkspaceRequest(fakeReq({
    headers: { host: '127.0.0.1:8748', 'sec-fetch-site': 'same-origin' },
  })), true)
})

test('origin header passes when authority matches', () => {
  assert.equal(isTrustedWorkspaceRequest(fakeReq({
    headers: { host: '127.0.0.1:8748', origin: 'http://127.0.0.1:8748' },
  })), true)
  assert.equal(isTrustedWorkspaceRequest(fakeReq({
    headers: { host: '127.0.0.1:8748', origin: 'http://evil.example' },
  })), false)
})

test('desktop shell style: no origin/sec-fetch but browser-auth cookie', () => {
  assert.equal(isTrustedWorkspaceRequest(fakeReq({
    headers: { host: 'localhost:8748', cookie: 'other=1; dsh-auth-abc=xyz' },
  })), true)
  assert.equal(isTrustedWorkspaceRequest(fakeReq({
    headers: { host: 'localhost:8748', cookie: 'other=1' },
  })), false)
})

test('non-loopback socket with forged origin is refused', () => {
  assert.equal(isTrustedWorkspaceRequest(fakeReq({
    remoteAddress: '192.168.1.5',
    headers: { host: '127.0.0.1:8748', origin: 'http://127.0.0.1:8748' },
  })), false)
})

test('proxy headers launder nothing: refused even on loopback', () => {
  for (const header of [{ 'x-forwarded-for': '9.9.9.9' }, { 'cf-connecting-ip': '9.9.9.9' }]) {
    assert.equal(isTrustedWorkspaceRequest(fakeReq({
      headers: { host: '127.0.0.1:8748', 'sec-fetch-site': 'same-origin', ...header },
    })), false, JSON.stringify(header))
  }
})

test('ipv6 loopback forms', () => {
  assert.equal(isTrustedWorkspaceRequest(fakeReq({
    remoteAddress: '::1',
    headers: { host: '[::1]:8748', origin: 'http://[::1]:8748' },
  })), true)
  assert.equal(isTrustedWorkspaceRequest(fakeReq({
    remoteAddress: '::ffff:127.0.0.1',
    headers: { host: '127.0.0.1:8748', origin: 'http://127.0.0.1:8748' },
  })), true)
})

test('host header must itself be loopback', () => {
  assert.equal(isTrustedWorkspaceRequest(fakeReq({
    headers: { host: 'evil.example:8748', 'sec-fetch-site': 'same-origin' },
  })), false)
})

test('isLoopbackHostname', () => {
  assert.ok(isLoopbackHostname('localhost'))
  assert.ok(isLoopbackHostname('LOCALHOST'))
  assert.ok(isLoopbackHostname('127.0.0.42'))
  assert.ok(isLoopbackHostname('[::1]'))
  assert.ok(!isLoopbackHostname('example.com'))
  assert.ok(!isLoopbackHostname('127.example.com'))
})
