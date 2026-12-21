import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { network } from "hardhat";
import { getAddress, maxUint256, parseUnits } from "viem";

import {
  deposit,
  type DepositStep,
  getBalance,
  getJarInfo,
  parseTokenAmount,
  quoteDeposit,
  TipJarError,
  withdraw,
} from "../packages/sdk/src/index.js";

// End-to-end check of the SDK against the real compiled contract on Hardhat's simulated chain:
// the same calls a dApp frontend makes, with Hardhat's viem clients standing in for the user's wallet.
const { viem, networkHelpers } = await network.create();

async function fixture() {
  const [ownerWallet, aliceWallet, bobWallet] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();
  const usdc = await viem.deployContract("MockERC20", ["Mock USD Coin", "mUSDC", 6]);
  const jar = await viem.deployContract("TipJar", [usdc.address, ownerWallet.account.address, 250]);
  await usdc.write.mint([aliceWallet.account.address, parseUnits("1000", 6)]);
  return { publicClient, ownerWallet, aliceWallet, bobWallet, usdc, jar };
}

describe("SDK against a deployed TipJar", () => {
  it("reads the jar settings and token metadata", async () => {
    const { publicClient, ownerWallet, usdc, jar } = await networkHelpers.loadFixture(fixture);
    assert.deepEqual(await getJarInfo(publicClient, { jar: jar.address }), {
      token: getAddress(usdc.address),
      decimals: 6,
      symbol: "mUSDC",
      feeBps: 250,
      maxFeeBps: 1_000,
      paused: false,
      owner: getAddress(ownerWallet.account.address),
    });
  });

  it("approves exactly the amount, deposits, and the recipient's balance matches the local quote", async () => {
    const { publicClient, aliceWallet, bobWallet, usdc, jar } = await networkHelpers.loadFixture(fixture);
    const amount = parseTokenAmount("100", 6);
    const steps: DepositStep["step"][] = [];

    const result = await deposit({
      publicClient,
      walletClient: aliceWallet,
      jar: jar.address,
      recipient: bobWallet.account.address,
      amount,
      onStep: ({ step }) => steps.push(step),
    });

    assert.ok(result.approveHash, "an approval was needed");
    assert.deepEqual(steps, ["approve", "approve-pending", "deposit", "deposit-pending", "confirmed"]);
    assert.equal(result.receipt.status, "success");
    assert.equal(result.net, quoteDeposit(amount, 250).net);
    assert.equal(await getBalance(publicClient, { jar: jar.address, account: bobWallet.account.address }), result.net);
    // Exact approval: nothing left over after the deposit.
    assert.equal(await usdc.read.allowance([aliceWallet.account.address, jar.address]), 0n);
  });

  it("skips the approval when the allowance is already enough", async () => {
    const { publicClient, aliceWallet, bobWallet, usdc, jar } = await networkHelpers.loadFixture(fixture);
    await usdc.write.approve([jar.address, maxUint256], { account: aliceWallet.account });
    const result = await deposit({
      publicClient,
      walletClient: aliceWallet,
      jar: jar.address,
      recipient: bobWallet.account.address,
      amount: parseTokenAmount("1", 6),
    });
    assert.equal(result.approveHash, undefined);
  });

  it("withdraws, then reports an over-withdrawal as a readable InsufficientBalance error", async () => {
    const { publicClient, aliceWallet, bobWallet, usdc, jar } = await networkHelpers.loadFixture(fixture);
    await deposit({
      publicClient,
      walletClient: aliceWallet,
      jar: jar.address,
      recipient: bobWallet.account.address,
      amount: parseTokenAmount("100", 6),
    });

    await withdraw({ publicClient, walletClient: bobWallet, jar: jar.address, amount: parseTokenAmount("40", 6) });
    assert.equal(await usdc.read.balanceOf([bobWallet.account.address]), parseUnits("40", 6));

    await assert.rejects(
      withdraw({
        publicClient,
        walletClient: bobWallet,
        jar: jar.address,
        amount: parseTokenAmount("60", 6),
        display: { decimals: 6, symbol: "mUSDC" },
      }),
      (error: unknown) => {
        assert.ok(error instanceof TipJarError);
        assert.equal(error.code, "InsufficientBalance");
        assert.equal(error.message, "You can withdraw up to 57.5 mUSDC, but you asked for 60 mUSDC.");
        return true;
      },
    );
  });

  it("reports a paused jar before the wallet is asked to sign", async () => {
    const { publicClient, aliceWallet, bobWallet, usdc, jar } = await networkHelpers.loadFixture(fixture);
    await usdc.write.approve([jar.address, maxUint256], { account: aliceWallet.account });
    await jar.write.pause();
    await assert.rejects(
      deposit({
        publicClient,
        walletClient: aliceWallet,
        jar: jar.address,
        recipient: bobWallet.account.address,
        amount: 1n,
      }),
      (error: unknown) => error instanceof TipJarError && error.code === "EnforcedPause",
    );
  });

  it("decodes a token error that bubbles up through the jar (deposit above the wallet balance)", async () => {
    const { publicClient, aliceWallet, bobWallet, usdc, jar } = await networkHelpers.loadFixture(fixture);
    await usdc.write.approve([jar.address, maxUint256], { account: aliceWallet.account });
    await assert.rejects(
      deposit({
        publicClient,
        walletClient: aliceWallet,
        jar: jar.address,
        recipient: bobWallet.account.address,
        amount: parseTokenAmount("1000.5", 6),
        display: { decimals: 6, symbol: "mUSDC" },
      }),
      (error: unknown) => {
        assert.ok(error instanceof TipJarError);
        assert.equal(error.code, "ERC20InsufficientBalance");
        assert.equal(error.message, "Your wallet holds 1,000 mUSDC, but this needs 1,000.5 mUSDC.");
        return true;
      },
    );
  });
});
