// SPDX-License-Identifier: MIT
pragma solidity ^0.8.37;

import {Test} from "forge-std/Test.sol";
import {TrestleCCIPReceiver} from "../src/TrestleCCIPReceiver.sol";
import {TrestleSubAccount} from "../src/TrestleSubAccount.sol";
import {CCIPTypes} from "../src/TrestleBridgeInterfaces.sol";
import {MockToken, MockWETH, MockV3Pool} from "./mocks/SetForgetMocks.sol";

/// @title TrestleCCIPReceiver — router binding and delivery settlement
/// @notice Pins the behaviour that broke the live testnet flow: the receiver
/// stores the CCIP router as an IMMUTABLE and only accepts `ccipReceive`
/// from it. Pointing it at another chain's router makes every delivery
/// revert with "Only router", and because the value is immutable the
/// mistake cannot be patched after deployment.
///
/// @dev Every test in this file runs against the SHARED pool mock in
/// `mocks/SetForgetMocks.sol`, which reproduces the sign convention of a
/// real Uniswap V3 pool. A local mock that returned the output token as a
/// positive number would hide the exact bug this suite exists to pin.
contract TrestleCCIPReceiverTest is Test {
    uint64 constant SOURCE_SELECTOR = 10344971235874465080;
    uint64 constant DESTINATION_SELECTOR = 14135854469784514356;
    uint256 constant RATE = 26_920e6;

    MockToken usdc;
    MockWETH weth;
    MockV3Pool pool;
    TrestleSubAccount registry;
    TrestleCCIPReceiver receiver;

    address sourceBridge = address(0xBEEF);
    address router = address(0xCAFE);
    // The destination user is this test contract, which also owns the
    // registry, so it can open its own sub-account.
    address user = address(this);

    function setUp() public {
        usdc = new MockToken("USD Coin", "USDC");
        weth = new MockWETH();
        pool = new MockV3Pool(address(usdc), address(weth), 500, RATE, false);
        registry = new TrestleSubAccount();
        // The WETH mock unwraps into real ETH, so it needs a backing balance.
        vm.deal(address(weth), 100 ether);

        receiver = new TrestleCCIPReceiver(
            sourceBridge,
            router,
            SOURCE_SELECTOR,
            DESTINATION_SELECTOR,
            address(usdc),
            address(weth),
            address(pool),
            address(registry)
        );
        // The receiver may credit the registry, and only the receiver.
        registry.setBridgeCreditor(address(receiver));
    }

    /// @dev The router is chain-specific: a caller that is not the configured
    /// router is rejected, and the check happens before anything else.
    function testOnlyTheConfiguredRouterMayDeliver() public {
        assertEq(receiver.router(), router);

        vm.expectRevert("Only router");
        receiver.ccipReceive(_message());

        vm.prank(router);
        // Reaches past the router check and fails on the message itself
        // rather than on the caller.
        vm.expectRevert();
        receiver.ccipReceive(_message());
    }

    /// @dev A delivery from the correct router settles: the bridged USDC is
    /// swapped to WETH, unwrapped and credited to the destination user.
    function testDeliveryFromTheRouterCreditsTheDestinationUser() public {
        _openSubAccount();

        uint256 usdcAmount = 269.2e6;
        usdc.mint(address(receiver), usdcAmount);

        vm.prank(router);
        receiver.ccipReceive(_message(usdcAmount));

        assertTrue(receiver.consumedMessageIds(_messageId()));
        assertTrue(receiver.consumedRequestIds(_requestId(user)));
        assertGt(registry.virtualBalances(user), 0);
    }

    /// @dev A real Uniswap V3 pool reports the OUTPUT token as a NEGATIVE
    /// delta, because the pool's balance of that token decreases. The receiver
    /// must therefore measure the WETH it received from its own balance and
    /// must NOT trust the sign of the amount the pool returns. This test
    /// pins the pool's real sign convention so a mock that flattens it cannot
    /// hide the bug again.
    function testThePoolReportsTheOutputTokenAsANegativeDelta() public {
        uint256 usdcAmount = 1e6;
        usdc.mint(address(receiver), usdcAmount);

        vm.prank(address(receiver));
        pool.swap(address(receiver), true, int256(usdcAmount), 0, abi.encode(address(usdc), address(receiver)));

        // token0 (USDC) went in, so its delta is positive.
        assertGt(pool.lastAmount0(), 0);
        // token1 (WETH) came out, so its delta is negative.
        assertLt(pool.lastAmount1(), 0);
    }

    /// @dev The delivered amount is the WETH actually received, even though
    /// the pool reports that amount as a negative number.
    function testDeliveredAmountIsMeasuredFromTheBalanceNotTheReturnValue() public {
        _openSubAccount();

        uint256 usdcAmount = 269.2e6;
        usdc.mint(address(receiver), usdcAmount);

        vm.prank(router);
        receiver.ccipReceive(_message(usdcAmount));

        // The swap really did produce WETH, and the pool reported it as a
        // negative delta.
        assertLt(pool.lastAmount1(), 0);
        // The receiver unwrapped all of it into ETH and credited the user,
        // so no WETH is left stranded in the receiver.
        assertEq(weth.balanceOf(address(receiver)), 0);
        assertEq(registry.virtualBalances(user), uint256(-pool.lastAmount1()));
    }

    /// @dev The same message replayed twice must not credit the user twice.
    function testReplayingAMessageIsRejected() public {
        _openSubAccount();

        uint256 usdcAmount = 269.2e6;
        usdc.mint(address(receiver), usdcAmount);

        vm.prank(router);
        receiver.ccipReceive(_message(usdcAmount));

        vm.prank(router);
        vm.expectRevert("Message already consumed");
        receiver.ccipReceive(_message(usdcAmount));
    }

    /// @dev The whole bridged USDC is sold, the resulting ETH is credited,
    /// and nothing is left stranded in the receiver.
    function testReceiverConvertsUsdcToExactNativeAndCreditsSubAccount() public {
        _openSubAccount();

        uint256 nativeAmount = 1e16;
        uint256 usdcAmount = 269.2e6;
        usdc.mint(address(receiver), usdcAmount);

        vm.prank(router);
        receiver.ccipReceive(_message(usdcAmount, nativeAmount, block.timestamp + 24 hours));

        assertTrue(receiver.consumedRequestIds(_requestId(user)));
        assertEq(registry.getVirtualBalance(user), nativeAmount);
        assertEq(address(registry).balance, nativeAmount);
        assertEq(usdc.balanceOf(address(receiver)), 0);
        assertEq(receiver.requestSurplusUsdc(_requestId(user)), 0);
        assertEq(receiver.cumulativeSurplusUsdc(), 0);
    }

    /// @dev A delivery that settles far below what the user paid for is
    /// rejected. The user was charged the full amount on the source chain,
    /// so a settlement that returns a fraction of it must fail loudly
    /// instead of silently short-changing the user.
    function testAShortDeliveryIsRejected() public {
        _openSubAccount();

        // The pool only fills half of the order, so the delivery comes back
        // at half the requested amount.
        pool.setFillRatioBps(5000);
        uint256 usdcAmount = 269.2e6;
        usdc.mint(address(receiver), usdcAmount);

        vm.prank(router);
        vm.expectRevert("Delivery below floor");
        receiver.ccipReceive(_message(usdcAmount));
    }

    /// @dev The owner may relax the delivery floor, but never below the
    /// protocol minimum, so a single transaction cannot turn a failed
    /// settlement into a silent loss for the user.
    function testTheDeliveryFloorCannotBeLoweredBelowTheProtocolMinimum() public {
        uint256 protocolMinimum = receiver.MIN_DELIVERY_BPS();

        vm.expectRevert("Invalid delivery floor");
        receiver.setMinDeliveryBps(protocolMinimum - 1);

        receiver.setMinDeliveryBps(protocolMinimum);
        assertEq(receiver.minDeliveryBps(), protocolMinimum);
    }

    /// @dev The USDC a partially filled swap did not sell is refunded to the
    /// user instead of being stranded in the receiver, where the owner could
    /// sweep it.
    function testUnspentUsdcIsRefundedToTheUser() public {
        _openSubAccount();

        // The pool fills 99.5% of the order, so the rest of the bridged USDC
        // is never sold.
        pool.setFillRatioBps(9950);
        uint256 usdcAmount = 269.2e6;
        usdc.mint(address(receiver), usdcAmount);

        vm.prank(router);
        receiver.ccipReceive(_message(usdcAmount));

        uint256 spent = (usdcAmount * 9950) / 10000;
        assertEq(usdc.balanceOf(user), usdcAmount - spent);
        assertEq(usdc.balanceOf(address(receiver)), 0);
        assertEq(receiver.requestSurplusUsdc(_requestId(user)), int256(usdcAmount - spent));
        assertEq(receiver.cumulativeSurplusUsdc(), int256(usdcAmount - spent));
    }

    /// @dev When the destination market is better than the source market the
    /// WHOLE output is credited to the user. The 1% bridge buffer is not
    /// stranded in the receiver, where the owner could sweep it.
    function testTheWholeOutputIsCreditedToTheUser() public {
        _openSubAccount();

        // Twice the USDC the request asks for, so the swap produces twice
        // the requested native amount.
        uint256 usdcAmount = 538.4e6;
        uint256 nativeAmount = 1e16;
        usdc.mint(address(receiver), usdcAmount);

        vm.prank(router);
        receiver.ccipReceive(_message(user, usdcAmount, nativeAmount, block.timestamp + 24 hours));

        // The user receives everything the swap produced.
        assertEq(registry.getVirtualBalance(user), 2e16);
        assertEq(receiver.requestSurplusWeth(_requestId(user)), 1e16);
        // Nothing is left behind in the receiver.
        assertEq(weth.balanceOf(address(receiver)), 0);
        assertEq(address(receiver).balance, 0);
    }

    /// @dev The registry the ETH is delivered to is immutable: the owner
    /// must never be able to redirect a delivery to a contract they control.
    function testTheSubAccountContractIsImmutable() public {
        assertEq(receiver.subAccountContract(), address(registry));
    }

    /// @dev One receiver settles top-ups for any number of users: the
    /// destination comes from the payload, not from a hardcoded address.
    function testReceiverCreditsTheUserNamedInThePayload() public {
        address secondUser = address(0xB0B);

        vm.prank(secondUser);
        registry.createSubAccount(address(this), 1e15, 2e15, 300, 10);

        uint256 nativeAmount = 2e16;
        uint256 usdcAmount = 538.4e6;
        usdc.mint(address(receiver), usdcAmount);

        vm.prank(router);
        receiver.ccipReceive(_message(secondUser, usdcAmount, nativeAmount, block.timestamp + 24 hours));

        assertEq(registry.getVirtualBalance(secondUser), nativeAmount);
        assertEq(registry.getVirtualBalance(user), 0);
    }

    /// @dev A payload pointing at a different user than the commitment
    /// covers must be rejected.
    function testReceiverRejectsDestinationTampering() public {
        uint256 nativeAmount = 1e16;
        uint256 usdcAmount = 269.2e6;
        uint256 expiry = block.timestamp + 24 hours;

        // The commitment covers `user`, the payload names somebody else.
        bytes32 commitment = keccak256(
            abi.encode(
                1, sourceBridge, SOURCE_SELECTOR, DESTINATION_SELECTOR, user, nativeAmount, _requestId(user), expiry
            )
        );
        bytes memory data = abi.encode(
            1,
            sourceBridge,
            SOURCE_SELECTOR,
            DESTINATION_SELECTOR,
            address(0xBAD),
            nativeAmount,
            usdcAmount,
            _requestId(user),
            expiry,
            commitment
        );
        usdc.mint(address(receiver), usdcAmount);

        vm.prank(router);
        vm.expectRevert("Invalid commitment");
        receiver.ccipReceive(_rawMessage(data, usdcAmount));
    }

    /// @dev The router, the source chain, the source bridge and the token
    /// are all checked before any value is moved.
    function testReceiverRejectsWrongCallerSourceOrToken() public {
        uint256 usdcAmount = 269.2e6;
        usdc.mint(address(receiver), usdcAmount);

        CCIPTypes.Any2EVMMessage memory message = _message(usdcAmount);
        vm.expectRevert("Only router");
        receiver.ccipReceive(message);

        message = _message(usdcAmount);
        message.sourceChainSelector = 1;
        vm.prank(router);
        vm.expectRevert("Unexpected source selector");
        receiver.ccipReceive(message);

        message = _message(usdcAmount);
        message.sender = abi.encode(address(0xDEAD));
        vm.prank(router);
        vm.expectRevert("Unexpected source bridge");
        receiver.ccipReceive(message);

        message = _message(usdcAmount);
        message.destTokenAmounts[0].token = address(weth);
        vm.prank(router);
        vm.expectRevert("Unexpected token");
        receiver.ccipReceive(message);
    }

    /// @dev A commitment whose expiry was tampered with is rejected, and a
    /// message that arrives after the expiry is rejected as well.
    function testReceiverRejectsTamperingExpiryAndReplay() public {
        uint256 nativeAmount = 1e16;
        uint256 usdcAmount = 269.2e6;
        uint256 expiry = block.timestamp + 24 hours;

        bytes memory tampered = abi.encode(
            1,
            sourceBridge,
            SOURCE_SELECTOR,
            DESTINATION_SELECTOR,
            user,
            nativeAmount,
            usdcAmount,
            _requestId(user),
            expiry,
            bytes32(uint256(1))
        );
        usdc.mint(address(receiver), usdcAmount);

        vm.prank(router);
        vm.expectRevert("Invalid commitment");
        receiver.ccipReceive(_rawMessage(tampered, usdcAmount));

        vm.warp(expiry + 1);
        vm.prank(router);
        vm.expectRevert("Commitment expired");
        receiver.ccipReceive(_message(usdcAmount, nativeAmount, expiry));
    }

    function _openSubAccount() internal {
        registry.createSubAccount(address(0xCAFE), 1e15, 2e15, 300, 10);
    }

    function _message() internal view returns (CCIPTypes.Any2EVMMessage memory) {
        return _message(12_233_465);
    }

    function _message(uint256 usdcAmount) internal view returns (CCIPTypes.Any2EVMMessage memory) {
        // The requested native amount follows from the bridged USDC at the
        // pool's rate, so an honest delivery meets the delivery floor.
        return _message(user, usdcAmount, (usdcAmount * 1e18) / RATE, block.timestamp + 1 hours);
    }

    function _message(uint256 usdcAmount, uint256 nativeAmount, uint256 expiry)
        internal
        view
        returns (CCIPTypes.Any2EVMMessage memory)
    {
        return _message(user, usdcAmount, nativeAmount, expiry);
    }

    function _message(address destination, uint256 usdcAmount, uint256 nativeAmount, uint256 expiry)
        internal
        view
        returns (CCIPTypes.Any2EVMMessage memory)
    {
        bytes32 requestId = _requestId(destination);
        bytes32 commitment = keccak256(
            abi.encode(
                uint8(1),
                sourceBridge,
                SOURCE_SELECTOR,
                DESTINATION_SELECTOR,
                destination,
                nativeAmount,
                requestId,
                expiry
            )
        );
        bytes memory data = abi.encode(
            uint8(1),
            sourceBridge,
            SOURCE_SELECTOR,
            DESTINATION_SELECTOR,
            destination,
            nativeAmount,
            usdcAmount,
            requestId,
            expiry,
            commitment
        );
        return _rawMessage(data, usdcAmount);
    }

    function _rawMessage(bytes memory data, uint256 usdcAmount)
        internal
        view
        returns (CCIPTypes.Any2EVMMessage memory)
    {
        CCIPTypes.TokenAmount[] memory tokens = new CCIPTypes.TokenAmount[](1);
        tokens[0] = CCIPTypes.TokenAmount({token: address(usdc), amount: usdcAmount});

        return CCIPTypes.Any2EVMMessage({
            messageId: _messageId(),
            sourceChainSelector: SOURCE_SELECTOR,
            sender: abi.encode(sourceBridge),
            data: data,
            destTokenAmounts: tokens
        });
    }

    function _requestId(address destination) internal pure returns (bytes32) {
        return keccak256(abi.encode(uint256(1301), destination, uint64(1)));
    }

    function _messageId() internal pure returns (bytes32) {
        return keccak256("message-1");
    }
}
