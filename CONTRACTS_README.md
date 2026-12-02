# Trestle Set & Forget Contracts

## Overview

This repository contains smart contracts for the Trestle Set & Forget system, enabling configurable per‑user sub‑account management with guard subscriptions and cross‑chain capabilities.

### Two top‑up paths

| Path | Cross‑chain leg | Status |
| --- | --- | --- |
| **CCIP** | ETH → USDC on Base, CCIP message, USDC → ETH on Unichain | Deployed and documented below |
| **Superbridge** | Native ETH over the Superbridge API, with an on‑chain escrow on Base and a settler on Unichain | New, additive — see [`contracts/SUPERBRIDGE.md`](contracts/SUPERBRIDGE.md) |

The Superbridge path removes the Uniswap round trip, so a top‑up is bridged as
native ETH and no pool price‑mismatch can shorten a delivery. Because
Superbridge is an HTTP API rather than an on‑chain protocol, that path is
driven by an off‑chain keeper and settles through an escrow/settler pair
instead of a CCIP message. The two paths use the same vault and the same
registry and never run at the same time: `TrestleMainVault.setTopupBridge` can
be called only once.

## Live Deployment (Testnets)

The auto‑topup path is **Superbridge**. The registry and the reactive guard
kept their addresses, so the sub‑account configuration and the subscriptions
survived the switch.

| Contract | Chain | Address | Role |
| --- | --- | --- | --- |
| `TrestleSubAccount` | Unichain Sepolia (1301) | `0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740` | Registry — the users' operational balances |
| `TrestleSuperBridgeSettler` | Unichain Sepolia (1301) | `0xC878166Bc446cb6Db91Dc55e9CcD1405834bc06B` | Receives the bridged ETH and credits the user's sub‑account |
| `TrestleMainVault` | Base Sepolia (84532) | `0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a` | The users' reserves |
| `TrestleSuperBridgeEscrow` | Base Sepolia (84532) | `0xB8d1dE2A292eeB8d2aEF27D5294cD077F007e9c4` | Holds a pending top‑up and refunds what the bridge did not deliver |
| `TrestleReactiveGuard` | Lasna Testnet (5318007) | `0x6A08C1eE8102B41935a758b5E3093b075113E615` | Watches the registry and calls the vault |

The wiring, verified on chain:

```
guard.callbackRecipient  = TrestleMainVault          (0x2B7d4Ad5…)
vault.topupBridge         = TrestleSuperBridgeEscrow (0xB8d1dE2A…)
escrow.vault              = TrestleMainVault          (0x2B7d4Ad5…)
escrow.destinationSettler = TrestleSuperBridgeSettler(0xC878166B…)
settler.subAccountContract= TrestleSubAccount         (0x5c6F85Ed…)
settler.sourceEscrow      = TrestleSuperBridgeEscrow (0xB8d1dE2A…)
registry.bridgeCreditor   = TrestleSuperBridgeSettler(0xC878166B…)
```

### The callback-fee reserve at the Reactive callback proxy

The Reactive callback proxy charges its fee **after** the callback returns, and
it takes that fee from a per-contract reserve held at the proxy — not from the
callback target's own balance. The proxy is
`0x476F44b11F5C942c58f4c8E3d0300E5710743585` on Base Sepolia
(`REACTIVE_CALLBACK_PROXY_BASE_SEPOLIA` in `.env`).

`contracts/src/TrestleMainVault.sol` therefore funds
`CALLBACK_FEE_RESERVE = 0.005 ETH` at the proxy before every release and
debits it from the requesting user's reserve, so the fee can never reach
another user's money.

**The live vault was deployed before that fix and is not being redeployed** —
redeploying would orphan the 0.03 ETH another user still holds in the current
vault, and that migration has to be signed by the user. The reserve was
therefore funded once, directly at the proxy:

| | |
| --- | --- |
| Initial funding | [`0xf7608ecb…f121a`](https://base-sepolia.blockscout.com/tx/0xf7608ecb1451356f9c3d207f36cfb9d77dcb22860fb0566ae2ef76fb461f121a) — `depositTo(address)` with 0.005 ETH |
| Top-up back to the floor | [`0x7e87a40f…9cd3cb`](https://base-sepolia.blockscout.com/tx/0x7e87a40fb228ad0e5b49ed9f53f52ca0fc8b9363f716e41b2c92a7d5639cd3cb) — `depositTo(address)` with 0.0000029131212 ETH (the fee run 2's callback had already taken) |
| `proxy.reserves(vault)` now | 0.0049912390544 ETH — each callback draws its fee from the float, and the floor is 0.005 ETH |

`contracts/scripts/setup-superbridge.js` keeps that floor for any deployment —
it reads `proxy.reserves(vault)` and tops it up to 0.005 ETH if it is short:

```bash
cd contracts
set -a && . ./.env && set +a
npx hardhat run scripts/setup-superbridge.js --network baseSepolia
```

The one consequence of the live vault predating the fix: the single callback
that ran **before** the reserve was funded took its 0.000003273 ETH fee out of
the vault's own ETH. The live vault is therefore 0.0000032732832 ETH short of
the sum of the reserves it owes — a fixed, one-off residual of three
millionths of an ether, not a live leak. A vault deployed from the current
source has no such residual, and the tests assert
`address(vault).balance == sum(balances[])` after every release and refund.

### Quick Demo (3‑day deadline — no API key needed)

> The full buildathon submission — the addresses, the transaction hashes of a
> real run and the step‑by‑step demo — is in
> [`../SUBMISSION.md`](../SUBMISSION.md).

The keeper has a **simulate mode** that completes the entire auto‑topup flow without calling the Superbridge API. This is for demos and CI where the API key is not available.

```bash
cd contracts

# Dry run (no transactions sent)
npm run keeper:superbridge:simulate:dryrun

# Real transactions — completes the flow end-to-end
npm run keeper:superbridge:simulate
```

What it does:

1. **Claims** the escrowed ETH on Base
2. **Registers** the request on the Unichain settler
3. **Delivers** the ETH to the settler the way the bridge does — a plain
   transfer with no calldata, which is the only way the settler can notice it
4. **Credits** the user with `settler.deliver(requestId, fullAmount)`
5. **Settles** on the escrow with zero shortfall (`escrow.settle{value: 0}`)

The on-chain result is identical to a successful Superbridge delivery: the user is credited on Unichain, the vault reserve is correctly debited, no protocol capital is used.

> **Production note:** For real cross‑chain bridging, use `npm run keeper:superbridge -- --run` with a valid `SUPERBRIDGE_API_KEY` (request at <https://superbridge.app/contact>). The simulation mode assumes the bridge succeeds; it does not handle bridge failures or partial deliveries.

### The previous deployment (dormant, holds un‑migrated reserves)

| Contract | Chain | Address | State |
| --- | --- | --- | --- |
| `TrestleMainVault` | Base Sepolia (84532) | `0x33F04DEa7F26a7Ef5FEE9dBDbA8751CEC60bB213` | Holds the reserves of the users who have not migrated. Registered on the new vault as a migration source. |
| `TrestleCCIPBridge` | Base Sepolia (84532) | `0x92011256eB929Ee92c501c67d461B505aB8edaFC` | Dormant — the registry no longer accepts top‑ups from the receiver it points at. |
| `TrestleCCIPReceiver` | Unichain Sepolia (1301) | `0x77AF524aBE0B72D4033A1cDdA59FaCCc6E6318FE` | Dormant — it is no longer the registry's `bridgeCreditor`. |

The old vault has no `creditTopupRefund`, which is why the vault had to be
redeployed rather than re‑pointed: the escrow refunds a shortfall through
that function. The users' reserves stay in the old vault until they migrate
them themselves — see "Migrating the reserves into the new vault" below.

The frontend (`frontend/src/config/contracts.ts`), the worker
(`worker/wrangler.jsonc`, `worker/src/plugins/setForget/reactiveWorker.js`) and the
plugin manifest (`frontend/src/plugins/setForget/plugin.config.json`) all point at
these addresses.

### Verifying the deployment

`contracts/test/TrestleSuperBridgeDeployment.t.sol` forks Base Sepolia and
Unichain Sepolia and drives the **live** contracts — the wiring, the reserve
migration and the keeper's delivery path — against the addresses above:

```bash
cd contracts
export PATH="$HOME/.foundry/bin:$PATH"
set -a && . ./.env && set +a
forge test --match-path test/TrestleSuperBridgeDeployment.t.sol -vv
```

## ⚠️ Redeploy required — trust-anchor hardening

The contracts in `contracts/src/` have been hardened since the deployment above.
The changes below **cannot** be applied to a live contract, so the whole protocol
has to be redeployed before the new code is used:

| Contract | Change | Why it needs a redeploy |
| --- | --- | --- |
| `TrestleMainVault` | `originChainId` is now a constructor argument (it was the hard-coded constant `ORIGIN_CHAIN_ID = 1301`) | The guard takes the origin chain id as a constructor argument too. A mismatch made **every** callback revert with `Invalid request ID` — a silent, total stop of the system that no test covered. |
| `TrestleMainVault` | `setTopupBridge` can now be called **once only** | A re-pointable bridge let the owner route every user's reserve to a contract they controlled. |
| `TrestleMainVault` | Funds a `CALLBACK_FEE_RESERVE` (0.005 ETH) at the Reactive callback proxy before every release, debited from the requesting user's reserve | The proxy charges its callback fee *after* the callback returns. Without a pre-funded reserve the fee came out of the vault's own ETH — i.e. out of the users' reserves behind it, without debiting anyone. The live vault is funded at the proxy instead (see above). |
| `TrestleCCIPBridge` | `vault` is now **immutable** | Same reason: a re-pointable `onlyVault` gate let the owner drain users' reserves through the bridge. |
| `TrestleCCIPBridge` | `setDestinationReceiver` can now be called **once only** | The receiver is deployed *after* the bridge (it pins the bridge's address), so the address cannot be a constructor argument — but it must never be re-pointed to a contract the owner controls. |
| `TrestleCCIPReceiver` | `subAccountContract` is now **immutable** (`setSubAccountContract` is gone) | A re-pointable registry let the owner redirect every delivery's ETH to their own contract. |
| `TrestleCCIPReceiver` | New `minDeliveryBps` delivery floor (default 99%, protocol minimum 90%) | A delivery that settled far below the requested amount was accepted silently. |

### Redeploy order

The dependency graph is circular in one place (the bridge needs the receiver's
address, the receiver needs the bridge's address), so the order below is the one
that works. `npm run deploy:all` already runs it:

```
1. Unichain Sepolia  → TrestleSubAccount     (registry)
2. Lasna             → TrestleReactiveGuard   (guard, needs the registry address)
3. Base Sepolia      → TrestleMainVault       (vault, needs the guard address)
4. Base Sepolia      → TrestleCCIPBridge      (bridge, needs the vault address)
5. Unichain Sepolia  → TrestleCCIPReceiver    (receiver, needs the bridge address)
6. Base Sepolia      → setup                 (vault.setTopupBridge, bridge.setDestinationReceiver)
```

After the redeploy, update the five addresses in `frontend/src/config/contracts.ts`,
`frontend/src/plugins/setForget/plugin.config.json`, `worker/wrangler.jsonc`
(`REACTIVE_GUARD_ADDRESS`) and `worker/src/plugins/setForget/reactiveWorker.js`
(`DEFAULT_GUARD_ADDRESS`).

### Migrating the reserves into the new vault

A redeployment leaves the users' reserves in the old vault. The new vault has
a migration function for that, but the migration is necessarily **two
transactions signed by the user**:

1. The old vault's `withdraw` pays `msg.sender` — the user's own wallet. No
   contract can pull a user's funds out of the old vault on their behalf, so
   this step cannot be done for them.
2. The user sends that same ETH to the new vault with
   `migrateReserve(sourceVault, amount)`, which credits their reserve and
   records where it came from.

`migrateReserve` requires `msg.value == amount`, so a reserve can never be
credited without the ETH that backs it, and it only credits the caller, so
one user can never migrate into another's reserve. The source vault is
registered by the owner (`registerMigrationSource`), which keeps the
migration ledger honest: an unregistered source is rejected.

```solidity
oldVault.withdraw(amount);                              // the user's wallet
newVault.migrateReserve{value: amount}(oldVault, amount);
```

The owner registers the previous vault once — `deploy-mainvault.js` keeps the
previous deployment as `deployments/baseSepolia-TrestleMainVault-legacy.json`
and `setup-superbridge.js` registers it automatically. For the protocol's own
account and for a testnet walkthrough:

```bash
npm run migrate:reserve                    # moves the whole reserve
AMOUNT_ETH=0.05 npm run migrate:reserve   # moves part of it
DRY_RUN=1 npm run migrate:reserve         # prints what it would do
```

The amount and the dry run are read from the environment, not from command
line flags, because Hardhat's `run` task drops any extra argument — it
refuses the whole command with *"the argument was not consumed"*. Run the
script directly with node if you want the flags:

```bash
HARDHAT_NETWORK=baseSepolia node scripts/migrate-reserve.js --amount 0.05 --dry-run
```

Real users do the same two steps from the frontend: the Set & Forget plugin
shows the amount still sitting in the previous vault and offers a **Migrate
reserve** button, which asks the wallet for two approvals.

Users who have not migrated keep their funds safe in the old vault, but they
lose auto-topup until they migrate — the guard calls the new vault, and the
old vault's reserves are not the new vault's reserves.

### What did NOT change

`TrestleSubAccount` keeps its address and its behaviour — only its ERC‑20 spend
branch was removed (see below). The registry's `setBridgeCreditor` stays
owner-settable: a creditor can only credit balances to *active* sub-accounts, so
re-pointing it cannot move anyone's funds.

### D1 — still needed, and barely touched

**The switch to Superbridge does not take D1 out of the picture.** D1 was
never in the cross-chain money path: the reserve lives on-chain in
`TrestleMainVault.balances(user)` on Base, the operational balance lives
on-chain in `TrestleSubAccount.virtualBalances(user)` on Unichain, and the
authority to credit a user lives on-chain in the registry's `bridgeCreditor`
and the settler's `keeper`. Nothing in the money path reads or writes D1.

What D1 holds is the **configuration and the read model**: the sub-account
configuration (`sub_accounts`), the reactive subscriptions
(`reactive_subscriptions`), the top-up history (`topup_requests`,
`sub_account_events`), the callback log (`reactive_callback_logs`), the user
preferences and the configuration history (`user_preferences`,
`configuration_history`).

The switch changed **exactly one column**: `sub_accounts.main_vault_ref`, a
display-only reference to the vault a sub-account was created against. It is
re-pointed by `worker/migrations/003_setforget_vault_repoint.sql`, which
changes no funds and no authority — it only stops the API from telling a user
their reserve lives in a vault it no longer does. The users' reserves stay in
the previous vault until they migrate them themselves.

The keeper deliberately keeps its in-flight bridges in a local JSON file
(`SUPERBRIDGE_STATE_FILE`) rather than in D1: the state is small, it belongs
to the one machine that signs the bridge transactions, and a shared database
would only give two keepers a way to disagree about which request is already
in flight.

`worker/test/migrations.test.js` covers the migration: that it runs on a fresh
database, that it re-points the rows naming the previous vault and leaves the
others alone, and that it names that vault exactly. The full answer is in
[`contracts/SUPERBRIDGE.md`](contracts/SUPERBRIDGE.md#7-what-d1-is-and-is-not-used-for).

### Other behaviour changes in this revision

- **The registry tracks native coin only.** `spend(..., token)` used to transfer
  from the contract's *pooled* ERC‑20 balance, so any user (or any user's
  operator) could spend tokens that belonged to somebody else. Token spends now
  revert with `Token spends are not supported`; the `token` argument is kept so
  the ABI stays stable.
- **The guard's daily refill counter survives configuration changes.** It used to
  be reset on every `updateSubscription` and on every `pauseSubscription`, so a
  user could buy a fresh daily allowance by pausing and resuming or by nudging
  the cooldown by a second. It now only rolls over with the day.
- **The guard has a cooldown ceiling** (`maxCooldownPeriod`, default and maximum
  7 days). The owner may still *stop* a top-up (its kill switch) but can no
  longer freeze a user's auto-topup with an enormous cooldown, and it can no
  longer *resume* one — only the user can.
- **The owner cannot destroy a user's in-flight top-up.** `expireRequest` is now
  the user's own action; the owner may only expire a request that is already
  past its expiry window. The daily top-up allowance is consumed when the
  top-up is actually *released*, so recording a request no longer burns it.
- **A recorded request is only a hint.** The amount the guard sends with the
  callback is authoritative. A pinned amount used to make the callback revert
  with `Amount mismatch` and destroy the user's top-up for that cycle.
- **The bridge clears the pool's WETH allowance** after every swap and moves
  its `feeReserve` to real capital (`depositFeeReserve` / `withdrawFeeReserve`)
  that can cover a CCIP fee drifting above the quote.
- **The receiver credits the whole swap output and enforces a delivery floor.**
  A delivery below `minDeliveryBps` (99% by default, 90% protocol minimum) of
  the requested amount is rejected instead of silently crediting the user a
  fraction of what they paid for; the unspent USDC of a partially filled swap
  is refunded to the user. Because the requested amount is denominated in ETH
  at the *source* market, the floor is a price-match check between the two
  pools — see "Testnet notes" below for what that means for the current
  testnet pair.

### Explorer verification

Every contract that holds user money is source‑verified on the explorer of the
chain it lives on, with the compiler the deployment used
(`solc 0.8.37+commit.f401782d`, `evmVersion cancun`, optimizer on with
`runs: 200`, `viaIR: true`).

**The live Superbridge path** — the vault, the escrow and the settler:

| Contract | Chain | Explorer | Proof |
| --- | --- | --- | --- |
| `TrestleMainVault` | Base Sepolia | [base‑sepolia.blockscout.com](https://base-sepolia.blockscout.com/address/0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a#code) · [Sourcify](https://repo.sourcify.dev/contracts/full_match/84532/0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a/) | Fully verified · **exact match** (creation + runtime) |
| `TrestleSuperBridgeEscrow` | Base Sepolia | [base‑sepolia.blockscout.com](https://base-sepolia.blockscout.com/address/0xB8d1dE2A292eeB8d2aEF27D5294cD077F007e9c4#code) · [Sourcify](https://repo.sourcify.dev/contracts/full_match/84532/0xB8d1dE2A292eeB8d2aEF27D5294cD077F007e9c4/) | Fully verified · **exact match** (creation + runtime) |
| `TrestleSuperBridgeSettler` | Unichain Sepolia | [unichain-sepolia.blockscout.com](https://unichain-sepolia.blockscout.com/address/0xC878166Bc446cb6Db91Dc55e9CcD1405834bc06B#code) · [Sourcify](https://repo.sourcify.dev/contracts/full_match/1301/0xC878166Bc446cb6Db91Dc55e9CcD1405834bc06B/) | Fully verified · **exact match** (creation + runtime) |
| `TrestleReactiveGuard` | Lasna Testnet | [lasna.reactscan.net](https://lasna.reactscan.net/address/0x6A08C1eE8102B41935a758b5E3093b075113E615) (renders Sourcify) · [Sourcify](https://repo.sourcify.dev/contracts/partial_match/5318007/0x6A08C1eE8102B41935a758b5E3093b075113E615/) | **Runtime match** — identical bytecode apart from the metadata hash (see below) |
| `TrestleSubAccount` | Unichain Sepolia | [unichain-sepolia.blockscout.com](https://unichain-sepolia.blockscout.com/address/0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740#code) · [Sourcify](https://repo.sourcify.dev/contracts/full_match/1301/0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740/) | Fully verified · **exact match** |

The exact standard‑JSON inputs that reproduce the deployed contracts are
committed, so the verification is reproducible rather than a claim:

- `contracts/standard-json-TrestleMainVault.deployed.json`
- `contracts/standard-json-TrestleSuperBridgeEscrow.deployed.json`
- `contracts/standard-json-TrestleReactiveGuard.deployed.json`
- `contracts/verification/TrestleMainVault.deployed.sol` — the vault's exact
  deployed source
- `contracts/verification/TrestleReactiveGuard.reconstructed.sol` — the
  guard's reconstructed source
- `contracts/verification/README.md` — how to re‑run the verification

**The previous (CCIP) path**, left in place and still verified:

| Contract | Chain | Explorer | Verified source |
| --- | --- | --- | --- |
| `TrestleMainVault` (previous) | Base Sepolia | [sepolia.basescan.org](https://sepolia.basescan.org/address/0x33F04DEa7F26a7Ef5FEE9dBDbA8751CEC60bB213#code) | Standard‑JSON input |
| `TrestleCCIPBridge` | Base Sepolia | [sepolia.basescan.org](https://sepolia.basescan.org/address/0x92011256eB929Ee92c501c67d461B505aB8edaFC#code) | Standard‑JSON input |
| `TrestleCCIPReceiver` | Unichain Sepolia | [unichain-sepolia.blockscout.com](https://unichain-sepolia.blockscout.com/address/0x77AF524aBE0B72D4033A1cDdA59FaCCc6E6318FE#code) · [Sourcify](https://repo.sourcify.dev/contracts/full_match/1301/0x77AF524aBE0B72D4033A1cDdA59FaCCc6E6318FE/) | Flattened source + exact match |

Notes:
- Base Sepolia uses the **Etherscan V2 unified API** (`https://api.etherscan.io/v2/api?chainid=84532`).
  The legacy per‑chain endpoint `api-sepolia.basescan.org/api` now returns `NOTOK`.
- Unichain Sepolia's Blockscout verifies **asynchronously**; a submission returns a GUID and the
  source is attached only after the queue drains, so `getsourcecode` can still return an empty
  source immediately after submitting.
- Lasna's Reactscan explorer has no Etherscan‑style API — it renders contract sources straight
  from Sourcify (chain id `5318007`), so the guard is published there. `scripts/verify-all.js`
  calls the Sourcify v2 endpoint (`POST /v2/verify/{chainId}/{address}`) directly — the same API
  Hardhat 3's `hardhat-verify` plugin uses — and reports the `exact_match` proof.
- **Why the guard is a runtime match and not an exact one.** The live guard was
  deployed from a working tree that was never committed, so its source text is
  not recoverable: comments and whitespace differ from every file in the
  repository, and those differences change the metadata hash even though they
  change no byte of the compiled code. The reconstruction in
  `contracts/standard-json-TrestleReactiveGuard.deployed.json` compiles to a
  runtime bytecode with **zero** differing bytes outside the immutable slots
  and the metadata block. It is commit `855f088`'s guard plus the two changes
  the deployment actually made: the callback payload is built with
  `abi.encodeWithSignature` (the Reactive callback proxy prepends a 4‑byte
  selector, so a plain `abi.encode` would decode to the wrong values) and
  `CALLBACK_GAS_LIMIT` is 1 500 000 rather than 250 000.

## Zero‑Protocol‑Capital Self‑Service

The protocol never holds capital and never configures a user's settings. Every
action below is signed by the user's own wallet:

| Action | Contract | Function |
| --- | --- | --- |
| Open the sub‑account | `TrestleSubAccount` | `createSubAccount(mainVault, threshold, target, cooldown, maxDaily)` — permissionless, keyed to `msg.sender` |
| **Change threshold / target / cooldown / daily cap** | `TrestleSubAccount` | `updateConfig(newThreshold, newTarget, newCooldown, newMaxDaily)` — the caller's own sub‑account only |
| Turn the sub‑account on / off | `TrestleSubAccount` | `activate()` / `deactivate()` — the caller's own sub‑account only |
| Fund the operational wallet | `TrestleSubAccount` | `depositTopUp()` — payable, credits `virtualBalances[msg.sender]` |
| Fund the cross‑chain reserve | `TrestleMainVault` | `depositFor(user)` — payable, credits `balances[user]` |
| Withdraw unused funds | `TrestleMainVault` / `TrestleSubAccount` | `withdraw(amount)` — only the owner of the funds |
| Set the daily top‑up cap | `TrestleMainVault` | `setMyDailyRequestLimit(limit)` |
| Register + subscribe | `TrestleReactiveGuard` | `registerSubAccount(user)`, `setupSubscription(user, maxDailyRefills, cooldown)` |
| Pause / resume | `TrestleReactiveGuard` | `pauseSubscription(user)`, `updateSubscription(user, active, maxDailyRefills, cooldown)` |
| Delegate an operator | `TrestleSubAccount` | `setOperator(operator, allowed)` — the user's own choice; the protocol owner is never one |

Everything that remains owner‑only is protocol‑level wiring that is done once per
deployment and is not part of any user's workflow: `setTopupBridge` (which bridge
the vault uses — **once only**), `setDestinationReceiver` (which receiver the
bridge sends to — **once only**), `setBridgeCreditor` (which receiver may credit
the registry), `setCallbackRecipient` (which Base vault receives the reactive
callback) and the protocol ceilings (`setLimits`, `setMaxDailyRefillsLimit`,
`setMinCooldownPeriod`, `setMaxCooldownPeriod`, `setMaxDailyRequestsLimit`). The
owner can also force‑deactivate a sub‑account (`deactivateFor`) as a safety
switch, but can never move a user's funds, re‑point a trust anchor, or raise a
user's own limits. The vault's bridge, the bridge's vault and the receiver's
registry are immutable or one‑shot precisely so that "configuration" can never
become "drain".

### In the UI

The plugin's **Configuration Management** tab writes the settings **on-chain**
first — `updateConfig` on the Unichain registry, `setMyDailyRequestLimit` on the
Base vault and `updateSubscription` on the Lasna guard — and only then mirrors
them into the worker's off‑chain index. The worker's database is an index for
the UI, never the source of truth for what triggers a refill. A sub‑account card
carries a **Settings** button that opens this editor, and a paused guard
subscription stays paused when the settings are saved.

#### Verified live

A brand‑new address that had never touched the protocol
(`0x55ee9745F3d8cC4022818d5F75e8250A88222D27`, *not* the deployer) completed the
whole flow by itself: `createSubAccount` → `depositFor` → `setMyDailyRequestLimit`
→ `updateConfig` → `depositTopUp` → `registerSubAccount` → `setupSubscription` →
`spend` (which emitted `LowBalanceDetected`). Every receipt was signed by that
address, and the resulting on‑chain state was its own (threshold 0.001 ETH,
target 0.003 ETH, cooldown 600 s, daily cap 5).

A refill is paid from the requesting user's own reserve: `releaseTopup` debits
`balances[subAccount]` and forwards the amount plus the CCIP fee to the bridge, so
one user's reserve can never fund another user's refill.

### Testnet notes (Base Sepolia ↔ Unichain Sepolia)

The two testnet AMM markets are not arbitraged against each other: the Base
Sepolia WETH/USDC pool quotes ~5,900 USDC per ETH while the Unichain Sepolia
pool quotes ~30,000 USDC per ETH. A cross-chain top-up therefore converts the
user's ETH into USDC at the source price and back into ETH at the destination
price, so the amount credited on Unichain is the destination-market value of
what was bridged — it may be more or less than the requested amount:

- `TrestleCCIPBridge` swaps the incoming ETH with an exact-input swap bounded by
  `MAX_SQRT_RATIO - 1` (a zero price limit is rejected by Uniswap V3 with
  `SPL`) and enforces a slippage floor, `minUsdcPerEth`, that the owner can
  lower when the source market trades below it.
- `TrestleCCIPReceiver` sells the USDC it received with an exact-input swap and
  credits the ETH it actually bought. It never demands a fixed output, because
  reverting would strand the whole CCIP message. The **whole** output is
  credited to the user: anything beyond the request belongs to them rather than
  being stranded in the receiver (`requestSurplusWeth` now records what was
  credited *beyond* the request), and the USDC a partially filled swap did not
  sell is refunded to them in the same delivery.
- A delivery that settles below `minDeliveryBps` (99% by default, 90% protocol
  minimum) of the requested amount is rejected with `Delivery below floor`. The
  floor is effectively a **price-match check** between the two pools: the
  requested amount is denominated in ETH at the source market, so it can only
  be delivered as ETH at the destination market when the two agree.
- On a chain pair whose two markets agree (mainnet), the credited amount is the
  requested amount minus the CCIP fee and the AMM fee tier.

> ⚠️ **The current testnet pair cannot pass the floor.** The Base and Unichain
> Sepolia pools are roughly 5× apart, so a delivery settles at ~20% of the
> request and is rejected. Before using the redeployed contracts on these
> pools, either point the bridge and the receiver at price-matched pools or
> seed the Unichain pool at the Base price. A rejected delivery is *not* free:
> the user's reserve is debited when the CCIP message is dispatched, so a
> failed delivery has to be compensated by the protocol with
> `vault.depositFor{value: …}(user)`. See "⚠️ Redeploy required" above.

The deployed Unichain Sepolia pool also rejects the canonical
`MIN_SQRT_RATIO + 1` limit with `SPL`, so the receiver derives its price limit
from the pool's current price instead.

## Features

### Per‑User Configuration
- **Threshold & Target**: Each user can set their own balance threshold and target top‑up amount
- **Cooldown Period**: Configurable cooldown between spend attempts
- **Max Daily Spends**: User‑specific daily spend limits
- **Guard Subscriptions**: Per‑user refill request limits and cooldowns

### Core Contracts

#### TrestleSubAccount.sol
- Manages user sub‑accounts and their configurations
- Handles spend requests, top‑ups, and balance monitoring
- Supports cross‑chain bridge creditor integration

#### TrestleReactiveGuard.sol
- Watches sub‑account low‑balance events
- Requests authenticated callbacks to destination vaults
- Enforces daily refill limits and cooldown periods

#### TrestleCCIPBridge.sol
- Facilitates native ETH top‑ups across chains
- Manages bridge funding and fee reserves

#### TrestleMainVault.sol
- Main vault contract for receiving top‑up callbacks
- Configures reactive callback proxy and guard sender
- `migrateReserve(sourceVault, amount)` — credits a reserve moved in from a previous vault deployment; the ETH must accompany it, and only the caller is credited
- `registerMigrationSource(sourceVault)` — owner‑only; registers a previous vault as a valid migration source

#### TrestableCCIPReceiver.sol
- Receives CCIP messages for cross‑chain top‑ups
- Converts USDC to native ETH and credits sub‑accounts

#### TrestleSuperBridgeEscrow.sol
- Escrows a pending top‑up on Base and refunds what the bridge did not deliver
- Implements the same `ITopupBridge` interface as the CCIP bridge, so the vault needs no change

#### TrestleSuperBridgeSettler.sol
- Receives the native ETH that Superbridge delivers on Unichain and credits the user's sub‑account
- Only ever forwards ETH it actually received, so a compromised keeper cannot mint credit

### Scripts

The following scripts are provided for deployment and configuration:

#### Deployment Scripts (`scripts/`)
- `deploy-all.js` – Deploys all contracts in the correct order
- `deploy-subaccount.js` – Deploys TrestleSubAccount
- `deploy-mainvault.js` – Deploys TrestleMainVault
- `deploy-ccipbridge.js` – Deploys TrestleCCIPBridge
- `deploy-ccipreceiver.js` – Deploys TrestleCCIPReceiver
- `deploy-reactiveguard.js` – Deploys TrestleReactiveGuard
- `deploy-superbridge-settler.js` – Deploys TrestleSuperBridgeSettler on Unichain Sepolia
- `deploy-superbridge-escrow.js` – Deploys TrestleSuperBridgeEscrow on Base Sepolia

#### Configuration Scripts (`scripts/`)
- `setup-unichain.js` – Configures sub‑account on Unichain Sepolia
- `setup-baseSepolia.js` – Configures Base Sepolia contracts
- `setup-lasna.js` – Configures Lasna testnet contracts
- `setup-superbridge.js` – Wires the Superbridge escrow and settler together, and registers the previous vault as a migration source

#### Migration Scripts (`scripts/`)
- `migrate-reserve.js` – Moves the caller's own reserve from the previous vault into the current one, in the two transactions the migration requires

#### Keeper Scripts (`scripts/`)
- `superbridge-keeper.js` – Drives the Superbridge API: claims the escrowed ETH, registers the user on the settler, starts the bridge and reports the delivery back

### Environment Variables

#### Global Defaults (`.env`)
```bash
# Base Sepolia Configuration
BASE_SEPOLIA_RPC=https://sepolia.base.org
PRIVATE_KEY=your_private_key_here
VAULT_FUNDING_WEI=14000000000000000          # 0.014 ETH
BRIDGE_FEE_FUNDING_WEI=1000000000000000      # 0.001 ETH
CCIP_FEE_RESERVE_WEI=100000000000000         # 0.0001 ETH
CCIP_DESTINATION_GAS_LIMIT=1500000
MAX_DAILY_REFILLS=10

# Unichain Sepolia Configuration
UNICHAIN_SEPOLIA_RPC=https://sepolia.unichain.org

# Lasna Testnet Configuration
LASNA_TESTNET_RPC=https://rpc.testnet.reactivenetwork.org
ORIGIN_CHAIN_ID=1301

# Reactive Guard & Callback
REACTIVE_CALLBACK_PROXY_BASE_SEPOLIA=0x476F44b11F5C942c58f4c8E3d0300E5710743585
REACTIVE_GUARD_ADDRESS=0x6A08C1eE8102B41935a758b5E3093b075113E615

# Sub‑Account Configuration
SUBACCOUNT_THRESHOLD_WEI=1000000000000000        # 0.000001 ETH
SUBACCOUNT_TARGET_WEI=10000000000000000         # 0.00001 ETH
SUBACCOUNT_COOLDOWN_SECONDS=300
SUBACCOUNT_MAX_DAILY_SPENDS=10
SUBACCOUNT_OPERATOR_ADDRESS=0x9280b24542a52cEE54a78dB65A497D8BeC4BAB94
```

#### Per‑User Overrides
```bash
# Example: Override settings for specific users
SUBACCOUNT_THRESHOLD_WEI_0x9280b24542a52cEE54a78dB65A497D8BeC4BAB94=2000000000000000
SUBACCOUNT_TARGET_WEI_0x9280b24542a52cEE54a78dB65A497D8BeC4BAB94=20000000000000000
MAX_DAILY_REFILLS_0x9280b24542a52cEE54a78dB65A497D8BeC4BAB94=5
```

### Development & Testing

#### Toolchain
The contract package uses **Hardhat 3** (`hardhat`, `hardhat-ethers`, `hardhat-verify`,
`hardhat-foundry`) on Node 24. Hardhat 3 is ESM‑first, so `contracts/package.json` declares
`"type": "module"` and every script under `contracts/scripts/` is an ES module that opens an
explicit network connection (`await hre.network.create()`). The compiler settings are unchanged
(`solc 0.8.37`, `viaIR`, optimizer runs `200`, `evmVersion cancun`), so the compiled bytecode is
identical to the already‑deployed contracts.

#### Testing
```bash
# Run Foundry tests
forge test

# Check formatting
forge fmt --check

# Run Hardhat tests
npm test
```

#### Deployment
```bash
# Deploy to Base Sepolia
npm run deploy:baseSepolia

# Deploy to Unichain Sepolia
npm run deploy:unichainSepolia

# Deploy to Lasna Testnet
npm run deploy:lasna

# Deploy all contracts
npm run deploy:all
```

#### Configuration
```bash
# Configure Unichain sub‑account
subACCOUNT_OPERATOR_ADDRESS=0x9280b24542a52cEE54a78dB65A497D8BeC4BAB94
npm run setup:unichainSepolia

# Configure Base Sepolia contracts
npm run setup:baseSepolia

# Configure Lasna contracts
npm run setup:lasna
```

#### Explorer verification
```bash
# Verify the deployed contracts on each chain's explorer.
# Constructor arguments are read from contracts/deployments/*.json, so they always
# match the addresses that are actually live on-chain.
cd contracts
npx hardhat run scripts/verify-all.js --network baseSepolia      # Etherscan V2
npx hardhat run scripts/verify-all.js --network unichainSepolia  # Blockscout (async queue)
npx hardhat run scripts/verify-all.js --network lasnaTestnet     # Sourcify v2 (Reactscan)
```

## How It Works

### 1. Account Creation
1. **Sub‑Account Deployment**: `TrestleSubAccount` contract is deployed on Unichain Sepolia
2. **User Initialization**: Deployer creates a sub‑account configured with threshold, target, cooldown, and max daily spends
3. **Bridge Creditor Setup**: `TrestleCCIPReceiver` is authorized to credit the sub‑account

### 2. Guard Subscription
1. **Guard Deployment**: `TrestleReactiveGuard` watches the sub‑account contract for low‑balance events
2. **Origin Configuration**: Guard is configured to monitor the sub‑account contract on Unichain Sepolia
3. **Subscription Setup**: User subscribes to refill requests with daily limits

### 3. Cross‑Chain Flow
1. **Low Balance Detection**: User spends from sub‑account, balance falls below threshold
2. **Event Emission**: `LowBalanceDetected` event is emitted by `TrestleSubAccount`
3. **Guard React**: `TrestleReactiveGuard` detects the event and requests a callback
4. **CCIP Callback**: Callback is sent to Base Sepolia via CCIP
5. **Vault Funding**: `TrestleMainVault` receives native ETH and credits the sub‑account

#### Full path, step by step
The six hops the flow actually makes, with the live contract responsible for each:

| # | Hop | Contract | What happens |
| --- | --- | --- | --- |
| 1 | Unichain → Lasna | `TrestleSubAccount` | `spend()` drops the user's balance below `threshold` and emits `LowBalanceDetected` |
| 2 | Lasna → Base | `TrestleReactiveGuard` | `react()` matches the log, computes `refillAmount = target - currentBalance` and requests a callback to `callbackRecipient` with `CALLBACK_GAS_LIMIT` |
| 3 | Reactive → Base | Reactive callback proxy → `TrestleMainVault` | `releaseTopup()` verifies the request id, quotes the CCIP fee, and debits `refill × 1.01 + fee` from **the requesting user's own reserve** |
| 4 | Base → Base | `TrestleCCIPBridge` | `sendTopup()` wraps ETH to WETH, swaps to USDC in the Base Uniswap V3 pool and sends it over CCIP with the destination gas limit |
| 5 | Base → Unichain | CCIP | The off‑ramp releases the USDC to `TrestleCCIPReceiver` and calls `ccipReceive` |
| 6 | Unichain | `TrestleCCIPReceiver` → `TrestleSubAccount` | The receiver swaps USDC to WETH, unwraps it and calls `receiveTopUpFromBridge()`, crediting the user's virtual balance |

#### Deployment gotchas learned on testnets
- **The CCIP router is chain‑specific.** `TrestleCCIPReceiver` stores the router as an
  `immutable` and only accepts `ccipReceive` from it. Base Sepolia's router is
  `0xD3b06cEbF099CE7DA4AcCf578aaebFDBd6e88a93`; Unichain Sepolia's is
  `0x5b7D7CDf03871dc9Eb00830B027e70A75bd3DC95`. Pointing the receiver at the wrong one
  makes every delivery revert with `Only router` and can never be patched.
  - Do **not** use `0x6dFD89Ff6bDa2EA420Dfe6Cc57E7e1F9cf610925`: that is Unichain's CCIP
    **cursed** contract. It has code, it is called *by* the router, and it never calls
    the receiver — so a mere "does it have code?" check is not enough.
  - `deploy-ccipreceiver.js` now refuses to deploy unless the configured address
    implements the router's `ccipSend()` **and** `getFee()` selectors on the target
    network, which rejects both the other chain's router and the cursed contract.
  - The router that calls `ccipReceive` is the one that owns `routeMessage()`; that is
    the address the receiver must be bound to.
- **A failed CCIP delivery is not proof of an out‑of‑gas failure.** Read the receipt's
  revert data, not just `gasUsed`: a reverted `ccipReceive` consumes the gas of the
  whole delivery, so the gas figure looks like a limit problem while the real cause is
  a different revert entirely.
- **A Uniswap V3 pool reports the output token as a NEGATIVE delta.** `swap()` returns
  the pool's balance deltas, so for `zeroForOne = true` the token paid in is positive
  and the token paid out is negative. Trusting the sign of the returned amount silently
  yields zero. The receiver therefore measures the WETH it actually received from its
  own balance instead of reading the return value, and the test mock reproduces the
  real sign convention so this class of bug cannot hide behind a fake pool again.
- **The vault only spends the requesting user's reserve.** A refill needs
  `refill × 1.01 + CCIP fee` in that user's own balance; the protocol never
  contributes capital.
- **The destination gas limit must cover the whole destination path.** The receiver
  swaps, unwraps and credits in one call, so it needs materially more than a plain
  token transfer (currently `1_500_000`).

#### Verified end‑to‑end delivery (Unichain Sepolia ⇄ Base Sepolia)

The full flow was driven live and confirmed on both chains:

| Step | Evidence |
| --- | --- |
| Spend drops the balance below threshold | `0x11ed3fcb…` on Unichain — `LowBalanceDetected` |
| Guard requests the Base callback | Lasna `TopupCallbackRequested` |
| Vault releases the user's reserve | Base `TopUpReleased` — `0x4c2fcf21…` |
| Bridge dispatches over CCIP | message `0xedc205df4c57e14c072261c428e7314a12eb4ac23dde9ef667cf23a504f9cb02` |
| CCIP delivery executes | receipt `0x83a0c714b8f22bd5ee9cb2d63b8142e6f946069837897db657209c8e8ad01730` (status `0x1`) |
| Receiver settles the top‑up | `TopupReceived` from `0x77AF524aBE0B72D4033A1cDdA59FaCCc6E6318FE` |
| Registry credits the user | `TopUpReceived` + `BalanceFunded` on `0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740` |
| Replay protection | `consumedMessageIds` and `consumedRequestIds` both `true` |
| User can spend the credit | `spend()` succeeded against the credited balance |

The delivery settled `408,762,263,678,509` wei of native ETH against a requested
`1,926,100,000,000,000` wei, because the two testnet pools price ETH very differently
(Base Sepolia ≈ 6,358 USDC/ETH, Unichain Sepolia ≈ 30,160 USDC/ETH). The bridge's 1%
buffer absorbs the fee and the spread on the *source* leg, but the destination leg
converts the same USDC at the destination pool's own price, so the ETH actually
delivered is lower than the ETH requested.

That run was made against the **previous** deployment, which capped the delivery at
the requested amount and kept any surplus in the receiver. The current code
behaves differently in two ways:

- The **whole** output is credited to the user, so nothing is stranded in the
  receiver (`requestSurplusWeth` now records what was credited *beyond* the
  request).
- A delivery that settles that far below the request is **rejected** with
  `Delivery below floor`. `408,762,263,678,509` wei is ~21% of the requested
  amount, well under the 90% protocol minimum, so the same run against the
  redeployed contracts would fail loudly instead of quietly crediting the user
  a fifth of what they paid for.

A rejected delivery is not free, though: the user's reserve is debited when the
CCIP message is dispatched on the source chain, and a destination-side revert
does not undo that debit. The protocol has to compensate a short-failed top-up
with `vault.depositFor{value: …}(user)`, or the two pools have to be
price-matched so the floor passes in the first place.

## Architecture

### Contract Relationships
```
User (EOA) → TrestleSubAccount (Unichain Sepolia)
                     ↓
                 LowBalanceDetected Event
                     ↓ (Reactive System)
           TrestleReactiveGuard (Lasna)
                     ↓
                 Request Callback
                     ↓ (CCIP)
           TrestleCCIPBridge (Base Sepolia)
                     ↓
                 TrestleMainVault (Base Sepolia)
                     ↓
                Native ETH Top‑up
                     ↓
               TrestleSubAccount (Unichain Sepolia)
```

### Data Flow
1. **On‑Chain**: Smart contracts handle all logic and state
2. **Off‑Chain**: Frontend provides user interface and wallet integration
3. **Bridge**: CCIP enables cross‑chain communication
4. **Subscription**: Reactive System manages event subscriptions

## Security Considerations

### 1. Access Control
- All configuration changes require user wallet signature
- `updateConfig()` and `updateSubscription()` are only callable by the sub‑account owner
- Guard subscriptions are tied to specific addresses

### 2. Parameter Validation
- Contract code validates all thresholds, targets, cooldowns, and limits
- Minimum threshold prevents abuse
- Maximum daily limits prevent excessive requests

### 3. Network Isolation
- Guard only subscribes to events on the configured origin chain
- No cross‑RPC reads (each script uses its network\'s RPC)
- Clear separation between different testnet environments

## Future Enhancements

### 1. Multi‑User Support
- Extend to support multiple users per sub‑account
- Role‑based access control
- Multi‑signature configurations

### 2. Advanced Configuration
- Time‑based threshold adjustments
- Dynamic target calculation
- Integration with external price feeds

### 3. Extended Guard Features
- Conditional subscription rules
- Event filtering
- Custom callback recipients

## Support

For support, questions, or feature requests:
- **GitHub Issues**: [Trestle-DeFi/trestle-setforget-contracts](https://github.com/Trestle-DeFi/trestle-setforget-contracts)
- **Telegram**: [trestleDeFi](https://t.me/trestleDeFi)
- **Website**: [https://trestle.website](https://trestle.website)

## License

This project is part of the Reactive Omni Buildathon. See individual contract files for specific licenses.
