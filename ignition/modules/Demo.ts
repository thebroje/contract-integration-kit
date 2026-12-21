import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

/**
 * Self-contained demo: a 6-decimal mock stablecoin plus a TipJar that accepts it.
 * Mints `mintAmount` test tokens to the deployer so the jar can be tried right away.
 *
 *   npx hardhat ignition deploy ignition/modules/Demo.ts                            in-process chain
 *   npx hardhat ignition deploy ignition/modules/Demo.ts --network localhost        `npx hardhat node`
 *   npx hardhat ignition deploy ignition/modules/Demo.ts --network hyperevmTestnet  HyperEVM testnet (998)
 *
 * The mock token has open minting: never use it for anything of value.
 */
export default buildModule("DemoModule", (m) => {
  const deployer = m.getAccount(0);
  const feeBps = m.getParameter("feeBps", 100);
  const mintAmount = m.getParameter("mintAmount", 1_000_000_000n); // 1,000 tUSDC (6 decimals)

  const token = m.contract("MockERC20", ["Test USD Coin", "tUSDC", 6]);
  m.call(token, "mint", [deployer, mintAmount]);

  const tipJar = m.contract("TipJar", [token, deployer, feeBps]);

  return { token, tipJar };
});
