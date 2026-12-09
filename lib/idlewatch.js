/**
 * Feature 3 "sleep mode" state machine — pure, clock-injected, testable.
 *
 * Semantics agreed with the user:
 *   armed + fully idle (no DSH session running, no plan mid-flight) held for
 *   `graceMs` → fire the shutdown callback. Any busy sample resets.
 *   `snooze(ms)` holds the countdown off for that long without disarming.
 *
 * The machine never calls shutdown itself: `onFire` is injected, so tests
 * verify timing and the host wires dry-run vs real `shutdown.exe`.
 *
 * @module lib/idlewatch
 */

export const PHASES = Object.freeze({
  DISABLED: 'disabled',
  BUSY: 'busy',
  ARMED_WAIT: 'armed-wait',
  COUNTDOWN: 'countdown',
  SNOOZED: 'snoozed',
  FIRED: 'fired',
})

export class IdleWatchdog {
  /**
   * @param {{ graceMs: number, now?: () => number, onFire?: (info:{idleSinceMs:number}) => Promise<void>|void, onPhase?: (phase:string, remainingMs:number|null) => void, log?: (message:string) => void }} options
   */
  constructor(options) {
    this.graceMs = Math.max(0, options.graceMs)
    this.now = options.now ?? Date.now
    this.onFire = options.onFire ?? (() => {})
    this.onPhase = options.onPhase ?? (() => {})
    this.log = options.log ?? (() => {})
    this.armed = false
    this.snoozeUntil = 0
    this.idleSince = null
    this.phase = PHASES.DISABLED
    this.firing = null
    // Set after a fire until the user re-arms (or snoozes). A dry run must not
    // re-fire five minutes later behind the user's back; the bar says "fired"
    // and offers an explicit "re-arm" instead.
    this.latched = false
    this.firedAt = null
  }

  setArmed(armed) {
    this.armed = Boolean(armed)
    if (!this.armed) {
      this.idleSince = null
      this.latched = false
      // Disarming clears a stale snooze too: switching the feature off and on
      // again must not resurrect "paused until …".
      this.snoozeUntil = 0
      this.firedAt = null
      this.emit(PHASES.DISABLED, null)
    } else if (this.phase === PHASES.DISABLED) {
      this.emit(PHASES.ARMED_WAIT, null)
    }
  }

  setGrace(graceMs) {
    this.graceMs = Math.max(0, graceMs)
  }

  snooze(ms) {
    this.snoozeUntil = this.now() + Math.max(0, ms)
    this.idleSince = null
    this.latched = false
    this.emit(PHASES.SNOOZED, null)
  }

  /**
   * Undo a snooze or the post-fire latch and start watching again right away.
   */
  rearm() {
    this.snoozeUntil = 0
    this.idleSince = null
    this.latched = false
    this.firedAt = null
    if (this.armed) this.emit(PHASES.ARMED_WAIT, null)
  }

  /**
   * Feed one sample. `busy` true while any session runs / plan in flight.
   * @param {boolean} busy
   */
  sample(busy) {
    if (!this.armed) {
      this.emit(PHASES.DISABLED, null)
      return
    }
    if (this.firing !== null) return
    if (this.latched) {
      this.emit(PHASES.FIRED, null)
      return
    }
    const now = this.now()
    if (busy) {
      this.idleSince = null
      this.emit(PHASES.BUSY, null)
      return
    }
    if (now < this.snoozeUntil) {
      this.idleSince = null
      this.emit(PHASES.SNOOZED, this.snoozeUntil - now)
      return
    }
    if (this.idleSince === null) this.idleSince = now
    const idleMs = now - this.idleSince
    const remaining = this.graceMs - idleMs
    if (remaining > 0) {
      this.emit(PHASES.COUNTDOWN, remaining)
      return
    }
    this.emit(PHASES.COUNTDOWN, 0)
    this.emit(PHASES.FIRED, 0)
    const idleSince = this.idleSince
    // onFire is invoked synchronously (an async implementation still gets
    // awaited below); tests assert the fire happened in the same tick.
    const started = (async () => this.onFire({ idleSinceMs: idleSince }))()
    this.firing = Promise.resolve(started)
      .catch(error => {
        this.log(`fire failed: ${error instanceof Error ? error.message : String(error)}`)
      })
      .finally(() => {
        this.firing = null
        this.idleSince = null
        // Latch instead of silently re-arming: a dry run that fires again in
        // five minutes is exactly what the user did not ask for. `rearm()` or
        // a snooze clears the latch.
        this.latched = true
        this.firedAt = this.now()
        this.snoozeUntil = 0
        this.emit(PHASES.FIRED, null)
      })
  }

  emit(phase, remainingMs) {
    if (phase === this.phase && (this.phase !== PHASES.COUNTDOWN && remainingMs === null)) return
    this.phase = phase
    try {
      this.onPhase(phase, remainingMs)
    } catch {
      // observers must never break the watchdog
    }
  }

  status() {
    return {
      armed: this.armed,
      phase: this.phase,
      graceMs: this.graceMs,
      idleSince: this.idleSince,
      snoozeUntil: this.snoozeUntil,
      latched: this.latched,
      firedAt: this.firedAt,
    }
  }
}
