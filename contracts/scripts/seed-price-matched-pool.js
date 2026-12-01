import hre from "hardhat";
import fs from "node:fs";
import { ethers as ethersLib } from "ethers";

/**
 * Seed a price-matched Uniswap V3 pool on the SOURCE chain.
 *
 * The Set & Forget round trip converts the user's ETH into USDC at the source
 * market price and back into ETH at the destination market price. When the two
 * markets disagree, the user receives less ETH than they paid for — the
 * delivery floor in the receiver then rejects the settlement. This script
 * creates a source-chain pool at the EXACT price of a destination-chain pool
 * and seeds it with liquidity, so the round trip is whole.
 *
 * The seeder contract lives in `contracts/script/UniswapV3PoolSeeder.sol` and
 * is compiled by Foundry (the Hardhat Foundry plugin publishes its artifact
 * under `artifacts/`).
 *
 * Usage:
 *   npx hardhat run scripts/seed-price-matched-pool.js --network baseSepolia
 *
 * Environment:
 *   SEED_DEST_RPC        RPC of the destination chain (defaults to the .env)
 *   SEED_DEST_POOL       The destination pool whose price is copied
 *   SEED_FEE             Fee tier of the new pool (default 100)
 *   SEED_ETH_TO_SWAP     Wei of ETH sold for USDC
 *   SEED_ETH_TO_KEEP     Wei of ETH kept as the WETH side of the pool
 *   SEED_TICK_RANGE      Half-width of the liquidity range, in ticks
 *   SEED_DRY_RUN         "1" to simulate without sending transactions
 */

const BASE = {
  factory: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24",
  usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  weth: "0x4200000000000000000000000000000000000006",
  // The pool the protocol uses today. Its WETH is sold for USDC to fund the
  // USDC side of the new pool; it is not used by the protocol afterwards.
  existingPool: "0x46880b404CD35c165EDdefF7421019F8dD25F4Ad",
};

// The destination pool the receiver buys from. The f10k pool is the deepest
// one on Unichain Sepolia, so the destination leg barely moves its price.
const DEFAULT_DEST_POOL = "0xa88bF2bF5583b386B19E73D1a26A5Ab0Fa90f12D";

/// Uniswap V3's maximum sqrt price. A swap that takes token1 in
/// (zeroForOne = false) must be bounded above it.
const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;

const SLOT0_ABI = [
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
];

// The seeder is a Foundry-only contract (`contracts/script/`), so it is
// deployed with `forge create` rather than by Hardhat:
//
//   forge create script/UniswapV3PoolSeeder.sol:UniswapV3PoolSeeder \
//     --rpc-url $BASE_SEPOLIA_RPC --private-key $PRIVATE_KEY --broadcast
//
// Its address is read from SEEDER_ADDRESS or from Foundry's deployment
// record.
const SEEDER_ABI = [
  "function wrap(address weth) payable",
  "function swapExactInput(address pool, address tokenIn, address tokenOut, uint256 amountIn, uint160 sqrtPriceLimitX96) returns (uint256 amountOut)",
  "function createAndSeedPool(address factory, address token0, address token1, uint24 fee, uint160 sqrtPriceX96, int24 tickLower, int24 tickUpper, uint128 amount0Desired, uint128 amount1Desired) returns (address pool, uint128 liquidity, uint128 amount0, uint128 amount1)",
];

function readSeederAddress() {
  if (process.env.SEEDER_ADDRESS) return process.env.SEEDER_ADDRESS;
  for (const path of [
    "./deployments/84532/UniswapV3PoolSeeder.json",
    "./deployments/baseSepolia-UniswapV3PoolSeeder.json",
  ]) {
    if (fs.existsSync(path)) return JSON.parse(fs.readFileSync(path, "utf8")).address;
  }
  throw new Error(
    "No seeder deployment found. Deploy it with `forge create " +
      "script/UniswapV3PoolSeeder.sol:UniswapV3PoolSeeder --broadcast` or set SEEDER_ADDRESS.",
  );
}

function envUint(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return BigInt(raw);
}

async function main() {
  console.log("=== Seeding a price-matched Uniswap V3 pool on Base Sepolia ===\n");
  const connection = await hre.network.create();
  const { ethers } = connection;
  const [deployer] = await ethers.getSigners();

  const destRpc =
    process.env.SEED_DEST_RPC ||
    process.env.UNICHAIN_SEPOLIA_RPC ||
    "https://sepolia.unichain.org";
  const destPoolAddress = process.env.SEED_DEST_POOL || DEFAULT_DEST_POOL;
  const fee = Number(envUint("SEED_FEE", 100n));
  const ethToSwap = envUint("SEED_ETH_TO_SWAP", 850000000000000000n);
  const ethToKeep = envUint("SEED_ETH_TO_KEEP", 90000000000000000n);
  const tickRange = envUint("SEED_TICK_RANGE", 500n);
  const dryRun = process.env.SEED_DRY_RUN === "1";

  console.log("Deployer:", deployer.address);
  console.log("Destination reference pool:", destPoolAddress);
  console.log("Fee tier:", fee, "| tick range: +/-", tickRange.toString());

  // 1. Read the reference price from the destination chain.
  const destProvider = new ethersLib.JsonRpcProvider(destRpc);
  const destPool = new ethersLib.Contract(destPoolAddress, SLOT0_ABI, destProvider);
  const [sqrtPriceX96, destTick] = await destPool.slot0();
  if (sqrtPriceX96 === 0n) throw new Error(`No price in the reference pool ${destPoolAddress}`);
  console.log("Reference sqrtPriceX96:", sqrtPriceX96.toString());
  console.log("Reference tick:", destTick.toString());

  // The price is a raw-unit price, so it only carries over between chains when
  // the two tokens have the same decimals on both sides (USDC 6, WETH 18).
  for (const [label, address] of [
    ["USDC", BASE.usdc],
    ["WETH", BASE.weth],
  ]) {
    const token = new ethersLib.Contract(
      address,
      ["function decimals() view returns (uint8)"],
      ethers.provider,
    );
    const decimals = Number(await token.decimals());
    if (decimals !== (label === "USDC" ? 6 : 18)) {
      throw new Error(`Unexpected ${label} decimals: ${decimals}`);
    }
  }

  // 2. Attach to the seeder.
  const seederAddress = readSeederAddress();
  const seeder = new ethersLib.Contract(seederAddress, SEEDER_ABI, deployer);
  console.log("Seeder:", seederAddress);

  const weth = new ethersLib.Contract(
    BASE.weth,
    ["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"],
    deployer,
  );
  const usdc = new ethersLib.Contract(
    BASE.usdc,
    ["function balanceOf(address) view returns (uint256)"],
    deployer,
  );

  // 3. Wrap the ETH and split it: one part buys the USDC side of the new
  //    pool, the other part is its WETH side.
  if (!dryRun) {
    await (await seeder.wrap(BASE.weth, { value: ethToSwap + ethToKeep })).wait();
    await (await weth.approve(await seeder.getAddress(), ethersLib.MaxUint256)).wait();
  }

  // 4. Sell the first part of the WETH for USDC in the existing pool.
  const usdcOut = await seeder.swapExactInput.staticCall(
    BASE.existingPool,
    BASE.weth,
    BASE.usdc,
    ethToSwap,
    MAX_SQRT_RATIO - 1n,
  );
  console.log("USDC bought from the existing pool:", usdcOut.toString());
  if (!dryRun) {
    await (
      await seeder.swapExactInput(
        BASE.existingPool,
        BASE.weth,
        BASE.usdc,
        ethToSwap,
        MAX_SQRT_RATIO - 1n,
      )
    ).wait();
  }

  // 5. Size the deposit. The pool trades at the reference price, so a
  //    balanced position holds `price` of token0 per token1.
  const priceRaw = (sqrtPriceX96 * sqrtPriceX96) / 2n ** 192n;
  const usdcPerEth = 10n ** 12n / priceRaw;
  // In a dry run the ETH was never wrapped and the USDC was never bought, so
  // the balances are what they would be after those two steps.
  const wethRaw = dryRun ? ethToSwap + ethToKeep : await weth.balanceOf(deployer.address);
  const usdcBalance = dryRun ? usdcOut : await usdc.balanceOf(deployer.address);
  const balancedUsdc = (wethRaw * usdcPerEth) / 10n ** 12n;
  const amount0 = usdcBalance < balancedUsdc ? usdcBalance : balancedUsdc;
  console.log("Price (USDC per ETH):", usdcPerEth.toString());
  console.log("Balanced USDC needed:", balancedUsdc.toString());
  console.log("Depositing token0 (USDC):", amount0.toString());
  console.log("Depositing token1 (WETH):", wethRaw.toString());

  if (dryRun) {
    console.log("\n(dry run — nothing was sent)");
    return;
  }

  // 6. Create the pool at the reference price and seed it.
  const [pool, liquidity, used0, used1] = await seeder.createAndSeedPool.staticCall(
    BASE.factory,
    BASE.usdc,
    BASE.weth,
    fee,
    sqrtPriceX96,
    destTick - tickRange,
    destTick + tickRange,
    amount0,
    wethRaw,
  );
  const tx = await seeder.createAndSeedPool(
    BASE.factory,
    BASE.usdc,
    BASE.weth,
    fee,
    sqrtPriceX96,
    destTick - tickRange,
    destTick + tickRange,
    amount0,
    wethRaw,
  );
  const receipt = await tx.wait();
  console.log("\n=== New price-matched pool ===");
  console.log("Pool:", pool);
  console.log("Liquidity:", liquidity.toString());
  console.log("token0 deposited:", used0.toString());
  console.log("token1 deposited:", used1.toString());
  console.log("Transaction:", receipt.hash);

  const newPool = new ethersLib.Contract(pool, SLOT0_ABI, ethers.provider);
  const [newSqrtPrice, newTick] = await newPool.slot0();
  console.log("New pool sqrtPriceX96:", newSqrtPrice.toString());
  console.log("New pool tick:", newTick.toString());
  console.log("Price matches reference:", newSqrtPrice === sqrtPriceX96);

  const record = {
    network: "baseSepolia",
    contract: "UniswapV3Pool",
    address: pool,
    deployer: deployer.address,
    factory: BASE.factory,
    token0: BASE.usdc,
    token1: BASE.weth,
    fee,
    tickLower: (destTick - tickRange).toString(),
    tickUpper: (destTick + tickRange).toString(),
    sqrtPriceX96: sqrtPriceX96.toString(),
    usdcPerEth: usdcPerEth.toString(),
    liquidity: liquidity.toString(),
    depositedToken0: used0.toString(),
    depositedToken1: used1.toString(),
    referencePool: destPoolAddress,
    timestamp: new Date().toISOString(),
    txHash: receipt.hash,
  };
  fs.writeFileSync(
    "./deployments/baseSepolia-priceMatchedPool.json",
    `${JSON.stringify(record, null, 2)}\n`,
  );
  console.log("\nWrote deployments/baseSepolia-priceMatchedPool.json");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
