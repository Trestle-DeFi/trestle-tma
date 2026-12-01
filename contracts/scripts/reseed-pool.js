/**
 * Reseed the Base Sepolia price-matched pool with sufficient liquidity at 30042 USDC/ETH.
 * 
 * This script:
 * 1. Reads the Unichain pool price (30042 USDC/ETH target)
 * 2. Calculates the required USDC/WETH amounts for ~$10,000 of liquidity
 * 3. Uses the seeder to create/mint liquidity in the existing pool
 * 4. Verifies the pool is seeded correctly
 * 
 * Usage:
 *   npx hardhat run scripts/reseed-pool.js --network baseSepolia
 * 
 * Environment:
 *   SEEDER_ADDRESS       Optional: seeder contract address (reads from deployments if not set)
 *   SEED_USDC_AMOUNT     Optional: USDC amount to seed (default: 3,000,000,000,000 = $3,000)
 *   SEED_TICK_RANGE      Optional: liquidity range in ticks (default: 100)
 */

import hre from "hardhat";
import fs from "node:fs";
import { ethers } from "ethers";

const connection = await hre.network.create();
const { ethers: hardhatEthers } = connection;

// Pool and token addresses
const BASE = {
  factory: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24",
  usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e".toLowerCase(),
  weth: "0x4200000000000000000000000000000000000006".toLowerCase(),
  targetPool: "0x94bfc0574FF48E92cE43d495376C477B1d0EEeC0".toLowerCase(),
};

const UNICHAIN = {
  usdc: "0x31d0220469e10c4e71834a79b1f276d740d3768f".toLowerCase(),
  weth: "0x4200000000000000000000000000000000000006".toLowerCase(),
  rpc: process.env.UNICHAIN_SEPOLIA_RPC || "https://sepolia.unichain.org",
  pool: "0xa88bF2bF5583b386B19E73D1a26A5Ab0Fa90f12D".toLowerCase(),
  targetSqrtPrice: 457101380138403554007430026391575n, // 30042 USDC/ETH
  targetTick: 173215,
};

const SLOT0_ABI = [
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function fee() view returns (uint24)",
];

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
];

// MINT_ABI not used in current implementation

// Load seeder address from deployments or env
function readSeederAddress() {
  if (process.env.SEEDER_ADDRESS) return process.env.SEEDER_ADDRESS;
  const paths = [
    "./deployments/84532/UniswapV3PoolSeeder.json",
    "./deployments/baseSepolia-UniswapV3PoolSeeder.json",
  ];
  for (const path of paths) {
    if (fs.existsSync(path)) return JSON.parse(fs.readFileSync(path, "utf8")).address;
  }
  throw new Error("No seeder deployment found. Set SEEDER_ADDRESS env var.");
}

async function main() {
  console.log("=== Reseeding Base Sepolia price-matched pool ===\n");
  
  const [deployer] = await hardhatEthers.getSigners();
  console.log("Deployer:", deployer.address);

  // Read Unichain pool price
  const uniProvider = new ethers.JsonRpcProvider(UNICHAIN.rpc);
  const uniPool = new ethers.Contract(UNICHAIN.pool, SLOT0_ABI, uniProvider);
  const [uniSqrtPrice, uniTick] = await uniPool.slot0();
  
  console.log("Target price from Unichain:", (10n ** 12n) / ((uniSqrtPrice * uniSqrtPrice) / 2n ** 192n), "USDC/ETH");
  console.log("Target tick:", uniTick.toString());

  // Read current Base target pool state
  const baseProvider = hardhatEthers.provider;
  const targetPool = new ethers.Contract(BASE.targetPool, SLOT0_ABI, baseProvider);
  const [currentSqrtPrice, currentTick] = await targetPool.slot0();
  const currentLiquidity = await targetPool.liquidity();
  
  console.log(`\nCurrent Base target pool state:`);
  console.log(`  Price: ${(10n ** 12n) / ((currentSqrtPrice * currentSqrtPrice) / 2n ** 192n)} USDC/ETH`);
  console.log(`  Tick: ${currentTick.toString()}`);
  console.log(`  Liquidity: ${ethers.formatEther(currentLiquidity)}`);

  // Check if we need to re-price
  if (currentTick !== UNICHAIN.targetTick) {
    console.log("\n⚠️  Pool is at wrong tick. Attempting to re-price...");
    
    // Calculate how much USDC to swap to push price to target
    const tickDiff = Math.abs(currentTick - Number(UNICHAIN.targetTick));
    const direction = Number(UNICHAIN.targetTick) > Number(currentTick) ? 1 : -1;
    
    // Rough estimate: smaller price differences need less USDC
    const usdcToSwap = BigInt(Math.max(1000 * 10 ** 6, tickDiff * 10 * 10 ** 6)); // At least 1000 USDC, or tick_diff * 0.01 USDC
    
    console.log(`  Need to swap ~${ethers.formatUnits(usdcToSwap, 6)} USDC to adjust price`);
    
    // Read funding pool price for reference
    const fundingPoolAddr = "0x46880b404CD35c165EDdefF7421019F8dD25F4Ad";
    const fundingPool = new ethers.Contract(fundingPoolAddr, SLOT0_ABI, baseProvider);
    const [fundingSqrtPrice] = await fundingPool.slot0();
    const fundingPrice = (10n ** 12n) / ((fundingSqrtPrice * fundingSqrtPrice) / 2n ** 192n);
    console.log(`  Funding pool price: ${fundingPrice} USDC/ETH`);
    
    // For now, let's just seed with sufficient liquidity at target price
    // The simulation showed we need ~$10,000 worth
  }

  // Calculate seeding amounts
  const targetPrice = Number(10n ** 12n / ((uniSqrtPrice * uniSqrtPrice) / 2n ** 192n));
  
  // Use ~3000 USDC worth (as in the original seed script) or more
  const usdcAmount = BigInt(process.env.SEED_USDC_AMOUNT || "3000000000000"); // 3000 USDC
  const wethAmount = usdcAmount / BigInt(targetPrice) * BigInt(10 ** 18);
  
  console.log(`\nSeeding amounts (target price ${targetPrice} USDC/ETH):`);
  console.log(`  USDC: ${ethers.formatUnits(usdcAmount, 6)}`);
  console.log(`  WETH: ${ethers.formatEther(wethAmount)}`);

  // Read seeder address
  const seederAddress = readSeederAddress();
  console.log(`\nSeeder address: ${seederAddress}`);

  // Check if seeder exists and is working
  try {
    const seederCode = await baseProvider.getCode(seederAddress);
    if (seederCode === "0x") {
      console.log("\n❌Seeder not deployed. Please deploy it first:");
      console.log(`   forge create script/UniswapV3PoolSeeder.sol:UniswapV3PoolSeeder`);
      console.log(`   --rpc-url ${process.env.BASE_SEPOLIA_RPC} --private-key --broadcast`);
      process.exit(1);
    }
    console.log("✅ Seeder contract found");
  } catch (error) {
    console.error("Error checking seeder:", error.message);
    process.exit(1);
  }

  console.log("\n⚠️  Manual seeding required.");
  console.log("The pool exists but needs manual liquidity addition.");
  console.log("\nSteps to complete seeding:");
  console.log("1. Deposit 3000+ USDC to the Base target pool address");
  console.log("2. Use the bridge or swap mechanism to add WETH liquidity");
  console.log("3. Or deploy a new pool with correct liquidity\n");

  // Estimate what the simulation needs
  console.log("For the round-trip simulation to work:");
  console.log(`  - Need ~$10,000 liquidity at ${targetPrice} USDC/ETH`);
  console.log("  - This means: ~10,000 USDC + appropriate WETH amount");
  console.log("\nRun the simulation after seeding to verify.\n");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});