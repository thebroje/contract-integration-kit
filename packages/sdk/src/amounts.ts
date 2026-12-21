/** 10,000 basis points = 100%. Mirrors TipJar.BPS_DENOMINATOR. */
export const BPS_DENOMINATOR = 10_000;

/** Hard fee cap of the contract (10%). Mirrors TipJar.MAX_FEE_BPS. */
export const MAX_FEE_BPS = 1_000;

/** 10^77 is the largest power of ten below 2^256, so more decimals cannot be represented on-chain. */
const MAX_DECIMALS = 77;

export type AmountErrorCode = "EMPTY" | "INVALID_FORMAT" | "NEGATIVE" | "TOO_MANY_DECIMALS";

/** Thrown by parseTokenAmount with a message that can be shown next to the input field. */
export class AmountError extends Error {
  readonly code: AmountErrorCode;
  constructor(code: AmountErrorCode, message: string) {
    super(message);
    this.name = "AmountError";
    this.code = code;
  }
}

function assertDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) {
    throw new RangeError(`decimals must be an integer from 0 to ${MAX_DECIMALS}, got ${decimals}`);
  }
}

const DECIMAL_NUMBER = /^(\d*)(?:\.(\d*))?$/;

/**
 * Parses what a user typed ("12.5") into token base units (12_500_000n for 6 decimals).
 * Accepts ASCII digits and at most one dot. Commas, exponents, signs and spaces inside the number
 * are rejected instead of guessed, because "1,050" means different things in different locales.
 */
export function parseTokenAmount(input: string, decimals: number): bigint {
  assertDecimals(decimals);
  const text = input.trim();
  if (text === "") throw new AmountError("EMPTY", "Enter an amount.");

  const unsigned = text.startsWith("-") ? text.slice(1) : text;
  const match = DECIMAL_NUMBER.exec(unsigned);
  const whole = match?.[1] ?? "";
  const fraction = match?.[2] ?? "";
  if (!match || (whole === "" && fraction === "")) {
    throw new AmountError("INVALID_FORMAT", "Enter a number like 12.5 (digits and one dot, no commas).");
  }
  if (unsigned !== text) throw new AmountError("NEGATIVE", "The amount cannot be negative.");
  if (fraction.length > decimals) {
    throw new AmountError(
      "TOO_MANY_DECIMALS",
      decimals === 0 ? "This token has no decimal places." : `Use at most ${decimals} decimal places.`,
    );
  }

  const scale = 10n ** BigInt(decimals);
  return BigInt(whole || "0") * scale + BigInt(fraction.padEnd(decimals, "0") || "0");
}

export interface FormatOptions {
  /** Appended after a space, e.g. "USDC". */
  symbol?: string;
  /** Cut the fraction to this many digits. Truncates, never rounds up. */
  maxFractionDigits?: number;
  /** Thousands separators ("1,234.5"). Default true. */
  grouping?: boolean;
}

/** Formats token base units for display: 1_234_500_000n with 6 decimals -> "1,234.5". */
export function formatTokenAmount(value: bigint, decimals: number, options: FormatOptions = {}): string {
  assertDecimals(decimals);
  const { symbol, maxFractionDigits, grouping = true } = options;
  if (maxFractionDigits !== undefined && (!Number.isInteger(maxFractionDigits) || maxFractionDigits < 0)) {
    throw new RangeError(`maxFractionDigits must be a non-negative integer, got ${maxFractionDigits}`);
  }

  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const scale = 10n ** BigInt(decimals);

  let whole = (absolute / scale).toString();
  if (grouping) whole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

  let fraction = decimals > 0 ? (absolute % scale).toString().padStart(decimals, "0") : "";
  if (maxFractionDigits !== undefined) fraction = fraction.slice(0, maxFractionDigits);
  fraction = fraction.replace(/0+$/, "");

  let text = fraction ? `${whole}.${fraction}` : whole;
  if (negative && /[1-9]/.test(text)) text = `-${text}`;
  return symbol ? `${text} ${symbol}` : text;
}

/**
 * Same split as TipJar.quoteDeposit: fee = amount * feeBps / 10,000 rounded down, net = amount - fee.
 * Useful to show "the recipient gets X" before sending a transaction.
 */
export function quoteDeposit(amount: bigint, feeBps: number): { fee: bigint; net: bigint } {
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > BPS_DENOMINATOR) {
    throw new RangeError(`feeBps must be an integer from 0 to ${BPS_DENOMINATOR}, got ${feeBps}`);
  }
  if (amount < 0n) throw new RangeError("amount cannot be negative");
  const fee = (amount * BigInt(feeBps)) / BigInt(BPS_DENOMINATOR);
  return { fee, net: amount - fee };
}

/** 250 -> "2.5%", 1000 -> "10%", 1 -> "0.01%". */
export function formatBps(bps: number | bigint): string {
  if (typeof bps === "number" && !Number.isInteger(bps)) throw new RangeError(`bps must be an integer, got ${bps}`);
  const value = BigInt(bps);
  if (value < 0n) throw new RangeError("bps cannot be negative");
  const fraction = (value % 100n).toString().padStart(2, "0").replace(/0+$/, "");
  const whole = (value / 100n).toString();
  return `${fraction ? `${whole}.${fraction}` : whole}%`;
}
