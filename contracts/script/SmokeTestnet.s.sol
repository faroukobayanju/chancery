// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";

interface IERC20MetadataProbe {
    function name() external view returns (string memory);
    function symbol() external view returns (string memory);
    function decimals() external view returns (uint8);
}

/// @title SmokeTestnet
/// @notice Live read-only probe verifying QoreChain Diana (Chain 9800) ERC-20 tokens
///         and documenting the verified PQC precompile staticcall interfaces.
/// @dev Verified live Chain 9800 IQorePQC precompile signatures:
///      - 0x0000000000000000000000000000000000000a01:
///          pqcVerify(bytes pubkey, bytes signature, bytes message) external view returns (bool valid)
///          selector = 0xf52bde0a
///      - 0x0000000000000000000000000000000000000a02:
///          pqcKeyStatus(address account) external view returns (bool registered, uint8 algorithmId, bytes pubkey, bool possessionProven)
///          selector = 0x850dfe51
///      Note: Foundry's local revm fork only forks EVM state/bytecode and does not simulate
///      QoreChain's Go static precompiles (returning 0 bytes locally). Live precompile execution
///      is verified via eth_call against https://evm-testnet.qore.host (see packages/shared sdk-probe.test.ts)
///      and via on-chain strict mode (`runStrict()`).
contract SmokeTestnet is Script {
    uint256 public constant DIANA_CHAIN_ID = 9800;

    address public constant FUSD = 0x97143B771D34ddb9130b807b135Ae675A5a963CA;
    address public constant FETH = 0x02292293c13880a26242690eb70a0e42B8E91c28;
    address public constant FBTC = 0x4604e7E45b2ecdbfbDc157103f5B2b62cb16451A;

    address public constant PQC_VERIFY_PRECOMPILE = 0x0000000000000000000000000000000000000a01;
    address public constant PQC_KEY_STATUS_PRECOMPILE = 0x0000000000000000000000000000000000000a02;

    uint256 public constant ML_DSA_87_PUBKEY_LEN = 2592;
    uint256 public constant ML_DSA_87_SIG_LEN = 4627;

    function run() external view {
        _runProbe(false);
    }

    function runStrict() external view {
        _runProbe(true);
    }

    function _runProbe(bool requirePrecompileReturn) internal view {
        require(block.chainid == DIANA_CHAIN_ID, "SmokeTestnet: unexpected chainid");

        _probeToken(FUSD, "fUSD", 6);
        _probeToken(FETH, "fETH", 18);
        _probeToken(FBTC, "fBTC", 8);

        _probePqcKeyStatus(address(1), requirePrecompileReturn);
        _probePqcVerifyLengths(requirePrecompileReturn);

        console2.log("QoreChain Diana (9800) live smoke probe PASSED");
    }

    function _probeToken(address token, string memory expectedSymbol, uint8 expectedDecimals) internal view {
        string memory sym = IERC20MetadataProbe(token).symbol();
        uint8 dec = IERC20MetadataProbe(token).decimals();
        require(keccak256(bytes(sym)) == keccak256(bytes(expectedSymbol)), "SmokeTestnet: symbol mismatch");
        require(dec == expectedDecimals, "SmokeTestnet: decimals mismatch");
        console2.log("Verified token:", sym, token, dec);
    }

    function _probePqcKeyStatus(address account, bool requireNonEmpty) internal view {
        (bool ok, bytes memory ret) = PQC_KEY_STATUS_PRECOMPILE.staticcall(
            abi.encodeWithSignature("pqcKeyStatus(address)", account)
        );
        if (ret.length == 0) {
            require(!requireNonEmpty, "SmokeTestnet: pqcKeyStatus inactive or empty return");
            console2.log("pqcKeyStatus returned 0 bytes in local revm fork (expected; live RPC tested via eth_call)");
            return;
        }
        require(ok && ret.length >= 128, "SmokeTestnet: pqcKeyStatus malformed");
        (bool registered, uint8 algorithmId, bytes memory pubkey, bool possessionProven) =
            abi.decode(ret, (bool, uint8, bytes, bool));
        console2.log("pqcKeyStatus registered:", registered, "alg:", algorithmId);
        console2.log("pqcKeyStatus pubkey len:", pubkey.length, "pop:", possessionProven);
    }

    function _probePqcVerifyLengths(bool requireNonEmpty) internal view {
        bytes memory dummyPubKey = new bytes(ML_DSA_87_PUBKEY_LEN);
        bytes memory dummySig = new bytes(ML_DSA_87_SIG_LEN);
        bytes memory dummyMsg = abi.encodePacked(keccak256("qoredark-smoke-probe"));

        (bool ok, bytes memory ret) = PQC_VERIFY_PRECOMPILE.staticcall(
            abi.encodeWithSignature("pqcVerify(bytes,bytes,bytes)", dummyPubKey, dummySig, dummyMsg)
        );
        if (ret.length == 0) {
            require(!requireNonEmpty, "SmokeTestnet: pqcVerify inactive or empty return");
            console2.log("pqcVerify returned 0 bytes in local revm fork (expected; live RPC tested via eth_call)");
            return;
        }
        require(ok && ret.length >= 32, "SmokeTestnet: pqcVerify malformed");
        bool valid = abi.decode(ret, (bool));
        require(!valid, "SmokeTestnet: zero ML-DSA-87 bytes unexpectedly verified");
        console2.log("pqcVerify active & fail-closed on zero signature:", !valid);
    }
}
