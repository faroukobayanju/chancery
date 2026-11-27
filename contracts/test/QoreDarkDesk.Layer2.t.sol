// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {QoreDarkDesk} from "../src/QoreDarkDesk.sol";
import {MockPqcVerify, MockPqcKeyStatus, MockERC20} from "../src/mocks/MockPqcPrecompiles.sol";

contract RevertingNativeReceiver {
    receive() external payable {
        revert("RevertingNativeReceiver: refuse native QOR");
    }
}

contract GasHogNativeReceiver {
    uint256 public counter;

    receive() external payable {
        for (uint256 i = 0; i < 500; ++i) {
            counter += i;
        }
    }
}

contract ReentrantTrancheReceiver {
    QoreDarkDesk public immutable desk;
    bytes32 public targetEscrowId;

    constructor(QoreDarkDesk desk_) {
        desk = desk_;
    }

    function setTargetEscrow(bytes32 escrowId) external {
        targetEscrowId = escrowId;
    }

    receive() external payable {
        desk.withdrawTo(address(0), msg.value, address(this));
    }
}

contract QoreDarkDeskLayer2Test is Test {
    MockPqcVerify internal mockVerify;
    MockPqcKeyStatus internal mockKeyStatus;
    MockERC20 internal fUsd;
    MockERC20 internal fEth;
    QoreDarkDesk internal desk;

    address internal feeCollector = makeAddr("feeCollector");
    address internal roomAdmin = makeAddr("roomAdmin");
    address internal maker = makeAddr("maker");
    address internal taker = makeAddr("taker");
    address internal takerB = makeAddr("takerB");
    address internal takerStealth = makeAddr("takerStealth");
    address internal makerStealth = makeAddr("makerStealth");
    address internal attacker = makeAddr("attacker");
    address internal charlie = makeAddr("charlie");

    bytes internal makerPubKey;
    bytes internal takerPubKey;

    function setUp() public {
        vm.warp(1_700_000_000);
        vm.roll(100);

        mockVerify = new MockPqcVerify();
        mockKeyStatus = new MockPqcKeyStatus();
        fUsd = new MockERC20("Fest USD", "fUSD", 6);
        fEth = new MockERC20("Fest ETH", "fETH", 18);

        desk = new QoreDarkDesk(0, feeCollector, address(mockVerify), address(mockKeyStatus));

        makerPubKey = _makePubKey(0x11);
        takerPubKey = _makePubKey(0x44);

        fUsd.mint(maker, 2_000_000e6);
        fEth.mint(taker, 1_000 ether);
        fEth.mint(takerB, 1_000 ether);
        vm.deal(maker, 200 ether);
        vm.deal(taker, 200 ether);
    }

    function test_OpenTrancheEscrowLocksBothSidesAndReleasesUnequalChunksToStealthAddresses() public {
        // Use non-divisible amounts to prove exact zero-dust final-chunk accounting.
        uint256 makerAmount = 50_000e6 + 3;
        uint256 takerAmount = 10 ether + 7;
        _fundAndBindStandard(200_000e6, 50 ether);

        QoreDarkDesk.Quote memory q = _quote(0, 0, taker, makerAmount, takerAmount, 1, 77);
        bytes32 qHash = desk.quoteHash(q);
        bytes memory makerSig = mockVerify.signMock(makerPubKey, qHash);
        bytes32 auditHash = keccak256("tranche-audit-v1");

        uint16[] memory chunkBps = new uint16[](3);
        chunkBps[0] = 3500;
        chunkBps[1] = 4000;
        chunkBps[2] = 2500;
        uint64 interval = 3;

        bytes32 expectedEscrowId = keccak256(abi.encode(qHash, auditHash, block.number));
        vm.expectEmit(true, true, true, true);
        emit QoreDarkDesk.TrancheEscrowOpened(expectedEscrowId, q.rfqId, q.roomId, maker, taker, 3, interval, auditHash);

        vm.prank(taker);
        bytes32 escrowId =
            desk.openTrancheEscrow(q, makerSig, makerPubKey, auditHash, takerStealth, maker, chunkBps, interval);

        assertEq(escrowId, expectedEscrowId);
        assertEq(desk.anchoredAudits(escrowId), auditHash);
        assertTrue(desk.usedNonces(maker, 1));
        assertTrue(desk.groupConsumed(maker, 77));
        assertEq(desk.balances(maker, address(fUsd)), 200_000e6 - makerAmount);
        assertEq(desk.balances(taker, address(fEth)), 50 ether - takerAmount);

        (uint64 fills, uint64 aborts, uint256 notional) = desk.takerStats(taker);
        assertEq(fills, 1);
        assertEq(aborts, 0);
        assertEq(notional, takerAmount);

        QoreDarkDesk.TrancheEscrow memory e = desk.getTrancheEscrow(escrowId);
        assertEq(e.maker, maker);
        assertEq(e.taker, taker);
        assertEq(e.takerStealthRecipient, takerStealth);
        assertEq(e.makerStealthRecipient, maker);
        assertEq(e.minBlockInterval, interval);
        assertEq(e.lastReleaseBlock, 100);
        assertEq(e.releasedCount, 0);
        assertEq(e.makerChunks.length, 3);
        assertEq(e.takerChunks.length, 3);
        assertEq(e.makerChunks[0] + e.makerChunks[1] + e.makerChunks[2], makerAmount);
        assertEq(e.takerChunks[0] + e.takerChunks[1] + e.takerChunks[2], takerAmount);

        // Early release before minBlockInterval reverts IntervalNotElapsed
        vm.roll(102);
        vm.expectRevert(QoreDarkDesk.IntervalNotElapsed.selector);
        desk.releaseTranche(escrowId);

        // Tranche 0 at block 103
        vm.roll(103);
        vm.expectEmit(true, true, true, true);
        emit QoreDarkDesk.TrancheReleased(escrowId, 0, 1, 3, address(this));
        desk.releaseTranche(escrowId);
        assertEq(fUsd.balanceOf(takerStealth), e.makerChunks[0]);
        assertEq(fEth.balanceOf(maker), e.takerChunks[0]);

        // Releasing before another 3 blocks pass reverts IntervalNotElapsed
        vm.roll(105);
        vm.expectRevert(QoreDarkDesk.IntervalNotElapsed.selector);
        desk.releaseTranche(escrowId);

        // Tranche 1 at block 106
        vm.roll(106);
        desk.releaseTranche(escrowId);
        assertEq(fUsd.balanceOf(takerStealth), e.makerChunks[0] + e.makerChunks[1]);

        // Tranche 2 at block 109 (final chunk leaves zero dust)
        vm.roll(109);
        desk.releaseTranche(escrowId);

        e = desk.getTrancheEscrow(escrowId);
        assertEq(e.releasedCount, 3);
        assertEq(e.lastReleaseBlock, 109);
        assertEq(fUsd.balanceOf(takerStealth), makerAmount);
        assertEq(fEth.balanceOf(maker), takerAmount);
        // Vault retains strictly remaining user vault balances (zero dust locked in desk)
        assertEq(fUsd.balanceOf(address(desk)), desk.balances(maker, address(fUsd)));
        assertEq(fEth.balanceOf(address(desk)), desk.balances(taker, address(fEth)));

        // Extra release after completion reverts EscrowAlreadyCompleted
        vm.roll(120);
        vm.expectRevert(QoreDarkDesk.EscrowAlreadyCompleted.selector);
        desk.releaseTranche(escrowId);

        // Also test protocol fee deduction upfront (50 bps = 0.5%) with zero dust
        desk.setProtocolFee(50, feeCollector);
        QoreDarkDesk.Quote memory qFee = _quote(0, 0, taker, 10_001e6, 5 ether, 2, 78);
        bytes memory sigFee = mockVerify.signMock(makerPubKey, desk.quoteHash(qFee));

        vm.prank(taker);
        bytes32 feeEscrowId =
            desk.openTrancheEscrow(qFee, sigFee, makerPubKey, keccak256("audit-fee"), takerStealth, maker, chunkBps, 1);
        uint256 expectedFee = (10_001e6 * 50) / 10_000;
        assertEq(desk.balances(feeCollector, address(fUsd)), expectedFee);

        QoreDarkDesk.TrancheEscrow memory eFee = desk.getTrancheEscrow(feeEscrowId);
        assertEq(eFee.makerChunks[0] + eFee.makerChunks[1] + eFee.makerChunks[2], 10_001e6 - expectedFee);

        vm.roll(121);
        desk.releaseTranche(feeEscrowId);
        vm.roll(122);
        desk.releaseTranche(feeEscrowId);
        vm.roll(123);
        desk.releaseTranche(feeEscrowId);

        assertEq(fUsd.balanceOf(takerStealth), makerAmount + (10_001e6 - expectedFee));
        assertEq(
            fUsd.balanceOf(address(desk)),
            desk.balances(maker, address(fUsd)) + desk.balances(feeCollector, address(fUsd))
        );
    }

    function test_OpenTrancheEscrowRevertsIfChunkBpsNotEqual10000OrOutOfBounds() public {
        _fundAndBindStandard(200_000e6, 50 ether);

        QoreDarkDesk.Quote memory q = _quote(0, 0, taker, 50_000e6, 10 ether, 1, 88);
        bytes memory sig = mockVerify.signMock(makerPubKey, desk.quoteHash(q));
        bytes32 auditHash = keccak256("audit-bounds");

        // 1 chunk (< MIN_TRANCHES)
        uint16[] memory oneChunk = new uint16[](1);
        oneChunk[0] = 10_000;
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.InvalidTrancheConfig.selector);
        desk.openTrancheEscrow(q, sig, makerPubKey, auditHash, takerStealth, maker, oneChunk, 2);

        // 6 chunks (> MAX_TRANCHES)
        uint16[] memory sixChunks = new uint16[](6);
        sixChunks[0] = 2000;
        sixChunks[1] = 2000;
        sixChunks[2] = 2000;
        sixChunks[3] = 2000;
        sixChunks[4] = 1000;
        sixChunks[5] = 1000;
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.InvalidTrancheConfig.selector);
        desk.openTrancheEscrow(q, sig, makerPubKey, auditHash, takerStealth, maker, sixChunks, 2);

        // Sum < 10_000
        uint16[] memory badSumLow = new uint16[](3);
        badSumLow[0] = 3500;
        badSumLow[1] = 4000;
        badSumLow[2] = 2000;
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.InvalidTrancheConfig.selector);
        desk.openTrancheEscrow(q, sig, makerPubKey, auditHash, takerStealth, maker, badSumLow, 2);

        // Sum > 10_000
        uint16[] memory badSumHigh = new uint16[](2);
        badSumHigh[0] = 5000;
        badSumHigh[1] = 5001;
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.InvalidTrancheConfig.selector);
        desk.openTrancheEscrow(q, sig, makerPubKey, auditHash, takerStealth, maker, badSumHigh, 2);

        // Zero weight inside valid length
        uint16[] memory zeroWeight = new uint16[](3);
        zeroWeight[0] = 5000;
        zeroWeight[1] = 0;
        zeroWeight[2] = 5000;
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.InvalidTrancheConfig.selector);
        desk.openTrancheEscrow(q, sig, makerPubKey, auditHash, takerStealth, maker, zeroWeight, 2);

        // Valid 5 chunks but interval == 0 or interval > 1000
        uint16[] memory validFive = new uint16[](5);
        validFive[0] = 2000;
        validFive[1] = 2000;
        validFive[2] = 2000;
        validFive[3] = 2000;
        validFive[4] = 2000;

        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.InvalidTrancheConfig.selector);
        desk.openTrancheEscrow(q, sig, makerPubKey, auditHash, takerStealth, maker, validFive, 0);

        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.InvalidTrancheConfig.selector);
        desk.openTrancheEscrow(q, sig, makerPubKey, auditHash, takerStealth, maker, validFive, 1001);

        // Zero takerStealthRecipient reverts InvalidRecipient
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.InvalidRecipient.selector);
        desk.openTrancheEscrow(q, sig, makerPubKey, auditHash, address(0), maker, validFive, 2);

        // Tiny dust trade whose chunk rounds to 0 reverts ZeroAmount
        QoreDarkDesk.Quote memory dustQuote = _quote(0, 0, taker, 1, 10 ether, 2, 89);
        bytes memory dustSig = mockVerify.signMock(makerPubKey, desk.quoteHash(dustQuote));
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.ZeroAmount.selector);
        desk.openTrancheEscrow(dustQuote, dustSig, makerPubKey, auditHash, takerStealth, maker, validFive, 2);
    }

    function test_OpenTrancheEscrowRevertsIfMakerStealthRecipientUnauthorized() public {
        _fundAndBindStandard(200_000e6, 50 ether);

        QoreDarkDesk.Quote memory q = _quote(0, 0, taker, 50_000e6, 10 ether, 1, 90);
        bytes memory sig = mockVerify.signMock(makerPubKey, desk.quoteHash(q));
        bytes32 auditHash = keccak256("audit-stealth");

        uint16[] memory chunkBps = new uint16[](2);
        chunkBps[0] = 6000;
        chunkBps[1] = 4000;

        // Taker tries redirecting Maker's proceeds to attacker -> MUST revert
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.UnauthorizedMakerStealthRecipient.selector);
        desk.openTrancheEscrow(q, sig, makerPubKey, auditHash, takerStealth, attacker, chunkBps, 2);

        // Zero address cannot be authorized as Maker stealth recipient
        vm.prank(maker);
        vm.expectRevert(QoreDarkDesk.InvalidRecipient.selector);
        desk.setMakerStealthRecipient(address(0), true);

        // Maker authorizes makerStealth
        vm.expectEmit(true, true, false, true);
        emit QoreDarkDesk.MakerStealthRecipientUpdated(maker, makerStealth, true);
        vm.prank(maker);
        desk.setMakerStealthRecipient(makerStealth, true);
        assertTrue(desk.makerStealthRecipients(maker, makerStealth));

        // Now Taker can open escrow targeting makerStealth, and proceeds land at makerStealth
        vm.prank(taker);
        bytes32 escrowId =
            desk.openTrancheEscrow(q, sig, makerPubKey, auditHash, takerStealth, makerStealth, chunkBps, 2);

        vm.roll(102);
        desk.releaseTranche(escrowId);
        vm.roll(104);
        desk.releaseTranche(escrowId);

        assertEq(fEth.balanceOf(makerStealth), 10 ether);
        assertEq(fUsd.balanceOf(takerStealth), 50_000e6);
        assertEq(fEth.balanceOf(attacker), 0);

        // Revoking authorization blocks future escrows to makerStealth
        vm.prank(maker);
        desk.setMakerStealthRecipient(makerStealth, false);

        QoreDarkDesk.Quote memory q2 = _quote(0, 0, taker, 20_000e6, 4 ether, 2, 91);
        bytes memory sig2 = mockVerify.signMock(makerPubKey, desk.quoteHash(q2));
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.UnauthorizedMakerStealthRecipient.selector);
        desk.openTrancheEscrow(q2, sig2, makerPubKey, auditHash, takerStealth, makerStealth, chunkBps, 2);
    }

    function test_ReleaseTrancheIsPermissionlessSoNeitherSideCanGrief() public {
        // 1. Unknown escrow reverts EscrowNotFound
        vm.expectRevert(QoreDarkDesk.EscrowNotFound.selector);
        desk.releaseTranche(keccak256("missing"));

        // 2. Third-party crank (charlie) succeeds without Maker or Taker cooperation
        vm.prank(maker);
        fUsd.approve(address(desk), 100_000e6);
        vm.prank(maker);
        desk.deposit(address(fUsd), 100_000e6);
        vm.prank(maker);
        desk.registerDeskPqcKey(makerPubKey);

        vm.prank(taker);
        desk.depositNative{value: 20 ether}();

        QoreDarkDesk.Quote memory qNativeTaker = QoreDarkDesk.Quote({
            rfqId: keccak256("rfq-crank"),
            roomId: 0,
            roomEpoch: 0,
            maker: maker,
            taker: taker,
            makerToken: address(fUsd),
            makerAmount: 40_000e6,
            takerToken: address(0),
            takerAmount: 10 ether,
            deadline: uint64(block.timestamp + 120),
            nonce: 1,
            inventoryGroupId: 92
        });
        bytes memory sig1 = mockVerify.signMock(makerPubKey, desk.quoteHash(qNativeTaker));

        uint16[] memory chunkBps = new uint16[](2);
        chunkBps[0] = 6000;
        chunkBps[1] = 4000;

        vm.prank(taker);
        bytes32 escrowId1 = desk.openTrancheEscrow(
            qNativeTaker, sig1, makerPubKey, keccak256("audit-crank"), takerStealth, maker, chunkBps, 2
        );

        uint256 makerEthBefore = maker.balance;
        vm.roll(102);
        vm.prank(charlie);
        vm.expectEmit(true, true, true, true);
        emit QoreDarkDesk.TrancheReleased(escrowId1, 0, 1, 2, charlie);
        desk.releaseTranche(escrowId1);

        vm.roll(104);
        vm.prank(charlie);
        desk.releaseTranche(escrowId1);

        assertEq(fUsd.balanceOf(takerStealth), 40_000e6);
        assertEq(maker.balance, makerEthBefore + 10 ether);

        // 3. Reverting / gas-hogging / reentrant native QOR receiver NEVER bricks counterparty release!
        RevertingNativeReceiver badReceiver = new RevertingNativeReceiver();
        GasHogNativeReceiver hogReceiver = new GasHogNativeReceiver();
        ReentrantTrancheReceiver reentrantReceiver = new ReentrantTrancheReceiver(desk);

        // Case 3a: takerStealth reverts on native QOR while maker receives fEth ERC-20
        vm.prank(maker);
        desk.depositNative{value: 10 ether}();
        vm.startPrank(taker);
        fEth.approve(address(desk), 20 ether);
        desk.deposit(address(fEth), 20 ether);
        vm.stopPrank();

        QoreDarkDesk.Quote memory qBadTakerStealth = QoreDarkDesk.Quote({
            rfqId: keccak256("rfq-grief-1"),
            roomId: 0,
            roomEpoch: 0,
            maker: maker,
            taker: taker,
            makerToken: address(0),
            makerAmount: 4 ether,
            takerToken: address(fEth),
            takerAmount: 4 ether,
            deadline: uint64(block.timestamp + 120),
            nonce: 2,
            inventoryGroupId: 93
        });
        bytes memory sigBad = mockVerify.signMock(makerPubKey, desk.quoteHash(qBadTakerStealth));

        vm.prank(taker);
        bytes32 griefEscrowId = desk.openTrancheEscrow(
            qBadTakerStealth, sigBad, makerPubKey, keccak256("audit-grief-1"), address(badReceiver), maker, chunkBps, 1
        );

        uint256 makerFEthBefore = fEth.balanceOf(maker);
        vm.roll(105);
        vm.expectEmit(true, true, false, true);
        emit QoreDarkDesk.TrancheFallbackCredited(griefEscrowId, address(badReceiver), 2.4 ether);
        vm.prank(charlie);
        desk.releaseTranche(griefEscrowId);

        // Maker still received 60% of fEth (2.4 ether) immediately, while badReceiver fell back to internal balance
        assertEq(fEth.balanceOf(maker), makerFEthBefore + 2.4 ether);
        assertEq(desk.balances(address(badReceiver), address(0)), 2.4 ether);

        vm.roll(106);
        vm.prank(charlie);
        desk.releaseTranche(griefEscrowId);
        assertEq(fEth.balanceOf(maker), makerFEthBefore + 4 ether);
        assertEq(desk.balances(address(badReceiver), address(0)), 4 ether);

        // Case 3b: gas-hog receiver + reentrant receiver both fall back cleanly without bricking Maker/Taker
        vm.prank(maker);
        desk.setMakerStealthRecipient(address(hogReceiver), true);
        vm.prank(taker);
        desk.depositNative{value: 4 ether}();

        QoreDarkDesk.Quote memory qHog = QoreDarkDesk.Quote({
            rfqId: keccak256("rfq-grief-2"),
            roomId: 0,
            roomEpoch: 0,
            maker: maker,
            taker: taker,
            makerToken: address(fUsd),
            makerAmount: 10_000e6,
            takerToken: address(0),
            takerAmount: 4 ether,
            deadline: uint64(block.timestamp + 120),
            nonce: 3,
            inventoryGroupId: 94
        });
        bytes memory sigHog = mockVerify.signMock(makerPubKey, desk.quoteHash(qHog));

        vm.prank(taker);
        bytes32 hogEscrowId = desk.openTrancheEscrow(
            qHog, sigHog, makerPubKey, keccak256("audit-hog"), takerStealth, address(hogReceiver), chunkBps, 1
        );

        uint256 stealthUsdBefore = fUsd.balanceOf(takerStealth);
        vm.roll(107);
        vm.prank(charlie);
        desk.releaseTranche(hogEscrowId);
        assertEq(fUsd.balanceOf(takerStealth), stealthUsdBefore + 6_000e6);
        assertEq(desk.balances(address(hogReceiver), address(0)), 2.4 ether);

        // Case 3c: reentrant receiver fails inner reentrancy guard and falls back cleanly
        QoreDarkDesk.Quote memory qReent = QoreDarkDesk.Quote({
            rfqId: keccak256("rfq-grief-3"),
            roomId: 0,
            roomEpoch: 0,
            maker: maker,
            taker: taker,
            makerToken: address(0),
            makerAmount: 2 ether,
            takerToken: address(fEth),
            takerAmount: 2 ether,
            deadline: uint64(block.timestamp + 120),
            nonce: 4,
            inventoryGroupId: 95
        });
        bytes memory sigReent = mockVerify.signMock(makerPubKey, desk.quoteHash(qReent));

        vm.prank(taker);
        bytes32 reentEscrowId = desk.openTrancheEscrow(
            qReent, sigReent, makerPubKey, keccak256("audit-reent"), address(reentrantReceiver), maker, chunkBps, 1
        );
        reentrantReceiver.setTargetEscrow(reentEscrowId);

        vm.roll(108);
        vm.prank(charlie);
        desk.releaseTranche(reentEscrowId);
        assertEq(desk.balances(address(reentrantReceiver), address(0)), 1.2 ether);
    }

    function test_OpenTrancheEscrowEnforcesInstitutionalRoomAndInventoryGroup() public {
        mockKeyStatus.setKeyStatus(maker, true, 1, makerPubKey, true);
        mockKeyStatus.setKeyStatus(taker, true, 1, takerPubKey, true);
        mockKeyStatus.setKeyStatus(takerB, true, 1, takerPubKey, true);

        address[] memory members = new address[](3);
        members[0] = maker;
        members[1] = taker;
        members[2] = takerB;
        vm.prank(roomAdmin);
        uint256 roomId = desk.createRoom(true, keccak256("auditor-kem"), members);

        _fundAndBindStandard(200_000e6, 50 ether);
        vm.startPrank(takerB);
        fEth.approve(address(desk), 20 ether);
        desk.deposit(address(fEth), 20 ether);
        vm.stopPrank();

        uint16[] memory chunkBps = new uint16[](2);
        chunkBps[0] = 5000;
        chunkBps[1] = 5000;

        // Shared inventoryGroupId = 55 across two quotes
        QoreDarkDesk.Quote memory quoteA = _quote(roomId, 1, taker, 40_000e6, 8 ether, 1, 55);
        QoreDarkDesk.Quote memory quoteB = _quote(roomId, 1, takerB, 40_000e6, 8 ether, 2, 55);
        bytes memory sigA = mockVerify.signMock(makerPubKey, desk.quoteHash(quoteA));
        bytes memory sigB = mockVerify.signMock(makerPubKey, desk.quoteHash(quoteB));

        vm.prank(taker);
        desk.openTrancheEscrow(quoteA, sigA, makerPubKey, keccak256("audit-room1"), takerStealth, maker, chunkBps, 2);

        // Sibling quote in same inventoryGroupId cannot open a second escrow or slash Maker
        vm.prank(takerB);
        vm.expectRevert(QoreDarkDesk.GroupAlreadyConsumed.selector);
        desk.openTrancheEscrow(quoteB, sigB, makerPubKey, keccak256("audit-room1-b"), takerStealth, maker, chunkBps, 2);
    }

    function _fundAndBindStandard(uint256 makerUsd, uint256 takerEth) internal {
        vm.startPrank(maker);
        fUsd.approve(address(desk), makerUsd);
        desk.deposit(address(fUsd), makerUsd);
        desk.registerDeskPqcKey(makerPubKey);
        vm.stopPrank();

        vm.startPrank(taker);
        fEth.approve(address(desk), takerEth);
        desk.deposit(address(fEth), takerEth);
        vm.stopPrank();
    }

    function _quote(
        uint256 roomId_,
        uint64 roomEpoch_,
        address taker_,
        uint256 makerAmt,
        uint256 takerAmt,
        uint64 nonce_,
        uint64 groupId_
    ) internal view returns (QoreDarkDesk.Quote memory) {
        return QoreDarkDesk.Quote({
            rfqId: keccak256(abi.encodePacked("rfq-l2-", nonce_)),
            roomId: roomId_,
            roomEpoch: roomEpoch_,
            maker: maker,
            taker: taker_,
            makerToken: address(fUsd),
            makerAmount: makerAmt,
            takerToken: address(fEth),
            takerAmount: takerAmt,
            deadline: uint64(block.timestamp + 120),
            nonce: nonce_,
            inventoryGroupId: groupId_
        });
    }

    function _makePubKey(uint8 seedByte) internal pure returns (bytes memory pk) {
        pk = new bytes(2592);
        pk[0] = bytes1(seedByte);
        pk[2591] = bytes1(seedByte ^ 0x5A);
    }
}
