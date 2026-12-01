// Live-state Uniswap V3 simulator.
//
// The Set & Forget round trip is only as good as the two pools it trades
// through, and Foundry cannot fork Base Sepolia or Unichain Sepolia (both are
// OP-stack chains whose post-Isthmus blocks crash op-revm). This module
// therefore simulates swaps in a local Hardhat fork of the live chain: the
// pool's own code does the math, so the numbers are the real ones, not a
// re-implementation of Uniswap's formulas.
//
// The three pieces that make a swap possible inside the fork are:
//
//   1. The seeder contract's runtime code, installed at a scratch address with
//      `hardhat_setCode`. It holds the input tokens and pays the pool through
//      Uniswap's swap callback.
//   2. The input token's balance for the scratch address, set with
//      `hardhat_setStorageAt`. The token's storage layout is discovered at
//      runtime, so no hard-coded slot can go stale.
//   3. The pool's callback target. A Uniswap V3 pool calls back into
//      `msg.sender`, so the swap has to be sent FROM the scratch address —
//      otherwise the callback goes to the zero address and the pool reverts
//      without a reason.
//
// Nothing is broadcast: the fork is local, and the live chain is only read.

import fs from "node:fs";
import hre from "hardhat";
import { ethers as ethersLib } from "ethers";

/// Uniswap V3's maximum sqrt price. A swap that takes token1 in
/// (zeroForOne = false) must be bounded above it.
export const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;

/// The scratch address the seeder's code is installed at. Nothing is ever
/// deployed there on the live chain: the address only exists in the fork.
export const SIMULATOR_ADDRESS = "0x000000000000000000000000000000000000c0ff";

/// A value used to recognise a storage slot by reading it back.
const SENTINEL = 0x5eed5e1dc0de1e57a1e6a2c3b4d5e6f708192a3n;

const SLOT0_ABI = [
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function fee() view returns (uint24)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
];

const SWAP_ABI = [
  "function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes data) returns (int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
];

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
];

/// Packs a `slot0` word the way Uniswap V3 stores it.
export function packSlot0(sqrtPriceX96, tick) {
  const tickBits = BigInt(tick < 0 ? (1n << 24n) + BigInt(tick) : BigInt(tick));
  return sqrtPriceX96 | (tickBits << 160n);
}

/// The storage key of `balanceOf[holder]` for a mapping at `slot`.
function balanceKey(holder, slot) {
  return ethersLib.keccak256(
    ethersLib.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [holder, slot]),
  );
}

function toQuantity(value) {
  return "0x" + BigInt(value).toString(16).padStart(64, "0");
}

/// Loads the seeder's compiled RUNTIME bytecode. The seeder lives in
/// `script/`, which Foundry compiles (Hardhat only compiles `src/`), so the
/// artifact is produced by `forge build`.
///
/// The runtime code is what matters here: the creation code would run the
/// constructor instead of the contract's functions.
export function loadSeederBytecode() {
  const path = "./artifacts/UniswapV3PoolSeeder.sol/UniswapV3PoolSeeder.json";
  if (!fs.existsSync(path)) {
    throw new Error(
      `Missing ${path}. Run \`forge build\` first: the seeder is a Foundry-only ` +
        "contract, so Hardhat does not compile it.",
    );
  }
  const artifact = JSON.parse(fs.readFileSync(path, "utf8"));
  const deployed = artifact.deployedBytecode;
  if (!deployed || (typeof deployed === "string" && deployed.length < 4)) {
    throw new Error(`The artifact at ${path} has no deployed bytecode`);
  }
  return typeof deployed === "string" ? deployed : deployed.object;
}

/// The USDC price of one ETH implied by a pool's price.
///
/// `sqrtPriceX96` is a raw-unit price: token1 raw units per token0 raw
/// units. Both chains use USDC with 6 decimals and WETH with 18, so the
/// conversion is 1e12 / priceRaw.
export function usdcPerEth(sqrtPriceX96) {
  const priceRaw = (sqrtPriceX96 * sqrtPriceX96) / 2n ** 192n;
  return 10n ** 12n / priceRaw;
}

/// The sqrt price of a tick: sqrt(1.0001^tick) * 2^96.
///
/// Ported from Uniswap v3-core's `TickMath.getSqrtRatioAtTick`. The pool
/// derives its tick from this function, so the two have to agree exactly.
export function getSqrtRatioAtTick(tick) {
  const absTick = tick < 0 ? BigInt(-tick) : BigInt(tick);
  if (absTick > 887272n) throw new Error(`Tick ${tick} is out of range`);

  let ratio =
    absTick & 0x1n ? 0xfffcb933bd6fad37aa2d162d1a594001n : 0x100000000000000000000000000000000n;
  const multipliers = [
    0x2n, 0xfff97272373d413259a46990580e213an,
    0x4n, 0xfff2e50f5f656932ef12357cf3c7fdccn,
    0x8n, 0xffe5caca7e10e4e61c3624eaa0941cd0n,
    0x10n, 0xffcb9843d60f6159c9db58835c926644n,
    0x20n, 0xff973b41fa98c081472e6896dfb254c0n,
    0x40n, 0xff2ea16466c96a3843ec78b326b52861n,
    0x80n, 0xfe5dee046a99a2a811c461f1969c3053n,
    0x100n, 0xfcbe86c7900a88aedcffc83b479aa3a4n,
    0x200n, 0xf987a7253ac413176f2b074cf7815e54n,
    0x400n, 0xf3392b0822b70005940c7a398e4b70f3n,
    0x800n, 0xe7159475a2c29b7443b29c7fa6e889d9n,
    0x1000n, 0xd097f3bdfd2022b8845ad8f792aa5825n,
    0x2000n, 0xa9f746462d870fdf8a65dc1f90e061e5n,
    0x4000n, 0x70d869a156d2a1b890bb3df62baf32f7n,
    0x8000n, 0x31be135f97d08fd981231505542fcfa6n,
    0x10000n, 0x9aa508b5b7a84e1c677de54f3e99bc9n,
    0x20000n, 0x5d6af8dedb81196699c329225ee604n,
    0x40000n, 0x2216e584f5fa1ea926041bedfe98n,
    0x80000n, 0x48a170391f7dc42444e8fa2n,
  ];
  for (let i = 0; i < multipliers.length; i += 2) {
    if (absTick & multipliers[i]) ratio = (ratio * multipliers[i + 1]) >> 128n;
  }

  if (tick > 0) ratio = (2n ** 256n - 1n) / ratio;

  // Rounds up, exactly like Uniswap's TickMath.
  const quotient = ratio >> 32n;
  const remainder = ratio & 0xffffffffn;
  return quotient + (remainder === 0n ? 0n : 1n);
}

/// The liquidity a token0 amount represents across a price range.
export function getLiquidityForAmount0(sqrtRatioAX96, sqrtRatioBX96, amount0) {
  if (sqrtRatioAX96 > sqrtRatioBX96) {
    [sqrtRatioAX96, sqrtRatioBX96] = [sqrtRatioBX96, sqrtRatioAX96];
  }
  if (sqrtRatioAX96 === sqrtRatioBX96) return 0n;
  const intermediate = (sqrtRatioAX96 * sqrtRatioBX96) / 2n ** 96n;
  return (amount0 * intermediate) / (sqrtRatioBX96 - sqrtRatioAX96);
}

/// The liquidity a token1 amount represents across a price range.
export function getLiquidityForAmount1(sqrtRatioAX96, sqrtRatioBX96, amount1) {
  if (sqrtRatioAX96 > sqrtRatioBX96) {
    [sqrtRatioAX96, sqrtRatioBX96] = [sqrtRatioBX96, sqrtRatioAX96];
  }
  if (sqrtRatioAX96 === sqrtRatioBX96) return 0n;
  return (amount1 * 2n ** 96n) / (sqrtRatioBX96 - sqrtRatioAX96);
}

/// The liquidity a pair of token amounts represents.
///
/// Which of the two amounts binds depends on where the current price sits
/// inside the range, which is why the pool cannot do this calculation
/// itself: it only knows the liquidity, not the token amounts.
///
/// The in-range branch is the subtle one. A Uniswap V3 pool asks the
/// depositor for the token0 of the part of the range *above* the current
/// price and the token1 of the part *below* it — the same convention the
/// pool's own `_modifyPosition` uses — so the liquidity has to be derived
/// from those two halves, not from the other way round.
export function getLiquidityForAmounts(
  sqrtRatioCurrentX96,
  sqrtRatioAX96,
  sqrtRatioBX96,
  amount0,
  amount1,
) {
  if (sqrtRatioAX96 > sqrtRatioBX96) {
    [sqrtRatioAX96, sqrtRatioBX96] = [sqrtRatioBX96, sqrtRatioAX96];
  }
  if (sqrtRatioAX96 === sqrtRatioBX96) return 0n;
  if (sqrtRatioCurrentX96 <= sqrtRatioAX96) {
    return getLiquidityForAmount0(sqrtRatioAX96, sqrtRatioBX96, amount0);
  }
  if (sqrtRatioCurrentX96 < sqrtRatioBX96) {
    const liquidity0 = getLiquidityForAmount0(sqrtRatioCurrentX96, sqrtRatioBX96, amount0);
    const liquidity1 = getLiquidityForAmount1(sqrtRatioAX96, sqrtRatioCurrentX96, amount1);
    return liquidity0 < liquidity1 ? liquidity0 : liquidity1;
  }
  return getLiquidityForAmount1(sqrtRatioAX96, sqrtRatioBX96, amount1);
}

/// A simulator bound to one chain.
export class UniswapV3Simulator {
  /// @param connection A Hardhat network connection, normally a fork.
  constructor(connection) {
    this.connection = connection;
    this.provider = connection.ethers.provider;
    this.seederCode = loadSeederBytecode();
    this.tokenSlots = new Map();
    this.installed = false;
  }

  /// Creates a local fork of a live chain.
  ///
  /// The OP-stack testnets need an explicit hardfork: EDR does not know the
  /// activation history of these chain ids, and the chains are at their
  /// post-Isthmus head.
  static async fork({ rpcUrl, chainId }) {
    const connection = await hre.network.create({
      chainType: "op",
      override: {
        type: "edr-simulated",
        chainId,
        hardfork: "isthmus",
        forking: { url: rpcUrl },
        accounts: [],
      },
    });
    return new UniswapV3Simulator(connection);
  }

  /// Installs the seeder at the scratch address and gives it gas.
  async installSeeder() {
    if (this.installed) return;
    await this.provider.send("hardhat_setCode", [SIMULATOR_ADDRESS, this.seederCode]);
    await this.provider.send("hardhat_setBalance", [SIMULATOR_ADDRESS, "0xde0b6b3a7640000"]);
    await this.provider.send("hardhat_impersonateAccount", [SIMULATOR_ADDRESS]);
    this.installed = true;
  }

  async readPool(poolAddress) {
    const pool = new ethersLib.Contract(poolAddress, SLOT0_ABI, this.provider);
    const [slot0, liquidity, fee, token0, token1] = await Promise.all([
      pool.slot0(),
      pool.liquidity(),
      pool.fee(),
      pool.token0(),
      pool.token1(),
    ]);
    return {
      address: poolAddress,
      sqrtPriceX96: slot0[0],
      tick: Number(slot0[1]),
      observationIndex: slot0[2],
      observationCardinality: slot0[3],
      observationCardinalityNext: slot0[4],
      feeProtocol: slot0[5],
      unlocked: slot0[6],
      liquidity,
      fee,
      token0,
      token1,
    };
  }

  async balanceOf(token, holder) {
    const tokenContract = new ethersLib.Contract(token, ERC20_ABI, this.provider);
    return await tokenContract.balanceOf(holder);
  }

  /// Finds the storage slot an ERC20 keeps its balances in.
  async discoverBalanceSlot(token) {
    if (this.tokenSlots.has(token)) return this.tokenSlots.get(token);
    const tokenContract = new ethersLib.Contract(token, ERC20_ABI, this.provider);
    for (let slot = 0; slot < 16; slot++) {
      try {
        await this.provider.send("hardhat_setStorageAt", [
          token,
          balanceKey(SIMULATOR_ADDRESS, slot),
          ethersLib.toBeHex(SENTINEL, 32),
        ]);
        const balance = await tokenContract.balanceOf(SIMULATOR_ADDRESS);
        if (balance === SENTINEL) {
          this.tokenSlots.set(token, slot);
          return slot;
        }
      } catch {
        // A wrong slot can make the token revert; keep looking.
      }
    }
    throw new Error(`Could not locate the balance mapping of token ${token}`);
  }

  /// Sets a token balance in the fork. The balance is a plain storage write,
  /// so no tokens are actually minted anywhere.
  async setTokenBalance(token, holder, amount) {
    const slot = await this.discoverBalanceSlot(token);
    await this.provider.send("hardhat_setStorageAt", [
      token,
      balanceKey(holder, slot),
      ethersLib.toBeHex(amount, 32),
    ]);
  }

  /// Points the seeder's `activePool` at a pool. The seeder only pays a pool
  /// it is currently talking to, so the scratch address has to name the pool
  /// it is about to trade with. `activePool` is the seeder's first slot.
  async setActivePool(poolAddress) {
    await this.provider.send("hardhat_setStorageAt", [
      SIMULATOR_ADDRESS,
      toQuantity(0),
      ethersLib.toBeHex(poolAddress, 32),
    ]);
  }

  /// Simulates an exact-input swap against the live pool state.
  ///
  /// @param poolAddress The Uniswap V3 pool.
  /// @param tokenIn The token sold into the pool.
  /// @param tokenOut The token bought from the pool.
  /// @param amountIn The exact input amount, in the token's raw units.
  /// @param sqrtPriceLimitX96 The swap's price limit.
  /// @returns The amounts that moved and the pool state it left behind.
  async simulateSwap({
    poolAddress,
    tokenIn,
    tokenOut,
    amountIn,
    sqrtPriceLimitX96,
  }) {
    await this.installSeeder();
    const pool = new ethersLib.Contract(poolAddress, SLOT0_ABI, this.provider);
    const [slot0Before, token0, token1] = await Promise.all([
      pool.slot0(),
      pool.token0(),
      pool.token1(),
    ]);
    const zeroForOne = token0.toLowerCase() === tokenIn.toLowerCase();
    if (!zeroForOne && token1.toLowerCase() !== tokenIn.toLowerCase()) {
      throw new Error(`Token ${tokenIn} is not in pool ${poolAddress}`);
    }
    const expectedOut = zeroForOne ? token1 : token0;
    if (expectedOut.toLowerCase() !== tokenOut.toLowerCase()) {
      throw new Error(`Token ${tokenOut} is not the output token of pool ${poolAddress}`);
    }

    // The seeder holds the input tokens and pays the pool through the swap
    // callback; the pool pays the output to the same address.
    await this.setTokenBalance(tokenIn, SIMULATOR_ADDRESS, amountIn);
    await this.setActivePool(poolAddress);

    const balanceBefore = await this.balanceOf(tokenOut, SIMULATOR_ADDRESS);
    const poolBalanceBefore = await this.balanceOf(tokenIn, poolAddress);
    const swapInterface = new ethersLib.Interface(SWAP_ABI);
    const data = swapInterface.encodeFunctionData("swap", [
      SIMULATOR_ADDRESS,
      zeroForOne,
      amountIn,
      sqrtPriceLimitX96,
      ethersLib.AbiCoder.defaultAbiCoder().encode(["address"], [tokenIn]),
    ]);

    // The swap has to come FROM the scratch address: a Uniswap V3 pool calls
    // back into msg.sender, and a callback to an address without code makes
    // the pool revert without a reason.
    const response = await this.provider.send("eth_sendTransaction", [
      { from: SIMULATOR_ADDRESS, to: poolAddress, data, gas: "0x1c9c380" },
    ]);
    const hash = typeof response === "string" ? response : response.transactionHash;
    const receipt = await this.provider.send("eth_getTransactionReceipt", [hash]);
    if (!receipt || (receipt.status !== "0x1" && receipt.status !== 1)) {
      throw new Error(`The simulated swap reverted (transaction ${hash})`);
    }

    const balanceAfter = await this.balanceOf(tokenOut, SIMULATOR_ADDRESS);
    const poolBalanceAfter = await this.balanceOf(tokenIn, poolAddress);
    const slot0After = await pool.slot0();
    return {
      zeroForOne,
      amountIn,
      // A swap that runs out of liquidity before the price limit is reached
      // consumes less than it was asked for, so the two are reported
      // separately.
      amountSpent: poolBalanceAfter > poolBalanceBefore ? poolBalanceAfter - poolBalanceBefore : 0n,
      amountOut: balanceAfter > balanceBefore ? balanceAfter - balanceBefore : 0n,
      sqrtPriceX96Before: slot0Before[0],
      tickBefore: Number(slot0Before[1]),
      sqrtPriceX96After: slot0After[0],
      tickAfter: Number(slot0After[1]),
    };
  }

  /// Mints a position in a pool, the way the seeder does when it seeds an
  /// existing pool.
  ///
  /// A Uniswap V3 pool's `mint` takes the *liquidity* of the position, not
  /// the token amounts, so the amounts have to be converted first. Only the
  /// part of the deposit the range can absorb is used.
  ///
  /// @param poolAddress The Uniswap V3 pool.
  /// @param token0 The pool's token0.
  /// @param token1 The pool's token1.
  /// @param tickLower The lower tick of the liquidity range.
  /// @param tickUpper The upper tick of the liquidity range.
  /// @param amount0Desired The token0 amount offered to the pool.
  /// @param amount1Desired The token1 amount offered to the pool.
  /// @returns The liquidity minted and the amounts the pool actually took.
  async mintPosition({
    poolAddress,
    token0,
    token1,
    tickLower,
    tickUpper,
    amount0Desired,
    amount1Desired,
  }) {
    await this.installSeeder();
    const pool = new ethersLib.Contract(poolAddress, SLOT0_ABI, this.provider);
    const [slot0] = await Promise.all([pool.slot0()]);

    const liquidity = getLiquidityForAmounts(
      slot0[0],
      getSqrtRatioAtTick(tickLower),
      getSqrtRatioAtTick(tickUpper),
      amount0Desired,
      amount1Desired,
    );
    if (liquidity === 0n) {
      throw new Error("The tick range absorbs none of the offered liquidity");
    }

    await this.setTokenBalance(token0, SIMULATOR_ADDRESS, amount0Desired);
    await this.setTokenBalance(token1, SIMULATOR_ADDRESS, amount1Desired);
    await this.setActivePool(poolAddress);

    const before0 = await this.balanceOf(token0, SIMULATOR_ADDRESS);
    const before1 = await this.balanceOf(token1, SIMULATOR_ADDRESS);

    const poolInterface = new ethersLib.Interface([
      "function mint(address recipient, int24 tickLower, int24 tickUpper, uint128 amount, bytes data) returns (uint256 amount0, uint256 amount1)",
    ]);
    const data = poolInterface.encodeFunctionData("mint", [
      SIMULATOR_ADDRESS,
      tickLower,
      tickUpper,
      liquidity,
      ethersLib.AbiCoder.defaultAbiCoder().encode(["address", "address"], [token0, token1]),
    ]);
    const response = await this.provider.send("eth_sendTransaction", [
      { from: SIMULATOR_ADDRESS, to: poolAddress, data, gas: "0x1c9c380" },
    ]);
    const hash = typeof response === "string" ? response : response.transactionHash;
    const receipt = await this.provider.send("eth_getTransactionReceipt", [hash]);
    if (!receipt || (receipt.status !== "0x1" && receipt.status !== 1)) {
      throw new Error(`The simulated mint reverted (transaction ${hash})`);
    }

    const after0 = await this.balanceOf(token0, SIMULATOR_ADDRESS);
    const after1 = await this.balanceOf(token1, SIMULATOR_ADDRESS);
    return {
      liquidity,
      amount0: before0 > after0 ? before0 - after0 : 0n,
      amount1: before1 > after1 ? before1 - after1 : 0n,
    };
  }
}
