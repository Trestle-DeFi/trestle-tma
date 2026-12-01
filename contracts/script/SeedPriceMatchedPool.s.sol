// SPDX-License-Identifier: MIT
pragma solidity ^0.8.37;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {UniswapV3PoolSeeder} from "./UniswapV3PoolSeeder.sol";
import {IUniswapV3PoolLiquidity, IUniswapV3PoolSwap} from "./UniswapV3PoolSeeder.sol";

/// @title Seed a price-matched Uniswap V3 pool
/// @notice Brings a source-chain Uniswap V3 pool to the exact price of a
/// reference pool on the destination chain and seeds it with liquidity.
///
/// @dev The Set & Forget round trip converts the user's ETH into USDC at the
/// source market price and back into ETH at the destination market price. If
/// the two markets disagree, the user receives less ETH than they paid for —
/// the delivery floor then rejects the settlement. Price-matching the two
/// pools is what makes the round trip whole.
///
/// All four fee tiers of the Uniswap V3 factory on Base Sepolia are already
/// taken by a USDC/WETH pool, so the source pool cannot be created: it has to
/// be *re-priced*. That happens in three steps.
///
///   1. ETH is sold into a deep pool on the source chain to raise USDC.
///   2. That USDC is used to buy WETH out of the target pool, with the swap's
///      price limit set to the destination pool's price. The swap therefore
///      stops exactly at the destination price instead of overshooting it.
///   3. The WETH that was bought, plus the USDC that is left, are deposited as
///      a liquidity position around the new price.
///
/// The reference pool's price is read from the destination chain and reused
/// verbatim: `sqrtPriceX96` is a raw-unit price, so it is only transferable
/// between chains when the two tokens have the same decimals on both sides
/// (USDC: 6, WETH: 18). The script checks that.
///
/// Configuration comes from the environment:
///
///   SEED_BASE_RPC        RPC of the chain the pool is seeded on
///   SEED_DEST_RPC        RPC of the chain the reference pool lives on
///   SEED_DEST_POOL       The reference pool (its price is copied)
///   SEED_FACTORY         Uniswap V3 factory on the source chain
///   SEED_TOKEN0          Token0 of the pool (USDC)
///   SEED_TOKEN1          Token1 of the pool (WETH)
///   SEED_FEE             Fee tier of the pool
///   SEED_FUNDING_POOL    Source-chain pool the USDC is raised in
///   SEED_TARGET_POOL     Source-chain pool that gets re-priced and seeded
///   SEED_ETH_TO_SWAP     Wei of ETH to sell for USDC
///   SEED_TICKS_UP        Ticks above the matched price for the LP range
///   SEED_TICKS_DOWN      Ticks below the matched price for the LP range
contract SeedPriceMatchedPool is Script {
    /// @dev Uniswap V3's maximum sqrt price. A swap that takes token1 in
    /// (zeroForOne = false) must be bounded above it.
    uint160 private constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    function run() external {
        string memory baseRpc = vm.envString("SEED_BASE_RPC");
        string memory destRpc = vm.envString("SEED_DEST_RPC");
        address destPool = vm.envAddress("SEED_DEST_POOL");
        address factory = vm.envAddress("SEED_FACTORY");
        address token0 = vm.envAddress("SEED_TOKEN0");
        address token1 = vm.envAddress("SEED_TOKEN1");
        uint24 fee = uint24(vm.envUint("SEED_FEE"));
        address fundingPool = vm.envAddress("SEED_FUNDING_POOL");
        address targetPool = vm.envAddress("SEED_TARGET_POOL");
        uint256 ethToSwap = vm.envUint("SEED_ETH_TO_SWAP");
        int24 ticksUp = int24(vm.envInt("SEED_TICKS_UP"));
        int24 ticksDown = int24(vm.envInt("SEED_TICKS_DOWN"));

        // 1. Read the reference price from the destination chain.
        vm.createSelectFork(destRpc);
        (uint160 sqrtPriceX96, int24 destTick,,,,,) = IUniswapV3PoolLiquidity(destPool).slot0();
        require(sqrtPriceX96 != 0, "Reference pool has no price");
        uint8 destDecimals0 = _decimals(IUniswapV3PoolLiquidity(destPool).token0());
        uint8 destDecimals1 = _decimals(IUniswapV3PoolLiquidity(destPool).token1());
        console.log("Reference pool price (sqrtPriceX96):", sqrtPriceX96);
        console.log("Reference pool tick:", destTick);

        // 2. Work on the source chain.
        vm.createSelectFork(baseRpc);
        require(_decimals(token0) == destDecimals0 && _decimals(token1) == destDecimals1, "Decimal mismatch");

        vm.startBroadcast();

        UniswapV3PoolSeeder seeder = new UniswapV3PoolSeeder();
        console.log("Seeder deployed at:", address(seeder));

        // 3. Wrap the ETH and sell part of it for USDC.
        seeder.wrap{value: ethToSwap}(token1);
        IERC20(token1).approve(address(seeder), type(uint256).max);
        IERC20(token0).approve(address(seeder), type(uint256).max);

        uint256 usdcOut = seeder.swapExactInput(fundingPool, token1, token0, ethToSwap, MAX_SQRT_RATIO - 1);
        console.log("USDC raised in the funding pool:", usdcOut);

        // 4. Push the target pool's price up to the reference price. The price
        //    limit is the reference price itself, so the swap stops there
        //    instead of overshooting it, and the USDC it did not need is
        //    refunded by the seeder.
        uint256 wethBought = seeder.swapExactInput(targetPool, token0, token1, usdcOut, sqrtPriceX96);
        console.log("WETH bought to re-price the target pool:", wethBought);

        (uint160 newSqrtPrice, int24 newTick,,,,,) = IUniswapV3PoolLiquidity(targetPool).slot0();
        console.log("Target pool price after re-pricing:", newSqrtPrice);
        console.log("Target pool tick after re-pricing:", newTick);
        require(newTick == destTick, "Target pool did not reach the reference price");

        // 5. Deposit what is left as a liquidity position around the new price.
        uint256 amount0 = IERC20(token0).balanceOf(address(this));
        uint256 amount1 = IERC20(token1).balanceOf(address(this));
        console.log("Depositing token0:", amount0);
        console.log("Depositing token1:", amount1);

        (address pool, uint128 liquidity, uint256 used0, uint256 used1) = seeder.createAndSeedPool(
            factory,
            token0,
            token1,
            fee,
            sqrtPriceX96,
            destTick - ticksDown,
            destTick + ticksUp,
            uint128(amount0),
            uint128(amount1)
        );

        console.log("=== Price-matched pool ===");
        console.log("Pool:", pool);
        console.log("Liquidity:", liquidity);
        console.log("token0 deposited:", used0);
        console.log("token1 deposited:", used1);
        (uint160 finalSqrtPrice, int24 finalTick,,,,,) = IUniswapV3PoolLiquidity(pool).slot0();
        console.log("Final pool sqrtPriceX96:", finalSqrtPrice);
        console.log("Final pool tick:", finalTick);
        console.log("Price matches reference:", finalSqrtPrice == sqrtPriceX96);

        vm.stopBroadcast();
    }

    function _decimals(address token) internal view returns (uint8) {
        (bool ok, bytes memory data) = token.staticcall(abi.encodeWithSignature("decimals()"));
        require(ok && data.length >= 32, "No decimals()");
        return abi.decode(data, (uint8));
    }
}
