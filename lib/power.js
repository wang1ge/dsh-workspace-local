/**
 * Keep-awake while the nightly planner needs the machine (feature 2 support,
 * reused by feature 3).
 *
 * The hold is ES_CONTINUOUS|ES_SYSTEM_REQUIRED on *this* process's thread via
 * the in-process FFI (lib/native.js). No child process, no script, no C#
 * compilation: an earlier version spawned a hidden PowerShell helper, which
 * (a) cost a process + Add-Type compile on every toggle and (b) is exactly the
 * pattern antivirus hardening rules flag as "hidden PowerShell execution".
 *
 * If the native bindings are unavailable the inhibitor degrades to "no
 * keep-awake" and says so once; it never falls back to a child process.
 *
 * @module lib/power
 */

const ES_CONTINUOUS = 0x80000000
const ES_SYSTEM_REQUIRED = 0x00000001
// Written as one literal: `0x80000000 | 0x1` is a signed int32 (-2147483647),
// which koffi converts back to the right uint32 but reads badly in logs.
const ES_AWAKE = 0x80000001
void ES_SYSTEM_REQUIRED

/** Desired-state holder that keeps the machine awake in-process. */
export class PowerInhibitor {
  /**
   * @param {{ platform?: string, log?: (message:string)=>void, native?: () => any }} [options]
   */
  constructor(options = {}) {
    this.platform = options.platform ?? process.platform
    this.log = options.log ?? (() => {})
    // Resolver for the in-process kernel32/user32 bindings (see lib/native.js).
    this.nativeResolver = options.native ?? null
    this.desired = false
    this.nativeHeld = false
    this.disposed = false
    this.lastReason = null
  }

  /** @param {boolean} desired */
  update(desired) {
    this.desired = Boolean(desired)
    if (this.disposed) return
    if (!this.desired) {
      this.stop()
      return
    }
    if (!this.nativeHeld) this.tryNativeHold()
  }

  /**
   * Hold the execution state from inside this process.
   * @returns {boolean} true when the hold is in place
   */
  tryNativeHold() {
    if (this.platform !== 'win32') {
      this.note(`keep-awake unsupported on ${this.platform}`)
      return false
    }
    if (this.nativeResolver === null) {
      this.note('keep-awake unavailable: no native bindings (install koffi or set DSH_WORKSPACE_KOFFI)')
      return false
    }
    let api = null
    try {
      api = this.nativeResolver()
    } catch (error) {
      this.note(`keep-awake native load failed: ${messageOf(error)}`)
      return false
    }
    if (!api || typeof api.SetThreadExecutionState !== 'function') {
      this.note('keep-awake unavailable: SetThreadExecutionState missing')
      return false
    }
    try {
      const previous = Number(api.SetThreadExecutionState(ES_AWAKE))
      // 0 means the call failed; anything else is the previous state.
      if (!previous) throw new Error('SetThreadExecutionState returned 0')
      this.nativeHeld = true
      this.note('keep-awake: native ES_CONTINUOUS held')
      return true
    } catch (error) {
      this.note(`keep-awake native failed: ${messageOf(error)}`)
      return false
    }
  }

  /** Release the native hold, if any. */
  releaseNative() {
    if (!this.nativeHeld) return
    this.nativeHeld = false
    try {
      const api = this.nativeResolver?.()
      api?.SetThreadExecutionState?.(ES_CONTINUOUS)
    } catch {
      // releasing is best effort
    }
  }

  stop() {
    this.releaseNative()
  }

  dispose() {
    this.disposed = true
    this.desired = false
    this.stop()
  }

  /** Log only when the reason changes, so a dead native path cannot spam. */
  note(reason) {
    if (this.lastReason === reason) return
    this.lastReason = reason
    this.log(reason)
  }

  status() {
    return {
      desired: this.desired,
      active: this.nativeHeld,
      native: this.nativeHeld,
      supported: this.platform === 'win32',
      platform: this.platform,
      reason: this.lastReason,
    }
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}