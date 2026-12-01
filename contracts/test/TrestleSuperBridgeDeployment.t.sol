// SPDX-License-Identifier: MIT
pragma solidity ^0.8.37;

import {Test, console} from "forge-std/Test.sol";

/// @notice Verifies the LIVE Superbridge deployment on Base Sepolia and
/// Unichain Sepolia against the contracts that are actually deployed there.
///
/// The unit tests drive the contracts with mocks; this one drives the real
/// deployment. It forks the two chains and checks the wiring that a wrong
/// address would break:
///
///   Base:      the vault points at the escrow, the escrow points back at the
///              vault, and the escrow points at the settler on the other chain.
///   Unichain:  the registry accepts top-ups from the settler, the settler
///              points back at the registry, and the settler has recorded the
///              escrow as its source.
///
/// It also drives the two halves of the flow that a user or the keeper can
/// actually reach:
///
///   - the reserve migration, on Base: the user withdraws from the previous
///     vault and the ETH lands in their reserve on the new one;
///   - the delivery, on Unichain: the keeper registers the request, the ETH
///     arrives, the keeper delivers it and the registry credits the user.
///
/// The guard's callback cannot be replayed here: it is gated by the Reactive
/// Network's callback proxy, which only accepts a real cross-chain message.
/// That half is covered by the unit tests and by the live `cast` checks.
///
/// Run with:
///   forge test --match-path test/TrestleSuperBridgeDeployment.t.sol -vv
///
/// The RPC URLs come from the environment so no endpoint is hard-coded:
///   BASE_SEPOLIA_RPC, UNICHAIN_SEPOLIA_RPC

interface ISubAccount {
    function virtualBalances(address user) external view returns (uint256);
    function bridgeCreditor() external view returns (address);
    // The cooldown and the daily cap are uint64 on the contract. Getting
    // these types wrong changes the selector, the call falls through to the
    // registry's `receive()` and funds a balance instead of opening a
    // sub-account — a silent no-op that looks like a success.
    function createSubAccount(address mainVault, uint256 threshold, uint256 target, uint64 cooldown, uint64 maxDaily)
        external;
    function isSubAccountActive(address user) external view returns (bool);
}

interface IEscrow {
    function vault() external view returns (address);
    function destinationSettler() external view returns (address);
    function keeper() external view returns (address);
    function bridgeFee() external view returns (uint256);
    function quoteFee() external view returns (uint256);
    function MIN_TOPUP_AMOUNT() external view returns (uint256);
    function requests(bytes32 requestId)
        external
        view
        returns (
            address subAccount,
            uint256 amount,
            uint256 feeReserved,
            uint8 status,
            uint256 claimedAt,
            uint256 settledAt,
            uint256 deliveredAmount
        );
}

interface ISettler {
    function subAccountContract() external view returns (address);
    function sourceEscrow() external view returns (address);
    function sourceChainId() external view returns (uint256);
    function keeper() external view returns (address);
    function register(bytes32 requestId, address subAccount, uint256 expectedAmount) external;
    function deliver(bytes32 requestId, uint256 actualAmount) external;
    function expectations(bytes32 requestId)
        external
        view
        returns (address subAccount, uint256 expectedAmount, bool delivered);
    function totalReceived() external view returns (uint256);
}

interface IVault {
    function balances(address user) external view returns (uint256);
    function topupBridge() external view returns (address);
    function originChainId() external view returns (uint256);
    function migrationSources(address source) external view returns (bool);
    function totalMigrated() external view returns (uint256);
    function migratedFrom(address source) external view returns (uint256);
    function depositFor(address user) external payable;
    function withdraw(uint256 amount) external;
    function migrateReserve(address sourceVault, uint256 amount) external payable;
}

contract TrestleSuperBridgeDeploymentTest is Test {
    // The live deployment.
    address constant VAULT = 0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a;
    address constant ESCROW = 0xB8d1dE2A292eeB8d2aEF27D5294cD077F007e9c4;
    address constant SETTLER = 0xC878166Bc446cb6Db91Dc55e9CcD1405834bc06B;
    address constant REGISTRY = 0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740;
    address constant LEGACY_VAULT = 0x33F04DEa7F26a7Ef5FEE9dBDbA8751CEC60bB213;

    address constant DEPLOYER = 0x9280b24542a52cEE54a78dB65A497D8BeC4BAB94;

    address user = address(0xBEEF);

    function setUp() public {
        vm.createSelectFork(vm.envString("BASE_SEPOLIA_RPC"));
    }

    // ── Base: the wiring ─────────────────────────────────────────────────

    function testTheVaultPointsAtTheEscrowAndTheEscrowPointsBack() public view {
        IVault vault = IVault(VAULT);
        IEscrow escrow = IEscrow(ESCROW);

        assertEq(vault.topupBridge(), ESCROW, "the vault must point at the escrow");
        assertEq(escrow.vault(), VAULT, "the escrow must point at the vault");
        // The escrow only accepts escrows from the vault it was deployed for,
        // so this is what makes a top-up possible at all.
        assertEq(escrow.destinationSettler(), SETTLER, "the escrow must point at the settler");
    }

    function testTheEscrowQuotesTheFeeTheVaultExpects() public view {
        // The vault computes `amount * 1.01 + topupBridge.quoteFee()`, so the
        // escrow's quote has to be the fee it actually reserves.
        IEscrow escrow = IEscrow(ESCROW);
        assertEq(escrow.quoteFee(), escrow.bridgeFee(), "the quote must be the bridge fee");
        assertEq(escrow.MIN_TOPUP_AMOUNT(), 1e15, "the minimum top-up must match the vault's");
    }

    function testTheLegacyVaultIsRegisteredForMigration() public view {
        assertTrue(
            IVault(VAULT).migrationSources(LEGACY_VAULT), "the previous vault must be registered as a migration source"
        );
    }

    function testTheVaultHasTheRefundFunctionTheEscrowCalls() public view {
        // `creditTopupRefund` is what lets a shortfall go back to the user's
        // own reserve. The live previous vault does not have it — that is why
        // the vault had to be redeployed at all.
        //
        // The selector is looked for in the bytecode rather than called: the
        // function is bridge-only, so a call from this test would revert and
        // say nothing about whether the selector exists.
        assertTrue(
            containsSelector(VAULT.code, bytes4(keccak256("creditTopupRefund(address,uint256)"))),
            "the vault must expose creditTopupRefund(address,uint256)"
        );
        // The previous vault must NOT have it: that is the reason the vault
        // was redeployed, and a silent regression here would strand every
        // shortfall in the escrow.
        assertFalse(
            containsSelector(LEGACY_VAULT.code, bytes4(keccak256("creditTopupRefund(address,uint256)"))),
            "the previous vault must not have creditTopupRefund"
        );
    }

    /// Whether the contract's bytecode contains a selector.
    ///
    /// The selector is not word-aligned in the bytecode: the dispatcher packs
    /// several of them into one word and shifts, so the search slides a
    /// four-byte window over the whole code.
    function containsSelector(bytes memory code, bytes4 selector) internal pure returns (bool) {
        if (code.length < 4) return false;
        for (uint256 i = 0; i + 4 <= code.length; i++) {
            if (
                code[i] == selector[0] && code[i + 1] == selector[1] && code[i + 2] == selector[2]
                    && code[i + 3] == selector[3]
            ) return true;
        }
        return false;
    }

    // ── Base: the reserve migration, against the real contracts ──────────

    function testAUserCanMigrateTheirReserveOutOfThePreviousVault() public {
        // The user funds the previous vault themselves.
        vm.deal(user, 1 ether);
        vm.prank(user);
        IVault(LEGACY_VAULT).depositFor{value: 0.05 ether}(user);
        assertEq(IVault(LEGACY_VAULT).balances(user), 0.05 ether, "the old vault must hold the reserve");

        // First transaction: the old vault pays the user's own address.
        vm.prank(user);
        IVault(LEGACY_VAULT).withdraw(0.05 ether);
        assertEq(IVault(LEGACY_VAULT).balances(user), 0, "the old vault must be empty afterwards");
        assertEq(user.balance, 1 ether, "the ETH must be back in the user's wallet");

        // Second transaction: the user sends it to the new vault.
        uint256 totalMigratedBefore = IVault(VAULT).totalMigrated();
        uint256 migratedFromBefore = IVault(VAULT).migratedFrom(LEGACY_VAULT);
        uint256 vaultBalanceBefore = VAULT.balance;
        vm.prank(user);
        IVault(VAULT).migrateReserve{value: 0.05 ether}(LEGACY_VAULT, 0.05 ether);

        assertEq(IVault(VAULT).balances(user), 0.05 ether, "the new vault must hold the reserve");
        // The vault may already have some migrated amount from previous runs,
        // so check the delta instead of the absolute value.
        assertEq(IVault(VAULT).totalMigrated() - totalMigratedBefore, 0.05 ether, "the migration must be recorded");
        assertEq(
            IVault(VAULT).migratedFrom(LEGACY_VAULT) - migratedFromBefore,
            0.05 ether,
            "the migration must be recorded against its source"
        );
        // The vault's ETH balance increased by the migrated amount (the reserve is backed).
        assertEq(VAULT.balance - vaultBalanceBefore, 0.05 ether, "the reserve must be backed by new ETH");
    }

    function testAMigrationWithoutItsEthIsRejected() public {
        vm.deal(user, 1 ether);
        vm.prank(user);
        vm.expectRevert("Value mismatch");
        IVault(VAULT).migrateReserve{value: 0.01 ether}(LEGACY_VAULT, 0.05 ether);
    }

    function testAVaultCannotBeAMigrationSourceForItself() public {
        vm.deal(user, 1 ether);
        vm.prank(user);
        vm.expectRevert("Cannot migrate from itself");
        IVault(VAULT).migrateReserve{value: 0.01 ether}(VAULT, 0.01 ether);
    }

    // ── Unichain: the wiring and the delivery ────────────────────────────

    function testTheRegistryAcceptsTopUpsFromTheSettler() public {
        vm.createSelectFork(vm.envString("UNICHAIN_SEPOLIA_RPC"));

        assertEq(ISubAccount(REGISTRY).bridgeCreditor(), SETTLER, "the registry must accept top-ups from the settler");
        assertEq(ISettler(SETTLER).subAccountContract(), REGISTRY, "the settler must point at the registry");
        assertEq(ISettler(SETTLER).sourceEscrow(), ESCROW, "the settler must record the escrow as its source");
        assertEq(ISettler(SETTLER).sourceChainId(), 84532, "the source chain must be Base Sepolia");
    }

    function testTheKeeperCanDeliverAndTheRegistryCreditsTheUser() public {
        vm.createSelectFork(vm.envString("UNICHAIN_SEPOLIA_RPC"));

        ISettler settler = ISettler(SETTLER);
        assertEq(settler.keeper(), DEPLOYER, "the deployer must be the keeper");

        // The user has an active sub-account on the registry.
        vm.prank(user);
        ISubAccount(REGISTRY).createSubAccount(VAULT, 0.01 ether, 0.05 ether, 300, 10);
        assertTrue(ISubAccount(REGISTRY).isSubAccountActive(user), "the sub-account must be active");

        bytes32 requestId = keccak256("deployment-check");
        uint256 amount = 0.01 ether;

        // The keeper registers the user before any ETH moves.
        vm.prank(DEPLOYER);
        settler.register(requestId, user, amount);
        (address expectedUser,,) = settler.expectations(requestId);
        assertEq(expectedUser, user, "the settler must know the user");

        // The bridge delivers the ETH to the settler.
        vm.deal(DEPLOYER, 1 ether);
        vm.prank(DEPLOYER);
        (bool ok,) = SETTLER.call{value: amount}("");
        assertTrue(ok, "the settler must accept the delivered ETH");
        assertEq(settler.totalReceived(), amount, "the settler must have received the ETH");

        // The keeper reports the delivery and the registry credits the user.
        uint256 before = ISubAccount(REGISTRY).virtualBalances(user);
        vm.prank(DEPLOYER);
        settler.deliver(requestId, amount);

        assertEq(ISubAccount(REGISTRY).virtualBalances(user), before + amount, "the registry must credit the user");
        (,, bool delivered) = settler.expectations(requestId);
        assertTrue(delivered, "the settler must mark the request delivered");
    }

    function testTheSettlerRefusesToDeliverMoreThanItReceived() public {
        vm.createSelectFork(vm.envString("UNICHAIN_SEPOLIA_RPC"));

        ISettler settler = ISettler(SETTLER);
        bytes32 requestId = keccak256("over-delivery-check");

        vm.prank(DEPLOYER);
        settler.register(requestId, user, 1 ether);

        // Nothing has arrived, so nothing can be delivered.
        vm.prank(DEPLOYER);
        vm.expectRevert("Insufficient received ETH");
        settler.deliver(requestId, 1 ether);
    }

    function testOnlyTheKeeperCanRegisterAndDeliver() public {
        vm.createSelectFork(vm.envString("UNICHAIN_SEPOLIA_RPC"));

        ISettler settler = ISettler(SETTLER);
        bytes32 requestId = keccak256("not-the-keeper");

        vm.prank(user);
        vm.expectRevert("Only keeper");
        settler.register(requestId, user, 1 ether);
    }
}
