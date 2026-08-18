import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function rand(min: number, max: number) {
  return Math.random() * (max - min) + min;
}

function randInt(min: number, max: number) {
  return Math.floor(rand(min, max));
}

function pick<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)]!;
}

type Phase = "accumulate" | "rally" | "consolidate" | "pullback" | "breakout";

// Operator-tunable knobs (env vars). Defaults intentionally produce a clean
// uptrending chart with mostly buys at >=500 USDT a pop and frequent prints,
// because that's the "demo-friendly" shape the dashboard ships with. Set
// these to lower/higher values for testing different market regimes.
const SIM_BUY_FLOOR  = Math.max(0,    parseFloat(process.env.SIM_BUY_FLOOR_USDT  || '500'));
const SIM_BUY_CAP    = Math.max(SIM_BUY_FLOOR + 1, parseFloat(process.env.SIM_BUY_CAP_USDT || '4000'));
const SIM_SELL_FLOOR = Math.max(0,    parseFloat(process.env.SIM_SELL_FLOOR_ECY || '500'));
const SIM_SELL_CAP   = Math.max(SIM_SELL_FLOOR + 1, parseFloat(process.env.SIM_SELL_CAP_ECY || '1500'));
const SIM_BUY_BIAS   = Math.min(1, Math.max(0, parseFloat(process.env.SIM_BUY_BIAS || '0.78')));
const SIM_DELAY_MIN  = Math.max(50,  parseInt(process.env.SIM_DELAY_MIN_MS || '600',  10));
const SIM_DELAY_MAX  = Math.max(SIM_DELAY_MIN + 1, parseInt(process.env.SIM_DELAY_MAX_MS || '2200', 10));

// Per-phase shape multipliers (phase modulates the floor-based ranges so we
// still get visible accumulate/rally/breakout dynamics, but every print is
// still >= SIM_BUY_FLOOR USDT / SIM_SELL_FLOOR ECY).
type PhaseShape = {
  buyPct: number;        // probability of a buy this tick (clamped >= SIM_BUY_BIAS)
  buyLow: number;        // fraction of (cap-floor) for the lower bound of buy size
  buyHigh: number;       // fraction of (cap-floor) for the upper bound of buy size
  sellLow: number;
  sellHigh: number;
  delayMul: number;      // multiplier on (SIM_DELAY_MIN..SIM_DELAY_MAX)
};

const PHASE_CONFIG: Record<Phase, PhaseShape> = {
  accumulate:  { buyPct: 0.78, buyLow: 0.05, buyHigh: 0.40, sellLow: 0.00, sellHigh: 0.20, delayMul: 1.0 },
  rally:       { buyPct: 0.92, buyLow: 0.20, buyHigh: 0.85, sellLow: 0.00, sellHigh: 0.25, delayMul: 0.6 },
  consolidate: { buyPct: 0.65, buyLow: 0.00, buyHigh: 0.30, sellLow: 0.00, sellHigh: 0.18, delayMul: 1.2 },
  pullback:    { buyPct: 0.50, buyLow: 0.00, buyHigh: 0.30, sellLow: 0.10, sellHigh: 0.45, delayMul: 1.0 },
  breakout:    { buyPct: 0.95, buyLow: 0.40, buyHigh: 1.00, sellLow: 0.00, sellHigh: 0.18, delayMul: 0.45 },
};

const PHASE_ORDER: Phase[] = ["accumulate", "rally", "consolidate", "pullback", "rally", "breakout", "rally", "consolidate"];
const TRADES_PER_PHASE = { min: 18, max: 36 };

function sizeFromPhase(low: number, high: number, floor: number, cap: number): number {
  const span = cap - floor;
  const lo = floor + Math.max(0, low) * span;
  const hi = floor + Math.min(1, high) * span;
  const v = rand(lo, Math.max(lo + 1, hi));
  return Math.max(floor, Math.round(v * 100) / 100);
}

async function main() {
  // EnergyChain feemarket runs with no_base_fee=true so eth_gasPrice is 0;
  // ethers would send gasPrice=0 and the tx is rejected below min_gas_price.
  // Pin a fixed cheap legacy gasPrice on the provider so every swap clears.
  {
    const gp = BigInt(process.env.GAS_PRICE_WEI || "1000000000"); // 1 gwei
    const provider: any = ethers.provider;
    const orig = provider.getFeeData.bind(provider);
    provider.getFeeData = async () => new (ethers as any).FeeData(gp, null, null);
  }

  const deploymentPath = path.join(__dirname, "..", "dex-deployment.json");
  const deployment = JSON.parse(fs.readFileSync(deploymentPath, "utf8"));
  const { WECY: wecyAddr, UniswapV2Router02: routerAddr, TestUSDT: usdtAddr } = deployment.contracts;

  const [deployer] = await ethers.getSigners();
  const router = await ethers.getContractAt("UniswapV2Router02", routerAddr);
  const usdt = await ethers.getContractAt("SimpleERC20", usdtAddr);

  const ecyBal = ethers.formatEther(await ethers.provider.getBalance(deployer.address));
  const usdtBal = ethers.formatEther(await usdt.balanceOf(deployer.address));

  console.log("╔══════════════════════════════════════════╗");
  console.log("║   EnergyChain Auto-Trading Bot           ║");
  console.log("║   Press Ctrl+C to stop                   ║");
  console.log("╚══════════════════════════════════════════╝");
  console.log(`Deployer : ${deployer.address}`);
  console.log(`ECY      : ${parseFloat(ecyBal).toFixed(2)}`);
  console.log(`USDT     : ${parseFloat(usdtBal).toFixed(2)}`);
  console.log(`Cfg      : buy ${SIM_BUY_FLOOR}-${SIM_BUY_CAP} USDT | sell ${SIM_SELL_FLOOR}-${SIM_SELL_CAP} ECY ` +
              `| floor-buy-bias ${(SIM_BUY_BIAS*100).toFixed(0)}% | delay ${SIM_DELAY_MIN}-${SIM_DELAY_MAX}ms`);
  console.log("");

  try {
    const allowance = await usdt.allowance(deployer.address, routerAddr);
    if (allowance < ethers.parseEther("1000000000")) {
      const approveTx = await usdt.approve(routerAddr, ethers.MaxUint256);
      await approveTx.wait();
      console.log("✓ USDT unlimited approval set\n");
    } else {
      console.log("✓ USDT approval already sufficient\n");
    }
  } catch (err: any) {
    console.log(`⚠ Approve skipped (may already be set): ${err.message?.substring(0, 60)}\n`);
  }

  const deadline = () => Math.floor(Date.now() / 1000) + 3600;
  let totalTrades = 0;
  let buyCount = 0;
  let sellCount = 0;
  let round = 0;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    round++;
    const phaseIdx = (round - 1) % PHASE_ORDER.length;
    const phase = PHASE_ORDER[phaseIdx]!;
    const cfg = PHASE_CONFIG[phase];
    const tradesInPhase = randInt(TRADES_PER_PHASE.min, TRADES_PER_PHASE.max);

    console.log(`\n━━━ Round ${round} | Phase: ${phase.toUpperCase()} | ${tradesInPhase} trades ━━━`);

    for (let i = 0; i < tradesInPhase; i++) {
      totalTrades++;
      const effBuyPct = Math.max(SIM_BUY_BIAS, cfg.buyPct);
      const isBuy = Math.random() < effBuyPct;
      const amount = isBuy
        ? sizeFromPhase(cfg.buyLow,  cfg.buyHigh,  SIM_BUY_FLOOR,  SIM_BUY_CAP)
        : sizeFromPhase(cfg.sellLow, cfg.sellHigh, SIM_SELL_FLOOR, SIM_SELL_CAP);
      const tag = `#${totalTrades}`;

      try {
        if (isBuy) {
          const usdtAmount = ethers.parseEther(amount.toString());
          const amountsOut = await router.getAmountsOut(usdtAmount, [usdtAddr, wecyAddr]);
          const got = parseFloat(ethers.formatEther(amountsOut[1])).toFixed(4);

          const tx = await router.swapExactTokensForETH(
            usdtAmount, 0,
            [usdtAddr, wecyAddr],
            deployer.address,
            deadline(),
            { gasLimit: 500000 }
          );
          await tx.wait();
          buyCount++;
          console.log(`  ${tag} BUY  ${amount} USDT → ${got} ECY ✅`);
        } else {
          const ecyAmount = ethers.parseEther(amount.toString());
          const amountsOut = await router.getAmountsOut(ecyAmount, [wecyAddr, usdtAddr]);
          const got = parseFloat(ethers.formatEther(amountsOut[1])).toFixed(4);

          const tx = await router.swapExactETHForTokens(
            0,
            [wecyAddr, usdtAddr],
            deployer.address,
            deadline(),
            { value: ecyAmount, gasLimit: 500000 }
          );
          await tx.wait();
          sellCount++;
          console.log(`  ${tag} SELL ${amount} ECY  → ${got} USDT ✅`);
        }
      } catch (err: any) {
        const msg = err.message?.substring(0, 80) || "unknown";
        console.error(`  ${tag} ${isBuy ? "BUY" : "SELL"} FAILED: ${msg}`);
      }

      const dLo = Math.max(50, Math.floor(SIM_DELAY_MIN * cfg.delayMul));
      const dHi = Math.max(dLo + 1, Math.floor(SIM_DELAY_MAX * cfg.delayMul));
      const delayMs = randInt(dLo, dHi);
      await sleep(delayMs);
    }

    const curEcy = parseFloat(ethers.formatEther(await ethers.provider.getBalance(deployer.address))).toFixed(2);
    const curUsdt = parseFloat(ethers.formatEther(await usdt.balanceOf(deployer.address))).toFixed(2);
    console.log(`  ── Phase done | Total: ${totalTrades} (${buyCount}B/${sellCount}S) | ECY: ${curEcy} | USDT: ${curUsdt}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
