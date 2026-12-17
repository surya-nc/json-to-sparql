/** The demo runner (npm run demo): one file per stage in a timestamped folder. */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDemo, timestamp } from "../demo/run.js";
import { compile } from "../src/index.js";

const EXAMPLES = fileURLToPath(new URL("../demo/examples/", import.meta.url));
const EXAMPLE = join(EXAMPLES, "01-medium-joins");
const INPUT = join(EXAMPLE, "input.json");
const CONFIG = join(EXAMPLE, "config.json");
const NOW = new Date(2026, 11, 17, 14, 3, 22);

let out: string;
beforeEach(() => {
  out = mkdtempSync(join(tmpdir(), "demo-test-"));
});
afterEach(() => rmSync(out, { recursive: true, force: true }));

const readJson = (dir: string, file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));

describe("npm run demo", () => {
  it("names the folder by local time without ':'", () => {
    expect(timestamp(NOW)).toBe("2026-12-17T14-03-22");
  });

  it("writes every stage, the output, state.json and report.html for the example", () => {
    // Trailing commas, as in `npm run demo "./input.json", "./config.json"`.
    const r = runDemo([`${INPUT},`, CONFIG], { outRoot: out, now: NOW });
    expect(r.code).toBe(0);
    expect(r.dir).toBe(join(out, "2026-12-17T14-03-22"));
    const dir = r.dir!;
    expect(readdirSync(dir).sort()).toEqual([
      "00-config.json", "00-input.json", "00-question.md", "01-check.json", "02-normalize.json", "03-build.json",
      "04-print.rq", "05-self-check.json", "output.rq", "report.html", "state.json",
    ]);
    const sparql = compile(readJson(EXAMPLE, "input.json"), readJson(EXAMPLE, "config.json"));
    expect(readFileSync(join(dir, "output.rq"), "utf8")).toBe(`${sparql}\n`);
    expect(readFileSync(join(dir, "04-print.rq"), "utf8")).toBe(`${sparql}\n`);
    const state = readJson(dir, "state.json");
    expect(state.ok).toBe(true);
    expect(state.question).toBe(readFileSync(join(EXAMPLE, "question.md"), "utf8").trim());
    expect(state.output).toBe(sparql);
    expect(state.stages.map((s: { stage: string }) => s.stage)).toEqual(["check", "normalize", "build", "print", "selfCheck"]);
    expect(readFileSync(join(dir, "report.html"), "utf8")).toContain("compiled");
    expect(readFileSync(join(dir, "report.html"), "utf8")).toContain("Question");
    expect(r.stdout).toContain("✓ selfCheck");
  });

  it.each(readdirSync(EXAMPLES))("example %s compiles to the same SPARQL as its golden", (name) => {
    const r = runDemo([join(EXAMPLES, name, "input.json"), join(EXAMPLES, name, "config.json")], { outRoot: out, now: NOW });
    expect(r.code).toBe(0);
    const golden = fileURLToPath(new URL(`./golden/${name}/actual.rq`, import.meta.url));
    expect(readFileSync(join(r.dir!, "output.rq"), "utf8")).toBe(`${readFileSync(golden, "utf8")}\n`);
    expect(readdirSync(r.dir!)).toContain("00-question.md");
  });

  it("works without a question.md", () => {
    const plain = join(out, "plain");
    mkdirSync(plain);
    writeFileSync(join(plain, "input.json"), readFileSync(join(EXAMPLE, "input.json")));
    const r = runDemo([join(plain, "input.json"), CONFIG], { outRoot: join(out, "runs"), now: NOW });
    expect(r.code).toBe(0);
    expect(readdirSync(r.dir!)).not.toContain("00-question.md");
    expect(JSON.parse(readFileSync(join(r.dir!, "state.json"), "utf8")).question).toBeNull();
  });

  it("does not overwrite a run from the same second", () => {
    const a = runDemo([INPUT, CONFIG], { outRoot: out, now: NOW });
    const b = runDemo([INPUT, CONFIG], { outRoot: out, now: NOW });
    expect(b.dir).toBe(`${a.dir}-2`);
  });

  it("stops at the failing stage, writes error.json and exits 1", () => {
    const bad = join(out, "bad.json");
    const plan = readJson(EXAMPLE, "input.json");
    plan.select = ["no_such_name"];
    writeFileSync(bad, JSON.stringify(plan));
    const r = runDemo([bad, CONFIG], { outRoot: join(out, "runs"), now: NOW });
    expect(r.code).toBe(1);
    const dir = r.dir!;
    expect(readdirSync(dir)).not.toContain("output.rq");
    expect(readdirSync(dir)).not.toContain("02-normalize.json");
    const error = readJson(dir, "error.json");
    expect(error.stage).toBe("check");
    expect(error.code).toBe("UNKNOWN_REF");
    expect(readJson(dir, "state.json")).toMatchObject({ ok: false, failedStage: "check", output: null });
    expect(r.stderr).toMatch(/^UNKNOWN_REF at select\[0\]: /);
    expect(readFileSync(join(dir, "report.html"), "utf8")).toContain("failed at check");
  });

  it("--stdout prints only the SPARQL and writes no folder", () => {
    const r = runDemo(["--", INPUT, CONFIG, "--stdout"], { outRoot: out });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("SELECT");
    expect(r.dir).toBeUndefined();
    expect(readdirSync(out)).toEqual([]);
  });

  it("exits 2 on wrong arguments, a missing file or invalid JSON, writing nothing", () => {
    expect(runDemo([INPUT], { outRoot: out }).code).toBe(2);
    expect(runDemo([join(out, "missing.json"), CONFIG], { outRoot: out }).stderr).toContain("cannot read input");
    const notJson = join(out, "x.json");
    writeFileSync(notJson, "{");
    expect(runDemo([INPUT, notJson], { outRoot: out }).stderr).toContain("not valid JSON");
    expect(readdirSync(out)).toEqual(["x.json"]);
    expect(runDemo(["--help"], { outRoot: out }).code).toBe(0);
  });
});
