/**
 * The deterministic verdicts of one attempt under an outcome contract.
 *
 * `validateOutcome` judges what an attempt delivered in four separate
 * verdicts, always in this order:
 *
 * 1. execution: the run itself (the provider call, the FFmpeg step) succeeded.
 * 2. integrity: every output exists, is not empty, starts with a known media
 *    signature (`detectMime`), is read by ffprobe with at least one stream,
 *    and decodes from start to end. A file with a valid container signature
 *    whose streams do not decode fails here.
 * 3. technical: the existing technical validation (`validateOutput`): the
 *    bytes are the promised type and the requested size.
 * 4. compliance: each requirement of the contract against what ffprobe
 *    measured (format, resolution, aspect ratio, duration, audio) and the
 *    number of artifacts delivered.
 *
 * A verdict that cannot be reached is `skipped` with the reason: nothing
 * past a failed execution is checked, and compliance is not measured on an
 * artifact that failed integrity. Every check records what was expected
 * and what was found, as text.
 *
 * The verdicts are a function of the files and the contract: no wall
 * clock, no randomness, no network. Every ffprobe and FFmpeg call goes
 * through `execSafe` with an argument array and SAFE_INPUT_ARGS.
 *
 * Comparison rules (ADR 0009):
 * - Duration is an inclusive range widened by DURATION_TOLERANCE_SEC on
 *   each side: a clip passes when `min - 0.1 <= duration <= max + 0.1`.
 *   Containers store durations in their own timescale and encoders end on
 *   a whole frame, so a clip asked for 4 s may measure 4.04 s; the tolerance
 *   is fixed, not a fraction, so it never grows with the range.
 * - Aspect ratio W:H passes when `|width * H - height * W| <= 1% of height * W`,
 *   on the stored picture size, so an encoder's even-size rounding passes.
 * - Resolution is exact. Format is the MIME type of the bytes, not the name.
 */

import { existsSync, statSync } from "node:fs";
import { basename } from "node:path";

import { decodeError, ffprobe, type FfprobeInfo } from "../commands/_shared/media-detect.js";
import { detectFileMime, validateOutput, type ExpectedOutput } from "./artifacts.js";
import type { Artifact, Receipt, ValidationCheck } from "./contract.js";
import { SAFE_INPUT_ARGS } from "./local-media.js";
import { parseAspectRatio, VERDICT_ORDER, type OutcomeCheck, type OutcomeContract, type OutcomeVerdict, type OutcomeVerdicts } from "./outcome.js";

/** The fixed tolerance on each side of a duration range, in seconds. */
export const DURATION_TOLERANCE_SEC = 0.1;
/** The relative tolerance of an aspect ratio. */
export const ASPECT_RATIO_TOLERANCE = 0.01;

const PROBE_TIMEOUT_MS = 60_000;
const DECODE_TIMEOUT_MS = 10 * 60 * 1000;
const UNKNOWN_MIME = "application/octet-stream";

/** What an attempt delivered: the run's error, if it failed, and the outputs it promised. */
export interface AttemptDelivery {
  error?: Receipt["error"];
  outputs: ExpectedOutput[];
}

/** The verdicts of an attempt, the artifact records of its outputs, and the technical checks the receipt's validation carries. */
export interface OutcomeValidation {
  verdicts: OutcomeVerdicts;
  outputs: Artifact[];
  technicalChecks: ValidationCheck[];
}

const check = (name: string, passed: boolean, expected: string, actual: string): OutcomeCheck => ({ name, status: passed ? "passed" : "failed", expected, actual });

const skipped = (reason: string): OutcomeVerdict => ({ status: "skipped", reason, checks: [] });

function verdictOf(checks: OutcomeCheck[], none: string): OutcomeVerdict {
  if (checks.length === 0) return skipped(none);
  const failed = checks.filter((c) => c.status === "failed");
  if (failed.length === 0) return { status: "passed", checks };
  return { status: "failed", reason: failed.map(describeCheck).join("; "), checks };
}

/** One check as text: `duration (expected 4 to 6 s ..., got 2.000 s)`. */
export function describeCheck(c: OutcomeCheck): string {
  return `${c.name} (expected ${c.expected}, got ${c.actual})`;
}

/**
 * A tool's message without the file's directory and without FFmpeg's
 * in-memory addresses (`[h264 @ 0x...]`), so the evidence carries no
 * machine path and is the same on every run.
 */
function scrub(message: string, path: string): string {
  return message
    .split(path)
    .join(basename(path))
    .replace(/ @ 0x[0-9a-f]+/g, "");
}

/** The probe of one output that passed integrity, kept for compliance. */
interface Probed {
  path: string;
  mime: string;
  info: FfprobeInfo;
}

async function integrityOf(expected: ExpectedOutput): Promise<{ checks: OutcomeCheck[]; probed?: Probed }> {
  const path = expected.path;
  const checks: OutcomeCheck[] = [];
  if (!existsSync(path)) return { checks: [check("exists", false, "the output file exists", "missing")] };
  checks.push(check("exists", true, "the output file exists", "present"));
  const bytes = statSync(path).size;
  checks.push(check("non_empty", bytes > 0, "more than 0 bytes", `${bytes} bytes`));
  if (bytes === 0) return { checks };
  const mime = await detectFileMime(path);
  checks.push(check("signature", mime !== UNKNOWN_MIME, "a known media signature", mime));
  if (mime === UNKNOWN_MIME) return { checks };

  let info: FfprobeInfo;
  try {
    info = await ffprobe(path, { inputArgs: SAFE_INPUT_ARGS, timeoutMs: PROBE_TIMEOUT_MS });
  } catch (error) {
    const err = error as { stderr?: string; message?: string };
    const reason = (err.stderr ?? "").split("\n").find((line) => line.trim().length > 0) ?? err.message ?? "unreadable";
    checks.push(check("probe", false, "ffprobe reads the container and at least one stream", `ffprobe could not read it: ${scrub(reason.trim(), path)}`));
    return { checks };
  }
  const streams = info.streams ?? [];
  const kinds = streams.map((stream) => stream.codec_type ?? "unknown");
  checks.push(check("probe", streams.length > 0, "ffprobe reads the container and at least one stream", streams.length > 0 ? `${streams.length} stream(s): ${kinds.join(", ")}` : "no streams"));
  if (streams.length === 0) return { checks };

  const undecodable = await decodeError(path, { inputArgs: SAFE_INPUT_ARGS, timeoutMs: DECODE_TIMEOUT_MS });
  checks.push(check("decode", undecodable === undefined, "every stream decodes", undecodable === undefined ? "decoded" : scrub(undecodable, path)));
  if (undecodable !== undefined) return { checks };
  return { checks, probed: { path, mime, info } };
}

/** The existing technical checks, each with an expected and an actual value. */
function technicalCheck(c: ValidationCheck): OutcomeCheck {
  if (c.name === "exists") return check("exists", c.status === "passed", "the output file exists", c.status === "passed" ? "present" : "missing");
  return check(c.name, c.status === "passed", c.expected ?? "-", c.actual ?? "-");
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

function durationExpected(range: { min?: number; max?: number }): string {
  const tolerance = `with ${DURATION_TOLERANCE_SEC} s tolerance`;
  if (range.min !== undefined && range.max !== undefined) return `${range.min} to ${range.max} s, inclusive, ${tolerance}`;
  if (range.min !== undefined) return `at least ${range.min} s, ${tolerance}`;
  return `at most ${range.max} s, ${tolerance}`;
}

/** The duration ffprobe measured: the container's, else the first video or audio stream's. */
function measuredDuration(info: FfprobeInfo): number | undefined {
  const candidates = [info.format?.duration, ...(info.streams ?? []).filter((s) => s.codec_type === "video" || s.codec_type === "audio").map((s) => s.duration)];
  for (const value of candidates) {
    const seconds = value === undefined ? Number.NaN : Number(value);
    if (Number.isFinite(seconds)) return seconds;
  }
  return undefined;
}

function complianceOf(probed: Probed, contract: OutcomeContract): OutcomeCheck[] {
  const requirements = contract.requirements ?? {};
  const checks: OutcomeCheck[] = [];
  const streams = probed.info.streams ?? [];
  const picture = streams.find((stream) => stream.codec_type === "video" && stream.width !== undefined && stream.height !== undefined);

  if (requirements.format !== undefined) {
    const container = probed.info.format?.format_name;
    checks.push(check("format", probed.mime === requirements.format, requirements.format, container ? `${probed.mime} (ffprobe: ${container})` : probed.mime));
  }
  if (requirements.resolution !== undefined) {
    const wanted = `${requirements.resolution.width}x${requirements.resolution.height}`;
    const actual = picture ? `${picture.width}x${picture.height}` : "no picture stream";
    checks.push(check("resolution", actual === wanted, wanted, actual));
  }
  if (requirements.aspectRatio !== undefined) {
    const ratio = parseAspectRatio(requirements.aspectRatio)!;
    const wanted = `${requirements.aspectRatio} (within ${ASPECT_RATIO_TOLERANCE * 100}%)`;
    if (!picture) {
      checks.push(check("aspect_ratio", false, wanted, "no picture stream"));
    } else {
      const width = picture.width!;
      const height = picture.height!;
      const divisor = gcd(width, height);
      const within = Math.abs(width * ratio.height - height * ratio.width) <= ASPECT_RATIO_TOLERANCE * height * ratio.width;
      checks.push(check("aspect_ratio", within, wanted, `${width / divisor}:${height / divisor} (${width}x${height})`));
    }
  }
  if (requirements.durationSeconds !== undefined) {
    const range = requirements.durationSeconds;
    const seconds = measuredDuration(probed.info);
    const within =
      seconds !== undefined &&
      (range.min === undefined || seconds >= range.min - DURATION_TOLERANCE_SEC) &&
      (range.max === undefined || seconds <= range.max + DURATION_TOLERANCE_SEC);
    checks.push(check("duration", within, durationExpected(range), seconds === undefined ? "unknown" : `${seconds.toFixed(3)} s`));
  }
  if (requirements.audio !== undefined) {
    const audio = streams.filter((stream) => stream.codec_type === "audio").length;
    const actual = audio === 0 ? "no audio stream" : `${audio} audio stream(s)`;
    checks.push(check("audio", requirements.audio === "required" ? audio > 0 : audio === 0, requirements.audio === "required" ? "an audio stream" : "no audio stream", actual));
  }
  return checks;
}

/**
 * Judge one attempt against its outcome contract: the four verdicts, the
 * artifact records of the outputs that exist, and the technical checks
 * (the same ones a receipt without a contract carries).
 */
export async function validateOutcome(delivery: AttemptDelivery, contract: OutcomeContract): Promise<OutcomeValidation> {
  if (delivery.error) {
    const kind = delivery.error.kind ? ` (${delivery.error.kind})` : "";
    const reason = "Not checked: the run failed, so there is no artifact to judge.";
    return {
      verdicts: {
        execution: { status: "failed", reason: delivery.error.message, checks: [check("run", false, "the run succeeds", `failed: ${delivery.error.code}${kind}`)] },
        integrity: skipped(reason),
        technical: skipped(reason),
        compliance: skipped(reason),
      },
      outputs: [],
      technicalChecks: [],
    };
  }
  const execution: OutcomeVerdict = { status: "passed", checks: [check("run", true, "the run succeeds", "succeeded")] };

  const integrityChecks: OutcomeCheck[] = [];
  const probed: Probed[] = [];
  for (const expected of delivery.outputs) {
    const judged = await integrityOf(expected);
    integrityChecks.push(...judged.checks);
    if (judged.probed) probed.push(judged.probed);
  }
  const integrity = verdictOf(integrityChecks, "The run wrote no output file.");

  const outputs: Artifact[] = [];
  const technicalChecks: ValidationCheck[] = [];
  for (const expected of delivery.outputs) {
    const validated = await validateOutput(expected);
    technicalChecks.push(...validated.checks);
    if (validated.artifact) outputs.push(validated.artifact);
  }
  const technical = verdictOf(technicalChecks.map(technicalCheck), "The run wrote no output file.");

  let compliance: OutcomeVerdict;
  if (integrity.status === "failed") {
    compliance = skipped(`Not measured: integrity failed: ${integrity.reason ?? "an output is not whole media"}.`);
  } else {
    const checks = probed.flatMap((output) => complianceOf(output, contract));
    const count = contract.requirements?.artifactCount;
    if (count !== undefined) checks.push(check("artifact_count", outputs.length >= count, String(count), String(outputs.length)));
    const hasRequirements = contract.requirements !== undefined && Object.keys(contract.requirements).length > 0;
    // Requirements with no artifact to measure them on are not met.
    if (hasRequirements && checks.length === 0) checks.push(check("artifacts", false, "an artifact to measure the requirements on", "none"));
    compliance = hasRequirements ? verdictOf(checks, "") : skipped("The contract states no requirements.");
  }
  return { verdicts: { execution, integrity, technical, compliance }, outputs, technicalChecks };
}

/** The first deterministic verdict that failed, in the fixed order, or undefined. */
export function firstFailedVerdict(verdicts: OutcomeVerdicts): (typeof VERDICT_ORDER)[number] | undefined {
  return VERDICT_ORDER.find((name) => verdicts[name].status === "failed");
}

/**
 * The receipt status the verdicts give: `failed` when the run, the
 * integrity of an output or its technical validation failed; `partial`
 * when the artifacts are whole but a requirement is unmet (fewer
 * artifacts than asked included); `completed` otherwise.
 */
export function outcomeStatus(verdicts: OutcomeVerdicts): "completed" | "partial" | "failed" {
  if (verdicts.execution.status === "failed" || verdicts.integrity.status === "failed" || verdicts.technical.status === "failed") return "failed";
  if (verdicts.compliance.status === "failed") return "partial";
  return "completed";
}
