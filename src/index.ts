import { build } from "./compiler/build.js";
import { check } from "./compiler/check.js";
import { normalize } from "./compiler/normalize.js";
import { CompileError, internalError } from "./compiler/errors.js";
import type { CompileErrorCode } from "./compiler/errors.js";
import { generate, selfCheck } from "./compiler/print.js";
import type { CompilerConfig } from "./types.js";

export { CompileError } from "./compiler/errors.js";
export type { CompileErrorCode } from "./compiler/errors.js";
export type * from "./types.js";

/** The compiler stages, in the order they run. */
export const STAGES = ["check", "normalize", "build", "print", "selfCheck"] as const;
export type StageName = (typeof STAGES)[number];

/** One finished stage and what it produced. */
export interface StageTrace {
  stage: StageName;
  output: unknown;
}

/** Everything compileTrace saw: the stages that finished, then the SPARQL or the error. */
export type CompileTrace =
  | { ok: true; stages: StageTrace[]; output: string }
  | {
      ok: false;
      stages: StageTrace[];
      failedStage: StageName;
      error: { code: CompileErrorCode; path: string; message: string };
    };

/** The one place the stage order lives; compile and compileTrace both run it. */
function runStages(plan: unknown, config: CompilerConfig, record: (stage: StageName, output: unknown) => void): string {
  const checked = check(plan, config);
  record("check", checked);
  const ir = normalize(checked.plan, checked.config);
  record("normalize", ir);
  const ast = build(ir);
  record("build", ast);
  const text = generate(ast);
  record("print", text);
  record("selfCheck", selfCheck(text));
  return text;
}

/** Fail closed: anything that is not already a CompileError is a compiler bug. */
function asCompileError(e: unknown): CompileError {
  if (e instanceof CompileError) return e;
  return internalError(`unexpected ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
}

/**
 * Compile a resolved Plan IR into SPARQL (pure and deterministic).
 * check → normalize → build AST → print → re-parse.
 * Throws CompileError { code, path, message } on any input it cannot translate exactly.
 */
export function compile(plan: unknown, config: CompilerConfig): string {
  try {
    return runStages(plan, config, () => {});
  } catch (e) {
    throw asCompileError(e);
  }
}

/**
 * Like compile, but returns each stage's output instead of only the SPARQL, and returns
 * the error instead of throwing it. Pure: the caller decides what to write where.
 */
export function compileTrace(plan: unknown, config: CompilerConfig): CompileTrace {
  const stages: StageTrace[] = [];
  try {
    const output = runStages(plan, config, (stage, out) => stages.push({ stage, output: out }));
    return { ok: true, stages, output };
  } catch (e) {
    const err = asCompileError(e);
    const failedStage = STAGES[stages.length] ?? "selfCheck";
    return { ok: false, stages, failedStage, error: err.toJSON() };
  }
}
