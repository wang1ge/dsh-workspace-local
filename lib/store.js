/**
 * Atomic JSON file store under `join(dshHome(), 'dsh-workspace-local')`.
 *
 * Shape follows the official task board's ledger (tmp write + fsync + rename)
 * but without a lock file: this bundle has exactly one Host process writing.
 * A corrupt file is moved aside as `.<name>.corrupt-<ts>` and defaults load.
 *
 * @module lib/store
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, openSync, closeSync, fsyncSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

/**
 * Resolve $DSH_HOME the same way the official bundles do.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [home]
 */
export function resolveDshHome(env = process.env, home = homedir()) {
  const fromEnv = (env.DSH_HOME ?? '').trim()
  if (fromEnv !== '') {
    const expanded = fromEnv.startsWith('~') ? join(home, fromEnv.slice(1)) : fromEnv
    return expanded
  }
  return join(home, '.dsh')
}

export function defaultDataDir(env = process.env, home = homedir()) {
  return join(resolveDshHome(env, home), 'dsh-workspace-local')
}

/**
 * One JSON document persisted at `dir/<name>.json`.
 * @template T
 */
export class JsonFile {
  /**
   * @param {string} dir
   * @param {string} name basename without .json
   * @param {() => T} defaults
   */
  constructor(dir, name, defaults) {
    this.dir = dir
    this.name = name
    this.file = join(dir, `${name}.json`)
    this.defaults = defaults
    this.value = defaults()
  }

  load() {
    mkdirSync(this.dir, { recursive: true })
    let raw
    try {
      raw = readFileSync(this.file, 'utf8')
    } catch (error) {
      if (error && /** @type {{code?:string}} */ (error).code === 'ENOENT') {
        this.value = this.defaults()
        return this.value
      }
      throw error
    }
    try {
      const parsed = JSON.parse(raw)
      this.value = parsed === null || typeof parsed !== 'object' ? this.defaults() : parsed
    } catch {
      const aside = `${this.file}.corrupt-${Date.now()}`
      try {
        renameSync(this.file, aside)
      } catch {
        // best effort; still fall back to defaults
      }
      this.value = this.defaults()
    }
    return this.value
  }

  /** Atomic write: tmp in the same dir, fsync, rename over the target. */
  save() {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.${randomUUID().slice(0, 8)}.tmp`
    const fd = openSync(tmp, 'w')
    try {
      writeFileSync(fd, JSON.stringify(this.value, null, 2), 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, this.file)
    // Sweep crashed-writer leftovers occasionally is unnecessary at this scale.
  }

  /** @param {T} value */
  replace(value) {
    this.value = value
    this.save()
  }

  /** Drop the file entirely (tests + uninstall hygiene). */
  remove() {
    try {
      rmSync(this.file, { force: true })
    } catch {
      // ignore
    }
  }
}
