// SPDX-License-Identifier: MIT
pragma solidity ^0.8.37;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface ITrestleSubAccountBridge {
    function receiveTopUpFromBridge(uint256 amount, address destination) external payable;
}

/// @title Trestle SuperBridge settler — Unichain Sepolia
/// @notice Receives the native ETH that Superbridge delivers on Unichain and
/// credits it to the right user's sub-account.
///
/// @dev A native-ETH bridge cannot carry calldata, so the ETH arrives here as
/// a plain transfer with nothing that says whose top-up it is. The keeper
/// fills in that gap: it registers the expected user for a request before it
/// starts the bridge, and then reports what actually arrived.
///
/// The settler only ever forwards ETH it has actually received. Its balance
/// accounting is what keeps a compromised keeper from minting credit: a
/// keeper can decide who gets paid, but it cannot pay more than was
/// delivered. A request can also only be delivered once, so the same ETH can
/// never be credited twice.
///
/// The source-side escrow refunds whatever did not arrive, so a delivery that
/// falls short does not cost the user anything.
contract TrestleSuperBridgeSettler is Ownable, ReentrancyGuard {
    /// @notice The registry that holds the users' operational balances.
    /// IMMUTABLE: when this was a settable slot, the owner could repoint it
    /// at a contract they control and every delivery would hand the user's
    /// ETH to that address instead of the registry.
    address public immutable subAccountContract;
    /// @notice The escrow on the source chain that escrows the top-ups. It is
    /// recorded for auditors; the settler cannot read the source chain, so
    /// it is not used as an authorisation.
    /// @dev It is set after the escrow is deployed, because the escrow pins
    /// this settler as an immutable and the two contracts cannot both name
    /// each other in their constructors.
    address public sourceEscrow;
    uint256 public immutable sourceChainId;

    /// @notice The account allowed to register requests and report deliveries.
    address public keeper;

    /// @notice ETH that has arrived but not yet been credited.
    uint256 public totalReceived;
    /// @notice ETH that arrived and has been credited to a user.
    uint256 public totalDelivered;

    struct Expectation {
        address subAccount;
        uint256 expectedAmount;
        bool delivered;
    }

    mapping(bytes32 => Expectation) public expectations;
    mapping(bytes32 => bool) public deliveredRequests;

    event RequestRegistered(bytes32 indexed requestId, address indexed subAccount, uint256 expectedAmount);
    event TopupDelivered(bytes32 indexed requestId, address indexed subAccount, uint256 amount);
    event KeeperUpdated(address indexed keeper);
    event SourceEscrowUpdated(address indexed sourceEscrow);
    event StrayEthRecovered(address indexed recipient, uint256 amount);

    constructor(address subAccountContract_, uint256 sourceChainId_, address keeper_) Ownable(msg.sender) {
        require(subAccountContract_ != address(0), "Sub-account contract required");
        require(sourceChainId_ != 0, "Source chain required");
        require(keeper_ != address(0), "Keeper required");

        subAccountContract = subAccountContract_;
        sourceChainId = sourceChainId_;
        keeper = keeper_;
    }

    /// @notice Records which user a bridged top-up is for.
    /// @dev The keeper calls this before it starts the bridge. Registering the
    /// expectation first means the amount and the user are fixed before any
    /// ETH moves, so a later delivery cannot be redirected.
    function register(bytes32 requestId, address subAccount, uint256 expectedAmount) external {
        require(msg.sender == keeper && keeper != address(0), "Only keeper");
        require(requestId != bytes32(0), "Invalid request id");
        require(subAccount != address(0), "Invalid sub-account");
        require(expectedAmount > 0, "Invalid amount");
        Expectation storage expectation = expectations[requestId];
        require(expectation.subAccount == address(0), "Request registered");

        expectation.subAccount = subAccount;
        expectation.expectedAmount = expectedAmount;

        emit RequestRegistered(requestId, subAccount, expectedAmount);
    }

    /// @notice Credits the ETH that arrived to the user it was registered for.
    /// @dev `actualAmount` is what the bridge delivered. The settler forwards
    /// exactly that, and never more than its own balance, so it can only
    /// ever move ETH that really arrived.
    function deliver(bytes32 requestId, uint256 actualAmount) external nonReentrant {
        require(msg.sender == keeper && keeper != address(0), "Only keeper");
        Expectation storage expectation = expectations[requestId];
        require(expectation.subAccount != address(0), "Request not registered");
        require(!expectation.delivered, "Already delivered");
        require(actualAmount > 0, "Nothing delivered");
        require(actualAmount <= totalReceived, "Insufficient received ETH");
        // A delivery that hands over more than was expected would take ETH
        // that belongs to another user's pending top-up.
        require(actualAmount <= expectation.expectedAmount, "Delivered exceeds expected");

        expectation.delivered = true;
        deliveredRequests[requestId] = true;
        totalReceived -= actualAmount;
        totalDelivered += actualAmount;

        ITrestleSubAccountBridge(subAccountContract).receiveTopUpFromBridge{value: actualAmount}(
            actualAmount, expectation.subAccount
        );

        emit TopupDelivered(requestId, expectation.subAccount, actualAmount);
    }

    /// @notice Registers the ETH a native-ETH bridge delivers.
    /// @dev Superbridge sends plain ETH with no calldata, so this is the only
    /// place where the arriving amount can be noticed.
    receive() external payable {
        totalReceived += msg.value;
    }

    function setKeeper(address keeper_) external onlyOwner {
        require(keeper_ != address(0), "Keeper required");
        keeper = keeper_;
        emit KeeperUpdated(keeper_);
    }

    /// @notice Records the escrow on the source chain.
    /// @dev It is only an audit trail: the settler cannot read the source
    /// chain, so it never authorises anything on its own.
    function setSourceEscrow(address sourceEscrow_) external onlyOwner {
        require(sourceEscrow_ != address(0), "Source escrow required");
        sourceEscrow = sourceEscrow_;
        emit SourceEscrowUpdated(sourceEscrow_);
    }

    /// @notice Recovers ETH that belongs to no request.
    /// @dev Only ETH above the amount that has arrived but not yet been
    /// credited can be taken, so a pending delivery can never be swept.
    function recoverStrayEth(address payable recipient, uint256 amount) external onlyOwner nonReentrant {
        require(recipient != address(0), "Recipient required");
        require(amount <= address(this).balance - totalReceived, "Amount is reserved");
        (bool ok,) = recipient.call{value: amount}("");
        require(ok, "ETH transfer failed");
        emit StrayEthRecovered(recipient, amount);
    }
}
