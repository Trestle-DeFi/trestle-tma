// SPDX-License-Identifier: MIT
pragma solidity ^0.8.37;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {UniswapV3PoolMath} from "./UniswapV3PoolMath.sol";

/// @notice Minimal Uniswap V3 factory interface.
interface IUniswapV3Factory {
    function createPool(address tokenA, address tokenB, uint24 fee) external returns (address pool);
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address pool);
}

/// @notice Minimal Uniswap V3 pool interface used for liquidity management.
interface IUniswapV3PoolLiquidity {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function initialize(uint160 sqrtPriceX96) external;
    /// @notice Adds liquidity to a position.
    /// @dev A Uniswap V3 pool's `mint` takes the *liquidity* of the position,
    /// not the token amounts. The token amounts are what the pool asks for in
    /// its mint callback, and the caller is the only party that knows how much
    /// liquidity a given pair of amounts is worth.
    function mint(
        address recipient,
        int24 tickLower,
        int24 tickUpper,
        uint128 amount,
        bytes calldata data
    ) external returns (uint256 amount0, uint256 amount1);
    function slot0()
        external
        view
        returns (
            uint160 sqrtPriceX96,
            int24 tick,
            uint16 observationIndex,
            uint16 observationCardinality,
            uint16 observationCardinalityNext,
            uint8 feeProtocol,
            bool unlocked
        );
    function uniswapV3MintCallback(uint256 amount0, uint256 amount1, bytes calldata data) external;
}
interface IUniswapV3PoolSwap {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1);
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external;
}

/// @title Uniswap V3 pool seeder
/// @notice Deployment helper that creates a Uniswap V3 pool at a chosen price
/// and seeds it with liquidity. It exists because the Set & Forget round trip
/// only preserves the user's ETH when the source and destination pools are
/// PRICE-MATCHED: the user's ETH is converted to USDC at the source market
/// price and back into ETH at the destination market price, so a divergence
/// between the two markets is a direct loss for the user.
///
/// @dev This contract is a deployment utility, not part of the protocol. It is
/// deliberately kept out of `src/` so it never ends up in the deployed,
/// source-verified contract set.
///
/// The two callbacks are the only entry points the pools can use, and both
/// require the caller to be the pool this contract is currently talking to.
/// A pool cannot make this contract pay for an unrelated swap.
contract UniswapV3PoolSeeder {
    using SafeERC20 for IERC20;

    /// @notice The pool this contract is currently interacting with. The swap
    /// and mint callbacks only accept a call from this address.
    address public activePool;

    /// @notice Creates a pool at `sqrtPriceX96` and seeds it with liquidity.
    /// @dev When the pool already exists it is left at its current price and
    /// only the liquidity is added. That is what makes it possible to re-price
    /// an existing pool: the price is moved by swapping into it, and the
    /// liquidity is added afterwards so that it sits around the new price.
    /// @param factory The Uniswap V3 factory.
    /// @param token0 The pool's token0 (Uniswap sorts the two tokens).
    /// @param token1 The pool's token1.
    /// @param fee The pool's fee tier.
    /// @param sqrtPriceX96 The initial price, `sqrt(price) * 2^96`, where the
    /// price is token1 per token0 in raw units. Only used when the pool has to
    /// be created.
    /// @param tickLower The lower tick of the liquidity range.
    /// @param tickUpper The upper tick of the liquidity range.
    /// @param amount0Desired The maximum token0 amount to deposit.
    /// @param amount1Desired The maximum token1 amount to deposit.
    /// @return pool The pool address.
    /// @return liquidity The liquidity minted.
    /// @return amount0 The token0 amount actually deposited.
    /// @return amount1 The token1 amount actually deposited.
    function createAndSeedPool(
        address factory,
        address token0,
        address token1,
        uint24 fee,
        uint160 sqrtPriceX96,
        int24 tickLower,
        int24 tickUpper,
        uint128 amount0Desired,
        uint128 amount1Desired
    ) external returns (address pool, uint128 liquidity, uint256 amount0, uint256 amount1) {
        pool = IUniswapV3Factory(factory).getPool(token0, token1, fee);
        if (pool == address(0)) {
            pool = IUniswapV3Factory(factory).createPool(token0, token1, fee);
        }

        IUniswapV3PoolLiquidity liquidityPool = IUniswapV3PoolLiquidity(pool);
        (uint160 currentSqrtPrice,,,,,,) = liquidityPool.slot0();
        if (currentSqrtPrice == 0) {
            liquidityPool.initialize(sqrtPriceX96);
            currentSqrtPrice = sqrtPriceX96;
        }

        // The pool mints liquidity, not token amounts, so the amounts have to
        // be converted first. Only the part of the deposit the range can
        // actually absorb is used; the rest is refunded below.
        uint160 sqrtRatioAX96 = UniswapV3PoolMath.getSqrtRatioAtTick(tickLower);
        uint160 sqrtRatioBX96 = UniswapV3PoolMath.getSqrtRatioAtTick(tickUpper);
        liquidity = UniswapV3PoolMath.getLiquidityForAmounts(
            currentSqrtPrice, sqrtRatioAX96, sqrtRatioBX96, amount0Desired, amount1Desired
        );
        require(liquidity > 0, "No liquidity");

        IERC20(token0).safeTransferFrom(msg.sender, address(this), amount0Desired);
        IERC20(token1).safeTransferFrom(msg.sender, address(this), amount1Desired);
        IERC20(token0).forceApprove(pool, amount0Desired);
        IERC20(token1).forceApprove(pool, amount1Desired);

        activePool = pool;
        // The position is owned by the caller, so that the caller can manage
        // it directly with the pool afterwards.
        (amount0, amount1) =
            liquidityPool.mint(msg.sender, tickLower, tickUpper, liquidity, abi.encode(token0, token1));
        activePool = address(0);

        // A live allowance would let the pool pull tokens at any later moment.
        IERC20(token0).forceApprove(pool, 0);
        IERC20(token1).forceApprove(pool, 0);

        // Whatever the pool did not need goes back to the caller.
        _refund(token0, amount0Desired - amount0);
        _refund(token1, amount1Desired - amount1);
    }

    /// @notice Swaps an exact amount of `tokenIn` for `tokenOut`.
    /// @param pool The Uniswap V3 pool.
    /// @param tokenIn The token to sell.
    /// @param tokenOut The token to buy.
    /// @param amountIn The exact input amount.
    /// @param sqrtPriceLimitX96 The price limit for the swap.
    /// @return amountOut The amount of `tokenOut` received.
    function swapExactInput(
        address pool,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint160 sqrtPriceLimitX96
    ) external returns (uint256 amountOut) {
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        IERC20(tokenIn).forceApprove(pool, amountIn);

        bool zeroForOne = IUniswapV3PoolSwap(pool).token0() == tokenIn;
        require(zeroForOne || IUniswapV3PoolSwap(pool).token1() == tokenIn, "Token not in pool");

        activePool = pool;
        (int256 amount0, int256 amount1) = IUniswapV3PoolSwap(pool)
            .swap(address(this), zeroForOne, int256(amountIn), sqrtPriceLimitX96, abi.encode(tokenIn));
        activePool = address(0);

        IERC20(tokenIn).forceApprove(pool, 0);

        // A Uniswap V3 pool reports the output token as a NEGATIVE delta.
        amountOut = uint256(zeroForOne ? -amount1 : -amount0);
        IERC20(tokenOut).safeTransfer(msg.sender, amountOut);

        // A swap that stops at its price limit does not consume the whole
        // input. The remainder goes back to the caller instead of being left
        // behind in this contract.
        uint256 amountSpent = uint256(zeroForOne ? amount0 : amount1);
        if (amountSpent < amountIn) _refund(tokenIn, amountIn - amountSpent);
    }

    /// @notice Wraps native ETH into WETH and forwards it to the caller.
    function wrap(address weth) external payable {
        (bool ok,) = weth.call{value: msg.value}("");
        require(ok, "Wrap failed");
        // The WETH was credited to this contract; forward it to the caller.
        IERC20(weth).safeTransfer(msg.sender, IERC20(weth).balanceOf(address(this)));
    }

    /// @notice Unwraps WETH back into native ETH and forwards it to the caller.
    function unwrap(address weth, uint256 amount) external {
        (bool ok,) = weth.call(abi.encodeWithSignature("withdraw(uint256)", amount));
        require(ok, "Unwrap failed");
        (bool sent,) = msg.sender.call{value: address(this).balance}("");
        require(sent, "ETH transfer failed");
    }

    /// @notice Uniswap V3 mint callback. Only the pool this contract is
    /// currently talking to may call it.
    /// @dev The amounts are unsigned here, unlike the swap callback's signed
    /// deltas: a mint always asks for a payment, it never returns one.
    function uniswapV3MintCallback(uint256 amount0, uint256 amount1, bytes calldata data) external {
        require(msg.sender == activePool, "Only active pool");
        (address token0, address token1) = abi.decode(data, (address, address));
        if (amount0 > 0) IERC20(token0).safeTransfer(msg.sender, amount0);
        if (amount1 > 0) IERC20(token1).safeTransfer(msg.sender, amount1);
    }

    /// @notice Uniswap V3 swap callback. Only the pool this contract is
    /// currently talking to may call it.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        require(msg.sender == activePool, "Only active pool");
        (address tokenIn) = abi.decode(data, (address));
        uint256 amountToPay = amount0Delta > 0 ? uint256(amount0Delta) : uint256(amount1Delta);
        if (amountToPay > 0) IERC20(tokenIn).safeTransfer(msg.sender, amountToPay);
    }

    function _refund(address token, uint256 amount) private {
        if (amount > 0) IERC20(token).safeTransfer(msg.sender, amount);
    }
}
