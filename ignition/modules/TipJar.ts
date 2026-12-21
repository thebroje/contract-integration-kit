import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

/**
 * Deploys a TipJar for an existing ERC-20 token.
 *
 * Parameters (see ignition/parameters/tipjar.example.json):
 *   token   required  address of the ERC-20 the jar accepts
 *   owner   optional  defaults to the deployer
 *   feeBps  optional  defaults to 100 (1%); the contract rejects anything above 1,000 (10%)
 */
export default buildModule("TipJarModule", (m) => {
  const token = m.getParameter<string>("token");
  const owner = m.getParameter("owner", m.getAccount(0));
  const feeBps = m.getParameter("feeBps", 100);

  const tipJar = m.contract("TipJar", [token, owner, feeBps]);

  return { tipJar };
});
