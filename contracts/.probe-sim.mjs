// Measure the funding + re-pricing + seeding economics against the LIVE pools.
// Every fork is verified against a direct live read before it is trusted.
import { UniswapV3Simulator, usdcPerEth, getSqrtRatioAtTick } from "./scripts/lib/uniswap-v3-simulator.js";
import { ethers } from "ethers";

const BASE_RPC = process.env.BASE_SEPOLIA_RPC || "https://sepolia.base.org";
const UNI_RPC = process.env.UNICHAIN_SEPOLIA_RPC || "https://sepolia.unichain.org";
const BASE_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const UNI_USDC = "0x31d0220469e10c4E71834a79b1f276d740d3768F";
const WETH = "0x4200000000000000000000000000000000000006";
const UNI_FACTORY = "0x1F98431c8aD98523631AE4a59f267346ea31F984";
const BASE_FACTORY = "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24";

const liveBase = new ethers.JsonRpcProvider(BASE_RPC);
const liveUni = new ethers.JsonRpcProvider(UNI_RPC);
const factoryAbi = ["function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)"];
const slot0Abi = ["function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8, bool)"];

const baseFactory = new ethers.Contract(BASE_FACTORY, factoryAbi, liveBase);
const uniFactory = new ethers.Contract(UNI_FACTORY, factoryAbi, liveUni);
const basePools = {};
const uniPools = {};
for (const fee of [100, 500, 3000, 10000]) {
  basePools[fee] = await baseFactory.getPool(BASE_USDC, WETH, fee);
  uniPools[fee] = await uniFactory.getPool(UNI_USDC, WETH, fee);
}

const TARGET_POOL = uniPools[10000];
const targetSlot0 = await new ethers.Contract(TARGET_POOL, slot0Abi, liveUni).slot0();
const targetSqrt = targetSlot0[0];
const targetTick = Number(targetSlot0[1]);
console.log(`reference (Unichain f10k ${TARGET_POOL}): price ${usdcPerEth(targetSqrt)} tick ${targetTick}`);

/// Creates a fork and proves it sees the same state as the live chain.
async function verifiedFork(label, poolAddress, liveProvider) {
  const sim = await UniswapV3Simulator.fork({ rpcUrl: BASE_RPC, chainId: 84532 });
  const livePool = new ethers.Contract(poolAddress, slot0Abi, liveProvider);
  const live = await livePool.slot0();
  const forked = await sim.readPool(poolAddress);
  const match = live[0] === forked.sqrtPriceX96 && Number(live[1]) === forked.tick;
  console.log(
    `  fork ${label}: live sqrt=${live[0]} tick=${live[1]} | fork sqrt=${forked.sqrtPriceX96} tick=${forked.tick} | match=${match}`,
  );
  if (!match) throw new Error(`The fork does not match the live chain for ${label}`);
  return sim;
}

console.log("\n=== 1. funding: sell ETH into the Base f3000 pool ===");
const sim = await verifiedFork("f3000", basePools[3000], liveBase);
for (const eth of [0.1, 0.15, 0.2, 0.25, 0.3, 0.5]) {
  const fork = await UniswapV3Simulator.fork({ rpcUrl: BASE_RPC, chainId: 84532 });
  const sell = await fork.simulateSwap({
    poolAddress: basePools[3000],
    tokenIn: WETH,
    tokenOut: BASE_USDC,
    amountIn: BigInt(Math.round(eth * 1e6)) * 10n ** 12n,
    sqrtPriceLimitX96: 1461446703485210103287273052203988822378723970342n - 1n,
  });
  console.log(
    `  sell ${eth} ETH -> ${(Number(sell.amountOut) / 1e6).toFixed(2)} USDC ` +
      `(avg ${(Number(sell.amountOut) / 1e6 / eth).toFixed(0)} USDC/ETH), ` +
      `pool now ${usdcPerEth(sell.sqrtPriceX96After)} USDC/ETH`,
  );
}

console.log("\n=== 2. buying WETH on Base (to pair with the USDC) ===");
for (const [label, poolAddress, wethAmount] of [
  ["f3000", basePools[3000], 0.05],
  ["f3000", basePools[3000], 0.1],
  ["f500", basePools[500], 0.01],
  ["f500", basePools[500], 0.02],
  ["f10k", basePools[10000], 0.005],
]) {
  const fork = await UniswapV3Simulator.fork({ rpcUrl: BASE_RPC, chainId: 84532 });
  const state = await fork.readPool(poolAddress);
  try {
    const buy = await fork.simulateSwap({
      poolAddress,
      tokenIn: BASE_USDC,
      tokenOut: WETH,
      amountIn: 1_000_000_000n, // 1,000 USDC, the swap stops when it runs out of WETH
      sqrtPriceLimitX96: (state.sqrtPriceX96 * 99n) / 100n,
    });
    console.log(
      `  ${label}: spent ${(Number(buy.amountSpent) / 1e6).toFixed(2)} USDC -> ${ethers.formatEther(buy.amountOut)} WETH ` +
        `(price ${usdcPerEth(state.sqrtPriceX96)} -> ${usdcPerEth(buy.sqrtPriceX96After)} USDC/ETH, ` +
        `avg ${(Number(buy.amountSpent) / 1e6 / Number(ethers.formatEther(buy.amountOut))).toFixed(0)} USDC/ETH)`,
    );
  } catch (error) {
    console.log(`  ${label}: failed: ${error.shortMessage || error.message}`);
  }
}

console.log("\n=== 3. re-pricing each Base pool to the reference price ===");
for (const fee of [100, 500, 3000, 10000]) {
  const poolAddress = basePools[fee];
  const fork = await UniswapV3Simulator.fork({ rpcUrl: BASE_RPC, chainId: 84532 });
  const livePool = new ethers.Contract(poolAddress, slot0Abi, liveBase);
  const live = await livePool.slot0();
  const state = await fork.readPool(poolAddress);
  if (live[0] !== state.sqrtPriceX96) {
    console.log(`  f${fee}: SKIPPED (the fork does not match the live chain)`);
    continue;
  }
  const startPrice = usdcPerEth(state.sqrtPriceX96);
  const above = Number(startPrice) > Number(usdcPerEth(targetSqrt));
  try {
    const swap = await fork.simulateSwap({
      poolAddress,
      tokenIn: above ? WETH : BASE_USDC,
      tokenOut: above ? BASE_USDC : WETH,
      amountIn: above ? 1n * 10n ** 18n : 500_000_000_000n,
      sqrtPriceLimitX96: targetSqrt,
    });
    const reached = swap.sqrtPriceX96After === targetSqrt;
    console.log(
      `  f${fee}: ${startPrice} -> ${usdcPerEth(swap.sqrtPriceX96After)} USDC/ETH (${above ? "push down" : "push up"}), ` +
        `spent ${(Number(swap.amountSpent) / 1e6).toFixed(2)} ${above ? "WETH" : "USDC"} ` +
        `(raw ${swap.amountSpent}), got ${ethers.formatEther(swap.amountOut)} ${above ? "USDC" : "WETH"}, reached=${reached}`,
    );
  } catch (error) {
    console.log(`  f${fee}: failed: ${error.shortMessage || error.message}`);
  }
}
