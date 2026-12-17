/**
 * Packaging smoke test (phase 6): build dist/ the way `npm run build` does, import the package
 * entry point from package.json and compile every golden with it.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { listGoldenCases } from "./support/golden.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

// Loaded at run time: dist/ does not exist before the build, so it cannot be a static import.
let lib: {
  compile: (plan: unknown, config: unknown) => string;
  CompileError: new (...args: never[]) => Error & { code: string; path: string };
};

beforeAll(async () => {
  rmSync(new URL("../dist", import.meta.url), { recursive: true, force: true });
  execFileSync(process.execPath, [fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url)), "-p", "tsconfig.build.json"], {
    cwd: ROOT,
    stdio: "pipe",
  });
  lib = await import(pathToFileURL(`${ROOT}/${pkg.exports["."].import}`).href);
}, 120_000);

describe("built package (dist/)", () => {
  it("exports compile and CompileError, and its types", () => {
    expect(typeof lib.compile).toBe("function");
    expect(typeof lib.CompileError).toBe("function");
    expect(readFileSync(`${ROOT}/${pkg.exports["."].types}`, "utf8")).toContain("export declare function compile");
  });

  it.each(listGoldenCases())("compiles $name exactly like the sources (actual.rq)", (golden) => {
    expect(lib.compile(golden.input, golden.config)).toBe(readFileSync(`${golden.dir}/actual.rq`, "utf8"));
  });

  it("throws its CompileError for bad input", () => {
    expect(() => lib.compile({}, {})).toThrow(lib.CompileError);
  });
});
