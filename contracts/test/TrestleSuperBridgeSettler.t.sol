// SPDX-License-Identifier: MIT
pragma solidity ^0.8.37;

import {Test} from "forge-std/Test.sol";
import {TrestleSuperBridgeSettler} from "../src/TrestleSuperBridgeSettler.sol";

/// @notice A stand-in for the sub-account registry. It records the top-ups
/// it is credited with.
contract MockSubAccountRegistry {
    mapping(address => uint256) public credited;
    uint256 public lastAmount;
    address public lastDestination;
    uint256 public totalCredited;

    function receiveTopUpFromBridge(uint256 amount, address destination) external payable {
        require(msg.value == amount, "Value mismatch");
        credited[destination] += amount;
        lastAmount = amount;
        lastDestination = destination;
        totalCredited += amount;
    }
}

contract TrestleSuperBridgeSettlerTest is Test {
    TrestleSuperBridgeSettler public settler;
    MockSubAccountRegistry public registry;

    address public owner = vm.addr(1);
    address public keeper = vm.addr(2);
    address public stranger = vm.addr(3);
    address public subAccount = vm.addr(4);
    address public sourceEscrow = vm.addr(5);

    bytes32 public requestId = keccak256("request-1");
    uint256 public constant EXPECTED = 1e16; // 0.01 ETH

    function setUp() public {
        vm.startPrank(owner);
        registry = new MockSubAccountRegistry();
        settler = new TrestleSuperBridgeSettler(address(registry), 84532, keeper);
        vm.stopPrank();

        vm.deal(keeper, 10 ether);
        vm.deal(stranger, 10 ether);
    }

    /// @dev Superbridge delivers plain ETH: a transfer with no calldata.
    function _bridgeIn(uint256 amount) internal {
        vm.deal(address(this), address(this).balance + amount);
        (bool ok,) = payable(address(settler)).call{value: amount}("");
        require(ok, "ETH transfer failed");
    }

    function _register(bytes32 id, address destination, uint256 amount) internal {
        vm.prank(keeper);
        settler.register(id, destination, amount);
    }

    // ── receiving ──────────────────────────────────────────────────────────

    function testBridgedEthIsCountedAsReceived() public {
        _bridgeIn(EXPECTED);
        assertEq(settler.totalReceived(), EXPECTED);
        assertEq(address(settler).balance, EXPECTED);
    }

    function testTheSettlerCannotCreditMoreThanItReceived() public {
        _register(requestId, subAccount, EXPECTED);
        _bridgeIn(EXPECTED - 1);

        vm.prank(keeper);
        vm.expectRevert("Insufficient received ETH");
        settler.deliver(requestId, EXPECTED);

        assertEq(registry.totalCredited(), 0);
    }

    // ── registering ────────────────────────────────────────────────────────

    function testTheKeeperRegistersTheUserForARequest() public {
        _register(requestId, subAccount, EXPECTED);

        (address recordedSubAccount, uint256 expectedAmount, bool delivered) = settler.expectations(requestId);
        assertEq(recordedSubAccount, subAccount);
        assertEq(expectedAmount, EXPECTED);
        assertFalse(delivered);
    }

    function testOnlyTheKeeperCanRegister() public {
        vm.prank(stranger);
        vm.expectRevert("Only keeper");
        settler.register(requestId, subAccount, EXPECTED);
    }

    function testARequestCannotBeRegisteredTwice() public {
        _register(requestId, subAccount, EXPECTED);

        vm.prank(keeper);
        vm.expectRevert("Request registered");
        settler.register(requestId, stranger, EXPECTED);
    }

    function testAnInvalidRegistrationIsRejected() public {
        vm.startPrank(keeper);
        vm.expectRevert("Invalid request id");
        settler.register(bytes32(0), subAccount, EXPECTED);

        vm.expectRevert("Invalid sub-account");
        settler.register(requestId, address(0), EXPECTED);

        vm.expectRevert("Invalid amount");
        settler.register(requestId, subAccount, 0);
        vm.stopPrank();
    }

    // ── delivering ─────────────────────────────────────────────────────────

    function testTheDeliveredEthIsCreditedToTheRegisteredUser() public {
        _register(requestId, subAccount, EXPECTED);
        _bridgeIn(EXPECTED);

        vm.prank(keeper);
        settler.deliver(requestId, EXPECTED);

        assertEq(registry.credited(subAccount), EXPECTED);
        assertEq(registry.lastDestination(), subAccount);
        assertEq(settler.totalDelivered(), EXPECTED);
        assertEq(settler.totalReceived(), 0);
        assertEq(address(settler).balance, 0);
    }

    function testAPartialDeliveryCreditsOnlyWhatArrived() public {
        _register(requestId, subAccount, EXPECTED);
        _bridgeIn(7e15);

        vm.prank(keeper);
        settler.deliver(requestId, 7e15);

        assertEq(registry.credited(subAccount), 7e15);
        assertEq(settler.totalDelivered(), 7e15);
    }

    function testTheSameRequestCannotBeDeliveredTwice() public {
        _register(requestId, subAccount, EXPECTED);
        _bridgeIn(EXPECTED);

        vm.prank(keeper);
        settler.deliver(requestId, EXPECTED);

        _bridgeIn(EXPECTED);
        vm.prank(keeper);
        vm.expectRevert("Already delivered");
        settler.deliver(requestId, EXPECTED);

        assertEq(registry.totalCredited(), EXPECTED);
    }

    function testOnlyTheKeeperCanDeliver() public {
        _register(requestId, subAccount, EXPECTED);
        _bridgeIn(EXPECTED);

        vm.prank(stranger);
        vm.expectRevert("Only keeper");
        settler.deliver(requestId, EXPECTED);
    }

    function testAnUnregisteredRequestCannotBeDelivered() public {
        _bridgeIn(EXPECTED);
        vm.prank(keeper);
        vm.expectRevert("Request not registered");
        settler.deliver(requestId, EXPECTED);
    }

    function testADeliveryLargerThanExpectedIsRejected() public {
        _register(requestId, subAccount, EXPECTED);
        _bridgeIn(EXPECTED + 1);

        vm.prank(keeper);
        vm.expectRevert("Delivered exceeds expected");
        settler.deliver(requestId, EXPECTED + 1);
    }

    function testAnEmptyDeliveryIsRejected() public {
        _register(requestId, subAccount, EXPECTED);
        _bridgeIn(EXPECTED);

        vm.prank(keeper);
        vm.expectRevert("Nothing delivered");
        settler.deliver(requestId, 0);
    }

    function testTwoUsersAreCreditedIndependently() public {
        bytes32 idA = keccak256("request-a");
        bytes32 idB = keccak256("request-b");
        address userB = vm.addr(9);

        _register(idA, subAccount, EXPECTED);
        _register(idB, userB, EXPECTED);
        _bridgeIn(EXPECTED * 2);

        vm.prank(keeper);
        settler.deliver(idA, EXPECTED);
        vm.prank(keeper);
        settler.deliver(idB, EXPECTED);

        assertEq(registry.credited(subAccount), EXPECTED);
        assertEq(registry.credited(userB), EXPECTED);
        assertEq(registry.totalCredited(), EXPECTED * 2);
    }

    // ── configuration ──────────────────────────────────────────────────────

    function testTheKeeperCanBeRotated() public {
        vm.prank(owner);
        settler.setKeeper(stranger);
        assertEq(settler.keeper(), stranger);

        vm.prank(stranger);
        settler.register(requestId, subAccount, EXPECTED);
        _bridgeIn(EXPECTED);
        vm.prank(stranger);
        settler.deliver(requestId, EXPECTED);
        assertEq(registry.credited(subAccount), EXPECTED);
    }

    function testOnlyTheOwnerCanRotateTheKeeper() public {
        vm.prank(stranger);
        vm.expectRevert();
        settler.setKeeper(stranger);
    }

    function testTheDestinationContractsAreFixedAtDeployment() public {
        assertEq(settler.subAccountContract(), address(registry));
        assertEq(settler.sourceChainId(), 84532);
    }

    function testTheSourceEscrowIsRecordedAfterTheEscrowIsDeployed() public {
        assertEq(settler.sourceEscrow(), address(0));

        vm.prank(owner);
        settler.setSourceEscrow(sourceEscrow);
        assertEq(settler.sourceEscrow(), sourceEscrow);
    }

    function testOnlyTheOwnerCanRecordTheSourceEscrow() public {
        vm.prank(stranger);
        vm.expectRevert();
        settler.setSourceEscrow(sourceEscrow);
    }

    function testReservedEthCannotBeSwept() public {
        _bridgeIn(EXPECTED);
        assertEq(settler.totalReceived(), EXPECTED);

        vm.prank(owner);
        vm.expectRevert("Amount is reserved");
        settler.recoverStrayEth(payable(stranger), 1);

        assertEq(stranger.balance, 10 ether);
    }

    function testStrayEthCanBeRecovered() public {
        // ETH that arrives without going through `receive()` — forced into the
        // contract — is not reserved for any pending delivery.
        vm.deal(address(settler), 1 ether);
        assertEq(settler.totalReceived(), 0);

        vm.prank(owner);
        settler.recoverStrayEth(payable(stranger), 1 ether);

        assertEq(stranger.balance, 11 ether);
    }
}
