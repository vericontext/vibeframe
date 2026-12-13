/**
 * What this client checks on a VibeFrame receipt before it trusts any
 * member of it.
 *
 * The version policy: a receipt's `schemaVersion` is `"<major>"` or
 * `"<major>.<minor>"`. Within the major version this client was written
 * for, new optional members may appear and are ignored. A different major
 * may rename or remove members, so it is refused outright with both
 * versions named, rather than read on a guess.
 *
 * The status policy: only a `completed` receipt is a success. A receipt
 * may be `partial` when its request carried an outcome contract: the run
 * delivered whole artifacts that miss a requirement. This client treats
 * `partial`, like `failed`, as not successful. The outcome section (the
 * four verdicts, the attempts and the stop reason) is optional: a receipt
 * without one is read exactly as before.
 */

/** The receipt major version this client reads. */
export const SUPPORTED_RECEIPT_MAJOR = 1;

/** A receipt this client will not read, or one that does not match what was asked for. */
export class ReceiptError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ReceiptError";
    this.code = code;
  }
}

/** The receipt itself, given either a bare receipt or an API answer that wraps it (`{ receipt }`). */
export function unwrapReceipt(value) {
  if (value && typeof value === "object" && !Array.isArray(value) && value.receipt && typeof value.receipt === "object") return value.receipt;
  return value;
}

/** Refuse a receipt whose schema version this client does not support; returns the version found. */
export function checkReceiptVersion(receipt) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    throw new ReceiptError("RECEIPT_INVALID", "The receipt is not a JSON object.");
  }
  const found = receipt.schemaVersion;
  const supported = `"${SUPPORTED_RECEIPT_MAJOR}"`;
  if (typeof found !== "string" || !/^\d+(\.\d+)?$/.test(found)) {
    throw new ReceiptError("RECEIPT_INVALID", `The receipt has no readable schemaVersion (found ${JSON.stringify(found)}); this client supports schemaVersion ${supported}.`);
  }
  const major = Number(found.split(".")[0]);
  if (major !== SUPPORTED_RECEIPT_MAJOR) {
    throw new ReceiptError(
      "RECEIPT_VERSION_UNSUPPORTED",
      `The receipt has schemaVersion "${found}" (major ${major}); this client supports schemaVersion ${supported} (major ${SUPPORTED_RECEIPT_MAJOR}) only and does not read another major.`,
    );
  }
  return found;
}

/** The receipt's first output artifact; refuses a receipt that has none. */
export function outputOf(receipt) {
  const output = Array.isArray(receipt.outputs) ? receipt.outputs.find((artifact) => artifact && artifact.role === "output") : undefined;
  if (!output || !output.hash || typeof output.hash.value !== "string") {
    throw new ReceiptError("RECEIPT_INVALID", `Receipt ${receipt.executionId} names no output artifact.`);
  }
  return output;
}

/**
 * Check that a receipt belongs to this caller and this runtime: its
 * caller context carries `correlationId` and its runtime identity is
 * `runtimeId` (both compared by equality only).
 */
export function matchReceipt(receipt, { correlationId, runtimeId }) {
  const found = receipt.caller && receipt.caller.correlationId;
  if (found !== correlationId) {
    throw new ReceiptError("RECEIPT_MISMATCH", `Receipt ${receipt.executionId} carries correlation id ${JSON.stringify(found)}, not ${JSON.stringify(correlationId)}.`);
  }
  const ran = receipt.runtime && receipt.runtime.id;
  if (runtimeId !== undefined && ran !== runtimeId) {
    throw new ReceiptError("RECEIPT_MISMATCH", `Receipt ${receipt.executionId} was stamped by runtime ${JSON.stringify(ran)}, not ${JSON.stringify(runtimeId)}.`);
  }
}

/** True only for a `completed` receipt: `partial` and `failed` are not successes. */
export function receiptSucceeded(receipt) {
  return receipt.status === "completed";
}

/**
 * The receipt's outcome section on one line: the stop reason, each
 * verdict and how many attempts were made. Null for a receipt without an
 * outcome section (a request with no outcome contract).
 */
export function outcomeSummary(receipt) {
  const outcome = receipt.outcome;
  if (!outcome || typeof outcome !== "object") return null;
  const verdicts = outcome.verdicts && typeof outcome.verdicts === "object" ? outcome.verdicts : {};
  const judged = ["execution", "integrity", "technical", "compliance"].map((name) => `${name} ${verdicts[name] ? verdicts[name].status : "missing"}`).join(", ");
  const semantic = outcome.semantic ? outcome.semantic.status : "missing";
  const attempts = Array.isArray(outcome.attempts) ? outcome.attempts.length : 0;
  return `stopped ${outcome.stopReason} after ${attempts} attempt(s): ${judged}, semantic ${semantic}`;
}

/** Refuse a receipt that is not `completed`, naming its status and, under an outcome contract, the first verdict that failed. */
export function requireSucceeded(receipt) {
  if (receiptSucceeded(receipt)) return;
  const verdicts = receipt.outcome && receipt.outcome.verdicts ? receipt.outcome.verdicts : {};
  const failed = ["execution", "integrity", "technical", "compliance"].find((name) => verdicts[name] && verdicts[name].status === "failed");
  const reason = failed && verdicts[failed].reason ? ` (${verdicts[failed].reason})` : "";
  const why = failed ? `: ${failed} failed${reason}` : receipt.error ? `: ${receipt.error.code} ${receipt.error.message}` : "";
  throw new ReceiptError("RECEIPT_NOT_COMPLETED", `Receipt ${receipt.executionId} is ${receipt.status}, not completed${why}.`);
}
