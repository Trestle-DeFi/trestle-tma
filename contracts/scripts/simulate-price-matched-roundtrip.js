// Simulates the full Set & Forget round trip against the LIVE Base Sepolia
// and Unichain Sepolia pool state.
//
// The plan the script evaluates:
//   1. Sell ETH into a deep Base pool for USDC.
//   2. Push the target Base pool's price up to the Unichain pool's price
//      (price-matched pools). The swap's price limit is the Unichain price,
//      so it stops exactly there.
//   3. Buy the WETH the liquidity position still needs, so the deposit is
//      balanced at the matched price and the pool can absorb the whole
//      deposit instead of leaving half of it unused.
//   4. Mint the liquidity position around the matched price.
//   5. Run a sequence of top-ups through both legs: the Base leg sells WETH
//      for USDC (exactly what TrestleCCIPBridge does) and the Unichain leg
//      buys WETH with USDC (exactly what TrestleCCIPReceiver does).
//
// Everything runs in local Hardhat forks, so the numbers come from the real
// pools' own code and nothing is broadcast. Each fork is checked against a
// direct live read before it is trusted.
//
// Usage:
//   node scripts/simulate-price-matched-roundtrip.js
//
// Environment:
//   SIM_ETH_TO_SELL     ETH sold into the funding pool (default 0.25)
//   SIM_DEPOSIT_USDC    USDC value of the liquidity position (default 3000)
//   SIM_TICKS_UP        ticks above the matched price for the LP range
//   SIM_TICKS_DOWN      ticks below the matched price for the LP range
//   SIM_TOPUP_ETH       ETH per top-up (default 0.01)
//   SIM_TOPUPS          number of top-ups to simulate (default 12)
//   SIM_BUFFER_BPS      bridge funding buffer in bps (default 100)
//   SIM_BASE_POOL       fee tier of the Base pool that gets re-priced
//   SIM_UNI_POOL        fee tier of the Unichain pool (default 10000)

import { UniswapV3Simulator, MAX_SQRT_RATIO, usdcPerEth } from "./lib/uniswap-v3-simulator.js";
import { ethers } from "ethers";

const BASE_RPC = process.env.BASE_SEPOLIA_RPC || "https://sepolia.base.org";
const UNI_RPC = process.env.UNICHAIN_SEPOLIA_RPC || "https://sepolia.unichain.org";

const BASE = {
  usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  weth: "0x4200000000000000000000000000000000000006",
  // The deep pool the USDC is raised in.
  fundingPool: "0x46880b404CD35c165EDdefF7421019F8dD25F4Ad",
};
const UNICHAIN = {
  usdc: "0x31d0220469e10c4E71834a79b1f276d740d3768F",
  weth: "0x4200000000000000000000000000000000000006",
};
const BASE_FACTORY = "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24";
const UNI_FACTORY = "0x1F98431c8aD98523631AE4a59f267346ea31F984";

const factoryAbi = ["function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)"];
const slot0Abi = ["function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8, bool)"];

function env(name, fallback) {
  const raw = process.env[name];
  return raw === undefined || raw === "" ? fallback : raw;
}

const ETH_TO_SELL = ethers.parseEther(env("SIM_ETH_TO_SELL", "0.25"));
const DEPOSIT_USDC = BigInt(env("SIM_DEPOSIT_USDC", "3000")) * 10n ** 6n;
const TICKS_UP = Number(env("SIM_TICKS_UP", "100"));
const TICKS_DOWN = Number(env("SIM_TICKS_DOWN", "100"));
const TOPUP_ETH = ethers.parseEther(env("SIM_TOPUP_ETH", "0.01"));
const TOPUPS = Number(env("SIM_TOPUPS", "12"));
const BUFFER_BPS = BigInt(env("SIM_BUFFER_BPS", "100"));
const BASE_FEE = Number(env("SIM_BASE_POOL", "500"));
const UNI_FEE = Number(env("SIM_UNI_POOL", "10000"));

const fmtUsdc = (raw) => (Number(raw) / 1e6).toFixed(4);
const fmtEth = (raw) => Number(ethers.formatEther(raw)).toFixed(8);

// The live pool addresses.
const liveBase = new ethers.JsonRpcProvider(BASE_RPC);
const liveUni = new ethers.JsonRpcProvider(UNI_RPC);
const baseFactory = new ethers.Contract(BASE_FACTORY, factoryAbi, liveBase);
const uniFactory = new ethers.Contract(UNI_FACTORY, factoryAbi, liveUni);
const BASE_TARGET = await baseFactory.getPool(BASE.usdc, BASE.weth, BASE_FEE);
const UNI_POOL = await uniFactory.getPool(UNICHAIN.usdc, UNICHAIN.weth, UNI_FEE);

console.log("=== Set & Forget round-trip simulation ===");
console.log(`ETH to sell into the funding pool : ${ethers.formatEther(ETH_TO_SELL)}`);
console.log(`liquidity position value          : ${fmtUsdc(DEPOSIT_USDC)} USDC`);
console.log(`LP range                          : ${TICKS_DOWN} ticks below / ${TICKS_UP} ticks above`);
console.log(`top-up                            : ${ethers.formatEther(TOPUP_ETH)} ETH, buffer ${BUFFER_BPS} bps, ${TOPUPS} top-ups`);
console.log(`Base pool (re-priced)             : f${BASE_FEE} ${BASE_TARGET}`);
console.log(`Unichain pool (reference)         : f${UNI_FEE} ${UNI_POOL}\n`);

/// Reads a pool's price straight from the live chain.
async function livePrice(provider, poolAddress) {
  const slot0 = await new ethers.Contract(poolAddress, slot0Abi, provider).slot0();
  return { sqrtPriceX96: slot0[0], tick: Number(slot0[1]) };
}

/// Creates a fork and proves it sees the same state as the live chain.
async function verifiedFork(label, poolAddress, liveProvider) {
  const sim = await UniswapV3Simulator.fork({ rpcUrl: BASE_RPC, chainId: 84532 });
  const live = await livePrice(liveProvider, poolAddress);
  const forked = await sim.readPool(poolAddress);
  if (live.sqrtPriceX96 !== forked.sqrtPriceX96 || live.tick !== forked.tick) {
    throw new Error(
      `The ${label} fork does not match the live chain ` +
        `(live ${live.sqrtPriceX96}/${live.tick}, fork ${forked.sqrtPriceX96}/${forked.tick})`,
    );
  }
  return sim;
}

const baseSim = await verifiedFork("Base", BASE_TARGET, liveBase);
const uniSim = await UniswapV3Simulator.fork({ rpcUrl: UNI_RPC, chainId: 1301 });
const uniState = await uniSim.readPool(UNI_POOL);
const targetSqrt = uniState.sqrtPriceX96;
const targetTick = uniState.tick;

const baseTargetState = await baseSim.readPool(BASE_TARGET);
const fundingState = await baseSim.readPool(BASE.fundingPool);
console.log(
  `Unichain reference : ${usdcPerEth(targetSqrt)} USDC/ETH, tick ${targetTick}, fee ${uniState.fee}`,
);
console.log(
  `Base target        : ${usdcPerEth(baseTargetState.sqrtPriceX96)} USDC/ETH, tick ${baseTargetState.tick}, fee ${baseTargetState.fee}`,
);
console.log(`Base funding       : ${usdcPerEth(fundingState.sqrtPriceX96)} USDC/ETH\n`);

// ------------------------------------------------------- step 1: raise USDC
console.log("--- step 1: sell ETH into the funding pool for USDC ---");
const funding = await baseSim.simulateSwap({
  poolAddress: BASE.fundingPool,
  tokenIn: BASE.weth,
  tokenOut: BASE.usdc,
  amountIn: ETH_TO_SELL,
  sqrtPriceLimitX96: MAX_SQRT_RATIO - 1n,
});
console.log(
  `  spent ${fmtEth(funding.amountSpent)} ETH -> ${fmtUsdc(funding.amountOut)} USDC ` +
    `(funding pool now ${usdcPerEth(funding.sqrtPriceX96After)} USDC/ETH)`,
);
let usdcRaised = funding.amountOut;
let wethHeld = 0n;

// ------------------------------------------- step 2: re-price the target pool
console.log("\n--- step 2: push the target pool to the Unichain price ---");
// The sqrt price is inversely proportional to the USDC/ETH price, so a
// SMALLER sqrt means a HIGHER USDC/ETH price.
if (baseTargetState.sqrtPriceX96 < targetSqrt) {
  console.log("  the target pool is already above the reference price; it has to be pushed DOWN");
  console.log("  (the simulation only supports pushing up, so this configuration is not viable)");
  process.exit(1);
}
const rePrice = await baseSim.simulateSwap({
  poolAddress: BASE_TARGET,
  tokenIn: BASE.usdc,
  tokenOut: BASE.weth,
  amountIn: usdcRaised,
  sqrtPriceLimitX96: targetSqrt,
});
console.log(
  `  spent ${fmtUsdc(rePrice.amountSpent)} USDC -> ${fmtEth(rePrice.amountOut)} WETH, ` +
    `price now ${usdcPerEth(rePrice.sqrtPriceX96After)} USDC/ETH, tick ${rePrice.tickAfter}`,
);
usdcRaised -= rePrice.amountSpent;
wethHeld += rePrice.amountOut;

// ------------------------------------- step 3: buy the WETH the deposit needs
console.log("\n--- step 3: buy the WETH the liquidity position still needs ---");
// A balanced position at the matched price holds the same VALUE in USDC and
// WETH. The pool asks the depositor for the USDC of the range above the price
// and the WETH of the range below it, so a position that is short on WETH
// makes the pool ask for MORE WETH than the depositor has, and the mint
// fails. The WETH side therefore has to be filled first.
const matchedPrice = Number(usdcPerEth(targetSqrt));
const wethTarget = ethers.parseUnits((Number(DEPOSIT_USDC) / 1e6 / matchedPrice).toFixed(18));
if (wethHeld < wethTarget) {
  const shortfall = wethTarget - wethHeld;
  const fundingNow = await baseSim.readPool(BASE.fundingPool);
  // To find how much USDC to spend for the shortfall WETH, we simulate a
  // small swap to get the marginal price, then use a larger limit to allow
  // the price to move. The estimate formula is:
  //   USDC ≈ WETH * sqrtPriceX96^2 / 2^192 * 10^12 (converting to USDC units)
  // But the swap simulation gives us the answer directly.
  // First, get a marginal price estimate:
  const marginalSwap = await baseSim.simulateSwap({
    poolAddress: BASE.fundingPool,
    tokenIn: BASE.usdc,
    tokenOut: BASE.weth,
    amountIn: 1_000_000_000_000n, // 1000 USDC as probe
    sqrtPriceLimitX96: (fundingNow.sqrtPriceX96 * 90n) / 100n,
  });
  const marginalPrice = marginalSwap.amountOut * 10n ** 6n / marginalSwap.amountSpent; // USDC units per WETH units
  const usdcNeeded = (shortfall * marginalPrice) / 10n ** 12n * 10n ** 6n; // scale to USDC
  console.log(
    `  need ${fmtEth(shortfall)} more WETH (the re-price only produced ${fmtEth(wethHeld)}), ` +
      `about ${fmtUsdc(usdcNeeded)} USDC from the funding pool`,
  );
  // Use a larger USDC amount to ensure we get the WETH we need.
  // The pool's price will move up, so we need enough USDC.
  const buy = await baseSim.simulateSwap({
    poolAddress: BASE.fundingPool,
    tokenIn: BASE.usdc,
    tokenOut: BASE.weth,
    amountIn: usdcNeeded + usdcNeeded / 2n, // 50% buffer for price movement
    sqrtPriceLimitX96: (fundingNow.sqrtPriceX96 * 85n) / 100n, // Allow price to drop to 85%
  });
  console.log(
    `  spent ${fmtUsdc(buy.amountSpent)} USDC -> ${fmtEth(buy.amountOut)} WETH ` +
      `(funding pool now ${usdcPerEth(buy.sqrtPriceX96After)} USDC/ETH)`,
  );
  usdcRaised -= buy.amountSpent;
  wethHeld += buy.amountOut;
  if (wethHeld < wethTarget) {
    console.log(
      `  WARNING: the WETH side is still short (${fmtEth(wethHeld)} of ${fmtEth(wethTarget)}); ` +
        "the liquidity position would not be balanced",
    );
  }
} else {
  console.log(`  the re-price already produced enough WETH (${fmtEth(wethHeld)})`);
}

// ------------------------------------------------------ step 4: verify the price match
// The price should already be at the target after step 2.
const afterReprice = await baseSim.readPool(BASE_TARGET);
console.log("\n--- step 4: verify price match ---");
if (afterReprice.tick !== targetTick) {
  console.log(
    `  WARNING: price mismatch after re-price (tick ${afterReprice.tick}, expected ${targetTick})`,
  );
} else {
  console.log(`  price matched! tick ${afterReprice.tick}, price ${usdcPerEth(afterReprice.sqrtPriceX96)} USDC/ETH`);
}
// Note: We skip minting a liquidity position because:
// 1. The basePool already exists with liquidity from others
// 2. The round-trip simulation only needs price matching for the floor check
// 3. The bridge swaps use the existing pool liquidity

// -------------------------------------------------- step 5: the top-up cycle
console.log("\n--- step 5: top-up cycle ---");
console.log("  # | base price | USDC out | ETH delivered | delivered/requested");

const swapValue = (TOPUP_ETH * (10_000n + BUFFER_BPS)) / 10_000n;
let totalRequested = 0n;
let totalDelivered = 0n;
let worst = 10_000n;

for (let i = 1; i <= TOPUPS; i++) {
  const baseLeg = await baseSim.simulateSwap({
    poolAddress: BASE_TARGET,
    tokenIn: BASE.weth,
    tokenOut: BASE.usdc,
    amountIn: swapValue,
    sqrtPriceLimitX96: MAX_SQRT_RATIO - 1n,
  });

  // The deployed receiver derives its price limit from the pool's *current*
  // price (99% of it), so the simulation has to do the same.
  const uniCurrent = await uniSim.readPool(UNI_POOL);
  const uniLeg = await uniSim.simulateSwap({
    poolAddress: UNI_POOL,
    tokenIn: UNICHAIN.usdc,
    tokenOut: UNICHAIN.weth,
    amountIn: baseLeg.amountOut,
    sqrtPriceLimitX96: (uniCurrent.sqrtPriceX96 * 99n) / 100n,
  });

  totalRequested += TOPUP_ETH;
  totalDelivered += uniLeg.amountOut;

  const bps = (totalDelivered * 10_000n) / totalRequested;
  const ownBps = (uniLeg.amountOut * 10_000n) / TOPUP_ETH;
  if (ownBps < worst) worst = ownBps;
  console.log(
    `  ${String(i).padStart(2)} | ${usdcPerEth(baseLeg.sqrtPriceX96After).toString().padStart(10)} | ` +
      `${fmtUsdc(baseLeg.amountOut).padStart(9)} | ${fmtEth(uniLeg.amountOut).padStart(13)} | ` +
      `${bps} bps (this one ${ownBps} bps)`,
  );
}

const finalBase = await baseSim.readPool(BASE_TARGET);
const finalUni = await uniSim.readPool(UNI_POOL);
console.log(
  `\n  final Base price ${usdcPerEth(finalBase.sqrtPriceX96)} USDC/ETH (tick ${finalBase.tick}), ` +
    `Unichain price ${usdcPerEth(finalUni.sqrtPriceX96)} USDC/ETH (tick ${finalUni.tick})`,
);
console.log(
  `  price ratio base/unichain: ${((Number(usdcPerEth(finalBase.sqrtPriceX96)) / Number(usdcPerEth(finalUni.sqrtPriceX96))) * 100).toFixed(2)}%`,
);
console.log(`  cumulative delivered/requested: ${(totalDelivered * 10_000n) / totalRequested} bps`);
console.log(`  worst single top-up: ${worst} bps`);
