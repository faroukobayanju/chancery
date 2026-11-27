// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {PqcLib} from "./libraries/PqcLib.sol";

/// @title QoreDarkDesk
/// @notice Pre-funded confidential OTC vault with fail-closed ML-DSA-87 DvP settlement,
///         non-griefable Maker bond slashing, Institutional RWA Desk Rooms, and audit anchoring.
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

    struct Room {
        address admin;
        bool isInstitutional;
        bytes32 auditorKemKeyHash;
        uint64 epoch;
        bool active;
    }

    struct TakerStats {
        uint64 settledFills;
        uint64 trancheAborts;
        uint256 settledNotional;
    }

    struct BondWithdrawalRequest {
        uint256 amount;
        uint64 unlockTime;
    }

    struct TrancheEscrow {
        address maker;
        address taker;
        address makerToken;
        address takerToken;
        address takerStealthRecipient;
        address makerStealthRecipient;
        uint256[] makerChunks;
        uint256[] takerChunks;
        uint64 minBlockInterval;
        uint64 lastReleaseBlock;
        uint8 releasedCount;
    }

    struct NetDelta {
        address token;
        address from;
        address to;
        uint256 amount;
    }

    struct ConsumedQuoteRef {
        address maker;
        uint64 nonce;
        uint64 inventoryGroupId;
    }

    struct NettedEpochBatch {
        bytes32 batchId;
        uint256 roomId;
        uint64 roomEpoch;
        address partyA;
        address partyB;
        uint64 deadline;
        uint64 nonce;
        uint32 fillCount;
        bytes32 auditBundleHash;
        NetDelta[] deltas;
        ConsumedQuoteRef[] consumedQuotes;
    }

    address public constant NATIVE_TOKEN = address(0);
    uint64 public constant MAX_QUOTE_TTL = 300;
    uint64 public constant BOND_WITHDRAW_COOLDOWN = 360;
    uint16 public constant MAX_FEE_BPS = 100;
    uint16 public constant SLASH_BPS = 500;
    uint16 public constant SLASH_TAKER_SHARE_BPS = 5000;
    uint8 public constant MIN_TRANCHES = 2;
    uint8 public constant MAX_TRANCHES = 5;
    uint64 public constant MAX_TRANCHE_BLOCK_INTERVAL = 1000;
    uint8 public constant MAX_NETTED_DELTAS = 16;
    uint32 public constant MIN_NETTED_FILLS = 2;
    uint32 public constant MAX_NETTED_FILLS = 64;
    uint256 private constant BPS_DENOMINATOR = 10_000;

    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "Quote(bytes32 rfqId,uint256 roomId,uint64 roomEpoch,address maker,address taker,address makerToken,uint256 makerAmount,address takerToken,uint256 takerAmount,uint64 deadline,uint64 nonce,uint64 inventoryGroupId)"
    );
    bytes32 public constant NET_DELTA_TYPEHASH =
        keccak256("NetDelta(address token,address from,address to,uint256 amount)");
    bytes32 public constant CONSUMED_QUOTE_REF_TYPEHASH =
        keccak256("ConsumedQuoteRef(address maker,uint64 nonce,uint64 inventoryGroupId)");
    bytes32 public constant NETTED_BATCH_TYPEHASH = keccak256(
        "NettedEpochBatch(uint256 chainId,address desk,bytes32 batchId,uint256 roomId,uint64 roomEpoch,address partyA,address partyB,bytes32 deltasHash,bytes32 consumedQuotesHash,uint32 fillCount,uint64 nonce,uint64 deadline,bytes32 auditBundleHash)"
    );

    address public immutable pqcVerifyAddr;
    address public immutable pqcKeyStatusAddr;

    uint16 public protocolFeeBps;
    address public feeRecipient;
    uint256 public nextRoomId;

    mapping(address user => mapping(address token => uint256 balance)) public balances;
    mapping(address maker => mapping(uint64 nonce => bool used)) public usedNonces;
    mapping(bytes32 tradeId => bytes32 auditBundleHash) public anchoredAudits;
    mapping(address party => bytes32 keyHash) public deskPqcKeyHash;
    mapping(address party => bytes32 prevKeyHash) public previousDeskPqcKeyHash;
    mapping(address party => uint64 validUntil) public previousDeskPqcKeyValidUntil;

    mapping(uint256 roomId => Room room) public rooms;
    mapping(uint256 roomId => mapping(address member => bool allowed)) public roomMembers;
    mapping(address maker => mapping(uint64 inventoryGroupId => bool consumed)) public groupConsumed;
    mapping(address maker => mapping(address bondToken => uint256 bondAmount)) public makerBonds;
    mapping(address maker => mapping(address bondToken => BondWithdrawalRequest request)) public bondWithdrawals;
    mapping(address taker => TakerStats stats) public takerStats;
    mapping(address maker => mapping(address stealthRecipient => bool authorized)) public makerStealthRecipients;
    mapping(bytes32 escrowId => TrancheEscrow escrow) public trancheEscrows;
    mapping(bytes32 batchId => bool settled) public settledNettedBatches;
    mapping(address party => mapping(uint64 nonce => bool used)) public usedNettedNonces;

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
    event RoomCreated(uint256 indexed roomId, address indexed admin, bool isInstitutional, bytes32 auditorKemKeyHash);
    event RoomMemberUpdated(uint256 indexed roomId, address indexed member, bool allowed);
    event RoomEpochRotated(uint256 indexed roomId, uint64 newEpoch);
    event MakerBondPosted(address indexed maker, address indexed bondToken, uint256 amount);
    event BondWithdrawalRequested(address indexed maker, address indexed bondToken, uint256 amount, uint64 unlockTime);
    event BondWithdrawalExecuted(address indexed maker, address indexed bondToken, uint256 amount);
    event MakerSlashed(
        bytes32 indexed quoteHash,
        address indexed maker,
        address indexed taker,
        address bondToken,
        uint256 slashedAmount,
        uint256 takerCompensation,
        uint256 treasuryShare
    );
    event MakerStealthRecipientUpdated(address indexed maker, address indexed stealthRecipient, bool authorized);
    event TrancheEscrowOpened(
        bytes32 indexed escrowId,
        bytes32 indexed rfqId,
        uint256 indexed roomId,
        address maker,
        address taker,
        uint8 chunkCount,
        uint64 minBlockInterval,
        bytes32 auditBundleHash
    );
    event TrancheReleased(
        bytes32 indexed escrowId,
        uint8 indexed trancheIndex,
        uint8 releasedCount,
        uint8 totalTranches,
        address indexed caller
    );
    event TrancheFallbackCredited(bytes32 indexed escrowId, address indexed recipient, uint256 amount);
    event NettedEpochSettled(
        bytes32 indexed batchId,
        uint256 indexed roomId,
        address indexed partyA,
        address partyB,
        uint32 fillCount,
        uint8 deltaCount,
        bytes32 auditBundleHash
    );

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
    error RoomInactive();
    error UnauthorizedRoomAdmin();
    error NotRoomMember();
    error StaleRoomEpoch();
    error PqcKeyNotRegistered();
    error GroupAlreadyConsumed();
    error InsufficientBond();
    error NoPendingBondWithdrawal();
    error CooldownActive();
    error KeyRotationCooldownActive();
    error MakerNotInDefault();
    error NoSlashableBond();
    error UnauthorizedMakerStealthRecipient();
    error InvalidTrancheConfig();
    error EscrowNotFound();
    error EscrowAlreadyCompleted();
    error IntervalNotElapsed();
    error InvalidNettedBatch();
    error InvalidNettedDelta();
    error InvalidConsumedQuotesCount();
    error InvalidConsumedQuoteMaker();
    error BatchAlreadySettled();
    error DuplicateNettedToken();
    error UnauthorizedCaller();
    error DeadlineTooFar();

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

        // Room 0 is permanently the permissionless Open Room.
        rooms[0] =
            Room({admin: address(0), isInstitutional: false, auditorKemKeyHash: bytes32(0), epoch: 0, active: true});
        nextRoomId = 1;
    }

    /// @notice Updates the protocol fee rate (capped at `MAX_FEE_BPS`) and fee collector address.
    function setProtocolFee(uint16 newFeeBps, address newFeeRecipient) external onlyOwner {
        if (newFeeBps > MAX_FEE_BPS) revert FeeTooHigh();
        if (newFeeBps > 0 && newFeeRecipient == address(0)) revert InvalidRecipient();

        protocolFeeBps = newFeeBps;
        feeRecipient = newFeeRecipient;
        emit ProtocolFeeUpdated(newFeeBps, newFeeRecipient);
    }

    /// @notice Creates a new Desk Room (`roomId >= 1`), optionally gated by PQC registration, allowlist, and rotating epoch.
    function createRoom(bool isInstitutional, bytes32 auditorKemKeyHash, address[] calldata initialMembers)
        external
        returns (uint256 roomId)
    {
        roomId = nextRoomId++;
        rooms[roomId] = Room({
            admin: msg.sender,
            isInstitutional: isInstitutional,
            auditorKemKeyHash: auditorKemKeyHash,
            epoch: 1,
            active: true
        });
        emit RoomCreated(roomId, msg.sender, isInstitutional, auditorKemKeyHash);

        uint256 len = initialMembers.length;
        for (uint256 i = 0; i < len; ++i) {
            address member = initialMembers[i];
            if (member != address(0)) {
                roomMembers[roomId][member] = true;
                emit RoomMemberUpdated(roomId, member, true);
            }
        }
    }

    /// @notice Adds or revokes a Room member; revoking (`allowed == false`) immediately rotates `rooms[roomId].epoch`.
    function setRoomMember(uint256 roomId, address member, bool allowed) external {
        if (roomId == 0 || !rooms[roomId].active) revert RoomInactive();
        if (msg.sender != rooms[roomId].admin) revert UnauthorizedRoomAdmin();
        if (member == address(0)) revert InvalidParty();

        roomMembers[roomId][member] = allowed;
        emit RoomMemberUpdated(roomId, member, allowed);

        if (!allowed) {
            uint64 newEpoch = ++rooms[roomId].epoch;
            emit RoomEpochRotated(roomId, newEpoch);
        }
    }

    /// @notice Binds an ML-DSA-87 public key hash to `msg.sender`; rotating preserves the previous key hash
    ///         for `BOND_WITHDRAW_COOLDOWN` so Makers cannot evade slashing by rotating keys.
    function registerDeskPqcKey(bytes calldata pubKey) external {
        if (pubKey.length != PqcLib.ML_DSA_87_PUBKEY_LEN) revert PqcLib.InvalidPubKeyLength();
        bytes32 newHash = keccak256(pubKey);
        bytes32 oldHash = deskPqcKeyHash[msg.sender];

        if (oldHash != bytes32(0) && newHash != oldHash) {
            uint64 prevValidUntil = previousDeskPqcKeyValidUntil[msg.sender];
            // forge-lint: disable-next-line(block-timestamp)
            if (prevValidUntil != 0 && block.timestamp <= prevValidUntil) revert KeyRotationCooldownActive();
            previousDeskPqcKeyHash[msg.sender] = oldHash;
            // forge-lint: disable-next-line(block-timestamp)
            previousDeskPqcKeyValidUntil[msg.sender] = uint64(block.timestamp) + BOND_WITHDRAW_COOLDOWN;
        }

        deskPqcKeyHash[msg.sender] = newHash;
        emit DeskPqcKeyRegistered(msg.sender, newHash);
    }

    /// @notice Deposits an ERC-20 token into the caller's internal vault balance.
    function deposit(address token, uint256 amount) external nonReentrant {
        uint256 received = _safeTransferIn(token, amount);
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

        _transferOut(token, recipient, amount);
    }

    /// @notice Posts an ERC-20 Maker slashable bond for `bondToken`.
    function postMakerBond(address bondToken, uint256 amount) external nonReentrant {
        uint256 received = _safeTransferIn(bondToken, amount);
        makerBonds[msg.sender][bondToken] += received;
        emit MakerBondPosted(msg.sender, bondToken, received);
    }

    /// @notice Posts a native `QOR` (`address(0)`) Maker slashable bond.
    function postMakerBondNative() external payable nonReentrant {
        if (msg.value == 0) revert ZeroAmount();
        makerBonds[msg.sender][NATIVE_TOKEN] += msg.value;
        emit MakerBondPosted(msg.sender, NATIVE_TOKEN, msg.value);
    }

    /// @notice Initiates a time-locked Maker bond withdrawal (`BOND_WITHDRAW_COOLDOWN = 360s > MAX_QUOTE_TTL`).
    function requestBondWithdrawal(address bondToken, uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        if (amount > makerBonds[msg.sender][bondToken]) revert InsufficientBond();

        // forge-lint: disable-next-line(block-timestamp)
        uint64 unlockTime = uint64(block.timestamp) + BOND_WITHDRAW_COOLDOWN;
        bondWithdrawals[msg.sender][bondToken] = BondWithdrawalRequest({amount: amount, unlockTime: unlockTime});
        emit BondWithdrawalRequested(msg.sender, bondToken, amount, unlockTime);
    }

    /// @notice Completes a pending Maker bond withdrawal once `BOND_WITHDRAW_COOLDOWN` has elapsed.
    function executeBondWithdrawal(address bondToken) external nonReentrant {
        BondWithdrawalRequest memory req = bondWithdrawals[msg.sender][bondToken];
        if (req.amount == 0) revert NoPendingBondWithdrawal();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < req.unlockTime) revert CooldownActive();

        uint256 currentBond = makerBonds[msg.sender][bondToken];
        uint256 payout = req.amount < currentBond ? req.amount : currentBond;
        if (payout == 0) revert InsufficientBond();

        delete bondWithdrawals[msg.sender][bondToken];
        makerBonds[msg.sender][bondToken] = currentBond - payout;
        emit BondWithdrawalExecuted(msg.sender, bondToken, payout);

        _transferOut(bondToken, msg.sender, payout);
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

    /// @notice Authorizes or revokes a stealth recipient address to receive Maker proceeds in `openTrancheEscrow`.
    function setMakerStealthRecipient(address stealthRecipient, bool authorized) external {
        if (stealthRecipient == address(0)) revert InvalidRecipient();
        makerStealthRecipients[msg.sender][stealthRecipient] = authorized;
        emit MakerStealthRecipientUpdated(msg.sender, stealthRecipient, authorized);
    }

    /// @notice Atomically settles a Maker-signed quote inside internal vault balances and anchors the Auditor bundle hash.
    function fillQuote(Quote calldata q, bytes calldata makerSig, bytes calldata makerPubKey, bytes32 auditBundleHash)
        external
        nonReentrant
        returns (bytes32 tradeId)
    {
        uint256 takerReceives;
        (tradeId, takerReceives) = _consumeQuoteAndLockFee(q, makerSig, makerPubKey, auditBundleHash);

        balances[q.taker][q.makerToken] += takerReceives;
        balances[q.maker][q.takerToken] += q.takerAmount;

        emit QuoteFilled(tradeId, q.rfqId, q.roomId, q.maker, q.taker, auditBundleHash);
    }

    /// @notice Locks both counterparties' vault liquidity upfront for unequal time-spaced stealth tranche delivery.
    function openTrancheEscrow(
        Quote calldata q,
        bytes calldata makerSig,
        bytes calldata makerPubKey,
        bytes32 auditBundleHash,
        address takerStealthRecipient,
        address makerStealthRecipient,
        uint16[] calldata chunkBps,
        uint64 minBlockInterval
    ) external nonReentrant returns (bytes32 escrowId) {
        _validateQuoteEnvelope(q);
        if (auditBundleHash == bytes32(0)) revert InvalidAuditHash();
        if (takerStealthRecipient == address(0) || makerStealthRecipient == address(0)) revert InvalidRecipient();
        if (makerStealthRecipient != q.maker && !makerStealthRecipients[q.maker][makerStealthRecipient]) {
            revert UnauthorizedMakerStealthRecipient();
        }
        _validateTrancheParams(chunkBps, minBlockInterval);

        uint256 netMakerAmount;
        (escrowId, netMakerAmount) = _consumeQuoteAndLockFee(q, makerSig, makerPubKey, auditBundleHash);

        (uint256[] memory makerChunks, uint256[] memory takerChunks) =
            _buildTrancheChunks(netMakerAmount, q.takerAmount, chunkBps);

        TrancheEscrow storage e = trancheEscrows[escrowId];
        e.maker = q.maker;
        e.taker = q.taker;
        e.makerToken = q.makerToken;
        e.takerToken = q.takerToken;
        e.takerStealthRecipient = takerStealthRecipient;
        e.makerStealthRecipient = makerStealthRecipient;
        e.makerChunks = makerChunks;
        e.takerChunks = takerChunks;
        e.minBlockInterval = minBlockInterval;
        e.lastReleaseBlock = uint64(block.number);
        e.releasedCount = 0;

        emit TrancheEscrowOpened(
            escrowId, q.rfqId, q.roomId, q.maker, q.taker, uint8(chunkBps.length), minBlockInterval, auditBundleHash
        );
    }

    /// @notice Permissionlessly cranks the next scheduled tranche payout once `minBlockInterval` blocks have elapsed.
    function releaseTranche(bytes32 escrowId) external nonReentrant {
        TrancheEscrow storage e = trancheEscrows[escrowId];
        if (e.maker == address(0)) revert EscrowNotFound();

        uint8 totalTranches = uint8(e.makerChunks.length);
        uint8 idx = e.releasedCount;
        if (idx >= totalTranches) revert EscrowAlreadyCompleted();
        if (block.number < uint256(e.lastReleaseBlock) + uint256(e.minBlockInterval)) {
            revert IntervalNotElapsed();
        }

        uint8 newReleasedCount = idx + 1;
        e.releasedCount = newReleasedCount;
        e.lastReleaseBlock = uint64(block.number);

        uint256 makerOut = e.makerChunks[idx];
        uint256 takerOut = e.takerChunks[idx];
        address makerToken = e.makerToken;
        address takerToken = e.takerToken;
        address takerStealth = e.takerStealthRecipient;
        address makerStealth = e.makerStealthRecipient;

        emit TrancheReleased(escrowId, idx, newReleasedCount, totalTranches, msg.sender);

        _transferTrancheOut(escrowId, makerToken, takerStealth, makerOut);
        _transferTrancheOut(escrowId, takerToken, makerStealth, takerOut);
    }

    /// @notice Returns the full `TrancheEscrow` struct including dynamic `makerChunks` and `takerChunks` arrays.
    function getTrancheEscrow(bytes32 escrowId) external view returns (TrancheEscrow memory) {
        return trancheEscrows[escrowId];
    }

    /// @notice Computes the canonical domain-separated digest co-signed by both parties for a netted epoch batch.
    function nettedBatchHash(NettedEpochBatch calldata batch) public view returns (bytes32) {
        uint256 len = batch.deltas.length;
        bytes32[] memory deltaHashes = new bytes32[](len);
        for (uint256 i = 0; i < len; ++i) {
            NetDelta calldata d = batch.deltas[i];
            deltaHashes[i] = keccak256(abi.encode(NET_DELTA_TYPEHASH, d.token, d.from, d.to, d.amount));
        }
        bytes32 deltasHash = keccak256(abi.encodePacked(deltaHashes));

        uint256 refLen = batch.consumedQuotes.length;
        bytes32[] memory refHashes = new bytes32[](refLen);
        for (uint256 i = 0; i < refLen; ++i) {
            ConsumedQuoteRef calldata r = batch.consumedQuotes[i];
            refHashes[i] = keccak256(abi.encode(CONSUMED_QUOTE_REF_TYPEHASH, r.maker, r.nonce, r.inventoryGroupId));
        }
        bytes32 consumedQuotesHash = keccak256(abi.encodePacked(refHashes));

        return keccak256(
            abi.encode(
                NETTED_BATCH_TYPEHASH,
                block.chainid,
                address(this),
                batch.batchId,
                batch.roomId,
                batch.roomEpoch,
                batch.partyA,
                batch.partyB,
                deltasHash,
                consumedQuotesHash,
                batch.fillCount,
                batch.nonce,
                batch.deadline,
                batch.auditBundleHash
            )
        );
    }

    /// @notice Atomically clears a bilateral multi-fill epoch using only compressed net token deltas
    ///         co-signed via ML-DSA-87 by both `partyA` and `partyB`.
    function settleNettedEpoch(
        NettedEpochBatch calldata batch,
        bytes calldata sigA,
        bytes calldata pubKeyA,
        bytes calldata sigB,
        bytes calldata pubKeyB
    ) external nonReentrant {
        _validateNettedBatch(batch);
        _validateRoomAndEligibility(batch.roomId, batch.roomEpoch, batch.partyA, batch.partyB);

        bytes32 bHash = nettedBatchHash(batch);
        _verifyBoundMlDsa87(batch.partyA, bHash, sigA, pubKeyA);
        _verifyBoundMlDsa87(batch.partyB, bHash, sigB, pubKeyB);

        uint256 deltaLen = batch.deltas.length;
        for (uint256 i = 0; i < deltaLen; ++i) {
            NetDelta calldata d = batch.deltas[i];
            if (balances[d.from][d.token] < d.amount) revert InsufficientBalance();
        }

        settledNettedBatches[batch.batchId] = true;
        usedNettedNonces[batch.partyA][batch.nonce] = true;
        usedNettedNonces[batch.partyB][batch.nonce] = true;
        anchoredAudits[batch.batchId] = batch.auditBundleHash;

        uint256 refLen = batch.consumedQuotes.length;
        for (uint256 i = 0; i < refLen; ++i) {
            ConsumedQuoteRef calldata r = batch.consumedQuotes[i];
            usedNonces[r.maker][r.nonce] = true;
            if (r.inventoryGroupId != 0) {
                groupConsumed[r.maker][r.inventoryGroupId] = true;
            }
        }

        uint256 partyAOutgoing = 0;
        for (uint256 i = 0; i < deltaLen; ++i) {
            NetDelta calldata d = batch.deltas[i];
            balances[d.from][d.token] -= d.amount;
            uint256 fee = protocolFeeBps == 0 ? 0 : _mulBps(d.amount, protocolFeeBps);
            if (fee > 0) {
                balances[feeRecipient][d.token] += fee;
            }
            balances[d.to][d.token] += (d.amount - fee);
            if (d.from == batch.partyA) {
                partyAOutgoing += d.amount;
            }
        }

        takerStats[batch.partyA].settledFills += batch.fillCount;
        takerStats[batch.partyA].settledNotional += partyAOutgoing;

        emit NettedEpochSettled(
            batch.batchId,
            batch.roomId,
            batch.partyA,
            batch.partyB,
            batch.fillCount,
            // casting to 'uint8' is safe because deltaLen <= MAX_NETTED_DELTAS (16)
            // forge-lint: disable-next-line(unsafe-typecast)
            uint8(deltaLen),
            batch.auditBundleHash
        );
    }

    /// @notice Slashes a Maker's bond when they pull vault liquidity before quote expiry without filling any
    ///         sibling quote in the same `inventoryGroupId`.
    function slashMakerDefault(Quote calldata q, bytes calldata makerSig, bytes calldata makerPubKey)
        external
        nonReentrant
        returns (uint256 slashedAmount)
    {
        _validateQuoteEnvelope(q);
        if (q.inventoryGroupId != 0 && groupConsumed[q.maker][q.inventoryGroupId]) {
            revert GroupAlreadyConsumed();
        }
        _validateRoomForSlash(q.roomId, q.roomEpoch, q.taker);

        bytes32 qHash = quoteHash(q);
        _verifyBoundMlDsa87ForSlash(q.maker, qHash, makerSig, makerPubKey);

        if (balances[q.taker][q.takerToken] < q.takerAmount) revert InsufficientBalance();
        if (balances[q.maker][q.makerToken] >= q.makerAmount) revert MakerNotInDefault();

        uint256 availableBond = makerBonds[q.maker][q.makerToken];
        if (availableBond == 0) revert NoSlashableBond();

        uint256 penalty = _mulBps(q.makerAmount, SLASH_BPS);
        if (penalty == 0) penalty = 1;
        slashedAmount = penalty < availableBond ? penalty : availableBond;

        uint256 takerCompensation = _mulBps(slashedAmount, SLASH_TAKER_SHARE_BPS);
        if (takerCompensation == 0) takerCompensation = 1;
        uint256 treasuryShare = slashedAmount - takerCompensation;

        usedNonces[q.maker][q.nonce] = true;
        uint256 remainingBond = availableBond - slashedAmount;
        makerBonds[q.maker][q.makerToken] = remainingBond;

        BondWithdrawalRequest storage pendingWithdraw = bondWithdrawals[q.maker][q.makerToken];
        if (pendingWithdraw.amount > remainingBond) {
            pendingWithdraw.amount = remainingBond;
        }

        balances[q.taker][q.makerToken] += takerCompensation;
        if (treasuryShare > 0) {
            address treasury = feeRecipient != address(0) ? feeRecipient : owner();
            balances[treasury][q.makerToken] += treasuryShare;
        }
        emit MakerSlashed(qHash, q.maker, q.taker, q.makerToken, slashedAmount, takerCompensation, treasuryShare);
    }

    /// @dev Overflow-free `floor(amount * bps / BPS_DENOMINATOR)` for `bps <= BPS_DENOMINATOR`.
    function _mulBps(uint256 amount, uint16 bps) internal pure returns (uint256) {
        // forge-lint: disable-next-line(divide-before-multiply)
        return (amount / BPS_DENOMINATOR) * bps + ((amount % BPS_DENOMINATOR) * bps) / BPS_DENOMINATOR;
    }

    function _safeTransferIn(address token, uint256 amount) internal returns (uint256 received) {
        if (token == NATIVE_TOKEN) revert InvalidToken();
        if (amount == 0) revert ZeroAmount();

        uint256 balanceBefore = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        received = IERC20(token).balanceOf(address(this)) - balanceBefore;
        if (received == 0) revert ZeroAmount();
    }

    function _transferOut(address token, address recipient, uint256 amount) internal {
        if (token == NATIVE_TOKEN) {
            (bool sent,) = payable(recipient).call{value: amount}("");
            if (!sent) revert NativeTransferFailed();
        } else {
            IERC20(token).safeTransfer(recipient, amount);
        }
    }

    function _transferTrancheOut(bytes32 escrowId, address token, address recipient, uint256 amount) internal {
        if (token == NATIVE_TOKEN) {
            (bool ok,) = payable(recipient).call{value: amount, gas: 30_000}("");
            if (!ok) {
                balances[recipient][NATIVE_TOKEN] += amount;
                emit TrancheFallbackCredited(escrowId, recipient, amount);
            }
        } else {
            IERC20(token).safeTransfer(recipient, amount);
        }
    }

    function _validateTrancheParams(uint16[] calldata chunkBps, uint64 minBlockInterval) internal pure {
        uint256 count = chunkBps.length;
        if (count < MIN_TRANCHES || count > MAX_TRANCHES) revert InvalidTrancheConfig();
        if (minBlockInterval < 1 || minBlockInterval > MAX_TRANCHE_BLOCK_INTERVAL) revert InvalidTrancheConfig();

        uint256 bpsSum = 0;
        for (uint256 i = 0; i < count; ++i) {
            if (chunkBps[i] == 0) revert InvalidTrancheConfig();
            bpsSum += chunkBps[i];
        }
        if (bpsSum != BPS_DENOMINATOR) revert InvalidTrancheConfig();
    }

    function _buildTrancheChunks(uint256 netMakerAmount, uint256 takerAmount, uint16[] calldata chunkBps)
        internal
        pure
        returns (uint256[] memory makerChunks, uint256[] memory takerChunks)
    {
        uint256 count = chunkBps.length;
        makerChunks = new uint256[](count);
        takerChunks = new uint256[](count);

        uint256 makerAllocated = 0;
        uint256 takerAllocated = 0;
        for (uint256 i = 0; i < count - 1; ++i) {
            uint256 mChunk = _mulBps(netMakerAmount, chunkBps[i]);
            uint256 tChunk = _mulBps(takerAmount, chunkBps[i]);
            if (mChunk == 0 || tChunk == 0) revert ZeroAmount();
            makerChunks[i] = mChunk;
            takerChunks[i] = tChunk;
            makerAllocated += mChunk;
            takerAllocated += tChunk;
        }

        uint256 lastMaker = netMakerAmount - makerAllocated;
        uint256 lastTaker = takerAmount - takerAllocated;
        if (lastMaker == 0 || lastTaker == 0) revert ZeroAmount();
        makerChunks[count - 1] = lastMaker;
        takerChunks[count - 1] = lastTaker;
    }

    function _consumeQuoteAndLockFee(
        Quote calldata q,
        bytes calldata makerSig,
        bytes calldata makerPubKey,
        bytes32 auditBundleHash
    ) internal returns (bytes32 settlementId, uint256 netMakerAmount) {
        _validateQuoteEnvelope(q);
        if (auditBundleHash == bytes32(0)) revert InvalidAuditHash();
        if (q.inventoryGroupId != 0 && groupConsumed[q.maker][q.inventoryGroupId]) {
            revert GroupAlreadyConsumed();
        }
        _validateRoomAndEligibility(q.roomId, q.roomEpoch, q.maker, q.taker);

        bytes32 qHash = quoteHash(q);
        _verifyBoundMlDsa87(q.maker, qHash, makerSig, makerPubKey);

        if (balances[q.maker][q.makerToken] < q.makerAmount) revert InsufficientMakerBalance();
        if (balances[q.taker][q.takerToken] < q.takerAmount) revert InsufficientTakerBalance();

        usedNonces[q.maker][q.nonce] = true;
        if (q.inventoryGroupId != 0) {
            groupConsumed[q.maker][q.inventoryGroupId] = true;
        }

        uint256 fee = protocolFeeBps == 0 ? 0 : _mulBps(q.makerAmount, protocolFeeBps);
        netMakerAmount = q.makerAmount - fee;

        balances[q.maker][q.makerToken] -= q.makerAmount;
        if (fee > 0) {
            balances[feeRecipient][q.makerToken] += fee;
        }
        balances[q.taker][q.takerToken] -= q.takerAmount;

        takerStats[q.taker].settledFills += 1;
        takerStats[q.taker].settledNotional += q.takerAmount;

        settlementId = keccak256(abi.encode(qHash, auditBundleHash, block.number));
        anchoredAudits[settlementId] = auditBundleHash;
    }

    function _validateQuoteEnvelope(Quote calldata q) internal view {
        if (msg.sender != q.taker) revert UnauthorizedTaker();
        if (q.maker == address(0) || q.taker == address(0) || q.maker == q.taker) revert InvalidParty();
        if (q.makerAmount == 0 || q.takerAmount == 0) revert ZeroAmount();
        if (q.makerToken == q.takerToken) revert IdenticalTokens();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp > q.deadline) revert QuoteExpired();
        // forge-lint: disable-next-line(block-timestamp)
        if (q.deadline > block.timestamp + MAX_QUOTE_TTL) revert QuoteTtlExceeded();
        if (usedNonces[q.maker][q.nonce]) revert NonceAlreadyUsed();
    }

    function _validateNettedBatch(NettedEpochBatch calldata batch) internal view {
        if (batch.partyA == address(0) || batch.partyB == address(0) || batch.partyA == batch.partyB) {
            revert InvalidParty();
        }
        if (msg.sender != batch.partyA && msg.sender != batch.partyB) revert UnauthorizedCaller();

        uint256 deltaLen = batch.deltas.length;
        if (
            batch.batchId == bytes32(0) || batch.fillCount < MIN_NETTED_FILLS || batch.fillCount > MAX_NETTED_FILLS
                || deltaLen == 0 || deltaLen > MAX_NETTED_DELTAS
        ) {
            revert InvalidNettedBatch();
        }
        if (batch.consumedQuotes.length != batch.fillCount) revert InvalidConsumedQuotesCount();
        if (batch.auditBundleHash == bytes32(0)) revert InvalidAuditHash();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp > batch.deadline) revert QuoteExpired();
        // forge-lint: disable-next-line(block-timestamp)
        if (batch.deadline > block.timestamp + MAX_QUOTE_TTL) revert DeadlineTooFar();
        if (settledNettedBatches[batch.batchId] || anchoredAudits[batch.batchId] != bytes32(0)) {
            revert BatchAlreadySettled();
        }
        if (usedNettedNonces[batch.partyA][batch.nonce] || usedNettedNonces[batch.partyB][batch.nonce]) {
            revert NonceAlreadyUsed();
        }

        for (uint256 i = 0; i < deltaLen; ++i) {
            NetDelta calldata d = batch.deltas[i];
            if (d.amount == 0) revert ZeroAmount();
            if (!((d.from == batch.partyA && d.to == batch.partyB) || (d.from == batch.partyB && d.to == batch.partyA)))
            {
                revert InvalidNettedDelta();
            }
            for (uint256 j = 0; j < i; ++j) {
                if (batch.deltas[j].token == d.token) revert DuplicateNettedToken();
            }
        }

        uint256 refLen = batch.consumedQuotes.length;
        for (uint256 i = 0; i < refLen; ++i) {
            ConsumedQuoteRef calldata r = batch.consumedQuotes[i];
            if (r.maker != batch.partyA && r.maker != batch.partyB) revert InvalidConsumedQuoteMaker();
            if (usedNonces[r.maker][r.nonce]) revert NonceAlreadyUsed();
            if (r.inventoryGroupId != 0 && groupConsumed[r.maker][r.inventoryGroupId]) {
                revert GroupAlreadyConsumed();
            }
            for (uint256 j = 0; j < i; ++j) {
                ConsumedQuoteRef calldata prev = batch.consumedQuotes[j];
                if (prev.maker == r.maker && prev.nonce == r.nonce) revert NonceAlreadyUsed();
                if (
                    r.inventoryGroupId != 0 && prev.maker == r.maker
                        && prev.inventoryGroupId == r.inventoryGroupId
                ) {
                    revert GroupAlreadyConsumed();
                }
            }
        }
    }

    function _validateRoomAndEligibility(uint256 roomId, uint64 roomEpoch, address maker, address taker) internal view {
        Room storage room = rooms[roomId];
        if (!room.active) revert RoomInactive();

        if (room.isInstitutional) {
            if (!roomMembers[roomId][maker] || !roomMembers[roomId][taker]) revert NotRoomMember();
            if (roomEpoch != room.epoch) revert StaleRoomEpoch();
            if (!PqcLib.isQuantumReady(pqcKeyStatusAddr, maker) || !PqcLib.isQuantumReady(pqcKeyStatusAddr, taker)) {
                revert PqcKeyNotRegistered();
            }
        }
    }

    function _validateRoomForSlash(uint256 roomId, uint64 roomEpoch, address taker) internal view {
        Room storage room = rooms[roomId];
        if (!room.active) revert RoomInactive();

        if (room.isInstitutional) {
            if (!roomMembers[roomId][taker]) revert NotRoomMember();
            if (roomEpoch == 0 || roomEpoch > room.epoch) revert StaleRoomEpoch();
            if (!PqcLib.isQuantumReady(pqcKeyStatusAddr, taker)) {
                revert PqcKeyNotRegistered();
            }
        }
    }

    /// @dev Enforces that `pubKey` is currently bound to `party` (via desk registration or `0x...0a02`)
    ///      before verifying `digest` via fail-closed `0x...0a01`.
    function _verifyBoundMlDsa87(address party, bytes32 digest, bytes calldata sig, bytes calldata pubKey)
        internal
        view
    {
        _verifyBoundMlDsa87WithAllowance(party, digest, sig, pubKey, false);
    }

    /// @dev Allows slashing against a Maker's current desk key, recently rotated desk key within
    ///      `BOND_WITHDRAW_COOLDOWN`, or on-chain `0x...0a02` key.
    function _verifyBoundMlDsa87ForSlash(address party, bytes32 digest, bytes calldata sig, bytes calldata pubKey)
        internal
        view
    {
        _verifyBoundMlDsa87WithAllowance(party, digest, sig, pubKey, true);
    }

    function _verifyBoundMlDsa87WithAllowance(
        address party,
        bytes32 digest,
        bytes calldata sig,
        bytes calldata pubKey,
        bool allowPreviousDeskKey
    ) private view {
        PqcLib.validateMlDsa87Lengths(sig, pubKey);

        bytes32 providedHash = keccak256(pubKey);
        bool bound = deskPqcKeyHash[party] == providedHash;

        if (!bound && allowPreviousDeskKey) {
            if (
                // forge-lint: disable-next-line(block-timestamp)
                block.timestamp <= previousDeskPqcKeyValidUntil[party] && previousDeskPqcKeyHash[party] == providedHash
            ) {
                bound = true;
            }
        }

        if (!bound) {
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
