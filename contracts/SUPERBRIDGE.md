# Set & Forget over Superbridge — native ETH top-ups

> **Buildathon submission:** the deployed addresses, the transaction hashes of
> a real end-to-end run and the step-by-step demo are in
> [`../SUBMISSION.md`](../SUBMISSION.md).

> **⚠️ Demo deadline: 3 days.** If you need a working end-to-end demo **without waiting for a Superbridge API key**, use the keeper's simulate mode:
>
> ```bash
> cd contracts
> npm run keeper:superbridge:simulate:dryrun  # dry run
> npm run keeper:superbridge:simulate          # real tx, completes flow
> ```
>
> This completes the full auto-topup flow on-chain (claim → register → deliver → settle) without calling the Superbridge API. See [§10. Demo mode](#10-demo-mode-no-api-key-required) for details.

This document describes the Superbridge top-up path: the user's own reserve
on Base Sepolia is bridged as **native ETH** to Unichain Sepolia, with no
Uniswap swap and no USDC round trip.

The CCIP path (`TrestleCCIPBridge` + `TrestleCCIPReceiver`) is still in the
repository and still works. The Superbridge path is **additive**: it uses the
same vault and the same registry, and the two never run at the same time,
because `TrestleMainVault.setTopupBridge` can be called only once.

---

## 1. Why the flow is split in two

Superbridge is an **off-chain HTTP API**. A contract on Base cannot call it,
so the cross-chain leg cannot be an on-chain transaction in the way CCIP was:

```
CCIP:      vault → (on-chain swap) → (on-chain CCIP message) → receiver → user
Superbridge: vault → escrow → [ keeper talks to the HTTP API ] → settler → user
```

The on-chain part therefore ends at an **escrow** that holds the ETH, and an
off-chain **keeper** picks it up, drives the Superbridge API and reports back
what was actually delivered.

There is a second reason for the split. A native-ETH bridge carries **no
calldata**: the ETH arrives on Unichain as a plain transfer, with nothing in
it that says whose top-up it is. The keeper closes that gap by registering the
expected user on the settler *before* any ETH moves, and then reporting the
amount that actually arrived.

---

## 2. The contracts

| Contract | Chain | Role |
|----------|-------|------|
| `TrestleSuperBridgeEscrow` | Base Sepolia (84532) | Holds the ETH for a pending top-up, refunds what the bridge did not deliver |
| `TrestleSuperBridgeSettler` | Unichain Sepolia (1301) | Receives the bridged ETH and credits it to the right user's sub-account |
| `TrestleMainVault.creditTopupRefund` | Base Sepolia (84532) | The refund channel the escrow uses to put a shortfall back into the user's reserve |

### The escrow

`TrestleSuperBridgeEscrow` implements the vault's existing `ITopupBridge`
interface, so the vault needs **no change at all** to use it — `setTopupBridge`
accepts it unchanged.

* `sendTopup(requestId, destination, amount)` — called by the vault. It
  escrows `msg.value` and records who the top-up is for. The amount above the
  top-up itself is the *fee reserve*.
* `claim(requestId)` — the keeper takes the top-up amount (and nothing else)
  so it can be bridged. One-shot per request.
* `settle(requestId, deliveredAmount)` — the keeper reports what the bridge
  delivered. The shortfall has to come back with the call (`msg.value`), and it
  is credited to the user's own reserve.
* `refund(requestId)` — for a bridge that never started: the top-up goes back
  to the user's reserve. A request that was never claimed is still in the
  escrow and needs no ETH back; a claimed one has to come back from the
  keeper first.

Trust anchors, both **immutable** because a re-pointable slot would let the
owner drain users' reserves:

* `vault` — only this contract may escrow.
* `destinationSettler` — the Unichain address the ETH is bridged to.

`keeper` and `bridgeFee` are owner-settable, so the keeper key can be rotated
without redeploying.

`totalOwed` counts the ETH the escrow is holding for somebody: the top-ups
that have not been bridged yet and the fee reserves of the requests that have
not settled. `withdrawFees` can only take what is left over, so the owner can
never sweep a pending top-up or a pending fee reserve.

### The settler

`TrestleSuperBridgeSettler` receives plain ETH and forwards it to the registry.

* `register(requestId, subAccount, expectedAmount)` — the keeper fixes the
  user *before* the ETH moves.
* `deliver(requestId, actualAmount)` — the keeper reports what arrived. The
  settler forwards exactly that, and never more than its own balance.
* `receive()` — every arriving wei is counted in `totalReceived`.

Trust anchors:

* `subAccountContract` — **immutable**. This is the registry that holds the
  users' balances; a re-pointable slot would send every delivery's ETH to an
  address the owner controls.
* `sourceEscrow` — **owner-settable**, and informational only. The settler
  cannot read the source chain, so it never authorises anything on its own.
  It is set after the escrow is deployed, because the escrow pins the settler
  as an immutable and the two contracts cannot both name each other in their
  constructors.

### The refund channel

`TrestleMainVault.creditTopupRefund(subAccount, amount)` is callable **only by
the configured bridge**. It puts a shortfall back into the reserve of the user
the top-up was for.

The old CCIP path could not use it: a CCIP delivery either arrives or the
destination transaction reverts, and a revert on the destination chain does not
undo the debit on the source chain. The Superbridge path settles off-chain, so
the keeper can report the shortfall and the user's money can be made whole.

**The ETH goes back with the credit.** The call is payable and the vault
checks `msg.value == amount`, so a reserve is never credited without the ETH
that backs it. Crediting a reserve without the ETH would make the vault's
balances promise more than it holds, and the next withdrawal would eat into
another user's reserve.

**The refund is in full, not at a floor.** The CCIP path accepted a delivery
down to 90% of the request (`minDeliveryBps = 9600` on the receiver, 90% as the
protocol minimum). The Superbridge path refunds *every* wei the bridge did not
deliver, so the user is out only the 1% bridge buffer and the bridge fee.

---

## 3. The keeper: the trust anchor

The keeper is a hot key. It signs the transaction Superbridge asks for, so it
cannot be a contract. It is the only address that may claim escrowed ETH and
the only one that may name the user a delivery is credited to.

What it **can** do:

* choose which pending request to bridge, and in which order;
* name the user a delivery is credited to;
* report any delivered amount it likes.

What it **cannot** do:

* **mint credit.** The settler only forwards ETH it actually received
  (`actualAmount <= totalReceived`), so a keeper cannot credit more than the
  bridge delivered.
* **keep a shortfall.** `settle` requires the difference to be returned in
  `msg.value` before the refund is credited, so a shortfall cannot be written
  off.
* **take another user's escrow.** `claim` hands out exactly one request's
  top-up amount.
* **take the fee reserve.** The fee reserve is never paid out to the keeper.

The keeper is therefore a *liveness* dependency, not a *solvency* one: if it
goes away, top-ups stall, but no user's reserve can be stolen and no credit can
be fabricated. It should still be run by the protocol, because a keeper that
acts maliciously can deny service or credit the wrong user (which the settler
would allow, since it trusts the keeper's registration).

---

## 4. The full flow

```
Unichain        Lasna           Base Sepolia                     Unichain
────────        ─────           ────────────                     ────────
spend()
  └─ LowBalanceDetected
        └─ react() ──▶ requestCallback ──▶ vault.releaseTopup()
                                                ├─ debit the user's reserve
                                                └─ escrow.sendTopup{value} ──▶ ETH escrowed

                                                   keeper.claim()          ← ETH to the keeper
                                                   keeper.register()        ────────────▶ expectation recorded
                                                   keeper → Superbridge API
                                                                                  │
                                                                                  ▼
                                                              settler.receive() ◀── ETH arrives (no calldata)
                                                              settler.deliver() ──▶ registry.receiveTopUpFromBridge()
                                                                                          └─ user credited

                                                   keeper.settle{value: shortfall}
                                                └─ escrow → vault.creditTopupRefund() ──▶ shortfall back to the reserve
```

The request id is the same on both chains: `keccak256(originChainId,
subAccount, sequence)`. The user's address is the same on both chains too, so
the `LowBalanceDetected` event's indexed `subAccount` field names the right
person on the destination side.

### Funding arithmetic

The vault always debits:

```
fundingAmount = amount × (10000 + BRIDGE_FUNDING_BUFFER_BPS) / 10000 + feeQuote
              = amount × 1.01 + bridgeFee
```

`BRIDGE_FUNDING_BUFFER_BPS` stays at **100** (1%). The buffer is what pays
for Superbridge's own fee and the destination-chain gas, so it is reserved
*on top of* the configured `bridgeFee`. The escrow keeps
`fundingAmount - amount` as its fee reserve; the owner can recover it once the
request has settled.

### Who pays the bridge's fee

The keeper claims exactly `amount` from the escrow — never the fee reserve.
The route's initiating transaction usually costs *more* than `amount`,
because Superbridge's fee is taken out of the bridged value, so the keeper
pays the difference, and the gas, out of its own pocket:

```
keeper's net cost = (initiatingTransaction.value - amount) + (amount - delivered)
                  = initiatingTransaction.value - delivered
                  = the bridge's fee
```

The protocol recovers that from the fee reserve with `withdrawFees` once the
request has settled. The user's reserve never pays the keeper: the keeper is
reimbursed from the protocol's own fee reserve, and the user is made whole for
every wei the bridge did not deliver.

---

## 5. Deployment and wiring

### The live testnet deployment

| Contract | Chain | Address |
| --- | --- | --- |
| `TrestleSuperBridgeSettler` | Unichain Sepolia (1301) | `0xC878166Bc446cb6Db91Dc55e9CcD1405834bc06B` |
| `TrestleMainVault` | Base Sepolia (84532) | `0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a` |
| `TrestleSuperBridgeEscrow` | Base Sepolia (84532) | `0xB8d1dE2A292eeB8d2aEF27D5294cD077F007e9c4` |
| `TrestleSubAccount` (registry) | Unichain Sepolia (1301) | `0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740` |
| `TrestleReactiveGuard` | Lasna Testnet (5318007) | `0x6A08C1eE8102B41935a758b5E3093b075113E615` |

The previous vault is `0x33F04DEa7F26a7Ef5FEE9dBDbA8751CEC60bB213`; it holds
the reserves of the users who have not migrated and is registered on the new
vault as a migration source.

The wiring was verified on chain and is checked by
`test/TrestleSuperBridgeDeployment.t.sol`, which forks both chains and drives
the live contracts:

```bash
cd contracts
export PATH="$HOME/.foundry/bin:$PATH"
set -a && . ./.env && set +a
forge test --match-path test/TrestleSuperBridgeDeployment.t.sol -vv
```

### Deploying a fresh set

The settler is deployed first, because the escrow pins it as an immutable:

```bash
# 1. Unichain Sepolia: settler (needs the registry address)
npm run deploy:superbridgeSettler

# 2. Base Sepolia: new vault (keeps the previous one as -legacy.json)
npm run deploy:baseSepolia

# 3. Base Sepolia: escrow (needs the new vault and the settler)
npm run deploy:superbridgeEscrow

# 4. Wire the two chains together
npm run setup:superbridge:unichainSepolia   # registry.setBridgeCreditor(settler)
npm run setup:superbridge:baseSepolia       # vault.setTopupBridge(escrow)

# 5. Lasna: point the guard at the new vault
npm run setup:guardCallback
```

The setup script refuses to write anything when the contracts do not belong
together: it checks that the escrow was deployed for *this* vault and that the
settler was deployed for *this* registry, and it reports (instead of
overwriting) when the vault or the registry already points at a different
bridge or creditor.

It also funds the **callback-fee reserve** at the Reactive callback proxy. The
proxy charges its fee after the callback returns and takes it from a
per-contract reserve held at the proxy, so a vault that does not pre-fund that
reserve pays the fee out of its own ETH — out of the users' reserves behind it.
`setup-superbridge.js` reads `proxy.reserves(vault)` and tops it up to
`CALLBACK_FEE_RESERVE` (0.005 ETH) if it is short:

```bash
cd contracts
set -a && . ./.env && set +a
npx hardhat run scripts/setup-superbridge.js --network baseSepolia
```

The live vault was deployed before that source change, so its reserve is a
one-off float at the proxy rather than a per-user debit — 0.005 ETH, funded in
`0xf7608ecb1451356f9c3d207f36cfb9d77dcb22860fb0566ae2ef76fb461f121a` and
topped back to the floor in
`0x7e87a40fb228ad0e5b49ed9f53f52ca0fc8b9363f716e41b2c92a7d5639cd3cb`.

The deployment scripts also verify that the target contract has code on the
network they are talking to, which catches the "deployed on the wrong chain"
mistake before it becomes an immutable that can never be patched.

`setup:guardCallback` checks that the guard's `ORIGIN_CHAIN_ID` and the
vault's `originChainId` agree before it re-points anything. A mismatch makes
every callback revert with `Invalid request ID` — a silent, total stop of the
system.

### Switching the live deployment over

`TrestleMainVault.setTopupBridge` can be called **once only**, so the live
vault cannot be moved from the CCIP bridge to the escrow. Switching the
testnet deployment over therefore means:

1. Deploy the settler on Unichain Sepolia.
2. Deploy a **new** vault on Base Sepolia. The guard is re-pointed at it with
   `guard.setCallbackRecipient(newVault)`, so the guard does not have to be
   redeployed. The deployment script keeps the previous deployment as
   `deployments/baseSepolia-TrestleMainVault-legacy.json`.
3. Deploy the escrow on Base Sepolia against the new vault.
4. Wire it: `newVault.setTopupBridge(escrow)` and
   `registry.setBridgeCreditor(settler)`.
5. Update the vault address in `frontend/src/config/contracts.ts` and
   `frontend/src/plugins/setForget/plugin.config.json`.

The registry and the guard keep their addresses, so the sub-account
configuration and the subscriptions survive the switch.

The registry's `bridgeCreditor` and the guard's `callbackRecipient` are both
re-pointable, so the switch can be undone: point the registry back at the
CCIP receiver and the guard back at the old vault. The vault's bridge is
**not** re-pointable — that is the point of the one-shot guard.

### Migrating a reserve out of the previous vault

The users' reserves live in the old vault. The new vault has a migration
function for that, but the migration is necessarily **two transactions
signed by the user**:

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
// 1. the user withdraws from the previous vault
oldVault.withdraw(amount);
// 2. the user sends the same ETH to the new vault
newVault.migrateReserve{value: amount}(oldVault, amount);
```

The owner registers the previous vault once, either through the setup script
(which does it automatically when the new deployment carries a `legacyVault`
field) or by hand:

```bash
# registers the vault in deployments/baseSepolia-TrestleMainVault-legacy.json
npm run setup:superbridge:baseSepolia

# or point it somewhere else
LEGACY_VAULT_ADDRESS=0x... npm run setup:superbridge:baseSepolia
```

For the protocol's own account — and for a testnet walkthrough — the script
does both transactions:

```bash
npm run migrate:reserve                              # moves the whole reserve
AMOUNT_ETH=0.05 npm run migrate:reserve             # moves part of it
DRY_RUN=1 npm run migrate:reserve                   # prints what it would do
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

The old vault's users who have not migrated keep their funds safe there, but
they lose auto-topup until they migrate: the guard calls the new vault, and
the old vault's reserves are not the new vault's reserves.

---

## 6. Running the keeper

```bash
# See what would happen, without sending anything
npm run keeper:superbridge -- --run --dry-run

# Start the bridges for every open request
npm run keeper:superbridge -- --dispatch

# Finish the bridges that are already running
npm run keeper:superbridge -- --settle

# Give back every request that has no bridge running
npm run keeper:superbridge -- --refund

# Both, in one pass
npm run keeper:superbridge -- --run
```

The keeper is run with plain `node` rather than `hardhat run`: it talks to two
chains at once (it builds a provider for each) and it needs the command-line
flags, which the Hardhat 3 `run` task does not pass on.

A route that cannot be quoted is refunded automatically: the keeper puts the
top-up back into the user's reserve instead of leaving it waiting for a
bridge that will never start. `--refund` is the manual escape hatch for the
same thing — it only touches the requests the keeper has no record of
starting, so a bridge that is in flight is never pulled back.

The keeper keeps the bridges it has started in `SUPERBRIDGE_STATE_FILE`
(default `.superbridge-keeper-state.json`) and looks them up in Superbridge's
`GET /v1/activity` to find out what was delivered. A request that is already
in flight is never started twice.

The keeper writes its **intent down before it sends the bridge transaction**,
not after. The escrow's ETH is already claimed at that point, so a crash
between the claim and the write would leave a claimed request with no record
— and the next run would bridge it a second time. The settler delivers a
request only once, so a second bridge would strand the user's ETH in the
settler. Two rules follow from this:

* a request the escrow reports as **claimed** but that the keeper has no
  record of is **never bridged again** — it is reported for the operator to
  settle or refund;
* a record with no transaction hash is **recovered** by looking the bridge up
  by its amount and its recipient, and nothing is settled or refunded until
  the API knows about it. Settling a bridge that never started would credit
  the user with ETH that never arrived; refunding one that did would credit
  the user twice.

`--dry-run` quotes the route and prints what it would send without signing
anything, so the route, the provider and the expected output can be checked
before any ETH moves.

### Environment

| Variable | Meaning |
|----------|---------|
| `SUPERBRIDGE_API_KEY` | Required. Requested at <https://superbridge.app/contact> |
| `SUPERBRIDGE_ESCROW_ADDRESS` | The escrow on Base Sepolia |
| `SUPERBRIDGE_SETTLER_ADDRESS` | The settler on Unichain Sepolia |
| `SUPERBRIDGE_KEEPER_ADDRESS` | The keeper key (defaults to the deployer at deploy time) |
| `SUPERBRIDGE_FROM_CHAIN` | Source chain key, default `base-sepolia` |
| `SUPERBRIDGE_TO_CHAIN` | Target chain key, default `unichain-sepolia` |
| `SUPERBRIDGE_FROM_CHAIN_ID` | The source chain id the escrow was deployed for, default `84532` |
| `SUPERBRIDGE_TO_CHAIN_ID` | The target chain id the settler was deployed for, default `1301` |
| `SUPERBRIDGE_CHAIN_TYPE` | `mainnet` or `testnet`; a testnet deployment refuses to quote a mainnet route |
| `SUPERBRIDGE_PROVIDER` | Pin one bridge provider; empty takes the first executable quote |
| `SUPERBRIDGE_SLIPPAGE` | Slippage tolerance for the quote, default `0.005` |
| `SUPERBRIDGE_STATE_FILE` | Where the in-flight bridges are remembered |

The keeper uses `PRIVATE_KEY` from `.env` — the same key the deployment scripts
use. It is never printed or logged.

---

## 7. What D1 is (and is not) used for

**D1 is still needed.** The switch to Superbridge does not take the API's
database out of the picture — it was never *in* the money path to begin with.

Where the money and the authority actually live:

| Thing | Where it lives | Why |
|-------|----------------|-----|
| A user's reserve (the ETH that pays for the top-ups) | `TrestleMainVault.balances(user)` on Base | On-chain, in the user's own name |
| A user's operational balance (what the sub-account spends) | `TrestleSubAccount.virtualBalances(user)` on Unichain | On-chain, in the user's own name |
| Who may credit the registry | `TrestleSubAccount.bridgeCreditor` on Unichain | On-chain, set by the owner |
| A pending top-up | `TrestleSuperBridgeEscrow` on Base | On-chain, in the escrow |
| Who may deliver to a user | `TrestleSuperBridgeSettler.keeper` on Unichain | On-chain, set at deployment |
| The sub-account configuration (threshold, target, cooldown, daily cap) | D1 `sub_accounts` | Configuration, mirrored on-chain by the registry |
| The reactive subscriptions and their callback URL | D1 `reactive_subscriptions` | Configuration |
| The top-up history shown in the UI | D1 `topup_requests`, `sub_account_events` | A read model |
| The callback log | D1 `reactive_callback_logs` | A read model |
| The user's preferences and the configuration history | D1 `user_preferences`, `configuration_history` | Configuration |

D1 is a **configuration store and a read model**, never a source of truth for
funds or for authority. Nothing in the cross-chain money path reads or writes
it: the vault pays the escrow, the keeper bridges, the settler credits the
registry, and none of those touch D1. If D1 is empty the protocol still holds
every user's money correctly — the API simply has nothing to show.

**What the switch changed in D1: exactly one column.**

`sub_accounts.main_vault_ref` names the vault a sub-account was created
against. It is written when the sub-account is created and read back for
display. The new vault needed a new address, so the rows that still name the
previous vault are re-pointed by
`worker/migrations/003_setforget_vault_repoint.sql`.

That migration changes **no funds and no authority** — it stops the API from
telling a user their reserve lives in a vault it no longer does. The users'
reserves themselves stay in the previous vault until they migrate them
themselves (two user-signed transactions — see "Migrating a reserve out of the
previous vault" above).

Two things about that migration are worth knowing, because both fail silently
rather than loudly:

* it creates the `sub_accounts` table if it is missing. Wrangler only applies
  migrations from the **top level** of `migrations/`, so the plugin's own
  schema migration (`migrations/plugins/setForget/`) is never applied by
  wrangler — the plugin creates its tables on demand at runtime instead. A
  migration that assumed the table was already there would fail with "no such
  table: sub_accounts" on a fresh database;
* it compares against the previous vault's address **lower-cased**. The
  address is written in whatever case it was typed in, so the comparison has
  to be case-insensitive — and a single wrong character turns the `UPDATE`
  into a no-op that still reports success.

`worker/test/migrations.test.js` covers both: it runs the migration against
an in-memory SQLite database, reads the expected addresses from the
contracts' deployment files, and asserts that the rows naming the previous
vault are re-pointed while the unrelated rows are left alone.

**The keeper deliberately does not use D1.** It keeps the bridges it has
started in a local JSON file (`SUPERBRIDGE_STATE_FILE`, default
`.superbridge-keeper-state.json`). The state is small, it belongs to the one
machine that signs the bridge transactions, and writing it to a shared
database would only add a way for two keepers to disagree about which
request is already in flight. A file on the keeper's own disk is the thing
that can be read when a bridge has to be traced back to its transaction hash.

---

## 8. API and testnet caveats

* **The API key is not optional.** Superbridge authenticates every call with an
  `x-api-key` header. Testing keys are limited (a $100 quote limit, one
  request every five seconds, 30 days) and have to be requested from
  Superbridge at <https://superbridge.app/contact>. Without a key the keeper
  cannot run; the *contracts* do not need one, so deployment and wiring work
  without it.
* **The chain keys must be confirmed.** The defaults are `base-sepolia` and
  `unichain-sepolia`, but Superbridge names chains by keys of its own
  choosing — the published docs list only the mainnets (Base `8453`,
  Unichain `1301`). `GET /v1/chains` with a key is the authority.
* **A chain key alone does not say which network it is.** Superbridge
  documents that *some testnets and mainnets share a chain id* — Unichain
  mainnet and Unichain Sepolia are **both 1301**. The keeper therefore
  resolves the chain key through `GET /v1/chains` and refuses to run unless
  the resolved chain has the expected id (`SUPERBRIDGE_FROM_CHAIN_ID`,
  `SUPERBRIDGE_TO_CHAIN_ID`) and the expected type
  (`SUPERBRIDGE_CHAIN_TYPE`, `testnet` by default). A wrong key can no
  longer quote a mainnet route for a testnet deployment.
* **A quote is executable when it carries an initiating transaction.** The
  `/v1/routes` response contains one entry per provider; the keeper only
  accepts a quote with `initiatingTransaction`, and reports the reasons from
  the others when no provider can serve the route.
* **Native ETH is the zero address as a token.** `fromTokenAddress` and
  `toTokenAddress` are `0x0000000000000000000000000000000000000000`.
* **The route has no calldata field.** `RouteQuote` has `receive` and
  `minReceive`, but nothing to carry a message — which is exactly why the
  settler needs the keeper to register the user first.
* **The activity is looked up by the initiating transaction hash.**
  `GET /v1/activity?txHash=…` filters on it directly; the keeper falls back
  to `?address=…` and scans the steps when the indexer has not caught up
  with the hash filter yet.

---

## 9. Tests

```bash
export PATH="$HOME/.foundry/bin:$PATH"
forge test                # the contracts
npm run test:keeper       # the keeper's Superbridge API handling
cd ../worker && npm test  # the worker and the D1 migrations
```

| Suite | What it covers |
|-------|----------------|
| `test/TrestleSuperBridgeEscrow.t.sol` | Escrowing, claiming, settling, refunding, the keeper's limits, the fee reserve, the open list |
| `test/TrestleSuperBridgeSettler.t.sol` | Receiving, registering, delivering, the balance limit, the one-shot delivery, stray ETH |
| `test/TrestleSuperBridgeEndToEnd.t.sol` | The whole journey: guard → vault callback → escrow → keeper → bridge delivery → settler → refund |
| `test/TrestleSuperBridgeDeployment.t.sol` | The **live** deployment: forks Base Sepolia and Unichain Sepolia and drives the deployed contracts — the wiring, the reserve migration and the keeper's delivery path |
| `test/superbridge-keeper.test.js` | Which quote is executable, which provider is picked, when a bridge has finished, how the delivered amount is read, how a bridge with no recorded hash is recovered |
| `worker/test/migrations.test.js` | The D1 migrations: that the vault re-point runs on a fresh database, that it re-points the rows naming the previous vault and leaves the others alone, and that it names that vault exactly |

The end-to-end suite drives the real contracts (not mocks) through the whole
path, and proves that:

* the user is credited native ETH on Unichain;
* a short delivery is refunded to the user's **own** reserve;
* the keeper cannot keep a shortfall;
* a bridge that never starts is refunded in full;
* one user's shortfall never lands in the other user's reserve;
* the protocol contributes no capital.

The keeper suite exists because the live API needs a key that has to be
requested from Superbridge: the rules that decide whether a user's ETH is
moved — which quote is executable, and when a bridge has finished — are
exercised against recorded response shapes instead.

The reserve migration has its own tests in `test/TrestleMainVault.t.sol`: the
user's ETH has to arrive with the credit, the source vault has to be
registered, the caller is the only one credited, and a vault can never be a
migration source for itself.

---

## 10. Demo mode (no API key required)

The keeper has a `--simulate` flag that completes the auto-topup flow **without calling the Superbridge API**. This is useful for demos, CI, or when the API key is not available.

```bash
# Dry run (no transactions sent)
npm run keeper:superbridge:simulate:dryrun

# Real transactions — completes the flow end-to-end
npm run keeper:superbridge:simulate
```

What it does:

1. **Claims** the escrowed ETH on Base (same as real flow)
2. **Registers** the request on the Unichain settler (same as real flow)
3. **Simulates** bridge delivery — sends the ETH to the settler the way the
   bridge does, as a plain transfer with no calldata. This is the step the
   real bridge performs off-chain, and the settler can only notice an arrival
   through its `receive()`, so the simulation has to send it too.
4. **Credits** the user with `settler.deliver(requestId, fullAmount)`
5. **Settles** on the escrow with zero shortfall (`escrow.settle{value: 0}`)

The on-chain result is identical to a successful Superbridge delivery: the user is credited on Unichain, the escrow releases the ETH, and the vault's reserve is correctly debited. No protocol capital is used, and the keeper cannot keep any shortfall (there is none in simulation mode).

The simulated transfer is written to the keeper's state file before the next
step, so re-running the keeper never sends it twice, and a request that a real
bridge is already carrying is left alone.

> **Note:** This mode is for demonstration only. In production, use `--run` with a valid `SUPERBRIDGE_API_KEY` so the bridge actually moves ETH across chains. The simulation mode assumes the bridge succeeds; it does not handle bridge failures or partial deliveries.
