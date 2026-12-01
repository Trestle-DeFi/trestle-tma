import hre from "hardhat";
import fs from "node:fs";

const connection = await hre.network.create();
const { ethers } = connection;

function readDeployment(path) {
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

async function main() {
  console.log("=== Configure Base Sepolia Set & Forget Contracts ===\n");
  const vaultAddress = readDeployment(
    "./deployments/baseSepolia-TrestleMainVault.json",
  ).address;
  const bridgeAddress = readDeployment(
    "./deployments/baseSepolia-TrestleCCIPBridge.json",
  ).address;
  const receiverAddress = readDeployment(
    "./deployments/unichainSepolia-TrestleCCIPReceiver.json",
  ).address;
  const [deployer] = await ethers.getSigners();

  const vault = (await ethers.getContractFactory("TrestleMainVault")).attach(
    vaultAddress,
  );

  // The origin chain id is part of every request id, so the vault and the
  // reactive guard have to agree on it. A mismatch makes every callback
  // revert with "Invalid request ID" — a silent, total stop of the system.
  const guardDeployment = readDeployment(
    "./deployments/lasnaTestnet-TrestleReactiveGuard.json",
  );
  const expectedOriginChainId = BigInt(
    process.env.ORIGIN_CHAIN_ID || guardDeployment.originChainId || 1301,
  );
  const vaultOriginChainId = await vault.originChainId();
  if (vaultOriginChainId !== expectedOriginChainId) {
    throw new Error(
      `Vault origin chain ${vaultOriginChainId} does not match the guard's ${expectedOriginChainId}. ` +
        "Every callback would revert with 'Invalid request ID'.",
    );
  }
  console.log("Vault origin chain id:", vaultOriginChainId.toString());

  // The vault's bridge can only be configured once: a re-pointable bridge
  // would let the owner route every user's reserve to a contract they
  // control.
  if ((await vault.topupBridge()) !== bridgeAddress) {
    await (await vault.setTopupBridge(bridgeAddress)).wait();
    console.log("Vault topupBridge configured");
  }

  const bridge = (
    await ethers.getContractFactory("TrestleCCIPBridge")
  ).attach(bridgeAddress);
  // The bridge's vault is immutable — it was pinned at deployment.
  const bridgeVault = await bridge.vault();
  if (bridgeVault.toLowerCase() !== vaultAddress.toLowerCase()) {
    throw new Error(
      `Bridge vault ${bridgeVault} does not match vault ${vaultAddress}. ` +
        "The bridge pins its vault at deployment: redeploy the bridge and the vault.",
    );
  }
  // The destination receiver can only be configured once, for the same
  // reason: the receiver is deployed after the bridge, so it cannot be a
  // constructor argument.
  if ((await bridge.destinationReceiver()) !== receiverAddress) {
    await (await bridge.setDestinationReceiver(receiverAddress)).wait();
    console.log("Bridge destinationReceiver configured");
  }

  // The CCIP fee is paid out of the incoming funding, so the bridge itself
  // needs no capital at all. `feeReserve` is an optional emergency buffer:
  // it is real capital deposited into the bridge, which covers a fee that
  // drifts above the quote.
  const feeReserve = process.env.CCIP_FEE_RESERVE_WEI || "0";
  if (BigInt(feeReserve) > 0n && (await bridge.feeReserve()) < BigInt(feeReserve)) {
    await (await bridge.depositFeeReserve({ value: BigInt(feeReserve) })).wait();
    console.log("Bridge feeReserve funded");
  }

  const destinationGasLimit = process.env.CCIP_DESTINATION_GAS_LIMIT || "500000";
  if ((await bridge.destinationGasLimit()) !== BigInt(destinationGasLimit)) {
    await (await bridge.setDestinationGasLimit(destinationGasLimit)).wait();
    console.log("Bridge destinationGasLimit configured");
  }

  // Protocol capital is zero: the bridge never pays a CCIP fee out of its own
  // balance, it reserves the fee out of the user's funding instead.
  const feeQuote = await bridge.quoteFee();
  console.log("Quoted CCIP fee per top-up:", ethers.formatEther(feeQuote), "ETH (charged to the user's reserve)");
  console.log("Bridge balance:", ethers.formatEther(await ethers.provider.getBalance(bridgeAddress)), "ETH");

  // Every user funds their own reserve. This is a USER deposit made by the
  // signer, credited to the signer's own balance — not a protocol-owned pot
  // that the deployer has to keep topped up. Use setup:user.js to onboard a
  // different user with their own key.
  const vaultFundingWei = process.env.VAULT_FUNDING_WEI;
  if (vaultFundingWei) {
    const current = await vault.balances(deployer.address);
    if (current < BigInt(vaultFundingWei)) {
      const tx = await vault.depositFor(deployer.address, { value: BigInt(vaultFundingWei) - current });
      await tx.wait();
      console.log("Reserve funded for", deployer.address, "(user deposit)");
    }
  } else {
    console.log("VAULT_FUNDING_WEI not set — no reserve funded (run setup:user.js to fund your own)");
  }

  console.log("Deployer:", deployer.address);
  console.log("Vault:", vaultAddress);
  console.log("Bridge:", bridgeAddress);
  console.log("Unichain receiver:", receiverAddress);
  console.log("=== Base Sepolia Configuration Complete ===");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

