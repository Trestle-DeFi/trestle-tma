# Verification artifacts for the live testnet deployment

These files reproduce the **exact** sources that are deployed on the testnets.
They are not copies of the current `contracts/src/` tree: they are the
compilation units that produced the live bytecode, byte for byte.

| File | What it is |
| --- | --- |
| `TrestleMainVault.deployed.sol` | The exact source of the live `TrestleMainVault` on Base Sepolia (`0x2B7d4Ad5…`). Do not edit it: every byte is covered by the contract's metadata hash. |
| `TrestleReactiveGuard.reconstructed.sol` | A **reconstruction** of the live `TrestleReactiveGuard` on Lasna (`0x6A08C1eE…`). It compiles to byte-identical runtime code, but the metadata hash differs (see below). |
| `../standard-json-TrestleMainVault.deployed.json` | Standard-JSON input that compiles to that vault's on-chain creation and runtime bytecode. |
| `../standard-json-TrestleSuperBridgeEscrow.deployed.json` | Standard-JSON input that compiles to the live `TrestleSuperBridgeEscrow` on Base Sepolia (`0xB8d1dE2A…`). It embeds the deployed vault source, because the escrow imports `ITopupBridge` from it. |
| `../standard-json-TrestleReactiveGuard.deployed.json` | Standard-JSON input for the guard reconstruction. It compiles to the live guard's runtime bytecode with **zero** differing bytes outside the immutable slots and the metadata block. |

## How the deployed vault differs from the current source

The live vault was deployed on 2026‑12‑01, before the callback‑fee fix was
merged. The only difference is in `releaseTopup`:

- the deployed version debits `fundingAmount` from the requesting user's
  reserve and sends it to the bridge;
- the current `contracts/src/TrestleMainVault.sol` additionally funds
  `CALLBACK_FEE_RESERVE` (0.005 ETH) at the Reactive callback proxy and
  debits that from the same user's reserve.

The live vault is not being redeployed — that would orphan the 0.03 ETH another
user still holds in it — so its callback‑fee reserve is a pre-funded float at
the proxy instead. See `CONTRACTS_README.md` and `SUBMISSION.md`.

## Why the guard is a reconstruction and not the exact source

The live guard was deployed from a working tree that was never committed, so
its source text cannot be recovered. The reconstruction is commit `855f088`'s
guard plus the two changes the deployment actually made:

- the callback payload is built with `abi.encodeWithSignature` instead of
  `abi.encode`, because the Reactive callback proxy prepends a 4‑byte selector
  to the payload and a plain `abi.encode` would decode to the wrong values;
- `CALLBACK_GAS_LIMIT` is 1 500 000 rather than 250 000.

The result compiles to a runtime bytecode that is **identical** to the on-chain
code — zero differing bytes outside the immutable slots and the metadata block.
What is left is the 32‑byte metadata digest, which covers the *text* of every
source file in the compilation unit. Comments and whitespace change that
digest without changing a single byte of code, so an exact match would require
the original file down to the character. Sourcify therefore reports a runtime
match, and Reactscan renders the reconstruction.

## Reproducing the verification

```bash
# Both files verify as exact_match (creation *and* runtime) on Sourcify:
curl -X POST https://sourcify.dev/server/v2/verify/84532/0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a \
  -H 'Content-Type: application/json' \
  -d "{\"stdJsonInput\": $(cat ../standard-json-TrestleMainVault.deployed.json),
       \"compilerVersion\": \"0.8.37+commit.f401782d\",
       \"contractIdentifier\": \"project/src/TrestleMainVault.sol:TrestleMainVault\"}"

curl -X POST https://sourcify.dev/server/v2/verify/84532/0xB8d1dE2A292eeB8d2aEF27D5294cD077F007e9c4 \
  -H 'Content-Type: application/json' \
  -d "{\"stdJsonInput\": $(cat ../standard-json-TrestleSuperBridgeEscrow.deployed.json),
       \"compilerVersion\": \"0.8.37+commit.f401782d\",
       \"contractIdentifier\": \"project/src/TrestleSuperBridgeEscrow.sol:TrestleSuperBridgeEscrow\"}"
```

The source paths inside the standard-JSON inputs (`project/…`, `npm/…` for the
Base contracts, `src/…` and `@openzeppelin/…` for the guard) are the ones the
deployment was compiled with, and the compiler settings are the deployment's
settings: `solc 0.8.37+commit.f401782d`, `evmVersion cancun`, optimizer on with
`runs: 200`, `viaIR: true`. Both are what the explorers show
(`v0.8.37+commit.f401782d`, optimizer 200).
