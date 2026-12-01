import hre from "hardhat";
import fs from "node:fs";

const connection = await hre.network.create();
const { ethers } = connection;

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

async function main() {
  console.log("=== Deploying TrestleMainVault to Base Sepolia ===");
  const [deployer] = await ethers.getSigners();
  const callbackProxy = requiredEnv("REACTIVE_CALLBACK_PROXY_BASE_SEPOLIA");
  const reactiveSender =
    process.env.REACTIVE_GUARD_ADDRESS ||
    JSON.parse(
      fs.readFileSync("./deployments/lasnaTestnet-TrestleReactiveGuard.json", "utf8"),
    ).address;

  // The origin chain id is part of every request id, so the vault and the
  // reactive guard have to agree on it. It used to be hard-coded in the
  // vault while the guard took it as a constructor argument, and a mismatch
  // made every callback revert with "Invalid request ID" — a silent, total
  // stop of the whole system.
  const originChainId = BigInt(process.env.ORIGIN_CHAIN_ID || "1301");

  console.log("Deployer:", deployer.address);
  console.log("Reactive callback proxy:", callbackProxy);
  console.log("Reactive callback sender:", reactiveSender);
  console.log("Origin chain id:", originChainId.toString());

  const TrestleMainVault = await ethers.getContractFactory("TrestleMainVault");
  const mainVault = await TrestleMainVault.deploy(
    callbackProxy,
    reactiveSender,
    originChainId,
  );
  await mainVault.waitForDeployment();
  const address = await mainVault.getAddress();

  const deployment = {
    network: "baseSepolia",
    contract: "TrestleMainVault",
    address,
    deployer: deployer.address,
    callbackProxy,
    reactiveSender,
    originChainId: originChainId.toString(),
    constructorArgs: [callbackProxy, reactiveSender, originChainId.toString()],
    timestamp: new Date().toISOString(),
    txHash: mainVault.deploymentTransaction().hash,
  };

  fs.mkdirSync("./deployments", { recursive: true });

  // A redeployment leaves the users' reserves in the old vault, and the old
  // vault pays a user's reserve to the user's own address — so the users
  // migrate their own funds. The previous deployment is kept so the setup
  // script can register it as a migration source on the new vault.
  const deploymentPath = "./deployments/baseSepolia-TrestleMainVault.json";
  if (fs.existsSync(deploymentPath)) {
    const previous = JSON.parse(fs.readFileSync(deploymentPath, "utf8"));
    if (previous.address && previous.address !== address) {
      fs.writeFileSync(
        "./deployments/baseSepolia-TrestleMainVault-legacy.json",
        JSON.stringify(previous, null, 2),
      );
      deployment.legacyVault = previous.address;
      console.log("Previous vault kept for migration:", previous.address);
    }
  }

  fs.writeFileSync(deploymentPath, JSON.stringify(deployment, null, 2));
  console.log("TrestleMainVault deployed to:", address);
  console.log("Deployment info saved to deployments/baseSepolia-TrestleMainVault.json");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
