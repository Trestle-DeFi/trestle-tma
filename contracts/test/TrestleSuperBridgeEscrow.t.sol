// SPDX-License-Identifier: MIT
pragma solidity ^0.8.37;

import {Test} from "forge-std/Test.sol";
import {TrestleMainVault} from "../src/TrestleMainVault.sol";
import {TrestleSuperBridgeEscrow} from "../src/TrestleSuperBridgeEscrow.sol";
import {IPayable} from "@reactive/reactive-lib-omni/src/interfaces/IPayable.sol";

/// @notice A stand-in for the vault that records the refunds the escrow makes.
contract MockReserveVault {
    mapping(address => uint256) public refunded;
    uint256 public lastRefundAmount;
    address public lastRefundSubAccount;
    uint256 public totalRefunded;
    uint256 public received;

    function creditTopupRefund(address subAccount, uint256 amount) external payable {
        require(msg.value == amount, "Value mismatch");
        received += msg.value;
        refunded[subAccount] += amount;
        lastRefundSubAccount = subAccount;
        lastRefundAmount = amount;
        totalRefunded += amount;
    }
}

contract TrestleSuperBridgeEscrowTest is Test {
    TrestleSuperBridgeEscrow public escrow;
    MockReserveVault public vault;

    address public owner = vm.addr(1);
    address public keeper = vm.addr(2);
    address public stranger = vm.addr(3);
    address public subAccount = vm.addr(4);
    address public settler = vm.addr(5);

    bytes32 public requestId = keccak256("request-1");
    uint256 public constant AMOUNT = 1e16; // 0.01 ETH
    uint256 public constant FEE = 1e14; // 0.0001 ETH

    function setUp() public {
        vm.startPrank(owner);
        vault = new MockReserveVault();
        escrow = new TrestleSuperBridgeEscrow(address(vault), settler, 1301, keeper);
        escrow.setBridgeFee(FEE);
        vm.stopPrank();

        vm.deal(keeper, 10 ether);
        vm.deal(stranger, 10 ether);
        // The mock vault holds the ETH it escrows.
        vm.deal(address(vault), 100 ether);
    }

    function _escrow(bytes32 id, address destination, uint256 amount) internal {
        vm.prank(address(vault));
        escrow.sendTopup{value: amount + FEE}(id, destination, amount);
    }

    // ── escrowing ──────────────────────────────────────────────────────────

    function testTheVaultEscrowsTheTopupAndRecordsTheUser() public {
        _escrow(requestId, subAccount, AMOUNT);

        (address recordedSubAccount, uint256 amount, uint256 feeReserved, uint8 status,,,) = escrow.requests(requestId);
        assertEq(recordedSubAccount, subAccount);
        assertEq(amount, AMOUNT);
        assertEq(feeReserved, FEE);
        assertEq(status, escrow.STATUS_PENDING());
        assertEq(address(escrow).balance, AMOUNT + FEE);
    }

    function testOnlyTheVaultCanEscrow() public {
        vm.prank(stranger);
        vm.expectRevert("Only vault");
        escrow.sendTopup{value: AMOUNT + FEE}(requestId, subAccount, AMOUNT);
    }

    function testTheSameRequestCannotBeEscrowedTwice() public {
        _escrow(requestId, subAccount, AMOUNT);

        vm.prank(address(vault));
        vm.expectRevert("Request exists");
        escrow.sendTopup{value: AMOUNT + FEE}(requestId, subAccount, AMOUNT);
    }

    function testAnEscrowBelowTheMinimumIsRejected() public {
        vm.prank(address(vault));
        vm.expectRevert("Amount out of bounds");
        escrow.sendTopup{value: FEE + 1}(requestId, subAccount, 1);
    }

    function testAnEscrowWithoutEnoughFundingIsRejected() public {
        vm.prank(address(vault));
        vm.expectRevert("Insufficient funding");
        escrow.sendTopup{value: AMOUNT - 1}(requestId, subAccount, AMOUNT);
    }

    // ── claiming ───────────────────────────────────────────────────────────

    function testTheKeeperClaimsTheTopupAndNothingElse() public {
        _escrow(requestId, subAccount, AMOUNT);

        vm.prank(keeper);
        escrow.claim(requestId);

        assertEq(keeper.balance, 10 ether + AMOUNT);
        // The fee reserve stays behind: a keeper can never take it.
        assertEq(address(escrow).balance, FEE);

        (,,, uint8 status,,,) = escrow.requests(requestId);
        assertEq(status, escrow.STATUS_CLAIMED());
    }

    function testOnlyTheKeeperCanClaim() public {
        _escrow(requestId, subAccount, AMOUNT);

        vm.prank(stranger);
        vm.expectRevert("Only keeper");
        escrow.claim(requestId);
    }

    function testARequestCannotBeClaimedTwice() public {
        _escrow(requestId, subAccount, AMOUNT);

        vm.prank(keeper);
        escrow.claim(requestId);

        vm.prank(keeper);
        vm.expectRevert("Request not pending");
        escrow.claim(requestId);
    }

    function testAnUnknownRequestCannotBeClaimed() public {
        vm.prank(keeper);
        vm.expectRevert("Unknown request");
        escrow.claim(keccak256("nope"));
    }

    // ── settling ───────────────────────────────────────────────────────────

    function testAFullDeliverySettlesWithoutARefund() public {
        _escrow(requestId, subAccount, AMOUNT);
        vm.prank(keeper);
        escrow.claim(requestId);

        vm.prank(keeper);
        escrow.settle(requestId, AMOUNT);

        assertEq(vault.totalRefunded(), 0);
        (,,,,,, uint256 delivered) = escrow.requests(requestId);
        assertEq(delivered, AMOUNT);
    }

    function testAShortDeliveryRefundsTheShortfallToTheUsersReserve() public {
        _escrow(requestId, subAccount, AMOUNT);
        vm.prank(keeper);
        escrow.claim(requestId);

        uint256 shortfall = AMOUNT - 7e15;
        vm.prank(keeper);
        escrow.settle{value: shortfall}(requestId, 7e15);

        assertEq(vault.lastRefundSubAccount(), subAccount);
        assertEq(vault.lastRefundAmount(), shortfall);
        assertEq(vault.refunded(subAccount), shortfall);
    }

    function testTheKeeperCannotKeepTheShortfall() public {
        _escrow(requestId, subAccount, AMOUNT);
        vm.prank(keeper);
        escrow.claim(requestId);

        // The keeper reports a smaller delivery but does not return the
        // difference, so the shortfall cannot be written off.
        vm.prank(keeper);
        vm.expectRevert("Shortfall not returned");
        escrow.settle(requestId, 7e15);

        assertEq(vault.totalRefunded(), 0);
    }

    function testADeliveryLargerThanTheRequestIsRejected() public {
        _escrow(requestId, subAccount, AMOUNT);
        vm.prank(keeper);
        escrow.claim(requestId);

        vm.prank(keeper);
        vm.expectRevert("Delivered exceeds request");
        escrow.settle(requestId, AMOUNT + 1);
    }

    function testOnlyTheKeeperCanSettle() public {
        _escrow(requestId, subAccount, AMOUNT);
        vm.prank(keeper);
        escrow.claim(requestId);

        vm.prank(stranger);
        vm.expectRevert("Only keeper");
        escrow.settle(requestId, AMOUNT);
    }

    function testARequestCannotBeSettledTwice() public {
        _escrow(requestId, subAccount, AMOUNT);
        vm.prank(keeper);
        escrow.claim(requestId);

        vm.prank(keeper);
        escrow.settle(requestId, AMOUNT);

        vm.prank(keeper);
        vm.expectRevert("Request not claimed");
        escrow.settle(requestId, AMOUNT);
    }

    // ── refunding ──────────────────────────────────────────────────────────

    function testARefundReturnsTheWholeTopupToTheUsersReserve() public {
        _escrow(requestId, subAccount, AMOUNT);
        vm.prank(keeper);
        escrow.claim(requestId);

        vm.prank(keeper);
        escrow.refund{value: AMOUNT}(requestId);

        assertEq(vault.refunded(subAccount), AMOUNT);
        assertEq(keeper.balance, 10 ether);
        // The ETH went back to the vault with the credit.
        assertEq(vault.received(), AMOUNT);
        assertEq(address(escrow).balance, FEE);
    }

    function testAPendingRequestCanBeRefundedWithoutBeingClaimed() public {
        _escrow(requestId, subAccount, AMOUNT);

        // The top-up was never taken out of the escrow, so the keeper sends
        // nothing back.
        vm.prank(keeper);
        escrow.refund(requestId);

        assertEq(vault.refunded(subAccount), AMOUNT);
        // The ETH went to the vault with the credit, so the reserve it
        // credited is backed.
        assertEq(vault.received(), AMOUNT);
        assertEq(address(escrow).balance, FEE);
    }

    function testARefundWithTheWrongAmountIsRejected() public {
        _escrow(requestId, subAccount, AMOUNT);
        vm.prank(keeper);
        escrow.claim(requestId);

        vm.prank(keeper);
        vm.expectRevert("Refund amount mismatch");
        escrow.refund{value: AMOUNT - 1}(requestId);
    }

    function testASettledRequestCannotBeRefunded() public {
        _escrow(requestId, subAccount, AMOUNT);
        vm.prank(keeper);
        escrow.claim(requestId);
        vm.prank(keeper);
        escrow.settle(requestId, AMOUNT);

        vm.prank(keeper);
        vm.expectRevert("Request not refundable");
        escrow.refund{value: AMOUNT}(requestId);
    }

    // ── configuration ──────────────────────────────────────────────────────

    function testTheKeeperCanBeRotated() public {
        vm.prank(owner);
        escrow.setKeeper(stranger);
        assertEq(escrow.keeper(), stranger);

        _escrow(requestId, subAccount, AMOUNT);
        vm.prank(keeper);
        vm.expectRevert("Only keeper");
        escrow.claim(requestId);

        vm.prank(stranger);
        escrow.claim(requestId);
        assertEq(stranger.balance, 10 ether + AMOUNT);
    }

    function testOnlyTheOwnerCanRotateTheKeeper() public {
        vm.prank(stranger);
        vm.expectRevert();
        escrow.setKeeper(stranger);
    }

    function testTheFeeQuoteIsTheConfiguredReserve() public {
        assertEq(escrow.quoteFee(), FEE);

        vm.prank(owner);
        escrow.setBridgeFee(2e14);
        assertEq(escrow.quoteFee(), 2e14);
    }

    function testTheFeeReserveCannotBeTakenByTheKeeper() public {
        _escrow(requestId, subAccount, AMOUNT);
        vm.prank(keeper);
        escrow.claim(requestId);

        // The escrow still holds exactly the fee reserve.
        assertEq(address(escrow).balance, FEE);
        assertEq(keeper.balance, 10 ether + AMOUNT);
    }

    function testTheOwnerCanRecoverTheUnusedFeeReserve() public {
        _escrow(requestId, subAccount, AMOUNT);
        vm.prank(keeper);
        escrow.claim(requestId);
        vm.prank(keeper);
        escrow.settle(requestId, AMOUNT);

        vm.prank(owner);
        escrow.withdrawFees(payable(stranger), FEE);

        assertEq(stranger.balance, 10 ether + FEE);
        assertEq(address(escrow).balance, 0);
    }

    /// @dev The owner must not be able to take a top-up that has not been
    /// bridged yet, or the fee reserve of a request that has not settled:
    /// both belong to the request, not to the protocol.
    function testTheOwnerCannotWithdrawAPendingTopup() public {
        _escrow(requestId, subAccount, AMOUNT);

        vm.prank(owner);
        vm.expectRevert("Amount is reserved");
        escrow.withdrawFees(payable(stranger), AMOUNT);

        assertEq(stranger.balance, 10 ether);
        assertEq(address(escrow).balance, AMOUNT + FEE);
    }

    function testTheOwnerCannotWithdrawTheFeeReserveOfAnOpenRequest() public {
        _escrow(requestId, subAccount, AMOUNT);

        vm.prank(owner);
        vm.expectRevert("Amount is reserved");
        escrow.withdrawFees(payable(stranger), FEE);

        assertEq(address(escrow).balance, AMOUNT + FEE);
    }

    function testTheOwnerCannotWithdrawTheTopupOfAClaimedRequest() public {
        _escrow(requestId, subAccount, AMOUNT);
        vm.prank(keeper);
        escrow.claim(requestId);

        // The fee reserve is still earmarked for the bridge's cost until the
        // request settles.
        vm.prank(owner);
        vm.expectRevert("Amount is reserved");
        escrow.withdrawFees(payable(stranger), FEE);

        assertEq(address(escrow).balance, FEE);
    }

    function testTheFeeReserveBecomesRecoverableOnceTheRequestSettles() public {
        _escrow(requestId, subAccount, AMOUNT);
        vm.prank(keeper);
        escrow.claim(requestId);
        vm.prank(keeper);
        escrow.settle(requestId, AMOUNT);

        vm.prank(owner);
        escrow.withdrawFees(payable(stranger), FEE);

        assertEq(stranger.balance, 10 ether + FEE);
        assertEq(address(escrow).balance, 0);
        assertEq(escrow.totalOwed(), 0);
    }

    function testTheOwedAmountTracksTheOpenRequests() public {
        _escrow(requestId, subAccount, AMOUNT);
        assertEq(escrow.totalOwed(), AMOUNT + FEE);

        vm.prank(keeper);
        escrow.claim(requestId);
        assertEq(escrow.totalOwed(), FEE);

        vm.prank(keeper);
        escrow.settle(requestId, AMOUNT);
        assertEq(escrow.totalOwed(), 0);
    }

    function testTheDestinationSettlerIsFixedAtDeployment() public {
        assertEq(escrow.destinationSettler(), settler);
        assertEq(escrow.destinationChainId(), 1301);
    }

    function testTheOpenListReportsThePendingRequest() public {
        _escrow(requestId, subAccount, AMOUNT);

        bytes32[] memory ids = escrow.openRequests(0, 10);
        assertEq(ids.length, 1);
        assertEq(ids[0], requestId);

        vm.prank(keeper);
        escrow.claim(requestId);
        vm.prank(keeper);
        escrow.settle(requestId, AMOUNT);

        // A settled request is no longer open.
        bytes32[] memory afterSettle = escrow.openRequests(0, 10);
        assertEq(afterSettle.length, 0);
    }

    /// @dev The escrow has to satisfy the interface the vault calls, so the
    /// vault can point at it without any change.
    function testTheEscrowSatisfiesTheVaultsBridgeInterface() public {
        vm.startPrank(owner);
        TrestleMainVault realVault = new TrestleMainVault(IPayable(payable(vm.addr(9))), vm.addr(10), 1301);
        realVault.setTopupBridge(address(escrow));
        vm.stopPrank();
        assertEq(address(realVault.topupBridge()), address(escrow));
    }
}
