/**
 * prod_deploy_and_seed.ts
 *
 * One-shot production deployment for the LAN topology:
 *   - dex-deployer (gas-only, 100k ECY) deploys WECY / Factory / Router / Multicall /
 *     ERC20TokenFactory / TestUSDT.
 *   - dex-deployer transfers the initial USDT mint to dex-lp.
 *   - dex-lp (50M ECY) creates DAI + LINK and seeds three deep pools:
 *       USDT/ECY  : 5,000,000 USDT  + 5,000,000 ECY    (price 1.00)
 *       DAI /ECY  : 2,000,000 DAI   + 2,000,000 ECY    (price 1.00)
 *       LINK/ECY  :   500,000 LINK  + 4,000,000 ECY    (price 8.00 ECY/LINK)
 *     plus a USDT/DAI direct pool (1M each) for multi-hop pathfinding.
 *
 * All large amounts are intentional: a $500–$1000 buy on a 5M USDT pool moves price
 * by 0.01–0.02 %, so the swap-bot can run continuously and price drifts smoothly.
 *
 * Required env vars:
 *   RPC_URL              (defaults to http://192.168.31.71:8545)
 *   DEX_DEPLOYER_KEY     (0x… 32-byte hex; from energychain shared keyring)
 *   DEX_LP_KEY           (0x… 32-byte hex; from energychain shared keyring)
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

const RPC_URL = process.env.RPC_URL || "http://192.168.31.71:8545";

// EnergyChain runs the feemarket with no_base_fee=true, so eth_gasPrice returns
// 0. ethers would then send gasPrice=0, which falls below the chain's
// min_gas_price floor and the tx never mines. Force a fixed, cheap legacy
// gasPrice (override GAS_PRICE_WEI to tune) so every tx clears the floor.
function pinGasPrice(provider: any) {
  const gp = BigInt(process.env.GAS_PRICE_WEI || "1000000000"); // 1 gwei
  const orig = provider.getFeeData.bind(provider);
  provider.getFeeData = async () => {
    const fd = await orig().catch(() => ({}));
    return new (ethers as any).FeeData(gp, null, null); // gasPrice-only → legacy tx
  };
}

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  pinGasPrice(provider);
  const network = await provider.getNetwork();
  console.log(`network: chainId=${network.chainId} url=${RPC_URL}`);

  const deployerKey = process.env.DEX_DEPLOYER_KEY;
  const lpKey = process.env.DEX_LP_KEY;
  if (!deployerKey || !lpKey) {
    throw new Error("DEX_DEPLOYER_KEY and DEX_LP_KEY must be set in env");
  }

  const deployer = new ethers.Wallet(deployerKey, provider);
  const lp = new ethers.Wallet(lpKey, provider);
  console.log(`deployer: ${deployer.address}`);
  console.log(`lp:       ${lp.address}`);
  console.log(
    `deployer balance: ${ethers.formatEther(await provider.getBalance(deployer.address))} ECY`,
  );
  console.log(`lp balance:       ${ethers.formatEther(await provider.getBalance(lp.address))} ECY\n`);

  // === 1. Deploy core contracts as dex-deployer ===
  const WECY = await ethers.getContractFactory("WECY", deployer);
  const Factory = await ethers.getContractFactory("UniswapV2Factory", deployer);
  const Router = await ethers.getContractFactory("UniswapV2Router02", deployer);
  const Multicall = await ethers.getContractFactory("Multicall3", deployer);
  const TokenFactory = await ethers.getContractFactory("ERC20TokenFactory", deployer);

  console.log("[1/7] WECY...");
  const wecy = await WECY.deploy();
  await wecy.waitForDeployment();
  const wecyAddr = await wecy.getAddress();
  console.log("       ", wecyAddr);

  console.log("[2/7] Factory...");
  const factory = await Factory.deploy(deployer.address);
  await factory.waitForDeployment();
  const factoryAddr = await factory.getAddress();
  console.log("       ", factoryAddr);

  console.log("[3/7] Router...");
  const router = await Router.deploy(factoryAddr, wecyAddr);
  await router.waitForDeployment();
  const routerAddr = await router.getAddress();
  console.log("       ", routerAddr);

  console.log("[4/7] Multicall3...");
  const multicall = await Multicall.deploy();
  await multicall.waitForDeployment();
  const multicallAddr = await multicall.getAddress();
  console.log("       ", multicallAddr);

  console.log("[5/7] ERC20TokenFactory...");
  const tokenFactory = await TokenFactory.deploy();
  await tokenFactory.waitForDeployment();
  const tokenFactoryAddr = await tokenFactory.getAddress();
  console.log("       ", tokenFactoryAddr);

  // === 2. Mint USDT to deployer, then transfer to LP ===
  console.log("[6/7] Mint USDT (1B) and forward entire supply to dex-lp...");
  const tfFromDeployer = tokenFactory.connect(deployer) as any;
  const txMint = await tfFromDeployer.createToken(
    "Test USDT",
    "USDT",
    18,
    ethers.parseEther("1000000000"),
  );
  const rcptMint = await txMint.wait();
  let usdtAddr = "";
  for (const log of rcptMint?.logs ?? []) {
    try {
      const parsed = tokenFactory.interface.parseLog({ topics: log.topics as string[], data: log.data });
      if (parsed?.name === "TokenCreated") {
        usdtAddr = parsed.args[0] as string;
        break;
      }
    } catch {/* ignore */}
  }
  if (!usdtAddr) throw new Error("USDT TokenCreated event not found");
  console.log("        USDT:", usdtAddr);

  const usdt = await ethers.getContractAt("SimpleERC20", usdtAddr, deployer);
  const usdtBal = await (usdt as any).balanceOf(deployer.address);
  await (await (usdt as any).transfer(lp.address, usdtBal)).wait();
  console.log(`        transferred ${ethers.formatEther(usdtBal)} USDT → dex-lp\n`);

  // === 3. Switch to LP wallet: create DAI/LINK and seed pools ===
  const tfFromLp = tokenFactory.connect(lp) as any;
  console.log("[7/7] Creating DAI + LINK as dex-lp...");
  async function createToken(name: string, sym: string, supply: string): Promise<string> {
    const tx = await tfFromLp.createToken(name, sym, 18, ethers.parseEther(supply));
    const r = await tx.wait();
    for (const log of r.logs ?? []) {
      try {
        const p = tokenFactory.interface.parseLog({ topics: log.topics as string[], data: log.data });
        if (p?.name === "TokenCreated") return p.args[0] as string;
      } catch {/* */}
    }
    throw new Error(`${sym} TokenCreated event not found`);
  }
  const daiAddr = await createToken("Demo Dai", "DAI", "100000000");
  console.log("        DAI:", daiAddr);
  const linkAddr = await createToken("Demo Chainlink", "LINK", "10000000");
  console.log("        LINK:", linkAddr);

  // approve router for everything
  console.log("\n        approving router from dex-lp...");
  const usdtLp = (await ethers.getContractAt("SimpleERC20", usdtAddr, lp)) as any;
  const daiLp = (await ethers.getContractAt("SimpleERC20", daiAddr, lp)) as any;
  const linkLp = (await ethers.getContractAt("SimpleERC20", linkAddr, lp)) as any;
  for (const [name, t] of [["USDT", usdtLp], ["DAI", daiLp], ["LINK", linkLp]] as const) {
    await (await t.approve(routerAddr, ethers.MaxUint256)).wait();
    console.log(`          ${name} approved`);
  }

  // === 4. Seed deep pools ===
  console.log("\n        seeding deep pools (5M+2M+4M ECY total liquidity)...");
  const routerLp = router.connect(lp) as any;
  const deadline = () => Math.floor(Date.now() / 1000) + 3600;
  const pools: { sym: string; addr: string; ecy: string; tok: string }[] = [
    { sym: "USDT", addr: usdtAddr, ecy: "5000000", tok: "5000000" },
    { sym: "DAI",  addr: daiAddr,  ecy: "2000000", tok: "2000000" },
    { sym: "LINK", addr: linkAddr, ecy: "4000000", tok: "500000"  }, // 8 ECY/LINK
  ];
  for (const p of pools) {
    console.log(`          addLiquidityETH ${p.sym}: ${p.ecy} ECY + ${p.tok} ${p.sym}`);
    const tx = await routerLp.addLiquidityETH(
      p.addr,
      ethers.parseEther(p.tok),
      0n,
      0n,
      lp.address,
      deadline(),
      { value: ethers.parseEther(p.ecy) },
    );
    await tx.wait();
  }

  // direct USDT/DAI pool for multi-hop quotes
  console.log("          addLiquidity USDT/DAI: 1,000,000 each");
  await (await routerLp.addLiquidity(
    usdtAddr, daiAddr,
    ethers.parseEther("1000000"), ethers.parseEther("1000000"),
    0n, 0n, lp.address, deadline(),
  )).wait();

  const numPairs = await factory.allPairsLength();
  console.log(`        total pairs: ${numPairs.toString()}`);

  // === 5. Save deployment artifact ===
  const deployment = {
    network: network.chainId.toString(),
    deployer: deployer.address,
    lp: lp.address,
    timestamp: new Date().toISOString(),
    contracts: {
      WECY: wecyAddr,
      UniswapV2Factory: factoryAddr,
      UniswapV2Router02: routerAddr,
      Multicall3: multicallAddr,
      ERC20TokenFactory: tokenFactoryAddr,
      TestUSDT: usdtAddr,
      DemoDAI: daiAddr,
      DemoLINK: linkAddr,
    },
  };
  const outPath = path.join(__dirname, "..", "dex-deployment.json");
  fs.writeFileSync(outPath, JSON.stringify(deployment, null, 2));
  console.log(`\nDeployment saved → ${outPath}`);
  console.log(JSON.stringify(deployment.contracts, null, 2));

  const lpRemain = await provider.getBalance(lp.address);
  console.log(`\ndex-lp remaining ECY: ${ethers.formatEther(lpRemain)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
