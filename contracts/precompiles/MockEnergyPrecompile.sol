// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity >=0.8.17;

import {EnergyData} from "./IEnergy.sol";

/// @title MockEnergyPrecompile (read-only)
/// @notice In-memory stand-in for the Energy precompile, used by hardhat unit
///         tests. The real precompile lives at 0x0900 on the energychain
///         runtime and is read-only; this mock implements the same surface
///         plus a test-only `seedRecord` helper so test setups can populate
///         state without going through the (off-chain) Cosmos write path.
contract MockEnergyPrecompile {
    mapping(string => EnergyData) private records;

    /// @notice Test-only writer. Production precompile has no writer.
    function seedRecord(EnergyData calldata data) external {
        records[data.id] = data;
    }

    function getEnergyData(string calldata id)
        external
        view
        returns (EnergyData memory data, bool found)
    {
        data = records[id];
        found = bytes(data.id).length > 0;
    }
}
