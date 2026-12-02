// The guard-rail view: why the automation will or will not top you up.
//
// The guard (`contracts/src/TrestleReactiveGuard.sol`) emits
// `CooldownEnforced` and `DailyLimitReached` and then REVERTS, which rolls
// the logs back with the state. There is therefore no on-chain record of a
// skipped top-up to read instead — the answer has to be derived from the
// subscription state, which is live, always readable, and the actual source
// of truth.
//
// This module is deliberately pure: the decision is a function of the state
// and the clock, so it can be tested against the contract's own rules. The
// rules below are applied in the same order, and with the same arithmetic,
// as the guard applies them inside `react()`:
//
//   1. the subscription must be active;
//   2. the daily counter rolls over at `block.timestamp / 86400` (00:00 UTC);
//   3. the daily cap is `dailyRefillCount >= maxDailyRefills`;
//   4. the cooldown is `lastCooldownAt != 0 && now < lastCooldownAt + cooldown`;
//   5. otherwise the next low-balance event tops the account up.
//
// The `reason` on each state is the guard's own revert string, so the UI
// says the same thing the contract would.

/** The guard's `COOLDOWN_PERIOD`, used when a subscription stores a cooldown of 0. */
export const GUARD_DEFAULT_COOLDOWN = 300;

/** The zero hash — `lastEventHash` before the guard has ever fired. */
export const ZERO_HASH = '0x' + '0'.repeat(64);

/** The live subscription state on the guard, as the worker reports it. */
export interface GuardState {
  isActive: boolean;
  /** The per-user cooldown in seconds. 0 means the guard's 300 s default. */
  cooldown: number;
  maxDailyRefills: number;
  dailyRefillCount: number;
  /** The day (`timestamp / 86400`) the refills in `dailyRefillCount` belong to. */
  lastRefillDay: number;
  lastCooldownAt: number;
  lastEventHash: string;
}

export type GuardRail =
  | {
      kind: 'off';
      label: string;
      reason: string;
    }
  | {
      kind: 'daily-limit';
      label: string;
      reason: string;
      /** The day the counter belongs to now. */
      used: number;
      limit: number;
      /** The unix timestamp of the next 00:00 UTC. */
      resetsAt: number;
    }
  | {
      kind: 'cooldown';
      label: string;
      reason: string;
      retryAfterSeconds: number;
    }
  | {
      kind: 'waiting';
      label: string;
      /** The guard does not revert here — there is nothing to wait out. */
      reason?: undefined;
    }
  | {
      kind: 'ready';
      label: string;
      reason?: undefined;
    };

/**
 * Decide what the guard would do with the next low-balance event.
 *
 * @param state the guard's live subscription state
 * @param now   the current unix timestamp in seconds
 */
export function guardRail(state: GuardState, now: number): GuardRail {
  const {
    isActive,
    cooldown,
    maxDailyRefills,
    dailyRefillCount,
    lastRefillDay,
    lastCooldownAt,
    lastEventHash,
  } = state;

  // 1. The guard reverts "Subscription not active" before anything else.
  if (!isActive) {
    return {
      kind: 'off',
      reason: 'Subscription not active',
      label: 'Automation is switched off for this account.',
    };
  }

  // 2. + 3. The daily counter belongs to the day it was last used. The guard
  // rolls it over inside react(), so a stale day means nothing was used
  // today — the same arithmetic the guard applies.
  const currentDay = Math.floor(now / 86400);
  const usedToday = lastRefillDay < currentDay ? 0 : dailyRefillCount;
  if (usedToday >= maxDailyRefills) {
    return {
      kind: 'daily-limit',
      reason: 'Daily refill limit reached',
      used: usedToday,
      limit: maxDailyRefills,
      resetsAt: (currentDay + 1) * 86400,
      label: `Daily top-up limit reached (${usedToday} of ${maxDailyRefills}). Resets at 00:00 UTC.`,
    };
  }

  // 4. The cooldown. The guard falls back to COOLDOWN_PERIOD when the stored
  // cooldown is 0, so the UI has to do the same.
  const effectiveCooldown = cooldown > 0 ? cooldown : GUARD_DEFAULT_COOLDOWN;
  if (lastCooldownAt !== 0 && now < lastCooldownAt + effectiveCooldown) {
    const retryAfterSeconds = Math.max(0, lastCooldownAt + effectiveCooldown - now);
    return {
      kind: 'cooldown',
      reason: 'Cooldown period active',
      retryAfterSeconds,
      label: `Cooldown — the next top-up is available in ${retryAfterSeconds}s.`,
    };
  }

  // 5. Never fired: there is nothing to wait out, the account is just waiting
  // for its first low-balance event.
  if (!lastEventHash || lastEventHash === ZERO_HASH) {
    return {
      kind: 'waiting',
      label: 'Waiting for the first low-balance event.',
    };
  }

  return {
    kind: 'ready',
    label: 'Ready — the next low-balance event tops you up.',
  };
}
