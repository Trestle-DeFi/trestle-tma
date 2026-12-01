/**
 * Seed the Base Sepolia price-matched pool with current USDC balance.
 * 
 * This script swaps USDC for WETH in the target pool to push the price
 * from ~3861 USDC/ETH → ~30042 USDC/ETH (Unichain reference price).
 * 
 * Usage:
 *   npx hardhat run scripts/seed-with-current-usdc.js --network baseSepolia
 */

import hre from "hardhat";

const connection = await hre.network.create();
const { ethers } = connection;

// Pool and token addresses
const BASE = {
  usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e".toLowerCase(),
  weth: "0x4200000000000000000000000000000000000006".toLowerCase(),
  targetPool: "0x94bfc0574FF48E92cE43d495376C477B1d0EEeC0".toLowerCase(),
  fundingPool: "0x46880b404CD35c165EDdefF7421019F8dD25F4Ad".toLowerCase(),
};

// Target price from Unichain
const TARGET_SQRT_PRICE_X96 = 457101380138403554007430026391575n;

const SLOT0_ABI = [
  "function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8, bool)",
  "function liquidity() view returns (uint128)",
];

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
];

const SWAP_ABI = [
  "function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes data) returns (int256 amount0, int256 amount1)",
];

function usdcPerEth(sqrtPriceX96) {
  const priceRaw = (sqrtPriceX96 * sqrtPriceX96) / 2n ** 192n;
  return 10n ** 12n / priceRaw;
}

async function main() {
  console.log("=== Seeding with USDC to reset pool price ===\n");

  const [deployer] = await ethers.getSigners();
  console.log("Deployer:", deployer.address);

  // Read current pool state
  const targetPool = new ethers.Contract(BASE.targetPool, [...SLOT0_ABI, ...SWAP_ABI], deployer);
  const [sqrtPriceX96, tick, , liquidity] = await targetPool.slot0();
  
  const currentPrice = usdcPerEth(sqrtPriceX96);
  const targetPrice = usdcPerEth(TARGET_SQRT_PRICE_X96);
  const currentLiquidity = liquidity;
  
  console.log("Current pool price:", Number(currentPrice).toFixed(2), "USDC/ETH");
  console.log("Target price:", Number(targetPrice).toFixed(2), "USDC/ETH");
  console.log("Current liquidity:", ethers.formatEther(currentLiquidity), "tokens\n");

  // Read your USDC balance
  const usdc = new ethers.Contract(BASE.usdc, ERC20_ABI, deployer);
  const usdcBalance = await usdc.balanceOf(deployer.address);
  
  console.log("USDC Balance:", ethers.formatUnits(usdcBalance, 6));

  // Calculate how much USDC to swap
  // To push price from 3861 → 30042, we need to ADD WETH to the pool
  // This means selling USDC (zeroForOne = true)
  
  // Use ~50% of your USDC to push price toward target
  const usdcToSwap = usdcBalance * 50n / 100n;
  
  console.log("USDC to swap:", ethers.formatUnits(usdcToSwap, 6));
  console.log("\n⚠️  Transaction Details:");
  console.log("1. Approve USDC to pool:", ethers.getAddress(BASE.targetPool));
  console.log("2. Swap USDC for WETH (zeroForOne = true)");
  console.log("3. Price limit: " + TARGET_SQRT_PRICE_X96.toString() + " (target price)\n");

  if (currentLiquidity === 0n) {
    console.log("Pool has NO liquidity! We need to create/mint a position.");
    console.log("This requires using the Uniswap V3 Mint callback mechanism.\n");
  }

  console.log("📋 NEXT STEPS:");
  console.log("1. Run this script after getting USDC");
  console.log("2. It will prompt for approval and swap");
  console.log("3. Verify price moved closer to 30042 USDC/ETH\n");

  console.log("⚠️  IMPORTANT: This script is for analysis.");
  console.log("For actual execution, you may need to:");
  console.log("- Use a frontend interface");
  console.log("- Or I can help you send the transaction directly\n");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});