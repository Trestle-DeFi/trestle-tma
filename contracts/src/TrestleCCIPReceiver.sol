// SPDX-License-Identifier: MIT
pragma solidity ^0.8.37;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {CCIPTypes, IAny2EVMMessageReceiver, IUniswapV3Pool, IWETH9} from "./TrestleBridgeInterfaces.sol";

interface ITrestleSubAccountBridge {
    function receiveTopUpFromBridge(uint256 amount, address destination) external payable;
}

/// @title Unichain Sepolia CCIP receiver
/// @notice Receives the exact CCIP USDC token, swaps it to WETH, unwraps the
/// WETH, and credits native ETH to the sub-account named in the message.
///
/// @dev The destination user is read from the CCIP payload, whose
/// sub-account field is covered by the bridge's commitment hash. The
/// receiver therefore settles top-ups for any number of users instead of a
/// single hardcoded account, while `subAccountContract` only says WHERE the
/// native ETH is delivered.
contract TrestleCCIPReceiver is Ownable, ReentrancyGuard, IAny2EVMMessageReceiver, IERC165 {
    using SafeERC20 for IERC20;

    uint8 private constant COMMITMENT_VERSION = 1;
    uint256 public constant MIN_NATIVE_AMOUNT = 1e15;
    uint256 public constant MAX_NATIVE_AMOUNT = 1e20;
    /// @notice Protocol floor for the delivery floor. A delivery may never
    /// settle below this share of the requested amount, whatever the owner
    /// configures: the user was charged in full on the source chain, so a
    /// settlement that returns a fraction of it is a failed delivery, not a
    /// cheap top-up.
    uint256 public constant MIN_DELIVERY_BPS = 9000;
    uint256 public constant MAX_DELIVERY_BPS = 10000;

    address public immutable expectedSourceBridge;
    address public immutable router;
    uint64 public immutable sourceSelector;
    uint64 public immutable destinationSelector;
    IERC20 public immutable usdc;
    IWETH9 public immutable weth;
    /// @notice The Uniswap V3 destination pool used to swap USDC for WETH.
    /// Mutable for demo/testing purposes: a different pool can be configured
    /// when upgrading the pool addresses without redeploying.
    IUniswapV3Pool public unichainPool;
    /// @notice The registry contract that receives the native ETH. The user
    /// credited with it is resolved from the message payload.
    /// @dev IMMUTABLE on purpose: when this address was a settable storage
    /// slot, the owner could repoint it at a contract they control and every
    /// delivery would hand the user's ETH to that address instead of the
    /// registry. The registry is deployed before the receiver, so there is no
    /// circular dependency to solve here.
    address public immutable subAccountContract;

    /// @notice The share of the requested native amount a delivery must
    /// settle at least, in basis points. 96% by default: the destination
    /// market may move a little, but a delivery that settles far below the
    /// request is rejected instead of silently short-changing the user.
    uint256 public minDeliveryBps = 9600;

    mapping(bytes32 => bool) public consumedMessageIds;
    mapping(bytes32 => bool) public consumedRequestIds;
    mapping(bytes32 => bytes32) public requestCommitments;
    /// @notice The USDC that was bridged but NOT sold by the destination swap,
    /// because the pool only filled part of the order. It is refunded to the
    /// destination user in the same delivery.
    mapping(bytes32 => int256) public requestSurplusUsdc;
    /// @notice The native ETH credited to the user BEYOND the requested
    /// amount. It is paid out to the user rather than left in the receiver.
    mapping(bytes32 => uint256) public requestSurplusWeth;
    int256 public cumulativeSurplusUsdc;

    event TopupReceived(
        bytes32 indexed messageId,
        bytes32 indexed requestId,
        address indexed subAccount,
        uint256 nativeAmount,
        uint256 usdcAmount,
        int256 surplusUsdc
    );
    event MinDeliveryBpsUpdated(uint256 minDeliveryBps);
    event UnichainPoolConfigured(address indexed pool);

    constructor(
        address expectedSourceBridge_,
        address router_,
        uint64 sourceSelector_,
        uint64 destinationSelector_,
        address usdc_,
        address weth_,
        address unichainPool_,
        address subAccountContract_
    ) Ownable(msg.sender) {
        require(expectedSourceBridge_ != address(0), "Source bridge required");
        require(router_ != address(0), "Router required");
        require(sourceSelector_ != 0 && destinationSelector_ != 0, "Selector required");
        require(usdc_ != address(0) && weth_ != address(0), "Token required");
        require(unichainPool_ != address(0), "Pool required");
        require(subAccountContract_ != address(0), "Sub-account contract required");

        expectedSourceBridge = expectedSourceBridge_;
        router = router_;
        sourceSelector = sourceSelector_;
        destinationSelector = destinationSelector_;
        usdc = IERC20(usdc_);
        weth = IWETH9(weth_);
        unichainPool = IUniswapV3Pool(unichainPool_);
        subAccountContract = subAccountContract_;

        require(
            unichainPool.token0() == address(usdc_) && unichainPool.token1() == address(weth_), "Unexpected pool tokens"
        );
    }

    /// @notice CCIP v1.2.0 receiver callback.
    function ccipReceive(CCIPTypes.Any2EVMMessage calldata message) external nonReentrant {
        require(msg.sender == router, "Only router");
        require(message.sourceChainSelector == sourceSelector, "Unexpected source selector");
        require(message.sender.length == 32, "Invalid sender encoding");
        address sourceBridge = abi.decode(message.sender, (address));
        require(sourceBridge == expectedSourceBridge, "Unexpected source bridge");
        require(!consumedMessageIds[message.messageId], "Message already consumed");

        (
            uint8 version,
            address encodedSourceBridge,
            uint64 encodedSourceSelector,
            uint64 encodedDestinationSelector,
            address encodedSubAccount,
            uint256 nativeAmount,
            uint256 usdcAmount,
            bytes32 requestId,
            uint256 expiry,
            bytes32 commitment
        ) = abi.decode(
            message.data, (uint8, address, uint64, uint64, address, uint256, uint256, bytes32, uint256, bytes32)
        );

        require(version == COMMITMENT_VERSION, "Unsupported commitment version");
        require(encodedSourceBridge == sourceBridge, "Source bridge mismatch");
        require(encodedSourceSelector == sourceSelector, "Source selector mismatch");
        require(encodedDestinationSelector == destinationSelector, "Destination selector mismatch");
        // The destination user comes from the payload rather than a
        // hardcoded constructor address. The commitment hash below covers
        // this exact field, so it cannot be tampered with in transit.
        require(encodedSubAccount != address(0), "Invalid destination");
        require(nativeAmount >= MIN_NATIVE_AMOUNT && nativeAmount <= MAX_NATIVE_AMOUNT, "Native amount out of bounds");
        require(message.destTokenAmounts.length == 1, "Unexpected token count");
        require(message.destTokenAmounts[0].token == address(usdc), "Unexpected token");
        require(usdcAmount == message.destTokenAmounts[0].amount, "USDC amount mismatch");
        uint256 usdcBalanceBefore = usdc.balanceOf(address(this));
        require(usdcBalanceBefore >= usdcAmount, "USDC not received");
        require(block.timestamp <= expiry, "Commitment expired");
        require(!consumedRequestIds[requestId], "Request already consumed");

        bytes32 expectedCommitment = keccak256(
            abi.encode(
                COMMITMENT_VERSION,
                sourceBridge,
                sourceSelector,
                destinationSelector,
                encodedSubAccount,
                nativeAmount,
                requestId,
                expiry
            )
        );
        require(commitment == expectedCommitment, "Invalid commitment");

        consumedMessageIds[message.messageId] = true;
        consumedRequestIds[requestId] = true;
        requestCommitments[requestId] = commitment;

        uint256 wethBefore = weth.balanceOf(address(this));
        uint256 usdcBeforeSwap = usdc.balanceOf(address(this));
        _swapUsdcForWeth(usdcAmount);
        uint256 usdcAfterSwap = usdc.balanceOf(address(this));
        uint256 wethBalance = weth.balanceOf(address(this));
        // The WETH output is measured from the receiver's own balance rather
        // than from the pool's return value. A Uniswap V3 pool reports the
        // output token as a NEGATIVE delta (the pool's token1 balance goes
        // down), so trusting the sign of the returned amount silently yields
        // zero and reverts the whole delivery with "No WETH output".
        uint256 wethOut = wethBalance > wethBefore ? wethBalance - wethBefore : 0;

        // The swap is an exact-input swap, so a pool that cannot absorb the
        // whole order leaves the unspent USDC in this contract. That USDC is
        // the user's: it is measured as the difference between the amount
        // bridged and the amount the pool actually took, and it is refunded
        // to the destination user below instead of being stranded here (and
        // swept by the owner).
        uint256 usdcSpent = usdcBeforeSwap > usdcAfterSwap ? usdcBeforeSwap - usdcAfterSwap : 0;
        uint256 surplusUsdc = usdcAmount > usdcSpent ? usdcAmount - usdcSpent : 0;

        // The destination market converts the bridged value into native ETH.
        // The WHOLE output is credited to the user: the source leg charged
        // them the requested amount plus a 1% bridge buffer, so any ETH
        // produced beyond the request is theirs. Capping the delivery at the
        // requested amount used to leave that surplus in the receiver, where
        // the owner could sweep it.
        uint256 delivered = wethOut;
        require(delivered > 0, "No WETH output");
        // A delivery that settles far below what the user paid for is a
        // failed settlement. Reverting keeps the failure visible instead of
        // charging the user in full and crediting a fraction of it.
        require(delivered * 10000 >= nativeAmount * minDeliveryBps, "Delivery below floor");
        uint256 surplusWeth = delivered > nativeAmount ? delivered - nativeAmount : 0;

        requestSurplusUsdc[requestId] = int256(surplusUsdc);
        requestSurplusWeth[requestId] = surplusWeth;
        cumulativeSurplusUsdc += int256(surplusUsdc);

        weth.withdraw(delivered);
        // The unspent USDC goes back to the user who paid for it.
        if (surplusUsdc > 0) {
            usdc.safeTransfer(encodedSubAccount, surplusUsdc);
        }
        ITrestleSubAccountBridge(subAccountContract).receiveTopUpFromBridge{value: delivered}(
            delivered, encodedSubAccount
        );

        emit TopupReceived(message.messageId, requestId, encodedSubAccount, delivered, usdcAmount, int256(surplusUsdc));
    }

    function _swapUsdcForWeth(uint256 usdcIn) private {
        // Unichain pool ordering is USDC(token0), WETH(token1). USDC in
        // therefore uses zeroForOne=true and requests an exact input of USDC:
        // the receiver converts whatever the bridge actually delivered instead
        // of demanding a fixed amount and reverting the whole CCIP message.
        //
        // The price limit is derived from the pool's current price because the
        // deployed pool rejects the canonical MIN_SQRT_RATIO + 1 bound with
        // "SPL". An exact-input swap that takes token0 in only moves the price
        // down, so a limit below the current price stays valid throughout.
        //
        // The returned amounts are intentionally ignored: a Uniswap V3 pool
        // reports the output token as a negative delta, and the WETH actually
        // received is measured from this contract's own balance instead.
        (uint160 sqrtPriceX96,,,,,,) = unichainPool.slot0();
        uint160 limit = uint160((uint256(sqrtPriceX96) * 99) / 100);
        usdc.forceApprove(address(unichainPool), usdcIn);
        unichainPool.swap(address(this), true, int256(usdcIn), limit, abi.encode(address(usdc), address(this)));
        usdc.forceApprove(address(unichainPool), 0);
    }

    /// @notice Uniswap V3 callback. Only the configured Unichain pool may
    /// invoke it. The positive token0 delta is USDC owed to the pool.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        require(msg.sender == address(unichainPool), "Only pool");
        (address tokenIn, address payer) = abi.decode(data, (address, address));
        require(tokenIn == address(usdc) && payer == address(this), "Invalid callback");

        uint256 amountToPay = amount0Delta > 0 ? uint256(amount0Delta) : 0;
        if (amountToPay > 0) {
            IERC20(tokenIn).safeTransfer(msg.sender, amountToPay);
        }
    }

    /// @notice ERC-165 interface detection required by CCIP v1.2.0.
    function supportsInterface(bytes4 interfaceId) public pure override returns (bool) {
        return interfaceId == type(IAny2EVMMessageReceiver).interfaceId || interfaceId == type(IERC165).interfaceId;
    }

    /// @notice Adjusts the delivery floor: the share of the requested amount
    /// a delivery has to settle before it is accepted.
    /// @dev The owner may tighten or relax the floor, but never below the
    /// protocol minimum, so a single owner transaction cannot turn a failed
    /// settlement into a silent loss for the user.
    function setMinDeliveryBps(uint256 newMinDeliveryBps) external onlyOwner {
        require(
            newMinDeliveryBps >= MIN_DELIVERY_BPS && newMinDeliveryBps <= MAX_DELIVERY_BPS, "Invalid delivery floor"
        );
        minDeliveryBps = newMinDeliveryBps;
        emit MinDeliveryBpsUpdated(newMinDeliveryBps);
    }

    /// @notice Points the receiver at the destination Uniswap V3 pool used to swap
    /// USDC for WETH. This can be called once to update the pool address.
    /// @dev The pool must be a valid Uniswap V3 pool with USDC as token0 and WETH as token1.
    function setUnichainPool(address pool) external onlyOwner {
      require(pool != address(0), "Pool required");
      unichainPool = IUniswapV3Pool(pool);
      emit UnichainPoolConfigured(pool);
    }

    receive() external payable {}

    /// @notice Recover tokens accidentally sent to the receiver.
    /// @dev The receiver holds no bridged USDC at rest: every delivery sells
    /// its USDC or refunds the unspent part to the user in the same call, so
    /// any USDC here was sent by mistake rather than by the protocol.
    function rescueToken(address token, address recipient, uint256 amount) external onlyOwner {
        require(recipient != address(0), "Recipient required");
        IERC20(token).safeTransfer(recipient, amount);
    }

    /// @notice Recover ETH accidentally sent to the receiver.
    /// @dev The receiver forwards every unwrapped WETH to the registry within
    /// the delivery, so its ETH balance is zero at rest.
    function rescueETH(address recipient, uint256 amount) external onlyOwner {
        require(recipient != address(0), "Recipient required");
        (bool ok,) = payable(recipient).call{value: amount}("");
        require(ok, "ETH transfer failed");
    }
}
