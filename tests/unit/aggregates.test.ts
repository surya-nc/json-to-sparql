/** group_by, aggregates, having and order_by over aggregates (SPEC §9, §11). */
import { describe, expect, it } from "vitest";
import { normalizeRows } from "../support/golden.js";
import { BASE, expectCompileError, make, run, sparql, type Json } from "./helpers.js";

/** Orders per customer. */
const GROUPED: Json = make(BASE, (p) => {
  p.group_by = ["c", "customer_name"];
  p.aggregates = [{ as: "orders", fn: "count", of: "o", distinct: true }];
  p.select = ["customer_name", "orders"];
});

describe("aggregates", () => {
  it("projection lists aggregates as (AGG AS ?alias) in select order", () => {
    expect(sparql(GROUPED)).toContain("SELECT ?customer_name (COUNT(DISTINCT ?o) AS ?orders) WHERE {");
  });

  it.each([
    [{ fn: "count", of: "o" }, "COUNT(?o)"],
    [{ fn: "count" }, "COUNT(*)"],
    [{ fn: "count", distinct: true }, "COUNT(DISTINCT *)"],
    [{ fn: "sum", of: "o.order_date" }, "SUM(?o_order_date)"],
    [{ fn: "avg", of: "o.order_date" }, "AVG(?o_order_date)"],
    [{ fn: "min", of: "o.order_date" }, "MIN(?o_order_date)"],
    [{ fn: "max", of: "o.order_date", distinct: true }, "MAX(DISTINCT ?o_order_date)"],
  ])("%j → %s", (agg, printed) => {
    const text = sparql(make(GROUPED, (p) => (p.aggregates = [{ as: "orders", ...agg }])));
    expect(text).toContain(`(${printed} AS ?orders)`);
  });

  it("group_by lists variables in order, dotted refs included", () => {
    const text = sparql(make(GROUPED, (p) => p.group_by.push("o.order_date")));
    expect(text).toContain("GROUP BY ?c ?customer_name ?o_order_date");
  });

  it("an unused aggregate is not emitted, but its dotted ref still is", () => {
    const text = sparql(make(GROUPED, (p) => p.aggregates.push({ as: "first", fn: "min", of: "o.order_date" })));
    expect(text).not.toContain("MIN(");
    expect(text).toContain("?o ex:order_date ?o_order_date.");
  });

  it("group_by without aggregates", () => {
    const text = sparql(make(BASE, (p) => (p.group_by = ["customer_name"])));
    expect(text).toContain("GROUP BY ?customer_name");
  });
});

describe("having", () => {
  it("replaces aggregate aliases with their expressions", () => {
    const text = sparql(
      make(GROUPED, (p) => (p.having = { cmp: ">=", left: { ref: "orders" }, right: { value: 3, type: "integer" } })),
    );
    expect(text).toContain("HAVING ((COUNT(DISTINCT ?o)) >= 3 )");
  });

  it("can use an aggregate that is not selected", () => {
    const text = sparql(
      make(GROUPED, (p) => {
        p.aggregates.push({ as: "lines", fn: "count" });
        p.having = { cmp: ">", left: { ref: "lines" }, right: { value: 1, type: "integer" } };
      }),
    );
    expect(text).toContain("COUNT(*)");
    expect(text).not.toContain("AS ?lines");
  });
});

describe("order_by", () => {
  it("a selected aggregate alias is ordered by its variable", () => {
    expect(sparql(make(GROUPED, (p) => (p.order_by = [{ by: "orders", dir: "desc" }])))).toContain(
      "ORDER BY DESC (?orders)",
    );
  });

  it("an unselected aggregate alias is ordered by its expression", () => {
    const text = sparql(
      make(GROUPED, (p) => {
        p.aggregates.push({ as: "first", fn: "min", of: "o.order_date" });
        p.order_by = [{ by: "first", dir: "asc" }];
      }),
    );
    expect(text).toContain("ORDER BY (MIN(?o_order_date))");
  });

  it("multiple keys keep their order and directions", () => {
    const text = sparql(
      make(GROUPED, (p) => (p.order_by = [{ by: "orders", dir: "desc" }, { by: "customer_name", dir: "asc" }])),
    );
    expect(text).toContain("ORDER BY DESC (?orders) (?customer_name)");
  });
});

describe("aggregates on execution", () => {
  it("orders per customer", () => {
    expect(normalizeRows(run(GROUPED), false)).toEqual(
      normalizeRows(
        [
          { customer_name: "Ravi", orders: "3" },
          { customer_name: "Meera", orders: "3" },
          { customer_name: "Arjun", orders: "1" },
        ],
        false,
      ),
    );
  });

  it("having keeps customers with 3+ orders; order_by sorts them", () => {
    const rows = run(
      make(GROUPED, (p) => {
        p.having = { cmp: ">=", left: { ref: "orders" }, right: { value: 3, type: "integer" } };
        p.order_by = [{ by: "customer_name", dir: "asc" }];
      }),
    );
    expect(rows).toEqual([
      { customer_name: "Meera", orders: "3" },
      { customer_name: "Ravi", orders: "3" },
    ]);
  });

  it("order by an unselected aggregate", () => {
    const rows = run(
      make(GROUPED, (p) => {
        p.aggregates.push({ as: "first", fn: "min", of: "o.order_date" });
        p.order_by = [{ by: "first", dir: "asc" }];
      }),
    );
    expect(rows.map((r) => r["customer_name"])).toEqual(["Ravi", "Meera", "Arjun"]);
  });
});

describe("is_set on an aggregate value → AGG_SCOPE (BOUND needs a variable)", () => {
  it("in having", () => {
    const err = expectCompileError(make(GROUPED, (p) => (p.having = { is_set: { ref: "orders" } })), "AGG_SCOPE", "having.is_set.ref");
    expect(err.message).toContain('"cmp": ">"');
  });

  it("in having, through a post-aggregate computed", () => {
    expectCompileError(
      make(GROUPED, (p) => {
        p.computed = [{ as: "twice", expr: { op: "*", left: { ref: "orders" }, right: { value: 2, type: "integer" } } }];
        p.having = { not: { is_set: { ref: "twice" } } };
      }),
      "AGG_SCOPE",
      "having.not.is_set.ref",
    );
  });

  it("in the if condition of a post-aggregate computed", () => {
    expectCompileError(
      make(GROUPED, (p) => {
        p.computed = [{ as: "x", expr: { fn: "if", cond: { is_set: { ref: "orders" } }, then: { ref: "orders" } } }];
        p.select.push("x");
      }),
      "AGG_SCOPE",
      "computed[0].expr.cond.is_set.ref",
    );
  });

  it("is_set on a grouped row value in having still compiles", () => {
    expect(sparql(make(GROUPED, (p) => (p.having = { is_set: { ref: "customer_name" } })))).toContain("HAVING (BOUND(?customer_name))");
  });
});
