// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity >=0.8.17;

import {IEnergy, EnergyData, ENERGY_CONTRACT} from "./IEnergy.sol";
import {IIdentity, Identity, IDENTITY_CONTRACT} from "./IIdentity.sol";

/// @title  EnergyVppGateway (read-only)
/// @notice Demo contract showing how to compose the Energy and Identity
///         precompiles. Both precompiles are read-only on energychain — to
///         submit new energy records, sign a Cosmos-native
///         MsgSubmitEnergyData / MsgBatchSubmit transaction directly.
///
///         This contract therefore exposes:
///           - `requireActiveVpp`: revert unless caller is a registered VPP.
///           - `fetch`: convenience read of an EnergyData record by ID.
///           - `fetchAsVpp`: same as fetch, but gated on the caller being an
///             active VPP. Useful for demoing role-gated reads inside dApps.
///
///         Off-chain code that needs to *push* a meter reading should:
///           1. Build a Cosmos tx (MsgSubmitEnergyData) signed by the
///              VPP's allow-listed key.
///           2. Broadcast it via the Cosmos RPC (port 26657 / gRPC 9090).
///           3. Optionally `fetch(id)` here to confirm inclusion.
contract EnergyVppGateway {
    string public constant REQUIRED_ROLE = "vpp";

    error NotRegisteredVpp(address sender);

    /// @notice Reverts unless `msg.sender` is mapped to an Identity record
    ///         with role == "vpp" and status == "active".
    function requireActiveVpp() public view {
        (Identity memory ident, bool found) =
            IDENTITY_CONTRACT.getIdentityByEvmAddress(msg.sender);
        if (
            !found ||
            keccak256(bytes(ident.role)) != keccak256(bytes(REQUIRED_ROLE)) ||
            keccak256(bytes(ident.status)) != keccak256(bytes("active"))
        ) {
            revert NotRegisteredVpp(msg.sender);
        }
    }

    /// @notice Read-only convenience wrapper around the Energy precompile.
    function fetch(string calldata recordId)
        external
        view
        returns (EnergyData memory data, bool found)
    {
        return ENERGY_CONTRACT.getEnergyData(recordId);
    }

    /// @notice Same as `fetch` but gated on the caller being an active VPP.
    function fetchAsVpp(string calldata recordId)
        external
        view
        returns (EnergyData memory data, bool found)
    {
        requireActiveVpp();
        return ENERGY_CONTRACT.getEnergyData(recordId);
    }
}
