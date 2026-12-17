/**
 * Property-based tests (phase 6): random valid plans over the golden name maps must compile,
 * re-parse, run on kg.ttl without error and compile deterministically; random breakage of
 * those plans must fail closed (a CompileError with a real path, never a crash).
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { compile, CompileError } from "../src/index.js";
import { listGoldenCases, loadStore } from "./support/golden.js";
import { pathResolves } from "./support/paths.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type Gen = fc.GeneratorValue;

interface Names {
  classes: string[];
  properties: string[];
  values: string[];
}

const RUNS = 200;
const SEED = 20261217;

// ---------------------------------------------------------------------------
// Random choices
// ---------------------------------------------------------------------------

/** Uniform (fast-check biases towards small values by default, which would skew every `chance`). */
const uniform = (min: number, max: number): fc.Arbitrary<number> => fc.noBias(fc.integer({ min, max }));
const int = (g: Gen, min: number, max: number): number => g(uniform, min, max);
const chance = (g: Gen, p: number): boolean => int(g, 0, 99) < p * 100;
const pick = <T>(g: Gen, items: readonly T[]): T => items[int(g, 0, items.length - 1)]!;

function subset<T>(g: Gen, items: readonly T[], min = 1, max = 3): T[] {
  const pool = [...items];
  const out: T[] = [];
  const n = Math.min(pool.length, int(g, min, max));
  while (out.length < n) out.push(pool.splice(int(g, 0, pool.length - 1), 1)[0]!);
  return out;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** Strings that stress escaping: quotes, backslashes, newlines, non-ASCII. */
const NASTY = ["a", "Mumbai", 'say "hi"', "back\\slash", "line\nbreak", "tab\tx", "café ✓", "it's", "{}?*", ""];

function literal(g: Gen, names: Names): Json {
  switch (pick(g, ["string", "integer", "decimal", "boolean", "date", "datetime", "enum"] as const)) {
    case "string":
      return { value: pick(g, NASTY), type: "string" };
    case "integer":
      return { value: g(fc.integer, { min: -1e9, max: 1e9 }), type: "integer" };
    case "decimal":
      return { value: pick(g, [0, 0.5, -2.25, 1234.5678, 1e-7, 3e21, 0.1 + 0.2]), type: "decimal" };
    case "boolean":
      return { value: chance(g, 0.5), type: "boolean" };
    case "date":
      return { value: `${int(g, 1900, 2030)}-${pad(int(g, 1, 12))}-${pad(int(g, 1, 28))}`, type: "date" };
    case "datetime": {
      const zone = pick(g, ["", "Z", "+05:30", "-08:00"]);
      return { value: `2024-${pad(int(g, 1, 12))}-${pad(int(g, 1, 28))}T${pad(int(g, 0, 23))}:${pad(int(g, 0, 59))}:00${zone}`, type: "datetime" };
    }
    case "enum":
      return { value: pick(g, names.values), type: "enum" };
  }
}

const operand = (g: Gen, refs: string[], names: Names): Json =>
  refs.length > 0 && chance(g, 0.6) ? { ref: pick(g, refs) } : literal(g, names);

/** `noIsSet`: names is_set may not test (aggregate values: AGG_SCOPE, SPEC §13.1). */
function condition(g: Gen, refs: string[], names: Names, depth = 2, noIsSet: string[] = []): Json {
  const settable = refs.filter((r) => !noIsSet.includes(r));
  const kinds = ["cmp", "in", "match", "is_set", ...(depth > 0 ? ["and", "or", "not"] : [])];
  switch (refs.length === 0 ? "cmp" : pick(g, kinds)) {
    case "and":
    case "or": {
      const key = chance(g, 0.5) ? "and" : "or";
      return { [key]: Array.from({ length: int(g, 1, 3) }, () => condition(g, refs, names, depth - 1, noIsSet)) };
    }
    case "not":
      return { not: condition(g, refs, names, depth - 1, noIsSet) };
    case "in":
      return { in: operand(g, refs, names), values: Array.from({ length: int(g, 1, 3) }, () => literal(g, names)) };
    case "match": {
      const match = pick(g, ["contains", "starts_with", "ends_with", "regex"]);
      const value = match === "regex" ? pick(g, ["^a", "an$", "[a-z]+", "R.v"]) : pick(g, NASTY);
      return { match, left: operand(g, refs, names), value, ...(chance(g, 0.5) && { ignore_case: chance(g, 0.5) }) };
    }
    case "is_set":
      if (settable.length === 0) return condition(g, refs, names, 0, noIsSet);
      return { is_set: { ref: pick(g, settable) } };
    default:
      return { cmp: pick(g, ["=", "!=", "<", "<=", ">", ">="]), left: operand(g, refs, names), right: operand(g, refs, names) };
  }
}

function expression(g: Gen, refs: string[], names: Names, depth = 2, noIsSet: string[] = []): Json {
  const kind = depth === 0 ? "operand" : pick(g, ["operand", "arith", "fn", "fn", "if"]);
  const sub = (): Json => expression(g, refs, names, depth - 1, noIsSet);
  switch (kind) {
    case "arith":
      return { op: pick(g, ["+", "-", "*", "/"]), left: sub(), right: sub() };
    case "fn": {
      const fn = pick(g, ["year", "month", "day", "days_between", "lower", "upper", "length", "round", "abs", "coalesce", "now"]);
      const arity = fn === "now" ? 0 : fn === "days_between" ? 2 : fn === "coalesce" ? int(g, 1, 3) : 1;
      return { fn, args: Array.from({ length: arity }, sub) };
    }
    case "if":
      return { fn: "if", cond: condition(g, refs, names, 1, noIsSet), then: sub(), ...(chance(g, 0.5) && { else: sub() }) };
    default:
      return operand(g, refs, names);
  }
}

// ---------------------------------------------------------------------------
// Plan bodies
// ---------------------------------------------------------------------------

interface Patterns {
  nodes: Json[];
  edges: Json[];
  fields: Json[];
  /** nodes outside optional groups: dotted refs and outside edges may use them */
  plain: string[];
  /** row-level names: nodes and fields */
  rowNames: string[];
}

/** Nodes as a tree (each node has one incoming tree edge, so any of them may be optional), plus extra edges. */
function patterns(g: Gen, names: Names, prefix: string, maxNodes = 4): Patterns {
  const vars = Array.from({ length: int(g, 1, maxNodes) }, (_, i) => `${prefix}n${i}`);
  const inGroup = new Set<string>();
  const nodes = vars.map((v) => ({
    var: v,
    class: pick(g, names.classes),
    ...(chance(g, 0.15) && { pin: subset(g, ["http://example.org/data/customer/C1", "http://example.org/data/customer/C2", "http://example.org/data/order/O2", "http://example.org/data/none"], 1, 2) }),
  }));
  const edges: Json[] = [];
  vars.slice(1).forEach((to, i) => {
    const from = pick(g, vars.slice(0, i + 1));
    const optional = chance(g, 0.25);
    if (optional || inGroup.has(from)) inGroup.add(to);
    edges.push({ from, property: pick(g, names.properties), to, ...(optional && { optional: true }) });
  });
  const plain = vars.filter((v) => !inGroup.has(v));
  if (chance(g, 0.35)) {
    const values = subset(g, names.values, 1, 3);
    edges.push({ from: pick(g, vars), property: pick(g, names.properties), to_value: values.length === 1 && chance(g, 0.5) ? values[0] : values });
  }
  if (plain.length > 1 && chance(g, 0.2)) {
    // correlation: a second incoming edge to a required node, from anywhere
    edges.push({ from: pick(g, vars), property: pick(g, names.properties), to: pick(g, plain.slice(1)) });
  }
  const fields = Array.from({ length: int(g, 0, 3) }, (_, i) => ({
    as: `${prefix}f${i}`,
    ref: `${pick(g, vars)}.${pick(g, names.properties)}`,
    ...(chance(g, 0.3) && { optional: true }),
  }));
  return { nodes, edges, fields, plain, rowNames: [...vars, ...fields.map((f) => f.as)] };
}

const dotted = (g: Gen, p: Patterns, names: Names, n: number): string[] =>
  p.plain.length === 0 ? [] : Array.from({ length: n }, () => `${pick(g, p.plain)}.${pick(g, names.properties)}`);

interface Body {
  body: Json;
  /** names this body exports (its select) */
  select: string[];
  /** row-level names usable as join variables */
  rowNames: string[];
}

type Shape = "rows" | "grouped" | "single" | "ask";

function body(g: Gen, names: Names, shape: Shape, outside: string[] = [], allowExclude = true): Body {
  const p = patterns(g, names, "");
  const out: Json = { nodes: p.nodes };
  if (p.edges.length) out.edges = p.edges;
  if (p.fields.length) out.fields = p.fields;
  const rowNames = [...p.rowNames, ...outside];
  const refs = (): string[] => [...rowNames, ...dotted(g, p, names, 2)];

  // row-level computed (may use earlier computed)
  const computed: Json[] = [];
  for (let i = 0; i < int(g, 0, 2); i++) {
    computed.push({ as: `k${i}`, expr: expression(g, refs(), names) });
    rowNames.push(`k${i}`);
  }
  if (chance(g, 0.6)) out.filters = condition(g, refs(), names);

  if (allowExclude && chance(g, 0.3)) {
    out.exclude = Array.from({ length: int(g, 1, 2) }, (_, b) => {
      const local = patterns(g, names, `x${b}_`, 2);
      const anchor = p.plain.length > 0 ? pick(g, p.plain) : undefined;
      const block: Json = { nodes: local.nodes };
      const edges = [...local.edges];
      if (anchor !== undefined) {
        edges.push(chance(g, 0.5)
          ? { from: local.nodes[0].var, property: pick(g, names.properties), to: anchor }
          : { from: anchor, property: pick(g, names.properties), to: local.nodes[0].var });
      }
      if (edges.length) block.edges = edges;
      if (local.fields.length) block.fields = local.fields;
      if (chance(g, 0.5)) block.filters = condition(g, [...local.rowNames, ...dotted(g, local, names, 1), ...refs()], names, 1);
      return block;
    });
  }

  let select: string[];
  if (shape === "grouped" || shape === "single" || (shape === "rows" && chance(g, 0.35))) {
    const groupBy = shape === "single" ? [] : subset(g, rowNames, 1, 2);
    if (groupBy.length) out.group_by = groupBy;
    const aggregates = Array.from({ length: int(g, 1, 2) }, (_, i) => {
      const fn = pick(g, ["count", "sum", "avg", "min", "max"]);
      const omitOf = fn === "count" && chance(g, 0.3);
      return { as: `a${i}`, fn, ...(!omitOf && { of: pick(g, refs()) }), ...(chance(g, 0.4) && { distinct: true }) };
    });
    out.aggregates = aggregates;
    const aggNames = aggregates.map((a) => a.as);
    if (chance(g, 0.4)) {
      // must use an aggregate to be post-aggregate
      computed.push({ as: "post", expr: { fn: "coalesce", args: [{ ref: pick(g, aggNames) }, expression(g, aggNames, names, 2, aggNames)] } });
      aggNames.push("post");
    }
    if (chance(g, 0.4)) out.having = condition(g, [...aggNames, ...groupBy], names, 2, aggNames);
    select = subset(g, [...groupBy, ...aggNames], 1, 3);
    if (chance(g, 0.4)) out.order_by = subset(g, [...groupBy, ...aggNames], 1, 2).map((by) => ({ by, dir: pick(g, ["asc", "desc"]) }));
  } else {
    select = shape === "ask" ? [] : subset(g, rowNames, 1, 3);
    if (shape !== "ask" && chance(g, 0.4)) out.order_by = subset(g, refs(), 1, 2).map((by) => ({ by, dir: pick(g, ["asc", "desc"]) }));
    if (chance(g, 0.3)) out.distinct = true;
  }
  if (computed.length) out.computed = computed;
  if (shape !== "ask") {
    out.select = select;
    if (chance(g, 0.3)) out.limit = int(g, 1, 20);
  }
  if (chance(g, 0.2)) out.offset = int(g, 0, 5);
  return { body: out, select, rowNames };
}

interface Generated {
  plan: Json;
  /** expected projected column names (select queries) */
  columns: string[];
}

function plan(g: Gen, names: Names): Generated {
  const ask = chance(g, 0.1);
  // subplans first: their outputs are names the main body may use
  const subplans: Json[] = [];
  const outputs: string[] = [];
  const column = new Map<string, string>();
  const subCount = chance(g, 0.35) ? int(g, 1, 2) : 0;
  const pending: { name: string; inner: Body; single: boolean }[] = [];
  for (let s = 0; s < subCount; s++) {
    const name = `s${s}`;
    const single = chance(g, 0.4);
    pending.push({ name, single, inner: body(g, names, single ? "single" : chance(g, 0.7) ? "grouped" : "rows") });
  }

  // join variables of the main body must exist before it is generated: the main body always has n0
  for (const { name, inner, single } of pending) {
    const join: Json = { on: [] as Json[] };
    if (!single) {
      // join on a selected inner name that is row-level
      const candidates = inner.select.filter((n) => inner.rowNames.includes(n));
      const innerName = candidates.length > 0 ? pick(g, candidates) : undefined;
      if (innerName === undefined) {
        // no row-level export: export n0 and join on it
        inner.body.select = [...inner.body.select, "n0"];
        if (inner.body.group_by) inner.body.group_by = [...new Set([...inner.body.group_by, "n0"])];
        inner.select.push("n0");
        join.on.push({ outer: "n0", inner: "n0" });
      } else {
        join.on.push({ outer: "n0", inner: innerName });
      }
      join.mode = pick(g, ["inner", "optional"]);
    }
    subplans.push({ name, plan: inner.body, join });
    for (const e of inner.select) {
      const joinedAs = join.on.find((pair: Json) => pair.inner === e)?.outer;
      outputs.push(`${name}.${e}`);
      column.set(`${name}.${e}`, joinedAs ?? `${name}__${e}`);
    }
  }

  const main = body(g, names, ask ? "ask" : "rows", outputs);
  // an exported join variable is the outer variable: keep one select name per column (SPEC §13.1)
  if (!ask) {
    const seen = new Set<string>();
    main.body.select = main.body.select.filter((n: string) => {
      const variable = column.get(n) ?? n;
      return seen.has(variable) ? false : (seen.add(variable), true);
    });
    main.select = main.body.select;
  }
  if (subplans.length) main.body.subplans = subplans;
  // when the main body aggregates, any selected subplan output must be grouped
  if (main.body.aggregates && !ask && outputs.length && chance(g, 0.5)) {
    const extra = pick(g, outputs);
    main.body.group_by = [...new Set([...(main.body.group_by ?? []), extra])];
    const taken = new Set(main.body.select.map((n: string) => column.get(n) ?? n));
    if (!taken.has(column.get(extra) ?? extra)) main.body.select.push(extra);
    main.select = main.body.select;
  }
  const out = { ir_version: "1.0", intent: "property test", query_type: ask ? "ask" : "select", ...main.body };
  // main body key order: SPEC §1 (cosmetic; JSON objects are unordered)
  return { plan: out, columns: ask ? [] : main.body.select.map((n: string) => column.get(n) ?? n) };
}

// ---------------------------------------------------------------------------
// Breaking valid plans
// ---------------------------------------------------------------------------

function mutate(g: Gen, input: Json, names: Names): Json {
  const copy = structuredClone(input);
  const slots: { parent: Json; key: string | number }[] = [];
  (function visit(value: Json): void {
    if (value === null || typeof value !== "object") return;
    for (const key of Array.isArray(value) ? value.keys() : Object.keys(value)) {
      slots.push({ parent: value, key });
      visit(value[key]);
    }
  })(copy);
  const { parent, key } = pick(g, slots);
  const junk = [null, 0, -1, 1.5, "", "x", "n0", "s0.zz", "n0.name", "Zzz", [], {}, { ref: "n0" }, true, pick(g, names.values), pick(g, names.properties)];
  switch (pick(g, ["delete", "replace", "replace", "duplicate"])) {
    case "delete":
      if (Array.isArray(parent)) parent.splice(key as number, 1);
      else delete parent[key];
      break;
    case "duplicate":
      if (Array.isArray(parent)) parent.push(structuredClone(parent[key as number]));
      else parent[key] = structuredClone(parent);
      break;
    default:
      parent[key] = pick(g, junk);
  }
  return copy;
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

describe.each(listGoldenCases())("properties on $name", (golden) => {
  const names: Names = {
    classes: Object.keys(golden.config.names.classes),
    properties: Object.keys(golden.config.names.properties),
    values: Object.keys(golden.config.names.values),
  };
  const store = loadStore(golden.kg);
  const generated = fc.gen().map((g) => plan(g, names));

  it("valid plans compile deterministically and run on kg.ttl", { timeout: 120_000 }, async () => {
    await fc.assert(
      fc.property(generated, ({ plan: input, columns }) => {
        const sparql = compile(input, golden.config);
        expect(compile(structuredClone(input), golden.config)).toBe(sparql);
        const result = store.query(sparql);
        if (input.query_type === "ask") {
          expect(typeof result).toBe("boolean");
          return;
        }
        expect(Array.isArray(result)).toBe(true);
        for (const row of result as Map<string, unknown>[]) {
          for (const key of row.keys()) expect(columns).toContain(key);
        }
      }),
      { numRuns: RUNS, seed: SEED },
    );
  });

  it("broken plans fail closed: a CompileError at a real path, or a query that runs", { timeout: 120_000 }, async () => {
    await fc.assert(
      fc.property(generated, fc.gen(), ({ plan: valid }, g) => {
        const input = mutate(g, valid, names);
        let sparql: string;
        try {
          sparql = compile(input, golden.config);
        } catch (e) {
          expect(e).toBeInstanceOf(CompileError);
          const err = e as CompileError;
          expect(err.code, err.message).not.toBe("INTERNAL");
          expect(pathResolves(err.path, input, golden.config), `${err.code} at '${err.path}': ${err.message}`).toBe(true);
          return;
        }
        store.query(sparql);
      }),
      { numRuns: RUNS * 2, seed: SEED },
    );
  });
});
