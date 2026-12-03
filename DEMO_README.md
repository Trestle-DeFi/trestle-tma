# Set & Forget — a self-funding cross-chain auto-topup

**Reactive Omni Buildathon · Track: Set It and Forget It**
Repository: https://github.com/Trestle-DeFi/trestle-tma
Full write-up: [`SUBMISSION.md`](SUBMISSION.md) · Contracts and wiring: [`CONTRACTS_README.md`](CONTRACTS_README.md)

A sub-account that runs out of ETH tops itself up — without a bot watching it,
without a cron job, and without the protocol putting up the money. The user
leaves a reserve in a vault, sets a threshold and a target once, and a
**reactive contract on Reactive Lasna** does the rest: it watches the balance
on Unichain Sepolia, and when the balance falls below the threshold it fires a
cross-chain callback that pays the top-up out of the user's own reserve.

> The reactive contract is not a trigger bolted onto a normal backend. It *is*
> the mechanism: the top-up is released by a callback that the Reactive
> Network delivers because of an event the contract itself subscribes to.

This file is the entry point for the demo. It carries the pitch, the deployed
addresses and the proof that the loop actually ran on the live deployment.
[`SUBMISSION.md`](SUBMISSION.md) carries the transaction-by-transaction
breakdown of three runs, the reproduction commands, the trust model and the
known limitations.

---

## 1. How it works

```
  Unichain Sepolia (1301)                Lasna (5318007)              Base Sepolia (84532)
  ┌──────────────────────────┐          ┌────────────────────┐        ┌──────────────────────────┐
  │ TrestleSubAccount        │  spend() │ TrestleReactiveGuard│        │ TrestleMainVault         │
  │  virtualBalances[user]   │─────────▶│  reacts to         │        │  balances[user] = reserve│
  │  emits LowBalanceDetected│ LowBal-  │  LowBalanceDetected│        │                          │
  │                          │ anceDet. │  subscribes to the │        │                          │
  │                          │          │  user's sub-account│        │                          │
  └──────────────────────────┘          └─────────┬──────────┘        └────────────┬─────────────┘
                                                 │ cross-chain callback          │ sendTopup()
                                                 ▼                               ▼
                                       Base Sepolia: vault releases the     TrestleSuperBridgeEscrow
                                       top-up from the user's own reserve  (holds the ETH)
                                                                                     │
                                                                    keeper: claim ─┤
                                                                                     ▼
                                            Unichain Sepolia: TrestleSuperBridgeSettler
                                            credits the user with the ETH that arrived
```

**The money path, step by step**

| # | Chain | What happens | Who |
|---|-------|--------------|-----|
| 1 | Unichain Sepolia | The user spends from their sub-account. The balance falls below the threshold, so the registry emits `LowBalanceDetected`. | user |
| 2 | Lasna | The guard's subscription fires. It checks the daily limit and the cooldown, then requests a callback on Base Sepolia. | Reactive Network |
| 3 | Base Sepolia | The callback reaches the vault, which releases the top-up **out of the requesting user's own reserve** and hands it to the escrow. | Reactive Network |
| 4 | Base Sepolia | The keeper claims the escrowed ETH and registers the request on the settler — the user a delivery is credited to is fixed *before any ETH moves*. | keeper |
| 5 | Unichain Sepolia | The bridge delivers native ETH to the settler, which forwards it to the registry and credits the user. | bridge |
| 6 | Base Sepolia | The keeper reports the delivered amount to the escrow. Whatever the bridge did not deliver is refunded to the user's own reserve. | keeper |

**The protocol contributes no capital.** Every wei that moves comes out of the
user's reserve: the vault holds the sum of the reserves it owes, and the tests
assert `address(vault).balance == sum(balances[])` after every release and
refund.

---

## 2. Deployed contracts

Live on the Reactive Omni testnets.

| Contract | Chain | Address | Explorer |
|----------|-------|---------|----------|
| `TrestleSubAccount` (registry) | Unichain Sepolia | `0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740` | [blockscout](https://unichain-sepolia.blockscout.com/address/0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740) |
| `TrestleSuperBridgeSettler` | Unichain Sepolia | `0xC878166Bc446cb6Db91Dc55e9CcD1405834bc06B` | [blockscout](https://unichain-sepolia.blockscout.com/address/0xC878166Bc446cb6Db91Dc55e9CcD1405834bc06B) |
| `TrestleReactiveGuard` | Lasna | `0x6A08C1eE8102B41935a758b5E3093b075113E615` | [reactscan](https://lasna.reactscan.net/address/0x6A08C1eE8102B41935a758b5E3093b075113E615) |
| `TrestleMainVault` | Base Sepolia | `0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a` | [blockscout](https://base-sepolia.blockscout.com/address/0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a) |
| `TrestleSuperBridgeEscrow` | Base Sepolia | `0xB8d1dE2A292eeB8d2aEF27D5294cD077F007e9c4` | [blockscout](https://base-sepolia.blockscout.com/address/0xB8d1dE2A292eeB8d2aEF27D5294cD077F007e9c4) |
| Reactive callback proxy | Base Sepolia | `0x476F44b11F5C942c58f4c8E3d0300E5710743585` | [blockscout](https://base-sepolia.blockscout.com/address/0x476F44b11F5C942c58f4c8E3d0300E5710743585) |

Wiring, all verified on-chain:

```
vault.topupBridge          = escrow
escrow.vault               = vault
escrow.destinationSettler  = settler
escrow.keeper              = 0x9280b24542a52cEE54a78dB65A497D8BeC4BAB94
settler.subAccountContract = registry
settler.sourceEscrow       = escrow
settler.keeper             = 0x9280b24542a52cEE54a78dB65A497D8BeC4BAB94
registry.bridgeCreditor    = settler
guard.callbackRecipient    = vault
```

---

## 3. Proof of execution

One complete top-up, live, on **2026‑12‑02, 10:21:32–10:22:07 UTC**. Every
hash below is from that single run.

| # | Transaction | What it proves |
|---|-------------|----------------|
| 1 | [`0xb28079f0…f8f15`](https://unichain-sepolia.blockscout.com/tx/0xb28079f017de528d861158b27b33e3a7711a5984e758dd1dd9eecf20865f8f15) — `spend()` on Unichain | The origin event: the balance falls below the threshold, so `LowBalanceDetected` is emitted. |
| 2 | [`0x90e23c3c…d9be5`](https://lasna.reactscan.net/tx/0x90e23c3c07498dd16af41c95f17988c9fb7a8bdc803bfd380875b213248d9be5) — the reactive execution on Lasna | **The reactive part.** The Reactive Network executes the guard because of the event from another chain. The calldata carries the origin spend hash, so it provably belongs to this run. |
| 3 | [`0x351cf717…f167da`](https://base-sepolia.blockscout.com/tx/0x351cf717631f2940d9068f9f6a35d6b7b9f823dc70600f416defe51458f167da) — `deliverCallback` on Base | **The callback.** The vault releases the top-up from the user's own reserve. |
| 4 | [`0xa4b9798c…da9f99`](https://base-sepolia.blockscout.com/tx/0xa4b9798ca874aaca8ba8c05f15be22c77a7f834275edcfb36ecaa60767da9f99) — `escrow.claim` on Base | The keeper claims the escrow and fixes the user before any ETH moves. |
| 5 | [`0x43b323ed…c673e79c`](https://unichain-sepolia.blockscout.com/tx/0x43b323ed9d93baca7463866a292b1fa5d69e62e62d14567c82382df5c673e79c) — `settler.register` on Unichain | The settler learns which user the delivery belongs to, **before** any ETH moves. |
| 6 | [`0x3313e928…8c79da`](https://unichain-sepolia.blockscout.com/tx/0x3313e928ded3cea39f6eab7918d7bd322dc2daf93414084ebebf99862e8c79da) — ETH transfer on Unichain | Native ETH arrives with no calldata. This stands in for Superbridge in the demo. |
| 7 | [`0x78bb7c17…5fd003`](https://unichain-sepolia.blockscout.com/tx/0x78bb7c17b7e1852fa68a50a1585ecd7c1a7dc860aa6e867b9701b1674e5fd003) — `settler.deliver` on Unichain | The settler forwards exactly the ETH that arrived and the registry credits the user. |
| 8 | [`0xc2970fde…21b3094`](https://base-sepolia.blockscout.com/tx/0xc2970fdefc961a118da5b75f30f35fab2550adc6b33d71b036552a98c21b3094) — `escrow.settle` on Base | The keeper reports the delivered amount. Status `Settled`, no shortfall. |

Request id `0xe989ce03bd9310b8a38636f087e28f5e4b7a130be69b0efb805e618fdc392d45`
· top-up 0.0012 ETH.

**Result:** the user's tracked balance went 0.0019 → **0.002 ETH** (the
target), the user's reserve went 0.004987856040427138 → 0.003775856040427138
ETH (the top-up plus a 1 % fee buffer), and the protocol's own ETH only grew
by the top-up it forwarded — the top-up was paid for out of the user's own
reserve.

**Measured latency:** origin event → destination callback in **about one
second**; the whole loop including the bridge leg took 35 seconds, and the
extra 34 seconds are the keeper's HTTP call and its own transactions — not the
reactive network.

Two more complete runs are in [`SUBMISSION.md`](SUBMISSION.md) §4.

---

## 4. Source verification

Every contract that carries user money is source-verified on the explorer of
the chain it lives on, with the compiler the deployment used
(`solc 0.8.37+commit.f401782d`, optimizer 200, `viaIR`, cancun).

| Contract | Chain | Verification | Proof |
|----------|-------|--------------|-------|
| `TrestleSubAccount` (registry) | Unichain Sepolia | [Blockscout](https://unichain-sepolia.blockscout.com/address/0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740) — fully verified · [Sourcify](https://repo.sourcify.dev/contracts/full_match/1301/0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740/) | **exact match** (creation + runtime) |
| `TrestleSuperBridgeSettler` | Unichain Sepolia | [Blockscout](https://unichain-sepolia.blockscout.com/address/0xC878166Bc446cb6Db91Dc55e9CcD1405834bc06B) — fully verified · [Sourcify](https://repo.sourcify.dev/contracts/full_match/1301/0xC878166Bc446cb6Db91Dc55e9CcD1405834bc06B/) | **exact match** (creation + runtime) |
| `TrestleMainVault` | Base Sepolia | [Blockscout](https://base-sepolia.blockscout.com/address/0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a) — fully verified · [Sourcify](https://repo.sourcify.dev/contracts/full_match/84532/0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a/) | **exact match** (creation + runtime) |
| `TrestleSuperBridgeEscrow` | Base Sepolia | [Blockscout](https://base-sepolia.blockscout.com/address/0xB8d1dE2A292eeB8d2aEF27D5294cD077F007e9c4) — fully verified · [Sourcify](https://repo.sourcify.dev/contracts/full_match/84532/0xB8d1dE2A292eeB8d2aEF27D5294cD077F007e9c4/) | **exact match** (creation + runtime) |
| `TrestleReactiveGuard` | Lasna | [Reactscan](https://lasna.reactscan.net/address/0x6A08C1eE8102B41935a758b5E3093b075113E615) (renders Sourcify) · [Sourcify](https://repo.sourcify.dev/contracts/partial_match/5318007/0x6A08C1eE8102B41935a758b5E3093b075113E615/) | **runtime match** — the compiled bytecode is identical apart from the metadata hash |

The exact standard-JSON inputs that reproduce the deployed bytecode are
committed in [`contracts/verification/`](contracts/verification/README.md), so
the verification is reproducible rather than a claim.

---

## 5. Honest about one thing

The cross-chain leg is driven by [Superbridge](https://superbridge.app), an
off-chain HTTP API. A contract cannot call an HTTP API, so the leg is:

1. on-chain escrow on Base Sepolia (`TrestleSuperBridgeEscrow`),
2. an off-chain keeper that quotes and submits the bridge transaction,
3. an on-chain settler on Unichain Sepolia (`TrestleSuperBridgeSettler`) that
   receives the ETH and credits the user.

Because native ETH carries no calldata, the keeper **registers the expected
user on the settler before any ETH moves**, then reports the delivered amount
afterwards. The keeper can choose who a delivery is credited to, but it
**cannot mint credit** and it **cannot keep a shortfall** — a short delivery is
refunded to the user's own reserve, on chain, and covered by tests.

The *decision* to top up is entirely on-chain: the guard's cooldown, daily
limit and event dedup all live in the contract, and the top-up is released by
a callback the Reactive Network delivers. Nothing is polling the balance.

The demo runs without a Superbridge key: `npm run keeper:superbridge:simulate`
performs the exact same on-chain steps as the real flow — `escrow.claim`,
`settler.register`, the ETH arriving at the settler, `settler.deliver`,
`escrow.settle` — and only the API call in the middle is replaced by a local
transfer. It is a demo/CI mode: it assumes the bridge succeeds, and it does
not handle a partial delivery or a bridge that never starts. Both of those
are handled by the real path and covered by the tests. See
[`SUBMISSION.md`](SUBMISSION.md) §7.

---

## 6. Tests

```bash
cd contracts
forge test                      # 201 tests: escrow, settler, vault, migration, end-to-end, live-deployment fork tests
node --test test/superbridge-keeper.test.js   # 25 tests: quote selection, activity parsing, chain checks
cd ../frontend && npx vitest run             # 143 tests
cd ../worker   && npm test                    # 19 tests
```

`contracts/test/TrestleSuperBridgeDeployment.t.sol` runs fork tests against
the **live deployment** above, so the addresses in this document are not
claims — they are checked on every test run.

**Dependency security:** `npm audit` reports **0 vulnerabilities** in
`contracts/`, `frontend/` and `worker/`. Two transitive advisories that were
open on the default branch — `ws`
([GHSA‑37g9‑w4hg‑h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr))
and `zod`
([GHSA‑mrhx‑c7xc‑m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)) —
are fixed by pinning the patched releases with npm overrides, because none of
the upstream packages has a release that carries the fix.

---

## 7. Where to look next

| File | What is in it |
|------|---------------|
| [`SUBMISSION.md`](SUBMISSION.md) | The full submission document: three runs transaction by transaction, the trust model, the reproduction commands, the known limitations. |
| [`CONTRACTS_README.md`](CONTRACTS_README.md) | The live deployment, the wiring table, the callback-fee reserve, how to re-run the verification. |
| [`contracts/verification/`](contracts/verification/README.md) | The exact deployed sources and the standard-JSON inputs that reproduce the deployed bytecode. |
| [`contracts/SUPERBRIDGE.md`](contracts/SUPERBRIDGE.md) | The cross-chain design and the keeper. |
| [`frontend/src/plugins/setForget/`](frontend/src/plugins/setForget/) | The Telegram Mini App plugin that configures it. |
| [`worker/src/plugins/setForget/`](worker/src/plugins/setForget/) | The callback relay and the reactive status endpoint. |

---

**Legal Disclaimer:** Trestle DeFi (trestle.website) is an independent Web3 ecosystem. We are not affiliated with the Celestia-based "Trestle Protocol" bridge project or any of its subsidiaries.
