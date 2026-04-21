import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import * as dotenv from "dotenv";

dotenv.config();

// Default test accounts — DO NOT use in production
const TEST_PRIVATE_KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
];

const accounts = process.env.PRIVATE_KEY
  ? [process.env.PRIVATE_KEY]
  : TEST_PRIVATE_KEYS;

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.27",
    settings: {
      optimizer: {
        enabled: true,
        runs: 200,
      },
      evmVersion: "cancun",
      viaIR: true,
    },
  },
  networks: {
    hardhat: {
      chainId: 31337,
    },
    energychain_testnet: {
      url: process.env.RPC_URL || "http://127.0.0.1:8545",
      chainId: 262144,
      accounts: process.env.PRIVATE_KEY
        ? [process.env.PRIVATE_KEY]
        : (() => { console.warn("WARNING: PRIVATE_KEY env not set for testnet"); return []; })(),
    },
    // Local devnet started by chain/scripts/local_node.sh (chain-id 9001).
    // Uses the on-chain `dev0` keyring account (also funded at genesis); the
    // private key is exported from `energychaind keys export dev0 --unsafe`.
    energychain_local: {
      url: process.env.RPC_URL || "http://127.0.0.1:8545",
      chainId: 9001,
      accounts: process.env.PRIVATE_KEY
        ? [process.env.PRIVATE_KEY]
        : ["0xf91067ef80b57c9d04d8f6e45f458d81d6b65397ebecce54693e398a6af6d347"],
    },
    // Production LAN topology (Ubuntu full node @ 192.168.31.71:8545, chain-id 9001).
    // Wallet keys are exported from the production keyring on Ubuntu and passed in
    // via the PRIVATE_KEY env var; never commit a real key here.
    energychain_prod: {
      url: process.env.RPC_URL || "http://192.168.31.71:8545",
      chainId: 9001,
      accounts: process.env.PRIVATE_KEY ? [process.env.PRIVATE_KEY] : [],
      timeout: 120_000,
    },
    energychain_mainnet: {
      url: process.env.MAINNET_RPC_URL || "https://rpc.energychain.io",
      chainId: 262144,
      accounts: process.env.MAINNET_PRIVATE_KEY
        ? [process.env.MAINNET_PRIVATE_KEY]
        : [],
    },
  },
  etherscan: {
    apiKey: {
      energychain_testnet: process.env.BLOCKSCOUT_API_KEY || "no-api-key",
      energychain_mainnet: process.env.BLOCKSCOUT_API_KEY || "no-api-key",
    },
    customChains: [
      {
        network: "energychain_testnet",
        chainId: 262144,
        urls: {
          apiURL: process.env.BLOCKSCOUT_API_URL || "http://localhost:4000/api",
          browserURL: process.env.BLOCKSCOUT_URL || "http://localhost:4000",
        },
      },
      {
        network: "energychain_mainnet",
        chainId: 262144,
        urls: {
          apiURL: "https://explorer.energychain.io/api",
          browserURL: "https://explorer.energychain.io",
        },
      },
    ],
  },
  paths: {
    sources: "./contracts",
    tests: "./test",
    cache: "./cache",
    artifacts: "./artifacts",
  },
};

export default config;
