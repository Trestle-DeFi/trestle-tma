// Tests for the Superbridge API response handling.
//
// The live API needs a key that has to be requested from Superbridge, so the
// response shapes are exercised here instead: the rules that decide which
// quote is executable and when a bridge has finished are the part of the
// keeper that decides whether a user's ETH is moved.

import test from "node:test";
import assert from "node:assert/strict";

import {
  NATIVE_TOKEN,
  pickQuote,
  findActivityForTx,
  findActivityForRequest,
  isBridgeComplete,
  deliveredAmount,
  findChainByKey,
  checkChain,
} from "../scripts/lib/superbridge.js";

function quote({ provider = "across", value = "10000000000000000", receive = "9900000000000000" } = {}) {
  return {
    result: {
      initiatingTransaction: { to: "0x2222222222222222222222222222222222222222", data: "0x1234", value },
      receive,
      minReceive: "9800000000000000",
      meta: { provider: { name: provider } },
    },
  };
}

test("a quote without an initiating transaction is not executable", () => {
  const results = [
    { result: { error: "no liquidity", meta: { provider: { name: "across" } } } },
    { result: { error: "route unavailable", meta: { provider: { name: "stargate" } } } },
  ];
  assert.throws(() => pickQuote(results, { fromChain: "base-sepolia", toChain: "unichain-sepolia" }), (error) => {
    assert.match(error.message, /No executable route from base-sepolia to unichain-sepolia/);
    assert.match(error.message, /no liquidity/);
    assert.match(error.message, /route unavailable/);
    return true;
  });
});

test("the first executable quote is used when no provider is pinned", () => {
  const results = [
    { result: { error: "no liquidity" } },
    quote({ provider: "across" }),
    quote({ provider: "stargate" }),
  ];
  const chosen = pickQuote(results);
  assert.equal(chosen.meta.provider.name, "across");
});

test("a pinned provider is used even when it is not the first quote", () => {
  const results = [quote({ provider: "across" }), quote({ provider: "stargate" })];
  const chosen = pickQuote(results, { providerName: "stargate" });
  assert.equal(chosen.meta.provider.name, "stargate");
});

test("a pinned provider that is not available is reported with the alternatives", () => {
  const results = [quote({ provider: "across" }), quote({ provider: "stargate" })];
  assert.throws(() => pickQuote(results, { providerName: "celer" }), (error) => {
    assert.match(error.message, /Provider celer is not available/);
    assert.match(error.message, /across/);
    assert.match(error.message, /stargate/);
    return true;
  });
});

test("an empty route response is an error, not a silent no-op", () => {
  assert.throws(() => pickQuote([]), /No executable route/);
  assert.throws(() => pickQuote(undefined), /No executable route/);
});

test("the native token is the zero address", () => {
  assert.equal(NATIVE_TOKEN, "0x0000000000000000000000000000000000000000");
});

const TX = "0xAABBCCDDEEFF00112233445566778899AABBCCDDEEFF00112233445566778899";

function activity(steps, extra = {}) {
  return {
    steps,
    receiveAmount: "9900000000000000",
    ...extra,
  };
}

test("an activity is found by the hash of one of its confirmations", () => {
  const item = activity([
    { type: "transaction", transactionStatus: "done", confirmation: { transactionHash: TX } },
  ]);
  const found = findActivityForTx([item], TX.toLowerCase());
  assert.equal(found, item);
});

test("the transaction hash is compared case-insensitively", () => {
  const item = activity([
    { type: "transaction", transactionStatus: "done", confirmation: { transactionHash: TX } },
  ]);
  assert.equal(findActivityForTx({ results: [item] }, TX.toLowerCase()), item);
  assert.equal(findActivityForTx({ activities: [item] }, TX.toLowerCase()), item);
});

test("an activity for a different transaction is not found", () => {
  const item = activity([
    { type: "transaction", transactionStatus: "done", confirmation: { transactionHash: TX } },
  ]);
  assert.equal(findActivityForTx([item], "0xdead"), undefined);
  assert.equal(findActivityForTx([], TX), undefined);
});

test("a bridge is complete only when every step is done", () => {
  const done = activity([
    { type: "transaction", transactionStatus: "done" },
    { type: "wait", waitStatus: "done" },
  ]);
  assert.equal(isBridgeComplete(done), true);

  const auto = activity([{ type: "transaction", transactionStatus: "auto" }]);
  assert.equal(isBridgeComplete(auto), true);

  const running = activity([
    { type: "transaction", transactionStatus: "done" },
    { type: "wait", waitStatus: "pending" },
  ]);
  assert.equal(isBridgeComplete(running), false);
});

test("an unknown step type is not treated as finished", () => {
  const unknown = activity([{ type: "relay", status: "done" }]);
  assert.equal(isBridgeComplete(unknown), false);
});

test("an empty activity is never complete", () => {
  assert.equal(isBridgeComplete({ steps: [] }), false);
  assert.equal(isBridgeComplete(undefined), false);
});

test("the delivered amount is read as a BigInt", () => {
  assert.equal(deliveredAmount(activity([])), 9900000000000000n);
  assert.equal(deliveredAmount({ receiveAmount: "1" }), 1n);
  assert.equal(deliveredAmount({}), 0n);
  assert.equal(deliveredAmount(undefined), 0n);
});

test("a delivered amount that is not a number is zero, not a crash", () => {
  assert.equal(deliveredAmount({ receiveAmount: "not-a-number" }), 0n);
});

// ── the chains the keeper is allowed to quote ────────────────────────────
//
// Superbridge documents that some testnets and mainnets share a chain id —
// Unichain mainnet and Unichain Sepolia are both 1301 — so a chain key has
// to be resolved and checked before a quote is used. A key that resolves to
// the wrong network would move the user's ETH to a chain where their
// contracts are not deployed.

const CHAINS = [
  {
    id: "84532",
    keys: ["base-sepolia", "base-sep"],
    uid: "11111111-1111-1111-1111-111111111111",
    type: "testnet",
    name: "Base Sepolia",
  },
  {
    id: "1301",
    keys: ["unichain-sepolia"],
    uid: "22222222-2222-2222-2222-222222222222",
    type: "testnet",
    name: "Unichain Sepolia",
  },
  {
    id: "1301",
    keys: ["unichain"],
    uid: "33333333-3333-3333-3333-333333333333",
    type: "mainnet",
    name: "Unichain",
  },
];

test("a chain key resolves to its chain", () => {
  assert.equal(findChainByKey(CHAINS, "base-sepolia").name, "Base Sepolia");
  assert.equal(findChainByKey(CHAINS, "unichain-sepolia").name, "Unichain Sepolia");
  assert.equal(findChainByKey(CHAINS, "unichain").name, "Unichain");
});

test("a chain key is matched regardless of case", () => {
  assert.equal(findChainByKey(CHAINS, "Base-Sepolia").name, "Base Sepolia");
});

test("an unknown chain key resolves to nothing", () => {
  assert.equal(findChainByKey(CHAINS, "not-a-chain"), undefined);
  assert.equal(findChainByKey(CHAINS, ""), undefined);
  assert.equal(findChainByKey(undefined, "base-sepolia"), undefined);
});

test("a chain key that matches two chains is refused, not guessed", () => {
  const ambiguous = [
    { id: "1", keys: ["eth"], uid: "a", type: "mainnet", name: "Ethereum" },
    { id: "2", keys: ["eth"], uid: "b", type: "testnet", name: "Ethereum Testnet" },
  ];
  assert.throws(() => findChainByKey(ambiguous, "eth"), /matches 2 chains/);
});

test("the resolved chain has to be the expected one", () => {
  const chain = findChainByKey(CHAINS, "unichain-sepolia");
  assert.equal(checkChain(chain, { key: "unichain-sepolia", expectedId: "1301" }).name, "Unichain Sepolia");
  // Unichain mainnet is also 1301 — the type is what tells them apart.
  assert.throws(
    () => checkChain(findChainByKey(CHAINS, "unichain"), { key: "unichain", expectedId: "1301", expectedType: "testnet" }),
    /is a mainnet/,
  );
});

test("a chain with the wrong id is refused", () => {
  assert.throws(
    () => checkChain(findChainByKey(CHAINS, "base-sepolia"), { key: "base-sepolia", expectedId: "8453" }),
    /chain 8453 was expected/,
  );
});

test("an unknown chain key is refused before anything is quoted", () => {
  assert.throws(
    () => checkChain(undefined, { key: "not-a-chain", expectedId: "84532" }),
    /does not know a chain/,
  );
});

// ── recovering a bridge whose transaction hash was never recorded ─────────
//
// The keeper writes its intent down before it sends the bridge transaction,
// so a crash leaves a marker without a hash rather than no marker at all.
// The bridge is then found by the amount and the recipient it was sent to.

const SETTLER = "0x2222222222222222222222222222222222222222";

test("a bridge is recovered by its recipient and amount", () => {
  const list = [
    { to: SETTLER, amount: "1", receiveAmount: "1" },
    { to: SETTLER, amount: "10000000000000000", receiveAmount: "9900000000000000" },
  ];
  const found = findActivityForRequest(list, {
    recipient: SETTLER,
    amount: "10000000000000000",
  });
  assert.equal(found.receiveAmount, "9900000000000000");
});

test("a bridge for another amount is not recovered", () => {
  const list = [{ to: SETTLER, amount: "1", receiveAmount: "1" }];
  assert.equal(
    findActivityForRequest(list, { recipient: SETTLER, amount: "10000000000000000" }),
    undefined,
  );
});

test("a bridge to another recipient is not recovered", () => {
  const list = [{ to: "0x3333333333333333333333333333333333333333", amount: "1" }];
  assert.equal(findActivityForRequest(list, { recipient: SETTLER, amount: "1" }), undefined);
});

test("the most recent matching bridge is the one recovered", () => {
  const list = [
    { to: SETTLER, amount: "10000000000000000", receiveAmount: "1" },
    { to: SETTLER, amount: "10000000000000000", receiveAmount: "2" },
  ];
  assert.equal(findActivityForRequest(list, { recipient: SETTLER, amount: "10000000000000000" }).receiveAmount, "2");
});
