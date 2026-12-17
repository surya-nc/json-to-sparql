import { build } from "./compiler/build.js";
import { check } from "./compiler/check.js";
import { normalize } from "./compiler/normalize.js";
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
  const checked = check(plan, config);
  return print(build(normalize(checked.plan, checked.config)));
}
