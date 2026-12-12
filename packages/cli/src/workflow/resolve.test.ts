/**
 * References and conditions: `${{ }}` is the only substitution, a whole
 * reference keeps its value's type, a reference inside text is
 * interpolated, nothing reads the environment, and a condition compares one
 * value with equals, notEquals or in.
 */

import { describe, expect, it } from "vitest";

import { evaluateWhen, parseReference, parseTemplate, resolveParams } from "./resolve.js";
import type { StepState } from "./types.js";

const steps: Record<string, StepState> = {
  still: { status: "completed", output: "/work/still.png" },
  probe: { status: "completed", result: { format: { duration: 2.5, format_name: "mov,mp4" }, streams: 1 } },
  maybe: { status: "skipped" },
};

describe("parseTemplate", () => {
  it("leaves plain values and text without references alone", () => {
    expect(parseTemplate(42)).toEqual({ ok: true, template: { kind: "literal", value: 42 } });
    expect(parseTemplate("${HOME} and $still.output")).toEqual({ ok: true, template: { kind: "literal", value: "${HOME} and $still.output" } });
  });

  it("reads a whole reference and references inside text", () => {
    expect(parseTemplate("${{ steps.still.output }}")).toEqual({ ok: true, template: { kind: "whole", ref: { kind: "output", step: "still", text: "steps.still.output" } } });
    const parsed = parseTemplate("A ${{inputs.style}} shot of ${{ steps.probe.result.format.format_name }}.");
    expect(parsed).toEqual({
      ok: true,
      template: {
        kind: "interpolated",
        parts: [
          "A ",
          { kind: "input", name: "style", text: "inputs.style" },
          " shot of ",
          { kind: "result", step: "probe", path: ["format", "format_name"], text: "steps.probe.result.format.format_name" },
          ".",
        ],
      },
    });
  });

  it("refuses an unclosed reference as syntax, and anything but inputs and steps as unknown", () => {
    expect(parseTemplate("${{ inputs.style")).toMatchObject({ ok: false, reason: "syntax" });
    for (const text of ["env.HOME", "secrets.OPENAI_API_KEY", "inputs.style | upper", "steps.still", "steps.still.output.path", "1 + 1"]) {
      expect(parseReference(text)).toMatchObject({ ok: false, reason: "unknown", reference: text });
    }
  });
});

describe("resolveParams", () => {
  const inputs = { style: "noir", seconds: 4, loud: true };

  it("substitutes typed whole values and interpolated text", () => {
    const resolved = resolveParams(
      {
        id: "clip",
        params: {
          image: "${{ steps.still.output }}",
          duration: "${{ inputs.seconds }}",
          prompt: "A ${{ inputs.style }} clip, ${{ steps.probe.result.format.duration }}s, loud=${{ inputs.loud }}",
          seed: 7,
          ratio: "${{ inputs.unset }}",
        },
      },
      inputs,
      steps,
    );
    expect(resolved).toEqual({
      ok: true,
      params: { image: "/work/still.png", duration: 4, prompt: "A noir clip, 2.5s, loud=true", seed: 7 },
    });
  });

  it("keeps shell metacharacters and environment syntax as literal data", () => {
    const prompt = "x; touch marker && $(id) `id` | cat ${HOME}\nnext";
    const resolved = resolveParams({ id: "still", params: { prompt: "${{ inputs.prompt }}", output: "$OUT/a.png" } }, { prompt }, {});
    expect(resolved).toEqual({ ok: true, params: { prompt, output: "$OUT/a.png" } });
  });

  it("refuses a reference to a step that has no output or result yet", () => {
    const missing = resolveParams({ id: "final", params: { input: "${{ steps.maybe.output }}" } }, {}, steps);
    expect(missing).toMatchObject({ ok: false, failure: { code: "WORKFLOW_UNKNOWN_REFERENCE", data: { step: "final", parameter: "input", reference: "steps.maybe.output" } } });
    const result = resolveParams({ id: "final", params: { prompt: "${{ steps.probe.result.nope }}" } }, {}, steps);
    expect(result).toMatchObject({ ok: false, failure: { code: "WORKFLOW_UNKNOWN_REFERENCE" } });
    const object = resolveParams({ id: "final", params: { prompt: "format: ${{ steps.probe.result.format }}" } }, {}, steps);
    expect(object).toMatchObject({ ok: false, failure: { code: "WORKFLOW_INVALID_PARAMETER", data: { step: "final", parameter: "prompt" } } });
  });
});

describe("evaluateWhen", () => {
  const inputs = { mode: "draft", count: 2 };

  it("compares an input, a step status or a step result with equals, notEquals or in", () => {
    expect(evaluateWhen({ ref: "inputs.mode", equals: "draft" }, inputs, steps)).toBe(true);
    expect(evaluateWhen({ ref: "inputs.mode", equals: "final" }, inputs, steps)).toBe(false);
    expect(evaluateWhen({ ref: "inputs.count", notEquals: 2 }, inputs, steps)).toBe(false);
    expect(evaluateWhen({ ref: "inputs.mode", in: ["draft", "preview"] }, inputs, steps)).toBe(true);
    expect(evaluateWhen({ ref: "steps.maybe.status", equals: "skipped" }, inputs, steps)).toBe(true);
    expect(evaluateWhen({ ref: "steps.probe.result.format.format_name", in: ["mov,mp4"] }, inputs, steps)).toBe(true);
  });

  it("compares an unset value as null, and does not coerce types", () => {
    expect(evaluateWhen({ ref: "inputs.absent", equals: null }, inputs, steps)).toBe(true);
    expect(evaluateWhen({ ref: "inputs.count", equals: "2" }, inputs, steps)).toBe(false);
  });
});
