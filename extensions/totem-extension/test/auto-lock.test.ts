import {
  AutoLockController, effectiveLockMinutes, formatLockMinutes, shortLockLabel,
  AUTO_LOCK_ALARM, KEEPALIVE_INTERVAL_MS, type AutoLockDeps,
} from '../src/core/autoLock';

const MIN = 60_000;

function rig(settings: { enabled?: unknown; minutes?: unknown } = {}) {
  const s = {
    now: 1_000_000, locked: true, locks: 0, pings: 0,
    alarm: null as number | null, tickFn: null as null | (() => void), intervals: 0, cleared: 0,
    writes: [] as number[], settings, failSettings: false,
  };
  const deps: AutoLockDeps = {
    now: () => s.now,
    isLocked: () => s.locked,
    lock: () => { s.locks++; s.locked = true; },
    readSettings: async () => { if (s.failSettings) throw new Error('storage'); return s.settings; },
    writeLastActivity: async (at) => { s.writes.push(at); },
    setAlarm: (name, when) => { expect(name).toBe(AUTO_LOCK_ALARM); s.alarm = when; },
    clearAlarm: () => { s.alarm = null; },
    ping: () => { s.pings++; },
    setInterval: (fn, ms) => { expect(ms).toBe(KEEPALIVE_INTERVAL_MS); s.tickFn = fn; s.intervals++; return 1; },
    clearInterval: () => { s.tickFn = null; s.cleared++; },
  };
  return { s, c: new AutoLockController(deps) };
}

describe('effectiveLockMinutes', () => {
  test('off means never', () => expect(effectiveLockMinutes(false, 5)).toBeNull());
  test('missing values give the 30 minute default', () => {
    expect(effectiveLockMinutes(undefined, undefined)).toBe(30);
    expect(effectiveLockMinutes(true, 'abc')).toBe(30);
    expect(effectiveLockMinutes(true, 0)).toBe(30);
    expect(effectiveLockMinutes(true, -5)).toBe(30);
  });
  test('long periods are kept, up to 90 days', () => {
    expect(effectiveLockMinutes(true, 1440)).toBe(1440);
    expect(effectiveLockMinutes(true, 129600)).toBe(129600);
    expect(effectiveLockMinutes(true, 129601)).toBe(30);
    expect(effectiveLockMinutes(true, Infinity)).toBe(30);
  });
  test('only the exact value false switches it off', () => {
    expect(effectiveLockMinutes(0, 5)).toBe(5);
    expect(effectiveLockMinutes('false', 5)).toBe(5);
    expect(effectiveLockMinutes(null, 5)).toBe(5);
  });
});

describe('labels', () => {
  test('long form', () => {
    expect([1, 60, 1440, 10080, 43200, 129600].map(formatLockMinutes))
      .toEqual(['1 min', '1 hr', '1 day', '1 week', '1 month', '3 months']);
  });
  test('short form', () => {
    expect([1, 60, 1440, 10080, 43200, 129600].map(shortLockLabel))
      .toEqual(['1m', '1h', '1d', '1w', '1mo', '3mo']);
  });
});

describe('AutoLockController', () => {
  test('does nothing while the wallet is locked', async () => {
    const { s, c } = rig();
    await c.sync();
    c.touch();
    expect(c.isRunning()).toBe(false);
    expect(s.intervals).toBe(0);
    expect(s.pings).toBe(0);
    expect(s.alarm).toBeNull();
    expect(c.check()).toBe(true);
    expect(s.locks).toBe(0);
  });

  test('on unlock it starts the keep-alive and plans the lock', async () => {
    const { s, c } = rig({ minutes: 15 });
    s.locked = false;
    await c.sync();
    expect(c.isRunning()).toBe(true);
    expect(s.intervals).toBe(1);
    expect(s.pings).toBe(1);
    expect(s.alarm).toBe(1_000_000 + 15 * MIN);
    expect(s.writes).toEqual([1_000_000]);
    await c.sync(); // a second sync changes nothing
    expect(s.intervals).toBe(1);
  });

  test('each tick pings until the time is up, then locks and stops', async () => {
    const { s, c } = rig({ minutes: 1 });
    s.locked = false;
    await c.sync();
    s.now += 20_000; s.tickFn!();
    s.now += 20_000; s.tickFn!();
    expect(s.pings).toBe(3);
    expect(s.locks).toBe(0);
    s.now += 20_000;
    const tick = s.tickFn!;
    tick();
    expect(s.locks).toBe(1);
    expect(s.pings).toBe(3); // no ping once locked
    expect(c.isRunning()).toBe(false);
    expect(s.cleared).toBe(1);
    expect(s.alarm).toBeNull();
  });

  test('a use of the wallet moves the lock time forward', async () => {
    const { s, c } = rig({ minutes: 5 });
    s.locked = false;
    await c.sync();
    s.now += 4 * MIN;
    c.touch();
    expect(s.alarm).toBe(s.now + 5 * MIN);
    s.now += 4 * MIN;
    expect(c.check()).toBe(false);
    s.now += MIN;
    expect(c.check()).toBe(true);
    expect(s.locks).toBe(1);
  });

  test('a use that arrives after the time is up locks instead of extending', async () => {
    const { s, c } = rig({ minutes: 5 });
    s.locked = false;
    await c.sync();
    s.now += 5 * MIN;
    c.touch();
    expect(s.locks).toBe(1);
    expect(c.isRunning()).toBe(false);
  });

  test('activity is written to storage at most every 10 seconds', async () => {
    const { s, c } = rig({ minutes: 5 });
    s.locked = false;
    await c.sync();
    s.now += 1000; c.touch();
    s.now += 1000; c.touch();
    expect(s.writes.length).toBe(1);
    s.now += 10_000; c.touch();
    expect(s.writes.length).toBe(2);
  });

  test('switched off: stays unlocked and keeps the worker alive, with no alarm', async () => {
    const { s, c } = rig({ enabled: false, minutes: 1 });
    s.locked = false;
    await c.sync();
    expect(s.alarm).toBeNull();
    expect(c.dueAt()).toBeNull();
    s.now += 400 * 24 * 60 * MIN;
    s.tickFn!();
    expect(s.locks).toBe(0);
    expect(s.pings).toBe(2);
  });

  test('three months is honoured', async () => {
    const { s, c } = rig({ minutes: 129600 });
    s.locked = false;
    await c.sync();
    s.now += 129600 * MIN - 1;
    expect(c.check()).toBe(false);
    s.now += 1;
    expect(c.check()).toBe(true);
  });

  test('a shorter time chosen later applies at once', async () => {
    const { s, c } = rig({ minutes: 60 });
    s.locked = false;
    await c.sync();
    s.now += 10 * MIN;
    s.settings = { minutes: 5 };
    await c.reloadSettings();
    expect(s.locks).toBe(1);
  });

  test('a longer time chosen later moves the alarm', async () => {
    const { s, c } = rig({ minutes: 5 });
    s.locked = false;
    await c.sync();
    s.settings = { minutes: 1440 };
    await c.reloadSettings();
    expect(s.alarm).toBe(1_000_000 + 1440 * MIN);
    expect(s.locks).toBe(0);
  });

  test('settings that cannot be read fall back to 30 minutes, never to "never"', async () => {
    const { s, c } = rig({ enabled: false });
    s.failSettings = true;
    s.locked = false;
    await c.sync();
    expect(s.alarm).toBe(1_000_000 + 30 * MIN);
  });

  test('a lock from elsewhere stops the keep-alive', async () => {
    const { s, c } = rig({ minutes: 30 });
    s.locked = false;
    await c.sync();
    s.locked = true; // the owner pressed Lock
    await c.sync();
    expect(c.isRunning()).toBe(false);
    expect(s.cleared).toBe(1);
    expect(s.alarm).toBeNull();
    expect(s.locks).toBe(0);
  });

  test('a tick after a lock from elsewhere stops without pinging', async () => {
    const { s, c } = rig({ minutes: 30 });
    s.locked = false;
    await c.sync();
    const tick = s.tickFn!;
    s.locked = true;
    tick();
    expect(s.pings).toBe(1);
    expect(c.isRunning()).toBe(false);
  });

  test('unlocking again starts a fresh period', async () => {
    const { s, c } = rig({ minutes: 5 });
    s.locked = false;
    await c.sync();
    s.now += 5 * MIN;
    expect(c.check()).toBe(true);
    s.now += 60 * MIN;
    s.locked = false;
    await c.sync();
    expect(c.check()).toBe(false);
    expect(s.alarm).toBe(s.now + 5 * MIN);
    expect(s.intervals).toBe(2);
  });
});

describe('AutoLockController: unlock that was not reported', () => {
  test('check() starts the timer when it finds the wallet unlocked', async () => {
    const { s, c } = rig({ minutes: 5 });
    s.locked = false; // unlocked through a route that never called sync()
    expect(c.check()).toBe(false);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(c.isRunning()).toBe(true);
    expect(s.intervals).toBe(1);
    expect(s.alarm).toBe(1_000_000 + 5 * MIN);
    s.now += 5 * MIN;
    expect(c.check()).toBe(true);
    expect(s.locks).toBe(1);
  });

  test('a lock that lands while sync() is still reading settings leaves nothing running', async () => {
    const { s, c } = rig({ minutes: 5 });
    s.locked = false;
    const p = c.sync();
    s.locked = true;
    await c.sync();
    await p;
    expect(c.isRunning()).toBe(false);
    expect(s.alarm).toBeNull();
    expect(s.tickFn).toBeNull();
  });
});

describe('lock screen: reading the wallet state', () => {
  const { gateStateFromResponse } = require('../src/core/autoLock');
  test('only an explicit locked:false shows the wallet', () => {
    expect(gateStateFromResponse({ ok: true, result: { locked: false } })).toBe('unlocked');
    expect(gateStateFromResponse({ result: { locked: false } })).toBe('unlocked');
  });
  test('everything else is locked', () => {
    for (const r of [undefined, null, {}, { ok: true }, { ok: true, result: {} }, { ok: true, result: { locked: true } },
      { ok: true, result: { locked: 0 } }, { ok: true, result: { locked: 'false' } }, { ok: false, error: 'x' },
      { ok: false, result: { locked: false } }]) {
      expect(gateStateFromResponse(r)).toBe('locked');
    }
  });
});
