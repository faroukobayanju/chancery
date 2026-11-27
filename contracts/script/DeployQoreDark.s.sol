// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {PQC_VERIFY_PRECOMPILE, PQC_KEY_STATUS_PRECOMPILE} from "../src/interfaces/IPqcPrecompiles.sol";
import {QoreDarkDesk} from "../src/QoreDarkDesk.sol";

/// @title DeployQoreDark
/// @notice Deploys `QoreDarkDesk` wired to QoreChain Diana (Chain 9800) PQC precompiles (`0x...0a01` / `0x...0a02`)
///         and initializes Institutional RWA Room #1 alongside built-in Open Room #0.
contract DeployQoreDark is Script {
    bytes32 public constant DEFAULT_AUDITOR_KEM_KEY_HASH = keccak256("qoredark:default-auditor-ml-kem-1024-v1");

    function run() external returns (QoreDarkDesk desk, uint256 institutionalRoomId) {
        uint256 deployerPrivateKey = vm.envOr("DEPLOYER_PRIVATE_KEY", uint256(0));
        address deployer = deployerPrivateKey != 0 ? vm.addr(deployerPrivateKey) : msg.sender;

        bytes32 auditorKemKeyHash = vm.envOr("AUDITOR_KEM_KEY_HASH", DEFAULT_AUDITOR_KEM_KEY_HASH);

        address[] memory defaultMembers = new address[](1);
        defaultMembers[0] = deployer;
        address[] memory initialMembers = vm.envOr("INITIAL_ROOM_MEMBERS", ",", defaultMembers);

        if (deployerPrivateKey != 0) {
            vm.startBroadcast(deployerPrivateKey);
        } else {
            vm.startBroadcast();
        }

        desk = new QoreDarkDesk(0, deployer, PQC_VERIFY_PRECOMPILE, PQC_KEY_STATUS_PRECOMPILE);
        institutionalRoomId = desk.createRoom(true, auditorKemKeyHash, initialMembers);

        vm.stopBroadcast();

        require(desk.pqcVerifyAddr() == PQC_VERIFY_PRECOMPILE, "DeployQoreDark: pqcVerify mismatch");
        require(desk.pqcKeyStatusAddr() == PQC_KEY_STATUS_PRECOMPILE, "DeployQoreDark: pqcKeyStatus mismatch");
        require(desk.protocolFeeBps() == 0, "DeployQoreDark: unexpected fee bps");
        require(desk.feeRecipient() == deployer, "DeployQoreDark: feeRecipient mismatch");
        require(institutionalRoomId == 1, "DeployQoreDark: unexpected roomId");

        (, bool openInst,, uint64 openEpoch, bool openActive) = desk.rooms(0);
        require(!openInst && openEpoch == 0 && openActive, "DeployQoreDark: invalid Open Room 0");

        (, bool rwaInst, bytes32 rwaAuditorHash, uint64 rwaEpoch, bool rwaActive) = desk.rooms(institutionalRoomId);
        require(
            rwaInst && rwaAuditorHash == auditorKemKeyHash && rwaEpoch == 1 && rwaActive,
            "DeployQoreDark: invalid Institutional Room 1"
        );

        console2.log("Chain ID:", block.chainid);
        console2.log("Deployer:", deployer);
        console2.log("QoreDarkDesk:", address(desk));
        console2.log("Open Room ID:", uint256(0));
        console2.log("Institutional Room ID:", institutionalRoomId);
        console2.logBytes32(auditorKemKeyHash);
    }
}
