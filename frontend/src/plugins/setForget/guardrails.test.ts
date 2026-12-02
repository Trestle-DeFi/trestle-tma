import { describe, it, expect } from 'vitest';
import {
  guardRail,
  GuardState,
  GUARD_DEFAULT_COOLDOWN,
  ZERO_HASH,
} from './guardrails';

// A fixed "now" so the day arithmetic is deterministic.
// 2024-01-01T12:00:00Z -> day 19723, and the day rolls over at 86400.
const NOW = 1704110400;
const DAY = Math.floor(NOW / 86400);
const MIDNIGHT = DAY * 86400;

const state = (overrides: Partial<GuardState> = {}): GuardState => ({
  isActive: true,
  cooldown: 300,
  maxDailyRefills: 10,
  dailyRefillCount: 1,
  lastRefillDay: DAY,
  lastCooldownAt: NOW - 1000,
  lastEventHash: '0x' + 'ab'.repeat(32),
  ...overrides,
});

describe('guardRail — off', () => {
  it('reports an inactive subscription, and says why', () => {
    const rail = guardRail(state({ isActive: false }), NOW);

    expect(rail.kind).toBe('off');
    expect(rail.reason).toBe('Subscription not active');
    expect(rail.label).toMatch(/switched off/i);
  });

  it('checks the active flag before the daily limit', () => {
    // An inactive subscription with the cap already reached is still "off" —
    // the guard reverts on the inactive flag first.
    const rail = guardRail(
      state({ isActive: false, dailyRefillCount: 10, maxDailyRefills: 10 }),
      NOW,
    );

    expect(rail.kind).toBe('off');
  });
});

describe('guardRail — daily limit', () => {
  it('reports the limit once the cap is reached', () => {
    const rail = guardRail(state({ dailyRefillCount: 10, maxDailyRefills: 10 }), NOW);

    expect(rail.kind).toBe('daily-limit');
    expect(rail.reason).toBe('Daily refill limit reached');
    expect(rail.label).toContain('10 of 10');
  });

  it('does not report the limit while there is room left', () => {
    const rail = guardRail(state({ dailyRefillCount: 9, maxDailyRefills: 10 }), NOW);

    expect(rail.kind).not.toBe('daily-limit');
  });

  it('rolls the counter over when the day has changed', () => {
    // The counter says 10, but those refills belong to yesterday. The guard
    // resets the count inside react(), so today is still 0.
    const rail = guardRail(
      state({ dailyRefillCount: 10, maxDailyRefills: 10, lastRefillDay: DAY - 1 }),
      NOW,
    );

    expect(rail.kind).not.toBe('daily-limit');
  });

  it('still reports the limit on the same day', () => {
    const rail = guardRail(
      state({ dailyRefillCount: 10, maxDailyRefills: 10, lastRefillDay: DAY }),
      NOW,
    );

    expect(rail.kind).toBe('daily-limit');
  });

  it('resets at the next 00:00 UTC', () => {
    const rail = guardRail(state({ dailyRefillCount: 10, maxDailyRefills: 10 }), NOW);

    expect(rail.kind).toBe('daily-limit');
    if (rail.kind !== 'daily-limit') return;
    expect(rail.resetsAt).toBe(MIDNIGHT + 86400);
    expect(rail.resetsAt % 86400).toBe(0);
    expect(rail.used).toBe(10);
    expect(rail.limit).toBe(10);
  });

  it('treats a cap of zero as reached, exactly like the guard', () => {
    // `dailyRefillCount >= maxDailyRefills` is 0 >= 0 on the chain.
    const rail = guardRail(
      state({ dailyRefillCount: 0, maxDailyRefills: 0, lastRefillDay: DAY - 1 }),
      NOW,
    );

    expect(rail.kind).toBe('daily-limit');
  });
});

describe('guardRail — cooldown', () => {
  it('reports the remaining cooldown', () => {
    const rail = guardRail(state({ lastCooldownAt: NOW - 100, cooldown: 300 }), NOW);

    expect(rail.kind).toBe('cooldown');
    expect(rail.reason).toBe('Cooldown period active');
    if (rail.kind !== 'cooldown') return;
    expect(rail.retryAfterSeconds).toBe(200);
    expect(rail.label).toContain('200s');
  });

  it('is not in cooldown on the first second after the window', () => {
    const rail = guardRail(state({ lastCooldownAt: NOW - 300, cooldown: 300 }), NOW);

    expect(rail.kind).not.toBe('cooldown');
  });

  it('is still in cooldown one second before the window closes', () => {
    const rail = guardRail(state({ lastCooldownAt: NOW - 299, cooldown: 300 }), NOW);

    expect(rail.kind).toBe('cooldown');
    if (rail.kind !== 'cooldown') return;
    expect(rail.retryAfterSeconds).toBe(1);
  });

  it('never reports a negative retry', () => {
    const rail = guardRail(state({ lastCooldownAt: NOW - 300, cooldown: 300 }), NOW);

    expect(rail.kind).not.toBe('cooldown');
  });

  it('falls back to the guard default when the stored cooldown is 0', () => {
    // The guard uses COOLDOWN_PERIOD (300) when the stored cooldown is 0.
    const rail = guardRail(state({ lastCooldownAt: NOW - 100, cooldown: 0 }), NOW);

    expect(rail.kind).toBe('cooldown');
    if (rail.kind !== 'cooldown') return;
    expect(rail.retryAfterSeconds).toBe(GUARD_DEFAULT_COOLDOWN - 100);
  });

  it('is not in cooldown when the guard has never fired', () => {
    const rail = guardRail(
      state({ lastCooldownAt: 0, lastEventHash: ZERO_HASH, dailyRefillCount: 0 }),
      NOW,
    );

    expect(rail.kind).toBe('waiting');
  });
});

describe('guardRail — waiting and ready', () => {
  it('waits when the guard has never fired', () => {
    const rail = guardRail(
      state({ lastEventHash: ZERO_HASH, lastCooldownAt: 0, dailyRefillCount: 0 }),
      NOW,
    );

    expect(rail.kind).toBe('waiting');
    expect(rail.label).toMatch(/first low-balance event/i);
  });

  it('is ready when everything is in order', () => {
    const rail = guardRail(state(), NOW);

    expect(rail.kind).toBe('ready');
    expect(rail.label).toMatch(/ready/i);
  });

  it('treats a missing event hash as never fired', () => {
    const rail = guardRail(
      state({ lastEventHash: '', lastCooldownAt: 0, dailyRefillCount: 0 }),
      NOW,
    );

    expect(rail.kind).toBe('waiting');
  });
});

describe('guardRail — the order the guard applies its rules', () => {
  it('reports the daily limit even when the cooldown is also active', () => {
    // The guard checks the cap before the cooldown, so the UI must too.
    const rail = guardRail(
      state({ dailyRefillCount: 10, maxDailyRefills: 10, lastCooldownAt: NOW }),
      NOW,
    );

    expect(rail.kind).toBe('daily-limit');
  });

  it('reports the cooldown even when the account has never topped up', () => {
    // A cooldown can only exist if the guard fired once, so the event hash is
    // set — but if it is not, the cooldown still wins over "waiting".
    const rail = guardRail(
      state({ lastEventHash: ZERO_HASH, lastCooldownAt: NOW, dailyRefillCount: 1 }),
      NOW,
    );

    expect(rail.kind).toBe('cooldown');
  });
});
