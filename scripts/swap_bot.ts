import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

// Long-running swap bot.
//
// Goal: keep producing realistic trading activity so that the indexer's OHLCV
// rollups, 24h volume, APR and live-trade feed all stay populated. The bot is
// intentionally not "high frequency": it favours small, randomly-shaped trades
// across every pool the factory knows about, with a short pause between trades
// so each one lands in its own block. That keeps gas usage low and produces
// nice continuous candle chains rather than huge bars.
//
// Operational notes:
//   - Reads contracts from contracts/dex-deployment.json (written by deploy_dex).
//   - Discovers pools live by walking factory.allPairsLength(); if a new pool
//     is added during a run it'll start trading on it on the next loop.
//   - Skips pools where the signer's quote-token balance is too low instead of
//     blowing up the run.
//   - Auto-approves the router for every quote token it tries to sell.
//   - Honour BOT_INTERVAL_MS (default 4000) and BOT_MAX_TRADES (default 0=∞).
//
// Usage:
//   npx hardhat run --network energychain_local contracts/scripts/swap_bot.ts
//
// Stop with Ctrl-C; the bot exits cleanly between trades.

type Pool = {
  pair: string;
  token0: string;
  token1: string;
  sym0: string;
  sym1: string;
  dec0: number;
  dec1: number;
  hasNative: boolean; // true when one side is WECY (so swap*ETH* paths work)
};

const ERC20_ABI_MIN = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
  "function allowance(address, address) view returns (uint256)",
];

const PAIR_ABI_MIN = [
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function getReserves() view returns (uint112, uint112, uint32)",
];

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }
function randomInt(min: number, max: number) { return Math.floor(Math.random() * (max - min + 1)) + min; }

async function loadDeployment() {
  const p = path.join(__dirname, "..", "dex-deployment.json");
  const raw = JSON.parse(fs.readFileSync(p, "utf8"));
  return raw.contracts as {
    WECY: string;
    UniswapV2Factory: string;
    UniswapV2Router02: string;
  };
}

async function discoverPools(factoryAddr: string, wecy: string): Promise<Pool[]> {
  const factory = await ethers.getContractAt("UniswapV2Factory", factoryAddr);
  const n = Number(await factory.allPairsLength());
  const out: Pool[] = [];
  const wecyLow = wecy.toLowerCase();
  for (let i = 0; i < n; i++) {
    try {
      const pair = await factory.allPairs(i);
      const c = new ethers.Contract(pair, PAIR_ABI_MIN, ethers.provider);
      const [t0, t1] = await Promise.all([c.token0(), c.token1()]);
      const erc0 = new ethers.Contract(t0, ERC20_ABI_MIN, ethers.provider);
      const erc1 = new ethers.Contract(t1, ERC20_ABI_MIN, ethers.provider);
      const [s0, s1, d0, d1] = await Promise.all([
        erc0.symbol().catch(() => "?"),
        erc1.symbol().catch(() => "?"),
        erc0.decimals().catch(() => 18n),
        erc1.decimals().catch(() => 18n),
      ]);
      out.push({
        pair, token0: t0, token1: t1,
        sym0: s0, sym1: s1,
        dec0: Number(d0), dec1: Number(d1),
        hasNative: t0.toLowerCase() === wecyLow || t1.toLowerCase() === wecyLow,
      });
    } catch (e: any) {
      console.log(`  pool[${i}] discovery skip:`, (e?.message || "?").slice(0, 60));
    }
  }
  return out;
}

async function ensureApproval(token: string, owner: string, router: string) {
  const erc = new ethers.Contract(token, ERC20_ABI_MIN, (await ethers.getSigners())[0]);
  const allowance: bigint = await erc.allowance(owner, router);
  // Top up approvals proactively when below 10% of MaxUint256 so we don't have
  // to keep paying approval gas on every trade.
  if (allowance < (ethers.MaxUint256 / 10n)) {
    const tx = await erc.approve(router, ethers.MaxUint256);
    await tx.wait();
  }
}

// Pick a tradable amount based on a USD target rather than reserve %. Lets
// us aim for "~$300 trades" regardless of pool size and keep the chart
// shape realistic. Falls back to a reserve-relative slice if no USD price is
// known (early bootstrap before pricing converges).
// minUsd lets the operator guarantee every trade is at least N USD-equivalent
// in size. Combined with targetUsd this becomes [minUsd, targetUsd*1.3] in
// practice (jitter is 0.7..1.3 around target). Demo dashboards want chunky
// candles, so we floor at $500 by default.
function pickAmount(
  reserveIn: bigint,
  decIn: number,
  symIn: string,
  isNativeIn: boolean,
  targetUsd: number,
  minUsd: number,
): bigint {
  if (reserveIn === 0n) return 0n;
  // Rough static price book; matches the seed_dex initial liquidity ratios.
  // Indexer/API will refine its own prices, but this is just for sizing.
  const PRICE_USD: Record<string, number> = {
    USDT: 1.0, DAI: 1.0,
    ECY: 10.0, WECY: 10.0,
    LINK: 12.5,
  };
  const px = PRICE_USD[symIn.toUpperCase()] ?? 0;
  const jitter = 0.7 + Math.random() * 0.6; // ±30 % wobble around target
  let amt: bigint;
  if (px > 0) {
    let human = (targetUsd * jitter) / px;
    const minHuman = minUsd / px;
    if (human < minHuman) human = minHuman;
    amt = ethers.parseUnits(human.toFixed(decIn > 6 ? 6 : decIn), decIn);
  } else {
    // Unknown price: take ~0.5–2% of reserves.
    const bps = BigInt(randomInt(50, 200));
    amt = (reserveIn * bps) / 10000n;
  }
  // Safety cap: never request > 25% of pool depth (would smash the chart).
  const cap = reserveIn / 4n;
  if (amt > cap) amt = cap;
  // Floor at a sensible 0.0001 of the token so we don't sign 0-amount tx.
  const floor = 10n ** BigInt(Math.max(0, decIn - 4));
  if (amt < floor) amt = floor;
  return amt;
}

async function tradeOnce(
  pool: Pool,
  router: any,
  signer: any,
  wecy: string,
  buyBias: number,
  targetUsd: number,
  minUsd: number,
  fastMode = false,
) {
  const pairContract = new ethers.Contract(pool.pair, PAIR_ABI_MIN, ethers.provider);
  const [r0, r1] = await pairContract.getReserves();
  const reserve0: bigint = r0;
  const reserve1: bigint = r1;
  if (reserve0 === 0n || reserve1 === 0n) return { ok: false, reason: "empty pool" };

  // "Buy" = ECY out from the pair (LP perspective: someone is sending quote
  // token in and pulling ECY out). buyBias is the probability of doing a
  // buy when the pool actually has a native side; for ERC20/ERC20 pools we
  // fall back to 50/50.
  const wecyLow = wecy.toLowerCase();
  const ecyIs0 = pool.token0.toLowerCase() === wecyLow;
  const ecyIs1 = pool.token1.toLowerCase() === wecyLow;
  let sellSide: 0 | 1;
  if (ecyIs0) {
    sellSide = Math.random() < buyBias ? 1 : 0; // buy = sell token1 (USDT) → get token0 (ECY)
  } else if (ecyIs1) {
    sellSide = Math.random() < buyBias ? 0 : 1;
  } else {
    sellSide = Math.random() < 0.5 ? 0 : 1;
  }
  const tokenIn  = sellSide === 0 ? pool.token0 : pool.token1;
  const tokenOut = sellSide === 0 ? pool.token1 : pool.token0;
  const decIn    = sellSide === 0 ? pool.dec0   : pool.dec1;
  const symIn    = sellSide === 0 ? pool.sym0   : pool.sym1;
  const symOut   = sellSide === 0 ? pool.sym1   : pool.sym0;
  const reserveIn = sellSide === 0 ? reserve0 : reserve1;

  const isNativeInGuess = tokenIn.toLowerCase() === wecyLow;
  let amountIn = pickAmount(reserveIn, decIn, symIn, isNativeInGuess, targetUsd, minUsd);
  if (amountIn === 0n) return { ok: false, reason: "amt=0" };

  // wecyLow already declared above when picking the trade direction.
  const isNativeIn  = tokenIn.toLowerCase()  === wecyLow;
  const isNativeOut = tokenOut.toLowerCase() === wecyLow;

  const deadline = Math.floor(Date.now() / 1000) + 600;
  const balance: bigint = isNativeIn
    ? await ethers.provider.getBalance(signer.address)
    : await new ethers.Contract(tokenIn, ERC20_ABI_MIN, ethers.provider).balanceOf(signer.address);

  // Reserve a little ECY for gas if we're spending native.
  if (isNativeIn) {
    const gasCushion = ethers.parseEther("0.01");
    if (balance <= gasCushion) return { ok: false, reason: `low ECY (${ethers.formatEther(balance)})` };
    if (amountIn > balance - gasCushion) amountIn = balance - gasCushion;
  } else {
    if (balance < amountIn) {
      // Use whatever we actually have if it's still meaningful; otherwise skip.
      if (balance < (10n ** BigInt(Math.max(0, decIn - 4)))) return { ok: false, reason: `no ${symIn}` };
      amountIn = balance;
    }
  }

  // Always pre-approve when selling an ERC-20.
  if (!isNativeIn) await ensureApproval(tokenIn, signer.address, await router.getAddress());

  try {
    let tx;
    if (isNativeIn) {
      tx = await router.swapExactETHForTokens(
        0n, [tokenIn, tokenOut], signer.address, deadline,
        { value: amountIn, gasLimit: 600_000 },
      );
    } else if (isNativeOut) {
      tx = await router.swapExactTokensForETH(
        amountIn, 0n, [tokenIn, tokenOut], signer.address, deadline,
        { gasLimit: 600_000 },
      );
    } else {
      tx = await router.swapExactTokensForTokens(
        amountIn, 0n, [tokenIn, tokenOut], signer.address, deadline,
        { gasLimit: 600_000 },
      );
    }
    // In fast mode we skip waitForReceipt so several tx can sit in the same
    // block. NonceManager (set up in main()) keeps the local nonce ticking
    // forward so we never collide with ourselves. We still pay the receipt
    // wait cost in the default (slow) mode where determinism matters more
    // than throughput.
    if (fastMode) {
      return {
        ok: true,
        hash: tx.hash as string,
        block: 0,
        desc: `${ethers.formatUnits(amountIn, decIn)} ${symIn} → ${symOut}`,
      };
    }
    const rcpt = await tx.wait();
    return {
      ok: true,
      hash: tx.hash as string,
      block: rcpt!.blockNumber as number,
      desc: `${ethers.formatUnits(amountIn, decIn)} ${symIn} → ${symOut}`,
    };
  } catch (e: any) {
    return { ok: false, reason: (e?.shortMessage || e?.message || "?").slice(0, 80) };
  }
}

async function main() {
  // EnergyChain feemarket has no_base_fee=true so eth_gasPrice is 0; ethers
  // would send gasPrice=0 and the tx would be rejected below min_gas_price.
  // Pin a fixed cheap legacy gasPrice on the provider so every swap clears.
  {
    const gp = BigInt(process.env.GAS_PRICE_WEI || "1000000000"); // 1 gwei
    const provider: any = ethers.provider;
    const orig = provider.getFeeData.bind(provider);
    provider.getFeeData = async () => new (ethers as any).FeeData(gp, null, null);
  }

  const dep = await loadDeployment();
  const [rawSigner] = await ethers.getSigners();
  // NonceManager queues nonces locally so we can submit several txs per block
  // without paying the eth_getTransactionCount round-trip every time. This is
  // the key to going beyond ~1 tx/block in fast mode.
  const signer: any = new (ethers as any).NonceManager(rawSigner);
  // Reattach the contract instance to the nonce-managed signer; otherwise it
  // would still send through the underlying provider and fight us for nonces.
  const router = (await ethers.getContractAt("UniswapV2Router02", dep.UniswapV2Router02)).connect(signer);
  // Some helpers below still need the raw EOA address; expose it on the proxy.
  signer.address = rawSigner.address;
  const intervalMs = Number(process.env.BOT_INTERVAL_MS || 1500);
  const maxTrades = Number(process.env.BOT_MAX_TRADES || 0); // 0 = forever
  const buyBias = Math.min(1, Math.max(0, Number(process.env.BOT_BUY_BIAS || 0.7)));
  const targetUsd = Math.max(1, Number(process.env.BOT_TARGET_USD || 300));
  const minUsd = Math.max(0, Number(process.env.BOT_MIN_USD || 500));
  const fastMode = (process.env.BOT_FAST || '0') === '1';
  // In fast mode we batch several tx submissions per "tick" so several land
  // in the same block. Cap defensively to avoid running the EVM mempool dry.
  const fastBatch = Math.max(1, Math.min(20, Number(process.env.BOT_FAST_BATCH || 6)));

  console.log("EnergySwap bot");
  console.log("  signer:    ", signer.address);
  console.log("  router:    ", dep.UniswapV2Router02);
  console.log("  factory:   ", dep.UniswapV2Factory);
  console.log("  interval:  ", intervalMs, "ms (with ±jitter)");
  console.log("  buy bias:  ", (buyBias * 100).toFixed(0), "%");
  console.log("  target USD:", "$" + targetUsd);
  console.log("  min USD:   ", "$" + minUsd);
  console.log("  max trades:", maxTrades || "∞");
  console.log("  mode:      ", fastMode ? `fast (batch=${fastBatch}, no-wait)` : "slow (await receipt)");
  console.log("  ECY balance:", ethers.formatEther(await ethers.provider.getBalance(signer.address)));

  let pools = await discoverPools(dep.UniswapV2Factory, dep.WECY);
  console.log(`  discovered ${pools.length} pool(s):`);
  for (const p of pools) console.log(`    - ${p.sym0}/${p.sym1}  ${p.pair}`);

  let attempts = 0;
  let executed = 0;
  let lastDiscover = Date.now();

  // Graceful shutdown so the next trade isn't half-signed when SIGINT arrives.
  let stopping = false;
  process.on("SIGINT", () => {
    if (stopping) process.exit(0);
    stopping = true;
    console.log("\n^C received, finishing current trade then stopping…");
  });
  process.on("SIGTERM", () => { stopping = true; });

  while (!stopping) {
    if (maxTrades > 0 && executed >= maxTrades) break;
    attempts++;
    // Re-discover every ~2 minutes so newly-created pools join the rotation.
    if (Date.now() - lastDiscover > 120_000) {
      try {
        pools = await discoverPools(dep.UniswapV2Factory, dep.WECY);
        lastDiscover = Date.now();
      } catch {}
    }
    if (pools.length === 0) {
      console.log("no pools yet, waiting 10s…");
      await sleep(10_000);
      continue;
    }
    if (fastMode) {
      // Fire fastBatch trades back-to-back without waiting for receipts. The
      // NonceManager assigns sequential nonces locally so they all settle in
      // the next block (or two, depending on chain throughput).
      const t0 = Date.now();
      const promises: Promise<any>[] = [];
      for (let i = 0; i < fastBatch; i++) {
        const pool = pools[randomInt(0, pools.length - 1)];
        promises.push(
          tradeOnce(pool, router, signer, dep.WECY, buyBias, targetUsd, minUsd, true)
            .then((r) => ({ pool, r }))
            .catch((e) => ({ pool, r: { ok: false, reason: e?.message?.slice(0, 80) } as any })),
        );
      }
      const results = await Promise.all(promises);
      const dt = Date.now() - t0;
      for (const { pool, r } of results) {
        if (r.ok) {
          executed++;
          console.log(`#${executed}  ${pool.sym0}/${pool.sym1}  ${(r as any).desc}  tx=${(r as any).hash?.slice(0,10)}…`);
        } else {
          console.log(`–      ${pool.sym0}/${pool.sym1}  skip: ${(r as any).reason}`);
        }
      }
      console.log(`  ↳ batch of ${fastBatch} submitted in ${dt}ms`);
      // Short pause between batches so we don't get too far ahead of the chain.
      await sleep(Math.max(200, intervalMs));
    } else {
      const pool = pools[randomInt(0, pools.length - 1)];
      const t0 = Date.now();
      const r = await tradeOnce(pool, router, signer, dep.WECY, buyBias, targetUsd, minUsd, false);
      const dt = Date.now() - t0;
      if (r.ok) {
        executed++;
        console.log(`#${executed}  ${pool.sym0}/${pool.sym1}  ${(r as any).desc}  block=${(r as any).block}  ${dt}ms`);
      } else {
        console.log(`–      ${pool.sym0}/${pool.sym1}  skip: ${(r as any).reason}`);
      }
      // Jitter the interval so candles don't all land on the same second.
      const jitter = Math.max(200, Math.floor(intervalMs / 3));
      await sleep(intervalMs + randomInt(-jitter, jitter));
    }
  }
  console.log(`bot stopped — attempts=${attempts}, executed=${executed}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
