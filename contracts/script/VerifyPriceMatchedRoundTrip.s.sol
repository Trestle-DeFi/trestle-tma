// SPDX-License-Identifier: MIT
pragma solidity ^0.8.37;

import {Script} from "forge-std/Script.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {console} from "forge-std/console.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {UniswapV3PoolSeeder} from "./UniswapV3PoolSeeder.sol";
import {IUniswapV3PoolLiquidity} from "./UniswapV3PoolSeeder.sol";

/// @title Verify the price-matched round trip
/// @notice Simulates the two legs of the Set & Forget cross-chain top-up on
/// the live pool state and reports what the user would actually receive.
///
/// @dev Leg 1 (source chain) mirrors `TrestleCCIPBridge._swapWethForUsdc`: an
/// exact-input swap that sells WETH for USDC, bounded by the maximum sqrt
/// price. Leg 2 (destination chain) mirrors
/// `TrestleCCIPReceiver._swapUsdcForWeth`: an exact-input swap that sells USDC
/// for WETH, bounded by 99% of the pool's current price.
///
/// The round trip is whole only when the two pools are price-matched. The
/// delivery floor in the receiver is what protects the user when they are
/// not, so this script is the check that has to pass before the contracts are
/// pointed at a pair of pools.
///
/// Configuration comes from the environment:
///
///   VERIFY_BASE_RPC       RPC of the source chain
///   VERIFY_DEST_RPC       RPC of the destination chain
///   VERIFY_BASE_POOL      The source-chain pool the bridge sells into
///   VERIFY_DEST_POOL      The destination-chain pool the receiver buys from
///   VERIFY_BASE_TOKEN0    USDC on the source chain
///   VERIFY_BASE_TOKEN1    WETH on the source chain
///   VERIFY_DEST_TOKEN0    USDC on the destination chain
///   VERIFY_DEST_TOKEN1    WETH on the destination chain
///   VERIFY_AMOUNT         The requested native amount (wei)
///   VERIFY_BUFFER_BPS     The vault's bridge funding buffer, in basis points
contract VerifyPriceMatchedRoundTrip is Script, StdCheats {
    uint160 private constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    function run() external {
        string memory baseRpc = vm.envString("VERIFY_BASE_RPC");
        string memory destRpc = vm.envString("VERIFY_DEST_RPC");
        address basePool = vm.envAddress("VERIFY_BASE_POOL");
        address destPool = vm.envAddress("VERIFY_DEST_POOL");
        address baseToken0 = vm.envAddress("VERIFY_BASE_TOKEN0");
        address baseToken1 = vm.envAddress("VERIFY_BASE_TOKEN1");
        address destToken0 = vm.envAddress("VERIFY_DEST_TOKEN0");
        address destToken1 = vm.envAddress("VERIFY_DEST_TOKEN1");
        uint256 requested = vm.envUint("VERIFY_AMOUNT");
        uint256 bufferBps = vm.envUint("VERIFY_BUFFER_BPS");

        address trader = address(0x7E57e57E);

        // ---- Leg 1: the source chain sells WETH for USDC -------------------
        vm.createSelectFork(baseRpc);
        UniswapV3PoolSeeder seeder = new UniswapV3PoolSeeder();
        uint256 amountIn = (requested * (10_000 + bufferBps)) / 10_000;

        deal(baseToken1, trader, amountIn);
        vm.startPrank(trader);
        IERC20(baseToken1).approve(address(seeder), type(uint256).max);
        uint256 usdcOut = seeder.swapExactInput(
            basePool, baseToken1, baseToken0, amountIn, MAX_SQRT_RATIO - 1
        );
        vm.stopPrank();

        (uint160 baseSqrtPrice,,,,,,) = IUniswapV3PoolLiquidity(basePool).slot0();
        console.log("=== Leg 1 (source chain) ===");
        console.log("WETH sold:", amountIn);
        console.log("USDC bought:", usdcOut);

        // ---- Leg 2: the destination chain buys WETH with that USDC ---------
        vm.createSelectFork(destRpc);
        UniswapV3PoolSeeder destSeeder = new UniswapV3PoolSeeder();
        (uint160 destSqrtPrice,,,,,,) = IUniswapV3PoolLiquidity(destPool).slot0();
        uint160 destLimit = uint160((uint256(destSqrtPrice) * 99) / 100);

        deal(destToken0, trader, usdcOut);
        vm.startPrank(trader);
        IERC20(destToken0).approve(address(destSeeder), type(uint256).max);
        uint256 wethOut = destSeeder.swapExactInput(destPool, destToken0, destToken1, usdcOut, destLimit);
        vm.stopPrank();

        console.log("=== Leg 2 (destination chain) ===");
        console.log("USDC sold:", usdcOut);
        console.log("WETH bought:", wethOut);

        // ---- The verdict ----------------------------------------------------
        console.log("=== Round trip ===");
        console.log("Requested (wei):", requested);
        console.log("Delivered (wei):", wethOut);
        console.log("Delivered / requested (bps):", (wethOut * 10_000) / requested);
        console.log("Source pool price (sqrtPriceX96):", baseSqrtPrice);
        console.log("Destination pool price (sqrtPriceX96):", destSqrtPrice);
        console.log("Prices match:", baseSqrtPrice == destSqrtPrice);
    }
}
