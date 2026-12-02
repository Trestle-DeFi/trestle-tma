// Tests for the guard state the worker hands to the plugin UI.
//
// The UI has to answer one question: "why did nothing happen?" The answer is
// in the guard's subscription state on Lasna — not in the events. The guard
// emits `CooldownEnforced` and `DailyLimitReached` and then reverts, which
// rolls the logs back with the state, so there is no on-chain record of a
// skipped top-up to read instead.
//
// The per-user `cooldown` is the field that makes the answer useful: without
// it the UI can say "a cooldown is active" but not "for another 42 seconds".
//
// Run with: node --test test/reactiveWorker.test.js

import { test } from "node:test";
import assert from "node:assert/strict";

import { onChainState } from "../src/plugins/setForget/reactiveWorker.js";

const CHAIN_STATE = {
  subAccount: "0x9280b24542a52cEE54a78dB65A497D8BeC4BAB94",
  isActive: true,
  createdAt: 1795706379,
  lastEventHash: "0x" + "ab".repeat(32),
  lastCooldownAt: 1796206419,
  cooldown: 300,
  maxDailyRefills: 10,
  dailyRefillCount: 3,
  lastRefillDay: 20789,
  legacy: false,
};

test("the on-chain state carries the per-user cooldown", () => {
  const state = onChainState(CHAIN_STATE);
  assert.equal(state.cooldown, 300);
});

test("the on-chain state carries every field the guard-rail view needs", () => {
  const state = onChainState(CHAIN_STATE);
  assert.deepEqual(Object.keys(state).sort(), [
    "cooldown",
    "createdAt",
    "dailyRefillCount",
    "isActive",
    "lastCooldownAt",
    "lastEventHash",
    "lastRefillDay",
    "maxDailyRefills",
  ]);
  assert.equal(state.isActive, true);
  assert.equal(state.maxDailyRefills, 10);
  assert.equal(state.dailyRefillCount, 3);
  assert.equal(state.lastRefillDay, 20789);
  assert.equal(state.lastCooldownAt, 1796206419);
  assert.equal(state.lastEventHash, CHAIN_STATE.lastEventHash);
});

test("the on-chain state does not leak the whole subscription struct", () => {
  // `subAccount` and `legacy` are not part of the payload the UI consumes.
  const state = onChainState(CHAIN_STATE);
  assert.equal("subAccount" in state, false);
  assert.equal("legacy" in state, false);
});
