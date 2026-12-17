import { check } from "./compiler/check.js";
import { CompileError } from "./compiler/errors.js";
import type { CompilerConfig } from "./types.js";

export { CompileError } from "./compiler/errors.js";
export type { CompileErrorCode } from "./compiler/errors.js";
export type * from "./types.js";

/**
 * Compile a resolved Plan IR into SPARQL.
 * Stage 1 (check) is in place; normalize → build → print arrive in phases 3–5.
 */
export function compile(plan: unknown, config: CompilerConfig): string {
  check(plan, config);
  throw new CompileError("INTERNAL", "", "compile() is not implemented yet");
}
