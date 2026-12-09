import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonFile, resolveDshHome, defaultDataDir } from '../lib/store.js'

test('resolveDshHome honors DSH_HOME and ~', () => {
  assert.equal(resolveDshHome({ DSH_HOME: 'D:\\dsh-home' }, 'C:\\Users\\x'), 'D:\\dsh-home')
  assert.equal(resolveDshHome({}, 'C:\\Users\\x'), join('C:\\Users\\x', '.dsh'))
  assert.equal(resolveDshHome({ DSH_HOME: '~/custom' }, '/home/u'), join('/home/u', 'custom'))
})

test('defaultDataDir nests under dshHome', () => {
  assert.equal(defaultDataDir({ DSH_HOME: 'D:\\dsh-home' }), join('D:\\dsh-home', 'dsh-workspace-local'))
})

test('JsonFile loads defaults when missing and round-trips', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-store-'))
  const file = new JsonFile(dir, 'notes', () => ({ version: 1, notes: [] }))
  assert.deepEqual(file.load(), { version: 1, notes: [] })
  file.value.notes.push({ id: 'p1', name: 'nightly' })
  file.save()
  const raw = JSON.parse(readFileSync(join(dir, 'notes.json'), 'utf8'))
  assert.equal(raw.notes[0].id, 'p1')
  const again = new JsonFile(dir, 'notes', () => ({ version: 1, notes: [] }))
  again.load()
  assert.equal(again.value.notes.length, 1)
})

test('JsonFile quarantines corrupt content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-store-'))
  writeFileSync(join(dir, 'settings.json'), '{ not json')
  const file = new JsonFile(dir, 'settings', () => ({ ok: true }))
  assert.deepEqual(file.load(), { ok: true })
  const entries = readdirSync(dir)
  assert.equal(entries.includes('settings.json'), false)
  assert.ok(entries.some(entry => entry.startsWith('settings.json.corrupt-')))
})
