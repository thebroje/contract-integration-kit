import {
  type Account,
  type Address,
  erc20Abi,
  type Hash,
  isAddress,
  type PublicClient,
  type TransactionReceipt,
  type WalletClient,
  zeroAddress,
} from "viem";

import { tipJarAbi } from "./abi.js";
import { describeCustomError, type ErrorContext, TipJarError, toTipJarError } from "./errors.js";

/** The parts of a viem PublicClient the SDK uses. Any viem public client fits. */
export type TipJarPublicClient = Pick<PublicClient, "readContract" | "simulateContract" | "waitForTransactionReceipt">;

/** The parts of a viem WalletClient the SDK uses. Any viem wallet client fits (wagmi's too). */
export type TipJarWalletClient = Pick<WalletClient, "account" | "writeContract">;

export interface JarInfo {
  token: Address;
  decimals: number;
  symbol: string;
  feeBps: number;
  maxFeeBps: number;
  paused: boolean;
  owner: Address;
}

/** Progress events for a UI: show "approve in your wallet", "pending", "confirmed". */
export type DepositStep =
  | { step: "approve"; amount: bigint }
  | { step: "approve-pending"; hash: Hash }
  | { step: "deposit"; amount: bigint }
  | { step: "deposit-pending"; hash: Hash }
  | { step: "confirmed"; hash: Hash };

export interface DepositParams {
  publicClient: TipJarPublicClient;
  walletClient: TipJarWalletClient;
  jar: Address;
  recipient: Address;
  /** Token base units (use parseTokenAmount for user input). */
  amount: bigint;
  /** Defaults to walletClient.account. */
  account?: Account | Address;
  /** Token decimals and symbol, used to print amounts in error messages. */
  display?: ErrorContext;
  onStep?: (step: DepositStep) => void;
}

export interface DepositResult {
  /** Set only when an approval was needed. */
  approveHash?: Hash;
  depositHash: Hash;
  /** Amount credited to the recipient after the fee (from the simulation). */
  net: bigint;
  receipt: TransactionReceipt;
}

export interface WithdrawParams {
  publicClient: TipJarPublicClient;
  walletClient: TipJarWalletClient;
  jar: Address;
  amount: bigint;
  /** Defaults to the caller's own address. */
  to?: Address;
  account?: Account | Address;
  display?: ErrorContext;
}

export interface WithdrawResult {
  hash: Hash;
  receipt: TransactionReceipt;
}

const addressOf = (account: Account | Address): Address => (typeof account === "string" ? account : account.address);

function requireAccount(account: Account | Address | null | undefined): Account | Address {
  if (!account) throw new TipJarError({ code: "NoAccount", message: "Connect a wallet first." });
  return account;
}

function requireAmount(amount: bigint): void {
  if (amount <= 0n) throw new TipJarError(describeCustomError("ZeroAmount"));
}

function requireAddress(address: string): void {
  if (!isAddress(address) || address.toLowerCase() === zeroAddress) {
    throw new TipJarError(describeCustomError("ZeroAddress"));
  }
}

async function waitForSuccess(client: TipJarPublicClient, hash: Hash): Promise<TransactionReceipt> {
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new TipJarError({ code: "Reverted", message: `The transaction ${hash} was mined but reverted.` });
  }
  return receipt;
}

/** Withdrawable balance of `account` in the jar, in token base units. */
export async function getBalance(client: TipJarPublicClient, params: { jar: Address; account: Address }): Promise<bigint> {
  return client.readContract({ address: params.jar, abi: tipJarAbi, functionName: "balanceOf", args: [params.account] });
}

/** Jar settings plus the token's decimals and symbol, for display. */
export async function getJarInfo(client: TipJarPublicClient, params: { jar: Address }): Promise<JarInfo> {
  const read = <F extends "token" | "feeBps" | "MAX_FEE_BPS" | "paused" | "owner">(functionName: F) =>
    client.readContract({ address: params.jar, abi: tipJarAbi, functionName });
  const token = await read("token");
  const [decimals, symbol, feeBps, maxFeeBps, paused, owner] = await Promise.all([
    client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
    client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }),
    read("feeBps"),
    read("MAX_FEE_BPS"),
    read("paused"),
    read("owner"),
  ]);
  return {
    token,
    decimals: Number(decimals),
    symbol,
    feeBps: Number(feeBps),
    maxFeeBps: Number(maxFeeBps),
    paused: Boolean(paused),
    owner: owner as Address,
  };
}

/**
 * Deposits `amount` for `recipient`. Checks the allowance first and, if it is too low, asks the wallet to
 * approve exactly `amount` (never an unlimited allowance). Every transaction is simulated before the wallet
 * opens, so reverts surface as a TipJarError with a readable message instead of a failed transaction.
 */
export async function deposit(params: DepositParams): Promise<DepositResult> {
  const { publicClient, walletClient, jar, recipient, amount, display = {}, onStep } = params;
  requireAmount(amount);
  requireAddress(recipient);
  const account = requireAccount(params.account ?? walletClient.account);

  try {
    const token = await publicClient.readContract({ address: jar, abi: tipJarAbi, functionName: "token" });
    const allowance = await publicClient.readContract({
      address: token,
      abi: erc20Abi,
      functionName: "allowance",
      args: [addressOf(account), jar],
    });

    let approveHash: Hash | undefined;
    if (allowance < amount) {
      onStep?.({ step: "approve", amount });
      const { request } = await publicClient.simulateContract({
        address: token,
        abi: erc20Abi,
        functionName: "approve",
        args: [jar, amount],
        account,
      });
      approveHash = await walletClient.writeContract(request);
      onStep?.({ step: "approve-pending", hash: approveHash });
      await waitForSuccess(publicClient, approveHash);
    }

    onStep?.({ step: "deposit", amount });
    const { request, result: net } = await publicClient.simulateContract({
      address: jar,
      abi: tipJarAbi,
      functionName: "deposit",
      args: [recipient, amount],
      account,
    });
    const depositHash = await walletClient.writeContract(request);
    onStep?.({ step: "deposit-pending", hash: depositHash });
    const receipt = await waitForSuccess(publicClient, depositHash);
    onStep?.({ step: "confirmed", hash: depositHash });

    return { ...(approveHash ? { approveHash } : {}), depositHash, net, receipt };
  } catch (error) {
    throw toTipJarError(error, display);
  }
}

/** Withdraws `amount` of the caller's jar balance to `to` (default: the caller). Simulated first. */
export async function withdraw(params: WithdrawParams): Promise<WithdrawResult> {
  const { publicClient, walletClient, jar, amount, display = {} } = params;
  requireAmount(amount);
  if (params.to !== undefined) requireAddress(params.to);
  const account = requireAccount(params.account ?? walletClient.account);
  const to = params.to ?? addressOf(account);

  try {
    const { request } = await publicClient.simulateContract({
      address: jar,
      abi: tipJarAbi,
      functionName: "withdraw",
      args: [amount, to],
      account,
    });
    const hash = await walletClient.writeContract(request);
    const receipt = await waitForSuccess(publicClient, hash);
    return { hash, receipt };
  } catch (error) {
    throw toTipJarError(error, display);
  }
}
