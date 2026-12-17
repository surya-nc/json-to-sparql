/**
 * Demo runner: compile one input.json + config.json and write every stage to a folder.
 *
 *   npm run demo ./input.json ./config.json            → demo/<timestamp>/ with one file per stage
 *   npm run demo -- ./input.json ./config.json --stdout → only the SPARQL on stdout
 *
 * All file I/O lives here; the compiler itself (compileTrace) stays pure.
 * Exit codes: 0 compiled, 1 CompileError, 2 bad arguments or unreadable file.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compileTrace } from "../src/index.js";
import type { CompilerConfig, StageName } from "../src/index.js";
import { renderReport } from "./report.js";

export const USAGE = `usage: npm run demo <input.json> <config.json>
       npm run demo -- <input.json> <config.json> --stdout

Compiles the plan and writes each stage to demo/<timestamp>/ (or prints only the SPARQL with --stdout).`;

/** File written for each stage's output. */
export const STAGE_FILES: Record<StageName, string> = {
  check: "01-check.json",
  normalize: "02-normalize.json",
  build: "03-build.json",
  print: "04-print.rq",
  selfCheck: "05-self-check.json",
};

export interface DemoResult {
  code: 0 | 1 | 2;
  stdout: string;
  stderr: string;
  /** The run folder, when one was written. */
  dir?: string;
}

export interface DemoOptions {
  /** Where run folders go (default: the demo/ folder). */
  outRoot: string;
  /** Clock for the folder name and state.json (default: now). */
  now?: Date;
}

/** 2026-12-17T14-03-22, local time: sortable and valid on Windows (no ':'). */
export function timestamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

function readJson(path: string, label: string): { ok: true; value: unknown } | { ok: false; message: string } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    return { ok: false, message: `cannot read ${label} '${path}': ${(e as Error).message}` };
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (e) {
    return { ok: false, message: `${label} '${path}' is not valid JSON: ${(e as Error).message}` };
  }
}

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

export function runDemo(argv: readonly string[], opts: DemoOptions): DemoResult {
  // `npm run demo "./a.json", "./b.json"` passes "./a.json," — drop the trailing comma.
  const args = argv.map((a) => a.replace(/,$/, "")).filter((a) => a !== "" && a !== "--");
  if (args.includes("--help") || args.includes("-h")) return { code: 0, stdout: `${USAGE}\n`, stderr: "" };
  const stdoutOnly = args.includes("--stdout");
  const files = args.filter((a) => a !== "--stdout");
  if (files.length !== 2 || files.some((f) => f.startsWith("-"))) return { code: 2, stdout: "", stderr: `${USAGE}\n` };

  const inputPath = resolve(files[0]!);
  const configPath = resolve(files[1]!);
  const input = readJson(inputPath, "input");
  if (!input.ok) return { code: 2, stdout: "", stderr: `${input.message}\n` };
  const config = readJson(configPath, "config");
  if (!config.ok) return { code: 2, stdout: "", stderr: `${config.message}\n` };

  // Optional: the user question this plan answers, from question.md next to the input.
  const questionPath = join(dirname(inputPath), "question.md");
  const question = existsSync(questionPath) ? readFileSync(questionPath, "utf8").trim() : null;

  // The compiler validates the config itself; an invalid one is a CompileError, not a crash.
  const trace = compileTrace(input.value, config.value as CompilerConfig);
  const errorLine = trace.ok ? "" : `${trace.error.code} at ${trace.error.path || "(root)"}: ${trace.error.message}\n`;

  if (stdoutOnly) {
    return trace.ok ? { code: 0, stdout: `${trace.output}\n`, stderr: "" } : { code: 1, stdout: "", stderr: errorLine };
  }

  const now = opts.now ?? new Date();
  let dir = join(opts.outRoot, timestamp(now));
  for (let n = 2; existsSync(dir); n++) dir = join(opts.outRoot, `${timestamp(now)}-${n}`);
  mkdirSync(dir, { recursive: true });
  const write = (file: string, content: string) => writeFileSync(join(dir, file), content);

  write("00-input.json", json(input.value));
  write("00-config.json", json(config.value));
  if (question !== null) write("00-question.md", `${question}\n`);
  for (const s of trace.stages) {
    write(STAGE_FILES[s.stage], typeof s.output === "string" ? `${s.output}\n` : json(s.output));
  }
  if (trace.ok) write("output.rq", `${trace.output}\n`);
  else write("error.json", json({ stage: trace.failedStage, ...trace.error }));

  const state = {
    createdAt: now.toISOString(),
    inputPath,
    configPath,
    question,
    ok: trace.ok,
    ...(trace.ok ? {} : { failedStage: trace.failedStage, error: trace.error }),
    files: {
      input: "00-input.json",
      config: "00-config.json",
      ...(question !== null ? { question: "00-question.md" } : {}),
      ...Object.fromEntries(trace.stages.map((s) => [s.stage, STAGE_FILES[s.stage]])),
      ...(trace.ok ? { output: "output.rq" } : { error: "error.json" }),
      report: "report.html",
    },
    input: input.value,
    config: config.value,
    stages: trace.stages,
    output: trace.ok ? trace.output : null,
  };
  write("state.json", json(state));
  write("report.html", renderReport(state));

  const done = new Set(trace.stages.map((s) => s.stage));
  const lines = (Object.keys(STAGE_FILES) as StageName[]).map((stage) => {
    if (done.has(stage)) return `  ✓ ${stage.padEnd(10)} ${STAGE_FILES[stage]}`;
    if (!trace.ok && stage === trace.failedStage) return `  ✗ ${stage.padEnd(10)} failed`;
    return `  · ${stage.padEnd(10)} skipped`;
  });
  const summary = trace.ok ? `compiled → ${join(dir, "output.rq")}` : `failed at ${trace.failedStage}: ${errorLine.trimEnd()}`;
  const text = `${lines.join("\n")}\n${summary}\nrun folder: ${dir}\nopen report: ${join(dir, "report.html")}\n`;
  return trace.ok ? { code: 0, stdout: text, stderr: "", dir } : { code: 1, stdout: text, stderr: errorLine, dir };
}

/** Run only when executed directly (node dist/demo/run.js), not when imported by tests. */
function isMain(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  // dist/demo/run.js → <repo>/demo
  const outRoot = fileURLToPath(new URL("../../demo/", import.meta.url));
  const result = runDemo(process.argv.slice(2), { outRoot });
  process.stdout.write(result.stdout);
  if (result.stdout === "") process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
