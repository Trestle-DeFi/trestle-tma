// SPDX-License-Identifier: MIT
pragma solidity ^0.8.37;

/// @notice Test helper: a Uniswap V3 mint callback that records what the pool
/// asks for, pays it with raw calls, and records what the tokens answered.
contract SimulatorMintSpy {
    address public lastCaller;
    uint256 public lastAmount0;
    uint256 public lastAmount1;
    bool public paid0;
    bool public paid1;
    bytes public returndata0;
    bytes public returndata1;

    function uniswapV3MintCallback(uint256 amount0Owed, uint256 amount1Owed, bytes calldata data) external {
        lastCaller = msg.sender;
        lastAmount0 = amount0Owed;
        lastAmount1 = amount1Owed;
        (address token0, address token1) = abi.decode(data, (address, address));

        if (amount0Owed > 0) {
            (paid0, returndata0) = token0.call(abi.encodeWithSelector(0xa9059cbb, msg.sender, amount0Owed));
        }
        if (amount1Owed > 0) {
            (paid1, returndata1) = token1.call(abi.encodeWithSelector(0xa9059cbb, msg.sender, amount1Owed));
        }
    }
}
