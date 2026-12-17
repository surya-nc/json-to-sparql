/** README examples (phase 6): each **Input** JSON block compiles to exactly the **Output** SPARQL block after it. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compile } from "../src/index.js";
import { listGoldenCases, loadStore } from "./support/golden.js";

const README = readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const golden01 = listGoldenCases().find((g) => g.name === "01-medium-joins")!;

/** `**Input**` json block + `**Output**` sparql block pairs, in order. */
function readmeExamples(text: string): { input: string; output: string }[] {
  const pattern = /\*\*Input\*\*\n\n```json\n([\s\S]*?)```\n\n\*\*Output\*\*\n\n```sparql\n([\s\S]*?)```/g;
  return [...text.matchAll(pattern)].map((m) => ({ input: m[1]!, output: m[2]! }));
}

const examples = readmeExamples(README);

describe("README examples", () => {
  it("has three examples", () => {
    expect(examples).toHaveLength(3);
  });

  it.each(examples.map((e, i) => ({ ...e, n: i + 1 })))("example $n: output is the compiler's and it runs", ({ input, output }) => {
    const sparql = compile(JSON.parse(input), golden01.config);
    expect(`${sparql}\n`).toBe(output);
    const rows = loadStore(golden01.kg).query(sparql) as unknown[];
    expect(rows.length).toBeGreaterThan(0);
  });
});
