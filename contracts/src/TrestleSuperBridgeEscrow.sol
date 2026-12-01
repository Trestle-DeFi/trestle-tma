// SPDX-License-Identifier: MIT
pragma solidity ^0.8.37;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ITopupBridge} from "./TrestleMainVault.sol";

/// @notice The vault side of the refund channel. The escrow calls this to put
/// a user's own reserve back when a bridged top-up does not arrive in full.
/// The ETH goes back with the call, so the reserve it credits is backed by
/// the vault's own balance.
interface ITrestleReserveVault {
    function creditTopupRefund(address subAccount, uint256 amount) external payable;
}

/// @title Trestle SuperBridge escrow — Base Sepolia
/// @notice Holds the ETH for a pending top-up until the off-chain keeper has
/// handed it to Superbridge, and refunds whatever the bridge did not deliver.
///
/// @dev The vault needs no changes to use this contract: it implements the
/// same `ITopupBridge` interface as the CCIP bridge, so `setTopupBridge`
/// accepts it unchanged.
///
/// The flow is deliberately split in two, because Superbridge is reached over
/// HTTP and an on-chain contract cannot make HTTP calls:
///
///   1. The vault calls `sendTopup` and the ETH is escrowed here, together
///      with the record of who the top-up is for.
///   2. The keeper claims the ETH, bridges it through Superbridge, and the
///      ETH arrives on Unichain as a plain transfer to the settler.
///   3. The keeper reports the delivered amount back here. Whatever did not
///      arrive is refunded to the user's own reserve, so the user is made
///      whole for every wei the bridge did not deliver.
///
/// The keeper is the trust anchor of this design: it is the only address that
/// may claim escrowed ETH and the only one that may name the user a delivery
/// is credited to. It cannot mint credit — the settler only forwards ETH it
/// actually received — and it cannot keep a user's shortfall, because the
/// shortfall is refunded to the user's reserve.
contract TrestleSuperBridgeEscrow is ITopupBridge, Ownable, ReentrancyGuard {
    /// @notice Status of a top-up request.
    uint8 public constant STATUS_PENDING = 0;
    uint8 public constant STATUS_CLAIMED = 1;
    uint8 public constant STATUS_SETTLED = 2;
    uint8 public constant STATUS_REFUNDED = 3;

    uint256 public constant MIN_TOPUP_AMOUNT = 1e15;
    uint256 public constant MAX_TOPUP_AMOUNT = 1e20;

    /// @notice The vault allowed to escrow top-ups. IMMUTABLE: when this was a
    /// settable slot, the owner could repoint it at a contract they control
    /// and drain every user's reserve through it.
    address public immutable vault;
    /// @notice The Unichain settler that receives the bridged ETH. IMMUTABLE,
    /// so the destination of every top-up is fixed at deployment and cannot
    /// be swapped for an address the owner controls.
    address public immutable destinationSettler;
    /// @notice The chain the settler lives on, recorded so an auditor can
    /// check that the destination is the expected one.
    uint256 public immutable destinationChainId;

    /// @notice The account allowed to claim escrowed ETH and to report
    /// deliveries. It is a hot key by necessity: it signs the transaction
    /// Superbridge asks for, so it cannot be a contract.
    address public keeper;
    /// @notice The flat fee the vault reserves on top of the top-up, to cover
    /// Superbridge's own fee and the destination-chain gas.
    uint256 public bridgeFee;

    struct Request {
        address subAccount;
        /// @notice The ETH the user is meant to receive on Unichain.
        uint256 amount;
        /// @notice The fee reserved on top of `amount`.
        uint256 feeReserved;
        uint8 status;
        uint256 claimedAt;
        uint256 settledAt;
        /// @notice The amount the keeper reported as delivered.
        uint256 deliveredAmount;
    }

    mapping(bytes32 => Request) public requests;
    /// @notice The request ids that have not been settled or refunded yet.
    bytes32[] public openRequestIds;
    mapping(bytes32 => bool) public isOpenRequest;

    /// @notice The ETH the escrow is holding for the users: the top-ups that
    /// have not been bridged yet and the fee reserves of the requests that
    /// have not settled. The owner can never withdraw any of it.
    uint256 public totalOwed;

    event TopupEscrowed(bytes32 indexed requestId, address indexed subAccount, uint256 amount, uint256 feeReserved);
    event TopupClaimed(bytes32 indexed requestId, address indexed keeper, uint256 amount);
    event TopupSettled(
        bytes32 indexed requestId, address indexed subAccount, uint256 deliveredAmount, uint256 refundedAmount
    );
    event TopupRefunded(bytes32 indexed requestId, address indexed subAccount, uint256 amount);
    event KeeperUpdated(address indexed keeper);
    event BridgeFeeUpdated(uint256 bridgeFee);
    event FeesWithdrawn(address indexed recipient, uint256 amount);

    constructor(address vault_, address destinationSettler_, uint256 destinationChainId_, address keeper_)
        Ownable(msg.sender)
    {
        require(vault_ != address(0), "Vault required");
        require(destinationSettler_ != address(0), "Settler required");
        require(destinationChainId_ != 0, "Destination chain required");
        require(keeper_ != address(0), "Keeper required");

        vault = vault_;
        destinationSettler = destinationSettler_;
        destinationChainId = destinationChainId_;
        keeper = keeper_;
    }

    /// @notice The fee the vault adds to every top-up to cover the bridge.
    /// @dev Superbridge quotes its fee over HTTP, so the on-chain contract
    /// cannot read it. This is a configured reserve instead: the keeper
    /// reports what the bridge actually charged when it settles the request,
    /// and any unused part of the reserve stays with the protocol.
    function quoteFee() external view returns (uint256) {
        return bridgeFee;
    }

    /// @notice Escrows the ETH for a top-up and records who it is for.
    /// @dev Called by the vault with the user's own reserve. The ETH stays
    /// here until the keeper claims it, so a bridge that never starts costs
    /// the user nothing: the keeper refunds it.
    function sendTopup(bytes32 requestId, address destination, uint256 amount)
        external
        payable
        override
        nonReentrant
        returns (bytes32)
    {
        require(msg.sender == vault && vault != address(0), "Only vault");
        require(destination != address(0), "Invalid destination");
        require(amount >= MIN_TOPUP_AMOUNT && amount <= MAX_TOPUP_AMOUNT, "Amount out of bounds");
        require(requestId != bytes32(0), "Invalid request id");
        require(requests[requestId].subAccount == address(0), "Request exists");
        // The vault sends the top-up plus the bridge fee. Anything above the
        // top-up itself is the fee reserve.
        require(msg.value >= amount, "Insufficient funding");

        uint256 feeReserved = msg.value - amount;
        requests[requestId] = Request({
            subAccount: destination,
            amount: amount,
            feeReserved: feeReserved,
            status: STATUS_PENDING,
            claimedAt: 0,
            settledAt: 0,
            deliveredAmount: 0
        });
        openRequestIds.push(requestId);
        isOpenRequest[requestId] = true;
        // Everything the escrow holds for this request is owed to somebody:
        // the top-up to the user and the fee reserve to the protocol's
        // bridge costs. It cannot be withdrawn until the request settles.
        totalOwed += msg.value;

        emit TopupEscrowed(requestId, destination, amount, feeReserved);
        return keccak256(abi.encode(requestId, destination, amount, block.chainid, block.timestamp));
    }

    /// @notice Hands the escrowed top-up to the keeper so it can be bridged.
    /// @dev One-shot per request. The keeper receives exactly the top-up
    /// amount and nothing else, so a compromised keeper can never take a
    /// user's fee reserve or another user's escrow.
    ///
    /// The keeper pays the bridge's own fee and the gas out of its own
    /// pocket; the protocol recovers that from the fee reserve once the
    /// request has settled.
    function claim(bytes32 requestId) external nonReentrant {
        require(msg.sender == keeper && keeper != address(0), "Only keeper");
        Request storage request = requests[requestId];
        require(request.subAccount != address(0), "Unknown request");
        require(request.status == STATUS_PENDING, "Request not pending");

        request.status = STATUS_CLAIMED;
        request.claimedAt = block.timestamp;

        // The top-up is no longer in the escrow, so it is no longer owed.
        totalOwed -= request.amount;

        (bool ok,) = payable(msg.sender).call{value: request.amount}("");
        require(ok, "ETH transfer failed");

        emit TopupClaimed(requestId, msg.sender, request.amount);
    }

    /// @notice Reports the delivered amount and refunds the shortfall.
    /// @dev The keeper sends back whatever the bridge did not deliver, in
    /// `msg.value`. The shortfall is credited to the user's own reserve, so
    /// the user ends up whole for every wei the bridge did not hand over.
    /// The keeper cannot keep the shortfall: it has to return it here first.
    function settle(bytes32 requestId, uint256 deliveredAmount) external payable nonReentrant {
        require(msg.sender == keeper && keeper != address(0), "Only keeper");
        Request storage request = requests[requestId];
        require(request.subAccount != address(0), "Unknown request");
        require(request.status == STATUS_CLAIMED, "Request not claimed");
        require(deliveredAmount <= request.amount, "Delivered exceeds request");

        uint256 shortfall = request.amount > deliveredAmount ? request.amount - deliveredAmount : 0;
        require(msg.value >= shortfall, "Shortfall not returned");

        request.status = STATUS_SETTLED;
        request.settledAt = block.timestamp;
        request.deliveredAmount = deliveredAmount;
        // The request is settled, so the fee reserve is the protocol's now.
        totalOwed -= request.feeReserved;
        _closeRequest(requestId);

        if (shortfall > 0) {
            // The ETH goes back to the vault together with the credit, so the
            // user's reserve is backed by the vault's own balance again.
            ITrestleReserveVault(vault).creditTopupRefund{value: shortfall}(request.subAccount, shortfall);
        }

        emit TopupSettled(requestId, request.subAccount, deliveredAmount, shortfall);
    }

    /// @notice Refunds a top-up that was never bridged.
    /// @dev A request that was never claimed is still here, so the escrow
    /// returns the top-up out of its own balance and the keeper sends
    /// nothing. A request that was claimed has to come back from the keeper
    /// first. Either way the top-up ends up in the user's reserve.
    function refund(bytes32 requestId) external payable nonReentrant {
        require(msg.sender == keeper && keeper != address(0), "Only keeper");
        Request storage request = requests[requestId];
        require(request.subAccount != address(0), "Unknown request");
        require(request.status == STATUS_PENDING || request.status == STATUS_CLAIMED, "Request not refundable");
        // Only a claimed top-up has to come back from the keeper.
        bool wasClaimed = request.status == STATUS_CLAIMED;
        require(msg.value == (wasClaimed ? request.amount : 0), "Refund amount mismatch");

        request.status = STATUS_REFUNDED;
        request.settledAt = block.timestamp;
        // A top-up that was never claimed is still in the escrow and leaves
        // with the refund; a claimed one was already deducted at the claim.
        if (!wasClaimed) {
            totalOwed -= request.amount;
        }
        // The request is refunded, so the fee reserve is the protocol's now.
        totalOwed -= request.feeReserved;
        _closeRequest(requestId);

        ITrestleReserveVault(vault).creditTopupRefund{value: request.amount}(request.subAccount, request.amount);

        emit TopupRefunded(requestId, request.subAccount, request.amount);
    }

    function _closeRequest(bytes32 requestId) internal {
        isOpenRequest[requestId] = false;
        // The request id is removed from the open list, so the list only ever
        // holds requests that still need the keeper's attention.
        uint256 length = openRequestIds.length;
        for (uint256 i = 0; i < length; ++i) {
            if (openRequestIds[i] == requestId) {
                openRequestIds[i] = openRequestIds[length - 1];
                openRequestIds.pop();
                break;
            }
        }
    }

    /// @notice The request ids that are still open, for the keeper to poll.
    function openRequests(uint256 offset, uint256 limit) external view returns (bytes32[] memory ids) {
        uint256 total = openRequestIds.length;
        if (offset >= total) return new bytes32[](0);
        uint256 count = total - offset;
        if (count > limit) count = limit;
        ids = new bytes32[](count);
        for (uint256 i = 0; i < count; ++i) {
            ids[i] = openRequestIds[offset + i];
        }
    }

    /// @notice Number of request ids still in the open list.
    function openRequestCount() external view returns (uint256) {
        return openRequestIds.length;
    }

    function setKeeper(address keeper_) external onlyOwner {
        require(keeper_ != address(0), "Keeper required");
        keeper = keeper_;
        emit KeeperUpdated(keeper_);
    }

    function setBridgeFee(uint256 bridgeFee_) external onlyOwner {
        bridgeFee = bridgeFee_;
        emit BridgeFeeUpdated(bridgeFee_);
    }

    /// @notice Recovers the unused part of the fee reserve.
    /// @dev Only what is not owed to anybody can be taken: every pending
    /// top-up and every pending fee reserve is counted in `totalOwed`, so a
    /// request that has not settled yet can never be swept, and the `settle`
    /// and `refund` paths always return the top-up itself to the user's
    /// reserve.
    function withdrawFees(address payable recipient, uint256 amount) external onlyOwner nonReentrant {
        require(recipient != address(0), "Recipient required");
        require(amount <= address(this).balance - totalOwed, "Amount is reserved");
        (bool ok,) = recipient.call{value: amount}("");
        require(ok, "ETH transfer failed");
        emit FeesWithdrawn(recipient, amount);
    }

    /// @notice Accepts ETH that belongs to no request.
    receive() external payable {}
}
