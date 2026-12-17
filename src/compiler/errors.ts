/** Error codes from SPEC §13, plus INTERNAL for compiler bugs (SPEC §12.4). */
export const ERROR_CODES = [
  "SCHEMA",
  "UNSUPPORTED",
  "UNRESOLVED",
  "UNKNOWN_NAME",
  "UNKNOWN_REF",
  "DUPLICATE",
  "GROUPING",
  "AGG_SCOPE",
  "JOIN",
  "ASK_SHAPE",
  "OPTIONAL_SCOPE",
  "INTERNAL",
] as const;

export type CompileErrorCode = (typeof ERROR_CODES)[number];

/**
 * The only error the compiler throws. `path` points into the input JSON
 * (e.g. `subplans[1].plan.edges[0].to`) so Team 1 can fix it.
 */
export class CompileError extends Error {
  override readonly name = "CompileError";
  readonly code: CompileErrorCode;
  readonly path: string;

  constructor(code: CompileErrorCode, path: string, message: string) {
    super(message);
    this.code = code;
    this.path = path;
  }

  toJSON(): { code: CompileErrorCode; path: string; message: string } {
    return { code: this.code, path: this.path, message: this.message };
  }
}
