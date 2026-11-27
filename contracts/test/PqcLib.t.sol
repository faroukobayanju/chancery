// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {
    IPqcVerify,
    IPqcKeyStatus,
    PQC_VERIFY_PRECOMPILE,
    PQC_KEY_STATUS_PRECOMPILE
} from "../src/interfaces/IPqcPrecompiles.sol";
import {PqcLib} from "../src/libraries/PqcLib.sol";
import {MockPqcVerify, MockPqcKeyStatus} from "../src/mocks/MockPqcPrecompiles.sol";

/// @dev External harness so Foundry's `vm.expectRevert` targets external frames cleanly.
contract PqcLibHarness {
    function verifyMlDsa87(address precompile, bytes32 digest, bytes calldata sig, bytes calldata pubKey)
        external
        view
        returns (bool)
    {
        return PqcLib.verifyMlDsa87(precompile, digest, sig, pubKey);
    }

    function isQuantumReady(address precompile, address account) external view returns (bool) {
        return PqcLib.isQuantumReady(precompile, account);
    }

    function getRegisteredKeyHash(address precompile, address account)
        external
        view
        returns (bool registered, bytes32 pubKeyHash)
    {
        return PqcLib.getRegisteredKeyHash(precompile, account);
    }
}

contract PqcLibTest is Test {
    PqcLibHarness internal harness;
    MockPqcVerify internal mockVerify;
    MockPqcKeyStatus internal mockKeyStatus;

    bytes internal validPubKey;
    bytes32 internal testDigest;
    bytes internal validSig;

    function setUp() public {
        harness = new PqcLibHarness();
        mockVerify = new MockPqcVerify();
        mockKeyStatus = new MockPqcKeyStatus();

        validPubKey = _makePubKey(0xA1);
        testDigest = keccak256("qoredark:pqc-lib:test-digest");
        validSig = mockVerify.signMock(validPubKey, testDigest);
    }

    function test_VerifiedPrecompileConstantsAndSelectorsMatchChain9800() public pure {
        assertEq(PQC_VERIFY_PRECOMPILE, 0x0000000000000000000000000000000000000a01);
        assertEq(PQC_KEY_STATUS_PRECOMPILE, 0x0000000000000000000000000000000000000a02);
        assertEq(IPqcVerify.pqcVerify.selector, bytes4(0xf52bde0a));
        assertEq(IPqcKeyStatus.pqcKeyStatus.selector, bytes4(0x850dfe51));
        assertEq(PqcLib.ML_DSA_87_PUBKEY_LEN, 2592);
        assertEq(PqcLib.ML_DSA_87_SIG_LEN, 4627);
        assertEq(PqcLib.ML_DSA_87_ALGORITHM_ID, 1);
    }

    function test_VerifyRevertsOnEmptyPrecompileReturn() public {
        // Empty `0x` from mock precompile
        mockVerify.setReturnEmpty(true);
        vm.expectRevert(PqcLib.PrecompileInactive.selector);
        harness.verifyMlDsa87(address(mockVerify), testDigest, validSig, validPubKey);

        // EOA with no deployed code (simulates inactive precompile in local revm)
        address inactiveEoa = address(0xBEEF);
        vm.expectRevert(PqcLib.PrecompileInactive.selector);
        harness.verifyMlDsa87(inactiveEoa, testDigest, validSig, validPubKey);

        // Zero address
        vm.expectRevert(PqcLib.PrecompileInactive.selector);
        harness.verifyMlDsa87(address(0), testDigest, validSig, validPubKey);

        // Short return (< 32 bytes)
        mockVerify.setReturnEmpty(false);
        mockVerify.setShortReturnLen(16);
        vm.expectRevert(PqcLib.PrecompileInactive.selector);
        harness.verifyMlDsa87(address(mockVerify), testDigest, validSig, validPubKey);

        // Precompile revert
        mockVerify.setShortReturnLen(0);
        mockVerify.setShouldRevert(true);
        vm.expectRevert(PqcLib.PrecompileInactive.selector);
        harness.verifyMlDsa87(address(mockVerify), testDigest, validSig, validPubKey);
    }

    function test_VerifyRevertsOnInvalidPubKeyOrSigLength() public {
        bytes memory shortPubKey = new bytes(2591);
        vm.expectRevert(PqcLib.InvalidPubKeyLength.selector);
        harness.verifyMlDsa87(address(mockVerify), testDigest, validSig, shortPubKey);

        bytes memory longPubKey = new bytes(2593);
        vm.expectRevert(PqcLib.InvalidPubKeyLength.selector);
        harness.verifyMlDsa87(address(mockVerify), testDigest, validSig, longPubKey);

        bytes memory emptyPubKey = new bytes(0);
        vm.expectRevert(PqcLib.InvalidPubKeyLength.selector);
        harness.verifyMlDsa87(address(mockVerify), testDigest, validSig, emptyPubKey);

        bytes memory shortSig = new bytes(4626);
        vm.expectRevert(PqcLib.InvalidSigLength.selector);
        harness.verifyMlDsa87(address(mockVerify), testDigest, shortSig, validPubKey);

        bytes memory longSig = new bytes(4628);
        vm.expectRevert(PqcLib.InvalidSigLength.selector);
        harness.verifyMlDsa87(address(mockVerify), testDigest, longSig, validPubKey);

        bytes memory emptySig = new bytes(0);
        vm.expectRevert(PqcLib.InvalidSigLength.selector);
        harness.verifyMlDsa87(address(mockVerify), testDigest, emptySig, validPubKey);
    }

    function test_VerifyValidSignatureAndRejectWrongDigestOrTamperedBytes() public view {
        assertTrue(harness.verifyMlDsa87(address(mockVerify), testDigest, validSig, validPubKey));

        // Wrong digest returns false
        bytes32 wrongDigest = keccak256("qoredark:wrong-digest");
        assertFalse(harness.verifyMlDsa87(address(mockVerify), wrongDigest, validSig, validPubKey));

        // Wrong pubKey returns false
        bytes memory otherPubKey = _makePubKey(0xB2);
        assertFalse(harness.verifyMlDsa87(address(mockVerify), testDigest, validSig, otherPubKey));

        // Flip 1 bit in signature tail
        bytes memory tamperedSig = new bytes(validSig.length);
        for (uint256 i = 0; i < validSig.length; i++) {
            tamperedSig[i] = validSig[i];
        }
        tamperedSig[4000] = bytes1(uint8(tamperedSig[4000]) ^ 0x01);
        assertFalse(harness.verifyMlDsa87(address(mockVerify), testDigest, tamperedSig, validPubKey));
    }

    function test_IsQuantumReadyFailClosedAndValidatesFourOutputs() public {
        address alice = address(0xA11CE);

        // Empty return -> reverts PrecompileInactive
        mockKeyStatus.setReturnEmpty(true);
        vm.expectRevert(PqcLib.PrecompileInactive.selector);
        harness.isQuantumReady(address(mockKeyStatus), alice);

        // Short return (< 160 bytes) -> reverts PrecompileInactive
        mockKeyStatus.setReturnEmpty(false);
        mockKeyStatus.setShortReturnLen(128);
        vm.expectRevert(PqcLib.PrecompileInactive.selector);
        harness.isQuantumReady(address(mockKeyStatus), alice);

        // Zero address -> reverts PrecompileInactive
        vm.expectRevert(PqcLib.PrecompileInactive.selector);
        harness.isQuantumReady(address(0), alice);

        mockKeyStatus.setShortReturnLen(0);

        // Unregistered (160-byte ABI payload) -> false
        assertFalse(harness.isQuantumReady(address(mockKeyStatus), alice));

        // Wrong algorithmId (2 != 1) -> false
        mockKeyStatus.setKeyStatus(alice, true, 2, validPubKey, true);
        assertFalse(harness.isQuantumReady(address(mockKeyStatus), alice));

        // Wrong pubkey length -> false
        mockKeyStatus.setKeyStatus(alice, true, 1, new bytes(32), true);
        assertFalse(harness.isQuantumReady(address(mockKeyStatus), alice));

        // Registered ML-DSA-87 even with possessionProven = false (matches live Chain 9800) -> true
        mockKeyStatus.setKeyStatus(alice, true, 1, validPubKey, false);
        assertTrue(harness.isQuantumReady(address(mockKeyStatus), alice));

        // Registered ML-DSA-87 with possessionProven = true -> true
        mockKeyStatus.setKeyStatus(alice, true, 1, validPubKey, true);
        assertTrue(harness.isQuantumReady(address(mockKeyStatus), alice));
    }

    function test_GetRegisteredKeyHashReturnsKeccakWhenReady() public {
        address bob = address(0xB0B);

        (bool regBefore, bytes32 hashBefore) = harness.getRegisteredKeyHash(address(mockKeyStatus), bob);
        assertFalse(regBefore);
        assertEq(hashBefore, bytes32(0));

        mockKeyStatus.setKeyStatus(bob, true, 1, validPubKey, false);
        (bool regAfter, bytes32 hashAfter) = harness.getRegisteredKeyHash(address(mockKeyStatus), bob);
        assertTrue(regAfter);
        assertEq(hashAfter, keccak256(validPubKey));

        mockKeyStatus.setReturnEmpty(true);
        vm.expectRevert(PqcLib.PrecompileInactive.selector);
        harness.getRegisteredKeyHash(address(mockKeyStatus), bob);
    }

    function _makePubKey(uint8 seedByte) internal pure returns (bytes memory pk) {
        pk = new bytes(2592);
        pk[0] = bytes1(seedByte);
        pk[2591] = bytes1(seedByte ^ 0x5A);
    }
}
