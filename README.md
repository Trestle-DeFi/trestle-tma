# Trestle TMA — Telegram Mini App

> **Reactive Omni Buildathon submission — start here: [`SUBMISSION.md`](SUBMISSION.md).**
>
> The buildathon build is **Set & Forget**: a self-funding cross-chain
> auto-topup. A sub-account that runs out of ETH tops itself up through a
> reactive contract on Reactive Lasna — no bot watching the balance, no cron
> job, and no protocol capital. The deployed contracts, the transaction
> hashes of a full run and how to reproduce it are all in
> [`SUBMISSION.md`](SUBMISSION.md).
>
> The Set & Forget build lives in `contracts/`, `worker/` and
> `frontend/src/plugins/setForget/`. The rest of this repository is the
> Trestle TMA app (prior work, outside the submission).

## Set & Forget — the buildathon build in 54 seconds

![A live Set & Forget run: the user spends on Unichain Sepolia, the Reactive Network reacts on Lasna, the callback lands on Base Sepolia, the keeper finishes the cross-chain leg and the user's balance is back at the 0.002 ETH target](docs/set-and-forget-demo.gif)

*A real run on the live deployment (2026‑12‑02). Every transaction hash it
contains is listed in [`SUBMISSION.md`](SUBMISSION.md); the video script and
the submission checklist are in [`DEMO.md`](DEMO.md).*

**Legal Disclaimer:** Trestle DeFi (trestle.website) is an independent Web3 ecosystem. We are not affiliated with the Celestia-based "Trestle Protocol" bridge project or any of its subsidiaries.

## Proof of execution

Live on the Reactive Omni testnets. Every hash below is from **run 3**, one
complete top‑up (2026‑12‑02, 10:21:32–10:22:07 UTC) — full write‑up in
[`SUBMISSION.md`](SUBMISSION.md).

```
 Unichain Sepolia (1301)                Lasna (5318007)              Base Sepolia (84532)
 ┌──────────────────────────┐          ┌────────────────────┐        ┌──────────────────────────┐
 │ TrestleSubAccount        │  spend() │ TrestleReactiveGuard│        │ TrestleMainVault         │
 │  virtualBalances[user]   │─────────▶│  reacts to         │        │  balances[user] = reserve│
 │  emits LowBalanceDetected│ LowBal-  │  LowBalanceDetected│        │                          │
 └──────────────────────────┘ anceDet. └─────────┬──────────┘        └────────────┬─────────────┘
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

| Contract | Chain | Address | Explorer |
|----------|-------|---------|----------|
| `TrestleSubAccount` (registry) | Unichain Sepolia | `0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740` | [blockscout](https://unichain-sepolia.blockscout.com/address/0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740) |
| `TrestleSuperBridgeSettler` | Unichain Sepolia | `0xC878166Bc446cb6Db91Dc55e9CcD1405834bc06B` | [blockscout](https://unichain-sepolia.blockscout.com/address/0xC878166Bc446cb6Db91Dc55e9CcD1405834bc06B) |
| `TrestleReactiveGuard` | Lasna | `0x6A08C1eE8102B41935a758b5E3093b075113E615` | [reactscan](https://lasna.reactscan.net/address/0x6A08C1eE8102B41935a758b5E3093b075113E615) |
| `TrestleMainVault` | Base Sepolia | `0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a` | [blockscout](https://base-sepolia.blockscout.com/address/0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a) |
| `TrestleSuperBridgeEscrow` | Base Sepolia | `0xB8d1dE2A292eeB8d2aEF27D5294cD077F007e9c4` | [blockscout](https://base-sepolia.blockscout.com/address/0xB8d1dE2A292eeB8d2aEF27D5294cD077F007e9c4) |
| Reactive callback proxy | Base Sepolia | `0x476F44b11F5C942c58f4c8E3d0300E5710743585` | [blockscout](https://base-sepolia.blockscout.com/address/0x476F44b11F5C942c58f4c8E3d0300E5710743585) |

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

**Result:** the user's tracked balance went 0.0019 → **0.002 ETH** (the
target), the user's reserve went 0.004987856040427138 → 0.003775856040427138
ETH (the top‑up plus a 1 % fee buffer), and the protocol's own ETH only grew
by the top‑up it forwarded — the top‑up was paid for out of the user's own
reserve.

**Measured latency:** origin event → destination callback in **about one
second**; the whole loop including the bridge leg took 35 seconds.

**Source verification:** 4 contracts are exact matches (creation *and*
runtime), the guard is a runtime match, and the exact standard‑JSON inputs
that reproduce the deployed bytecode are committed in
[`contracts/verification/`](contracts/verification/README.md).

## Live

- **Web**: https://tma.trestle.website
- **Telegram**: https://t.me/trestlehub_bot (@trestlehub_bot)

Supported chains (4): Polygon Mainnet (wallet/rewards/chain status), Polygon Amoy,
Base Sepolia and Arbitrum Sepolia (full marketplace/escrow/RWA contracts).

## Overview

Telegram Mini App for Trestle DeFi — unified interface for testnet + reward hub.

- **Dashboard**: Reward stats, chain status, quick actions
- **Marketplace**: Browse/buy digital goods across the 3 testnets (Amoy, Base Sepolia, Arbitrum Sepolia)
- **Tasks**: Complete tasks to earn hNOBT points
- **Bug Bounty**: Report vulnerabilities, earn rewards
- **Stake**: Lock hNOBT, earn yield
- **Verify**: Biometric + passport verification

## Stack

| Layer | Tech |
|-------|------|
| Frontend | React 18, Vite 5, TypeScript, Tailwind CSS |
| Wallet | Reown AppKit + Wagmi |
| Telegram | @telegram-apps/sdk v2 |
| Backend | Cloudflare Worker (Hono) + D1 + KV + AI |
| Chains | Polygon Mainnet, Polygon Amoy, Base Sepolia, Arbitrum Sepolia |

## Structure

```
trestle-tma/
├── frontend/          # Vite React app (deployed via CF Pages)
│   ├── src/
│   │   ├── pages/     # Dashboard, Marketplace, Tasks, Bounty, Staking, Verify, Withdraw
│   │   ├── hooks/     # useContracts, useAuth, useTelegram, useTelegramLink
│   │   ├── lib/       # api, astra, vault, reward
│   │   └── components/
│   └── public/avatars/
├── worker/            # Cloudflare Worker (vault.trestle.website)
    └── src/           # index.js, vault.js, log.js
```

## Setup

```bash
# Frontend
cd frontend
cp .env.example .env.local    # fill in WalletConnect project ID
npm install
npm run dev

# Worker
cd worker
npm install
npx wrangler dev
```

## Deploy

**Frontend** deploys automatically: `tma.trestle.website` is a **Cloudflare Pages** project with
git integration — every push to `main` is built and published by Cloudflare (no GitHub Action).

**GitHub Actions** (`.github/workflows/` at the repo root):

| Workflow | Trigger | Action |
|----------|---------|--------|
| `deploy-worker.yml` | push to `main` (paths `worker/**`) | `wrangler deploy` → `vault.trestle.website` |

The daily yield cron is a **Cloudflare Cron Trigger** (`5 0 * * *` in `worker/wrangler.jsonc`) — no
GitHub scheduled workflow is needed.

Worker deploys require repo secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`
(frontend needs no secrets — Pages builds it from the repo).

The worker itself needs two **Cloudflare secrets** (not GitHub secrets, and not
`vars` in `wrangler.jsonc` — a secret in the config file is a secret in the repo):

```bash
cd worker
npx wrangler secret put REACTIVE_CALLBACK_SECRET   # Set & Forget reactive callback relay
npx wrangler secret put CRON_SECRET                 # manual yield trigger
```

Both routes fail closed: without the secret configured they answer `503`/`401`
instead of accepting the request. `REACTIVE_CALLBACK_SECRET` protects the
Set & Forget callback endpoint — without it anybody could write settlement
records for somebody else's sub-account. `CRON_SECRET` protects the manual
yield trigger. The scheduled trigger (Cloudflare cron → `scheduled()`) needs
neither, because Cloudflare invokes it directly.

## API Endpoints

| Service | URL |
|---------|-----|
| Reward API | `https://reward-api.trestle.website` |
| Vault Worker | `https://vault.trestle.website` |

## 📬 Contact

- **Website**: [https://trestle.website](https://trestle.website)
- **Testnet Hub**: [Testnet Hub](https://testnet.trestle.website)
- **Reward Hub**: [Reward Hub](https://reward.trestle.website)
- **GitHub**: [Trestle DeFi](https://github.com/Trestle-DeFi)
- **Documentation**: [https://docs.trestle.website](https://docs.trestle.website)
- **X (Twitter)**: [Trestle DeFi](https://x.com/Trestle_0xArch)
- **BlueSky**: [Trestle DeFi](https://bsky.app/profile/trestle-0xarch.bsky.social)
- **Medium**: [Trestle DeFi](https://medium.com/@trestle_defi)
- **Discord**: [Trestle DeFi](https://discord.gg/4dCCvnJYGT)
- **Telegram**: [trestleDeFi](https://t.me/trestleDeFi)
- **Telegram App**: [trestlehub_bot](https://t.me/trestlehub_bot)
- **Email**: contact@trestle.website

---

**Disclaimer:** Not affiliated with Trestle Protocol (Celestia Bridge).

