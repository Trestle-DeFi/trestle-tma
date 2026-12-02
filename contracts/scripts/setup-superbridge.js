// Wires the SuperBridge top-up path together.
//
//   Base Sepolia                          Unichain Sepolia
//   ────────────                          ────────────────
//   TrestleMainVault ──▶ TrestleSuperBridgeEscrow
//                              │                    (keeper bridges ETH)
//                              ▼
//                        TrestleSuperBridgeSettler ──▶ TrestleSubAccount
//
// The vault points at the escrow, the registry accepts top-ups from the
// settler, and the settler records the escrow as its source. The escrow is
// the one place that can be pointed at a wrong address, so the script checks
// what is already configured before it writes anything.
//
// Usage:
//   npx hardhat run scripts/setup-superbridge.js --network baseSepolia
//   npx hardhat run scripts/setup-superbridge.js --network unichainSepolia

import hre from "hardhat";
import fs from "node:fs";

const connection = await hre.network.create();
const { ethers } = connection;

const BASE = {
  network: "baseSepolia",
  chainId: 84532,
};

const UNICHAIN = {
  network: "unichainSepolia",
  chainId: 1301,
};

/// The floor for the callback-fee reserve held at the Reactive callback proxy.
/// It matches `CALLBACK_FEE_RESERVE` in `contracts/src/TrestleMainVault.sol`.
const CALLBACK_FEE_RESERVE = ethers.parseEther("0.005");

function readDeployment(path) {
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

async function setupBaseSepolia() {
  console.log("=== Wiring the SuperBridge escrow on Base Sepolia ===");
  const [deployer] = await ethers.getSigners();

  const vaultDeployment = readDeployment("./deployments/baseSepolia-TrestleMainVault.json");
  const escrowDeployment = readDeployment("./deployments/baseSepolia-TrestleSuperBridgeEscrow.json");
  const vault = vaultDeployment.address;
  const escrow = escrowDeployment.address;

  const vaultContract = new ethers.Contract(
    vault,
    [
      "function topupBridge() view returns (address)",
      "function setTopupBridge(address bridge)",
      "function quoteFee() view returns (uint256)",
      "function migrationSources(address source) view returns (bool)",
      "function registerMigrationSource(address source)",
    ],
    deployer,
  );
  const escrowContract = new ethers.Contract(
    escrow,
    [
      "function vault() view returns (address)",
      "function destinationSettler() view returns (address)",
      "function keeper() view returns (address)",
      "function bridgeFee() view returns (uint256)",
      "function setBridgeFee(uint256 fee)",
    ],
    deployer,
  );

  // The escrow only accepts escrows from the vault it was deployed for, so
  // a mismatch here would make every top-up revert with "Only vault".
  if ((await escrowContract.vault()) !== vault) {
    throw new Error(
      `The escrow ${escrow} was deployed for vault ${await escrowContract.vault()}, not ${vault}.`,
    );
  }
  console.log("Escrow points at the right vault:", vault);

  const currentBridge = await vaultContract.topupBridge();
  if (currentBridge === ethers.ZeroAddress) {
    console.log("Pointing the vault at the escrow...");
    const tx = await vaultContract.setTopupBridge(escrow);
    await tx.wait();
    console.log("  vault.topupBridge =", escrow);
  } else if (currentBridge.toLowerCase() === escrow.toLowerCase()) {
    console.log("The vault already points at the escrow.");
  } else {
    console.log(
      `The vault already points at ${currentBridge}. The vault only accepts one bridge and cannot be ` +
        "re-pointed, so this needs a fresh vault deployment.",
    );
    return;
  }

  const fee = await escrowContract.bridgeFee();
  console.log(`Bridge fee reserve: ${ethers.formatEther(fee)} ETH`);
  console.log(`Keeper: ${await escrowContract.keeper()}`);
  console.log(`Destination settler: ${await escrowContract.destinationSettler()}`);

  await registerMigrationSource(vaultContract, vaultDeployment);
  await fundCallbackFeeReserve(vault, vaultDeployment);
}

/// The Reactive callback proxy charges its fee *after* the callback returns,
/// and it takes that fee from a per-contract reserve held at the proxy — not
/// from the callback target's own balance.
///
/// A vault deployed from the current source funds that reserve itself before
/// every release and debits it from the requesting user's reserve. A vault
/// deployed before that fix does not, so the proxy would take the fee out of
/// the vault's ETH — which is the users' reserves behind it. This tops the
/// reserve up to the same floor the vault source uses, so the fee can never
/// reach a user's reserve.
async function fundCallbackFeeReserve(vault, vaultDeployment) {
  console.log("\n=== Funding the callback-fee reserve at the Reactive callback proxy ===");
  const proxyAddress = process.env.REACTIVE_CALLBACK_PROXY_BASE_SEPOLIA || vaultDeployment.callbackProxy;
  if (!proxyAddress) {
    console.log(
      "No callback proxy is configured — set REACTIVE_CALLBACK_PROXY_BASE_SEPOLIA to fund the reserve.",
    );
    return;
  }

  const [deployer] = await ethers.getSigners();
  const proxy = new ethers.Contract(
    proxyAddress,
    ["function reserves(address contract_) view returns (uint256)", "function depositTo(address contract_) payable"],
    deployer,
  );

  const current = await proxy.reserves(vault);
  console.log(`Reserve held for the vault at the proxy: ${ethers.formatEther(current)} ETH`);
  if (current >= CALLBACK_FEE_RESERVE) {
    console.log("The reserve is already at the floor — nothing to do.");
    return;
  }

  const missing = CALLBACK_FEE_RESERVE - current;
  const balance = await ethers.provider.getBalance(await deployer.getAddress());
  if (balance < missing) {
    throw new Error(
      `The deployer holds ${ethers.formatEther(balance)} ETH but the reserve needs ${ethers.formatEther(missing)} ETH more. ` +
        "Fund the deployer and run this again.",
    );
  }

  console.log(`Depositing ${ethers.formatEther(missing)} ETH at the proxy...`);
  const tx = await proxy.depositTo(vault, { value: missing });
  await tx.wait();
  console.log(`  proxy.reserves[vault] = ${ethers.formatEther(await proxy.reserves(vault))} ETH`);
}

/// Registers the vault a previous deployment used, so the users can migrate
/// their own reserves into this one.
///
/// A previous vault pays a user's reserve to the user's own address, so the
/// users withdraw it themselves and then migrate it in. The source is
/// registered here so the migration ledger on the new vault is complete.
async function registerMigrationSource(vaultContract, vaultDeployment) {
  const legacyVault = process.env.LEGACY_VAULT_ADDRESS || vaultDeployment.legacyVault;
  if (!legacyVault) {
    console.log("\nNo previous vault to register — nothing to migrate from.");
    return;
  }
  if (legacyVault.toLowerCase() === (await vaultContract.runner.getAddress()).toLowerCase()) {
    console.log("\nThe previous vault is this vault — nothing to migrate from.");
    return;
  }
  if (await vaultContract.migrationSources(legacyVault)) {
    console.log(`\nThe previous vault is already registered for migration: ${legacyVault}`);
    return;
  }
  console.log(`\nRegistering the previous vault for migration: ${legacyVault}`);
  const tx = await vaultContract.registerMigrationSource(legacyVault);
  await tx.wait();
  console.log("  vault.migrationSources[legacy] = true");
}

async function setupUnichainSepolia() {
  console.log("=== Wiring the SuperBridge settler on Unichain Sepolia ===");
  const [deployer] = await ethers.getSigners();

  const registryDeployment = readDeployment("./deployments/unichainSepolia-TrestleSubAccount.json");
  const settlerDeployment = readDeployment("./deployments/unichainSepolia-TrestleSuperBridgeSettler.json");
  const escrowDeployment = readDeployment("./deployments/baseSepolia-TrestleSuperBridgeEscrow.json");
  const registry = registryDeployment.address;
  const settler = settlerDeployment.address;
  const escrow = escrowDeployment.address;

  const registryContract = new ethers.Contract(
    registry,
    ["function bridgeCreditor() view returns (address)", "function setBridgeCreditor(address creditor)"],
    deployer,
  );
  const settlerContract = new ethers.Contract(
    settler,
    [
      "function subAccountContract() view returns (address)",
      "function sourceEscrow() view returns (address)",
      "function setSourceEscrow(address escrow)",
    ],
    deployer,
  );

  // The settler forwards every delivery to the registry, so a mismatch here
  // would send every user's ETH to the wrong contract.
  if ((await settlerContract.subAccountContract()) !== registry) {
    throw new Error(
      `The settler ${settler} was deployed for registry ${await settlerContract.subAccountContract()}, not ${registry}.`,
    );
  }
  console.log("Settler points at the right registry:", registry);

  const currentCreditor = await registryContract.bridgeCreditor();
  if (currentCreditor.toLowerCase() === settler.toLowerCase()) {
    console.log("The registry already accepts top-ups from the settler.");
  } else {
    // The registry's creditor is re-pointable, and the old creditor — the
    // CCIP receiver — stops working the moment it is replaced. That is the
    // cutover: there is one creditor, so the previous path goes dormant.
    if (currentCreditor !== ethers.ZeroAddress) {
      console.log(
        `Replacing the current creditor ${currentCreditor} with the settler. ` +
          "The previous top-up path stops being able to credit the registry.",
      );
    }
    console.log("Authorising the settler to credit the registry...");
    const tx = await registryContract.setBridgeCreditor(settler);
    await tx.wait();
    console.log("  registry.bridgeCreditor =", settler);
  }

  if ((await settlerContract.sourceEscrow()).toLowerCase() !== escrow.toLowerCase()) {
    console.log("Recording the source escrow on the settler...");
    const tx = await settlerContract.setSourceEscrow(escrow);
    await tx.wait();
    console.log("  settler.sourceEscrow =", escrow);
  } else {
    console.log("The settler already records the source escrow.");
  }
}

async function main() {
  // Hardhat 3 does not expose the network name — `hre.network.name` is
  // undefined — so the network is recognised by its chain id. The chain ids
  // are unambiguous inside this configuration: Base Sepolia is 84532 and
  // Unichain Sepolia is 1301.
  const { chainId } = await ethers.provider.getNetwork();
  if (chainId === BigInt(BASE.chainId)) {
    await setupBaseSepolia();
  } else if (chainId === BigInt(UNICHAIN.chainId)) {
    await setupUnichainSepolia();
  } else {
    throw new Error(
      `Run this on baseSepolia (${BASE.chainId}) or unichainSepolia (${UNICHAIN.chainId}), not chain ${chainId}.`,
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
