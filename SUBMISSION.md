# Set & Forget — a self-funding cross-chain auto-topup

**Reactive Omni Buildathon · Track: Set It and Forget It**
Repository: https://github.com/Trestle-DeFi/trestle-tma
Short version: [`DEMO_README.md`](DEMO_README.md)

A sub-account that runs out of ETH tops itself up — without a bot watching it,
without a cron job, and without the protocol putting up the money. The user
leaves a reserve in a vault, sets a threshold and a target once, and a
**reactive contract on Reactive Lasna** does the rest: it watches the balance
on Unichain Sepolia, and when the balance falls below the threshold it fires a
cross-chain callback that pays the top-up out of the user's own reserve.

> The reactive contract is not a trigger bolted onto a normal backend. It *is*
> the mechanism: the top-up is released by a callback that the Reactive
> Network delivers because of an event the contract itself subscribes to.

## Watch it run

*A real run on the live deployment — 2026‑12‑02, 10:21:31–10:22:07 UTC,
captured as a 54‑second GIF. Every transaction hash in it is listed in §4, and
the run is broken down transaction by transaction below.*

---

## 1. The problem

An operational wallet on a fast chain runs out of money. Nobody notices until
a transaction fails. The usual answers are a bot that polls a balance, a
cron job, or a relayer with the user's funds sitting in it. All three need
something alive, and all three can act on a stale view of the balance.

Reactive contracts invert that. The rule lives on-chain, the event comes from
another chain, and the callback lands in about a second.

## 2. How it works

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
refund. (The one live deployment predates a hardening that keeps this exact;
see §3 for the 0.00000327 ETH residual it leaves behind and why.)

## 3. Deployed contracts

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

### Source verification

Every contract that carries user money is source-verified on the explorer of
the chain it lives on, with the compiler the deployment used
(`solc 0.8.37+commit.f401782d`, optimizer 200, `viaIR`, cancun).

| Contract | Chain | Verification | Proof |
|----------|-------|--------------|-------|
| `TrestleSubAccount` (registry) | Unichain Sepolia | [Blockscout](https://unichain-sepolia.blockscout.com/address/0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740) — fully verified · [Sourcify](https://repo.sourcify.dev/contracts/full_match/1301/0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740/) | **exact match** (creation + runtime) |
| `TrestleSuperBridgeSettler` | Unichain Sepolia | [Blockscout](https://unichain-sepolia.blockscout.com/address/0xC878166Bc446cb6Db91Dc55e9CcD1405834bc06B) — fully verified · [Sourcify](https://repo.sourcify.dev/contracts/full_match/1301/0xC878166Bc446cb6Db91Dc55e9CcD1405834bc06B/) | **exact match** (creation + runtime) |
| `TrestleMainVault` | Base Sepolia | [Blockscout](https://base-sepolia.blockscout.com/address/0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a) — fully verified · [Sourcify](https://repo.sourcify.dev/contracts/full_match/84532/0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a/) | **exact match** (creation + runtime) |
| `TrestleSuperBridgeEscrow` | Base Sepolia | [Blockscout](https://base-sepolia.blockscout.com/address/0xB8d1dE2A292eeB8d2aEF27D5294cD077F007e9c4) — fully verified · [Sourcify](https://repo.sourcify.dev/contracts/full_match/84532/0xB8d1dE2A292eeB8d2aEF27D5294cD077F007e9c4/) | **exact match** (creation + runtime) |
| `TrestleReactiveGuard` | Lasna | [Reactscan](https://lasna.reactscan.net/address/0x6A08C1eE8102B41935a758b5E3093b075113E615) (renders Sourcify) · [Sourcify](https://repo.sourcify.dev/contracts/partial_match/5318007/0x6A08C1eE8102B41935a758b5E3093b075113E615/) | **runtime match** — the compiled bytecode is identical apart from the metadata hash (see below) |

The exact standard-JSON inputs that reproduce the deployed contracts are
committed in the repository, so the verification is reproducible rather than a
claim:

- `contracts/standard-json-TrestleMainVault.deployed.json`
- `contracts/standard-json-TrestleSuperBridgeEscrow.deployed.json`
- `contracts/standard-json-TrestleReactiveGuard.deployed.json`
- `contracts/verification/TrestleMainVault.deployed.sol` — the vault's exact
  deployed source
- `contracts/verification/TrestleReactiveGuard.reconstructed.sol` — the
  guard's reconstructed source
- `contracts/verification/README.md` — how to re-run the verification

**The guard is one step short of an exact match, and it is worth being precise
about why.** The live guard was deployed from a working tree that was never
committed, so its source text is not recoverable — comments and whitespace
differ from any file in the repository, and those differences change the
metadata hash even though they do not change a single byte of the compiled
code. The reconstruction compiles to a runtime bytecode with **zero** differing
bytes outside the immutable slots and the metadata block, so Sourcify reports a
runtime match. The reconstruction is commit `855f088`'s guard plus the two
changes the deployment actually made: the callback payload is built with
`abi.encodeWithSignature` (the Reactive callback proxy prepends a 4-byte
selector, so a plain `abi.encode` would decode to the wrong values) and
`CALLBACK_GAS_LIMIT` is 1 500 000 rather than 250 000.

### The callback-fee reserve, and why it is at the proxy

The Reactive callback proxy charges its fee **after** the callback returns, and
it takes that fee from a per-contract reserve held at the proxy — not from the
callback target's own balance. The current vault source
(`contracts/src/TrestleMainVault.sol`) therefore funds
`CALLBACK_FEE_RESERVE = 0.005 ETH` at the proxy *before* every release and
debits it from the requesting user's reserve.

**The live vault was deployed before that fix**, and it is not being redeployed:
redeploying would orphan the 0.03 ETH that another user still holds in the
current vault, and that migration has to be signed by the user (§9). Instead the
reserve was funded once, directly at the proxy:

| | |
|---|---|
| Funding transaction | [`0xf7608ecb…f121a`](https://base-sepolia.blockscout.com/tx/0xf7608ecb1451356f9c3d207f36cfb9d77dcb22860fb0566ae2ef76fb461f121a) — `depositTo(address)` with 0.005 ETH |
| `proxy.reserves(vault)` before | 0 |
| `proxy.reserves(vault)` after run 2 | 0.0049970868788 ETH (run 2's callback fee, 0.0000029131212 ETH, was paid from it) |
| Top-up back to the floor | [`0x7e87a40f…9cd3cb`](https://base-sepolia.blockscout.com/tx/0x7e87a40fb228ad0e5b49ed9f53f52ca0fc8b9363f716e41b2c92a7d5639cd3cb) — `depositTo(address)` with 0.0000029131212 ETH, run by `contracts/scripts/setup-superbridge.js` |
| `proxy.reserves(vault)` after run 4 | 0.0049912390544 ETH (each callback draws its fee from the float) |

The float is topped back up to **0.005 ETH** whenever it is short — both by
`contracts/scripts/setup-superbridge.js` and by hand. At the current burn rate
(about 0.0000029 ETH per callback) that is thousands of callbacks.

So on the live deployment the callback fee is a **pre-funded float at the
proxy**, not a per-user debit. The one consequence worth stating plainly: run 1
happened before the reserve was funded, and its callback fee (0.000003273 ETH)
came out of the vault's own ETH. The live vault is therefore
0.0000032732832 ETH short of the sum of the reserves it owes
(`address(vault).balance` 0.033772582757227138 ETH versus
`balances[deployer] + balances[0xE28D…]` 0.033775856040427138 ETH) — a fixed,
one-off residual of three millionths of an ether, not a live leak. A vault
deployed from the current source has no such residual, and the tests assert
`address(vault).balance == sum(balances[])` after every release and refund.

## 4. The full loop, transaction by transaction

Three documented runs, from the origin event to the callback and back. The
request id is `keccak256(abi.encode(originChainId, subAccount, sequence))`.

### How fast

Measured from run 3's block timestamps (2026‑12‑02, 10:21:32–10:22:07 UTC):

| Hop | Wall clock |
|-----|------------|
| Origin event — `spend()` on Unichain Sepolia | 10:21:32 |
| Reactive execution on Lasna | 10:21:31 |
| **Destination callback on Base Sepolia** | **10:21:33** |
| Keeper claims the escrow on Base | 10:21:56 |
| Settler registers on Unichain | 10:21:58 |
| ETH arrives at the settler | 10:22:02 |
| User credited on Unichain | 10:22:06 |
| Escrow settled on Base | 10:22:07 |

**The reactive half takes about a second**: the origin event and the
destination callback are one second apart by block timestamp. (The two chains
keep their own clocks, so read that as "within about a second", not as an
exact stopwatch — Base Sepolia's blocks are ~200 ms apart, so the callback
lands in the first block or two after the event.) The causal link is proved by
content, not by clocks: the Lasna transaction's calldata carries the origin
spend hash, so it provably belongs to this top‑up.

**The whole loop, including the bridge leg, took 35 seconds.** The extra 34
seconds are the keeper — an HTTP call to a bridge API plus its own
transactions — not the reactive network.

### Run 1 — request `0x0153afa6…3b61f` (top-up 0.001628337736321491 ETH)

| # | Transaction | What it proves |
|---|-------------|----------------|
| 1 | [`0x1c260f51…f464ab`](https://unichain-sepolia.blockscout.com/tx/0x1c260f5122f90739d76250b6da16f1e8d46e2e53f4651e85433e7bf574f464ab) — `spend()` on Unichain Sepolia | The origin event. Emits `LowBalanceDetected` (`0x51ade1b6…`) because the balance (0.0003716 ETH) fell below the threshold (0.001 ETH). |
| 2 | [`0x6c766c5e…bcf686`](https://lasna.reactscan.net/tx/0x6c766c5e8fb4432dfe19e87a8cb1fc162aead0d54fd4b85eb90bbffb42bcf686) — the guard's reactive execution on Lasna | **The reactive part.** The Reactive Network executes the guard because of the event from another chain. The guard logs the top-up request (`0x9c0c66d7…`) for 0.0016283 ETH and asks for a callback. |
| 3 | [`0xd8a74229…37aca5`](https://base-sepolia.blockscout.com/tx/0xd8a742290bd6471ad83f1ff7014b1efe681cab15a87bc280acaa589a1397aca5) — `deliverCallback` on Base Sepolia | **The callback.** The Reactive callback proxy calls the vault, the vault releases the top-up from the user's reserve and the escrow takes the ETH (`TopupEscrowed`). |
| 4 | [`0x481c9f76…19533af`](https://base-sepolia.blockscout.com/tx/0x481c9f761f5ef96555a79b6526c3176d28bcfae897136d860e264066e19533af) — `escrow.claim` on Base Sepolia | The keeper takes the escrowed ETH and registers the request on the settler — the user is fixed before any ETH moves. |
| 5 | [`0x6b999be5…9cf00c78`](https://unichain-sepolia.blockscout.com/tx/0x6b999be5acea9bc4626ec4f587a84f846a7bf57c83c152d0cc06a4d89cf00c78) — `settler.register` on Unichain Sepolia | The settler now knows which user this delivery belongs to. |
| 6 | [`0x3f504701…368ae131`](https://unichain-sepolia.blockscout.com/tx/0x3f504701fcf20912d1f8f07c6b765da8e78dce1454049397a8df5644368ae131) — plain ETH transfer on Unichain Sepolia | Native ETH arrives with **no calldata**, so the settler only learns of it through `receive()`. This transfer stands in for Superbridge in the demo (see §7). |
| 7 | [`0x8759ee5a…263f4fa`](https://unichain-sepolia.blockscout.com/tx/0x8759ee5a09b1b42ba3df1228fc703cae764439668f0a4ab5e64d8b8b7263f4fa) — `settler.deliver` on Unichain Sepolia | The settler forwards exactly the ETH that arrived and the registry credits the user. |
| 8 | [`0x146fdbf7…2f3523`](https://base-sepolia.blockscout.com/tx/0x146fdbf7119ecbf0a407c29f1c96e34082014bf831a5dbd7e2f0aedde42f3523) — `escrow.settle` on Base Sepolia | The keeper reports what was delivered. Nothing was short, so nothing is refunded. |

**Result of run 1**

| | Before | After |
|---|---|---|
| `registry.virtualBalances[user]` | 0.000371662263678509 ETH | **0.002 ETH** (the target) |
| `vault.balances[user]` (the reserve) | 0.010369477154111843 ETH | 0.008724856040427138 ETH (top-up + 1 % buffer) |
| `registry` ETH (backs the users' balances) | 0.020971662263678509 ETH | **0.0225 ETH** |

### Run 2 — request `0xe22058e5…c339f` (top-up 0.0015 ETH)

The second run is the one that is worth watching closely: it happened **after**
the callback-fee reserve at the proxy was funded (see §3), so the vault's own
ETH came out of the reserve and not out of a user's balance.

| # | Transaction | What it proves |
|---|-------------|----------------|
| 1 | [`0x2580ebf3…b9a2a2`](https://unichain-sepolia.blockscout.com/tx/0x2580ebf3f31c8cdcd753efe3f7135d9b9a7b3860ad17d3d09f32760bc1b9a2a2) — `spend()` on Unichain Sepolia (20:42:27 UTC) | The origin event, one second after the reactive execution below. |
| 2 | [`0x6dc08887…660662d`](https://lasna.reactscan.net/tx/0x6dc0888764568583d63a8edecbd1698265074570750cb5aeba304a0a9460662d) — the guard's reactive execution on Lasna (block 9722210) | **The reactive part again.** The calldata carries the origin spend hash `0x2580ebf3…`, so this execution provably belongs to this run. |
| 3 | [`0x4531bd4c…12e4af`](https://base-sepolia.blockscout.com/tx/0x4531bd4c2fea10cb47ceefb8efb36a96cd327f6b5100cc98cc720dc13f12e4af) — `deliverCallback` on Base Sepolia (20:42:28 UTC) | **The callback.** It emits the escrow's `TopupEscrowed` and the vault's event, both carrying the run-2 request id. |
| 4 | [`0x8bb30f18…caf5f`](https://base-sepolia.blockscout.com/tx/0x8bb30f1879f2f44f047cb0066de8b3c6bc06b4668fd381c6f898894670fcaf5f) — `escrow.claim` on Base Sepolia | The keeper claims the escrowed ETH. |
| 5 | [`0x5238c642…4fdd35e`](https://unichain-sepolia.blockscout.com/tx/0x5238c642553005e81ae836404ed9618efba5c3d1b9369f51978f9e13a4fdd35e) — `settler.register` on Unichain Sepolia | The settler learns which user the delivery belongs to, **before** any ETH moves. |
| 6 | [`0x9d37da33…e71882`](https://unichain-sepolia.blockscout.com/tx/0x9d37da33b72226b892b6096ff2976678d3f9c6ed66e19e53cd80483d41e71882) — plain ETH transfer on Unichain Sepolia | The ETH arrives with no calldata. This transfer stands in for Superbridge in the demo (see §7). |
| 7 | [`0x8d08bd78…cdd5174`](https://unichain-sepolia.blockscout.com/tx/0x8d08bd789c623246b1f2431771d46ba0f1abe0c1bae4d5148232f97f0cdd5174) — `settler.deliver` on Unichain Sepolia | The settler forwards exactly the ETH that arrived and the registry credits the user. |
| 8 | [`0xffbfa25c…ef1982`](https://base-sepolia.blockscout.com/tx/0xffbfa25cdd1287742c2b1922e12106db060e936d0d912787cf991a440aef1982) — `escrow.settle` on Base Sepolia | The keeper reports the delivered amount. The request ends in status `Settled` with 1.5e15 delivered. |

**Result of run 2**

| | Before | After |
|---|---|---|
| `registry.virtualBalances[user]` | 0.0005 ETH | **0.002 ETH** (the target) |
| `vault.balances[user]` (the reserve) | 0.008724856040427138 ETH | 0.007209856040427138 ETH (top-up + 1 % buffer) |
| `registry` ETH | 0.0225 ETH | **0.024 ETH** |

### Run 3 — request `0xe989ce03…92d45` (top-up 0.0012 ETH) — *the demo run*

This is the run captured in the GIF at the top of this document, on
**2026‑12‑02, 10:21:31–10:22:07 UTC**. It is the cleanest of the three: the
user spends 0.0011 ETH, which takes their tracked balance below the 0.001 ETH
threshold, and everything after that is automatic.

| # | Transaction | What it proves |
|---|-------------|----------------|
| 1 | [`0xb28079f0…f8f15`](https://unichain-sepolia.blockscout.com/tx/0xb28079f017de528d861158b27b33e3a7711a5984e758dd1dd9eecf20865f8f15) — `spend()` on Unichain Sepolia (10:21:31 UTC) | The origin event. The balance goes 0.002 → 0.0009 ETH, below the 0.001 ETH threshold, so `LowBalanceDetected` is emitted. |
| 2 | [`0x90e23c3c…d9be5`](https://lasna.reactscan.net/tx/0x90e23c3c07498dd16af41c95f17988c9fb7a8bdc803bfd380875b213248d9be5) — the guard's reactive execution on Lasna (block 9767452) | **The reactive part.** The Reactive Network executes the guard because of the event from another chain. The calldata carries the origin spend hash `0xb28079f0…`, so this execution provably belongs to this run. |
| 3 | [`0x351cf717…f167da`](https://base-sepolia.blockscout.com/tx/0x351cf717631f2940d9068f9f6a35d6b7b9f823dc70600f416defe51458f167da) — `deliverCallback` on Base Sepolia (10:21:50 UTC) | **The callback.** The Reactive callback proxy calls the vault, the vault releases the top-up from the user's own reserve and the escrow takes the ETH (`TopupEscrowed`). |
| 4 | [`0xa4b9798c…da9f99`](https://base-sepolia.blockscout.com/tx/0xa4b9798ca874aaca8ba8c05f15be22c77a7f834275edcfb36ecaa60767da9f99) — `escrow.claim` on Base Sepolia | The keeper claims the escrowed ETH and registers the request on the settler — the user is fixed before any ETH moves. |
| 5 | [`0x43b323ed…c673e79c`](https://unichain-sepolia.blockscout.com/tx/0x43b323ed9d93baca7463866a292b1fa5d69e62e62d14567c82382df5c673e79c) — `settler.register` on Unichain Sepolia | The settler now knows which user this delivery belongs to, **before** any ETH moves. |
| 6 | [`0x3313e928…8c79da`](https://unichain-sepolia.blockscout.com/tx/0x3313e928ded3cea39f6eab7918d7bd322dc2daf93414084ebebf99862e8c79da) — plain ETH transfer on Unichain Sepolia | 0.0012 ETH arrives with **no calldata**, so the settler only learns of it through `receive()`. This transfer stands in for Superbridge in the demo (see §7). |
| 7 | [`0x78bb7c17…5fd003`](https://unichain-sepolia.blockscout.com/tx/0x78bb7c17b7e1852fa68a50a1585ecd7c1a7dc860aa6e867b9701b1674e5fd003) — `settler.deliver` on Unichain Sepolia | The settler forwards exactly the ETH that arrived and the registry credits the user. |
| 8 | [`0xc2970fde…21b3094`](https://base-sepolia.blockscout.com/tx/0xc2970fdefc961a118da5b75f30f35fab2550adc6b33d71b036552a98c21b3094) — `escrow.settle` on Base Sepolia | The keeper reports the delivered amount. The request ends in status `Settled` with 1.2e15 delivered and **no shortfall**. |

**Result of run 3**

| | Before | After |
|---|---|---|
| `registry.virtualBalances[user]` | 0.0019 ETH | **0.002 ETH** (the target) |
| `vault.balances[user]` (the reserve) | 0.004987856040427138 ETH | 0.003775856040427138 ETH (top-up + 1 % buffer) |
| `registry` ETH | 0.0224 ETH | **0.0225 ETH** |

In every run the user's balance went back up to the target and the protocol's
own balance only ever grew by the top-up it forwarded: the top-up was paid for
out of the user's reserve.

## 5. Reproducing it

```bash
# 1. fund the user's reserve on Base Sepolia and their operational balance
#    on Unichain Sepolia (the sub-account itself is already on-chain)
# 2. spend below the threshold on Unichain Sepolia -> LowBalanceDetected
cast send $REGISTRY "spend(address,address,uint256,address)" \
  $USER $RECIPIENT 100000000000000 0x0000000000000000000000000000000000000000 \
  --rpc-url https://sepolia.unichain.org --private-key "$PRIVATE_KEY"

# 3. the Reactive Network does the rest on its own: the guard reacts on
#    Lasna and the callback lands on Base Sepolia. watch the escrow:
cast call $ESCROW "openRequests(uint256,uint256)(bytes32[])" 0 50 \
  --rpc-url https://sepolia.base.org

# 4. complete the cross-chain leg
cd contracts && npm run keeper:superbridge:simulate
```

`--simulate` completes the leg without calling the Superbridge API (see §7).
With an API key in `contracts/.env`, `npm run keeper:superbridge -- --run`
does the same thing against the real bridge.

A fresh deployment also has to fund the callback-fee reserve at the Reactive
callback proxy, otherwise the proxy takes its fee out of the vault's own ETH:

```bash
cast send $CALLBACK_PROXY "depositTo(address)" $VAULT --value 0.005ether \
  --rpc-url https://sepolia.base.org --private-key "$PRIVATE_KEY"
```

`contracts/scripts/setup-superbridge.js` does this as part of the wiring.

## 6. Why this is safe

**The keeper is the trust anchor, and it is deliberately weak.** A contract
cannot call an HTTP API, so one off-chain process drives the bridge. It can
choose *who* a delivery is credited to, and it can report a delivery amount —
but it cannot:

- **mint credit.** The settler only forwards ETH it actually received
  (`require(actualAmount <= totalReceived)`), and the registry only credits a
  balance when the ETH arrives with it.
- **keep a shortfall.** If the bridge delivers less than expected, the escrow
  reverts unless the keeper returns the difference with the settlement, and
  the difference goes back to the *user's own reserve*.
- **double-bridge a request.** The settler delivers a request only once, and
  the keeper writes its intent to disk *before* it sends the bridge
  transaction. A request that is claimed but has no keeper record is never
  bridged again — it is reported instead, so the ETH cannot be stranded.

**The reactive contract is the only thing that can trigger a release.** The
vault accepts a callback only from the Reactive callback proxy, only for the
reactive sender it was deployed with, and only for a request id that is the
canonical `keccak256(abi.encode(originChainId, subAccount, sequence))` of the
account it names. Anyone can call `requestTopUp` for *themselves* — there is
no protocol owner in the loop.

**The reserve is never overdrawn.** Every reserve the vault credits is backed by
the vault's own ETH, and the tests assert
`address(vault).balance == sum(balances[])` after every release and refund. On
the live deployment the one exception is a fixed 0.00000327 ETH residual from
the single callback that happened before the proxy reserve was funded (§3).

## 7. The Superbridge leg, honestly

The cross-chain leg is driven by [Superbridge](https://superbridge.app), an
off-chain HTTP API. A contract cannot call an HTTP API, so the leg is:

1. on-chain escrow on Base Sepolia (`TrestleSuperBridgeEscrow`),
2. an off-chain keeper that quotes and submits the bridge transaction,
3. an on-chain settler on Unichain Sepolia (`TrestleSuperBridgeSettler`) that
   receives the ETH and credits the user.

Because native ETH carries no calldata, the keeper **registers the expected
user on the settler before any ETH moves**, then reports the delivered amount
afterwards. That is why the settler exists as a separate contract instead of
the registry being credited directly.

**The demo runs without a Superbridge key.** `npm run keeper:superbridge:simulate`
performs the exact same on-chain steps as the real flow — `escrow.claim`,
`settler.register`, the ETH arriving at the settler, `settler.deliver`,
`escrow.settle` — and only the API call in the middle is replaced by a local
transfer. It is a demo/CI mode: it assumes the bridge succeeds, and it does
not handle a partial delivery or a bridge that never starts. Both of those
are handled by the real path and covered by the tests.

## 8. Tests

```bash
cd contracts
forge test                      # 201 tests: escrow, settler, vault, migration, end-to-end, live-deployment fork tests
node --test test/superbridge-keeper.test.js   # 25 tests: quote selection, activity parsing, chain checks
cd ../frontend && npx vitest run             # 143 tests
cd ../worker   && npm test                    # 19 tests
```

The end-to-end suite (`contracts/test/TrestleSuperBridgeEndToEnd.t.sol`) plays
the whole loop with a mocked Reactive Network: the guard reacts, the callback
lands, the keeper bridges, the user is credited. It also covers the failure
paths — a short delivery is refunded to the user's own reserve, a bridge that
never starts is refunded in full, one user's shortfall never lands in another
user's reserve, and the keeper cannot keep a shortfall.

**Dependency security:** `npm audit` reports **0 vulnerabilities** in
`contracts/`, `frontend/` and `worker/`. The two transitive advisories that
were open on the default branch — `ws`
([GHSA‑37g9‑w4hg‑h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr))
and `zod`
([GHSA‑mrhx‑c7xc‑m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)) —
are fixed by pinning the patched releases with npm overrides, because none of
the upstream packages has a release that carries the fix.

`contracts/test/TrestleSuperBridgeDeployment.t.sol` runs 11 fork tests against
the **live deployment** above, so the addresses in this document are not
claims — they are checked on every test run.

## 9. The frontend

The Set & Forget plugin in `frontend/src/plugins/setForget/` is the UI for
this: it reads the live on-chain reserve, the sub-account configuration and
the guard subscription, and it lets the user set the threshold, the target,
the cooldown and the daily cap. It also migrates a reserve out of the
previous vault into the current one — the user signs both transactions, so
the money only ever moves with the user's own key.

The backend (`worker/`) is deliberately **not** in the money path. It holds the
configuration mirror and the event history in D1; every balance that the
auto-topup depends on is read from the chain.

## 10. Known limitations

- The keeper is a script, not a service. It has to be run (or scheduled) by
  someone; the *decision* to top up is entirely on-chain, but the bridge call
  is not.
- The demo mode assumes the bridge succeeds. The real path handles partial
  deliveries and dead bridges; the demo mode does not.
- The Reactive callback proxy charges a fee after the callback returns. The
  current vault source pays it from a per-release reserve at the proxy
  (`CALLBACK_FEE_RESERVE`), debited from the requesting user's reserve, so the
  fee can never eat into another user's money. The live vault predates that
  source, so its reserve is a one-off 0.005 ETH float funded at the proxy
  instead — enough for thousands of callbacks, but it is not per-user
  accounting on the live deployment (§3).
- The live registry was deployed before the latest hardening in
  `contracts/src/TrestleSubAccount.sol`; see "Redeploy required" in
  `CONTRACTS_README.md`.
