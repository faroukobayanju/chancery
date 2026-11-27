// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {PqcLib} from "../src/libraries/PqcLib.sol";
import {QoreDarkDesk} from "../src/QoreDarkDesk.sol";
import {MockPqcVerify, MockPqcKeyStatus, MockERC20} from "../src/mocks/MockPqcPrecompiles.sol";

contract ReentrantNativeDrainer {
    QoreDarkDesk public immutable desk;
    address public immutable token;
    bool public attacked;

    constructor(QoreDarkDesk desk_) {
        desk = desk_;
        token = desk_.NATIVE_TOKEN();
    }

    function attackDepositAndWithdraw() external payable {
        desk.depositNative{value: msg.value}();
        desk.withdrawTo(token, msg.value, address(this));
    }

    receive() external payable {
        if (!attacked) {
            attacked = true;
            desk.withdrawTo(token, msg.value, address(this));
        }
    }
}

contract QoreDarkDeskCoreTest is Test {
    MockPqcVerify internal mockVerify;
    MockPqcKeyStatus internal mockKeyStatus;
    MockERC20 internal fUsd;
    MockERC20 internal fEth;
    QoreDarkDesk internal desk;

    address internal owner = address(this);
    address internal feeCollector = makeAddr("feeCollector");
    address internal maker = makeAddr("maker");
    address internal taker = makeAddr("taker");
    address internal stealth = makeAddr("stealthRecipient");
    address internal attacker = makeAddr("attacker");

    bytes internal makerPubKey;
    bytes internal attackerPubKey;

    function setUp() public {
        vm.warp(1_700_000_000);

        mockVerify = new MockPqcVerify();
        mockKeyStatus = new MockPqcKeyStatus();
        fUsd = new MockERC20("Fest USD", "fUSD", 6);
        fEth = new MockERC20("Fest ETH", "fETH", 18);

        desk = new QoreDarkDesk(0, feeCollector, address(mockVerify), address(mockKeyStatus));

        makerPubKey = _makePubKey(0x11);
        attackerPubKey = _makePubKey(0x99);

        fUsd.mint(maker, 1_000_000e6);
        fEth.mint(taker, 1_000 ether);
        vm.deal(maker, 100 ether);
        vm.deal(taker, 100 ether);
    }

    function test_DepositAndWithdrawToCustomStealthRecipient() public {
        uint256 depositAmount = 250_000e6;
        uint256 withdrawAmount = 100_000e6;

        vm.startPrank(maker);
        fUsd.approve(address(desk), depositAmount);
        vm.expectEmit(true, true, false, true);
        emit QoreDarkDesk.Deposited(maker, address(fUsd), depositAmount);
        desk.deposit(address(fUsd), depositAmount);

        assertEq(desk.balances(maker, address(fUsd)), depositAmount);
        assertEq(fUsd.balanceOf(address(desk)), depositAmount);

        vm.expectEmit(true, true, true, true);
        emit QoreDarkDesk.Withdrawn(maker, stealth, address(fUsd), withdrawAmount);
        desk.withdrawTo(address(fUsd), withdrawAmount, stealth);
        vm.stopPrank();

        assertEq(desk.balances(maker, address(fUsd)), depositAmount - withdrawAmount);
        assertEq(fUsd.balanceOf(stealth), withdrawAmount);
        assertEq(fUsd.balanceOf(maker), 1_000_000e6 - depositAmount);

        // Native QOR deposit and stealth recipient withdrawal
        vm.startPrank(taker);
        desk.depositNative{value: 5 ether}();
        assertEq(desk.balances(taker, address(0)), 5 ether);

        desk.withdrawTo(address(0), 2 ether, stealth);
        vm.stopPrank();

        assertEq(desk.balances(taker, address(0)), 3 ether);
        assertEq(stealth.balance, 2 ether);
    }

    function test_DepositAndWithdrawValidationAndReentrancyProtection() public {
        vm.startPrank(maker);
        vm.expectRevert(QoreDarkDesk.InvalidToken.selector);
        desk.deposit(address(0), 1 ether);

        vm.expectRevert(QoreDarkDesk.ZeroAmount.selector);
        desk.deposit(address(fUsd), 0);

        vm.expectRevert(QoreDarkDesk.ZeroAmount.selector);
        desk.depositNative{value: 0}();

        vm.expectRevert(QoreDarkDesk.ZeroAmount.selector);
        desk.withdrawTo(address(fUsd), 0, stealth);

        vm.expectRevert(QoreDarkDesk.InvalidRecipient.selector);
        desk.withdrawTo(address(fUsd), 1e6, address(0));

        vm.expectRevert(QoreDarkDesk.InsufficientBalance.selector);
        desk.withdrawTo(address(fUsd), 1e6, stealth);
        vm.stopPrank();

        // Reentrancy guard prevents double-withdrawal on native QOR fallback
        ReentrantNativeDrainer drainer = new ReentrantNativeDrainer(desk);
        vm.deal(address(drainer), 1 ether);
        vm.expectRevert(QoreDarkDesk.NativeTransferFailed.selector);
        drainer.attackDepositAndWithdraw{value: 1 ether}();
    }

    function test_FillQuoteAtomicDvPAndAnchorsAuditHash() public {
        // 1. Pre-fund vault for maker (fUSD) and taker (native QOR)
        uint256 makerDeposit = 100_000e6;
        uint256 takerDeposit = 20 ether;

        vm.startPrank(maker);
        fUsd.approve(address(desk), makerDeposit);
        desk.deposit(address(fUsd), makerDeposit);
        vm.expectEmit(true, true, false, true);
        emit QoreDarkDesk.DeskPqcKeyRegistered(maker, keccak256(makerPubKey));
        desk.registerDeskPqcKey(makerPubKey);
        vm.stopPrank();

        vm.prank(taker);
        desk.depositNative{value: takerDeposit}();

        // 2. Zero-fee fill
        QoreDarkDesk.Quote memory q = QoreDarkDesk.Quote({
            rfqId: keccak256("rfq-001"),
            roomId: 0,
            roomEpoch: 0,
            maker: maker,
            taker: taker,
            makerToken: address(fUsd),
            makerAmount: 50_000e6,
            takerToken: address(0),
            takerAmount: 10 ether,
            deadline: uint64(block.timestamp + 120),
            nonce: 1,
            inventoryGroupId: 42
        });

        bytes32 qHash = desk.quoteHash(q);
        bytes memory makerSig = mockVerify.signMock(makerPubKey, qHash);
        bytes32 auditHash = keccak256("encrypted-audit-bundle-v1");
        bytes32 expectedTradeId = keccak256(abi.encode(qHash, auditHash, block.number));

        vm.expectEmit(true, true, true, true);
        emit QoreDarkDesk.QuoteFilled(expectedTradeId, q.rfqId, q.roomId, maker, taker, auditHash);
        vm.recordLogs();
        vm.prank(taker);
        bytes32 tradeId = desk.fillQuote(q, makerSig, makerPubKey, auditHash);

        // Internal vault DvP must emit ONLY QuoteFilled (no ERC-20 Transfer logs or losing quotes)
        assertEq(vm.getRecordedLogs().length, 1);

        assertEq(tradeId, expectedTradeId);
        assertEq(desk.anchoredAudits(tradeId), auditHash);
        assertTrue(desk.usedNonces(maker, 1));
        assertEq(desk.balances(maker, address(fUsd)), 50_000e6);
        assertEq(desk.balances(taker, address(fUsd)), 50_000e6);
        assertEq(desk.balances(taker, address(0)), 10 ether);
        assertEq(desk.balances(maker, address(0)), 10 ether);

        // 3. Non-zero protocol fee (25 bps = 0.25%)
        desk.setProtocolFee(25, feeCollector);
        QoreDarkDesk.Quote memory qFee = QoreDarkDesk.Quote({
            rfqId: keccak256("rfq-002"),
            roomId: 0,
            roomEpoch: 0,
            maker: maker,
            taker: taker,
            makerToken: address(fUsd),
            makerAmount: 40_000e6,
            takerToken: address(0),
            takerAmount: 8 ether,
            deadline: uint64(block.timestamp + 120),
            nonce: 2,
            inventoryGroupId: 43
        });

        bytes32 qFeeHash = desk.quoteHash(qFee);
        bytes memory makerFeeSig = mockVerify.signMock(makerPubKey, qFeeHash);
        bytes32 auditHash2 = keccak256("encrypted-audit-bundle-v2");

        vm.prank(taker);
        bytes32 tradeId2 = desk.fillQuote(qFee, makerFeeSig, makerPubKey, auditHash2);

        uint256 expectedFee = (40_000e6 * 25) / 10_000; // 100e6
        uint256 expectedTakerReceives = 40_000e6 - expectedFee; // 39_900e6

        assertEq(desk.anchoredAudits(tradeId2), auditHash2);
        assertEq(desk.balances(maker, address(fUsd)), 10_000e6);
        assertEq(desk.balances(taker, address(fUsd)), 50_000e6 + expectedTakerReceives);
        assertEq(desk.balances(feeCollector, address(fUsd)), expectedFee);
        assertEq(desk.balances(taker, address(0)), 2 ether);
        assertEq(desk.balances(maker, address(0)), 18 ether);
    }

    function test_FillQuoteBindsViaOnChainPqcKeyStatusOrLocalDeskRegistration() public {
        _fundStandardBalances();

        // Case A: Registered ONLY via on-chain pqcKeyStatus (0x...0a02), NOT local registerDeskPqcKey
        mockKeyStatus.setKeyStatus(maker, true, 1, makerPubKey, false);

        QoreDarkDesk.Quote memory q = _defaultQuote(10);
        bytes32 qHash = desk.quoteHash(q);
        bytes memory sig = mockVerify.signMock(makerPubKey, qHash);

        vm.prank(taker);
        desk.fillQuote(q, sig, makerPubKey, keccak256("audit-a"));
        assertTrue(desk.usedNonces(maker, 10));

        // Case B: Registered ONLY via local deskPqcKeyHash, even when 0x...0a02 precompile is empty/inactive
        mockKeyStatus.setKeyStatus(maker, false, 0, "", false);
        mockKeyStatus.setReturnEmpty(true);
        vm.prank(maker);
        desk.registerDeskPqcKey(makerPubKey);

        QoreDarkDesk.Quote memory q2 = _defaultQuote(11);
        q2.inventoryGroupId = 8;
        bytes32 qHash2 = desk.quoteHash(q2);
        bytes memory sig2 = mockVerify.signMock(makerPubKey, qHash2);

        vm.prank(taker);
        desk.fillQuote(q2, sig2, makerPubKey, keccak256("audit-b"));
        assertTrue(desk.usedNonces(maker, 11));
    }

    function test_FillQuoteRevertsWhenPubKeyNotBoundToMaker() public {
        _fundStandardBalances();

        QoreDarkDesk.Quote memory q = _defaultQuote(7);
        bytes32 qHash = desk.quoteHash(q);

        // Attacker signs the quote validly under an arbitrary throwaway ML-DSA-87 keypair
        bytes memory attackerSig = mockVerify.signMock(attackerPubKey, qHash);
        assertTrue(
            mockVerify.pqcVerify(attackerPubKey, attackerSig, abi.encodePacked(qHash)),
            "attacker signature itself is cryptographically valid"
        );

        // Unregistered maker: MUST revert UnboundPqcKey (cannot drain maker's vault)
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.UnboundPqcKey.selector);
        desk.fillQuote(q, attackerSig, attackerPubKey, keccak256("audit"));

        // Even after maker binds their real pubKey, attacker's unbound pubKey MUST still revert UnboundPqcKey
        vm.prank(maker);
        desk.registerDeskPqcKey(makerPubKey);

        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.UnboundPqcKey.selector);
        desk.fillQuote(q, attackerSig, attackerPubKey, keccak256("audit"));
    }

    function test_FillQuoteRevertsOnExpiredDeadline() public {
        _fundAndBindMaker();
        QoreDarkDesk.Quote memory q = _defaultQuote(1);
        bytes32 qHash = desk.quoteHash(q);
        bytes memory sig = mockVerify.signMock(makerPubKey, qHash);

        vm.warp(q.deadline + 1);
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.QuoteExpired.selector);
        desk.fillQuote(q, sig, makerPubKey, keccak256("audit"));

        // Exceeds MAX_QUOTE_TTL (300s)
        QoreDarkDesk.Quote memory qTooLong = _defaultQuote(2);
        qTooLong.deadline = uint64(block.timestamp + desk.MAX_QUOTE_TTL() + 1);
        bytes32 qTooLongHash = desk.quoteHash(qTooLong);
        bytes memory sigTooLong = mockVerify.signMock(makerPubKey, qTooLongHash);

        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.QuoteTtlExceeded.selector);
        desk.fillQuote(qTooLong, sigTooLong, makerPubKey, keccak256("audit"));
    }

    function test_FillQuoteRevertsOnNonceReplay() public {
        _fundAndBindMaker();
        QoreDarkDesk.Quote memory q = _defaultQuote(1);
        bytes32 qHash = desk.quoteHash(q);
        bytes memory sig = mockVerify.signMock(makerPubKey, qHash);

        vm.prank(taker);
        desk.fillQuote(q, sig, makerPubKey, keccak256("audit-1"));

        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.NonceAlreadyUsed.selector);
        desk.fillQuote(q, sig, makerPubKey, keccak256("audit-2"));
    }

    function test_FillQuoteRevertsOnWrongTaker() public {
        _fundAndBindMaker();
        QoreDarkDesk.Quote memory q = _defaultQuote(1);
        bytes32 qHash = desk.quoteHash(q);
        bytes memory sig = mockVerify.signMock(makerPubKey, qHash);

        vm.prank(attacker);
        vm.expectRevert(QoreDarkDesk.UnauthorizedTaker.selector);
        desk.fillQuote(q, sig, makerPubKey, keccak256("audit"));
    }

    function test_FillQuoteRevertsOnTamperedQuoteField() public {
        _fundAndBindMaker();
        QoreDarkDesk.Quote memory q = _defaultQuote(1);
        bytes32 qHash = desk.quoteHash(q);
        bytes memory sig = mockVerify.signMock(makerPubKey, qHash);

        // Mutate makerAmount after signature
        q.makerAmount += 1e6;

        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.InvalidPqcSignature.selector);
        desk.fillQuote(q, sig, makerPubKey, keccak256("audit"));

        // Restore makerAmount, mutate inventoryGroupId
        q.makerAmount -= 1e6;
        q.inventoryGroupId = 999;

        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.InvalidPqcSignature.selector);
        desk.fillQuote(q, sig, makerPubKey, keccak256("audit"));
    }

    function test_FillQuoteRevertsOnInsufficientMakerBalance() public {
        vm.prank(maker);
        desk.registerDeskPqcKey(makerPubKey);

        // Maker deposits less than makerAmount; taker deposits full takerAmount
        vm.startPrank(maker);
        fUsd.approve(address(desk), 10_000e6);
        desk.deposit(address(fUsd), 10_000e6);
        vm.stopPrank();

        vm.startPrank(taker);
        fEth.approve(address(desk), 10 ether);
        desk.deposit(address(fEth), 10 ether);
        vm.stopPrank();

        QoreDarkDesk.Quote memory q = _defaultQuote(1); // makerAmount = 50_000e6
        bytes32 qHash = desk.quoteHash(q);
        bytes memory sig = mockVerify.signMock(makerPubKey, qHash);

        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.InsufficientMakerBalance.selector);
        desk.fillQuote(q, sig, makerPubKey, keccak256("audit"));

        // Top up maker, withdraw taker -> reverts InsufficientTakerBalance
        vm.startPrank(maker);
        fUsd.approve(address(desk), 40_000e6);
        desk.deposit(address(fUsd), 40_000e6);
        vm.stopPrank();

        vm.prank(taker);
        desk.withdrawTo(address(fEth), 1 ether, taker);

        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.InsufficientTakerBalance.selector);
        desk.fillQuote(q, sig, makerPubKey, keccak256("audit"));
    }

    function test_FillQuoteRevertsOnInvalidInputsAndInactivePrecompile() public {
        _fundAndBindMaker();
        QoreDarkDesk.Quote memory q = _defaultQuote(1);
        bytes32 qHash = desk.quoteHash(q);
        bytes memory sig = mockVerify.signMock(makerPubKey, qHash);

        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.InvalidAuditHash.selector);
        desk.fillQuote(q, sig, makerPubKey, bytes32(0));

        QoreDarkDesk.Quote memory sameTokenQ = _defaultQuote(2);
        sameTokenQ.takerToken = sameTokenQ.makerToken;
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.IdenticalTokens.selector);
        desk.fillQuote(sameTokenQ, sig, makerPubKey, keccak256("audit"));

        mockVerify.setReturnEmpty(true);
        vm.prank(taker);
        vm.expectRevert(PqcLib.PrecompileInactive.selector);
        desk.fillQuote(q, sig, makerPubKey, keccak256("audit"));
    }

    function test_ProtocolFeeAdminControls() public {
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        desk.setProtocolFee(10, attacker);

        vm.expectRevert(QoreDarkDesk.FeeTooHigh.selector);
        desk.setProtocolFee(101, feeCollector);

        vm.expectRevert(QoreDarkDesk.InvalidRecipient.selector);
        desk.setProtocolFee(10, address(0));

        vm.expectEmit(false, false, false, true);
        emit QoreDarkDesk.ProtocolFeeUpdated(50, feeCollector);
        desk.setProtocolFee(50, feeCollector);
        assertEq(desk.protocolFeeBps(), 50);
        assertEq(desk.feeRecipient(), feeCollector);

        // Constructor guards
        vm.expectRevert(QoreDarkDesk.InvalidPrecompileAddress.selector);
        new QoreDarkDesk(0, feeCollector, address(0), address(mockKeyStatus));

        vm.expectRevert(QoreDarkDesk.InvalidPrecompileAddress.selector);
        new QoreDarkDesk(0, feeCollector, address(mockVerify), address(0));

        vm.expectRevert(QoreDarkDesk.FeeTooHigh.selector);
        new QoreDarkDesk(101, feeCollector, address(mockVerify), address(mockKeyStatus));

        vm.expectRevert(QoreDarkDesk.InvalidRecipient.selector);
        new QoreDarkDesk(10, address(0), address(mockVerify), address(mockKeyStatus));
    }

    function test_PinnedQuoteHashTestVectorForTask4() public {
        address fixedDeskAddr = 0x0000000000000000000000000000000000009800;
        vm.chainId(9800);
        deployCodeTo(
            "QoreDarkDesk.sol:QoreDarkDesk",
            abi.encode(uint16(0), feeCollector, address(mockVerify), address(mockKeyStatus)),
            fixedDeskAddr
        );

        QoreDarkDesk fixedDesk = QoreDarkDesk(fixedDeskAddr);
        QoreDarkDesk.Quote memory q = QoreDarkDesk.Quote({
            rfqId: 0x1111111111111111111111111111111111111111111111111111111111111111,
            roomId: 1,
            roomEpoch: 2,
            maker: 0x1111111111111111111111111111111111111111,
            taker: 0x2222222222222222222222222222222222222222,
            makerToken: 0x97143B771D34ddb9130b807b135Ae675A5a963CA,
            makerAmount: 50_000_000_000,
            takerToken: address(0),
            takerAmount: 25_000_000_000_000_000_000,
            deadline: 1_700_000_300,
            nonce: 42,
            inventoryGroupId: 7
        });

        bytes32 digest = fixedDesk.quoteHash(q);
        bytes32 expectedPinned = 0x85c0eee7db291a44611c4279c7e0764f7e5eaad0f75bfc1a28a1c6b1f3ea3f42;
        assertEq(digest, expectedPinned);
        console2.log("PINNED_QUOTE_HASH:");
        console2.logBytes32(digest);
    }

    function _fundStandardBalances() internal {
        vm.startPrank(maker);
        fUsd.approve(address(desk), 200_000e6);
        desk.deposit(address(fUsd), 200_000e6);
        vm.stopPrank();

        vm.startPrank(taker);
        fEth.approve(address(desk), 50 ether);
        desk.deposit(address(fEth), 50 ether);
        vm.stopPrank();
    }

    function _fundAndBindMaker() internal {
        _fundStandardBalances();
        vm.prank(maker);
        desk.registerDeskPqcKey(makerPubKey);
    }

    function _defaultQuote(uint64 nonce_) internal view returns (QoreDarkDesk.Quote memory) {
        return QoreDarkDesk.Quote({
            rfqId: keccak256(abi.encodePacked("rfq-", nonce_)),
            roomId: 0,
            roomEpoch: 0,
            maker: maker,
            taker: taker,
            makerToken: address(fUsd),
            makerAmount: 50_000e6,
            takerToken: address(fEth),
            takerAmount: 10 ether,
            deadline: uint64(block.timestamp + 120),
            nonce: nonce_,
            inventoryGroupId: 7
        });
    }

    function _makePubKey(uint8 seedByte) internal pure returns (bytes memory pk) {
        pk = new bytes(2592);
        pk[0] = bytes1(seedByte);
        pk[2591] = bytes1(seedByte ^ 0x5A);
    }
}
