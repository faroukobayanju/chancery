// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {QoreDarkDesk} from "../src/QoreDarkDesk.sol";
import {MockPqcVerify, MockPqcKeyStatus, MockERC20} from "../src/mocks/MockPqcPrecompiles.sol";

contract QoreDarkDeskSlashingRoomsTest is Test {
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
    address internal charlie = makeAddr("charlie");
    address internal attacker = makeAddr("attacker");

    bytes internal makerPubKey;
    bytes internal makerPubKey2;
    bytes internal makerPubKey3;
    bytes internal takerPubKey;

    function setUp() public {
        vm.warp(1_700_000_000);

        mockVerify = new MockPqcVerify();
        mockKeyStatus = new MockPqcKeyStatus();
        fUsd = new MockERC20("Fest USD", "fUSD", 6);
        fEth = new MockERC20("Fest ETH", "fETH", 18);

        desk = new QoreDarkDesk(0, feeCollector, address(mockVerify), address(mockKeyStatus));

        makerPubKey = _makePubKey(0x11);
        makerPubKey2 = _makePubKey(0x22);
        makerPubKey3 = _makePubKey(0x33);
        takerPubKey = _makePubKey(0x44);

        fUsd.mint(maker, 1_000_000e6);
        fEth.mint(taker, 1_000 ether);
        fEth.mint(takerB, 1_000 ether);
        vm.deal(maker, 100 ether);
        vm.deal(taker, 100 ether);
    }

    function test_ConcurrentSharedInventoryQuotesCannotSlashHonestMaker() public {
        uint256 bondAmount = 1_000e6;
        uint256 vaultAmount = 60_000e6;

        vm.startPrank(maker);
        fUsd.approve(address(desk), bondAmount + vaultAmount);
        desk.postMakerBond(address(fUsd), bondAmount);
        desk.deposit(address(fUsd), vaultAmount);
        desk.registerDeskPqcKey(makerPubKey);
        vm.stopPrank();

        vm.startPrank(taker);
        fEth.approve(address(desk), 20 ether);
        desk.deposit(address(fEth), 20 ether);
        vm.stopPrank();

        vm.startPrank(takerB);
        fEth.approve(address(desk), 20 ether);
        desk.deposit(address(fEth), 20 ether);
        vm.stopPrank();

        // Both quotes share inventoryGroupId = 7 against 60_000 fUSD inventory
        QoreDarkDesk.Quote memory quoteA = _quote(taker, 50_000e6, 10 ether, 1, 7);
        QoreDarkDesk.Quote memory quoteB = _quote(takerB, 50_000e6, 10 ether, 2, 7);

        bytes memory sigA = mockVerify.signMock(makerPubKey, desk.quoteHash(quoteA));
        bytes memory sigB = mockVerify.signMock(makerPubKey, desk.quoteHash(quoteB));

        // Taker A fills Quote A -> groupConsumed[maker][7] flips true
        vm.prank(taker);
        desk.fillQuote(quoteA, sigA, makerPubKey, keccak256("audit-a"));
        assertTrue(desk.groupConsumed(maker, 7));

        // Sibling Quote B fill reverts GroupAlreadyConsumed
        vm.prank(takerB);
        vm.expectRevert(QoreDarkDesk.GroupAlreadyConsumed.selector);
        desk.fillQuote(quoteB, sigB, makerPubKey, keccak256("audit-b"));

        // Taker B cannot grief/slash honest Maker for Quote B
        vm.prank(takerB);
        vm.expectRevert(QoreDarkDesk.GroupAlreadyConsumed.selector);
        desk.slashMakerDefault(quoteB, sigB, makerPubKey);

        assertEq(desk.makerBonds(maker, address(fUsd)), bondAmount);
        assertFalse(desk.usedNonces(maker, 2));
    }

    function test_MakerWithdrawingLiquidityBeforeTTLGetsSlashed() public {
        uint256 bondAmount = 1_000e6;
        uint256 vaultAmount = 50_000e6;

        vm.startPrank(maker);
        fUsd.approve(address(desk), bondAmount + vaultAmount);
        desk.postMakerBond(address(fUsd), bondAmount);
        desk.deposit(address(fUsd), vaultAmount);
        desk.registerDeskPqcKey(makerPubKey);
        vm.stopPrank();

        vm.startPrank(taker);
        fEth.approve(address(desk), 30 ether);
        desk.deposit(address(fEth), 30 ether);
        vm.stopPrank();

        QoreDarkDesk.Quote memory quoteA = _quote(taker, 50_000e6, 10 ether, 1, 9);
        bytes32 qHash = desk.quoteHash(quoteA);
        bytes memory sigA = mockVerify.signMock(makerPubKey, qHash);

        // Maker withdraws full balance BEFORE quote TTL expires with groupConsumed[maker][9] == false
        vm.prank(maker);
        desk.withdrawTo(address(fUsd), vaultAmount, maker);
        assertFalse(desk.groupConsumed(maker, 9));

        // 500 bps of 50_000 fUSD = 2_500 fUSD, capped at available bond 1_000 fUSD (split 50/50 taker & feeRecipient)
        vm.expectEmit(true, true, true, true);
        emit QoreDarkDesk.MakerSlashed(qHash, maker, taker, address(fUsd), bondAmount, 500e6, 500e6);
        vm.prank(taker);
        uint256 slashed = desk.slashMakerDefault(quoteA, sigA, makerPubKey);

        assertEq(slashed, bondAmount);
        assertEq(desk.makerBonds(maker, address(fUsd)), 0);
        assertEq(desk.balances(taker, address(fUsd)), 500e6);
        assertEq(desk.balances(feeCollector, address(fUsd)), 500e6);
        assertTrue(desk.usedNonces(maker, 1));

        // Replay slash reverts NonceAlreadyUsed
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.NonceAlreadyUsed.selector);
        desk.slashMakerDefault(quoteA, sigA, makerPubKey);

        // Partial bond slash case (bond > 500 bps of makerAmount) using native QOR bond
        vm.prank(maker);
        desk.postMakerBondNative{value: 5 ether}();

        QoreDarkDesk.Quote memory nativeQuote = QoreDarkDesk.Quote({
            rfqId: keccak256("rfq-native-slash"),
            roomId: 0,
            roomEpoch: 0,
            maker: maker,
            taker: taker,
            makerToken: address(0),
            makerAmount: 20 ether,
            takerToken: address(fEth),
            takerAmount: 20 ether,
            deadline: uint64(block.timestamp + 120),
            nonce: 2,
            inventoryGroupId: 10
        });
        bytes memory nativeSig = mockVerify.signMock(makerPubKey, desk.quoteHash(nativeQuote));

        vm.prank(taker);
        uint256 nativeSlashed = desk.slashMakerDefault(nativeQuote, nativeSig, makerPubKey);
        assertEq(nativeSlashed, 1 ether); // 5% of 20 QOR = 1 QOR
        assertEq(desk.makerBonds(maker, address(0)), 4 ether);
        assertEq(desk.balances(taker, address(0)), 0.5 ether);
        assertEq(desk.balances(feeCollector, address(0)), 0.5 ether);
    }

    function test_SelfQuoteRevertsInFillAndSlash() public {
        vm.startPrank(maker);
        fUsd.approve(address(desk), 100_000e6);
        fEth.mint(maker, 20 ether);
        fEth.approve(address(desk), 20 ether);
        desk.deposit(address(fUsd), 50_000e6);
        desk.deposit(address(fEth), 20 ether);
        desk.postMakerBond(address(fUsd), 1_000e6);
        desk.registerDeskPqcKey(makerPubKey);
        vm.stopPrank();

        QoreDarkDesk.Quote memory selfQuote = QoreDarkDesk.Quote({
            rfqId: keccak256("rfq-self"),
            roomId: 0,
            roomEpoch: 0,
            maker: maker,
            taker: maker,
            makerToken: address(fUsd),
            makerAmount: 50_000e6,
            takerToken: address(fEth),
            takerAmount: 10 ether,
            deadline: uint64(block.timestamp + 120),
            nonce: 1,
            inventoryGroupId: 11
        });
        bytes memory selfSig = mockVerify.signMock(makerPubKey, desk.quoteHash(selfQuote));

        vm.startPrank(maker);
        vm.expectRevert(QoreDarkDesk.InvalidParty.selector);
        desk.fillQuote(selfQuote, selfSig, makerPubKey, keccak256("audit-self"));

        desk.withdrawTo(address(fUsd), 50_000e6, maker);
        vm.expectRevert(QoreDarkDesk.InvalidParty.selector);
        desk.slashMakerDefault(selfQuote, selfSig, makerPubKey);
        vm.stopPrank();

        assertEq(desk.makerBonds(maker, address(fUsd)), 1_000e6);
    }

    function test_UnfundedSybilTakerCannotSlash() public {
        address sybilTaker = makeAddr("sybilTaker");

        vm.startPrank(maker);
        fUsd.approve(address(desk), 1_000e6);
        desk.postMakerBond(address(fUsd), 1_000e6);
        desk.registerDeskPqcKey(makerPubKey);
        vm.stopPrank();

        QoreDarkDesk.Quote memory quote = _quote(sybilTaker, 20_000e6, 5 ether, 1, 14);
        bytes memory sig = mockVerify.signMock(makerPubKey, desk.quoteHash(quote));

        // Unfunded Sybil wallet cannot slash Maker bond to bypass 360s cooldown
        vm.prank(sybilTaker);
        vm.expectRevert(QoreDarkDesk.InsufficientBalance.selector);
        desk.slashMakerDefault(quote, sig, makerPubKey);

        assertEq(desk.makerBonds(maker, address(fUsd)), 1_000e6);
    }

    function test_MakerCannotEvadeSlashingByRotatingDeskKey() public {
        uint256 bondAmount = 1_000e6;

        vm.startPrank(maker);
        fUsd.approve(address(desk), bondAmount);
        desk.postMakerBond(address(fUsd), bondAmount);
        desk.registerDeskPqcKey(makerPubKey);
        vm.stopPrank();

        QoreDarkDesk.Quote memory quote = _quote(taker, 20_000e6, 5 ether, 1, 12);
        bytes memory sigOldKey = mockVerify.signMock(makerPubKey, desk.quoteHash(quote));

        // Rogue maker rotates desk key right after signing quote
        vm.prank(maker);
        desk.registerDeskPqcKey(makerPubKey2);
        assertEq(desk.previousDeskPqcKeyHash(maker), keccak256(makerPubKey));
        assertEq(desk.previousDeskPqcKeyValidUntil(maker), block.timestamp + desk.BOND_WITHDRAW_COOLDOWN());

        // Rapid double-rotation within cooldown reverts KeyRotationCooldownActive
        vm.warp(block.timestamp + 10);
        vm.prank(maker);
        vm.expectRevert(QoreDarkDesk.KeyRotationCooldownActive.selector);
        desk.registerDeskPqcKey(makerPubKey3);

        // Old key CANNOT be used to fill quotes after rotation
        vm.startPrank(maker);
        fUsd.approve(address(desk), 20_000e6);
        desk.deposit(address(fUsd), 20_000e6);
        vm.stopPrank();
        vm.startPrank(taker);
        fEth.approve(address(desk), 5 ether);
        desk.deposit(address(fEth), 5 ether);
        vm.expectRevert(QoreDarkDesk.UnboundPqcKey.selector);
        desk.fillQuote(quote, sigOldKey, makerPubKey, keccak256("audit"));
        vm.stopPrank();

        // Maker withdraws liquidity, then Taker slashes using old key still inside 360s slash window
        vm.prank(maker);
        desk.withdrawTo(address(fUsd), 20_000e6, maker);

        vm.prank(taker);
        uint256 slashed = desk.slashMakerDefault(quote, sigOldKey, makerPubKey);
        assertEq(slashed, 1_000e6);
        assertEq(desk.balances(taker, address(fUsd)), 500e6);
        assertEq(desk.balances(feeCollector, address(fUsd)), 500e6);

        // After cooldown expires (> 360s), maker may rotate again and old key is no longer accepted for slash
        vm.warp(block.timestamp + desk.BOND_WITHDRAW_COOLDOWN() + 1);
        vm.prank(maker);
        desk.registerDeskPqcKey(makerPubKey3);

        QoreDarkDesk.Quote memory staleKeyQuote = _quote(taker, 20_000e6, 5 ether, 2, 13);
        bytes memory staleSig = mockVerify.signMock(makerPubKey, desk.quoteHash(staleKeyQuote));
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.UnboundPqcKey.selector);
        desk.slashMakerDefault(staleKeyQuote, staleSig, makerPubKey);
    }

    function test_SlashRevertsIfMakerStillHasSufficientBalance() public {
        uint256 bondAmount = 1_000e6;
        uint256 vaultAmount = 50_000e6;

        vm.startPrank(maker);
        fUsd.approve(address(desk), bondAmount + vaultAmount);
        desk.postMakerBond(address(fUsd), bondAmount);
        desk.deposit(address(fUsd), vaultAmount);
        desk.registerDeskPqcKey(makerPubKey);
        vm.stopPrank();

        fUsd.mint(taker, 1_000e6);
        vm.startPrank(taker);
        fEth.approve(address(desk), 10 ether);
        desk.deposit(address(fEth), 10 ether);
        fUsd.approve(address(desk), 1_000e6);
        desk.deposit(address(fUsd), 1_000e6);
        vm.stopPrank();

        QoreDarkDesk.Quote memory quote = _quote(taker, 50_000e6, 10 ether, 1, 3);
        bytes memory sig = mockVerify.signMock(makerPubKey, desk.quoteHash(quote));

        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.MakerNotInDefault.selector);
        desk.slashMakerDefault(quote, sig, makerPubKey);

        assertEq(desk.makerBonds(maker, address(fUsd)), bondAmount);
        assertFalse(desk.usedNonces(maker, 1));

        // Wrong caller reverts UnauthorizedTaker
        vm.prank(attacker);
        vm.expectRevert(QoreDarkDesk.UnauthorizedTaker.selector);
        desk.slashMakerDefault(quote, sig, makerPubKey);

        // Zero bond reverts NoSlashableBond after liquidity pull
        vm.prank(maker);
        desk.withdrawTo(address(fUsd), vaultAmount, maker);

        QoreDarkDesk.Quote memory noBondQuote = QoreDarkDesk.Quote({
            rfqId: keccak256("rfq-no-bond"),
            roomId: 0,
            roomEpoch: 0,
            maker: maker,
            taker: taker,
            makerToken: address(fEth),
            makerAmount: 1 ether,
            takerToken: address(fUsd),
            takerAmount: 1_000e6,
            deadline: uint64(block.timestamp + 120),
            nonce: 2,
            inventoryGroupId: 4
        });
        bytes memory noBondSig = mockVerify.signMock(makerPubKey, desk.quoteHash(noBondQuote));

        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.NoSlashableBond.selector);
        desk.slashMakerDefault(noBondQuote, noBondSig, makerPubKey);

        // Expired quote reverts QuoteExpired
        vm.warp(quote.deadline + 1);
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.QuoteExpired.selector);
        desk.slashMakerDefault(quote, sig, makerPubKey);
    }

    function test_BondWithdrawRespectsCooldownGreaterThanMaxTTL() public {
        assertGt(desk.BOND_WITHDRAW_COOLDOWN(), desk.MAX_QUOTE_TTL());
        assertEq(desk.BOND_WITHDRAW_COOLDOWN(), 360);
        assertEq(desk.SLASH_BPS(), 500);

        uint256 bondAmount = 2_000e6;
        vm.startPrank(maker);
        vm.expectRevert(QoreDarkDesk.NoPendingBondWithdrawal.selector);
        desk.executeBondWithdrawal(address(fUsd));

        fUsd.approve(address(desk), bondAmount);
        desk.postMakerBond(address(fUsd), bondAmount);
        desk.registerDeskPqcKey(makerPubKey);

        vm.expectRevert(QoreDarkDesk.ZeroAmount.selector);
        desk.requestBondWithdrawal(address(fUsd), 0);

        vm.expectRevert(QoreDarkDesk.InsufficientBond.selector);
        desk.requestBondWithdrawal(address(fUsd), bondAmount + 1);

        desk.requestBondWithdrawal(address(fUsd), bondAmount);
        vm.stopPrank();

        // Still inside 360s cooldown
        vm.warp(block.timestamp + 359);
        vm.prank(maker);
        vm.expectRevert(QoreDarkDesk.CooldownActive.selector);
        desk.executeBondWithdrawal(address(fUsd));

        // Maker gets slashed for 5% of 16_000 fUSD = 800 fUSD during cooldown!
        vm.startPrank(taker);
        fEth.approve(address(desk), 3 ether);
        desk.deposit(address(fEth), 3 ether);
        QoreDarkDesk.Quote memory quote = _quote(taker, 16_000e6, 3 ether, 1, 15);
        bytes memory sig = mockVerify.signMock(makerPubKey, desk.quoteHash(quote));
        uint256 slashed = desk.slashMakerDefault(quote, sig, makerPubKey);
        vm.stopPrank();
        assertEq(slashed, 800e6);

        // Pending withdrawal amount was clamped to remaining 1_200 fUSD
        (uint256 reqAmount,) = desk.bondWithdrawals(maker, address(fUsd));
        assertEq(reqAmount, 1_200e6);

        // Unlock at +360s -> pays remaining 1_200 fUSD safely
        vm.warp(block.timestamp + 1);
        uint256 makerWalletBefore = fUsd.balanceOf(maker);
        vm.prank(maker);
        desk.executeBondWithdrawal(address(fUsd));

        assertEq(fUsd.balanceOf(maker) - makerWalletBefore, 1_200e6);
        assertEq(desk.makerBonds(maker, address(fUsd)), 0);
        (uint256 clearedAmount,) = desk.bondWithdrawals(maker, address(fUsd));
        assertEq(clearedAmount, 0);

        // Native QOR bond withdrawal lifecycle
        vm.startPrank(maker);
        desk.postMakerBondNative{value: 2 ether}();
        desk.requestBondWithdrawal(address(0), 2 ether);
        vm.warp(block.timestamp + 360);
        uint256 nativeBefore = maker.balance;
        desk.executeBondWithdrawal(address(0));
        vm.stopPrank();
        assertEq(maker.balance - nativeBefore, 2 ether);
        assertEq(desk.makerBonds(maker, address(0)), 0);
    }

    function test_InstitutionalRoomEnforcesPqcKeyStatusAndAllowlistAndEpoch() public {
        // Room 0 is built-in active Open Room
        (address openAdmin, bool openInst,, uint64 openEpoch, bool openActive) = desk.rooms(0);
        assertEq(openAdmin, address(0));
        assertFalse(openInst);
        assertEq(openEpoch, 0);
        assertTrue(openActive);

        // Non-existent room reverts RoomInactive
        vm.startPrank(maker);
        fUsd.approve(address(desk), 200_000e6);
        desk.deposit(address(fUsd), 200_000e6);
        desk.registerDeskPqcKey(makerPubKey);
        vm.stopPrank();

        vm.startPrank(taker);
        fEth.approve(address(desk), 50 ether);
        desk.deposit(address(fEth), 50 ether);
        vm.stopPrank();

        QoreDarkDesk.Quote memory badRoomQ = _quoteInRoom(99, 1, 1, 0);
        bytes memory badRoomSig = mockVerify.signMock(makerPubKey, desk.quoteHash(badRoomQ));
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.RoomInactive.selector);
        desk.fillQuote(badRoomQ, badRoomSig, makerPubKey, keccak256("audit"));

        // Create Institutional RWA Room (id = 1)
        address[] memory members = new address[](3);
        members[0] = maker;
        members[1] = taker;
        members[2] = charlie;
        bytes32 auditorHash = keccak256("auditor-ml-kem-1024-v1");

        vm.prank(roomAdmin);
        uint256 roomId = desk.createRoom(true, auditorHash, members);
        assertEq(roomId, 1);
        (address admin, bool inst, bytes32 aHash, uint64 epoch, bool active) = desk.rooms(roomId);
        assertEq(admin, roomAdmin);
        assertTrue(inst);
        assertEq(aHash, auditorHash);
        assertEq(epoch, 1);
        assertTrue(active);

        // Non-admin cannot modify room members; Open Room 0 cannot be modified
        vm.prank(attacker);
        vm.expectRevert(QoreDarkDesk.UnauthorizedRoomAdmin.selector);
        desk.setRoomMember(roomId, attacker, true);

        vm.prank(roomAdmin);
        vm.expectRevert(QoreDarkDesk.RoomInactive.selector);
        desk.setRoomMember(0, attacker, true);

        // 1. Reverts PqcKeyNotRegistered when 0x...0a02 pqcKeyStatus returns false for maker/taker
        QoreDarkDesk.Quote memory qEpoch1 = _quoteInRoom(roomId, 1, 1, 21);
        bytes memory sigEpoch1 = mockVerify.signMock(makerPubKey, desk.quoteHash(qEpoch1));
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.PqcKeyNotRegistered.selector);
        desk.fillQuote(qEpoch1, sigEpoch1, makerPubKey, keccak256("audit-pqc-fail"));

        // Register maker on 0x...0a02, taker still unregistered -> still PqcKeyNotRegistered
        mockKeyStatus.setKeyStatus(maker, true, 1, makerPubKey, false);
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.PqcKeyNotRegistered.selector);
        desk.fillQuote(qEpoch1, sigEpoch1, makerPubKey, keccak256("audit-taker-unreg"));

        // Register taker on 0x...0a02 -> Institutional fill succeeds in epoch 1!
        mockKeyStatus.setKeyStatus(taker, true, 1, takerPubKey, true);
        vm.prank(taker);
        desk.fillQuote(qEpoch1, sigEpoch1, makerPubKey, keccak256("audit-epoch-1"));
        assertTrue(desk.usedNonces(maker, 1));

        // 2. Revoking unrelated member charlie increments roomEpoch (1 -> 2) and invalidates old roomEpoch quotes
        QoreDarkDesk.Quote memory staleEpochQ = _quoteInRoom(roomId, 1, 2, 22);
        bytes memory staleEpochSig = mockVerify.signMock(makerPubKey, desk.quoteHash(staleEpochQ));

        vm.expectEmit(true, true, false, true);
        emit QoreDarkDesk.RoomMemberUpdated(roomId, charlie, false);
        vm.expectEmit(true, false, false, true);
        emit QoreDarkDesk.RoomEpochRotated(roomId, 2);
        vm.prank(roomAdmin);
        desk.setRoomMember(roomId, charlie, false);

        (,,, uint64 newEpoch,) = desk.rooms(roomId);
        assertEq(newEpoch, 2);

        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.StaleRoomEpoch.selector);
        desk.fillQuote(staleEpochQ, staleEpochSig, makerPubKey, keccak256("audit-stale-epoch"));

        // Fresh quote with roomEpoch = 2 succeeds
        QoreDarkDesk.Quote memory qEpoch2 = _quoteInRoom(roomId, 2, 3, 23);
        bytes memory sigEpoch2 = mockVerify.signMock(makerPubKey, desk.quoteHash(qEpoch2));
        vm.prank(taker);
        desk.fillQuote(qEpoch2, sigEpoch2, makerPubKey, keccak256("audit-epoch-2"));

        // 3. Revoking maker causes NotRoomMember revert (epoch rotates to 3)
        vm.prank(roomAdmin);
        desk.setRoomMember(roomId, maker, false);

        QoreDarkDesk.Quote memory revokedMakerQ = _quoteInRoom(roomId, 3, 4, 24);
        bytes memory revokedMakerSig = mockVerify.signMock(makerPubKey, desk.quoteHash(revokedMakerQ));
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.NotRoomMember.selector);
        desk.fillQuote(revokedMakerQ, revokedMakerSig, makerPubKey, keccak256("audit-revoked"));

        // Re-add maker and verify slashMakerDefault rejects epoch 0 / future epoch and missing taker PQC key
        vm.prank(roomAdmin);
        desk.setRoomMember(roomId, maker, true);

        QoreDarkDesk.Quote memory zeroEpochQ = _quoteInRoom(roomId, 0, 5, 25);
        bytes memory zeroEpochSig = mockVerify.signMock(makerPubKey, desk.quoteHash(zeroEpochQ));
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.StaleRoomEpoch.selector);
        desk.slashMakerDefault(zeroEpochQ, zeroEpochSig, makerPubKey);

        QoreDarkDesk.Quote memory futureEpochQ = _quoteInRoom(roomId, 4, 6, 26);
        bytes memory futureEpochSig = mockVerify.signMock(makerPubKey, desk.quoteHash(futureEpochQ));
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.StaleRoomEpoch.selector);
        desk.slashMakerDefault(futureEpochQ, futureEpochSig, makerPubKey);

        mockKeyStatus.setKeyStatus(taker, false, 0, "", false);
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.PqcKeyNotRegistered.selector);
        desk.slashMakerDefault(revokedMakerQ, revokedMakerSig, makerPubKey);
    }

    function test_RevokingDefaultingMakerInInstitutionalRoomDoesNotShieldFromSlash() public {
        address[] memory members = new address[](2);
        members[0] = maker;
        members[1] = taker;

        vm.prank(roomAdmin);
        uint256 roomId = desk.createRoom(true, keccak256("auditor-ml-kem-1024-v1"), members);

        mockKeyStatus.setKeyStatus(maker, true, 1, makerPubKey, true);
        mockKeyStatus.setKeyStatus(taker, true, 1, takerPubKey, true);

        vm.startPrank(maker);
        fUsd.approve(address(desk), 27_000e6);
        desk.postMakerBond(address(fUsd), 2_000e6);
        desk.deposit(address(fUsd), 25_000e6);
        desk.registerDeskPqcKey(makerPubKey);
        vm.stopPrank();

        vm.startPrank(taker);
        fEth.approve(address(desk), 10 ether);
        desk.deposit(address(fEth), 10 ether);
        vm.stopPrank();

        // Maker signs quote in epoch 1, then pulls liquidity AND gets kicked / drops 0x...0a02 registration
        QoreDarkDesk.Quote memory q = _quoteInRoom(roomId, 1, 1, 50);
        bytes memory sig = mockVerify.signMock(makerPubKey, desk.quoteHash(q));

        vm.prank(maker);
        desk.withdrawTo(address(fUsd), 25_000e6, maker);
        vm.prank(roomAdmin);
        desk.setRoomMember(roomId, maker, false);
        mockKeyStatus.setKeyStatus(maker, false, 0, "", false);

        (,,, uint64 bumpedEpoch,) = desk.rooms(roomId);
        assertEq(bumpedEpoch, 2);
        assertFalse(desk.roomMembers(roomId, maker));

        // fillQuote on revoked Maker's quote MUST still revert NotRoomMember
        vm.prank(taker);
        vm.expectRevert(QoreDarkDesk.NotRoomMember.selector);
        desk.fillQuote(q, sig, makerPubKey, keccak256("audit-blocked"));

        // Victim Taker CAN STILL slash the rogue Maker (5% of 25_000 fUSD = 1_250 fUSD, split 50/50)
        vm.prank(taker);
        uint256 slashed = desk.slashMakerDefault(q, sig, makerPubKey);
        assertEq(slashed, 1_250e6);
        assertEq(desk.makerBonds(maker, address(fUsd)), 750e6);
        assertEq(desk.balances(taker, address(fUsd)), 625e6);
        assertEq(desk.balances(feeCollector, address(fUsd)), 625e6);
    }

    function test_UnboundInventoryGroupZeroAndTinySlashMinOne() public {
        vm.startPrank(maker);
        fUsd.approve(address(desk), 100_000e6 + 500e6);
        desk.postMakerBond(address(fUsd), 500e6);
        desk.deposit(address(fUsd), 100_000e6);
        desk.registerDeskPqcKey(makerPubKey);
        vm.stopPrank();

        vm.startPrank(taker);
        fEth.approve(address(desk), 20 ether);
        desk.deposit(address(fEth), 20 ether);
        vm.stopPrank();

        // inventoryGroupId == 0 allows independent concurrent fills without locking group 0
        QoreDarkDesk.Quote memory q1 = _quote(taker, 40_000e6, 5 ether, 1, 0);
        QoreDarkDesk.Quote memory q2 = _quote(taker, 40_000e6, 5 ether, 2, 0);
        bytes memory sig1 = mockVerify.signMock(makerPubKey, desk.quoteHash(q1));
        bytes memory sig2 = mockVerify.signMock(makerPubKey, desk.quoteHash(q2));

        vm.startPrank(taker);
        desk.fillQuote(q1, sig1, makerPubKey, keccak256("audit-z1"));
        desk.fillQuote(q2, sig2, makerPubKey, keccak256("audit-z2"));
        vm.stopPrank();
        assertFalse(desk.groupConsumed(maker, 0));

        // Tiny defaulted quote (makerAmount = 10 -> 5% rounds to 0, floored up to 1 unit)
        vm.prank(maker);
        desk.withdrawTo(address(fUsd), 20_000e6, maker);

        QoreDarkDesk.Quote memory tinyDefaultQ = _quote(taker, 10, 1 ether, 3, 0);
        bytes memory tinySig = mockVerify.signMock(makerPubKey, desk.quoteHash(tinyDefaultQ));

        vm.prank(taker);
        uint256 slashed = desk.slashMakerDefault(tinyDefaultQ, tinySig, makerPubKey);
        assertEq(slashed, 1);
        assertEq(desk.makerBonds(maker, address(fUsd)), 500e6 - 1);
        assertEq(desk.balances(taker, address(fUsd)), 80_000e6 + 1);
        assertEq(desk.balances(feeCollector, address(fUsd)), 0);
    }

    function test_TakerStatsIncrementTrustlesslyOnFill() public {
        vm.startPrank(maker);
        fUsd.approve(address(desk), 200_000e6);
        desk.deposit(address(fUsd), 200_000e6);
        desk.registerDeskPqcKey(makerPubKey);
        vm.stopPrank();

        vm.startPrank(taker);
        fEth.approve(address(desk), 50 ether);
        desk.deposit(address(fEth), 50 ether);
        vm.stopPrank();

        (uint64 fills0, uint64 aborts0, uint256 notional0) = desk.takerStats(taker);
        assertEq(fills0, 0);
        assertEq(aborts0, 0);
        assertEq(notional0, 0);

        QoreDarkDesk.Quote memory q1 = _quote(taker, 50_000e6, 10 ether, 1, 31);
        bytes memory sig1 = mockVerify.signMock(makerPubKey, desk.quoteHash(q1));
        vm.prank(taker);
        desk.fillQuote(q1, sig1, makerPubKey, keccak256("audit-1"));

        (uint64 fills1, uint64 aborts1, uint256 notional1) = desk.takerStats(taker);
        assertEq(fills1, 1);
        assertEq(aborts1, 0);
        assertEq(notional1, 10 ether);

        QoreDarkDesk.Quote memory q2 = _quote(taker, 40_000e6, 15 ether, 2, 32);
        bytes memory sig2 = mockVerify.signMock(makerPubKey, desk.quoteHash(q2));
        vm.prank(taker);
        desk.fillQuote(q2, sig2, makerPubKey, keccak256("audit-2"));

        (uint64 fills2, uint64 aborts2, uint256 notional2) = desk.takerStats(taker);
        assertEq(fills2, 2);
        assertEq(aborts2, 0);
        assertEq(notional2, 25 ether);
    }

    function _quote(address taker_, uint256 makerAmt, uint256 takerAmt, uint64 nonce_, uint64 groupId_)
        internal
        view
        returns (QoreDarkDesk.Quote memory)
    {
        return QoreDarkDesk.Quote({
            rfqId: keccak256(abi.encodePacked("rfq-", taker_, nonce_, groupId_)),
            roomId: 0,
            roomEpoch: 0,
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

    function _quoteInRoom(uint256 roomId_, uint64 roomEpoch_, uint64 nonce_, uint64 groupId_)
        internal
        view
        returns (QoreDarkDesk.Quote memory)
    {
        return QoreDarkDesk.Quote({
            rfqId: keccak256(abi.encodePacked("rfq-room-", roomId_, nonce_)),
            roomId: roomId_,
            roomEpoch: roomEpoch_,
            maker: maker,
            taker: taker,
            makerToken: address(fUsd),
            makerAmount: 25_000e6,
            takerToken: address(fEth),
            takerAmount: 5 ether,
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
