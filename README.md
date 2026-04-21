<h1 align="center">EnergyChain Contracts</h1>

<p align="center">
  <em>Solidity smart contracts deployed on the EnergyChain EVM — RWA data attestation, AMM DEX (Uniswap V2 fork), and supporting test tokens.</em>
</p>

<p align="center">
  <a href="https://github.com/energychain-network/energychain-contracts/actions"><img src="https://img.shields.io/github/actions/workflow/status/energychain-network/energychain-contracts/ci.yml?branch=main" alt="CI"></a>
  <a href="https://soliditylang.org"><img src="https://img.shields.io/badge/solidity-0.8.x-363636?logo=solidity" alt="Solidity 0.8"></a>
  <a href="https://hardhat.org"><img src="https://img.shields.io/badge/hardhat-2.x-FFF100" alt="Hardhat 2"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License"></a>
</p>

---

## Table of contents

- [Overview](#overview)
- [Contracts](#contracts)
- [Repository layout](#repository-layout)
- [Quick start](#quick-start)
- [Testing](#testing)
- [Deployment](#deployment)
- [Deployed addresses](#deployed-addresses)
- [Verification](#verification)
- [Audits](#audits)
- [Contributing](#contributing)
- [License](#license)

## Overview

This repository contains the canonical Solidity source for everything that lives on-chain on **EnergyChain**:

- **`EnergyDataAttestation`** — anchors hashes of off-chain power-meter telemetry on-chain, with replay protection and per-meter sequencing. Powers the high-throughput data-ingestion pipeline (≥ 100 TPS in production).
- **Uniswap V2 fork** — `UniswapV2Factory`, `UniswapV2Pair`, `UniswapV2Router02` plus a `Multicall3` helper. Backbone of the in-house DEX.
- **Test ERC-20s** — `USDT`, `DAI`, `LINK` and a `TokenFactory` for spinning up paper assets during integration testing.
- **`WECY`** — WETH9-style wrapper for the native gas token.

Contracts are written for Solidity `0.8.20`, EVM target `cancun`, and are 100 % compatible with any EVM-equivalent chain — they are not tied to EnergyChain at the bytecode level.

## Contracts

| Contract | Address (mainnet) | Source |
|---|---|---|
| `EnergyDataAttestation` | _see [deployments/](./deployments/)_ | [`contracts/attestation/EnergyDataAttestation.sol`](./contracts/attestation/EnergyDataAttestation.sol) |
| `WECY` (wrapped native) | _see deployments/_ | [`contracts/dex/WECY.sol`](./contracts/dex/WECY.sol) |
| `UniswapV2Factory`      | _see deployments/_ | [`contracts/dex/UniswapV2Factory.sol`](./contracts/dex/UniswapV2Factory.sol) |
| `UniswapV2Router02`     | _see deployments/_ | [`contracts/dex/UniswapV2Router02.sol`](./contracts/dex/UniswapV2Router02.sol) |
| `Multicall3`            | _see deployments/_ | [`contracts/dex/Multicall3.sol`](./contracts/dex/Multicall3.sol) |
| `TokenFactory`          | _see deployments/_ | [`contracts/tokens/TokenFactory.sol`](./contracts/tokens/TokenFactory.sol) |

ABIs are published as JSON under [`artifacts/`](./artifacts/) after `npm run build`, and are also packaged separately in the `@energychain-network/contracts` npm module.

## Repository layout

```
contracts/
├── attestation/        # EnergyDataAttestation.sol
├── dex/                # Uniswap V2 fork + Multicall3 + WECY
├── tokens/             # USDT / DAI / LINK / TokenFactory
└── interfaces/         # public interfaces consumed by SDKs

scripts/
├── deploy.ts           # full deployment pipeline
├── deploy-dex.ts       # DEX-only deployment
├── seed-liquidity.ts   # mint test tokens + add LP
└── verify.ts           # source verification

test/                   # Hardhat + chai tests
deployments/            # checked-in deployment manifests per network
```

## Quick start

Requirements: **Node.js 20+**, npm 10+.

```bash
git clone https://github.com/energychain-network/energychain-contracts.git
cd energychain-contracts
npm ci
npx hardhat compile
```

To run a local in-process EVM:

```bash
npx hardhat node              # listens on http://127.0.0.1:8545, chainId 31337
```

## Testing

```bash
npm test                      # full suite (unit + integration)
npm run test:gas              # gas-snapshot mode
npm run coverage              # solidity-coverage HTML report
npm run lint                  # solhint + prettier-check
```

## Deployment

Networks are declared in [`hardhat.config.ts`](./hardhat.config.ts):

| Network | RPC | Chain ID | Notes |
|---|---|---|---|
| `localhost`        | `http://127.0.0.1:8545`  | 31337 | Hardhat in-process |
| `energychain_dev`  | `http://localhost:8545`  | 9001  | Single-node devnet |
| `energychain`      | `https://rpc.…`           | 9001  | Production |

Deploy:

```bash
# 1. set the deployer key
export PRIVATE_KEY=0x...

# 2. deploy everything (attestation + DEX + test tokens)
npx hardhat run scripts/deploy.ts --network energychain

# 3. seed initial liquidity (test networks only)
npx hardhat run scripts/seed-liquidity.ts --network energychain
```

Each successful deploy writes a manifest to `deployments/<network>/<timestamp>.json` containing addresses, constructor args, and tx hashes.

## Deployed addresses

The canonical address book lives in [`deployments/addresses.json`](./deployments/addresses.json) and is tagged on every release. Downstream projects should consume that file rather than hard-coding addresses.

## Verification

Source verification is automated for any block explorer that speaks the Sourcify or Etherscan v2 API:

```bash
npx hardhat run scripts/verify.ts --network energychain
```

For the in-house [EnergyChain Explorer](https://github.com/energychain-network/energychain-explorer), verification is performed automatically by the indexer when a `deployments/*.json` is added on `main`.

## Audits

| Date | Auditor | Scope | Report |
|------|---------|-------|--------|
| _pending_ | — | EnergyDataAttestation + DEX | — |

This section will be updated as audit reports are published.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). All contributors must abide by the [Code of Conduct](./CODE_OF_CONDUCT.md).

## License

Licensed under the [MIT License](./LICENSE). The Uniswap V2 fork is derived from `Uniswap/v2-core` and `Uniswap/v2-periphery`, originally released under GPL-3.0 / GPL-2.0; see headers in `contracts/dex/`.
