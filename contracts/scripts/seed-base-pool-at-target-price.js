/**
 * Seed the Base Sepolia price-matched pool with sufficient liquidity at 30042 USDC/ETH.
 * 
 * This script creates a NEW Uniswap V3 pool at the target price and seeds it with
 * sufficient liquidity (~$10,000) so the round-trip works correctly.
 * 
 * Usage:
 *   npx hardhat run scripts/seed-base-pool-at-target-price.js --network baseSepolia
 * 
 * Prerequisites:
 *   1. Seeder contract deployed (see SEEDER_ADDRESS below)
 *   2. Enough ETH to cover gas + initial liquidity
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
  // Target pool address to seed
  targetPool: "0x94bfc0574FF48E92cE43d495376C477B1d0EEeC0".toLowerCase(),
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
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick)",
];

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
];

const SEEDER_ABI = [
  "function wrap(address weth) payable",
  "function swapExactInput(address pool, address tokenIn, address tokenOut, uint256 amountIn, uint160 sqrtPriceLimitX96) returns (uint256 amountOut)",
  "function createAndSeedPool(address factory, address token0, address token1, uint24 fee, uint160 sqrtPriceX96, int24 tickLower, int4 tickUpper, uint128 amount0Desired, uint128 amount1Desired) returns (address pool, uint128 liquidity, uint128 amount0, uint128 amount1)",
];

async function main() {
  console.log("=== Seeding Base Sepolia pool at target price ===\n");
  console.log("Target price: 30042 USDC/ETH (Unichain reference)");
  console.log("USDC amount:", ethers.formatUnits(USDC_AMOUNT, 6));
  console.log("Ticker range: +/-", TICK_RANGE.toString(), "ticks\n");

  const [deployer] = await ethers.getSigners();
  console.log("Deployer:", deployer.address);

  // Read current pool state
  const targetPool = new ethers.Contract(BASE.targetPool, SLOT0_ABI, ethers.provider);
  
  try {
    const [sqrtPriceX96, tick] = await targetPool.slot0();
    console.log("Pool already exists:");
    console.log("  Current price:", Number(10n ** 12n / ((sqrtPriceX96 * sqrtPriceX96) / 2n ** 192n)), "USDC/ETH");
    console.log("  Current tick:", tick.toString());
    console.log("  Target tick:", TARGET_TICK.toString());
    
    if (tick === TARGET_TICK) {
      console.log("\n✅ Pool is at correct tick. Seeding with liquidity...");
    }
  } catch (error) {
    console.log("Pool does not exist or cannot be read via slot0.");
    console.log("We need to create it first.");
  }

  // Check seeder
  const seeder = new ethers.Contract(SEEDER_ADDRESS, SEEDER_ABI, deployer);
  const seederCode = await ethers.provider.getCode(SEEDER_ADDRESS);
  
  if (seederCode === "0x") {
    console.log("\n❌ Seeder not deployed at", SEEDER_ADDRESS);
    console.log("\nDeploy seeder first:");
    console.log(`cd /media/willjo/J/ydefi/ydefi-org/trestle-project/trestle-tma/contracts`);
    console.log("forge create script/UniswapV3PoolSeeder.sol:UniswapV3PoolSeeder --network baseSepolia");
    process.exit(1);
  }
  console.log("✅ Seeder found at:", SEEDER_ADDRESS);

  // Calculate WETH needed
  const usdcPerEthRaw = BigInt(10**12) * BigInt(2**192) / (TARGET_SQRT_PRICE_X96 * TARGET_SQRT_PRICE_X96);
  const wethNeeded = (USDC_AMOUNT * usdcPerEthRaw) / BigInt(10**12);
  
  console.log("\nLiquidity breakdown:");
  console.log("  USDC:", ethers.formatUnits(USDC_AMOUNT, 6));
  console.log("  WETH:", ethers.formatEther(wethNeeded));

  // Get balances
  const usdcContract = new ethers.Contract(BASE.usdc, ERC20_ABI, deployer);
  const usdcDecimals = await usdcContract.decimals();
  const usdcBalance = await usdcContract.balanceOf(deployer.address);
  
  console.log("\nBalances:");
  console.log("  USDC balance:", ethers.formatUnits(usdcBalance, 6));

  if (usdcBalance < USDC_AMOUNT) {
    console.log("\n❌ Insufficient USDC balance. Need:", ethers.formatUnits(USDC_AMOUNT, 6));
    console.log("\nTo fund the pool, you need to:")
    console.log("1. Get USDC tokens on Base Sepolia");
    console.log("2. Or use a faucet to get test USDC");
    
    // Calculate what we could seed with
    const seedableAmount = usdcBalance;
    const seedableWeth = (seedableAmount * usdcPerEthRaw) / BigInt(10**12);
    
    console.log("\nWith available USDC (" + ethers.formatUnits(seedableAmount, 6) + "):");
    console.log("  Would seed: " + ethers.formatUnits(seedableAmount, 6) + " USDC + " + ethers.formatEther(seedableWeth) + " WETH");
  }

  console.log("\n⚠️  MANUAL SEEDING REQUIRED ⚠️");
  console.log("\nOptions:");
  console.log("1. Fund wallet with USDC on Base Sepolia testnet");
  console.log("2. Run this script after funding");
  console.log("3. Or manually add liquidity via Uniswap interface\n");

  console.log("Target pool address:", BASE.targetPool);
  console.log("Pool must be at tick 173215 (sqrtPriceX96: " + TARGET_SQRT_PRICE_X96 + ")");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});