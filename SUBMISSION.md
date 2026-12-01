# Set & Forget — a self-funding cross-chain auto-topup

**Reactive Omni Buildathon · Track: Set It and Forget It**
Repository: https://github.com/Trestle-DeFi/trestle-tma

A sub-account that runs out of ETH tops itself up — without a bot watching it,
without a cron job, and without the protocol putting up the money. The user
leaves a reserve in a vault, sets a threshold and a target once, and a
**reactive contract on Reactive Lasna** does the rest: it watches the balance
on Unichain Sepolia, and when the balance falls below the threshold it fires a
cross-chain callback that pays the top-up out of the user's own reserve.

> The reactive contract is not a trigger bolted onto a normal backend. It *is*
> the mechanism: the top-up is released by a callback that the Reactive
> Network delivers because of an event the contract itself subscribes to.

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
user's reserve: the vault holds exactly the sum of the reserves it owes
(`address(vault).balance == sum(balances[])` is asserted in the tests).

## 3. Deployed contracts

| Contract | Chain | Address | Explorer |
|----------|-------|---------|----------|
| `TrestleSubAccount` (registry) | Unichain Sepolia | `0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740` | [blockscout](https://unichain-sepolia.blockscout.com/address/0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740) |
| `TrestleSuperBridgeSettler` | Unichain Sepolia | `0xC878166Bc446cb6Db91Dc55e9CcD1405834bc06B` | [blockscout](https://unichain-sepolia.blockscout.com/address/0xC878166Bc446cb6Db91Dc55e9CcD1405834bc06B) |
| `TrestleReactiveGuard` | Lasna | `0x6A08C1eE8102B41935a758b5E3093b075113E615` | [reactscan](https://lasna.reactscan.net/address/0x6A08C1eE8102B41935a758b5E3093b075113E615) |
| `TrestleMainVault` | Base Sepolia | `0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a` | [blockscout](https://base-sepolia.blockscout.com/address/0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a) |
| `TrestleSuperBridgeEscrow` | Base Sepolia | `0xB8d1dE2A292eeB8d2aEF27D5294cD077F007e9c4` | [blockscout](https://base-sepolia.blockscout.com/address/0xB8d1dE2A292eeB8d2aEF27D5294cD077F007e9c4) |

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

## 4. The full loop, transaction by transaction

One real run, from the origin event to the callback and back. The request id
is `0x0153afa647ebb56c73aff5132780c3a5485ae45ec090668b5dc90391b853b61f`
(`keccak256(abi.encode(originChainId, subAccount, sequence))`).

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

**Result of the run above**

| | Before | After |
|---|---|---|
| `registry.virtualBalances[user]` | 0.000371662263678509 ETH | **0.002 ETH** (the target) |
| `vault.balances[user]` (the reserve) | 0.010369477154111843 ETH | 0.008724856040427138 ETH (top-up + 1 % buffer + callback-fee reserve) |
| `registry` ETH (backs the users' balances) | 0.020971662263678509 ETH | **0.0225 ETH** |

The user's balance went back up to the target, and the protocol's own balance
never moved: the top-up was paid for out of the user's reserve.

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

**The reserve is never overdrawn.** Every reserve the vault credits is backed
by the vault's own ETH, and the tests assert
`address(vault).balance == vault.balances[user]` after every refund.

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
cd ../frontend && npx vitest run             # 116 tests
cd ../worker   && npm test                    # 16 tests
```

The end-to-end suite (`contracts/test/TrestleSuperBridgeEndToEnd.t.sol`) plays
the whole loop with a mocked Reactive Network: the guard reacts, the callback
lands, the keeper bridges, the user is credited. It also covers the failure
paths — a short delivery is refunded to the user's own reserve, a bridge that
never starts is refunded in full, one user's shortfall never lands in another
user's reserve, and the keeper cannot keep a shortfall.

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
  vault pays it from a pre-funded reserve at the proxy
  (`CALLBACK_FEE_RESERVE`), debited from the requesting user's reserve, so the
  fee can never eat into another user's money.
- The live registry was deployed before the latest hardening in
  `contracts/src/TrestleSubAccount.sol`; see "Redeploy required" in
  `CONTRACTS_README.md`.
