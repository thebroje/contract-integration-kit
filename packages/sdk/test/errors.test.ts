import {
  type Abi,
  BaseError,
  ChainMismatchError,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  encodeErrorResult,
  getAddress,
  type Hex,
  InsufficientFundsError,
  UserRejectedRequestError,
} from "viem";
import { describe, expect, it } from "vitest";

import { decodeTipJarError, erc20ErrorsAbi, TipJarError, tipJarAbi, toTipJarError } from "../src/index.js";

// Decoded addresses come back checksummed.
const OWNER = getAddress("0x00000000000000000000000000000000000000a1");
const TOKEN = getAddress("0x00000000000000000000000000000000000000b2");
const JAR = getAddress("0x00000000000000000000000000000000000000c3");
const usdc = { decimals: 6, symbol: "USDC" };

/** The error viem throws from simulateContract / writeContract / readContract when a call reverts. */
function revertError(data: Hex, abi: Abi = tipJarAbi, functionName = "withdraw") {
  return new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi, data, functionName }), {
    abi,
    functionName,
    args: [],
  });
}

const tipJarData = (errorName: string, args: readonly unknown[] = []) =>
  encodeErrorResult({ abi: tipJarAbi as Abi, errorName, args } as never);
const erc20Data = (errorName: string, args: readonly unknown[] = []) =>
  encodeErrorResult({ abi: erc20ErrorsAbi as Abi, errorName, args } as never);

describe("decodeTipJarError: TipJar custom errors", () => {
  const cases: Array<[string, readonly unknown[], string]> = [
    ["ZeroAddress", [], "An address is missing or is the zero address."],
    ["ZeroAmount", [], "The amount must be greater than zero."],
    ["FeeTooHigh", [1_001n, 1_000n], "The fee of 10.01% is above the 10% cap."],
    ["InsufficientBalance", [97_500_000n, 100_000_000n], "You can withdraw up to 97.5 USDC, but you asked for 100 USDC."],
    [
      "TransferAmountMismatch",
      [100_000_000n, 99_000_000n],
      "The token delivered 99 USDC instead of 100 USDC. Fee-on-transfer and rebasing tokens are not supported.",
    ],
    ["OwnershipRenounceDisabled", [], "Ownership of this TipJar cannot be renounced."],
    ["OwnableUnauthorizedAccount", [OWNER], `Only the owner can do this. The connected account ${OWNER} is not the owner.`],
    ["OwnableInvalidOwner", ["0x0000000000000000000000000000000000000000"], "The owner cannot be the zero address."],
    ["EnforcedPause", [], "Deposits are paused by the owner right now. Withdrawals still work."],
    ["ExpectedPause", [], "The TipJar is not paused."],
    ["ReentrancyGuardReentrantCall", [], "Blocked a re-entrant call: the token tried to call back into the TipJar."],
    ["SafeERC20FailedOperation", [TOKEN], `The token transfer failed (token ${TOKEN}).`],
  ];

  it.each(cases)("%s", (errorName, args, message) => {
    const decoded = decodeTipJarError(revertError(tipJarData(errorName, args)), usdc);
    expect(decoded).toEqual({ code: errorName, message, errorName, args });
  });

  it("covers every custom error in the TipJar ABI", () => {
    const abiErrors = tipJarAbi.filter((item) => item.type === "error").map((item) => item.name);
    expect(new Set(cases.map(([name]) => name))).toEqual(new Set(abiErrors));
  });

  it("prints base units when the token decimals are unknown", () => {
    const decoded = decodeTipJarError(revertError(tipJarData("InsufficientBalance", [5n, 7n])));
    expect(decoded.message).toBe("You can withdraw up to 5 base units, but you asked for 7 base units.");
  });
});

describe("decodeTipJarError: token errors bubbling through the TipJar", () => {
  it("decodes ERC20InsufficientAllowance even though the TipJar ABI does not contain it", () => {
    const data = erc20Data("ERC20InsufficientAllowance", [JAR, 0n, 5_000_000n]);
    const decoded = decodeTipJarError(revertError(data, tipJarAbi, "deposit"), usdc);
    expect(decoded).toEqual({
      code: "ERC20InsufficientAllowance",
      errorName: "ERC20InsufficientAllowance",
      args: [JAR, 0n, 5_000_000n],
      message: "Approve the TipJar to spend 5 USDC first (current allowance 0 USDC).",
    });
  });

  it("decodes ERC20InsufficientBalance", () => {
    const data = erc20Data("ERC20InsufficientBalance", [OWNER, 1_000_000n, 2_500_000n]);
    expect(decodeTipJarError(revertError(data, tipJarAbi, "deposit"), usdc).message).toBe(
      "Your wallet holds 1 USDC, but this needs 2.5 USDC.",
    );
  });

  it.each(["ERC20InvalidSender", "ERC20InvalidReceiver", "ERC20InvalidApprover", "ERC20InvalidSpender"])(
    "%s",
    (errorName) => {
      const decoded = decodeTipJarError(revertError(erc20Data(errorName, [OWNER])), usdc);
      expect(decoded.code).toBe(errorName);
      expect(decoded.message).toBe(`The token rejected the address ${OWNER}.`);
    },
  );
});

describe("decodeTipJarError: other inputs", () => {
  it("decodes raw revert data given as a hex string", () => {
    expect(decodeTipJarError(tipJarData("ZeroAmount")).code).toBe("ZeroAmount");
  });

  it("finds revert data nested in a generic RPC error", () => {
    const rpcError = new BaseError("execution reverted", {
      cause: Object.assign(new Error("inner"), { data: tipJarData("EnforcedPause") }),
    });
    expect(decodeTipJarError(rpcError).code).toBe("EnforcedPause");
  });

  it("reports a plain revert reason string", () => {
    const data = encodeErrorResult({
      abi: [{ type: "error", name: "Error", inputs: [{ name: "message", type: "string" }] }],
      errorName: "Error",
      args: ["ERC20: transfer amount exceeds balance"],
    });
    expect(decodeTipJarError(revertError(data))).toEqual({
      code: "Reverted",
      message: "The transaction reverted: ERC20: transfer amount exceeds balance",
    });
  });

  it("reports a revert without data", () => {
    expect(decodeTipJarError(revertError("0x"))).toEqual({
      code: "Reverted",
      message: "The transaction reverted without a reason.",
    });
  });

  it("reports an unknown custom error by its selector", () => {
    expect(decodeTipJarError(revertError("0xdeadbeef"))).toEqual({
      code: "Reverted",
      message: "The transaction reverted with an unknown error (selector 0xdeadbeef).",
    });
  });

  it("recognises a rejection in the wallet", () => {
    const error = new ContractFunctionExecutionError(new UserRejectedRequestError(new Error("User denied")), {
      abi: tipJarAbi,
      functionName: "deposit",
      args: [],
    });
    expect(decodeTipJarError(error)).toEqual({
      code: "UserRejected",
      message: "You rejected the request in your wallet.",
    });
  });

  it("recognises an EIP-1193 rejection object (code 4001)", () => {
    expect(decodeTipJarError({ code: 4001, message: "User rejected the request." }).code).toBe("UserRejected");
  });

  it("recognises missing gas funds", () => {
    expect(decodeTipJarError(new InsufficientFundsError())).toEqual({
      code: "InsufficientFunds",
      message: "Not enough native balance to pay for gas.",
    });
  });

  it("recognises a wallet on the wrong network", () => {
    const error = new ChainMismatchError({ chain: { id: 998, name: "HyperEVM Testnet" } as never, currentChainId: 1 });
    expect(decodeTipJarError(error)).toEqual({
      code: "ChainMismatch",
      message: "Your wallet is on a different network. Switch networks and try again.",
    });
  });

  it("falls back to the short message of unknown viem errors", () => {
    expect(decodeTipJarError(new BaseError("RPC unreachable"))).toEqual({ code: "Unknown", message: "RPC unreachable" });
  });

  it("handles plain errors and non-error values", () => {
    const fallback = { code: "Unknown", message: "Something went wrong. Please try again." };
    expect(decodeTipJarError(new Error("boom"))).toEqual({ code: "Unknown", message: "boom" });
    expect(decodeTipJarError(undefined)).toEqual(fallback);
    expect(decodeTipJarError(null)).toEqual(fallback);
    expect(decodeTipJarError("not hex")).toEqual(fallback);
  });
});

describe("toTipJarError", () => {
  it("wraps any error in a TipJarError carrying the decoded details and the cause", () => {
    const cause = revertError(tipJarData("ZeroAmount"));
    const error = toTipJarError(cause);
    expect(error).toBeInstanceOf(TipJarError);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("TipJarError");
    expect(error.code).toBe("ZeroAmount");
    expect(error.message).toBe("The amount must be greater than zero.");
    expect(error.details.errorName).toBe("ZeroAmount");
    expect(error.cause).toBe(cause);
  });

  it("returns an existing TipJarError unchanged", () => {
    const error = new TipJarError({ code: "NoAccount", message: "Connect a wallet first." });
    expect(toTipJarError(error)).toBe(error);
  });
});
