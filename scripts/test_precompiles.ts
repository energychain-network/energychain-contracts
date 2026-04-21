/* eslint-disable no-console */
/**
 * Integration test for the energychain Energy + Identity precompiles.
 *
 * The Energy precompile is READ-ONLY on energychain. To populate a record
 * before running this script, submit one via the Cosmos CLI:
 *
 *   energychaind tx energy submit-energy-data \
 *     "meter_reading" "0x<sha256>" "{...metadata...}" \
 *     --from <allow-listed-key> --gas auto -y
 *
 * Then export the assigned ID into RECORD_ID and run this script. The
 * script validates that the record is readable through both the Energy
 * precompile and the Identity precompile (for the signer's address, if
 * registered).
 *
 * REQUIREMENTS
 *   - A live energychain node listening on RPC_URL (default http://127.0.0.1:8545).
 *   - PRIVATE_KEY env var holding any funded EOA (no special role needed).
 *   - RECORD_ID env var holding an existing energy record ID.
 *
 * USAGE
 *   PRIVATE_KEY=0x... RECORD_ID=energy-1 RPC_URL=http://127.0.0.1:8545 \
 *     npx hardhat run scripts/test_precompiles.ts --network energychain_testnet
 *
 * The script intentionally does NOT depend on hardhat's local network: the
 * precompiles only exist on the energychain runtime. Running against the
 * default `hardhat` network will fail with empty-code errors.
 */
import { ethers } from "hardhat";

const ENERGY_PRECOMPILE = "0x0000000000000000000000000000000000000900";
const IDENTITY_PRECOMPILE = "0x0000000000000000000000000000000000000901";

const ENERGY_ABI = [
  "function getEnergyData(string id) view returns ((string id, string category, string submitter, string dataHash, string metadata, int64 blockHeight, int64 timestamp) data, bool found)",
];

const IDENTITY_ABI = [
  "function getIdentity(string addr) view returns ((string addr, string name, string role, string status, string metadata, int64 registeredAt, int64 updatedAt) identity, bool found)",
  "function getIdentityByEvmAddress(address evmAddr) view returns ((string addr, string name, string role, string status, string metadata, int64 registeredAt, int64 updatedAt) identity, bool found)",
  "function hasRole(string addr, string role) view returns (bool)",
  "function isRegistered(string addr) view returns (bool)",
];

async function main() {
  const [signer] = await ethers.getSigners();
  console.log(`Using signer: ${signer.address}`);

  const energy = new ethers.Contract(ENERGY_PRECOMPILE, ENERGY_ABI, signer);
  const identity = new ethers.Contract(IDENTITY_PRECOMPILE, IDENTITY_ABI, signer);

  // ------------------------------------------------------------------
  // 1. Identity precompile - read-only sanity checks
  // ------------------------------------------------------------------
  console.log("\n[identity] lookup by EVM address...");
  const [ident, identFound] = await identity.getIdentityByEvmAddress(signer.address);
  console.log(`  found=${identFound}`);
  if (identFound) {
    console.log(`  addr=${ident.addr}`);
    console.log(`  name=${ident.name}`);
    console.log(`  role=${ident.role}`);
    console.log(`  status=${ident.status}`);
  } else {
    console.log("  (no identity registered for this EVM address - OK for read-only test)");
  }

  // ------------------------------------------------------------------
  // 2. Energy precompile - read an existing record
  // ------------------------------------------------------------------
  const recordId = process.env.RECORD_ID;
  if (!recordId) {
    console.warn(
      "\nRECORD_ID env var not set. Skipping energy read test.\n" +
        "  Submit a record via:\n" +
        "    energychaind tx energy submit-energy-data <category> <hash> <metadata> --from <key>\n" +
        "  then re-run with RECORD_ID=energy-<n>"
    );
    return;
  }

  console.log(`\n[energy] reading record ${recordId}...`);
  const [data, exists] = await energy.getEnergyData(recordId);
  if (!exists) {
    throw new Error(
      `record not found: ${recordId}. Did you submit it via the Cosmos CLI first?`
    );
  }
  console.log(`  id=${data.id}`);
  console.log(`  category=${data.category}`);
  console.log(`  submitter=${data.submitter}`);
  console.log(`  dataHash=${data.dataHash}`);
  console.log(`  blockHeight=${data.blockHeight}`);
  console.log(`  timestamp=${data.timestamp}`);

  // ------------------------------------------------------------------
  // 3. Confirm the precompile rejects unknown selectors (read-only floor)
  // ------------------------------------------------------------------
  console.log("\n[security] verifying old write selector is unreachable...");
  const oldWriteSelector = ethers
    .id("submitEnergyData(string,string,string)")
    .slice(0, 10);
  try {
    await signer.call({
      to: ENERGY_PRECOMPILE,
      data: oldWriteSelector + "0".repeat(64 * 3),
    });
    throw new Error("submitEnergyData selector unexpectedly succeeded — precompile is NOT read-only");
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    if (msg.includes("unexpectedly succeeded")) throw err;
    console.log(`  rejected as expected (${msg.split("\n")[0]})`);
  }

  console.log("\nOK: read-only precompile checks succeeded.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
