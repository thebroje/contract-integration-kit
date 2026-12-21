import {
  BaseError,
  ChainMismatchError,
  type ContractErrorName,
  ContractFunctionRevertedError,
  decodeErrorResult,
  type Hex,
  InsufficientFundsError,
  zeroAddress,
} from "viem";

import { erc20ErrorsAbi, tipJarAbi } from "./abi.js";
import { formatBps, formatTokenAmount } from "./amounts.js";

export type TipJarCustomErrorName = ContractErrorName<typeof tipJarAbi>;
export type Erc20CustomErrorName = ContractErrorName<typeof erc20ErrorsAbi>;

/** A custom error name from the contract or the token, or one of the client-side codes. */
export type TipJarErrorCode =
  | TipJarCustomErrorName
  | Erc20CustomErrorName
  | "UserRejected"
  | "InsufficientFunds"
  | "ChainMismatch"
  | "NoAccount"
  | "Reverted"
  | "Unknown";

export interface DecodedTipJarError {
  code: TipJarErrorCode;
  /** One sentence the user can act on. */
  message: string;
  /** Set when the revert data matched a custom error. */
  errorName?: string;
  args?: readonly unknown[];
}

/** Token display settings used to print amounts inside messages. Without decimals, base units are shown. */
export interface ErrorContext {
  decimals?: number;
  symbol?: string;
}

/** Thrown by the SDK's write helpers. `message` is ready for the UI; `cause` keeps the original error. */
export class TipJarError extends Error {
  readonly code: TipJarErrorCode;
  readonly details: DecodedTipJarError;
  constructor(details: DecodedTipJarError, options?: { cause?: unknown }) {
    super(details.message, options);
    this.name = "TipJarError";
    this.code = details.code;
    this.details = details;
  }
}

// The TipJar ABI already includes the OpenZeppelin errors it can revert with; token errors (ERC-6093)
// can bubble up through deposit/withdraw, so they are decoded too.
const decodeAbi = [...tipJarAbi, ...erc20ErrorsAbi];

const FALLBACK_MESSAGE = "Something went wrong. Please try again.";

const USER_REJECTED: DecodedTipJarError = { code: "UserRejected", message: "You rejected the request in your wallet." };
const INSUFFICIENT_FUNDS: DecodedTipJarError = {
  code: "InsufficientFunds",
  message: "Not enough native balance to pay for gas.",
};
const CHAIN_MISMATCH: DecodedTipJarError = {
  code: "ChainMismatch",
  message: "Your wallet is on a different network. Switch networks and try again.",
};
const REVERTED_WITHOUT_REASON: DecodedTipJarError = {
  code: "Reverted",
  message: "The transaction reverted without a reason.",
};

type Args = readonly unknown[];
type Describe = (args: Args, amount: (value: unknown) => string) => string;

const MESSAGES: Record<TipJarCustomErrorName | Erc20CustomErrorName, Describe> = {
  ZeroAddress: () => "An address is missing or is the zero address.",
  ZeroAmount: () => "The amount must be greater than zero.",
  FeeTooHigh: ([requested, max]) =>
    `The fee of ${formatBps(requested as bigint)} is above the ${formatBps(max as bigint)} cap.`,
  InsufficientBalance: ([available, requested], amount) =>
    `You can withdraw up to ${amount(available)}, but you asked for ${amount(requested)}.`,
  TransferAmountMismatch: ([expected, received], amount) =>
    `The token delivered ${amount(received)} instead of ${amount(expected)}. Fee-on-transfer and rebasing tokens are not supported.`,
  OwnershipRenounceDisabled: () => "Ownership of this TipJar cannot be renounced.",
  OwnableUnauthorizedAccount: ([account]) =>
    `Only the owner can do this. The connected account ${String(account)} is not the owner.`,
  OwnableInvalidOwner: ([owner]) =>
    String(owner).toLowerCase() === zeroAddress ? "The owner cannot be the zero address." : `${String(owner)} cannot be the owner.`,
  EnforcedPause: () => "Deposits are paused by the owner right now. Withdrawals still work.",
  ExpectedPause: () => "The TipJar is not paused.",
  ReentrancyGuardReentrantCall: () => "Blocked a re-entrant call: the token tried to call back into the TipJar.",
  SafeERC20FailedOperation: ([token]) => `The token transfer failed (token ${String(token)}).`,
  ERC20InsufficientAllowance: ([, allowance, needed], amount) =>
    `Approve the TipJar to spend ${amount(needed)} first (current allowance ${amount(allowance)}).`,
  ERC20InsufficientBalance: ([, balance, needed], amount) =>
    `Your wallet holds ${amount(balance)}, but this needs ${amount(needed)}.`,
  ERC20InvalidSender: ([address]) => `The token rejected the address ${String(address)}.`,
  ERC20InvalidReceiver: ([address]) => `The token rejected the address ${String(address)}.`,
  ERC20InvalidApprover: ([address]) => `The token rejected the address ${String(address)}.`,
  ERC20InvalidSpender: ([address]) => `The token rejected the address ${String(address)}.`,
};

/** Builds the readable form of a known custom error. Also used by the SDK for client-side checks. */
export function describeCustomError(
  errorName: TipJarCustomErrorName | Erc20CustomErrorName,
  args: Args = [],
  context: ErrorContext = {},
): DecodedTipJarError {
  const amount = (value: unknown) =>
    context.decimals === undefined
      ? `${String(value)} base units`
      : formatTokenAmount(value as bigint, context.decimals, { symbol: context.symbol });
  return { code: errorName, message: MESSAGES[errorName](args, amount), errorName, args };
}

function isRevertData(value: unknown): value is Hex {
  return typeof value === "string" && /^0x([0-9a-fA-F]{2})*$/.test(value);
}

function fromRevertData(data: Hex, context: ErrorContext): DecodedTipJarError {
  if (data === "0x") return REVERTED_WITHOUT_REASON;
  try {
    const decoded = decodeErrorResult({ abi: decodeAbi, data });
    // viem also decodes the built-in Error(string) and Panic(uint256), which the ABI types do not list.
    const errorName: string = decoded.errorName;
    const args: Args = decoded.args ?? [];
    if (errorName === "Error") return { code: "Reverted", message: `The transaction reverted: ${String(args[0])}` };
    if (errorName === "Panic") {
      return { code: "Reverted", message: `The transaction reverted with panic code 0x${(args[0] as bigint).toString(16)}.` };
    }
    if (errorName in MESSAGES) return describeCustomError(errorName as keyof typeof MESSAGES, args, context);
  } catch {
    // Unknown selector: fall through.
  }
  return { code: "Reverted", message: `The transaction reverted with an unknown error (selector ${data.slice(0, 10)}).` };
}

/** Follows the `cause` chain of any error-like value (depth-limited). */
function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current !== null && current !== undefined && chain.length < 16 && !chain.includes(current)) {
    chain.push(current);
    current = typeof current === "object" && "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return chain;
}

/** Revert data that a node returned inside a generic RPC error (`data: "0x..."` or `data: { data: "0x..." }`). */
function nestedRevertData(chain: unknown[]): Hex | undefined {
  for (const item of chain) {
    if (typeof item !== "object" || item === null || !("data" in item)) continue;
    const data = (item as { data?: unknown }).data;
    if (isRevertData(data) && data.length >= 10) return data;
    if (typeof data === "object" && data !== null && "data" in data) {
      const inner = (data as { data?: unknown }).data;
      if (isRevertData(inner) && inner.length >= 10) return inner;
    }
  }
  return undefined;
}

/**
 * Turns anything thrown by viem, a wallet or a node into { code, message }.
 * Accepts viem errors, EIP-1193 error objects, plain Errors and raw revert data (hex).
 */
export function decodeTipJarError(error: unknown, context: ErrorContext = {}): DecodedTipJarError {
  if (error instanceof TipJarError) return error.details;
  if (typeof error === "string") {
    return isRevertData(error) && error.length >= 10 ? fromRevertData(error, context) : { code: "Unknown", message: FALLBACK_MESSAGE };
  }

  const chain = causeChain(error);
  if (chain.some((item) => typeof item === "object" && item !== null && (item as { code?: unknown }).code === 4001)) {
    return USER_REJECTED;
  }
  if (chain.some((item) => item instanceof InsufficientFundsError)) return INSUFFICIENT_FUNDS;
  if (chain.some((item) => item instanceof ChainMismatchError)) return CHAIN_MISMATCH;

  const reverted = chain.find((item) => item instanceof ContractFunctionRevertedError);
  if (reverted) {
    if (reverted.raw && reverted.raw !== "0x") return fromRevertData(reverted.raw, context);
    if (reverted.reason && reverted.reason !== "execution reverted") {
      return { code: "Reverted", message: `The transaction reverted: ${reverted.reason}` };
    }
    return REVERTED_WITHOUT_REASON;
  }

  const nested = nestedRevertData(chain);
  if (nested) return fromRevertData(nested, context);

  if (error instanceof BaseError) return { code: "Unknown", message: error.shortMessage || FALLBACK_MESSAGE };
  if (error instanceof Error) return { code: "Unknown", message: error.message || FALLBACK_MESSAGE };
  return { code: "Unknown", message: FALLBACK_MESSAGE };
}

/** Wraps any error in a TipJarError (or returns it unchanged if it already is one). */
export function toTipJarError(error: unknown, context: ErrorContext = {}): TipJarError {
  if (error instanceof TipJarError) return error;
  return new TipJarError(decodeTipJarError(error, context), { cause: error });
}
