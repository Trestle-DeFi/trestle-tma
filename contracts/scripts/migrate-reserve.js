// Moves a user's own reserve from the previous vault into the new one.
//
// A previous vault pays a user's reserve to the user's OWN address — its
// `withdraw` pays `msg.sender` — so no contract can pull a user's funds out
// of it on their behalf. The migration is therefore two transactions, both
// signed by the user:
//
//   1. the old vault withdraws the reserve to the user's wallet,
//   2. the user sends the same ETH to the new vault, which credits the
//      reserve and records where it came from.
//
// This script does both for the account in PRIVATE_KEY, which is handy for
// the protocol's own account and for a testnet walkthrough. Real users do
// the same two steps from the frontend.
//
// Usage:
//   npm run migrate:reserve
//   AMOUNT_WEI=50000000000000000 npm run migrate:reserve
//   DRY_RUN=1 npm run migrate:reserve
//
// The amount and the dry run are read from the environment, not from command
// line flags, because Hardhat's `run` task drops any extra argument — it
// refuses the whole command with "the argument was not consumed". Run the
// script directly with node if you want the flags:
//   node scripts/migrate-reserve.js --amount 0.05 --dry-run
//
// Environment:
//   LEGACY_VAULT_ADDRESS  the vault the reserve is moved from
//                         (defaults to deployments/baseSepolia-TrestleMainVault-legacy.json)
//   AMOUNT_WEI            the amount to move, in wei (defaults to the whole reserve)
//   AMOUNT_ETH            the same, in ETH — takes precedence over AMOUNT_WEI
//   DRY_RUN               set to 1 to print what would happen without sending anything

import hre from "hardhat";
import fs from "node:fs";

const connection = await hre.network.create();
const { ethers } = connection;

function readDeployment(path) {
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

function legacyVaultAddress() {
  const configured = process.env.LEGACY_VAULT_ADDRESS;
  // The .env.example placeholder is not an address.
  if (configured && configured !== "0x...") return configured;
  const path = "./deployments/baseSepolia-TrestleMainVault-legacy.json";
  if (fs.existsSync(path)) return readDeployment(path).address;
  throw new Error(
    "No previous vault found. Set LEGACY_VAULT_ADDRESS or deploy the new vault " +
      "with deploy-mainvault.js, which keeps the previous deployment.",
  );
}

const VAULT_ABI = [
  "function balances(address user) view returns (uint256)",
  "function withdraw(uint256 amount)",
  "function migrateReserve(address sourceVault, uint256 amount) payable",
  "function totalMigrated() view returns (uint256)",
];

/// The amount to move: `--amount <eth>` when the script is run directly with
/// node, `AMOUNT_ETH` / `AMOUNT_WEI` from the environment otherwise, and
/// everything the previous vault can actually pay when neither is given.
///
/// The default is NOT the recorded reserve. The previous vault's ledger can
/// promise more than the vault holds — see `availableAmount` — and a
/// withdrawal of the full recorded amount simply reverts with "Transfer
/// failed". Asking for more than the vault holds must be a clear error, not
/// a transaction that fails on chain.
function requestedAmount(available) {
  const amountArg = process.argv.indexOf("--amount");
  if (amountArg !== -1 && process.argv[amountArg + 1]) {
    return ethers.parseEther(process.argv[amountArg + 1]);
  }
  if (process.env.AMOUNT_ETH) return ethers.parseEther(process.env.AMOUNT_ETH);
  if (process.env.AMOUNT_WEI) return BigInt(process.env.AMOUNT_WEI);
  return available;
}

/// What the previous vault can actually pay.
///
/// The previous vault's `balances` is a ledger, and the ledger can promise
/// more ETH than the vault holds. On the live testnet deployment it does:
/// the vault recorded a reserve for the deployer that is larger than the
/// vault's whole ETH balance, so withdrawing the recorded amount reverts
/// with "Transfer failed".
///
/// The vault can never pay out more ETH than it holds, so the amount that
/// can be moved is the smaller of the two. The difference is the shortfall:
/// it is already gone, spent on the callback fees the previous vault
/// charged to the reserve, and no migration can bring it back.
async function availableAmount(legacyVault, oldVaultAddress, signer) {
  const reserve = await legacyVault.balances(signer.address);
  const vaultEth = await ethers.provider.getBalance(oldVaultAddress);
  const available = reserve < vaultEth ? reserve : vaultEth;
  return { reserve, vaultEth, available };
}

async function main() {
  const dryRun = process.argv.includes("--dry-run") || process.env.DRY_RUN === "1";
  const [signer] = await ethers.getSigners();

  const newVaultAddress = readDeployment("./deployments/baseSepolia-TrestleMainVault.json").address;
  const oldVaultAddress = legacyVaultAddress();

  const oldVault = new ethers.Contract(oldVaultAddress, VAULT_ABI, signer);
  const newVault = new ethers.Contract(newVaultAddress, VAULT_ABI, signer);

  if (oldVaultAddress.toLowerCase() === newVaultAddress.toLowerCase()) {
    throw new Error(
      "The previous vault and the new vault are the same contract. Deploy the new " +
        "vault first — deploy-mainvault.js keeps the previous deployment as " +
        "baseSepolia-TrestleMainVault-legacy.json.",
    );
  }

  const { reserve, vaultEth, available } = await availableAmount(oldVault, oldVaultAddress, signer);
  const amount = requestedAmount(available);

  console.log("=== Migrating a reserve into the new vault ===");
  console.log(`user            : ${signer.address}`);
  console.log(`previous vault  : ${oldVaultAddress}`);
  console.log(`new vault       : ${newVaultAddress}`);
  console.log(`reserve recorded by the old vault : ${ethers.formatEther(reserve)} ETH`);
  console.log(`ETH the old vault actually holds   : ${ethers.formatEther(vaultEth)} ETH`);
  console.log(`moving                           : ${ethers.formatEther(amount)} ETH`);

  if (reserve === 0n) {
    console.log("\nNothing to migrate.");
    return;
  }
  if (reserve > vaultEth) {
    console.log(
      `\nWARNING: the old vault's ledger records ${ethers.formatEther(reserve)} ETH for this ` +
        `account, but the vault only holds ${ethers.formatEther(vaultEth)} ETH.\n` +
        `         ${ethers.formatEther(reserve - vaultEth)} ETH of the recorded reserve is ` +
        "already spent and cannot be migrated.\n" +
        "         Only what the vault actually holds can be moved.",
    );
  }
  if (amount === 0n || amount > available) {
    throw new Error(
      `The amount must be between 1 wei and ${ethers.formatEther(available)} ETH — that is ` +
        "what the previous vault can actually pay.",
    );
  }
  if (dryRun) {
    console.log("\nDry run — no transaction sent.");
    return;
  }

  // 1. The old vault pays the user's own address.
  const withdrawTx = await oldVault.withdraw(amount);
  await withdrawTx.wait();
  console.log(`\n1. withdrew ${ethers.formatEther(amount)} ETH from the previous vault`);

  // 2. The user sends it to the new vault.
  const migrateTx = await newVault.migrateReserve(oldVaultAddress, amount, { value: amount });
  await migrateTx.wait();
  console.log(`2. migrated ${ethers.formatEther(amount)} ETH into the new vault`);

  console.log(`\nreserve in the new vault: ${ethers.formatEther(await newVault.balances(signer.address))} ETH`);
  console.log(`total migrated so far  : ${ethers.formatEther(await newVault.totalMigrated())} ETH`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
