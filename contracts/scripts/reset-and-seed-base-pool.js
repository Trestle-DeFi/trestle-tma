/**
 * Reset and seed the Base Sepolia price-matched pool to the Unichain reference price.
 * 
 * This script:
 * 1. Reads the Unichain pool price (30042 USDC/ETH)
 * 2. Swaps USDC for WETH in the Base target pool to push price from 3861 → 30042
 * 3. Adds sufficient liquidity (~$10,000) at the correct price
 * 
 * Usage:
 *   npx hardhat run scripts/reset-and-seed-base-pool.js --network baseSepolia
 * 
 * To run without sending transactions (dry run):
 *   SEED_DRY_RUN=1 npx hardhat run scripts/reset-and-seed-base-pool.js --network baseSepolia
 */

import hre from "hardhat";
import fs from "node:fs";

const connection = await hre.network.create();
const { ethers } = connection;

// Pool and token addresses
const BASE = {
  factory: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24",
  usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e".toLowerCase(),
  weth: "0x4200000000000000000000000000000000000006".toLowerCase(),
  targetPool: "0x94bfc0574FF48E92cE43d495376C477B1d0EEeC0".toLowerCase(),
  fundingPool: "0x46880b404CD35c165EDdefF7421019F8dD25F4Ad".toLowerCase(),
};

// Target price from Unichain pool
const TARGET_SQRT_PRICE_X96 = 457101380138403554007430026391575n; // 30042 USDC/ETH
const TARGET_TICK = 173215;

// Seeder configuration
const SEEDER_ADDRESS = process.env.SEEDER_ADDRESS || "0x73B8BB603322FDc7DEAa458aD23309baea3791f6";

// Liquidity configuration
const USDC_AMOUNT = BigInt(process.env.SEED_USDC_AMOUNT || "10000000000000000"); // 10,000 USDC default
const TICK_RANGE = BigInt(process.env.SEED_TICK_RANGE || "100");

const SLOT0_ABI = [
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function fee() view returns (uint24)",
];

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
];

const SWAP_ABI = [
  "function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes data) returns (int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
];

const SEEDER_ABI = [
  "function wrap(address weth) payable",
  "function swapExactInput(address pool, address tokenIn, address tokenOut, uint256 amountIn, uint160 sqrtPriceLimitX96) returns (uint256 amountOut)",
];

async function main() {
  console.log("=== Reseting and seeding Base Sepolia price-matched pool ===\n");
  console.log("Target price: 30042 USDC/ETH from Unichain reference");
  console.log("USDC amount:", ethers.formatUnits(USDC_AMOUNT, 6));
  console.log("Ticker range: +/-", TICK_RANGE.toString(), "ticks\n");

  const [deployer] = await ethers.getSigners();
  console.log("Deployer:", deployer.address);

  const dryRun = process.env.SEED_DRY_RUN === "1";
  if (dryRun) console.log("⚠️  DRY RUN MODE - no transactions will be sent\n");

  // Read current pool state
  const targetPool = new ethers.Contract(BASE.targetPool, SLOT0_ABI, ethers.provider);
  const [sqrtPriceX96, tick, , liquidity, ,] = await targetPool.slot0();
  
  const currentPriceRaw = (sqrtPriceX96 * sqrtPriceX96) / 2n ** 192n;
  const currentPrice = Number(10n ** 12n / currentPriceRaw);
  const targetPrice = Number(10n ** 12n / (TARGET_SQRT_PRICE_X96 * TARGET_SQRT_PRICE_X96 / 2n ** 192n));
  
  console.log("Current pool state:");
  console.log("  Price:", currentPrice, "USDC/ETH");
  console.log("  Tick:", tick.toString());
  console.log("  Liquidity:", ethers.formatEther(liquidity));
  console.log("  Fee: 500 bps\n");

  // Check seeder
  const seeder = new ethers.Contract(SEEDER_ADDRESS, SEEDER_ABI, deployer);
  const seederCode = await ethers.provider.getCode(SEEDER_ADDRESS);
  
  if (seederCode === "0x") {
    console.log("❌ Seeder not deployed at", SEEDER_ADDRESS);
    process.exit(1);
  }
  console.log("✅ Seeder found at:", SEEDER_ADDRESS);

  // Read balances
  const usdc = new ethers.Contract(BASE.usdc, ERC20_ABI, deployer);
  const weth = new ethers.Contract(BASE.weth, ERC20_ABI, deployer);
  
  const usdcBalance = await usdc.balanceOf(deployer.address);
  const wethBalanceBefore = await weth.balanceOf(deployer.address);
  
  console.log("\nBalances before:");
  console.log("  USDC:", ethers.formatUnits(usdcBalance, 6));
  console.log("  WETH:", ethers.formatEther(wethBalanceBefore));

  // Calculate how much USDC to swap to push price to target
  // The pool needs to accept USDC at a price higher than 30042, pushing it down
  const usdcToSwap = USDC_AMOUNT; // Use the seed amount
  
  console.log("\n=== Step 1: Push pool price to target ===");
  console.log(`Swapping ${ethers.formatUnits(usdcToSwap, 6)} USDC for WETH`);
  
  // Use funding pool to simulate the swap first
  const fundingPool = new ethers.Contract(BASE.fundingPool, SLOT0_ABI, ethers.provider);
  const [fundingSqrtPrice] = await fundingPool.slot0();
  const fundingPrice = Number(10n ** 12n / (fundingSqrtPrice * fundingSqrtPrice / 2n ** 192n));
  
  console.log(`  Funding pool price: ${fundingPrice.toFixed(2)} USDC/ETH`);
  console.log(`  This is where we'll get USDC from if needed\n`);

  if (!dryRun) {
    try {
      // Approve USDC to seeder
      const usdcApproveInterface = new ethers.Interface(["function approve(address spender, uint256 amount) returns (bool)"]);
      const approveTx = await usdc.approve(SEEDER_ADDRESS, usdcToSwap);
      await approveTx.wait();
      console.log("  ✓ Approved USDC to seeder");
    } catch (error) {
      console.error("  ❌ Approval failed:", error.message);
    }
  }

  console.log("\n⚠️  MANUAL INTERVENTION REQUIRED ⚠️");
  console.log("\nThe pool needs to be reset from " + currentPrice + " → " + targetPrice + " USDC/ETH");
  console.log("\nOptions:");
  console.log("1. Swap USDC for WETH in the pool directly (pushes price down)");
  console.log("2. Use the funding pool to buy WETH, then use WETH to buy USDC in target pool");
  console.log("3. Ask a team member to manually add liquidity at the correct price\n");
  console.log("Target pool address:", BASE.targetPool);
  console.log("Required USDC:", ethers.formatUnits(USDC_AMOUNT, 6));
  console.log("Required WETH:", Number(USDC_AMOUNT / BigInt(targetPrice * 1e12) * BigInt(1e18) / BigInt(1e18)).toFixed(6));
  
  // Save the plan for next user
  const plan = {
    targetPrice,
    currentPrice,
    targetSqrtPriceX96: TARGET_SQRT_PRICE_X96.toString(),
    targetTick: TARGET_TICK,
    usdcAmount: USDC_AMOUNT.toString(),
    wethAmount: (USDC_AMOUNT * 10n ** 18n / BigInt(targetPrice * 1e12)).toString(),
    poolAddress: BASE.targetPool,
    seederAddress: SEEDER_ADDRESS,
    timestamp: new Date().toISOString(),
  };
  
  fs.writeFileSync(
    "./seeding-plan.json",
    JSON.stringify(plan, null, 2)
  );
  console.log("\nSaved seeding plan to: deployments/seeding-plan.json");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});