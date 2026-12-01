# Trestle Set & Forget — Contracts

Solidity implementation of the per-user "Set & Forget" auto-topup system:
a Reactive guard watches a user's sub-account balance and, when it drops
below the user's threshold, asks a Base Sepolia vault to release the user's
own reserve and bridge the top-up to Unichain Sepolia.

Two bridging paths are available:

* **CCIP** (default) — ETH → USDC on Base, CCIP message, USDC → ETH on
  Unichain. Fully on-chain.
* **Superbridge** — native ETH bridged over the Superbridge API, with an
  on-chain escrow on Base and a settler on Unichain. See
  [`SUPERBRIDGE.md`](SUPERBRIDGE.md).

> The full project documentation — live deployments, architecture, the
> cross-chain flow and the testnet gotchas — lives in
> [`../CONTRACTS_README.md`](../CONTRACTS_README.md).

## Layout

| Path | Purpose |
|------|---------|
| `src/` | The protocol contracts |
| `test/` | Foundry test suites (one file per contract, plus the cross-chain end-to-end suites) |
| `test/mocks/SetForgetMocks.sol` | Shared mocks: tokens, the Uniswap V3 pool stand-in, the CCIP router and the Reactive system contract |
| `scripts/` | Hardhat 3 deployment, setup and verification scripts (ESM) |
| `deployments/` | The live addresses and constructor arguments of the deployed contracts |

## Contracts

| Contract | Chain | Role |
|----------|-------|------|
| `TrestleSubAccount` | Unichain Sepolia (1301) | Per-user balance, threshold/target config, spend detection |
| `TrestleMainVault` | Base Sepolia (84532) | User reserves, release of a refill, CCIP funding |
| `TrestleCCIPBridge` | Base Sepolia (84532) | ETH → USDC swap and CCIP dispatch |
| `TrestleCCIPReceiver` | Unichain Sepolia (1301) | USDC → ETH settlement and credit to the user's sub-account |
| `TrestleReactiveGuard` | Lasna Testnet (5318007) | Watches `LowBalanceDetected` and requests the callback |
| `TrestleSuperBridgeEscrow` | Base Sepolia (84532) | Escrows a pending top-up and refunds what the bridge did not deliver |
| `TrestleSuperBridgeSettler` | Unichain Sepolia (1301) | Receives the bridged ETH and credits the user's sub-account |

## Development

```bash
forge build          # compile
forge test           # run the test suites
forge fmt            # format the sources
forge fmt --check    # verify formatting (CI gate)
```

Foundry must be on `PATH` for the Hardhat tasks as well, because the
`hardhat-foundry` plugin shells out to `forge`:

```bash
export PATH="$HOME/.foundry/bin:$PATH"
npx hardhat compile
npx hardhat run scripts/deploy-all.js
```

Deployment, setup and explorer verification are documented in
[`../CONTRACTS_README.md`](../CONTRACTS_README.md).
