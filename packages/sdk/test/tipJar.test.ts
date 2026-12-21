import {
  type Address,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  encodeErrorResult,
  erc20Abi,
  type Hash,
} from "viem";
import { describe, expect, it, vi } from "vitest";

import {
  deposit,
  type DepositStep,
  getBalance,
  getJarInfo,
  TipJarError,
  tipJarAbi,
  type TipJarPublicClient,
  type TipJarWalletClient,
  withdraw,
} from "../src/index.js";

const JAR: Address = "0x00000000000000000000000000000000000000c3";
const TOKEN: Address = "0x00000000000000000000000000000000000000b2";
const ALICE: Address = "0x00000000000000000000000000000000000000a1";
const BOB: Address = "0x00000000000000000000000000000000000000b0";
const APPROVE_HASH: Hash = `0x${"aa".repeat(32)}`;
const TX_HASH: Hash = `0x${"dd".repeat(32)}`;

interface FakeOptions {
  allowance?: bigint;
  receiptStatus?: "success" | "reverted";
  revertOn?: { functionName: string; errorName: string; args?: readonly unknown[] };
  account?: { address: Address; type: "json-rpc" } | undefined;
}

/** Minimal fakes of viem's public and wallet clients that record the order of calls. */
function fakeClients(options: FakeOptions = {}) {
  const { allowance = 0n, receiptStatus = "success", revertOn } = options;
  const account = "account" in options ? options.account : { address: ALICE, type: "json-rpc" as const };
  const calls: string[] = [];

  const readContract = vi.fn(async ({ functionName }: { functionName: string; args?: unknown[] }) => {
    calls.push(`read:${functionName}`);
    const values: Record<string, unknown> = {
      token: TOKEN,
      allowance,
      balanceOf: 97_500_000n,
      decimals: 6,
      symbol: "mUSDC",
      feeBps: 250,
      MAX_FEE_BPS: 1_000,
      paused: false,
      owner: ALICE,
    };
    return values[functionName];
  });

  const simulateContract = vi.fn(async (params: { functionName: string; abi: unknown; args: unknown[] }) => {
    calls.push(`simulate:${params.functionName}`);
    if (revertOn?.functionName === params.functionName) {
      const data = encodeErrorResult({ abi: tipJarAbi, errorName: revertOn.errorName, args: revertOn.args } as never);
      throw new ContractFunctionExecutionError(
        new ContractFunctionRevertedError({ abi: tipJarAbi, data, functionName: params.functionName }),
        { abi: tipJarAbi, functionName: params.functionName, args: params.args },
      );
    }
    const result = params.functionName === "deposit" ? 97_500_000n : true;
    return { result, request: { ...params } };
  });

  const waitForTransactionReceipt = vi.fn(async ({ hash }: { hash: Hash }) => {
    calls.push(`wait:${hash === APPROVE_HASH ? "approve" : "tx"}`);
    return { status: receiptStatus, transactionHash: hash };
  });

  const writeContract = vi.fn(async (request: { functionName: string }) => {
    calls.push(`write:${request.functionName}`);
    return request.functionName === "approve" ? APPROVE_HASH : TX_HASH;
  });

  const publicClient = { readContract, simulateContract, waitForTransactionReceipt } as unknown as TipJarPublicClient;
  const walletClient = { account, writeContract } as unknown as TipJarWalletClient;
  return { publicClient, walletClient, calls, readContract, simulateContract, writeContract };
}

async function expectTipJarError(promise: Promise<unknown>, code: string, message?: string) {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(TipJarError);
  expect((error as TipJarError).code).toBe(code);
  if (message) expect((error as TipJarError).message).toBe(message);
}

describe("getBalance", () => {
  it("reads balanceOf(account) on the jar", async () => {
    const { publicClient, readContract } = fakeClients();
    expect(await getBalance(publicClient, { jar: JAR, account: BOB })).toBe(97_500_000n);
    expect(readContract).toHaveBeenCalledWith({ address: JAR, abi: tipJarAbi, functionName: "balanceOf", args: [BOB] });
  });
});

describe("getJarInfo", () => {
  it("reads the jar settings and the token metadata", async () => {
    const { publicClient } = fakeClients();
    expect(await getJarInfo(publicClient, { jar: JAR })).toEqual({
      token: TOKEN,
      decimals: 6,
      symbol: "mUSDC",
      feeBps: 250,
      maxFeeBps: 1_000,
      paused: false,
      owner: ALICE,
    });
  });
});

describe("deposit", () => {
  it("approves the exact amount first when the allowance is too low, then deposits", async () => {
    const fakes = fakeClients({ allowance: 1n });
    const steps: DepositStep[] = [];

    const result = await deposit({
      publicClient: fakes.publicClient,
      walletClient: fakes.walletClient,
      jar: JAR,
      recipient: BOB,
      amount: 100_000_000n,
      onStep: (step) => steps.push(step),
    });

    expect(fakes.calls).toEqual([
      "read:token",
      "read:allowance",
      "simulate:approve",
      "write:approve",
      "wait:approve",
      "simulate:deposit",
      "write:deposit",
      "wait:tx",
    ]);
    expect(fakes.readContract).toHaveBeenCalledWith({
      address: TOKEN,
      abi: erc20Abi,
      functionName: "allowance",
      args: [ALICE, JAR],
    });
    expect(fakes.simulateContract).toHaveBeenNthCalledWith(1, {
      address: TOKEN,
      abi: erc20Abi,
      functionName: "approve",
      args: [JAR, 100_000_000n],
      account: fakes.walletClient.account,
    });
    expect(fakes.simulateContract).toHaveBeenNthCalledWith(2, {
      address: JAR,
      abi: tipJarAbi,
      functionName: "deposit",
      args: [BOB, 100_000_000n],
      account: fakes.walletClient.account,
    });
    expect(result).toMatchObject({ approveHash: APPROVE_HASH, depositHash: TX_HASH, net: 97_500_000n });
    expect(result.receipt.status).toBe("success");
    expect(steps).toEqual([
      { step: "approve", amount: 100_000_000n },
      { step: "approve-pending", hash: APPROVE_HASH },
      { step: "deposit", amount: 100_000_000n },
      { step: "deposit-pending", hash: TX_HASH },
      { step: "confirmed", hash: TX_HASH },
    ]);
  });

  it("skips the approval when the allowance already covers the amount", async () => {
    const fakes = fakeClients({ allowance: 100_000_000n });
    const result = await deposit({
      publicClient: fakes.publicClient,
      walletClient: fakes.walletClient,
      jar: JAR,
      recipient: BOB,
      amount: 100_000_000n,
    });
    expect(fakes.calls).toEqual(["read:token", "read:allowance", "simulate:deposit", "write:deposit", "wait:tx"]);
    expect(result.approveHash).toBeUndefined();
  });

  it("uses an explicit account instead of the wallet client's account", async () => {
    const fakes = fakeClients({ allowance: 10n ** 30n, account: undefined });
    await deposit({
      publicClient: fakes.publicClient,
      walletClient: fakes.walletClient,
      jar: JAR,
      recipient: BOB,
      amount: 5n,
      account: BOB,
    });
    expect(fakes.readContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: "allowance", args: [BOB, JAR] }));
    expect(fakes.simulateContract).toHaveBeenCalledWith(expect.objectContaining({ account: BOB }));
  });

  it("rejects a zero amount before touching the network", async () => {
    const fakes = fakeClients();
    await expectTipJarError(
      deposit({ ...fakes, jar: JAR, recipient: BOB, amount: 0n }),
      "ZeroAmount",
      "The amount must be greater than zero.",
    );
    expect(fakes.calls).toEqual([]);
  });

  it("rejects an invalid or zero recipient before touching the network", async () => {
    const fakes = fakeClients();
    await expectTipJarError(
      deposit({ ...fakes, jar: JAR, recipient: "0x1234" as Address, amount: 1n }),
      "ZeroAddress",
      "An address is missing or is the zero address.",
    );
    await expectTipJarError(
      deposit({ ...fakes, jar: JAR, recipient: "0x0000000000000000000000000000000000000000", amount: 1n }),
      "ZeroAddress",
    );
    expect(fakes.calls).toEqual([]);
  });

  it("asks for a wallet when no account is available", async () => {
    const fakes = fakeClients({ account: undefined });
    await expectTipJarError(
      deposit({ ...fakes, jar: JAR, recipient: BOB, amount: 1n }),
      "NoAccount",
      "Connect a wallet first.",
    );
    expect(fakes.calls).toEqual([]);
  });

  it("turns a simulated revert into a readable TipJarError before the wallet opens", async () => {
    const fakes = fakeClients({
      allowance: 10n ** 30n,
      revertOn: { functionName: "deposit", errorName: "EnforcedPause" },
    });
    await expectTipJarError(
      deposit({ ...fakes, jar: JAR, recipient: BOB, amount: 1n }),
      "EnforcedPause",
      "Deposits are paused by the owner right now. Withdrawals still work.",
    );
    expect(fakes.writeContract).not.toHaveBeenCalled();
  });

  it("fails with code Reverted when the mined transaction reverted", async () => {
    const fakes = fakeClients({ allowance: 10n ** 30n, receiptStatus: "reverted" });
    await expectTipJarError(
      deposit({ ...fakes, jar: JAR, recipient: BOB, amount: 1n }),
      "Reverted",
      `The transaction ${TX_HASH} was mined but reverted.`,
    );
  });
});

describe("withdraw", () => {
  it("withdraws to the caller by default", async () => {
    const fakes = fakeClients();
    const result = await withdraw({ ...fakes, jar: JAR, amount: 40_000_000n });
    expect(fakes.calls).toEqual(["simulate:withdraw", "write:withdraw", "wait:tx"]);
    expect(fakes.simulateContract).toHaveBeenCalledWith({
      address: JAR,
      abi: tipJarAbi,
      functionName: "withdraw",
      args: [40_000_000n, ALICE],
      account: fakes.walletClient.account,
    });
    expect(result.hash).toBe(TX_HASH);
  });

  it("can send to another address", async () => {
    const fakes = fakeClients();
    await withdraw({ ...fakes, jar: JAR, amount: 1n, to: BOB });
    expect(fakes.simulateContract).toHaveBeenCalledWith(expect.objectContaining({ args: [1n, BOB] }));
  });

  it("formats InsufficientBalance with the token decimals and symbol", async () => {
    const fakes = fakeClients({
      revertOn: { functionName: "withdraw", errorName: "InsufficientBalance", args: [97_500_000n, 100_000_000n] },
    });
    await expectTipJarError(
      withdraw({ ...fakes, jar: JAR, amount: 100_000_000n, display: { decimals: 6, symbol: "USDC" } }),
      "InsufficientBalance",
      "You can withdraw up to 97.5 USDC, but you asked for 100 USDC.",
    );
  });

  it("rejects a zero amount and an invalid destination before touching the network", async () => {
    const fakes = fakeClients();
    await expectTipJarError(withdraw({ ...fakes, jar: JAR, amount: 0n }), "ZeroAmount");
    await expectTipJarError(withdraw({ ...fakes, jar: JAR, amount: 1n, to: "nope" as Address }), "ZeroAddress");
    expect(fakes.calls).toEqual([]);
  });
});
