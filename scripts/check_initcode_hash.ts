// Verifies that the UniswapV2Pair init code hash hasn't drifted from the
// value our routing/library code expects. This is a guard against a
// silent compiler/optimiser change that would invalidate every Pair
// address derived via CREATE2 (we don't currently use CREATE2-derived
// addressing, but the value is still tracked so we have one canonical hash
// to publish in deploy notes / docs / explorer integrations).
//
// Usage:  npx hardhat run --no-compile contracts/scripts/check_initcode_hash.ts
//
// Set EXPECTED_INIT_CODE_HASH in CI to enforce. When unset, the script just
// prints the current hash so operators can update the env on intentional
// recompiles.

import { artifacts, ethers } from "hardhat";

async function main() {
  const a = await artifacts.readArtifact("UniswapV2Pair");
  const hash = ethers.keccak256(a.bytecode);
  const expected = process.env.EXPECTED_INIT_CODE_HASH;

  console.log("UniswapV2Pair init code hash:", hash);

  if (expected && expected.trim() !== "") {
    if (expected.toLowerCase() !== hash.toLowerCase()) {
      console.error(
        `init code hash mismatch.\n  expected: ${expected}\n  actual:   ${hash}\n` +
        "If this change is intentional (compiler/opt change), update the value in CI/secrets."
      );
      process.exit(1);
    }
    console.log("init code hash matches EXPECTED_INIT_CODE_HASH ✓");
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
