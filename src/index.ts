import { CompileError } from "./compiler/errors.js";
import type { CompilerConfig } from "./types.js";

export { CompileError } from "./compiler/errors.js";
export type { CompileErrorCode } from "./compiler/errors.js";
export type * from "./types.js";

/**
 * Compile a resolved Plan IR into SPARQL.
 * Placeholder until phases 2–5 implement check → normalize → build → print.
 */
export function compile(_plan: unknown, _config: CompilerConfig): string {
  throw new CompileError("INTERNAL", "", "compile() is not implemented yet");
}
