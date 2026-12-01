import hre from "hardhat";
import fs from "node:fs";
import { ZeroAddress } from "ethers";

const connection = await hre.network.create();
const { ethers } = connection;

const UNICHAIN = {
  // The CCIP router is chain-specific. 0xD3b06cEb... is the BASE Sepolia
  // router and 0x5b7D7CDf... is the UNICHAIN Sepolia router. The receiver
  // stores this address as an immutable and only accepts ccipReceive from
  // it, so pointing it at the wrong chain's router makes every delivery
  // revert with "Only router".
  //
  // Do NOT confuse it with 0x6dFD89Ff...: that is Unichain's CCIP *cursed*
  // contract, which is called by the router but never calls the receiver.
  ccipRouter: "0x5b7D7CDf03871dc9Eb00830B027e70A75bd3DC95",
  usdc: "0x31d0220469e10c4e71834a79b1f276d740d3768f",
  weth: "0x4200000000000000000000000000000000000006",
  // Price-matched f10k pool for the round-trip (30042 USDC/ETH).
  pool: "0xa88bF2bF5583b386B19E73D1a26A5Ab0Fa90f12D",
  destinationSelector: "14135854469784514356",
  sourceSelector: "10344971235874465080",
};

function readDeployment(path) {
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

async function main() {
  console.log("=== Deploying TrestleCCIPReceiver to Unichain Sepolia ===");
  const [deployer] = await ethers.getSigners();
  const sourceBridge = readDeployment("./deployments/baseSepolia-TrestleCCIPBridge.json").address;
  const subAccount = readDeployment("./deployments/unichainSepolia-TrestleSubAccount.json").address;

  // The receiver stores the router as an IMMUTABLE and only accepts
  // ccipReceive from it, so a wrong router address can never be patched
  // later: every delivery would revert with "Only router". The two chains'
  // routers have no code on each other, and Unichain's CCIP *cursed*
  // contract also has code while never calling the receiver, so the guard
  // below checks the actual router behaviour instead of mere code presence.
  const routerCode = await ethers.provider.getCode(UNICHAIN.ccipRouter);
  if (routerCode === "0x") {
    throw new Error(
      `No bytecode at CCIP router ${UNICHAIN.ccipRouter} on this network. `
        + "Check UNICHAIN_SEPOLIA_RPC and that the router address belongs to Unichain Sepolia.",
    );
  }
  // `ccipSend(uint64,EVM2AnyMessage)` is the router's entry point; the
  // cursed contract does not implement it.
  const routerInterface = new ethers.Interface([
    "function ccipSend(uint64 destinationChainSelector, (bytes receiver, bytes data, (address token, uint256 amount)[] tokenAmounts, address feeToken, bytes extraArgs) message) payable returns (bytes32)",
    "function getFee(uint64 destinationChainSelector, (bytes receiver, bytes data, (address token, uint256 amount)[] tokenAmounts, address feeToken, bytes extraArgs) message) view returns (uint256)",
  ]);
  for (const signature of ["ccipSend", "getFee"]) {
    const fragment = routerInterface.getFunction(signature);
    if (!routerCode.includes(fragment.selector.slice(2))) {
      throw new Error(
        `CCIP router ${UNICHAIN.ccipRouter} does not implement ${signature}() on this network. `
          + "This address is not the CCIP router for Unichain Sepolia.",
      );
    }
  }
  console.log("CCIP router verified on network:", UNICHAIN.ccipRouter);

  const TrestleSubAccount = await ethers.getContractFactory("TrestleSubAccount");
  const subAccountContract = TrestleSubAccount.attach(subAccount);

  const TrestleCCIPReceiver = await ethers.getContractFactory("TrestleCCIPReceiver");
  const receiver = await TrestleCCIPReceiver.deploy(
    sourceBridge,
    UNICHAIN.ccipRouter,
    UNICHAIN.sourceSelector,
    UNICHAIN.destinationSelector,
    UNICHAIN.usdc,
    UNICHAIN.weth,
    UNICHAIN.pool,
    subAccount,
  );
  await receiver.waitForDeployment();
  const address = await receiver.getAddress();

  const deployment = {
    network: "unichainSepolia",
    contract: "TrestleCCIPReceiver",
    address,
    deployer: deployer.address,
    sourceBridge,
    subAccount,
    constructorArgs: [
      sourceBridge,
      UNICHAIN.ccipRouter,
      UNICHAIN.sourceSelector,
      UNICHAIN.destinationSelector,
      UNICHAIN.usdc,
      UNICHAIN.weth,
      UNICHAIN.pool,
      subAccount,
    ],
    ...UNICHAIN,
    timestamp: new Date().toISOString(),
    txHash: receiver.deploymentTransaction().hash,
  };

  fs.mkdirSync("./deployments", { recursive: true });
  fs.writeFileSync(
    "./deployments/unichainSepolia-TrestleCCIPReceiver.json",
    JSON.stringify(deployment, null, 2),
  );

  // Authorize this receiver to credit native ETH to the sub-account.
  if ((await subAccountContract.bridgeCreditor()) !== address) {
    const tx = await subAccountContract.setBridgeCreditor(address);
    await tx.wait();
  }
  console.log("TrestleCCIPReceiver deployed to:", address);
  console.log("Sub-account bridgeCreditor configured");
  console.log("Deployment info saved to deployments/unichainSepolia-TrestleCCIPReceiver.json");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
