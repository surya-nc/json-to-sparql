import { expect } from "vitest";
import { compile, CompileError, type CompileErrorCode } from "../../src/index.js";
import { listGoldenCases, loadStore, selectRows, type Row } from "../support/golden.js";

// Fixtures are plain JSON mutated per test, so they are loosely typed on purpose.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

/** Golden 01 provides a realistic config (name map) and knowledge graph. */
const golden01 = listGoldenCases().find((g) => g.name === "01-medium-joins")!;
export const CONFIG: Json = golden01.config;
export const KG = golden01.kg;

export const EX = "http://example.org/onto#";

/** Orders with their customer: the smallest useful plan. */
export const BASE: Json = {
  ir_version: "1.0",
  intent: "test",
  query_type: "select",
  nodes: [
    { var: "o", class: "Order" },
    { var: "c", class: "Customer" },
  ],
  edges: [{ from: "o", property: "customer", to: "c" }],
  fields: [{ as: "customer_name", ref: "c.name" }],
  select: ["customer_name"],
};

export function make(base: Json, mutate: (p: Json) => void): Json {
  const p = structuredClone(base);
  mutate(p);
  return p;
}

export function sparql(plan: Json, config: Json = CONFIG): string {
  return compile(plan, config);
}

/** The WHERE body lines (between the braces), trimmed. */
export function whereLines(text: string): string[] {
  const start = text.indexOf("WHERE {");
  const end = text.lastIndexOf("\n}");
  return text
    .slice(start + "WHERE {".length, end)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
}

/** Execute the compiled plan on golden 01's knowledge graph. */
export function run(plan: Json): Row[] {
  return selectRows(loadStore(KG), sparql(plan));
}

export function ask(plan: Json): boolean {
  const result = loadStore(KG).query(sparql(plan));
  if (typeof result !== "boolean") throw new Error("expected an ASK result");
  return result;
}

export function expectCompileError(plan: Json, code: CompileErrorCode, path: string): CompileError {
  try {
    sparql(plan);
  } catch (e) {
    if (!(e instanceof CompileError)) throw e;
    expect({ code: e.code, path: e.path }, e.message).toEqual({ code, path });
    return e;
  }
  throw new Error("expected compile() to throw");
}

/** Whitespace collapsed to single spaces, for asserting on multi-line SPARQL. */
export function flat(text: string): string {
  return text.replace(/\s+/g, " ");
}

// ---------------------------------------------------------------------------
// Golden 02 (employees, phones, deliveries, returns) for optional/computed/exclude tests
// ---------------------------------------------------------------------------

const golden02 = listGoldenCases().find((g) => g.name === "02-every-feature")!;
export const CONFIG2: Json = golden02.config;
export const KG2 = golden02.kg;

/** Customers with their name. */
export const CUSTOMERS: Json = {
  ir_version: "1.0",
  intent: "test",
  query_type: "select",
  nodes: [{ var: "c", class: "Customer" }],
  fields: [{ as: "customer_name", ref: "c.name" }],
  select: ["customer_name"],
};

export function sparql2(plan: Json): string {
  return compile(plan, CONFIG2);
}

export function run2(plan: Json): Row[] {
  return selectRows(loadStore(KG2), sparql2(plan));
}

export function expectCompileError2(plan: Json, code: CompileErrorCode, path: string): CompileError {
  try {
    sparql2(plan);
  } catch (e) {
    if (!(e instanceof CompileError)) throw e;
    expect({ code: e.code, path: e.path }, e.message).toEqual({ code, path });
    return e;
  }
  throw new Error("expected compile() to throw");
}

/** Rows as a sorted list of JSON strings, for order-insensitive comparison. */
export function rowSet(rows: Row[]): string[] {
  return rows.map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).sort()))).sort();
}
