// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.37;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title Uniswap V3 pool math
/// @notice The subset of Uniswap V3's `TickMath` and `LiquidityAmounts` that a
/// liquidity provider needs: turning a tick range into a sqrt price, and
/// turning a pair of token amounts into the liquidity that represents them.
/// @dev Ported from Uniswap v3-core (`contracts/libraries/TickMath.sol` and
/// `contracts/libraries/LiquidityAmounts.sol`), which is licensed under
/// GPL-2.0-or-later. The port is needed because a Uniswap V3 pool's `mint`
/// takes a *liquidity* amount, not the token amounts a position should hold:
/// the token amounts are what the pool asks for in its mint callback, and
/// only the caller knows how much liquidity that is worth.
/// @dev `Math.mulDiv` is OpenZeppelin's equivalent of Uniswap's `FullMath.mulDiv`
/// (512-bit intermediate product, no overflow).
library UniswapV3PoolMath {
    /// @dev Uniswap V3's minimum sqrt price.
    uint160 internal constant MIN_SQRT_RATIO = 4295128739;
    /// @dev Uniswap V3's maximum sqrt price.
    uint160 internal constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;
    /// @dev 2^96, Uniswap's fixed-point scale for sqrt prices.
    uint256 internal constant Q96 = 79228162514264337593543950336;

    /// @notice Calculates sqrt(1.0001^tick) * 2^96.
    /// @param tick The tick to compute the price for.
    /// @return sqrtPriceX96 The Q64.96 sqrt price of token1 per token0.
    function getSqrtRatioAtTick(int24 tick) internal pure returns (uint160 sqrtPriceX96) {
        uint256 absTick = tick < 0 ? uint256(-int256(tick)) : uint256(int256(tick));
        require(absTick <= 887272, "Tick out of range");

        uint256 ratio = absTick & 0x1 != 0 ? 0xfffcb933bd6fad37aa2d162d1a594001 : 0x100000000000000000000000000000000;
        if (absTick & 0x2 != 0) ratio = (ratio * 0xfff97272373d413259a46990580e213a) >> 128;
        if (absTick & 0x4 != 0) ratio = (ratio * 0xfff2e50f5f656932ef12357cf3c7fdcc) >> 128;
        if (absTick & 0x8 != 0) ratio = (ratio * 0xffe5caca7e10e4e61c3624eaa0941cd0) >> 128;
        if (absTick & 0x10 != 0) ratio = (ratio * 0xffcb9843d60f6159c9db58835c926644) >> 128;
        if (absTick & 0x20 != 0) ratio = (ratio * 0xff973b41fa98c081472e6896dfb254c0) >> 128;
        if (absTick & 0x40 != 0) ratio = (ratio * 0xff2ea16466c96a3843ec78b326b52861) >> 128;
        if (absTick & 0x80 != 0) ratio = (ratio * 0xfe5dee046a99a2a811c461f1969c3053) >> 128;
        if (absTick & 0x100 != 0) ratio = (ratio * 0xfcbe86c7900a88aedcffc83b479aa3a4) >> 128;
        if (absTick & 0x200 != 0) ratio = (ratio * 0xf987a7253ac413176f2b074cf7815e54) >> 128;
        if (absTick & 0x400 != 0) ratio = (ratio * 0xf3392b0822b70005940c7a398e4b70f3) >> 128;
        if (absTick & 0x800 != 0) ratio = (ratio * 0xe7159475a2c29b7443b29c7fa6e889d9) >> 128;
        if (absTick & 0x1000 != 0) ratio = (ratio * 0xd097f3bdfd2022b8845ad8f792aa5825) >> 128;
        if (absTick & 0x2000 != 0) ratio = (ratio * 0xa9f746462d870fdf8a65dc1f90e061e5) >> 128;
        if (absTick & 0x4000 != 0) ratio = (ratio * 0x70d869a156d2a1b890bb3df62baf32f7) >> 128;
        if (absTick & 0x8000 != 0) ratio = (ratio * 0x31be135f97d08fd981231505542fcfa6) >> 128;
        if (absTick & 0x10000 != 0) ratio = (ratio * 0x9aa508b5b7a84e1c677de54f3e99bc9) >> 128;
        if (absTick & 0x20000 != 0) ratio = (ratio * 0x5d6af8dedb81196699c329225ee604) >> 128;
        if (absTick & 0x40000 != 0) ratio = (ratio * 0x2216e584f5fa1ea926041bedfe98) >> 128;
        if (absTick & 0x80000 != 0) ratio = (ratio * 0x48a170391f7dc42444e8fa2) >> 128;

        if (tick > 0) ratio = type(uint256).max / ratio;

        // Rounds up, so that getTickAtSqrtRatio of the result is consistent.
        sqrtPriceX96 = uint160((ratio >> 32) + (ratio % (uint256(1) << 32) == 0 ? 0 : 1));
    }

    /// @notice The liquidity that `amount0` represents across a price range.
    /// @dev Mirrors Uniswap's `LiquidityAmounts.getLiquidityForAmount0`.
    function getLiquidityForAmount0(uint160 sqrtRatioAX96, uint160 sqrtRatioBX96, uint256 amount0)
        internal
        pure
        returns (uint128 liquidity)
    {
        if (sqrtRatioAX96 > sqrtRatioBX96) (sqrtRatioAX96, sqrtRatioBX96) = (sqrtRatioBX96, sqrtRatioAX96);
        if (sqrtRatioAX96 == sqrtRatioBX96) return 0;
        uint256 intermediate = Math.mulDiv(sqrtRatioAX96, sqrtRatioBX96, Q96);
        liquidity = uint128(Math.mulDiv(amount0, intermediate, sqrtRatioBX96 - sqrtRatioAX96));
    }

    /// @notice The liquidity that `amount1` represents across a price range.
    /// @dev Mirrors Uniswap's `LiquidityAmounts.getLiquidityForAmount1`.
    function getLiquidityForAmount1(uint160 sqrtRatioAX96, uint160 sqrtRatioBX96, uint256 amount1)
        internal
        pure
        returns (uint128 liquidity)
    {
        if (sqrtRatioAX96 > sqrtRatioBX96) (sqrtRatioAX96, sqrtRatioBX96) = (sqrtRatioBX96, sqrtRatioAX96);
        if (sqrtRatioAX96 == sqrtRatioBX96) return 0;
        liquidity = uint128(Math.mulDiv(amount1, Q96, sqrtRatioBX96 - sqrtRatioAX96));
    }

    /// @notice The liquidity that a pair of token amounts represents.
    /// @dev Mirrors Uniswap's `LiquidityAmounts.getLiquidityForAmounts`: the
    /// amount that is actually needed depends on where the current price sits
    /// inside the range.
    ///
    /// The in-range branch is the subtle one. A Uniswap V3 pool asks the
    /// depositor for the token0 of the part of the range *above* the current
    /// price and the token1 of the part *below* it — the same convention the
    /// pool's own `_modifyPosition` uses — so the liquidity has to be derived
    /// from those two halves, not from the other way round.
    /// @param sqrtRatioCurrentX96 The pool's current sqrt price.
    /// @param sqrtRatioAX96 The sqrt price at the lower tick of the range.
    /// @param sqrtRatioBX96 The sqrt price at the upper tick of the range.
    /// @param amount0 The token0 amount offered.
    /// @param amount1 The token1 amount offered.
    function getLiquidityForAmounts(
        uint160 sqrtRatioCurrentX96,
        uint160 sqrtRatioAX96,
        uint160 sqrtRatioBX96,
        uint256 amount0,
        uint256 amount1
    ) internal pure returns (uint128 liquidity) {
        if (sqrtRatioAX96 > sqrtRatioBX96) (sqrtRatioAX96, sqrtRatioBX96) = (sqrtRatioBX96, sqrtRatioAX96);
        if (sqrtRatioAX96 == sqrtRatioBX96) {
            return 0;
        } else if (sqrtRatioCurrentX96 <= sqrtRatioAX96) {
            liquidity = getLiquidityForAmount0(sqrtRatioAX96, sqrtRatioBX96, amount0);
        } else if (sqrtRatioCurrentX96 < sqrtRatioBX96) {
            uint128 liquidity0 = getLiquidityForAmount0(sqrtRatioCurrentX96, sqrtRatioBX96, amount0);
            uint128 liquidity1 = getLiquidityForAmount1(sqrtRatioAX96, sqrtRatioCurrentX96, amount1);
            liquidity = liquidity0 < liquidity1 ? liquidity0 : liquidity1;
        } else {
            liquidity = getLiquidityForAmount1(sqrtRatioAX96, sqrtRatioBX96, amount1);
        }
    }
}
