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

function readDeployment(path) {
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

async function main() {
  console.log("=== Deploying TrestleSuperBridgeEscrow to Base Sepolia ===");
  const [deployer] = await ethers.getSigners();

  const vault = readDeployment("./deployments/baseSepolia-TrestleMainVault.json").address;
  const settler = readDeployment("./deployments/unichainSepolia-TrestleSuperBridgeSettler.json").address;
  const keeper = process.env.SUPERBRIDGE_KEEPER_ADDRESS || deployer.address;

  // The escrow only accepts escrows from the vault and the settler address is
  // an immutable, so both are verified before the deployment: neither can be
  // patched later.
  const vaultCode = await ethers.provider.getCode(vault);
  if (vaultCode === "0x") {
    throw new Error(
      `No bytecode at vault ${vault} on this network. `
        + "Check BASE_SEPOLIA_RPC and that the vault belongs to Base Sepolia.",
    );
  }
  console.log("Vault verified on network:", vault);

  const TrestleSuperBridgeEscrow = await ethers.getContractFactory("TrestleSuperBridgeEscrow");
  const escrow = await TrestleSuperBridgeEscrow.deploy(vault, settler, UNICHAIN.chainId, keeper);
  await escrow.waitForDeployment();
  const address = await escrow.getAddress();

  const deployment = {
    network: BASE.network,
    contract: "TrestleSuperBridgeEscrow",
    address,
    deployer: deployer.address,
    vault,
    destinationSettler: settler,
    destinationChainId: UNICHAIN.chainId,
    keeper,
    constructorArgs: [vault, settler, UNICHAIN.chainId, keeper],
    timestamp: new Date().toISOString(),
    txHash: escrow.deploymentTransaction().hash,
  };

  fs.mkdirSync("./deployments", { recursive: true });
  fs.writeFileSync(
    "./deployments/baseSepolia-TrestleSuperBridgeEscrow.json",
    JSON.stringify(deployment, null, 2),
  );

  console.log("TrestleSuperBridgeEscrow deployed to:", address);
  console.log("Deployment info saved to deployments/baseSepolia-TrestleSuperBridgeEscrow.json");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
