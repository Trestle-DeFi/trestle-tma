// SPDX-License-Identifier: MIT
pragma solidity ^0.8.37;

import "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {IReactive} from "@reactive/reactive-lib-omni/src/interfaces/IReactive.sol";
import {IPayable} from "@reactive/reactive-lib-omni/src/interfaces/IPayable.sol";
import {TrestleSubAccount} from "../src/TrestleSubAccount.sol";
import {TrestleMainVault} from "../src/TrestleMainVault.sol";
import {TrestleReactiveGuard} from "../src/TrestleReactiveGuard.sol";
import {TrestleSuperBridgeEscrow} from "../src/TrestleSuperBridgeEscrow.sol";
import {TrestleSuperBridgeSettler} from "../src/TrestleSuperBridgeSettler.sol";
import {MockReactiveSystem} from "./mocks/SetForgetMocks.sol";

/// @notice Minimal mock of the Reactive callback proxy that accepts
/// depositTo calls for the callback-fee reserve.
interface ICallbackProxy {
    function depositTo(address contract_) external payable;
    function debt(address contract_) external view returns (uint256);
}

/// @notice Mock callback proxy that tracks reserves and debts.
contract MockCallbackProxy is IPayable, ICallbackProxy {
    mapping(address => uint256) public reserves;
    mapping(address => uint256) public debts;

    receive() external payable {
        reserves[msg.sender] += msg.value;
    }

    // IPayable requires a payable fallback.
    fallback() external payable {}

    function depositTo(address contract_) external payable override(ICallbackProxy) {
        reserves[contract_] += msg.value;
    }

    function debt(address contract_) external view override(IPayable, ICallbackProxy) returns (uint256) {
        return debts[contract_];
    }
}

/// @title Set & Forget over Superbridge — the whole auto-topup, end to end
/// @notice Drives the complete flow with native ETH instead of the CCIP
/// USDC round trip, and proves that:
///   - the vault needs no change: the escrow satisfies the same bridge
///     interface the CCIP bridge did,
///   - the user is credited native ETH on Unichain,
///   - a bridge that does not deliver in full is refunded to the user's own
///     reserve rather than lost,
///   - a bridge that never starts is refunded in full,
///   - one user's shortfall never lands in the other user's reserve.
contract TrestleSuperBridgeEndToEndTest is Test {
    address constant SYSTEM_ADDRESS = 0x8888888888888888888888888888888888888888;
    uint256 constant ORIGIN_CHAIN_ID = 1301;
    uint256 constant LOW_BALANCE_TOPIC = uint256(keccak256("LowBalanceDetected(address,uint256,uint256,uint64)"));
    uint256 constant BRIDGE_FEE = 1e14; // 0.0001 ETH reserved for the bridge
    uint256 constant CALLBACK_FEE_RESERVE = 5_000_000_000_000_000; // 0.005 ETH

    // Unichain Sepolia
    TrestleSubAccount public registry;
    TrestleSuperBridgeSettler public settler;
    // Base Sepolia
    TrestleMainVault public vault;
    TrestleSuperBridgeEscrow public escrow;
    // Lasna
    TrestleReactiveGuard public guard;

    MockReactiveSystem public system;

    address public protocolOwner = vm.addr(1);
    ICallbackProxy public callbackProxy;
    address public keeper = vm.addr(3);
    address public userA = vm.addr(10);
    address public userB = vm.addr(11);
    address public recipient = vm.addr(12);

    function setUp() public {
        vm.deal(protocolOwner, 10 ether);
        vm.deal(keeper, 10 ether);
        vm.deal(userA, 10 ether);
        vm.deal(userB, 10 ether);

        // The Reactive Network system contract lives at a fixed address.
        // `vm.etch` copies code but not storage, so the mock is read back
        // from the etched address, which is the one the guard talks to.
        MockReactiveSystem systemImpl = new MockReactiveSystem();
        vm.etch(SYSTEM_ADDRESS, address(systemImpl).code);
        system = MockReactiveSystem(SYSTEM_ADDRESS);

        // Deploy a mock callback proxy that accepts depositTo calls.
        callbackProxy = new MockCallbackProxy();

        vm.startPrank(protocolOwner);
        registry = new TrestleSubAccount();
        // The guard is deployed before the vault because the vault pins it as
        // the only reactive sender it accepts callbacks from.
        guard = new TrestleReactiveGuard(ORIGIN_CHAIN_ID, address(registry), LOW_BALANCE_TOPIC);
        vault = new TrestleMainVault(IPayable(payable(address(callbackProxy))), address(guard), ORIGIN_CHAIN_ID);
        settler = new TrestleSuperBridgeSettler(address(registry), 84532, keeper);
        escrow = new TrestleSuperBridgeEscrow(address(vault), address(settler), 1301, keeper);

        // Protocol wiring only. No capital moves here.
        vault.setTopupBridge(address(escrow));
        escrow.setBridgeFee(BRIDGE_FEE);
        registry.setBridgeCreditor(address(settler));
        settler.setSourceEscrow(address(escrow));
        guard.setCallbackRecipient(address(vault));
        vm.stopPrank();
    }

    /// @dev The complete, self-service onboarding journey for one user.
    function _onboard(
        address user,
        uint256 threshold,
        uint256 target,
        uint64 cooldown,
        uint64 maxDaily,
        uint256 seed,
        uint256 reserve
    ) internal {
        vm.prank(user);
        registry.createSubAccount(address(vault), threshold, target, cooldown, maxDaily);

        vm.prank(user);
        registry.depositTopUp{value: seed}();

        vm.prank(user);
        vault.depositFor{value: reserve}(user);

        vm.prank(user);
        vault.setMyDailyRequestLimit(10);

        vm.prank(user);
        guard.registerSubAccount(user);
        vm.prank(user);
        guard.setupSubscription(user, 10, 300);
    }

    /// @dev Spends below the user's threshold and returns the
    /// LowBalanceDetected log exactly as the reactive guard would receive it.
    function _spendBelowThreshold(address user, uint256 spend, uint256 logIndex)
        internal
        returns (IReactive.LogRecord memory)
    {
        vm.recordLogs();
        vm.prank(user);
        registry.spend(user, recipient, spend, address(0));

        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].topics[0] == bytes32(LOW_BALANCE_TOPIC)) {
                return IReactive.LogRecord({
                    chainId: ORIGIN_CHAIN_ID,
                    contractAddress: address(registry),
                    topic0: uint256(logs[i].topics[0]),
                    topic1: uint256(logs[i].topics[1]),
                    topic2: 0,
                    topic3: 0,
                    data: logs[i].data,
                    blockNumber: block.number,
                    opCode: 0,
                    blockHash: uint256(keccak256(abi.encode("block", block.number))),
                    txHash: uint256(keccak256(abi.encode("tx", user, logIndex))),
                    logIndex: logIndex
                });
            }
        }
        revert("LowBalanceDetected not emitted");
    }

    /// @dev Plays the Reactive Network: the guard reacts and asks for a
    /// callback on Base Sepolia.
    function _guardReacts(IReactive.LogRecord memory record) internal {
        vm.prank(SYSTEM_ADDRESS);
        guard.react(record);
    }

    /// @dev Plays the cross-chain callback: the vault releases the top-up
    /// from the requesting user's reserve and the escrow takes the ETH.
    function _deliverCallback() internal returns (bytes32 requestId, address user, uint256 topUp) {
        bytes memory payload = system.requestedPayload();
        bytes memory arguments = new bytes(payload.length - 4);
        for (uint256 i = 0; i < arguments.length; i++) {
            arguments[i] = payload[i + 4];
        }
        (address injected, bytes32 requestId_, address user_, uint256 amount_, uint256 timestamp, uint64 sequence) =
            abi.decode(arguments, (address, bytes32, address, uint256, uint256, uint64));
        require(injected == address(0), "unexpected injected sender");

        vm.prank(address(callbackProxy));
        vault.releaseTopup(address(guard), requestId_, user_, amount_, timestamp, sequence);
        return (requestId_, user_, amount_);
    }

    /// @dev The keeper claims the escrowed ETH and registers the user on the
    /// settler, before any ETH moves.
    function _keeperStartsTheBridge(bytes32 requestId, address user, uint256 topUp) internal {
        vm.prank(keeper);
        escrow.claim(requestId);

        vm.prank(keeper);
        settler.register(requestId, user, topUp);
    }

    /// @dev Plays Superbridge: plain ETH arrives at the settler with no
    /// calldata, and the keeper reports what was delivered.
    function _keeperSettles(bytes32 requestId, uint256 delivered) internal {
        vm.prank(keeper);
        settler.deliver(requestId, delivered);

        uint256 shortfall = _requestAmount(requestId) > delivered ? _requestAmount(requestId) - delivered : 0;
        vm.prank(keeper);
        escrow.settle{value: shortfall}(requestId, delivered);
    }

    function _requestAmount(bytes32 requestId) internal view returns (uint256 amount_) {
        (, amount_,,,,,) = escrow.requests(requestId);
    }

    function _requestFeeReserved(bytes32 requestId) internal view returns (uint256 feeReserved) {
        (,, feeReserved,,,,) = escrow.requests(requestId);
    }

    // ── the happy path ─────────────────────────────────────────────────────

    function testTheUserIsCreditedNativeEthOnTheDestinationChain() public {
        _onboard(userA, 5e15, 1e16, 300, 10, 6e15, 1e18);

        IReactive.LogRecord memory record = _spendBelowThreshold(userA, 2e15, 1);
        _guardReacts(record);

        uint256 reserveBefore = vault.balances(userA);
        (bytes32 requestId, address user, uint256 topUp) = _deliverCallback();

        // The vault debited the top-up plus the 1% buffer, the bridge fee,
        // and the callback-fee reserve.
        uint256 funding = topUp * 10100 / 10000 + BRIDGE_FEE + CALLBACK_FEE_RESERVE;
        assertEq(reserveBefore - vault.balances(userA), funding);

        // The escrow holds the ETH for the bridge (funding - callback reserve).
        assertEq(address(escrow).balance, funding - CALLBACK_FEE_RESERVE);
        assertEq(_requestFeeReserved(requestId), funding - topUp - CALLBACK_FEE_RESERVE);

        _keeperStartsTheBridge(requestId, user, topUp);
        assertEq(keeper.balance, 10 ether + topUp);
        assertEq(address(escrow).balance, funding - topUp - CALLBACK_FEE_RESERVE);

        // Superbridge delivers the ETH to the settler.
        vm.deal(keeper, keeper.balance + topUp);
        vm.prank(keeper);
        (bool ok,) = payable(address(settler)).call{value: topUp}("");
        require(ok, "bridge delivery failed");

        _keeperSettles(requestId, topUp);

        // The user is credited on Unichain with the top-up amount.
        assertEq(registry.virtualBalances(userA), 6e15 - 2e15 + topUp);
        // And their reserve was not touched again: nothing was short.
        assertEq(vault.balances(userA), reserveBefore - funding);
    }

    function testTheDestinationUserIsTheOneTheGuardNamed() public {
        _onboard(userA, 5e15, 1e16, 300, 10, 6e15, 1e18);
        _onboard(userB, 2e15, 8e15, 600, 20, 5e15, 5e17);

        // User B spends 0.004 ETH: 0.005 -> 0.001, below its 0.002 threshold.
        IReactive.LogRecord memory record = _spendBelowThreshold(userB, 4e15, 2);
        _guardReacts(record);
        (bytes32 requestId, address user, uint256 topUp) = _deliverCallback();

        assertEq(user, userB);
        _keeperStartsTheBridge(requestId, user, topUp);
        vm.deal(keeper, keeper.balance + topUp);
        vm.prank(keeper);
        (bool ok,) = payable(address(settler)).call{value: topUp}("");
        require(ok, "bridge delivery failed");
        _keeperSettles(requestId, topUp);

        assertEq(registry.virtualBalances(userB), 5e15 - 4e15 + topUp);
        // User A was onboarded too, but only user B's top-up ran, so user A's
        // own operational balance is untouched.
        assertEq(registry.virtualBalances(userA), 6e15);
    }

    // ── a bridge that does not deliver in full ─────────────────────────────

    function testAShortDeliveryIsRefundedToTheUsersOwnReserve() public {
        _onboard(userA, 5e15, 1e16, 300, 10, 6e15, 1e18);

        IReactive.LogRecord memory record = _spendBelowThreshold(userA, 2e15, 3);
        _guardReacts(record);

        uint256 reserveBefore = vault.balances(userA);
        (bytes32 requestId, address user, uint256 topUp) = _deliverCallback();

        uint256 funding = topUp * 10100 / 10000 + BRIDGE_FEE + CALLBACK_FEE_RESERVE;

        _keeperStartsTheBridge(requestId, user, topUp);

        // The bridge only delivers three quarters of the top-up.
        uint256 delivered = topUp * 3 / 4;
        vm.deal(keeper, keeper.balance + delivered);
        vm.prank(keeper);
        (bool ok,) = payable(address(settler)).call{value: delivered}("");
        require(ok, "bridge delivery failed");

        _keeperSettles(requestId, delivered);

        // The user got what arrived, and the rest went back to their reserve.
        assertEq(registry.virtualBalances(userA), 6e15 - 2e15 + delivered);
        assertEq(vault.balances(userA), reserveBefore - funding + (topUp - delivered));
        // So the user is out only the buffer and the bridge fee.
        assertEq(reserveBefore - vault.balances(userA), funding - (topUp - delivered));
    }

    function testTheKeeperCannotKeepTheShortfall() public {
        _onboard(userA, 5e15, 1e16, 300, 10, 6e15, 1e18);

        IReactive.LogRecord memory record = _spendBelowThreshold(userA, 2e15, 4);
        _guardReacts(record);

        uint256 reserveBefore = vault.balances(userA);
        (bytes32 requestId, address user, uint256 topUp) = _deliverCallback();
        _keeperStartsTheBridge(requestId, user, topUp);

        uint256 delivered = topUp * 3 / 4;
        vm.deal(keeper, keeper.balance + delivered);
        vm.prank(keeper);
        (bool ok,) = payable(address(settler)).call{value: delivered}("");
        require(ok, "bridge delivery failed");

        // The keeper reports the short delivery but does not return the
        // difference, so the shortfall cannot be written off.
        vm.prank(keeper);
        vm.expectRevert("Shortfall not returned");
        escrow.settle(requestId, delivered);

        assertEq(vault.balances(userA), reserveBefore - (topUp * 10100 / 10000 + BRIDGE_FEE + CALLBACK_FEE_RESERVE));
    }

    // ── a bridge that never starts ─────────────────────────────────────────

    function testABridgeThatNeverStartsIsRefundedInFull() public {
        _onboard(userA, 5e15, 1e16, 300, 10, 6e15, 1e18);

        IReactive.LogRecord memory record = _spendBelowThreshold(userA, 2e15, 5);
        _guardReacts(record);

        uint256 reserveBefore = vault.balances(userA);
        (bytes32 requestId,, uint256 topUp) = _deliverCallback();

        uint256 funding = topUp * 10100 / 10000 + BRIDGE_FEE + CALLBACK_FEE_RESERVE;

        // The keeper claims the ETH and then finds the bridge unavailable.
        vm.prank(keeper);
        escrow.claim(requestId);
        vm.prank(keeper);
        escrow.refund{value: topUp}(requestId);

        // The top-up is back in the user's reserve; only the bridge fee was
        // spent.
        assertEq(vault.balances(userA), reserveBefore - funding + topUp);
        assertEq(registry.virtualBalances(userA), 6e15 - 2e15);
    }

    // ── isolation ──────────────────────────────────────────────────────────

    function testOneUsersShortfallNeverLandsInTheOtherUsersReserve() public {
        _onboard(userA, 5e15, 1e16, 300, 10, 6e15, 1e18);
        _onboard(userB, 2e15, 8e15, 600, 20, 5e15, 5e17);

        IReactive.LogRecord memory recordA = _spendBelowThreshold(userA, 2e15, 6);
        _guardReacts(recordA);
        (bytes32 requestIdA, address userA_, uint256 topUpA) = _deliverCallback();

        IReactive.LogRecord memory recordB = _spendBelowThreshold(userB, 4e15, 7);
        _guardReacts(recordB);
        (bytes32 requestIdB, address userB_, uint256 topUpB) = _deliverCallback();

        uint256 reserveBBefore = vault.balances(userB);

        _keeperStartsTheBridge(requestIdA, userA_, topUpA);
        uint256 deliveredA = topUpA / 2;
        vm.deal(keeper, keeper.balance + deliveredA);
        vm.prank(keeper);
        (bool ok,) = payable(address(settler)).call{value: deliveredA}("");
        require(ok, "bridge delivery failed");
        _keeperSettles(requestIdA, deliveredA);

        // User A's shortfall went back to user A's reserve.
        assertTrue(vault.balances(userA) > 0);
        // User B's reserve was never touched.
        assertEq(vault.balances(userB), reserveBBefore);
        assertEq(registry.virtualBalances(userB), 1e15);

        // And user B's own top-up still works afterwards.
        _keeperStartsTheBridge(requestIdB, userB_, topUpB);
        vm.deal(keeper, keeper.balance + topUpB);
        vm.prank(keeper);
        (bool ok2,) = payable(address(settler)).call{value: topUpB}("");
        require(ok2, "bridge delivery failed");
        _keeperSettles(requestIdB, topUpB);

        assertEq(registry.virtualBalances(userB), 5e15 - 4e15 + topUpB);
    }

    // ── the protocol contributes nothing ───────────────────────────────────

    function testTheProtocolContributesNoCapital() public {
        _onboard(userA, 5e15, 1e16, 300, 10, 6e15, 1e18);

        // The protocol owner's own balance never changes: the top-up is paid
        // for out of the user's reserve, not out of protocol capital.
        uint256 ownerBalanceBefore = protocolOwner.balance;

        IReactive.LogRecord memory record = _spendBelowThreshold(userA, 2e15, 8);
        _guardReacts(record);
        (bytes32 requestId, address user, uint256 topUp) = _deliverCallback();

        _keeperStartsTheBridge(requestId, user, topUp);
        vm.deal(keeper, keeper.balance + topUp);
        vm.prank(keeper);
        (bool ok,) = payable(address(settler)).call{value: topUp}("");
        require(ok, "bridge delivery failed");
        _keeperSettles(requestId, topUp);

        // Everything that moved came out of the user's own reserve: the vault
        // holds exactly that user's reserve and nothing else.
        assertEq(protocolOwner.balance, ownerBalanceBefore);
        assertEq(address(vault).balance, vault.balances(userA));
        // The escrow keeps the unused bridge buffer and the bridge fee.
        assertEq(address(escrow).balance, topUp * 100 / 10000 + BRIDGE_FEE);
    }

    /// @dev The reserves the vault credits have to be backed by the vault's
    /// own ETH: a reserve that is credited without the ETH would make the
    /// next withdrawal eat into another user's reserve.
    function testEveryRefundComesBackToTheVaultWithTheEth() public {
        _onboard(userA, 5e15, 1e16, 300, 10, 6e15, 1e18);

        IReactive.LogRecord memory record = _spendBelowThreshold(userA, 2e15, 9);
        _guardReacts(record);

        uint256 vaultBalanceBefore = address(vault).balance;
        (bytes32 requestId, address user, uint256 topUp) = _deliverCallback();

        uint256 funding = topUp * 10100 / 10000 + BRIDGE_FEE + CALLBACK_FEE_RESERVE;

        _keeperStartsTheBridge(requestId, user, topUp);

        uint256 delivered = topUp / 2;
        vm.deal(keeper, keeper.balance + delivered);
        vm.prank(keeper);
        (bool ok,) = payable(address(settler)).call{value: delivered}("");
        require(ok, "bridge delivery failed");
        _keeperSettles(requestId, delivered);

        // The shortfall went back into the user's reserve AND back into the
        // vault, so the vault still holds exactly the reserves it owes.
        assertEq(vault.balances(userA), 1e18 - funding + (topUp - delivered));
        assertEq(address(vault).balance, vault.balances(userA));
        assertEq(address(vault).balance, vaultBalanceBefore - funding + (topUp - delivered));
    }

    /// @dev A bridge that never starts has to put the user's money back,
    /// and the ETH has to go back to the vault with it.
    function testARefundPutsTheEthAndTheReserveBackTogether() public {
        _onboard(userA, 5e15, 1e16, 300, 10, 6e15, 1e18);

        IReactive.LogRecord memory record = _spendBelowThreshold(userA, 2e15, 10);
        _guardReacts(record);
        (bytes32 requestId,, uint256 topUp) = _deliverCallback();

        uint256 funding = topUp * 10100 / 10000 + BRIDGE_FEE + CALLBACK_FEE_RESERVE;

        vm.prank(keeper);
        escrow.claim(requestId);
        vm.prank(keeper);
        escrow.refund{value: topUp}(requestId);

        assertEq(vault.balances(userA), 1e18 - funding + topUp);
        assertEq(address(vault).balance, vault.balances(userA));
        // The escrow keeps the bridge fee reserve (funding - topUp - callback reserve).
        assertEq(address(escrow).balance, funding - topUp - CALLBACK_FEE_RESERVE);
    }
}
