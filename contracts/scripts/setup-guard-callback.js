// Points the reactive guard at a vault.
//
// The guard is re-pointed rather than redeployed: it has no `unsubscribe`, so
// a second guard subscribed to the same registry event would fire on every
// spend and top the user up twice per cycle. Re-pointing the live guard keeps
// the users' subscriptions and their daily counters.
//
// The guard's `ORIGIN_CHAIN_ID` has to match the vault's `originChainId`,
// because it is part of every request id — a mismatch makes every callback
// revert with "Invalid request ID", a silent total stop of the system.
//
// Usage:
//   npx hardhat run scripts/setup-guard-callback.js --network lasnaTestnet
//
// Environment:
//   VAULT_ADDRESS            the vault the guard should call
//                           (defaults to deployments/baseSepolia-TrestleMainVault.json)
//   EXPECTED_ORIGIN_CHAIN_ID  the origin chain id both sides must agree on
//                           (defaults to the vault's own originChainId)

import hre from "hardhat";
import fs from "node:fs";

const connection = await hre.network.create();
const { ethers } = connection;

function readDeployment(path) {
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

function vaultAddress() {
  const configured = process.env.VAULT_ADDRESS;
  if (configured && configured !== "0x...") return configured;
  return readDeployment("./deployments/baseSepolia-TrestleMainVault.json").address;
}

const GUARD_ABI = [
  "function callbackRecipient() view returns (address)",
  "function setCallbackRecipient(address recipient)",
  "function ORIGIN_CHAIN_ID() view returns (uint256)",
];

const VAULT_ABI = ["function originChainId() view returns (uint256)"];

async function main() {
  const [deployer] = await ethers.getSigners();
  const guardDeployment = readDeployment("./deployments/lasnaTestnet-TrestleReactiveGuard.json");
  const guard = new ethers.Contract(guardDeployment.address, GUARD_ABI, deployer);

  const vault = vaultAddress();
  // The vault lives on Base and the guard on Lasna, so the vault is read
  // through its own provider: the network this script runs on has no code at
  // the vault's address.
  const baseProvider = new ethers.JsonRpcProvider(
    process.env.BASE_SEPOLIA_RPC || "https://sepolia.base.org",
  );
  const vaultContract = new ethers.Contract(vault, VAULT_ABI, baseProvider);

  const guardOrigin = await guard.ORIGIN_CHAIN_ID();
  const vaultOrigin = await vaultContract.originChainId();
  const expected = process.env.EXPECTED_ORIGIN_CHAIN_ID
    ? BigInt(process.env.EXPECTED_ORIGIN_CHAIN_ID)
    : vaultOrigin;

  console.log("=== Pointing the reactive guard at the vault ===");
  console.log(`guard           : ${guardDeployment.address}`);
  console.log(`vault           : ${vault}`);
  console.log(`guard origin id : ${guardOrigin}`);
  console.log(`vault origin id : ${vaultOrigin}`);

  // A mismatch makes every callback revert with "Invalid request ID". It is
  // silent — the top-up simply never happens — so it is checked before the
  // guard is pointed anywhere.
  if (guardOrigin !== expected || vaultOrigin !== expected) {
    throw new Error(
      `The origin chain ids do not agree: the guard uses ${guardOrigin}, the vault uses ${vaultOrigin}, ` +
        `and ${expected} was expected. Set EXPECTED_ORIGIN_CHAIN_ID or deploy the vault with the guard's id.`,
    );
  }
  console.log("Origin chain ids agree.");

  const current = await guard.callbackRecipient();
  if (current.toLowerCase() === vault.toLowerCase()) {
    console.log("The guard already calls this vault.");
    return;
  }

  console.log(`Re-pointing the guard from ${current} to ${vault}`);
  const tx = await guard.setCallbackRecipient(vault);
  await tx.wait();
  console.log("  guard.callbackRecipient =", await guard.callbackRecipient());
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
