// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Verified QoreChain Diana (Chain 9800) PQC precompile addresses (lowercase for Solidity 0.8.24 EIP-55).
address constant PQC_VERIFY_PRECOMPILE = 0x0000000000000000000000000000000000000a01;
address constant PQC_KEY_STATUS_PRECOMPILE = 0x0000000000000000000000000000000000000a02;

/// @title IPqcVerify
/// @notice Interface for QoreChain precompile `0x...0a01` (selector `0xf52bde0a`).
interface IPqcVerify {
    function pqcVerify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external
        view
        returns (bool valid);
}

/// @title IPqcKeyStatus
/// @notice Interface for QoreChain precompile `0x...0a02` (selector `0x850dfe51`).
interface IPqcKeyStatus {
    function pqcKeyStatus(address account)
        external
        view
        returns (bool registered, uint8 algorithmId, bytes memory pubkey, bool possessionProven);
}

/// @title IQorePqcPrecompile
/// @notice Combined verified interface matching live Chain 9800 static PQC precompiles.
interface IQorePqcPrecompile is IPqcVerify, IPqcKeyStatus {}
