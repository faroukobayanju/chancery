// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IPqcVerify, IPqcKeyStatus} from "../interfaces/IPqcPrecompiles.sol";

/// @title MockPrecompileBase
/// @notice Shared failure-mode simulator (empty `0x`, short payload, or revert) for local Foundry PQC tests.
abstract contract MockPrecompileBase {
    bool public returnEmpty;
    bool public shouldRevert;
    uint256 public shortReturnLen;

    function setReturnEmpty(bool value) external {
        returnEmpty = value;
    }

    function setShouldRevert(bool value) external {
        shouldRevert = value;
    }

    function setShortReturnLen(uint256 len) external {
        shortReturnLen = len;
    }

    function _maybeSimulateFailure() internal view {
        if (shouldRevert) revert("MockPrecompile: forced revert");
        if (returnEmpty) {
            assembly {
                return(0, 0)
            }
        }
        uint256 shortLen = shortReturnLen;
        if (shortLen > 0) {
            bytes memory buf = new bytes(shortLen);
            assembly {
                return(add(buf, 0x20), shortLen)
            }
        }
    }
}

/// @title MockPqcVerify
/// @notice Deterministic local Foundry mock for QoreChain's ML-DSA-87 precompile `0x...0a01`.
contract MockPqcVerify is MockPrecompileBase, IPqcVerify {
    uint256 private constant PUBKEY_LEN = 2592;
    uint256 private constant SIG_LEN = 4627;

    bytes32 private immutable _zeroTailHash;
    mapping(bytes32 callDigest => bool approved) public approvedVectors;

    constructor() {
        _zeroTailHash = keccak256(new bytes(SIG_LEN - 32));
    }

    /// @notice Explicitly approves an arbitrary `(pubkey, signature, message)` tuple (e.g., real FIPS-204 vectors).
    function setApprovedVector(bytes calldata pubkey, bytes calldata signature, bytes calldata message, bool approved)
        external
    {
        approvedVectors[keccak256(abi.encode(pubkey, signature, message))] = approved;
    }

    /// @notice Produces a deterministic 4627-byte mock signature bound to `(pubkey, digest)`.
    function signMock(bytes calldata pubkey, bytes32 digest) external pure returns (bytes memory sig) {
        require(pubkey.length == PUBKEY_LEN, "MockPqcVerify: invalid pubkey length");
        bytes32 tag = keccak256(abi.encodePacked("MOCK_ML_DSA_87", keccak256(pubkey), digest));
        sig = new bytes(SIG_LEN);
        assembly {
            mstore(add(sig, 0x20), tag)
        }
    }

    /// @inheritdoc IPqcVerify
    function pqcVerify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external
        view
        override
        returns (bool valid)
    {
        _maybeSimulateFailure();
        if (pubkey.length != PUBKEY_LEN || signature.length != SIG_LEN || message.length == 0) {
            return false;
        }
        if (approvedVectors[keccak256(abi.encode(pubkey, signature, message))]) {
            return true;
        }
        bytes32 expectedTag = keccak256(abi.encodePacked("MOCK_ML_DSA_87", keccak256(pubkey), message));
        return bytes32(signature[0:32]) == expectedTag && keccak256(signature[32:]) == _zeroTailHash;
    }
}

/// @title MockPqcKeyStatus
/// @notice Local Foundry mock for QoreChain's 4-output `pqcKeyStatus` precompile `0x...0a02`.
contract MockPqcKeyStatus is MockPrecompileBase, IPqcKeyStatus {
    struct Status {
        bool registered;
        uint8 algorithmId;
        bytes pubkey;
        bool possessionProven;
    }

    mapping(address account => Status status) private _statuses;

    function setKeyStatus(
        address account,
        bool registered,
        uint8 algorithmId,
        bytes calldata pubkey,
        bool possessionProven
    ) external {
        _statuses[account] = Status({
            registered: registered, algorithmId: algorithmId, pubkey: pubkey, possessionProven: possessionProven
        });
    }

    /// @inheritdoc IPqcKeyStatus
    function pqcKeyStatus(address account)
        external
        view
        override
        returns (bool registered, uint8 algorithmId, bytes memory pubkey, bool possessionProven)
    {
        _maybeSimulateFailure();
        Status storage s = _statuses[account];
        return (s.registered, s.algorithmId, s.pubkey, s.possessionProven);
    }
}

/// @title MockERC20
/// @notice Configurable-decimals ERC-20 test token for local Foundry vault tests.
contract MockERC20 is ERC20 {
    uint8 private immutable _decimals;

    constructor(string memory name_, string memory symbol_, uint8 decimals_) ERC20(name_, symbol_) {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
