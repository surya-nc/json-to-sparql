import { describe, expect, it } from "vitest";
import { compile, compileTrace, STAGES } from "../../src/index.js";
import { listGoldenCases } from "../support/golden.js";

const goldens = listGoldenCases();
const golden01 = goldens[0]!;

describe("compileTrace", () => {
  it.each(goldens)("records every stage for $name and returns what compile returns", (g) => {
    const trace = compileTrace(g.input, g.config);
    expect(trace.ok).toBe(true);
    expect(trace.stages.map((s) => s.stage)).toEqual([...STAGES]);
    if (!trace.ok) return;
    expect(trace.output).toBe(compile(g.input, g.config));
    expect(trace.stages[3]!.output).toBe(trace.output);
    expect(trace.stages[4]!.output).toEqual({ parses: true, queryType: expect.any(String) });
  });

  it("every stage output is plain JSON", () => {
    const trace = compileTrace(golden01.input, golden01.config);
    for (const s of trace.stages) expect(() => JSON.stringify(s.output)).not.toThrow();
  });

  it("is deterministic", () => {
    expect(JSON.stringify(compileTrace(golden01.input, golden01.config))).toBe(
      JSON.stringify(compileTrace(golden01.input, golden01.config)),
    );
  });

  it("returns the error and the failing stage instead of throwing", () => {
    const trace = compileTrace({ select: "nope" }, golden01.config);
    expect(trace.ok).toBe(false);
    if (trace.ok) return;
    expect(trace.stages).toEqual([]);
    expect(trace.failedStage).toBe("check");
    expect(trace.error.code).toBe("SCHEMA");
    expect(trace.error.message).toEqual(expect.any(String));
  });

  it("returns the same error compile throws", () => {
    const bad = { ...(golden01.input as object), select: ["no_such_name"] };
    const trace = compileTrace(bad, golden01.config);
    let thrown: unknown;
    try {
      compile(bad, golden01.config);
    } catch (e) {
      thrown = e;
    }
    expect(trace.ok).toBe(false);
    if (!trace.ok) expect(trace.error).toEqual(JSON.parse(JSON.stringify(thrown)));
  });
});
