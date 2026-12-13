/**
 * Decimal money: sums are exact, parsing is strict, and the one float
 * boundary rounds half-up at six decimals.
 */

import { describe, expect, it } from "vitest";

import { MoneyFormatError, ZERO, add, compare, formatUsd, fromEstimatorUsd, isUsdString, parseUsd, sub } from "./money.js";

describe("money arithmetic is exact", () => {
  it("0.1 + 0.2 equals exactly 0.3", () => {
    const sum = add(parseUsd("0.1"), parseUsd("0.2"));
    expect(sum).toBe(parseUsd("0.3"));
    expect(formatUsd(sum)).toBe("0.30");
  });

  it("1000 additions of 0.001 equal exactly 1.000", () => {
    let total = ZERO;
    for (let i = 0; i < 1000; i++) total = add(total, parseUsd("0.001"));
    expect(total).toBe(parseUsd("1.000"));
    expect(formatUsd(total)).toBe("1.00");
  });

  it("subtracting what was added returns to exactly zero", () => {
    let total = ZERO;
    for (let i = 0; i < 37; i++) total = add(total, parseUsd("0.013"));
    for (let i = 0; i < 37; i++) total = sub(total, parseUsd("0.013"));
    expect(total).toBe(ZERO);
  });

  it("compares amounts", () => {
    expect(compare(parseUsd("1.00"), parseUsd("1"))).toBe(0);
    expect(compare(parseUsd("0.999999"), parseUsd("1"))).toBe(-1);
    expect(compare(parseUsd("1.000001"), parseUsd("1"))).toBe(1);
  });
});

describe("parseUsd and formatUsd", () => {
  it.each([
    ["0", 0n, "0.00"],
    ["1", 1_000_000n, "1.00"],
    ["0.10", 100_000n, "0.10"],
    ["12.5", 12_500_000n, "12.50"],
    ["0.000001", 1n, "0.000001"],
    ["0.0015", 1_500n, "0.0015"],
    ["123456789.123456", 123_456_789_123_456n, "123456789.123456"],
  ])("parses %s to %s micro-dollars and formats it as %s", (input, micros, formatted) => {
    expect(parseUsd(input)).toBe(micros);
    expect(formatUsd(micros)).toBe(formatted);
    expect(parseUsd(formatUsd(micros))).toBe(micros);
  });

  it("formats a negative amount with a leading minus", () => {
    expect(formatUsd(sub(parseUsd("1"), parseUsd("1.25")))).toBe("-0.25");
  });

  it.each(["-1", "-0.10", "1e-3", "1E2", "0.0000001", "1.", ".5", " 1", "1 ", "", "1,00", "0x10", "NaN", "Infinity", "+1"])(
    "refuses %j",
    (input) => {
      expect(isUsdString(input)).toBe(false);
      expect(() => parseUsd(input)).toThrow(MoneyFormatError);
    },
  );

  it("names the reason for a negative amount and for too many decimals", () => {
    expect(() => parseUsd("-1")).toThrow(/negative/);
    expect(() => parseUsd("0.1234567")).toThrow(/at most 6 decimal places/);
  });

  it("refuses a non-string", () => {
    expect(() => parseUsd(1 as unknown as string)).toThrow(MoneyFormatError);
  });
});

describe("fromEstimatorUsd (the float boundary)", () => {
  it("reads a number through its shortest decimal form", () => {
    expect(fromEstimatorUsd(0.04)).toBe(40_000n);
    expect(fromEstimatorUsd(0.1 + 0.2)).toBe(300_000n);
    expect(fromEstimatorUsd(0)).toBe(0n);
    expect(fromEstimatorUsd(2)).toBe(2_000_000n);
    expect(fromEstimatorUsd(1.5e3)).toBe(1_500_000_000n);
  });

  it("rounds half-up at the sixth decimal", () => {
    expect(fromEstimatorUsd(0.0000005)).toBe(1n);
    expect(fromEstimatorUsd(0.00000049)).toBe(0n);
    expect(fromEstimatorUsd(0.0000015)).toBe(2n);
    expect(fromEstimatorUsd(1.2345674)).toBe(1_234_567n);
    expect(fromEstimatorUsd(1.2345675)).toBe(1_234_568n);
    expect(fromEstimatorUsd(1e-7)).toBe(0n);
    expect(fromEstimatorUsd(5e-7)).toBe(1n);
  });

  it("handles large numbers in exponent form", () => {
    expect(fromEstimatorUsd(1e21)).toBe(10n ** 27n);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.01])("refuses %s", (value) => {
    expect(() => fromEstimatorUsd(value)).toThrow(MoneyFormatError);
  });
});
