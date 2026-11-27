// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {PqcLib} from "./libraries/PqcLib.sol";

/// @title QoreDarkDesk
/// @notice Pre-funded confidential OTC vault with fail-closed ML-DSA-87 DvP settlement and audit anchoring.
contract QoreDarkDesk is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Quote {
        bytes32 rfqId;
        uint256 roomId;
        uint64 roomEpoch;
        address maker;
        address taker;
        address makerToken;
        uint256 makerAmount;
        address takerToken;
        uint256 takerAmount;
        uint64 deadline;
        uint64 nonce;
        uint64 inventoryGroupId;
    }

    address public constant NATIVE_TOKEN = address(0);
    uint64 public constant MAX_QUOTE_TTL = 300;
    uint16 public constant MAX_FEE_BPS = 100;
    uint256 private constant BPS_DENOMINATOR = 10_000;

    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "Quote(bytes32 rfqId,uint256 roomId,uint64 roomEpoch,address maker,address taker,address makerToken,uint256 makerAmount,address takerToken,uint256 takerAmount,uint64 deadline,uint64 nonce,uint64 inventoryGroupId)"
    );

    address public immutable pqcVerifyAddr;
    address public immutable pqcKeyStatusAddr;

    uint16 public protocolFeeBps;
    address public feeRecipient;

    mapping(address user => mapping(address token => uint256 balance)) public balances;
    mapping(address maker => mapping(uint64 nonce => bool used)) public usedNonces;
    mapping(bytes32 tradeId => bytes32 auditBundleHash) public anchoredAudits;
    mapping(address party => bytes32 keyHash) public deskPqcKeyHash;

    event Deposited(address indexed user, address indexed token, uint256 amount);
    event Withdrawn(address indexed user, address indexed recipient, address indexed token, uint256 amount);
    event DeskPqcKeyRegistered(address indexed party, bytes32 indexed keyHash);
    event QuoteFilled(
        bytes32 indexed tradeId,
        bytes32 indexed rfqId,
        uint256 indexed roomId,
        address maker,
        address taker,
        bytes32 auditBundleHash
    );
    event ProtocolFeeUpdated(uint16 feeBps, address feeRecipient);

    error InvalidPrecompileAddress();
    error FeeTooHigh();
    error InvalidToken();
    error ZeroAmount();
    error InvalidRecipient();
    error InsufficientBalance();
    error NativeTransferFailed();
    error UnauthorizedTaker();
    error InvalidParty();
    error IdenticalTokens();
    error QuoteExpired();
    error QuoteTtlExceeded();
    error NonceAlreadyUsed();
    error InvalidAuditHash();
    error InsufficientMakerBalance();
    error InsufficientTakerBalance();
    error UnboundPqcKey();
    error InvalidPqcSignature();

    constructor(uint16 initialFeeBps, address initialFeeRecipient, address pqcVerifyAddr_, address pqcKeyStatusAddr_)
        Ownable(msg.sender)
    {
        if (pqcVerifyAddr_ == address(0) || pqcKeyStatusAddr_ == address(0)) {
            revert InvalidPrecompileAddress();
        }
        if (initialFeeBps > MAX_FEE_BPS) revert FeeTooHigh();
        if (initialFeeBps > 0 && initialFeeRecipient == address(0)) revert InvalidRecipient();

        pqcVerifyAddr = pqcVerifyAddr_;
        pqcKeyStatusAddr = pqcKeyStatusAddr_;
        protocolFeeBps = initialFeeBps;
        feeRecipient = initialFeeRecipient;
    }

    /// @notice Updates the protocol fee rate (capped at `MAX_FEE_BPS`) and fee collector address.
    function setProtocolFee(uint16 newFeeBps, address newFeeRecipient) external onlyOwner {
        if (newFeeBps > MAX_FEE_BPS) revert FeeTooHigh();
        if (newFeeBps > 0 && newFeeRecipient == address(0)) revert InvalidRecipient();

        protocolFeeBps = newFeeBps;
        feeRecipient = newFeeRecipient;
        emit ProtocolFeeUpdated(newFeeBps, newFeeRecipient);
    }

    /// @notice Binds an ML-DSA-87 public key hash to `msg.sender` for vault settlement verification.
    function registerDeskPqcKey(bytes calldata pubKey) external {
        if (pubKey.length != PqcLib.ML_DSA_87_PUBKEY_LEN) revert PqcLib.InvalidPubKeyLength();
        bytes32 keyHash = keccak256(pubKey);
        deskPqcKeyHash[msg.sender] = keyHash;
        emit DeskPqcKeyRegistered(msg.sender, keyHash);
    }

    /// @notice Deposits an ERC-20 token into the caller's internal vault balance.
    function deposit(address token, uint256 amount) external nonReentrant {
        if (token == NATIVE_TOKEN) revert InvalidToken();
        if (amount == 0) revert ZeroAmount();

        uint256 balanceBefore = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - balanceBefore;
        if (received == 0) revert ZeroAmount();

        balances[msg.sender][token] += received;
        emit Deposited(msg.sender, token, received);
    }

    /// @notice Deposits native `QOR` (represented by `address(0)`) into the caller's internal vault balance.
    function depositNative() external payable nonReentrant {
        if (msg.value == 0) revert ZeroAmount();
        balances[msg.sender][NATIVE_TOKEN] += msg.value;
        emit Deposited(msg.sender, NATIVE_TOKEN, msg.value);
    }

    /// @notice Withdraws vault funds to an arbitrary recipient address (e.g., stealth exit wallet).
    function withdrawTo(address token, uint256 amount, address recipient) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (recipient == address(0)) revert InvalidRecipient();

        uint256 bal = balances[msg.sender][token];
        if (bal < amount) revert InsufficientBalance();

        balances[msg.sender][token] = bal - amount;
        emit Withdrawn(msg.sender, recipient, token, amount);

        if (token == NATIVE_TOKEN) {
            (bool sent,) = payable(recipient).call{value: amount}("");
            if (!sent) revert NativeTransferFailed();
        } else {
            IERC20(token).safeTransfer(recipient, amount);
        }
    }

    /// @notice Computes the canonical flat ABI-encoded digest committed to by a Maker's ML-DSA-87 signature.
    function quoteHash(Quote calldata q) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                QUOTE_TYPEHASH,
                block.chainid,
                address(this),
                q.rfqId,
                q.roomId,
                q.roomEpoch,
                q.maker,
                q.taker,
                q.makerToken,
                q.makerAmount,
                q.takerToken,
                q.takerAmount,
                q.deadline,
                q.nonce,
                q.inventoryGroupId
            )
        );
    }

    /// @notice Atomically settles a Maker-signed quote inside internal vault balances and anchors the Auditor bundle hash.
    function fillQuote(Quote calldata q, bytes calldata makerSig, bytes calldata makerPubKey, bytes32 auditBundleHash)
        external
        nonReentrant
        returns (bytes32 tradeId)
    {
        if (msg.sender != q.taker) revert UnauthorizedTaker();
        if (q.maker == address(0) || q.taker == address(0)) revert InvalidParty();
        if (q.makerAmount == 0 || q.takerAmount == 0) revert ZeroAmount();
        if (q.makerToken == q.takerToken) revert IdenticalTokens();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp > q.deadline) revert QuoteExpired();
        // forge-lint: disable-next-line(block-timestamp)
        if (q.deadline > block.timestamp + MAX_QUOTE_TTL) revert QuoteTtlExceeded();
        if (usedNonces[q.maker][q.nonce]) revert NonceAlreadyUsed();
        if (auditBundleHash == bytes32(0)) revert InvalidAuditHash();

        bytes32 qHash = quoteHash(q);
        _verifyBoundMlDsa87(q.maker, qHash, makerSig, makerPubKey);

        if (balances[q.maker][q.makerToken] < q.makerAmount) revert InsufficientMakerBalance();
        if (balances[q.taker][q.takerToken] < q.takerAmount) revert InsufficientTakerBalance();

        usedNonces[q.maker][q.nonce] = true;

        uint256 fee = protocolFeeBps == 0 ? 0 : (q.makerAmount * protocolFeeBps) / BPS_DENOMINATOR;
        uint256 takerReceives = q.makerAmount - fee;

        balances[q.maker][q.makerToken] -= q.makerAmount;
        balances[q.taker][q.makerToken] += takerReceives;
        if (fee > 0) {
            balances[feeRecipient][q.makerToken] += fee;
        }
        balances[q.taker][q.takerToken] -= q.takerAmount;
        balances[q.maker][q.takerToken] += q.takerAmount;

        tradeId = keccak256(abi.encode(qHash, auditBundleHash, block.number));
        anchoredAudits[tradeId] = auditBundleHash;

        emit QuoteFilled(tradeId, q.rfqId, q.roomId, q.maker, q.taker, auditBundleHash);
    }

    /// @dev Enforces that `pubKey` is cryptographically bound to `party` (via desk registration or `0x...0a02`)
    ///      before verifying `digest` via fail-closed `0x...0a01`.
    function _verifyBoundMlDsa87(address party, bytes32 digest, bytes calldata sig, bytes calldata pubKey)
        internal
        view
    {
        PqcLib.validateMlDsa87Lengths(sig, pubKey);

        bytes32 providedHash = keccak256(pubKey);
        bytes32 localBoundHash = deskPqcKeyHash[party];
        if (localBoundHash == bytes32(0) || localBoundHash != providedHash) {
            (bool registered, bytes32 regHash) = PqcLib.getRegisteredKeyHash(pqcKeyStatusAddr, party);
            if (!registered || regHash != providedHash) {
                revert UnboundPqcKey();
            }
        }

        if (!PqcLib.verifyMlDsa87(pqcVerifyAddr, digest, sig, pubKey)) {
            revert InvalidPqcSignature();
        }
    }
}
