import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

// boost_liquidity.ts — bulk-deepen every pool the factory knows about.
//
// Why this exists: the demo deployment seeded each pool with only a few
// thousand dollars of TVL, so even a $300 trade from the swap_bot produced a
// 10–20% candle. For a "looks like real exchange" demo we want the chart to
// breathe naturally, which means trades of $100–$10k should move price by
// well under 1%. Achieving that just requires multiplying the existing
// reserves by a large constant — the price (reserve1/reserve0) stays fixed
// because we add proportionally on both sides, so no LP gets sniped and the
// chart doesn't gap when this script runs.
//
// Strategy:
//   • For each pair, read current reserves
//   • Decide a per-pair multiplier subject to: signer's actual balance of
//     each token, sane caps so we don't spend the entire wallet on one pool
//   • Approve once per token, then call addLiquidity / addLiquidityETH
//
// Tunables via env:
//   BOOST_STABLE_MULT    multiplier for ERC20/ERC20 pools (default 50)
//   BOOST_NATIVE_MULT    multiplier for WECY/* pools (default 12)
//   BOOST_MAX_NATIVE     hard cap on ECY spent per WECY pool (default 200 ECY)
//   BOOST_GAS_RESERVE    ECY held back for future tx (default 50 ECY)
//
// Usage:
//   npx hardhat run --network energychain_local contracts/scripts/boost_liquidity.ts

const ERC20_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
  "function allowance(address, address) view returns (uint256)",
];

const PAIR_ABI = [
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function getReserves() view returns (uint112, uint112, uint32)",
];

const FACTORY_ABI = [
  "function allPairsLength() view returns (uint256)",
  "function allPairs(uint256) view returns (address)",
];

function fmt(amount: bigint, dec: number, p = 4): string {
  return Number(ethers.formatUnits(amount, dec)).toFixed(p);
}

async function main() {
  const dep = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "dex-deployment.json"), "utf8"),
  );
  const wecy: string = dep.contracts.WECY;
  const factoryAddr: string = dep.contracts.UniswapV2Factory;
  const routerAddr: string = dep.contracts.UniswapV2Router02;

  const stableMult = BigInt(Math.max(1, Number(process.env.BOOST_STABLE_MULT || 50)));
  const nativeMult = BigInt(Math.max(1, Number(process.env.BOOST_NATIVE_MULT || 12)));
  const maxNativePerPool = ethers.parseEther(process.env.BOOST_MAX_NATIVE || "200");
  const gasReserve = ethers.parseEther(process.env.BOOST_GAS_RESERVE || "50");

  const [signer] = await ethers.getSigners();
  const router = await ethers.getContractAt("UniswapV2Router02", routerAddr, signer);
  const factory = new ethers.Contract(factoryAddr, FACTORY_ABI, signer);

  const ecyBal: bigint = await ethers.provider.getBalance(signer.address);
  console.log("EnergySwap liquidity booster");
  console.log("  signer:           ", signer.address);
  console.log("  ECY balance:      ", ethers.formatEther(ecyBal));
  console.log("  stable multiplier:", stableMult.toString(), "x  (ERC20/ERC20)");
  console.log("  native multiplier:", nativeMult.toString(), "x  (WECY/*)");
  console.log("  cap per WECY pool:", ethers.formatEther(maxNativePerPool), "ECY");
  console.log("  gas reserve:      ", ethers.formatEther(gasReserve), "ECY");

  // Track ECY budget: total spendable native = balance − gasReserve.
  // We greedily allocate up to maxNativePerPool, but never below. We process
  // WECY pools first so the stablecoin pool can soak up the remainder.
  let ecyBudget = ecyBal > gasReserve ? ecyBal - gasReserve : 0n;
  console.log("  ECY budget:       ", ethers.formatEther(ecyBudget), "ECY\n");

  // Discover pools.
  const pools: { address: string; t0: string; t1: string; isWecy: boolean }[] = [];
  const n: bigint = await factory.allPairsLength();
  for (let i = 0n; i < n; i++) {
    const addr: string = await factory.allPairs(i);
    const pair = new ethers.Contract(addr, PAIR_ABI, ethers.provider);
    const t0 = (await pair.token0()).toLowerCase();
    const t1 = (await pair.token1()).toLowerCase();
    const w = wecy.toLowerCase();
    pools.push({ address: addr, t0, t1, isWecy: t0 === w || t1 === w });
  }
  console.log(`Discovered ${pools.length} pool(s).\n`);

  // Sort: WECY pairs first so stable pair takes the leftover ECY budget last.
  pools.sort((a, b) => Number(b.isWecy) - Number(a.isWecy));

  // Cache token meta + approvals so we don't re-approve for every pool.
  const tokens = new Map<string, { contract: any; sym: string; dec: number; bal: bigint }>();
  const approved = new Set<string>();

  async function loadToken(addr: string) {
    if (tokens.has(addr)) return tokens.get(addr)!;
    const c = new ethers.Contract(addr, ERC20_ABI, signer);
    const [sym, dec, bal] = await Promise.all([
      c.symbol(),
      c.decimals(),
      c.balanceOf(signer.address),
    ]);
    const m = { contract: c, sym, dec: Number(dec), bal };
    tokens.set(addr, m);
    return m;
  }

  async function ensureApproval(tokenAddr: string, want: bigint) {
    if (approved.has(tokenAddr)) return;
    const meta = await loadToken(tokenAddr);
    const allowance: bigint = await meta.contract.allowance(signer.address, routerAddr);
    if (allowance >= want) {
      approved.add(tokenAddr);
      return;
    }
    const max = (1n << 256n) - 1n;
    const tx = await meta.contract.approve(routerAddr, max);
    await tx.wait();
    approved.add(tokenAddr);
    console.log(`  approved ${meta.sym} → router`);
  }

  const deadline = Math.floor(Date.now() / 1000) + 3600;

  for (const pool of pools) {
    const pair = new ethers.Contract(pool.address, PAIR_ABI, ethers.provider);
    const [r0, r1] = await pair.getReserves();
    const meta0 = await loadToken(pool.t0);
    const meta1 = await loadToken(pool.t1);
    const wecyLow = wecy.toLowerCase();
    const isWecyPair = pool.isWecy;
    const wecyIs0 = pool.t0 === wecyLow;
    const stableSide = isWecyPair ? (wecyIs0 ? meta1 : meta0) : null;
    const stableReserve = isWecyPair ? (wecyIs0 ? r1 : r0) : 0n;
    const wecyReserve = isWecyPair ? (wecyIs0 ? r0 : r1) : 0n;

    console.log(
      `\n━━ ${meta0.sym}/${meta1.sym} (${pool.address.slice(0, 8)}…)`,
      `\n   reserves before: ${fmt(r0, meta0.dec)} ${meta0.sym}  /  ${fmt(r1, meta1.dec)} ${meta1.sym}`,
    );

    if (isWecyPair) {
      // We're sending native ECY in (router will wrap). Choose how much ECY
      // to spend, then derive the matching stable amount via the existing
      // ratio so price doesn't move.
      let ecySpend = wecyReserve * nativeMult;
      if (ecySpend > maxNativePerPool) ecySpend = maxNativePerPool;
      if (ecySpend > ecyBudget) ecySpend = ecyBudget;
      // Need ratio: stableSide per WECY = stableReserve / wecyReserve.
      // Multiply by ecySpend gives required stable amount.
      const stableNeed = (ecySpend * stableReserve) / wecyReserve;
      const stableHave = stableSide!.bal;
      let actualEcy = ecySpend;
      let actualStable = stableNeed;
      if (stableHave < stableNeed) {
        // Scale both sides down so we don't drain stable balance.
        actualStable = stableHave;
        actualEcy = (stableHave * wecyReserve) / stableReserve;
      }
      if (actualEcy < ethers.parseEther("0.1")) {
        console.log(`   skip: ECY budget exhausted (need ${ethers.formatEther(ecySpend)})`);
        continue;
      }
      await ensureApproval(stableSide!.contract.target as string, actualStable * 2n);

      console.log(
        `   adding ${ethers.formatEther(actualEcy)} ECY  +  ${fmt(actualStable, stableSide!.dec)} ${stableSide!.sym}`,
      );
      const tx = await router.addLiquidityETH(
        stableSide!.contract.target,
        actualStable,
        (actualStable * 9900n) / 10000n,   // 1 % min — price hasn't moved between read and submit
        (actualEcy * 9900n) / 10000n,
        signer.address,
        deadline,
        { value: actualEcy, gasLimit: 800_000 },
      );
      await tx.wait();
      console.log(`   ✓ tx ${tx.hash.slice(0, 12)}…`);
      ecyBudget -= actualEcy;
      stableSide!.bal -= actualStable;
    } else {
      // ERC20/ERC20 path. Multiplier governed by stableMult, capped by what
      // the signer actually owns of the smaller-balanced side.
      const want0 = r0 * stableMult;
      const want1 = r1 * stableMult;
      let actual0 = want0, actual1 = want1;
      if (meta0.bal < want0 || meta1.bal < want1) {
        // Scale both sides by min(have/want) so we still preserve ratio.
        const ratio0 = (meta0.bal * 10000n) / want0;
        const ratio1 = (meta1.bal * 10000n) / want1;
        const scale = ratio0 < ratio1 ? ratio0 : ratio1;
        actual0 = (want0 * scale) / 10000n;
        actual1 = (want1 * scale) / 10000n;
      }
      if (actual0 === 0n || actual1 === 0n) {
        console.log("   skip: zero balance for one side");
        continue;
      }
      await ensureApproval(meta0.contract.target as string, actual0 * 2n);
      await ensureApproval(meta1.contract.target as string, actual1 * 2n);
      console.log(
        `   adding ${fmt(actual0, meta0.dec)} ${meta0.sym}  +  ${fmt(actual1, meta1.dec)} ${meta1.sym}`,
      );
      const tx = await router.addLiquidity(
        meta0.contract.target,
        meta1.contract.target,
        actual0,
        actual1,
        (actual0 * 9900n) / 10000n,
        (actual1 * 9900n) / 10000n,
        signer.address,
        deadline,
        { gasLimit: 800_000 },
      );
      await tx.wait();
      console.log(`   ✓ tx ${tx.hash.slice(0, 12)}…`);
      meta0.bal -= actual0;
      meta1.bal -= actual1;
    }
  }

  console.log("\n=== Final reserves ===");
  for (const pool of pools) {
    const pair = new ethers.Contract(pool.address, PAIR_ABI, ethers.provider);
    const [r0, r1] = await pair.getReserves();
    const m0 = await loadToken(pool.t0);
    const m1 = await loadToken(pool.t1);
    console.log(`  ${m0.sym}/${m1.sym}  ${fmt(r0, m0.dec, 2)} / ${fmt(r1, m1.dec, 2)}`);
  }
  console.log(`\nECY remaining in wallet: ${ethers.formatEther(await ethers.provider.getBalance(signer.address))}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
