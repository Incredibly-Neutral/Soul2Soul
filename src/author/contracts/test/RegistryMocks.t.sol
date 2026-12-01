// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {S2SRegistry} from "../src/S2SRegistry.sol";

/**
 * NOTE ON THE FILE NAME: `.t.sol`, not `.sol`. `hardhat-deploy`'s
 * `generateTypedArtifacts` hook skips every artifact path ending in `.t.sol`,
 * so these fixtures are compiled and resolvable by name in tests without being
 * published as part of the package ABI surface.
 */

/// @notice The proxy the registry is deployed behind, named so the suite can
///         deploy it without publishing a new contract in `src/`.
contract RegistryProxy is ERC1967Proxy {
    constructor(address logic, bytes memory data) ERC1967Proxy(logic, data) {}
}

/// @notice The second implementation for the upgrade test: the same storage and
///         rules, plus a function the first implementation does not have.
contract S2SRegistryV2 is S2SRegistry {
    function implementationVersion() external pure returns (uint256) {
        return 2;
    }
}

/**
 * @title MockGovernance
 * @notice Governance and the protocol Safe must have code (the registry checks
 *         both), and their functions are `msg.sender == governance` /
 *         `msg.sender == protocolSafe`. This forwards a call so the fixture can
 *         act as either role from a test.
 */
contract MockGovernance {

    function execute(address target, bytes calldata data) external payable returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return ret;
    }
}
