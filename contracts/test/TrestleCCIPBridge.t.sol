// SPDX-License-Identifier: MIT
pragma solidity ^0.8.37;

import {Test} from "forge-std/Test.sol";
import {TrestleCCIPBridge} from "../src/TrestleCCIPBridge.sol";
import {CCIPTypes} from "../src/TrestleBridgeInterfaces.sol";
import {MockToken, MockWETH, MockV3Pool, MockCCIPRouter} from "./mocks/SetForgetMocks.sol";

/// @title TrestleCCIPBridge — ETH to USDC conversion and CCIP dispatch
/// @notice The bridge converts the native ETH sent by the vault into the
/// exact CCIP USDC token and dispatches it with a commitment that the
/// destination receiver verifies before crediting anybody.
///
/// @dev Every test in this file runs against the SHARED pool mock in
/// `mocks/SetForgetMocks.sol`, which reproduces the sign convention of a
/// real Uniswap V3 pool. A local mock that returned the output token as a
/// positive number would hide the exact bug this suite exists to pin.
contract TrestleCCIPBridgeTest is Test {
    uint64 constant SOURCE_SELECTOR = 10344971235874465080;
    uint64 constant DESTINATION_SELECTOR = 14135854469784514356;
    uint256 constant RATE = 26_920e6;

    MockToken usdc;
    MockWETH weth;
    MockV3Pool basePool;
    MockCCIPRouter router;
    TrestleCCIPBridge bridge;
    address vault = address(0xBEEF);
    address destinationReceiver = address(0xCAFE);
    address subAccount = address(0xACCE);

    function setUp() public {
        vm.deal(vault, 100 ether);
        usdc = new MockToken("USD Coin", "USDC");
        weth = new MockWETH();
        basePool = new MockV3Pool(address(usdc), address(weth), 3000, RATE, true);
        router = new MockCCIPRouter();
        bridge = new TrestleCCIPBridge(
            vault,
            address(router),
            address(weth),
            address(usdc),
            address(basePool),
            DESTINATION_SELECTOR,
            SOURCE_SELECTOR
        );
        bridge.setDestinationReceiver(destinationReceiver);
        // The bridge is deliberately NOT funded: the user's reserve pays the
        // CCIP network fee, so the protocol contributes no capital.
        router.setConsumeTokens(true);
    }

    function testBridgeConvertsNativeToUsdcAndDispatchesBoundMessage() public {
        bytes32 requestId = keccak256("request-1");
        vm.prank(vault);
        bytes32 messageId = bridge.sendTopup{value: 1.02e16}(requestId, subAccount, 1e16);

        assertTrue(bridge.dispatchedRequests(requestId));
        assertEq(router.destinationSelector(), DESTINATION_SELECTOR);
        assertEq(router.feePaid(), 1e14);
        assertEq(abi.decode(router.lastReceiver(), (address)), destinationReceiver);
        assertEq(router.lastToken(), address(usdc));
        assertEq(router.lastTokenAmount(), 271.892e6);
        assertEq(router.lastExtraArgs(), abi.encodeWithSelector(bytes4(0x97a657c9), uint256(1_500_000)));
        assertEq(messageId, keccak256(abi.encode(DESTINATION_SELECTOR, abi.encode(destinationReceiver), 1e14)));

        (
            uint8 version,
            address sourceBridge,
            uint64 sourceSelector,
            uint64 destinationSelector,
            address encodedSubAccount,
            uint256 nativeAmount,
            uint256 usdcAmount,
            bytes32 encodedRequestId,
            uint256 expiry,
            bytes32 commitment
        ) = abi.decode(
            router.lastData(), (uint8, address, uint64, uint64, address, uint256, uint256, bytes32, uint256, bytes32)
        );
        assertEq(version, 1);
        assertEq(sourceBridge, address(bridge));
        assertEq(sourceSelector, SOURCE_SELECTOR);
        assertEq(destinationSelector, DESTINATION_SELECTOR);
        assertEq(encodedSubAccount, subAccount);
        assertEq(nativeAmount, 1e16);
        assertEq(usdcAmount, 271.892e6);
        assertEq(encodedRequestId, requestId);
        assertEq(expiry, block.timestamp + 24 hours);
        assertEq(
            commitment,
            keccak256(
                abi.encode(
                    1, address(bridge), SOURCE_SELECTOR, DESTINATION_SELECTOR, subAccount, 1e16, requestId, expiry
                )
            )
        );
    }

    function testBridgeRejectsNonVaultAndDuplicateRequest() public {
        bytes32 requestId = keccak256("request-1");
        vm.deal(address(0xDEAD), 1 ether);
        vm.prank(address(0xDEAD));
        vm.expectRevert("Only vault");
        bridge.sendTopup{value: 1.01e16}(requestId, subAccount, 1e16);

        vm.prank(vault);
        bridge.sendTopup{value: 1.01e16}(requestId, subAccount, 1e16);
        vm.prank(vault);
        vm.expectRevert("Request already dispatched");
        bridge.sendTopup{value: 1.01e16}(requestId, subAccount, 1e16);
    }

    /// @dev The CCIP network fee is paid from the value the user sent, so no
    /// protocol-funded fee reserve is needed.
    function testNetworkFeeIsPaidFromTheUsersFunding() public {
        vm.deal(address(bridge), 0);
        vm.prank(vault);
        bridge.sendTopup{value: 1.02e16}(keccak256("request-1"), subAccount, 1e16);

        assertEq(router.feePaid(), 1e14);
        // The whole user funding was consumed: the swap value plus the fee.
        assertEq(address(bridge).balance, 0);
    }

    /// @dev The fee is reserved out of the incoming value, so a top-up that
    /// does not cover it is rejected.
    function testBridgeRejectsFundingThatCannotCoverTheFee() public {
        vm.prank(vault);
        vm.expectRevert("Insufficient bridge funding");
        bridge.sendTopup{value: 1e14}(keccak256("request-1"), subAccount, 1e16);
    }

    /// @dev The destination receiver can only be configured once: a
    /// re-pointable receiver would let the owner redirect every delivery to
    /// a contract they control.
    function testTheDestinationReceiverCanOnlyBeConfiguredOnce() public {
        vm.expectRevert("Receiver already configured");
        bridge.setDestinationReceiver(address(0xDEAD));
    }

    /// @dev The vault is pinned at deployment: the owner must never be able
    /// to route another contract's funds through the bridge.
    function testTheVaultIsImmutable() public {
        assertEq(bridge.vault(), vault);
    }

    /// @dev The pool allowance is cleared again after the swap. A live
    /// allowance would let the pool pull WETH from the bridge later.
    function testThePoolAllowanceIsClearedAfterTheSwap() public {
        vm.prank(vault);
        bridge.sendTopup{value: 1.02e16}(keccak256("request-1"), subAccount, 1e16);

        assertEq(weth.allowance(address(bridge), address(basePool)), 0);
    }

    /// @dev The protocol may hold capital to cover a CCIP fee that drifts
    /// above the quote, and it may take that capital back.
    function testTheFeeReserveIsRealCapital() public {
        vm.deal(address(this), 1 ether);
        bridge.depositFeeReserve{value: 0.5 ether}();
        assertEq(bridge.feeReserve(), 0.5 ether);

        address treasury = address(0xFEE1);
        bridge.withdrawFeeReserve(treasury, 0.25 ether);
        assertEq(bridge.feeReserve(), 0.25 ether);
        assertEq(treasury.balance, 0.25 ether);
    }
}
