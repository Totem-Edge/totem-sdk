/**
 * PandaPools fork: a real auto-lock timer and a keep-alive for the background worker.
 *
 * Upstream only compared the unlock time with the timeout when the worker restarted, by which
 * time the unlocked key (held in memory only) was already gone. So the setting neither locked a
 * running wallet nor kept one unlocked. This controller does both:
 *
 *  - while the wallet is unlocked it calls a cheap extension API every 20 seconds, which stops
 *    Chrome from ending the idle worker (and with it the unlocked session);
 *  - it locks the wallet when the chosen time has passed since the last use of the wallet.
 *
 * "Use" means: unlocking, a click or key press in a wallet window, or answering an approval
 * window. Requests from web pages never count, so a page cannot hold the wallet open.
 *
 * Nothing here stores a key. The key stays in memory only; closing Chrome, reloading the
 * extension or a worker restart still locks the wallet.
 */

export const AUTO_LOCK_MAX_MINUTES = 129600; // 90 days
export const AUTO_LOCK_DEFAULT_MINUTES = 30;
export const AUTO_LOCK_ALARM = 'totem-auto-lock';
export const KEEPALIVE_INTERVAL_MS = 20_000;
/** Activity is written to storage at most this often. */
export const ACTIVITY_WRITE_GAP_MS = 10_000;

/** The lock time in minutes, or null when auto-lock is switched off (never locks by time). */
export function effectiveLockMinutes(enabled: unknown, rawMinutes: unknown): number | null {
  if (enabled === false) return null;
  const n = typeof rawMinutes === 'number' ? rawMinutes : Number(rawMinutes);
  if (!Number.isFinite(n) || n <= 0 || n > AUTO_LOCK_MAX_MINUTES) return AUTO_LOCK_DEFAULT_MINUTES;
  return n;
}

export function formatLockMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) return `${minutes / 60} hr`;
  if (minutes === 43200) return '1 month';
  if (minutes === 129600) return '3 months';
  if (minutes % 10080 === 0) return minutes === 10080 ? '1 week' : `${minutes / 10080} weeks`;
  return minutes === 1440 ? '1 day' : `${minutes / 1440} days`;
}

export function shortLockLabel(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${minutes / 60}h`;
  if (minutes === 43200) return '1mo';
  if (minutes === 129600) return '3mo';
  if (minutes % 10080 === 0) return `${minutes / 10080}w`;
  return `${minutes / 1440}d`;
}

/**
 * How the popup's lock screen reads an answer to `wallet:getState`. Only an explicit
 * `locked: false` shows the wallet; an error, a missing field or anything else counts as locked.
 */
export function gateStateFromResponse(response: any): 'locked' | 'unlocked' {
  return response?.ok !== false && response?.result?.locked === false ? 'unlocked' : 'locked';
}

export interface AutoLockDeps {
  now(): number;
  isLocked(): boolean;
  lock(): void;
  /** { enabled, minutes } exactly as stored; either may be missing. */
  readSettings(): Promise<{ enabled?: unknown; minutes?: unknown }>;
  writeLastActivity(at: number): Promise<void>;
  setAlarm(name: string, when: number): void;
  clearAlarm(name: string): void;
  /** Any cheap extension API call; it resets Chrome's idle timer for the worker. */
  ping(): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export class AutoLockController {
  private running = false;
  private timer: unknown = null;
  private lastActivity = 0;
  private lastWrite = 0;
  /** null = never locks by time. */
  private minutes: number | null = AUTO_LOCK_DEFAULT_MINUTES;

  constructor(private readonly deps: AutoLockDeps) {}

  /** When the wallet will lock, or null if it is locked already or never locks by time. */
  dueAt(): number | null {
    if (!this.running || this.minutes === null) return null;
    return this.lastActivity + this.minutes * 60_000;
  }

  isRunning(): boolean {
    return this.running;
  }

  /**
   * Bring the controller in line with the wallet. Call after anything that may have unlocked or
   * locked it. Cheap when nothing changed.
   */
  async sync(): Promise<void> {
    const locked = this.deps.isLocked();
    if (!locked && !this.running) {
      this.running = true;
      this.lastActivity = this.deps.now();
      this.lastWrite = this.lastActivity;
      // Start the keep-alive before the first await, so the worker cannot go idle meanwhile.
      this.timer = this.deps.setInterval(() => this.tick(), KEEPALIVE_INTERVAL_MS);
      this.deps.ping();
      await this.deps.writeLastActivity(this.lastActivity).catch(() => undefined);
      await this.reloadSettings();
    } else if (locked && this.running) {
      this.stop();
    }
  }

  /** Record a use of the wallet by its owner. Does nothing while locked. */
  touch(): void {
    if (!this.running || this.deps.isLocked()) return;
    if (this.checkNow()) return; // already past the time: lock, do not extend
    const now = this.deps.now();
    this.lastActivity = now;
    this.schedule();
    if (now - this.lastWrite >= ACTIVITY_WRITE_GAP_MS) {
      this.lastWrite = now;
      void this.deps.writeLastActivity(now).catch(() => undefined);
    }
  }

  /** Lock now if the time has passed. Returns true when the wallet is locked afterwards. */
  check(): boolean {
    if (this.deps.isLocked()) {
      if (this.running) this.stop();
      return true;
    }
    if (!this.running) {
      // Unlocked by a route that did not report it (a port, a start-up path): start now.
      void this.sync().catch(() => undefined);
      return false;
    }
    return this.checkNow();
  }

  /** Read the settings again (after the owner changes them) and re-plan the lock time. */
  async reloadSettings(): Promise<void> {
    try {
      const s = await this.deps.readSettings();
      this.minutes = effectiveLockMinutes(s.enabled, s.minutes);
    } catch {
      this.minutes = AUTO_LOCK_DEFAULT_MINUTES; // unreadable settings never mean "never lock"
    }
    if (!this.running) return;
    if (!this.checkNow()) this.schedule();
  }

  private checkNow(): boolean {
    const due = this.dueAt();
    if (due !== null && this.deps.now() >= due) {
      this.deps.lock();
      this.stop();
      return true;
    }
    return false;
  }

  private tick(): void {
    if (this.check()) return;
    this.deps.ping();
  }

  private schedule(): void {
    const due = this.dueAt();
    if (due === null) this.deps.clearAlarm(AUTO_LOCK_ALARM);
    else this.deps.setAlarm(AUTO_LOCK_ALARM, due);
  }

  private stop(): void {
    this.running = false;
    if (this.timer !== null) this.deps.clearInterval(this.timer);
    this.timer = null;
    this.deps.clearAlarm(AUTO_LOCK_ALARM);
  }
}
