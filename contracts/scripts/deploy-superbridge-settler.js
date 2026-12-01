import hre from "hardhat";
import fs from "node:fs";

const connection = await hre.network.create();
const { ethers } = connection;

// The settler lives on the destination chain and the escrow on the source
// chain, so each deployment needs the other one's address. The settler is
// deployed first because the escrow pins it as an immutable.
const UNICHAIN = {
  network: "unichainSepolia",
  chainId: 1301,
};

const BASE = {
  network: "baseSepolia",
  chainId: 84532,
};

function readDeployment(path) {
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

async function main() {
  console.log("=== Deploying TrestleSuperBridgeSettler to Unichain Sepolia ===");
  const [deployer] = await ethers.getSigners();

  const subAccount = readDeployment("./deployments/unichainSepolia-TrestleSubAccount.json").address;
  const keeper = process.env.SUPERBRIDGE_KEEPER_ADDRESS || deployer.address;

  // The settler forwards every delivery to the sub-account registry, so it
  // must be the contract that actually holds the users' balances. A wrong
  // address here can never be patched later: it is an immutable, so every
  // delivery would send the user's ETH to the wrong place.
  const subAccountCode = await ethers.provider.getCode(subAccount);
  if (subAccountCode === "0x") {
    throw new Error(
      `No bytecode at sub-account registry ${subAccount} on this network. `
        + "Check UNICHAIN_SEPOLIA_RPC and that the registry belongs to Unichain Sepolia.",
    );
  }
  console.log("Sub-account registry verified on network:", subAccount);

  const TrestleSuperBridgeSettler = await ethers.getContractFactory("TrestleSuperBridgeSettler");
  const settler = await TrestleSuperBridgeSettler.deploy(subAccount, BASE.chainId, keeper);
  await settler.waitForDeployment();
  const address = await settler.getAddress();

  const deployment = {
    network: UNICHAIN.network,
    contract: "TrestleSuperBridgeSettler",
    address,
    deployer: deployer.address,
    subAccount,
    sourceEscrow: "0x0000000000000000000000000000000000000000",
    sourceChainId: BASE.chainId,
    keeper,
    constructorArgs: [subAccount, BASE.chainId, keeper],
    timestamp: new Date().toISOString(),
    txHash: settler.deploymentTransaction().hash,
  };

  fs.mkdirSync("./deployments", { recursive: true });
  fs.writeFileSync(
    "./deployments/unichainSepolia-TrestleSuperBridgeSettler.json",
    JSON.stringify(deployment, null, 2),
  );

  console.log("TrestleSuperBridgeSettler deployed to:", address);
  console.log("Deployment info saved to deployments/unichainSepolia-TrestleSuperBridgeSettler.json");
  console.log("Next: deploy the escrow on Base Sepolia, then run setup-superbridge.js");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
