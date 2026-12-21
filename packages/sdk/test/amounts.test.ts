import { describe, expect, it } from "vitest";

import {
  AmountError,
  BPS_DENOMINATOR,
  formatBps,
  formatTokenAmount,
  MAX_FEE_BPS,
  parseTokenAmount,
  quoteDeposit,
} from "../src/index.js";

function expectAmountError(fn: () => unknown, code: AmountError["code"], message: string) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AmountError);
    expect((error as AmountError).code).toBe(code);
    expect((error as AmountError).message).toBe(message);
    return;
  }
  throw new Error("expected an AmountError");
}

describe("parseTokenAmount", () => {
  it("parses whole and decimal amounts into base units", () => {
    expect(parseTokenAmount("1", 6)).toBe(1_000_000n);
    expect(parseTokenAmount("12.5", 6)).toBe(12_500_000n);
    expect(parseTokenAmount("0.000001", 6)).toBe(1n);
    expect(parseTokenAmount(".5", 6)).toBe(500_000n);
    expect(parseTokenAmount("7.", 6)).toBe(7_000_000n);
    expect(parseTokenAmount("0", 6)).toBe(0n);
    expect(parseTokenAmount("1.5", 18)).toBe(1_500_000_000_000_000_000n);
    expect(parseTokenAmount("42", 0)).toBe(42n);
  });

  it("ignores surrounding whitespace", () => {
    expect(parseTokenAmount("  2.25 ", 6)).toBe(2_250_000n);
  });

  it("rejects an empty input", () => {
    expectAmountError(() => parseTokenAmount("   ", 6), "EMPTY", "Enter an amount.");
  });

  it("rejects negative amounts", () => {
    expectAmountError(() => parseTokenAmount("-1", 6), "NEGATIVE", "The amount cannot be negative.");
  });

  it("rejects more decimals than the token supports", () => {
    expectAmountError(() => parseTokenAmount("1.0000001", 6), "TOO_MANY_DECIMALS", "Use at most 6 decimal places.");
    expectAmountError(() => parseTokenAmount("1.5", 0), "TOO_MANY_DECIMALS", "This token has no decimal places.");
  });

  it("rejects anything that is not a plain decimal number", () => {
    for (const input of ["abc", "1,5", "1.2.3", "1e6", "0x10", "+1", "1 000", "∞", "."]) {
      expectAmountError(
        () => parseTokenAmount(input, 6),
        "INVALID_FORMAT",
        "Enter a number like 12.5 (digits and one dot, no commas).",
      );
    }
  });

  it("rejects invalid decimals", () => {
    expect(() => parseTokenAmount("1", -1)).toThrow(RangeError);
    expect(() => parseTokenAmount("1", 1.5)).toThrow(RangeError);
    expect(() => parseTokenAmount("1", 78)).toThrow(RangeError);
  });
});

describe("formatTokenAmount", () => {
  it("formats base units with grouping and trims trailing zeros", () => {
    expect(formatTokenAmount(1_234_500_000n, 6)).toBe("1,234.5");
    expect(formatTokenAmount(1_000_000n, 6)).toBe("1");
    expect(formatTokenAmount(1n, 6)).toBe("0.000001");
    expect(formatTokenAmount(0n, 6)).toBe("0");
    expect(formatTokenAmount(1_234_567_891_000_000n, 6)).toBe("1,234,567,891");
    expect(formatTokenAmount(42n, 0)).toBe("42");
  });

  it("appends the symbol", () => {
    expect(formatTokenAmount(97_500_000n, 6, { symbol: "USDC" })).toBe("97.5 USDC");
  });

  it("truncates (never rounds up) to maxFractionDigits", () => {
    expect(formatTokenAmount(1_239_999n, 6, { maxFractionDigits: 2 })).toBe("1.23");
    expect(formatTokenAmount(999n, 6, { maxFractionDigits: 2 })).toBe("0");
    expect(formatTokenAmount(1_500_000n, 6, { maxFractionDigits: 0 })).toBe("1");
  });

  it("can turn grouping off", () => {
    expect(formatTokenAmount(1_234_500_000n, 6, { grouping: false })).toBe("1234.5");
  });

  it("formats negative values", () => {
    expect(formatTokenAmount(-2_500_000n, 6)).toBe("-2.5");
  });

  it("round-trips with parseTokenAmount", () => {
    for (const value of [0n, 1n, 10n, 999_999n, 1_000_001n, 123_456_789_012n]) {
      expect(parseTokenAmount(formatTokenAmount(value, 6, { grouping: false }), 6)).toBe(value);
    }
  });
});

describe("quoteDeposit", () => {
  it("mirrors the contract fee math", () => {
    expect(quoteDeposit(100_000_000n, 250)).toEqual({ fee: 2_500_000n, net: 97_500_000n });
    expect(quoteDeposit(50_000_000n, MAX_FEE_BPS)).toEqual({ fee: 5_000_000n, net: 45_000_000n });
    expect(quoteDeposit(50_000_000n, 0)).toEqual({ fee: 0n, net: 50_000_000n });
  });

  it("rounds the fee down like the contract", () => {
    expect(quoteDeposit(1n, 250)).toEqual({ fee: 0n, net: 1n });
    expect(quoteDeposit(39n, 250)).toEqual({ fee: 0n, net: 39n });
    expect(quoteDeposit(40n, 250)).toEqual({ fee: 1n, net: 39n });
  });

  it("keeps fee + net equal to the amount for huge amounts", () => {
    const amount = 2n ** 200n + 12_345n;
    const { fee, net } = quoteDeposit(amount, 999);
    expect(fee + net).toBe(amount);
    expect(fee).toBe((amount * 999n) / BigInt(BPS_DENOMINATOR));
  });

  it("rejects fees outside 0..10,000 bps, fractional fees and negative amounts", () => {
    expect(() => quoteDeposit(1n, -1)).toThrow(RangeError);
    expect(() => quoteDeposit(1n, BPS_DENOMINATOR + 1)).toThrow(RangeError);
    expect(() => quoteDeposit(1n, 2.5)).toThrow(RangeError);
    expect(() => quoteDeposit(-1n, 250)).toThrow(RangeError);
  });
});

describe("formatBps", () => {
  it("prints basis points as a percentage", () => {
    expect(formatBps(250)).toBe("2.5%");
    expect(formatBps(1_000)).toBe("10%");
    expect(formatBps(1)).toBe("0.01%");
    expect(formatBps(0)).toBe("0%");
    expect(formatBps(1_001n)).toBe("10.01%");
  });
});
