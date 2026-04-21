// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity >=0.8.17;

import {Identity} from "./IIdentity.sol";

/// @title MockIdentityPrecompile
/// @notice In-memory stand-in for the Identity precompile used by hardhat
///         unit tests. Mirrors the read-only ABI exposed by the precompile
///         at 0x0901; tests can seed identities through `setIdentity`, which
///         is NOT present on the real precompile (which is read-only).
contract MockIdentityPrecompile {
    mapping(string => Identity) private byBech32;
    mapping(address => string) private bech32ByEvm;

    /// @dev Test-only setter. Production identities are managed by x/identity.
    function setIdentity(
        address evmAddr,
        string calldata role,
        string calldata status,
        string calldata name
    ) external {
        string memory addr = _addrToString(evmAddr);
        byBech32[addr] = Identity({
            addr: addr,
            name: name,
            role: role,
            status: status,
            metadata: "",
            registeredAt: int64(uint64(block.timestamp)),
            updatedAt: int64(uint64(block.timestamp))
        });
        bech32ByEvm[evmAddr] = addr;
    }

    function getIdentity(string calldata addr)
        external
        view
        returns (Identity memory identity, bool found)
    {
        identity = byBech32[addr];
        found = bytes(identity.addr).length > 0;
    }

    function getIdentityByEvmAddress(address evmAddr)
        external
        view
        returns (Identity memory identity, bool found)
    {
        string memory addr = bech32ByEvm[evmAddr];
        if (bytes(addr).length == 0) {
            return (identity, false);
        }
        identity = byBech32[addr];
        found = bytes(identity.addr).length > 0;
    }

    function hasRole(string calldata addr, string calldata role)
        external
        view
        returns (bool)
    {
        Identity memory id = byBech32[addr];
        if (bytes(id.addr).length == 0) return false;
        if (keccak256(bytes(id.status)) != keccak256(bytes("active"))) return false;
        return keccak256(bytes(id.role)) == keccak256(bytes(role));
    }

    function isRegistered(string calldata addr) external view returns (bool) {
        return bytes(byBech32[addr].addr).length > 0;
    }

    function _addrToString(address a) private pure returns (string memory) {
        bytes memory s = new bytes(42);
        bytes memory hexChars = "0123456789abcdef";
        s[0] = "0";
        s[1] = "x";
        for (uint256 i = 0; i < 20; i++) {
            uint8 b = uint8(uint160(a) >> (8 * (19 - i)));
            s[2 + i * 2] = hexChars[b >> 4];
            s[3 + i * 2] = hexChars[b & 0x0f];
        }
        return string(s);
    }
}
