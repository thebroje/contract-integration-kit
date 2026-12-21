import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { network } from "hardhat";
import {
  type Address,
  encodeFunctionData,
  getAddress,
  maxUint256,
  parseUnits,
  toFunctionSelector,
  zeroAddress,
} from "viem";

const { viem, networkHelpers } = await network.create();

/** USDC-style amounts: 6 decimals. */
const usd = (value: string) => parseUnits(value, 6);

const INITIAL_FEE_BPS = 250; // 2.5%
const MAX_FEE_BPS = 1_000; // 10%

async function deployFixture() {
  const [ownerWallet, aliceWallet, bobWallet, carolWallet] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();
  const owner = getAddress(ownerWallet.account.address);
  const alice = getAddress(aliceWallet.account.address);
  const bob = getAddress(bobWallet.account.address);
  const carol = getAddress(carolWallet.account.address);

  const usdc = await viem.deployContract("MockERC20", ["Mock USD Coin", "mUSDC", 6]);
  const jar = await viem.deployContract("TipJar", [usdc.address, owner, INITIAL_FEE_BPS]);

  for (const payer of [aliceWallet, carolWallet]) {
    await usdc.write.mint([payer.account.address, usd("1000")]);
    await usdc.write.approve([jar.address, maxUint256], { account: payer.account });
  }

  return { jar, usdc, publicClient, owner, alice, bob, carol, aliceWallet, bobWallet, carolWallet };
}

/** Fixture with one 100 USDC deposit from Alice to Bob already made (fee 2.5, Bob holds 97.5). */
async function fundedFixture() {
  const base = await deployFixture();
  await base.jar.write.deposit([base.bob, usd("100")], { account: base.aliceWallet.account });
  return base;
}

describe("TipJar", () => {
  describe("deployment", () => {
    it("stores the token, owner and fee, and exposes the fee cap", async () => {
      const { jar, usdc, owner } = await networkHelpers.loadFixture(deployFixture);
      assert.equal(await jar.read.token(), getAddress(usdc.address));
      assert.equal(await jar.read.owner(), owner);
      assert.equal(await jar.read.feeBps(), INITIAL_FEE_BPS);
      assert.equal(await jar.read.MAX_FEE_BPS(), MAX_FEE_BPS);
      assert.equal(await jar.read.BPS_DENOMINATOR(), 10_000);
      assert.equal(await jar.read.accruedFees(), 0n);
      assert.equal(await jar.read.paused(), false);
    });

    it("emits FeeUpdated(0, initialFee) at construction", async () => {
      const { jar, publicClient } = await networkHelpers.loadFixture(deployFixture);
      const events = await publicClient.getContractEvents({
        address: jar.address,
        abi: jar.abi,
        eventName: "FeeUpdated",
        fromBlock: 0n,
      });
      assert.equal(events.length, 1);
      assert.deepEqual(events[0].args, { previousFeeBps: 0, newFeeBps: INITIAL_FEE_BPS });
    });

    it("accepts a fee exactly at the cap", async () => {
      const { usdc, owner } = await networkHelpers.loadFixture(deployFixture);
      const jar = await viem.deployContract("TipJar", [usdc.address, owner, MAX_FEE_BPS]);
      assert.equal(await jar.read.feeBps(), MAX_FEE_BPS);
    });

    it("reverts with FeeTooHigh when the initial fee is above the cap", async () => {
      const { jar, usdc, owner } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.revertWithCustomErrorWithArgs(
        viem.deployContract("TipJar", [usdc.address, owner, MAX_FEE_BPS + 1]),
        jar,
        "FeeTooHigh",
        [BigInt(MAX_FEE_BPS + 1), BigInt(MAX_FEE_BPS)],
      );
    });

    it("reverts with ZeroAddress when the token is the zero address", async () => {
      const { jar, owner } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.revertWithCustomError(
        viem.deployContract("TipJar", [zeroAddress, owner, INITIAL_FEE_BPS]),
        jar,
        "ZeroAddress",
      );
    });

    it("reverts with OwnableInvalidOwner when the owner is the zero address", async () => {
      const { jar, usdc } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.revertWithCustomErrorWithArgs(
        viem.deployContract("TipJar", [usdc.address, zeroAddress, INITIAL_FEE_BPS]),
        jar,
        "OwnableInvalidOwner",
        [zeroAddress],
      );
    });
  });

  describe("fee math (quoteDeposit)", () => {
    it("charges feeBps / 10_000 of the amount", async () => {
      const { jar } = await networkHelpers.loadFixture(deployFixture);
      assert.deepEqual(await jar.read.quoteDeposit([usd("100")]), [usd("2.5"), usd("97.5")]);
    });

    it("rounds the fee down, in favour of the recipient", async () => {
      const { jar } = await networkHelpers.loadFixture(deployFixture);
      // 2.5% of 39 base units is 0.975 -> 0; of 40 units is exactly 1; of 1 unit is 0.025 -> 0.
      assert.deepEqual(await jar.read.quoteDeposit([1n]), [0n, 1n]);
      assert.deepEqual(await jar.read.quoteDeposit([39n]), [0n, 39n]);
      assert.deepEqual(await jar.read.quoteDeposit([40n]), [1n, 39n]);
      assert.deepEqual(await jar.read.quoteDeposit([79n]), [1n, 78n]);
    });

    it("keeps fee + net equal to the amount for many amounts", async () => {
      const { jar } = await networkHelpers.loadFixture(deployFixture);
      for (const amount of [1n, 3n, 7n, 99n, 401n, 12_345n, usd("0.01"), usd("123456.789"), 2n ** 200n]) {
        const [fee, net] = await jar.read.quoteDeposit([amount]);
        assert.equal(fee + net, amount, `amount ${amount}`);
        assert.equal(fee, (amount * BigInt(INITIAL_FEE_BPS)) / 10_000n, `amount ${amount}`);
      }
    });

    it("charges nothing at 0 bps and 10% at the cap", async () => {
      const { jar } = await networkHelpers.loadFixture(deployFixture);
      await jar.write.setFeeBps([0]);
      assert.deepEqual(await jar.read.quoteDeposit([usd("50")]), [0n, usd("50")]);
      await jar.write.setFeeBps([MAX_FEE_BPS]);
      assert.deepEqual(await jar.read.quoteDeposit([usd("50")]), [usd("5"), usd("45")]);
    });
  });

  describe("deposit", () => {
    it("pulls the tokens, credits the net amount to the recipient and accrues the fee", async () => {
      const { jar, usdc, alice, bob, aliceWallet } = await networkHelpers.loadFixture(deployFixture);

      await jar.write.deposit([bob, usd("100")], { account: aliceWallet.account });

      assert.equal(await jar.read.balanceOf([bob]), usd("97.5"));
      assert.equal(await jar.read.accruedFees(), usd("2.5"));
      assert.equal(await usdc.read.balanceOf([alice]), usd("900"));
      assert.equal(await usdc.read.balanceOf([jar.address]), usd("100"));
      assert.equal(await jar.read.balanceOf([alice]), 0n);
    });

    it("emits Deposited(payer, recipient, amount, fee)", async () => {
      const { jar, alice, bob, aliceWallet } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.emitWithArgs(
        jar.write.deposit([bob, usd("100")], { account: aliceWallet.account }),
        jar,
        "Deposited",
        [alice, bob, usd("100"), usd("2.5")],
      );
    });

    it("returns the net amount credited", async () => {
      const { jar, alice, bob } = await networkHelpers.loadFixture(deployFixture);
      const { result } = await jar.simulate.deposit([bob, usd("10")], { account: alice });
      assert.equal(result, usd("9.75"));
    });

    it("adds up deposits from several payers", async () => {
      const { jar, bob, aliceWallet, carolWallet } = await networkHelpers.loadFixture(deployFixture);
      await jar.write.deposit([bob, usd("100")], { account: aliceWallet.account });
      await jar.write.deposit([bob, usd("40")], { account: carolWallet.account });
      assert.equal(await jar.read.balanceOf([bob]), usd("97.5") + usd("39"));
      assert.equal(await jar.read.accruedFees(), usd("2.5") + usd("1"));
    });

    it("applies a fee change to later deposits only", async () => {
      const { jar, bob, aliceWallet } = await networkHelpers.loadFixture(fundedFixture);
      await jar.write.setFeeBps([0]);
      await jar.write.deposit([bob, usd("10")], { account: aliceWallet.account });
      assert.equal(await jar.read.balanceOf([bob]), usd("97.5") + usd("10"));
      assert.equal(await jar.read.accruedFees(), usd("2.5"));
    });

    it("reverts with ZeroAddress for the zero recipient", async () => {
      const { jar, aliceWallet } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.revertWithCustomError(
        jar.write.deposit([zeroAddress, usd("1")], { account: aliceWallet.account }),
        jar,
        "ZeroAddress",
      );
    });

    it("reverts with ZeroAmount for a zero amount", async () => {
      const { jar, bob, aliceWallet } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.revertWithCustomError(
        jar.write.deposit([bob, 0n], { account: aliceWallet.account }),
        jar,
        "ZeroAmount",
      );
    });

    it("reverts with the token's ERC20InsufficientAllowance when the payer did not approve", async () => {
      const { jar, usdc, bob, bobWallet } = await networkHelpers.loadFixture(deployFixture);
      await usdc.write.mint([bob, usd("5")]);
      await viem.assertions.revertWithCustomErrorWithArgs(
        jar.write.deposit([bob, usd("5")], { account: bobWallet.account }),
        usdc,
        "ERC20InsufficientAllowance",
        [getAddress(jar.address), 0n, usd("5")],
      );
    });

    it("reverts with TransferAmountMismatch for a fee-on-transfer token", async () => {
      const { owner, alice, bob, aliceWallet } = await networkHelpers.loadFixture(deployFixture);
      const fot = await viem.deployContract("FeeOnTransferToken");
      const jar = await viem.deployContract("TipJar", [fot.address, owner, INITIAL_FEE_BPS]);
      await fot.write.mint([alice, usd("100")]);
      await fot.write.approve([jar.address, maxUint256], { account: aliceWallet.account });

      await viem.assertions.revertWithCustomErrorWithArgs(
        jar.write.deposit([bob, usd("100")], { account: aliceWallet.account }),
        jar,
        "TransferAmountMismatch",
        [usd("100"), usd("99")],
      );
    });
  });

  describe("withdraw", () => {
    it("lets the recipient withdraw part of the balance to their own address", async () => {
      const { jar, usdc, bob, bobWallet } = await networkHelpers.loadFixture(fundedFixture);
      await jar.write.withdraw([usd("40"), bob], { account: bobWallet.account });
      assert.equal(await jar.read.balanceOf([bob]), usd("57.5"));
      assert.equal(await usdc.read.balanceOf([bob]), usd("40"));
      assert.equal(await usdc.read.balanceOf([jar.address]), usd("60"));
    });

    it("can send the withdrawal to another address and emits Withdrawn(recipient, to, amount)", async () => {
      const { jar, usdc, bob, carol, bobWallet } = await networkHelpers.loadFixture(fundedFixture);
      await viem.assertions.emitWithArgs(
        jar.write.withdraw([usd("97.5"), carol], { account: bobWallet.account }),
        jar,
        "Withdrawn",
        [bob, carol, usd("97.5")],
      );
      assert.equal(await jar.read.balanceOf([bob]), 0n);
      assert.equal(await usdc.read.balanceOf([carol]), usd("1000") + usd("97.5"));
    });

    it("reverts with InsufficientBalance(available, requested) above the balance", async () => {
      const { jar, bob, bobWallet } = await networkHelpers.loadFixture(fundedFixture);
      await viem.assertions.revertWithCustomErrorWithArgs(
        jar.write.withdraw([usd("97.500001"), bob], { account: bobWallet.account }),
        jar,
        "InsufficientBalance",
        [usd("97.5"), usd("97.500001")],
      );
    });

    it("reverts with InsufficientBalance(0, amount) for an account that holds nothing", async () => {
      const { jar, alice, aliceWallet } = await networkHelpers.loadFixture(fundedFixture);
      await viem.assertions.revertWithCustomErrorWithArgs(
        jar.write.withdraw([1n, alice], { account: aliceWallet.account }),
        jar,
        "InsufficientBalance",
        [0n, 1n],
      );
    });

    it("cannot withdraw the same balance twice", async () => {
      const { jar, bob, bobWallet } = await networkHelpers.loadFixture(fundedFixture);
      await jar.write.withdraw([usd("97.5"), bob], { account: bobWallet.account });
      await viem.assertions.revertWithCustomErrorWithArgs(
        jar.write.withdraw([1n, bob], { account: bobWallet.account }),
        jar,
        "InsufficientBalance",
        [0n, 1n],
      );
    });

    it("reverts with ZeroAmount for a zero amount", async () => {
      const { jar, bob, bobWallet } = await networkHelpers.loadFixture(fundedFixture);
      await viem.assertions.revertWithCustomError(
        jar.write.withdraw([0n, bob], { account: bobWallet.account }),
        jar,
        "ZeroAmount",
      );
    });

    it("reverts with ZeroAddress when sending to the zero address", async () => {
      const { jar, bobWallet } = await networkHelpers.loadFixture(fundedFixture);
      await viem.assertions.revertWithCustomError(
        jar.write.withdraw([usd("1"), zeroAddress], { account: bobWallet.account }),
        jar,
        "ZeroAddress",
      );
    });
  });

  describe("owner fees", () => {
    it("sends the accrued fees to the given address and resets them", async () => {
      const { jar, usdc, carol } = await networkHelpers.loadFixture(fundedFixture);
      await viem.assertions.emitWithArgs(jar.write.withdrawFees([carol]), jar, "FeesWithdrawn", [carol, usd("2.5")]);
      assert.equal(await jar.read.accruedFees(), 0n);
      assert.equal(await usdc.read.balanceOf([carol]), usd("1000") + usd("2.5"));
    });

    it("never touches recipient balances", async () => {
      const { jar, usdc, owner, bob } = await networkHelpers.loadFixture(fundedFixture);
      await jar.write.withdrawFees([owner]);
      assert.equal(await jar.read.balanceOf([bob]), usd("97.5"));
      assert.equal(await usdc.read.balanceOf([jar.address]), usd("97.5"));
    });

    it("reverts with ZeroAmount when there is nothing to withdraw", async () => {
      const { jar, owner } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.revertWithCustomError(jar.write.withdrawFees([owner]), jar, "ZeroAmount");
    });

    it("reverts with ZeroAddress when sending fees to the zero address", async () => {
      const { jar } = await networkHelpers.loadFixture(fundedFixture);
      await viem.assertions.revertWithCustomError(jar.write.withdrawFees([zeroAddress]), jar, "ZeroAddress");
    });

    it("reverts with OwnableUnauthorizedAccount for anyone but the owner", async () => {
      const { jar, bob, bobWallet } = await networkHelpers.loadFixture(fundedFixture);
      await viem.assertions.revertWithCustomErrorWithArgs(
        jar.write.withdrawFees([bob], { account: bobWallet.account }),
        jar,
        "OwnableUnauthorizedAccount",
        [bob],
      );
    });
  });

  describe("setFeeBps", () => {
    it("updates the fee and emits FeeUpdated(previous, new)", async () => {
      const { jar } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.emitWithArgs(jar.write.setFeeBps([500]), jar, "FeeUpdated", [INITIAL_FEE_BPS, 500]);
      assert.equal(await jar.read.feeBps(), 500);
    });

    it("accepts the cap and rejects anything above it with FeeTooHigh", async () => {
      const { jar } = await networkHelpers.loadFixture(deployFixture);
      await jar.write.setFeeBps([MAX_FEE_BPS]);
      assert.equal(await jar.read.feeBps(), MAX_FEE_BPS);
      await viem.assertions.revertWithCustomErrorWithArgs(
        jar.write.setFeeBps([MAX_FEE_BPS + 1]),
        jar,
        "FeeTooHigh",
        [BigInt(MAX_FEE_BPS + 1), BigInt(MAX_FEE_BPS)],
      );
      assert.equal(await jar.read.feeBps(), MAX_FEE_BPS);
    });

    it("reverts with OwnableUnauthorizedAccount for anyone but the owner", async () => {
      const { jar, alice, aliceWallet } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.revertWithCustomErrorWithArgs(
        jar.write.setFeeBps([0], { account: aliceWallet.account }),
        jar,
        "OwnableUnauthorizedAccount",
        [alice],
      );
    });
  });

  describe("pause", () => {
    it("blocks deposits while paused and emits Paused / Unpaused", async () => {
      const { jar, owner, bob, aliceWallet } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.emitWithArgs(jar.write.pause(), jar, "Paused", [owner]);
      assert.equal(await jar.read.paused(), true);
      await viem.assertions.revertWithCustomError(
        jar.write.deposit([bob, usd("1")], { account: aliceWallet.account }),
        jar,
        "EnforcedPause",
      );

      await viem.assertions.emitWithArgs(jar.write.unpause(), jar, "Unpaused", [owner]);
      await jar.write.deposit([bob, usd("1")], { account: aliceWallet.account });
      assert.equal(await jar.read.balanceOf([bob]), usd("0.975"));
    });

    it("keeps withdrawals open while paused, so the owner can never freeze recipients", async () => {
      const { jar, usdc, bob, bobWallet } = await networkHelpers.loadFixture(fundedFixture);
      await jar.write.pause();
      await jar.write.withdraw([usd("97.5"), bob], { account: bobWallet.account });
      assert.equal(await usdc.read.balanceOf([bob]), usd("97.5"));
    });

    it("reverts with EnforcedPause / ExpectedPause on a redundant pause or unpause", async () => {
      const { jar } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.revertWithCustomError(jar.write.unpause(), jar, "ExpectedPause");
      await jar.write.pause();
      await viem.assertions.revertWithCustomError(jar.write.pause(), jar, "EnforcedPause");
    });

    it("only lets the owner pause and unpause", async () => {
      const { jar, alice, aliceWallet } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.revertWithCustomErrorWithArgs(
        jar.write.pause({ account: aliceWallet.account }),
        jar,
        "OwnableUnauthorizedAccount",
        [alice],
      );
      await jar.write.pause();
      await viem.assertions.revertWithCustomErrorWithArgs(
        jar.write.unpause({ account: aliceWallet.account }),
        jar,
        "OwnableUnauthorizedAccount",
        [alice],
      );
    });
  });

  describe("ownership", () => {
    it("transfers ownership in two steps", async () => {
      const { jar, owner, bob, bobWallet } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.emitWithArgs(jar.write.transferOwnership([bob]), jar, "OwnershipTransferStarted", [
        owner,
        bob,
      ]);
      assert.equal(await jar.read.owner(), owner);
      assert.equal(await jar.read.pendingOwner(), bob);

      await viem.assertions.emitWithArgs(
        jar.write.acceptOwnership({ account: bobWallet.account }),
        jar,
        "OwnershipTransferred",
        [owner, bob],
      );
      assert.equal(await jar.read.owner(), bob);
      await jar.write.setFeeBps([100], { account: bobWallet.account });
      assert.equal(await jar.read.feeBps(), 100);
    });

    it("only lets the pending owner accept", async () => {
      const { jar, bob, carol, carolWallet } = await networkHelpers.loadFixture(deployFixture);
      await jar.write.transferOwnership([bob]);
      await viem.assertions.revertWithCustomErrorWithArgs(
        jar.write.acceptOwnership({ account: carolWallet.account }),
        jar,
        "OwnableUnauthorizedAccount",
        [carol],
      );
    });

    it("refuses to renounce ownership with OwnershipRenounceDisabled", async () => {
      const { jar, owner } = await networkHelpers.loadFixture(deployFixture);
      // renounceOwnership is overridden as `pure` (it can only revert), so it sits under `read`.
      await viem.assertions.revertWithCustomError(jar.read.renounceOwnership(), jar, "OwnershipRenounceDisabled");
      assert.equal(await jar.read.owner(), owner);
    });
  });

  describe("reentrancy (malicious token)", () => {
    async function reentrantFixture() {
      const base = await deployFixture();
      const evil = await viem.deployContract("ReentrantToken");
      const jar = await viem.deployContract("TipJar", [evil.address, base.owner, INITIAL_FEE_BPS]);
      // Alice tips the token contract itself, so the token can later call withdraw() as a recipient.
      await evil.write.mint([base.alice, usd("100")]);
      await evil.write.approve([jar.address, maxUint256], { account: base.aliceWallet.account });
      await jar.write.deposit([evil.address, usd("100")], { account: base.aliceWallet.account });
      return { ...base, evil, jar };
    }

    const withdrawCall = (jarAbi: readonly unknown[], amount: bigint, to: Address) =>
      encodeFunctionData({ abi: jarAbi as never, functionName: "withdraw", args: [amount, to] } as never);

    it("blocks a re-entrant withdraw from inside the token transfer", async () => {
      const { jar, evil, bob } = await networkHelpers.loadFixture(reentrantFixture);
      const payload = withdrawCall(jar.abi, usd("10"), bob);
      await evil.write.arm([jar.address, payload, true]);

      await viem.assertions.revertWithCustomError(
        evil.write.execute([jar.address, withdrawCall(jar.abi, usd("10"), bob)]),
        jar,
        "ReentrancyGuardReentrantCall",
      );
      assert.equal(await jar.read.balanceOf([evil.address]), usd("97.5"));
    });

    it("debits the balance exactly once when the token swallows the failed re-entry", async () => {
      const { jar, evil, bob } = await networkHelpers.loadFixture(reentrantFixture);
      await evil.write.arm([jar.address, withdrawCall(jar.abi, usd("10"), bob), false]);

      await evil.write.execute([jar.address, withdrawCall(jar.abi, usd("10"), bob)]);

      assert.equal(await evil.read.reentryAttempts(), 1n);
      assert.equal(await evil.read.lastCallSucceeded(), false);
      assert.equal(await evil.read.lastReturnData(), toFunctionSelector("ReentrancyGuardReentrantCall()"));
      assert.equal(await jar.read.balanceOf([evil.address]), usd("87.5"));
      assert.equal(await evil.read.balanceOf([bob]), usd("10"));
    });

    it("blocks a re-entrant deposit from inside transferFrom", async () => {
      const { jar, evil, alice, bob, aliceWallet } = await networkHelpers.loadFixture(reentrantFixture);
      await evil.write.mint([alice, usd("10")]);
      const reenterDeposit = encodeFunctionData({ abi: jar.abi, functionName: "deposit", args: [bob, 1n] });
      await evil.write.arm([jar.address, reenterDeposit, true]);

      await viem.assertions.revertWithCustomError(
        jar.write.deposit([bob, usd("10")], { account: aliceWallet.account }),
        jar,
        "ReentrancyGuardReentrantCall",
      );
    });
  });

  describe("solvency invariant", () => {
    it("always holds exactly the recipient balances plus the accrued fees", async () => {
      const { jar, usdc, owner, alice, bob, carol, aliceWallet, bobWallet, carolWallet } =
        await networkHelpers.loadFixture(deployFixture);
      const wallets = { [alice]: aliceWallet, [bob]: bobWallet, [carol]: carolWallet };
      const people = [alice, bob, carol] as const;

      // Deterministic pseudo-random sequence (LCG) of deposits, withdrawals, fee changes and fee sweeps.
      let seed = 42n;
      const next = (mod: bigint) => {
        seed = (seed * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n;
        return seed % mod;
      };
      await usdc.write.mint([bob, usd("1000")]);
      await usdc.write.approve([jar.address, maxUint256], { account: bobWallet.account });

      for (let step = 0; step < 40; step += 1) {
        const action = next(4n);
        const actor = people[Number(next(3n))];
        const other = people[Number(next(3n))];
        if (action === 0n || action === 1n) {
          await jar.write.deposit([other, next(usd("50")) + 1n], { account: wallets[actor].account });
        } else if (action === 2n) {
          const available = await jar.read.balanceOf([actor]);
          if (available > 0n) {
            await jar.write.withdraw([next(available) + 1n, other], { account: wallets[actor].account });
          }
        } else if (next(2n) === 0n) {
          await jar.write.setFeeBps([Number(next(BigInt(MAX_FEE_BPS) + 1n))]);
        } else if ((await jar.read.accruedFees()) > 0n) {
          await jar.write.withdrawFees([owner]);
        }

        let owed = await jar.read.accruedFees();
        for (const person of people) owed += await jar.read.balanceOf([person]);
        assert.equal(await usdc.read.balanceOf([jar.address]), owed, `step ${step}`);
      }
    });
  });
});
