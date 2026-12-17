import { build } from "./compiler/build.js";
import { check } from "./compiler/check.js";
import { normalize } from "./compiler/normalize.js";
import { CompileError, internalError } from "./compiler/errors.js";
import { print } from "./compiler/print.js";
import type { CompilerConfig } from "./types.js";

export { CompileError } from "./compiler/errors.js";
export type { CompileErrorCode } from "./compiler/errors.js";
export type * from "./types.js";

/**
 * Compile a resolved Plan IR into SPARQL (pure and deterministic).
 * check → normalize → build AST → print → re-parse.
 * Throws CompileError { code, path, message } on any input it cannot translate exactly.
 */
export function compile(plan: unknown, config: CompilerConfig): string {
  try {
    const checked = check(plan, config);
    return print(build(normalize(checked.plan, checked.config)));
  } catch (e) {
    // Fail closed: anything that is not already a CompileError is a compiler bug.
    if (e instanceof CompileError) throw e;
    throw internalError(`unexpected ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
  }
}
