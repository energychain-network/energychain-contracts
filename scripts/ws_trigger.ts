import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

async function main() {
  const dep = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "dex-deployment.json"), "utf8"));
  const { WECY, UniswapV2Router02, TestUSDT } = dep.contracts;
  const [s] = await ethers.getSigners();
  const r = await ethers.getContractAt("UniswapV2Router02", UniswapV2Router02);
  const tx = await r.swapExactETHForTokens(
    0n, [WECY, TestUSDT], s.address,
    Math.floor(Date.now() / 1000) + 600,
    { value: ethers.parseEther("0.5"), gasLimit: 600000 }
  );
  const rcpt = await tx.wait();
  console.log("ws-trigger swap mined", rcpt!.hash);
}
main().catch((e) => { console.error(e); process.exit(1); });
