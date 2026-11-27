// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IPqcVerify, IPqcKeyStatus} from "../interfaces/IPqcPrecompiles.sol";

/// @title PqcLib
/// @notice Fail-closed wrapper around QoreChain's ML-DSA-87 (`0x...0a01` / `0x...0a02`) static precompiles.
library PqcLib {
    uint8 internal constant ML_DSA_87_ALGORITHM_ID = 1;
    uint256 internal constant ML_DSA_87_PUBKEY_LEN = 2592;
    uint256 internal constant ML_DSA_87_SIG_LEN = 4627;
    uint256 private constant KEY_STATUS_MIN_RETURN_BYTES = 160;

    error PrecompileInactive();
    error InvalidPubKeyLength();
    error InvalidSigLength();

    /// @notice Validates exact FIPS-204 ML-DSA-87 public key and signature byte lengths.
    function validateMlDsa87Lengths(bytes calldata sig, bytes calldata pubKey) internal pure {
        if (pubKey.length != ML_DSA_87_PUBKEY_LEN) revert InvalidPubKeyLength();
        if (sig.length != ML_DSA_87_SIG_LEN) revert InvalidSigLength();
    }

    /// @notice Verifies a raw 32-byte digest with ML-DSA-87 via `0x...0a01`, failing closed on inactive/short returns.
    function verifyMlDsa87(address precompile, bytes32 digest, bytes calldata sig, bytes calldata pubKey)
        internal
        view
        returns (bool)
    {
        validateMlDsa87Lengths(sig, pubKey);
        if (precompile == address(0)) revert PrecompileInactive();

        // Chain 9800 `pqcVerify` parameter order: (pubkey, signature, raw 32-byte message).
        (bool ok, bytes memory ret) = precompile.staticcall(
            abi.encodeWithSelector(IPqcVerify.pqcVerify.selector, pubKey, sig, abi.encodePacked(digest))
        );
        if (!ok || ret.length < 32) revert PrecompileInactive();
        return abi.decode(ret, (bool));
    }

    /// @notice Returns true if `account` has an active ML-DSA-87 (algorithmId == 1, 2592-byte) key on `0x...0a02`.
    function isQuantumReady(address precompile, address account) internal view returns (bool) {
        (bool ready,) = _queryKeyStatus(precompile, account);
        return ready;
    }

    /// @notice Returns `(true, keccak256(pubkey))` when `account` has an active ML-DSA-87 key on `0x...0a02`, else `(false, bytes32(0))`.
    function getRegisteredKeyHash(address precompile, address account)
        internal
        view
        returns (bool registered, bytes32 pubKeyHash)
    {
        (bool ready, bytes memory pk) = _queryKeyStatus(precompile, account);
        if (!ready) return (false, bytes32(0));
        return (true, keccak256(pk));
    }

    function _queryKeyStatus(address precompile, address account)
        private
        view
        returns (bool ready, bytes memory pubkey)
    {
        if (precompile == address(0)) revert PrecompileInactive();

        (bool ok, bytes memory ret) =
            precompile.staticcall(abi.encodeWithSelector(IPqcKeyStatus.pqcKeyStatus.selector, account));
        if (!ok || ret.length < KEY_STATUS_MIN_RETURN_BYTES) revert PrecompileInactive();

        // Decode all 4 live outputs; Chain 9800 accounts may have registered keys before PoP is set.
        (bool registered, uint8 algorithmId, bytes memory pk,) = abi.decode(ret, (bool, uint8, bytes, bool));
        ready = registered && algorithmId == ML_DSA_87_ALGORITHM_ID && pk.length == ML_DSA_87_PUBKEY_LEN;
        pubkey = pk;
    }
}
