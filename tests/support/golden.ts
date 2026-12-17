import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "oxigraph";
import type { CompilerConfig } from "../../src/types.js";

export const GOLDEN_DIR = fileURLToPath(new URL("../golden/", import.meta.url));

/** One result row: variable name → lexical value. Unbound variables are absent. */
export type Row = Record<string, string>;

export interface GoldenCase {
  name: string;
  dir: string;
  /** Raw input.json (unvalidated — the compiler validates it). */
  input: unknown;
  config: CompilerConfig;
  kg: string;
  expectedQuery: string;
  expectedRows: Row[];
  /** SPEC §14: row order is significant when the plan has `order_by`. */
  ordered: boolean;
}

function readText(dir: string, file: string): string {
  return readFileSync(join(dir, file), "utf8");
}

function readJson(dir: string, file: string): unknown {
  return JSON.parse(readText(dir, file)) as unknown;
}

function hasOrderBy(input: unknown): boolean {
  if (typeof input !== "object" || input === null) return false;
  const orderBy = (input as { order_by?: unknown }).order_by;
  return Array.isArray(orderBy) && orderBy.length > 0;
}

/** Every folder under tests/golden/, sorted by name. */
export function listGoldenCases(): GoldenCase[] {
  return readdirSync(GOLDEN_DIR)
    .filter((entry) => statSync(join(GOLDEN_DIR, entry)).isDirectory())
    .sort()
    .map((name) => {
      const dir = join(GOLDEN_DIR, name);
      const input = readJson(dir, "input.json");
      return {
        name,
        dir,
        input,
        config: readJson(dir, "compiler-config.json") as CompilerConfig,
        kg: readText(dir, "kg.ttl"),
        expectedQuery: readText(dir, "expected.rq"),
        expectedRows: readJson(dir, "expected-results.json") as Row[],
        ordered: hasOrderBy(input),
      };
    });
}

/** A fresh in-memory store holding the Turtle graph. */
export function loadStore(turtle: string): Store {
  const store = new Store();
  store.load(turtle, { format: "text/turtle" });
  return store;
}

/** Run a SELECT query and return its rows as lexical values. */
export function selectRows(store: Store, query: string): Row[] {
  const result = store.query(query);
  if (!Array.isArray(result)) {
    throw new Error(`expected SELECT solutions, got ${typeof result}`);
  }
  return result.map((solution) => {
    if (!(solution instanceof Map)) {
      throw new Error("expected SELECT solutions, got CONSTRUCT/DESCRIBE quads");
    }
    const row: Row = {};
    for (const [variable, term] of solution) {
      row[variable] = term.value;
    }
    return row;
  });
}

/** Key-sorted copy, so rows compare independently of binding order. */
function canonicalRow(row: Row): Row {
  const out: Row = {};
  for (const key of Object.keys(row).sort()) {
    const value = row[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Rows ready for `toEqual`: canonical keys, and sorted unless order matters. */
export function normalizeRows(rows: Row[], ordered: boolean): Row[] {
  const canonical = rows.map(canonicalRow);
  if (ordered) return canonical;
  return canonical
    .map((row) => ({ row, key: JSON.stringify(row) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ row }) => row);
}
