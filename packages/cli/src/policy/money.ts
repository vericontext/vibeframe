/**
 * Authoritative money: US dollars as a bigint count of micro-dollars.
 *
 * Every figure the policy and the budget ledger decide on (a spend limit, a
 * reservation, a settled charge) is held here as an integer number of
 * micro-dollars (1 USD = 1_000_000) and serialized as a decimal string, so
 * sums never drift (0.1 + 0.2 is exactly 0.3, a thousand reservations of
 * 0.001 are exactly 1.000). No arithmetic on JavaScript numbers happens on
 * these figures.
 *
 * The one place a float enters is `fromEstimatorUsd`: the existing
 * estimators and the model catalog price in numbers, and their figure is
 * converted here once, at the boundary, and never again.
 */

/** Micro-dollars per dollar: six decimal places. */
export const USD_DECIMALS = 6;
const SCALE = 1_000_000n;

/** An amount of USD in micro-dollars. */
export type Usd = bigint;

export const ZERO: Usd = 0n;

/** A non-negative plain decimal: digits, optionally a point and one to six digits. No sign, no exponent. */
const USD_PATTERN = /^(\d+)(?:\.(\d{1,6}))?$/;

export class MoneyFormatError extends Error {
  constructor(readonly input: unknown, reason: string) {
    super(`Invalid USD amount ${JSON.stringify(input)}: ${reason}`);
    this.name = "MoneyFormatError";
  }
}

/** True for a string `parseUsd` accepts. */
export function isUsdString(value: unknown): value is string {
  return typeof value === "string" && USD_PATTERN.test(value);
}

/**
 * Parse a decimal string such as `"12"`, `"0.10"` or `"0.000001"` into
 * micro-dollars. Strict: negatives, exponent form (`"1e-3"`), more than six
 * decimals, a bare point (`"1."`, `".5"`), whitespace and non-strings are
 * refused with a `MoneyFormatError`.
 */
export function parseUsd(value: string): Usd {
  if (typeof value !== "string") throw new MoneyFormatError(value, "expected a decimal string");
  const match = USD_PATTERN.exec(value);
  if (!match) {
    const reason = value.trim().startsWith("-")
      ? "negative amounts are not allowed"
      : /\.\d{7,}$/.test(value)
        ? `at most ${USD_DECIMALS} decimal places are allowed`
        : "expected a plain decimal such as 1.25";
    throw new MoneyFormatError(value, reason);
  }
  const [, whole, fraction = ""] = match;
  return BigInt(whole) * SCALE + BigInt(fraction.padEnd(USD_DECIMALS, "0"));
}

/**
 * Format micro-dollars as a decimal string with at least two decimal places
 * and no trailing zeros beyond them: `1000000n` is `"1.00"`, `1500n` is
 * `"0.0015"`, `0n` is `"0.00"`. A negative amount (a remaining budget after
 * the limit was lowered) carries a leading `-`. `parseUsd(formatUsd(x))`
 * returns `x` for every non-negative `x`.
 */
export function formatUsd(amount: Usd): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const whole = abs / SCALE;
  let fraction = (abs % SCALE).toString().padStart(USD_DECIMALS, "0");
  while (fraction.length > 2 && fraction.endsWith("0")) fraction = fraction.slice(0, -1);
  return `${negative ? "-" : ""}${whole}.${fraction}`;
}

export function add(a: Usd, b: Usd): Usd {
  return a + b;
}

export function sub(a: Usd, b: Usd): Usd {
  return a - b;
}

/** -1 when `a < b`, 0 when equal, 1 when `a > b`. */
export function compare(a: Usd, b: Usd): -1 | 0 | 1 {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The single float boundary: convert an estimator's or the catalog's USD
 * number into micro-dollars.
 *
 * The number is read through its shortest round-trip decimal form
 * (`String(n)`, so `0.04` is read as 0.04, not as the binary double nearest
 * to it), and that decimal is rounded half-up at the sixth decimal place:
 * `0.0000005` becomes 1 micro-dollar, `0.00000049` becomes 0. The rounding
 * itself is integer arithmetic. NaN, infinities and negative numbers are
 * refused with a `MoneyFormatError`.
 */
export function fromEstimatorUsd(value: number): Usd {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new MoneyFormatError(value, "expected a finite number");
  if (value < 0) throw new MoneyFormatError(value, "negative amounts are not allowed");
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(value));
  if (!match) throw new MoneyFormatError(value, "not a decimal number");
  const [, whole, fraction = "", exponent = "0"] = match;
  const digits = BigInt(whole + fraction);
  // value = digits * 10^(exponent - fraction.length); micro-dollars shift that by 10^6.
  const shift = Number(exponent) - fraction.length + USD_DECIMALS;
  if (shift >= 0) return digits * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  const quotient = digits / divisor;
  const remainder = digits % divisor;
  return remainder * 2n >= divisor ? quotient + 1n : quotient;
}
