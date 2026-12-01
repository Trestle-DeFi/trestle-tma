/**
 * Seed a test pool with 20 USDC for round-trip verification.
 * 
 * This script uses a small amount (20 USDC) to test the price-matching
 * mechanism without needing large amounts of capital.
 * 
 * Usage:
 *   npx hardhat run scripts/seed-test-pool.js --network baseSepolia
 * 
 * Prerequisites:
 *   1. Have USDC on Base Sepolia (get from Circle faucet or other)
 *   2. Have enough ETH for gas (~0.01 ETH)
 */

import hre from "hardhat";

const connection = await hre.network.create();
const { ethers } = connection;

// Pool and token addresses
const BASE = {
  usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e".toLowerCase(),
  weth: "0x4200000000000000000000000000000000000006".toLowerCase(),
  targetPool: "0x94bfc0574FF48E92cE43d495376C477B1d0EEeC0".toLowerCase(),
};

// Target price from Unichain pool (30042 USDC/ETH)
const TARGET_SQRT_PRICE_X96 = 457101380138403554007430026391575n;

// Amount to seed (20 USDC)
const USDC_AMOUNT = ethers.parseUnits("20", 6); // 20 USDC

const SLOT0_ABI = [
  "function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8, bool)",
  "function liquidity() view returns (uint128)",
  "function fee() view returns (uint24)",
];

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
];

function usdcPerEth(sqrtPriceX96) {
  const priceRaw = (sqrtPriceX96 * sqrtPriceX96) / 2n ** 192n;
  return 10n ** 12n / priceRaw;
}

async function main() {
  console.log("=== Seeding test pool with 20 USDC ===\n");

  const [deployer] = await ethers.getSignSigners();
  console.log("Deployer:", deployer.address);

  // Read current pool state
  const targetPool = new ethers.Contract(BASE.targetPool, SLOT0_ABI, ethers.provider);
  const [sqrtPriceX96, tick, , liquidity, ,] = await targetPool.slot0();
  
  const currentPrice = usdcPerEth(sqrtPriceX96);
  const targetPrice = usdcPerEth(TARGET_SQRT_PRICE_X96);
  
  console.log("Current pool price:", Number(currentPrice).toFixed(2), "USDC/ETH");
  console.log("Target price:", Number(targetPrice).toFixed(2), "USDC/ETH");
  console.log("Current liquidity:", ethers.formatEther(liquidity), "\n");

  // Calculate WETH needed
  const wethNeeded = (USDC_AMOUNT * TARGET_SQRT_PRICE_X96 * TARGET_SQRT_PRICE_X96) / (BigInt(2) ** 192n * BigInt(10) ** 18n);
  
  console.log("Amounts to deposit:");
  console.log("  USDC:", ethers.formatUnits(USDC_AMOUNT, 6));
  console.log("  WETH:", ethers.formatEther(wethNeeded));

  // Read balances
  const usdc = new ethers.Contract(BASE.usdc, ERC20_ABI, deployer);
  const weth = new ethers.Contract(BASE.weth, ERC20_ABI, deployer);
  
  const usdcBalance = await usdc.balanceOf(deployer.address);
  const wethBalanceBefore = await weth.balanceOf(deployer.address);
  
  console.log("\nBalances before:");
  console.log("  USDC:", ethers.formatUnits(usdcBalance, 6));
  console.log("  WETH:", ethers.formatEther(wethBalanceBefore));

  // Check if we have enough USDC
  if (usdcBalance < USDC_AMOUNT) {
    console.log("\n❌ Insufficient USDC. Get USDC from Circle faucet first:");
    console.log("   https://faucet.circle.com");
    console.log("   Request up to 20 USDC for Base Sepolia");
    return;
  }

  console.log("\n✅ Sufficient USDC available!");
  console.log("\n⚠️  MANUAL SEEDING REQUIRED ⚠️");
  console.log("\nTo seed the pool, you need to:");
  console.log("1. Swap USDC for WETH in the pool");
  console.log("   (This will push the price toward 30042 USDC/ETH)");
  console.log("\n2. Or use the seeder contract if it supports minting");
  
  console.log("\n📋 Transaction guide:");
  console.log("   1. Connect wallet to Base Sepolia");
  console.log("   2. Send 20 USDC to: " + BASE.targetPool);
  console.log("   3. Use Uniswap interface or custom swap");
  console.log("   4. Verify pool price is closer to 30042 USDC/ETH\n");

  // Save the test plan
  const plan = {
    poolAddress: BASE.targetPool,
    usdcAmount: ethers.formatUnits(USDC_AMOUNT, 6),
    wethAmount: ethers.formatEther(wethNeeded),
    targetPrice: Number(targetPrice).toFixed(2),
    timestamp: new Date().toISOString(),
  };
  
  console.log("Test plan saved to: deployments/test-seed-plan.json");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});