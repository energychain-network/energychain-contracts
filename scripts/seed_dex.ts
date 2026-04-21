import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

function sleep(ms: number) { return new Promise(r => setTimeout(r, ms)); }

async function main() {
  const dep = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "dex-deployment.json"), "utf8"));
  const { WECY: wecyAddr, UniswapV2Router02: routerAddr, UniswapV2Factory: factoryAddr,
          ERC20TokenFactory: tokenFactoryAddr, TestUSDT: usdtAddr } = dep.contracts;

  const [signer] = await ethers.getSigners();
  console.log("Seeder:", signer.address);
  const startBal = await ethers.provider.getBalance(signer.address);
  console.log("ECY balance:", ethers.formatEther(startBal));

  const router = await ethers.getContractAt("UniswapV2Router02", routerAddr);
  const factory = await ethers.getContractAt("UniswapV2Factory", factoryAddr);
  const usdt = await ethers.getContractAt("SimpleERC20", usdtAddr);
  const tf = await ethers.getContractAt("ERC20TokenFactory", tokenFactoryAddr);

  // 1) Deploy two extra demo tokens so we have multiple pairs.
  console.log("\n[1/5] Creating extra tokens (DAI, LINK)...");
  const created: { name: string; symbol: string; addr: string }[] = [];
  for (const t of [
    { name: "Demo Dai", sym: "DAI" },
    { name: "Demo Chainlink", sym: "LINK" },
  ]) {
    const tx = await tf.createToken(t.name, t.sym, 18, ethers.parseEther("100000000"));
    const rcpt = await tx.wait();
    const ev = rcpt!.logs.find((l: any) => {
      try { return tf.interface.parseLog({ topics: l.topics as string[], data: l.data })?.name === "TokenCreated"; } catch { return false; }
    });
    const parsed = tf.interface.parseLog({ topics: ev!.topics as string[], data: ev!.data });
    const addr = parsed!.args[0];
    created.push({ name: t.name, symbol: t.sym, addr });
    console.log(`    ${t.sym}:`, addr);
  }
  const daiAddr = created[0].addr;
  const linkAddr = created[1].addr;

  const dai = await ethers.getContractAt("SimpleERC20", daiAddr);
  const link = await ethers.getContractAt("SimpleERC20", linkAddr);

  // 2) Approve everything once.
  console.log("\n[2/5] Approving Router for USDT/DAI/LINK...");
  for (const [name, t] of [["USDT", usdt], ["DAI", dai], ["LINK", link]] as const) {
    const tx = await (t as any).approve(routerAddr, ethers.MaxUint256);
    await tx.wait();
    console.log(`    ${name} approved`);
  }

  const deadline = () => Math.floor(Date.now() / 1000) + 3600;

  // 3) Seed three pools at different prices/sizes.
  // ECY balance is ~990; we will spend 220 ECY total on liquidity.
  console.log("\n[3/5] Seeding pools...");
  const pools = [
    { sym: "USDT", token: usdtAddr, ecy: ethers.parseEther("80"),  tok: ethers.parseEther("800")   }, // 1 ECY = 10 USDT
    { sym: "DAI",  token: daiAddr,  ecy: ethers.parseEther("80"),  tok: ethers.parseEther("816")   }, // ~10.2 DAI/ECY
    { sym: "LINK", token: linkAddr, ecy: ethers.parseEther("60"),  tok: ethers.parseEther("48")    }, // 0.8 LINK/ECY
  ];
  for (const p of pools) {
    console.log(`    addLiquidityETH ${p.sym}: ${ethers.formatEther(p.ecy)} ECY + ${ethers.formatEther(p.tok)} ${p.sym}`);
    const tx = await router.addLiquidityETH(
      p.token, p.tok, 0n, 0n, signer.address, deadline(), { value: p.ecy }
    );
    await tx.wait();
  }

  const numPairs = await factory.allPairsLength();
  console.log(`    Total pairs: ${numPairs.toString()}`);

  // 4) Create one token-token pair (USDT/DAI) for multi-hop testing.
  console.log("\n[4/5] Adding USDT/DAI direct pool...");
  const tx = await router.addLiquidity(
    usdtAddr, daiAddr,
    ethers.parseEther("5000"), ethers.parseEther("5000"),
    0n, 0n, signer.address, deadline(),
  );
  await tx.wait();

  // 5) Generate a stream of swaps so candles, volume and rollups are populated.
  console.log("\n[5/5] Generating ~30 swaps to populate charts/rollups...");
  const phases: { side: "BUY" | "SELL"; tok: string; sym: string; amount: bigint }[] = [];
  for (let i = 0; i < 12; i++) phases.push({ side: "BUY",  tok: usdtAddr, sym: "USDT", amount: ethers.parseEther((20 + i).toString()) });
  for (let i = 0; i < 8;  i++) phases.push({ side: "SELL", tok: usdtAddr, sym: "USDT", amount: ethers.parseEther((1 + i * 0.3).toFixed(2)) });
  for (let i = 0; i < 6;  i++) phases.push({ side: "BUY",  tok: daiAddr,  sym: "DAI",  amount: ethers.parseEther((10 + i * 5).toString()) });
  for (let i = 0; i < 4;  i++) phases.push({ side: "SELL", tok: linkAddr, sym: "LINK", amount: ethers.parseEther((0.5 + i * 0.2).toFixed(2)) });
  let n = 0;
  for (const t of phases) {
    n++;
    try {
      if (t.side === "BUY") {
        // ERC20 -> ECY (sell quote token for native)
        const tx = await router.swapExactTokensForETH(
          t.amount, 0n, [t.tok, wecyAddr], signer.address, deadline(), { gasLimit: 600000 }
        );
        await tx.wait();
        console.log(`  #${n} BUY  ECY ← ${ethers.formatEther(t.amount)} ${t.sym}`);
      } else {
        // ECY -> ERC20 (sell native for quote)
        const tx = await router.swapExactETHForTokens(
          0n, [wecyAddr, t.tok], signer.address, deadline(), { value: t.amount, gasLimit: 600000 }
        );
        await tx.wait();
        console.log(`  #${n} SELL ${ethers.formatEther(t.amount)} ECY → ${t.sym}`);
      }
    } catch (e: any) {
      console.log(`  #${n} skip:`, (e?.message || "?").slice(0, 80));
    }
    await sleep(150);
  }

  console.log("\nSeed complete.");
}
main().catch((e) => { console.error(e); process.exit(1); });
