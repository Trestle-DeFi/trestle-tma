// SPDX-License-Identifier: MIT
pragma solidity ^0.8.37;

import {Test} from "forge-std/Test.sol";
import {TrestleMainVault} from "../src/TrestleMainVault.sol";
import {IPayable} from "@reactive/reactive-lib-omni/src/interfaces/IPayable.sol";

contract MockTopupBridge {
    bytes32 public requestId;
    address public destination;
    uint256 public amount;
    uint256 public valueReceived;
    uint256 public feeQuote;

    function setFeeQuote(uint256 fee) external {
        feeQuote = fee;
    }

    function quoteFee() external view returns (uint256) {
        return feeQuote;
    }

    function sendTopup(bytes32 requestId_, address destination_, uint256 amount_) external payable returns (bytes32) {
        requestId = requestId_;
        destination = destination_;
        amount = amount_;
        valueReceived = msg.value;
        return keccak256(abi.encode(requestId_, destination_, amount_));
    }
}

/// @notice Minimal mock of the Reactive callback proxy that accepts
/// depositTo calls for the callback-fee reserve.
contract MockCallbackProxy is IPayable {
    mapping(address => uint256) public reserves;
    mapping(address => uint256) public debts;

    receive() external payable {
        reserves[msg.sender] += msg.value;
    }

    // IPayable requires a payable fallback.
    fallback() external payable {}

    function depositTo(address contract_) external payable {
        reserves[contract_] += msg.value;
    }

    function debt(address contract_) external view override returns (uint256) {
        return debts[contract_];
    }
}

contract TrestleMainVaultTest is Test {
    TrestleMainVault public vault;
    MockTopupBridge public bridge;
    MockCallbackProxy public callbackProxy;
    address public owner = vm.addr(1);
    address public reactiveSender = vm.addr(3);
    address public unauthorized = vm.addr(4);
    address public destination = vm.addr(5);
    address public other = vm.addr(6);

    uint256 constant CALLBACK_FEE_RESERVE = 5_000_000_000_000_000; // 0.005 ETH

    function setUp() public {
        vm.startPrank(owner);
        bridge = new MockTopupBridge();
        callbackProxy = new MockCallbackProxy();
        vault = new TrestleMainVault(IPayable(payable(address(callbackProxy))), reactiveSender, 1301);
        vault.setTopupBridge(address(bridge));
        vm.stopPrank();

        // The user funds their own reserve. The owner contributes nothing.
        vm.deal(destination, 1e18);
        vm.prank(destination);
        vault.depositFor{value: 1e18}(destination);

        // The bridge hands the refunded ETH back to the vault.
        vm.deal(address(bridge), 10 ether);
    }

    function _release(bytes32 requestId, uint256 amount, uint256 timestamp, uint64 sequence) internal {
        vm.prank(address(callbackProxy));
        vault.releaseTopup(reactiveSender, requestId, destination, amount, timestamp, sequence);
    }

    function testDeploymentAuthenticatesProxyAndReactiveSender() public view {
        assertEq(vault.owner(), owner);
        assertEq(address(vault._SERVICE_PROVIDER()), address(callbackProxy));
        assertEq(vault._CALLBACK_SENDER(), reactiveSender);
    }

    function testAuthorizedCallbackBridgesTopup() public {
        uint64 sequence = 1;
        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, sequence));
        _release(requestId, 1e16, block.timestamp, sequence);

        (bool settled, bool expired, uint256 amount) = vault.getRequestStatus(requestId);
        assertTrue(settled);
        assertFalse(expired);
        assertEq(amount, 1e16);
        assertEq(bridge.requestId(), requestId);
        assertEq(bridge.destination(), destination);
        assertEq(bridge.amount(), 1e16);
        // The bridge receives fundingAmount (top-up + 1% buffer + fee quote).
        // The callback fee reserve is deposited separately at the proxy.
        assertEq(bridge.valueReceived(), 1.01e16);
        // The user's reserve funds the top-up, the 1% bridge buffer, AND the
        // callback-fee reserve deposited at the Reactive proxy.
        assertEq(vault.balances(destination), 1e18 - 1.01e16 - CALLBACK_FEE_RESERVE);
    }

    /// @dev The cross-chain network fee is paid out of the USER's reserve, so
    /// the protocol never funds a fee buffer of its own.
    function testNetworkFeeIsPaidFromTheUsersReserve() public {
        vm.prank(owner);
        bridge.setFeeQuote(1e14);

        uint64 sequence = 1;
        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, sequence));
        _release(requestId, 1e16, block.timestamp, sequence);

        // 1% bridge buffer + the quoted network fee.
        assertEq(bridge.valueReceived(), 1.01e16 + 1e14);
        // The user's reserve also pays the callback-fee reserve at the proxy.
        assertEq(vault.balances(destination), 1e18 - (1.01e16 + 1e14) - CALLBACK_FEE_RESERVE);
    }

    /// @dev A user's reserve is credited to them and to nobody else.
    function testDepositForCreditsTheNamedUser() public {
        vm.deal(other, 5e17);
        vm.prank(other);
        vault.depositFor{value: 5e17}(other);

        assertEq(vault.balances(other), 5e17);
        assertEq(vault.balances(destination), 1e18);
        assertEq(address(vault).balance, 1.5e18);
    }

    /// @dev A plain deposit credits the sender's own reserve.
    function testPlainDepositCreditsTheSender() public {
        vm.deal(other, 1e17);
        vm.prank(other);
        (bool ok,) = address(vault).call{value: 1e17}("");
        require(ok, "deposit failed");

        assertEq(vault.balances(other), 1e17);
    }

    /// @dev A user withdraws their own unspent reserve.
    function testUserCanWithdrawTheirOwnReserve() public {
        vm.prank(destination);
        vault.withdraw(1e17);

        assertEq(vault.balances(destination), 1e18 - 1e17);
        assertEq(destination.balance, 1e17);
    }

    /// @dev No user — including the contract owner — can withdraw another
    /// user's reserve.
    function testUserCannotWithdrawAnotherUsersReserve() public {
        vm.prank(other);
        vm.expectRevert("Insufficient balance");
        vault.withdraw(1e17);

        vm.prank(owner);
        vm.expectRevert("Insufficient balance");
        vault.withdraw(1e17);
    }

    /// @dev A release is funded only from the requesting user's reserve.
    function testReleaseIsFundedOnlyFromTheRequestingUser() public {
        // A second user with no reserve of their own.
        uint64 sequence = 1;
        bytes32 requestId = keccak256(abi.encode(uint256(1301), other, sequence));
        vm.prank(address(callbackProxy));
        vm.expectRevert("Insufficient user balance");
        vault.releaseTopup(reactiveSender, requestId, other, 1e16, block.timestamp, sequence);

        // The funded user's reserve is untouched by the failed request.
        assertEq(vault.balances(destination), 1e18);
    }

    /// @dev One user's release does not consume another user's reserve.
    function testTwoUsersReleaseIndependently() public {
        vm.deal(other, 1e18);
        vm.prank(other);
        vault.depositFor{value: 1e18}(other);

        uint64 sequence = 1;
        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, sequence));
        _release(requestId, 1e16, block.timestamp, sequence);

        assertEq(vault.balances(destination), 1e18 - 1.01e16 - CALLBACK_FEE_RESERVE);
        assertEq(vault.balances(other), 1e18);
    }

    function testRejectsCallerOtherThanCallbackProxy() public {
        uint64 sequence = 1;
        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, sequence));
        vm.prank(unauthorized);
        vm.expectRevert();
        vault.releaseTopup(reactiveSender, requestId, destination, 1e16, block.timestamp, sequence);
    }

    function testRejectsDifferentReactiveSender() public {
        uint64 sequence = 1;
        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, sequence));
        vm.prank(address(callbackProxy));
        vm.expectRevert();
        vault.releaseTopup(unauthorized, requestId, destination, 1e16, block.timestamp, sequence);
    }

    function testRejectsDuplicateCallback() public {
        uint64 sequence = 1;
        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, sequence));
        _release(requestId, 1e16, block.timestamp, sequence);
        vm.prank(address(callbackProxy));
        vm.expectRevert("Request settled");
        vault.releaseTopup(reactiveSender, requestId, destination, 1e16, block.timestamp, sequence);
    }

    function testRejectsExpiredCallback() public {
        uint64 sequence = 1;
        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, sequence));
        vm.warp(3602);
        vm.prank(address(callbackProxy));
        vm.expectRevert("Request expired");
        vault.releaseTopup(reactiveSender, requestId, destination, 1e16, 1, sequence);
    }

    function testRejectsTopupBelowMinimum() public {
        uint64 sequence = 1;
        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, sequence));
        vm.prank(address(callbackProxy));
        vm.expectRevert("Amount too small");
        vault.releaseTopup(reactiveSender, requestId, destination, 1e14, block.timestamp, sequence);
    }

    function testRejectsNonCanonicalRequestId() public {
        uint64 sequence = 1;
        bytes32 requestId = keccak256("non-canonical");
        vm.prank(address(callbackProxy));
        vm.expectRevert("Invalid request ID");
        vault.releaseTopup(reactiveSender, requestId, destination, 1e16, block.timestamp, sequence);
    }

    /// @dev A recorded request is only a HINT: the amount the guard sends
    /// with the callback is authoritative. A pinned amount used to make the
    /// callback revert with "Amount mismatch", which destroyed the user's
    /// top-up for that cycle even though the guard had already consumed the
    /// event and the daily allowance.
    function testTheCallbackAmountWinsOverARecordedHint() public {
        uint64 sequence = 1;
        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, sequence));
        vm.prank(owner);
        vault.requestTopUp(destination, sequence, 1e16);

        _release(requestId, 2e16, block.timestamp, sequence);

        (bool settled, bool expired, uint256 amount) = vault.getRequestStatus(requestId);
        assertTrue(settled);
        assertFalse(expired);
        assertEq(amount, 2e16);
        assertEq(bridge.amount(), 2e16);
    }

    /// @dev The bridge may only be configured once: a re-pointable bridge
    /// would let the owner route every user's reserve to a contract they
    /// control.
    function testTheBridgeCanOnlyBeConfiguredOnce() public {
        vm.prank(owner);
        vm.expectRevert("Bridge already configured");
        vault.setTopupBridge(address(other));
    }

    function testRejectsInsufficientVaultBalance() public {
        uint64 sequence = 1;
        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, sequence));
        vm.deal(address(vault), 1e15);
        vm.prank(address(callbackProxy));
        vm.expectRevert("Insufficient vault balance");
        vault.releaseTopup(reactiveSender, requestId, destination, 1e16, block.timestamp, sequence);
    }

    /// @dev The daily allowance is consumed when the top-up is actually
    /// released, which is the only point at which the user's reserve moves.
    function testEnforcesPerSubAccountDailyLimit() public {
        vm.prank(owner);
        vault.setSubAccountDailyLimit(destination, 1);

        uint64 sequence = 1;
        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, sequence));
        _release(requestId, 1e16, block.timestamp, sequence);

        uint64 nextSequence = 2;
        bytes32 nextRequestId = keccak256(abi.encode(uint256(1301), destination, nextSequence));
        vm.prank(address(callbackProxy));
        vm.expectRevert("Daily request limit exceeded");
        vault.releaseTopup(reactiveSender, nextRequestId, destination, 1e16, block.timestamp, nextSequence);

        (uint64 count, uint256 day) = vault.getDailyRequestCount(destination);
        assertEq(count, 1);
        assertEq(day, block.timestamp / 86400);
    }

    /// @dev Recording a request must not burn the user's daily allowance:
    /// a request that is never released never spends the reserve.
    function testRecordingARequestDoesNotConsumeTheDailyAllowance() public {
        vm.prank(owner);
        vault.setSubAccountDailyLimit(destination, 1);

        vm.prank(owner);
        vault.requestTopUp(destination, 1, 1e16);

        (uint64 count,) = vault.getDailyRequestCount(destination);
        assertEq(count, 0);
    }

    function testDailyLimitResetsNextDay() public {
        vm.prank(owner);
        vault.setSubAccountDailyLimit(destination, 1);

        uint64 sequence = 1;
        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, sequence));
        _release(requestId, 1e16, block.timestamp, sequence);

        vm.warp(block.timestamp + 86400);

        uint64 nextSequence = 2;
        bytes32 nextRequestId = keccak256(abi.encode(uint256(1301), destination, nextSequence));
        _release(nextRequestId, 1e16, block.timestamp, nextSequence);

        (uint64 count,) = vault.getDailyRequestCount(destination);
        assertEq(count, 1);
    }

    function testOwnerCanChangeDefaultDailyLimit() public {
        vm.prank(owner);
        vault.setDefaultMaxDailyRequests(2);
        assertEq(vault.getEffectiveDailyLimit(destination), 2);

        // The protocol's per-user setting is a cap: it can only tighten.
        vm.prank(owner);
        vault.setSubAccountDailyLimit(destination, 1);
        assertEq(vault.getEffectiveDailyLimit(destination), 1);

        // A cap above the user's own limit never raises it.
        vm.prank(owner);
        vault.setSubAccountDailyLimit(destination, 5);
        assertEq(vault.getEffectiveDailyLimit(destination), 2);
    }

    /// @dev A user sets their own daily request cap — no owner involved.
    function testUserCanSetTheirOwnDailyRequestLimit() public {
        vm.prank(destination);
        vault.setMyDailyRequestLimit(25);

        assertEq(vault.userDailyRequestLimit(destination), 25);
        assertEq(vault.getEffectiveDailyLimit(destination), 25);
    }

    /// @dev The user's own cap cannot exceed the protocol ceiling.
    function testUserDailyLimitIsCappedByTheProtocolCeiling() public {
        vm.prank(owner);
        vault.setMaxDailyRequestsLimit(20);

        vm.prank(destination);
        vm.expectRevert("Invalid daily request limit");
        vault.setMyDailyRequestLimit(21);

        vm.prank(destination);
        vault.setMyDailyRequestLimit(20);
        assertEq(vault.getEffectiveDailyLimit(destination), 20);
    }

    /// @dev The protocol can always tighten a user's cap, never loosen it.
    function testProtocolCapOnlyTightensTheEffectiveLimit() public {
        vm.prank(destination);
        vault.setMyDailyRequestLimit(50);
        assertEq(vault.getEffectiveDailyLimit(destination), 50);

        vm.prank(owner);
        vault.setSubAccountDailyLimit(destination, 5);
        assertEq(vault.getEffectiveDailyLimit(destination), 5);
    }

    /// @dev A user may request a top-up for their own sub-account without
    /// any protocol owner transaction.
    function testUserCanRequestTheirOwnTopUp() public {
        vm.prank(destination);
        vault.requestTopUp(destination, 1, 1e16);

        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, uint64(1)));
        (bool settled, bool expired, uint256 amount) = vault.getRequestStatus(requestId);
        assertFalse(settled);
        assertFalse(expired);
        assertEq(amount, 1e16);
    }

    /// @dev A user may not request a top-up for somebody else.
    function testUserCannotRequestTopUpForAnotherUser() public {
        vm.prank(other);
        vm.expectRevert("Not authorized");
        vault.requestTopUp(destination, 1, 1e16);
    }

    /// @dev A user may expire their own stale request.
    function testUserCanExpireTheirOwnRequest() public {
        vm.prank(destination);
        vault.requestTopUp(destination, 1, 1e16);

        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, uint64(1)));
        vm.prank(destination);
        vault.expireRequest(requestId);

        (bool settled, bool expired,) = vault.getRequestStatus(requestId);
        assertFalse(settled);
        assertTrue(expired);
    }

    /// @dev But not somebody else's request.
    function testUserCannotExpireAnotherUsersRequest() public {
        vm.prank(destination);
        vault.requestTopUp(destination, 1, 1e16);

        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, uint64(1)));
        vm.prank(other);
        vm.expectRevert("Not authorized");
        vault.expireRequest(requestId);
    }

    /// @dev The owner may NOT expire a fresh request. The guard has already
    /// consumed the event and the daily allowance by the time the request
    /// exists, so expiring it destroys the user's top-up for that cycle.
    function testOwnerCannotExpireAFreshRequest() public {
        vm.prank(destination);
        vault.requestTopUp(destination, 1, 1e16);

        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, uint64(1)));
        vm.prank(owner);
        vm.expectRevert("Request not expired yet");
        vault.expireRequest(requestId);

        (bool settled, bool expired,) = vault.getRequestStatus(requestId);
        assertFalse(settled);
        assertFalse(expired);
    }

    /// @dev A request that is already past its expiry window may be expired
    /// by the owner.
    function testOwnerCanExpireAStaleRequest() public {
        vm.prank(destination);
        vault.requestTopUp(destination, 1, 1e16);

        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, uint64(1)));
        vm.warp(block.timestamp + 3601);
        vm.prank(owner);
        vault.expireRequest(requestId);

        (bool settled, bool expired,) = vault.getRequestStatus(requestId);
        assertFalse(settled);
        assertTrue(expired);
    }

    /// @dev An expired request can never be settled, whatever it says.
    function testAnExpiredRequestCannotBeSettled() public {
        vm.prank(destination);
        vault.requestTopUp(destination, 1, 1e16);

        bytes32 requestId = keccak256(abi.encode(uint256(1301), destination, uint64(1)));
        vm.prank(destination);
        vault.expireRequest(requestId);

        vm.prank(address(callbackProxy));
        vm.expectRevert("Request expired");
        vault.releaseTopup(reactiveSender, requestId, destination, 1e16, block.timestamp, 1);
    }

    // ── the refund channel ─────────────────────────────────────────────────

    /// @dev A bridge that settles off-chain reports the shortfall here, so
    /// the user is made whole for every wei the bridge did not deliver.
    function testTheBridgeCanCreditARefundToTheUsersReserve() public {
        uint256 before = vault.balances(destination);

        vm.prank(address(bridge));
        vault.creditTopupRefund{value: 3e15}(destination, 3e15);

        assertEq(vault.balances(destination), before + 3e15);
        // The ETH comes back with the credit, so the reserve it credits is
        // backed by the vault's own balance.
        assertEq(address(vault).balance, vault.balances(destination));
    }

    function testOnlyTheBridgeCanCreditARefund() public {
        vm.deal(owner, 1 ether);
        vm.deal(destination, 1 ether);

        vm.prank(destination);
        vm.expectRevert("Only bridge");
        vault.creditTopupRefund{value: 3e15}(destination, 3e15);

        vm.prank(owner);
        vm.expectRevert("Only bridge");
        vault.creditTopupRefund{value: 3e15}(destination, 3e15);
    }

    /// @dev A reserve that is credited without the ETH would make the vault
    /// promise more than it holds, and the next withdrawal would eat into
    /// another user's reserve.
    function testARefundWithoutItsEthIsRejected() public {
        vm.prank(address(bridge));
        vm.expectRevert("Value mismatch");
        vault.creditTopupRefund(destination, 3e15);

        vm.prank(address(bridge));
        vm.expectRevert("Value mismatch");
        vault.creditTopupRefund{value: 1e15}(destination, 3e15);
    }

    function testAnInvalidRefundIsRejected() public {
        vm.prank(address(bridge));
        vm.expectRevert("Invalid sub-account");
        vault.creditTopupRefund{value: 3e15}(address(0), 3e15);

        vm.prank(address(bridge));
        vm.expectRevert("Amount must be positive");
        vault.creditTopupRefund{value: 0}(destination, 0);
    }

    /// @dev A vault with no bridge configured must not accept a refund from
    /// anyone at all.
    function testAVaultWithoutABridgeAcceptsNoRefund() public {
        TrestleMainVault bare = new TrestleMainVault(IPayable(callbackProxy), reactiveSender, 1301);
        vm.prank(address(bridge));
        vm.expectRevert("Only bridge");
        bare.creditTopupRefund{value: 3e15}(destination, 3e15);
    }

    // ── migration from a previous vault ────────────────────────────────────

    /// @dev A previous vault pays a user's reserve to the user's own
    /// address, so the migration is two user transactions: withdraw, then
    /// migrate in. This is the second half.
    function testAUserCanMigrateTheirReserveIn() public {
        TrestleMainVault oldVault = new TrestleMainVault(IPayable(callbackProxy), reactiveSender, 1301);
        vm.deal(destination, 3e15);

        // Before the source is registered, there is no migration.
        vm.prank(destination);
        vm.expectRevert("Unknown source vault");
        vault.migrateReserve{value: 3e15}(address(oldVault), 3e15);

        vm.prank(owner);
        vault.registerMigrationSource(address(oldVault));

        vm.prank(destination);
        vault.migrateReserve{value: 3e15}(address(oldVault), 3e15);

        assertEq(vault.balances(destination), 1e18 + 3e15);
        assertEq(vault.totalMigrated(), 3e15);
        assertEq(vault.migratedFrom(address(oldVault)), 3e15);
        // The reserve is backed by the vault's own ETH.
        assertEq(address(vault).balance, vault.balances(destination));
    }

    function testAMigrationWithoutItsEthIsRejected() public {
        TrestleMainVault oldVault = new TrestleMainVault(IPayable(callbackProxy), reactiveSender, 1301);
        vm.prank(owner);
        vault.registerMigrationSource(address(oldVault));

        vm.deal(destination, 3e15);

        vm.prank(destination);
        vm.expectRevert("Value mismatch");
        vault.migrateReserve(address(oldVault), 3e15);

        vm.prank(destination);
        vm.expectRevert("Value mismatch");
        vault.migrateReserve{value: 1e15}(address(oldVault), 3e15);
    }

    function testAnEmptyMigrationIsRejected() public {
        TrestleMainVault oldVault = new TrestleMainVault(IPayable(callbackProxy), reactiveSender, 1301);
        vm.prank(owner);
        vault.registerMigrationSource(address(oldVault));

        vm.prank(destination);
        vm.expectRevert("Amount must be positive");
        vault.migrateReserve{value: 0}(address(oldVault), 0);
    }

    /// @dev Only the owner may register a source, so a user cannot claim a
    /// provenance that never happened.
    function testOnlyTheOwnerCanRegisterAMigrationSource() public {
        TrestleMainVault oldVault = new TrestleMainVault(IPayable(callbackProxy), reactiveSender, 1301);

        vm.prank(destination);
        vm.expectRevert();
        vault.registerMigrationSource(address(oldVault));

        vm.prank(owner);
        vault.registerMigrationSource(address(oldVault));
        assertTrue(vault.migrationSources(address(oldVault)));

        vm.prank(owner);
        vm.expectRevert("Already registered");
        vault.registerMigrationSource(address(oldVault));

        vm.prank(owner);
        vm.expectRevert("Source required");
        vault.registerMigrationSource(address(0));
    }

    /// @dev A vault is never a migration source for itself: that would be a
    /// reserve that never left anywhere.
    function testAVaultCannotBeAMigrationSourceForItself() public {
        TrestleMainVault oldVault = new TrestleMainVault(IPayable(callbackProxy), reactiveSender, 1301);

        vm.prank(owner);
        vm.expectRevert("Cannot migrate from itself");
        vault.registerMigrationSource(address(vault));

        vm.prank(owner);
        vault.registerMigrationSource(address(oldVault));

        vm.deal(destination, 3e15);
        vm.prank(destination);
        vm.expectRevert("Cannot migrate from itself");
        vault.migrateReserve{value: 3e15}(address(vault), 3e15);
    }

    /// @dev The whole migration, end to end: the user withdraws from the old
    /// vault and the money lands in their reserve on the new one.
    function testTheWholeMigrationMovesTheUsersOwnFunds() public {
        TrestleMainVault oldVault = new TrestleMainVault(IPayable(callbackProxy), reactiveSender, 1301);
        vm.prank(owner);
        vault.registerMigrationSource(address(oldVault));

        // The user funds the old vault themselves.
        vm.deal(destination, 2e18);
        vm.prank(destination);
        oldVault.depositFor{value: 5e16}(destination);
        assertEq(oldVault.balances(destination), 5e16);

        // First transaction: the old vault pays the user's own address.
        vm.prank(destination);
        oldVault.withdraw(5e16);
        assertEq(oldVault.balances(destination), 0);
        assertEq(destination.balance, 2e18 - 5e16 + 5e16);

        // Second transaction: the user sends it to the new vault.
        vm.prank(destination);
        vault.migrateReserve{value: 5e16}(address(oldVault), 5e16);

        assertEq(vault.balances(destination), 1e18 + 5e16);
        assertEq(oldVault.balances(destination), 0);
        assertEq(vault.totalMigrated(), 5e16);
    }

    /// @dev One user's reserve can never be migrated into another's.
    function testAMigrationCreditsTheCallerOnly() public {
        TrestleMainVault oldVault = new TrestleMainVault(IPayable(callbackProxy), reactiveSender, 1301);
        vm.prank(owner);
        vault.registerMigrationSource(address(oldVault));

        vm.deal(other, 1 ether);
        vm.prank(other);
        vault.migrateReserve{value: 3e15}(address(oldVault), 3e15);

        assertEq(vault.balances(other), 3e15);
        assertEq(vault.balances(destination), 1e18);
    }
}
