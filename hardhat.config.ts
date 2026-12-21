import hardhatToolboxViem from "@nomicfoundation/hardhat-toolbox-viem";
import { configVariable, defineConfig } from "hardhat/config";

// Public HyperEVM testnet RPC (chain 998). Override it with a provider URL for heavier use.
const HYPEREVM_TESTNET_RPC_URL =
  process.env.HYPEREVM_TESTNET_RPC_URL ?? "https://rpc.hyperliquid-testnet.xyz/evm";

export default defineConfig({
  plugins: [hardhatToolboxViem],
  solidity: {
    profiles: {
      default: {
        version: "0.8.28",
        settings: {
          optimizer: { enabled: true, runs: 200 },
        },
      },
    },
  },
  networks: {
    // In-process simulated chain used by `hardhat test` and local Ignition deploys.
    default: {
      type: "edr-simulated",
      chainType: "l1",
    },
    // HyperEVM testnet. The deployer key is read at run time from the
    // HYPEREVM_TESTNET_PRIVATE_KEY environment variable (or the Hardhat keystore).
    // It is only resolved when this network is used. Use a throwaway testnet key.
    hyperevmTestnet: {
      type: "http",
      chainType: "l1",
      chainId: 998,
      url: HYPEREVM_TESTNET_RPC_URL,
      accounts: [configVariable("HYPEREVM_TESTNET_PRIVATE_KEY")],
    },
  },
});
