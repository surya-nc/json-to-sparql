/**
 * Error message audit (phase 6): every CompileError site in check.ts is triggered at least once,
 * and every error names a real JSON path and says how to fix the input.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compile, CompileError, type CompileErrorCode } from "../../src/index.js";
import { pathResolves } from "../support/paths.js";
import { BASE, CONFIG, make, type Json } from "./helpers.js";

const CHECK_SOURCE = new URL("../../src/compiler/check.ts", import.meta.url);

/** A message says how to fix the input when it contains one of these words. */
const FIX_HINT =
  /\b(add|remove|rename|use|declare|define|fix|expected|needs?|must|make|break|delete|resolve|join|list|only|may not|did you mean|nothing to compile)\b/i;

/** Per customer: number of orders (joined on c). */
const SUBPLAN: Json = {
  name: "s",
  plan: {
    nodes: [
      { var: "c", class: "Customer" },
      { var: "o", class: "Order" },
    ],
    edges: [{ from: "o", property: "customer", to: "c" }],
    group_by: ["c"],
    aggregates: [{ as: "n", fn: "count", of: "o" }],
    select: ["c", "n"],
  },
  join: { on: [{ outer: "c", inner: "c" }], mode: "optional" },
};
const withSubplan = (mutate: (s: Json) => void = () => {}): Json => make(BASE, (p) => (p.subplans = [make(SUBPLAN, mutate)]));

interface Case {
  name: string;
  code: CompileErrorCode;
  input: Json;
  config?: Json;
}

const CASES: Case[] = [
  // C1 schema (one per rewritten ajv keyword is enough: all go through schemaError)
  { name: "wrong type", code: "SCHEMA", input: make(BASE, (p) => (p.nodes[0].var = 5)) },
  { name: "missing key", code: "SCHEMA", input: make(BASE, (p) => delete p.select) },
  { name: "unknown key", code: "SCHEMA", input: make(BASE, (p) => (p.colour = "red")) },
  { name: "enum", code: "SCHEMA", input: make(BASE, (p) => (p.filters = { cmp: "==", left: { ref: "o" }, right: { ref: "o" } })) },
  {
    name: "impossible date",
    code: "SCHEMA",
    input: make(BASE, (p) => (p.filters = { cmp: "=", left: { ref: "o" }, right: { value: "2023-02-29", type: "date" } })),
  },
  { name: "config: unknown dialect", code: "SCHEMA", input: BASE, config: make(CONFIG, (c) => (c.dialect = "virtuoso")) },
  // C2, C3, C10
  { name: "unsupported", code: "UNSUPPORTED", input: { unsupported: "needs window functions" } },
  { name: "pin_mentions", code: "UNRESOLVED", input: make(BASE, (p) => (p.nodes[1].pin_mentions = ["Mumbai"])) },
  { name: "ask with select", code: "ASK_SHAPE", input: make(BASE, (p) => (p.query_type = "ask")) },
  // C4
  { name: "unknown class, close name", code: "UNKNOWN_NAME", input: make(BASE, (p) => (p.nodes[1].class = "Custmer")) },
  { name: "unknown property, no close name", code: "UNKNOWN_NAME", input: make(BASE, (p) => (p.edges[0].property = "zzz")) },
  // C5
  { name: "unknown reference", code: "UNKNOWN_REF", input: make(BASE, (p) => (p.select = ["nope"])) },
  { name: "dotted ref on unknown node", code: "UNKNOWN_REF", input: make(BASE, (p) => (p.filters = { is_set: { ref: "zz.name" } })) },
  { name: "edge to unknown node", code: "UNKNOWN_REF", input: make(BASE, (p) => (p.edges[0].to = "zz")) },
  {
    name: "computed used before it is defined",
    code: "UNKNOWN_REF",
    input: make(BASE, (p) => {
      p.computed = [
        { as: "a", expr: { ref: "b" } },
        { as: "b", expr: { ref: "o" } },
      ];
    }),
  },
  { name: "subplan does not export", code: "UNKNOWN_REF", input: make(withSubplan(), (p) => (p.select = ["s.zz"])) },
  // C6
  { name: "duplicate node", code: "DUPLICATE", input: make(BASE, (p) => (p.nodes[1].var = "o")) },
  {
    name: "exclude-local name clashes",
    code: "DUPLICATE",
    input: make(BASE, (p) => (p.exclude = [{ nodes: [{ var: "c", class: "City" }] }])),
  },
  { name: "identifier in a subplan's variable space", code: "DUPLICATE", input: make(withSubplan(), (p) => (p.fields[0].as = "s__name")) },
  {
    name: "two dotted refs, one variable",
    code: "DUPLICATE",
    // o.order_date and o_order.date both want ?o_order_date
    config: make(CONFIG, (c) => (c.names.properties.date = "http://example.org/onto#date")),
    input: make(BASE, (p) => {
      p.nodes.push({ var: "o_order", class: "Order" });
      p.filters = { and: [{ is_set: { ref: "o.order_date" } }, { is_set: { ref: "o_order.date" } }] };
    }),
  },
  {
    name: "dotted ref variable is an identifier",
    code: "DUPLICATE",
    input: make(BASE, (p) => {
      p.fields.push({ as: "o_order_date", ref: "o.status" });
      p.filters = { is_set: { ref: "o.order_date" } };
    }),
  },
  {
    name: "dotted ref variable in a subplan's space",
    code: "DUPLICATE",
    input: make(withSubplan(), (p) => {
      p.nodes.push({ var: "s_", class: "City" });
      p.filters = { is_set: { ref: "s_.name" } };
    }),
  },
  // C11
  {
    name: "optional node reached twice",
    code: "OPTIONAL_SCOPE",
    input: make(BASE, (p) => {
      p.nodes.push({ var: "k", class: "City" });
      p.edges.push({ from: "c", property: "city", to: "k", optional: true }, { from: "o", property: "city", to: "k" });
    }),
  },
  {
    name: "optional edge from a block to an outer node",
    code: "OPTIONAL_SCOPE",
    input: make(BASE, (p) => {
      p.exclude = [{ nodes: [{ var: "k", class: "City" }], edges: [{ from: "k", property: "located_in", to: "c", optional: true }] }];
    }),
  },
  {
    name: "dotted ref into an optional group",
    code: "OPTIONAL_SCOPE",
    input: make(BASE, (p) => {
      p.nodes.push({ var: "k", class: "City" });
      p.edges.push({ from: "c", property: "city", to: "k", optional: true });
      p.filters = { is_set: { ref: "k.name" } };
    }),
  },
  // C9
  {
    name: "join.on [] not single-row",
    code: "JOIN",
    input: withSubplan((s) => {
      s.join = { on: [] };
    }),
  },
  { name: "bad outer join variable", code: "JOIN", input: withSubplan((s) => (s.join.on[0].outer = "zz")) },
  { name: "bad inner join variable", code: "JOIN", input: withSubplan((s) => (s.join.on[0].inner = "o")) },
  {
    name: "outer used twice",
    code: "JOIN",
    input: withSubplan((s) => {
      s.plan.select.push("o");
      s.join.on.push({ outer: "c", inner: "o" });
    }),
  },
  {
    name: "inner used twice",
    code: "JOIN",
    input: withSubplan((s) => s.join.on.push({ outer: "customer_name", inner: "c" })),
  },
  {
    name: "join variable selected twice",
    code: "DUPLICATE",
    input: make(withSubplan(), (p) => (p.select = ["c", "s.c"])),
  },
  // C8, C7
  {
    name: "is_set on an aggregate",
    code: "AGG_SCOPE",
    input: make(BASE, (p) => {
      p.group_by = ["customer_name"];
      p.aggregates = [{ as: "n", fn: "count", of: "o" }];
      p.having = { is_set: { ref: "n" } };
      p.select = ["customer_name", "n"];
    }),
  },
  {
    name: "aggregate in filters",
    code: "AGG_SCOPE",
    input: make(BASE, (p) => {
      p.group_by = ["customer_name"];
      p.aggregates = [{ as: "n", fn: "count", of: "o" }];
      p.filters = { cmp: ">", left: { ref: "n" }, right: { value: 1, type: "integer" } };
    }),
  },
  {
    name: "selected field missing from group_by",
    code: "GROUPING",
    input: make(BASE, (p) => {
      p.aggregates = [{ as: "n", fn: "count", of: "o" }];
      p.select = ["customer_name", "n"];
    }),
  },
];

function caught(c: Case): CompileError {
  try {
    compile(c.input, c.config ?? CONFIG);
  } catch (e) {
    if (e instanceof CompileError) return e;
    throw e;
  }
  throw new Error(`${c.name}: expected a CompileError`);
}

/** Line in check.ts where the error was constructed. */
function siteLine(e: CompileError): number | undefined {
  const frame = e.stack?.split("\n").find((l) => /[\\/]check\.ts:\d+/.test(l));
  return frame ? Number(/check\.ts:(\d+)/.exec(frame)![1]) : undefined;
}

describe("error messages", () => {
  it.each(CASES)("$name → $code, at a real path, with a fix hint", (c) => {
    const e = caught(c);
    expect({ code: e.code, message: e.message }).toMatchObject({ code: c.code });
    expect(e.path, e.message).not.toBe("");
    expect(pathResolves(e.path, c.input, c.config ?? CONFIG), `path '${e.path}'`).toBe(true);
    expect(e.message, e.path).toMatch(FIX_HINT);
  });

  it("covers every CompileError site in check.ts", () => {
    const sites = readFileSync(CHECK_SOURCE, "utf8")
      .split("\n")
      .flatMap((line, i) => (line.includes("new CompileError(") ? [i + 1] : []));
    const reached = new Set(CASES.map((c) => siteLine(caught(c))));
    expect(sites.filter((line) => !reached.has(line))).toEqual([]);
  });

  it("toString carries code and path", () => {
    const e = caught(CASES[0]!);
    expect(String(e)).toBe(`SCHEMA at nodes[0].var: ${e.message}`);
  });

  it("unexpected crashes become INTERNAL errors that say they are compiler bugs", () => {
    const hostile = make(BASE, () => {});
    Object.defineProperty(hostile, "nodes", {
      get() {
        throw new RangeError("boom");
      },
      enumerable: true,
    });
    try {
      compile(hostile, CONFIG);
      throw new Error("expected a CompileError");
    } catch (e) {
      expect(e).toBeInstanceOf(CompileError);
      expect((e as CompileError).code).toBe("INTERNAL");
      expect((e as CompileError).message).toContain("compiler bug");
    }
  });
});
