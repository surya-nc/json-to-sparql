/** select, distinct, limit, offset, ask (SPEC §11), determinism (§12.2) and fail-closed behaviour. */
import { describe, expect, it } from "vitest";
import { listGoldenCases } from "../support/golden.js";
import { ask, BASE, expectCompileError, make, run, sparql } from "./helpers.js";

describe("select", () => {
  it("projects in the listed order: nodes, fields, dotted refs", () => {
    const text = sparql(make(BASE, (p) => (p.select = ["o.order_date", "customer_name", "o"])));
    expect(text).toContain("SELECT ?o_order_date ?customer_name ?o WHERE {");
  });

  it("distinct", () => {
    const plan = make(BASE, (p) => (p.distinct = true));
    expect(sparql(plan)).toContain("SELECT DISTINCT ?customer_name WHERE {");
    expect(run(plan)).toHaveLength(3);
    expect(run(BASE)).toHaveLength(7);
  });

  it("limit and offset", () => {
    const plan = make(BASE, (p) => {
      p.select = ["o"];
      p.order_by = [{ by: "o", dir: "asc" }];
      p.limit = 2;
      p.offset = 1;
    });
    const text = sparql(plan);
    expect(text).toMatch(/\nOFFSET 1\nLIMIT 2$/);
    expect(run(plan)).toEqual([{ o: "http://example.org/data/order/O2" }, { o: "http://example.org/data/order/O3" }]);
  });

  it("offset 0 is kept", () => {
    expect(sparql(make(BASE, (p) => (p.offset = 0)))).toMatch(/\nOFFSET 0$/);
  });
});

describe("ask", () => {
  const ASK = make(BASE, (p) => {
    p.query_type = "ask";
    delete p.select;
  });

  it("compiles to ASK WHERE", () => {
    expect(sparql(ASK)).toMatch(/^PREFIX[^\n]*\n(PREFIX[^\n]*\n)*ASK WHERE \{/);
  });

  it("true when a match exists, false otherwise", () => {
    const named = (name: string) =>
      make(ASK, (p) => (p.filters = { cmp: "=", left: { ref: "customer_name" }, right: { value: name, type: "string" } }));
    expect(ask(named("Meera"))).toBe(true);
    expect(ask(named("Nobody"))).toBe(false);
  });
});

describe("guarantees", () => {
  it("is deterministic: compiling twice gives byte-identical text", () => {
    for (const g of listGoldenCases().filter((x) => x.name === "01-medium-joins")) {
      expect(sparql(g.input, g.config)).toBe(sparql(structuredClone(g.input), structuredClone(g.config)));
    }
    const plan = make(BASE, (p) => (p.filters = { is_set: { ref: "o.order_date" } }));
    expect(sparql(plan)).toBe(sparql(plan));
  });

  it("does not mutate its input", () => {
    const plan = structuredClone(BASE);
    sparql(plan);
    expect(plan).toEqual(BASE);
  });

  it("prints configured prefixes that are used, and nothing else", () => {
    const prefixes = (text: string) => text.split("\n").filter((l) => l.startsWith("PREFIX"));
    expect(prefixes(sparql(BASE))).toEqual(["PREFIX ex: <http://example.org/onto#>"]);
    const dated = make(BASE, (p) => (p.filters = { cmp: ">", left: { ref: "o.order_date" }, right: { value: "2024-01-01", type: "date" } }));
    expect(prefixes(sparql(dated))).toEqual([
      "PREFIX ex: <http://example.org/onto#>",
      "PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>",
    ]);
  });
});

describe("constructs of later phases fail closed", () => {
  it("computed", () => {
    expectCompileError(
      make(BASE, (p) => (p.computed = [{ as: "x", expr: { value: 1, type: "integer" } }])),
      "INTERNAL",
      "computed[0]",
    );
  });

  it("optional edge", () => {
    expectCompileError(make(BASE, (p) => (p.edges[0].optional = true)), "INTERNAL", "edges[0].optional");
  });

  it("optional field", () => {
    expectCompileError(make(BASE, (p) => (p.fields[0].optional = true)), "INTERNAL", "fields[0].optional");
  });

  it("exclude", () => {
    expectCompileError(
      make(BASE, (p) => (p.exclude = [{ nodes: [{ var: "x", class: "Order" }] }])),
      "INTERNAL",
      "exclude[0]",
    );
  });

  it("golden 02 (subplans) is not compiled yet", () => {
    const g = listGoldenCases().find((x) => x.name === "02-every-feature")!;
    expect(() => sparql(g.input, g.config)).toThrow(expect.objectContaining({ code: "INTERNAL" }));
  });
});
