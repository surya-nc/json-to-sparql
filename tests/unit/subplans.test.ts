/** Subplans (SPEC §10): renaming, join variables, modes, single-row nesting, output references. */
import { describe, expect, it } from "vitest";
import { CUSTOMERS, expectCompileError2, flat, make, rowSet, run2, sparql2, type Json } from "./helpers.js";

const TYPE = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";
const date = (value: string): Json => ({ value, type: "date" });

/** Per customer: number of 2023 orders. */
const PREV: Json = {
  name: "prev",
  plan: {
    nodes: [
      { var: "c", class: "Customer" },
      { var: "o", class: "Order" },
    ],
    edges: [{ from: "o", property: "customer", to: "c" }],
    filters: { cmp: "<", left: { ref: "o.order_date" }, right: date("2024-01-01") },
    group_by: ["c"],
    aggregates: [{ as: "orders_2023", fn: "count", of: "o", distinct: true }],
    select: ["c", "orders_2023"],
  },
  join: { on: [{ outer: "c", inner: "c" }], mode: "optional" },
};

/** Overall: number of orders and customers (single row). */
const OVERALL: Json = {
  name: "overall",
  plan: {
    nodes: [
      { var: "c", class: "Customer" },
      { var: "o", class: "Order" },
    ],
    edges: [{ from: "o", property: "customer", to: "c" }],
    aggregates: [
      { as: "orders", fn: "count", of: "o", distinct: true },
      { as: "customers", fn: "count", of: "c", distinct: true },
    ],
    select: ["orders"],
  },
  join: { on: [] },
};

/** Customers with their 2023 order count, if any. */
const WITH_PREV: Json = make(CUSTOMERS, (p) => {
  p.subplans = [PREV];
  p.select = ["customer_name", "prev.orders_2023"];
});

describe("renaming", () => {
  const text = sparql2(WITH_PREV);

  it("prefixes inner variables with <name>__, dotted refs included", () => {
    expect(flat(text)).toContain(`?prev__o ${TYPE} ex:Order; ex:customer ?c; ex:order_date ?prev__o_order_date.`);
    expect(text).toContain("(COUNT(DISTINCT ?prev__o) AS ?prev__orders_2023)");
  });

  it("join variables take the outer variable's name, class triple included", () => {
    expect(flat(text)).toContain(`SELECT ?c (COUNT(DISTINCT ?prev__o) AS ?prev__orders_2023) WHERE { ?c ${TYPE} ex:Customer.`);
    expect(text).toContain("GROUP BY ?c");
    expect(text).not.toContain("?prev__c");
  });

  it("a differently named inner join variable becomes the outer variable", () => {
    const renamed = make(PREV, (s) => {
      s.plan.nodes[0].var = "cust";
      s.plan.edges[0].to = "cust";
      s.plan.group_by = ["cust"];
      s.plan.select = ["cust", "orders_2023"];
      s.join.on = [{ outer: "c", inner: "cust" }];
    });
    const out = sparql2(make(WITH_PREV, (p) => (p.subplans = [renamed])));
    expect(flat(out)).toContain("SELECT ?c (COUNT(DISTINCT ?prev__o) AS ?prev__orders_2023)");
    expect(out).not.toMatch(/\?(prev__)?cust\b/);
  });

  it("renames generated variables too: exclude-local nodes, list variables, ?__none", () => {
    const out = sparql2(
      make(WITH_PREV, (p) => {
        p.subplans[0].plan.edges.push({ from: "o", property: "status", to_value: ["Delivered", "Shipped"] });
        p.subplans[0].plan.exclude = [
          { nodes: [{ var: "x", class: "ReturnRequest" }], edges: [{ from: "x", property: "return_of", to: "o" }] },
        ];
        p.subplans[0].plan.computed = [
          { as: "late", expr: { fn: "if", cond: { is_set: { ref: "o" } }, then: { ref: "o" } } },
        ];
      }),
    );
    expect(out).toContain("VALUES ?prev____e1");
    expect(out).toContain("ex:status ?prev____e1");
    expect(flat(out)).toContain(`NOT EXISTS { ?prev__x ${TYPE} ex:ReturnRequest; ex:return_of ?prev__o. }`);
    expect(out).toContain("BIND(IF(BOUND(?prev__o), ?prev__o, ?prev____none) AS ?prev__late)");
  });
});

describe("join modes and placement", () => {
  it("mode optional → OPTIONAL { SELECT … }", () => {
    expect(flat(sparql2(WITH_PREV))).toContain("OPTIONAL { SELECT ?c");
  });

  it("mode inner → { SELECT … }", () => {
    const text = flat(sparql2(make(WITH_PREV, (p) => (p.subplans[0].join.mode = "inner"))));
    expect(text).toContain("{ SELECT ?c");
    expect(text).not.toContain("OPTIONAL");
  });

  it("join.on: [] is always inner", () => {
    const text = flat(
      sparql2(
        make(CUSTOMERS, (p) => {
          p.subplans = [make(OVERALL, (s) => (s.join.mode = "optional"))];
          p.select.push("overall.orders");
        }),
      ),
    );
    expect(text).not.toContain("OPTIONAL");
    expect(text).toContain("{ SELECT (COUNT(DISTINCT ?overall__o) AS ?overall__orders) WHERE {");
  });

  it("subplans come last in the main group, in IR order, after FILTER NOT EXISTS", () => {
    const text = sparql2(
      make(WITH_PREV, (p) => {
        p.subplans.push(OVERALL);
        p.nodes.push({ var: "o", class: "Order" });
        p.edges = [{ from: "o", property: "customer", to: "c" }];
        p.exclude = [{ nodes: [{ var: "x", class: "ReturnRequest" }], edges: [{ from: "x", property: "return_of", to: "o" }] }];
      }),
    );
    const notExists = text.indexOf("NOT EXISTS");
    const prev = text.indexOf("?prev__orders_2023)");
    const overall = text.indexOf("?overall__orders)");
    expect([notExists < prev, prev < overall]).toEqual([true, true]);
  });
});

describe("single-row subplans", () => {
  it("without post-aggregate outputs: one sub-SELECT", () => {
    const text = flat(sparql2(make(CUSTOMERS, (p) => {
      p.subplans = [OVERALL];
      p.select.push("overall.orders");
    })));
    expect(text.match(/SELECT/g)).toHaveLength(2);
  });

  it("with post-aggregate outputs: nested SELECT, inner aggregates, outer computes", () => {
    const ratio = make(OVERALL, (s) => {
      s.plan.computed = [{ as: "per_customer", expr: { op: "/", left: { ref: "orders" }, right: { ref: "customers" } } }];
      s.plan.select = ["per_customer"];
    });
    const text = flat(sparql2(make(CUSTOMERS, (p) => {
      p.subplans = [ratio];
      p.select.push("overall.per_customer");
    })));
    expect(text).toContain(
      "{ SELECT (?overall__orders / ?overall__customers AS ?overall__per_customer) WHERE { { SELECT (COUNT(DISTINCT ?overall__o) AS ?overall__orders) (COUNT(DISTINCT ?overall__c) AS ?overall__customers) WHERE {",
    );
  });

  it("a grouped subplan with a post-aggregate output expands it directly", () => {
    const text = sparql2(
      make(WITH_PREV, (p) => {
        p.subplans[0].plan.computed = [{ as: "double", expr: { op: "*", left: { ref: "orders_2023" }, right: { value: 2, type: "integer" } } }];
        p.subplans[0].plan.select = ["c", "double"];
        p.select = ["customer_name", "prev.double"];
      }),
    );
    expect(text).toContain("((COUNT(DISTINCT ?prev__o)) * 2  AS ?prev__double)");
    expect(text.match(/SELECT/g)).toHaveLength(2);
  });
});

describe("references to subplan outputs", () => {
  const PREV_INNER = make(WITH_PREV, (p) => (p.subplans[0].join.mode = "inner"));

  it("select: projected under the renamed variable", () => {
    expect(sparql2(WITH_PREV)).toContain("SELECT ?customer_name ?prev__orders_2023 WHERE {");
  });

  it("filters, computed, group_by, aggregates, having, order_by", () => {
    const text = sparql2(
      make(PREV_INNER, (p) => {
        p.filters = { cmp: ">", left: { ref: "prev.orders_2023" }, right: { value: 0, type: "integer" } };
        p.computed = [{ as: "plus", expr: { op: "+", left: { ref: "prev.orders_2023" }, right: { value: 1, type: "integer" } } }];
        p.group_by = ["c", "customer_name", "prev.orders_2023"];
        p.aggregates = [{ as: "most", fn: "max", of: "prev.orders_2023" }];
        p.having = { cmp: ">=", left: { ref: "prev.orders_2023" }, right: { value: 1, type: "integer" } };
        p.order_by = [{ by: "prev.orders_2023", dir: "desc" }];
        p.select = ["customer_name", "prev.orders_2023", "most"];
      }),
    );
    expect(text).toContain("FILTER(?prev__orders_2023 > 0 )");
    expect(text).toContain("BIND(?prev__orders_2023 + 1  AS ?plus)");
    expect(text).toContain("GROUP BY ?c ?customer_name ?prev__orders_2023");
    expect(text).toContain("(MAX(?prev__orders_2023) AS ?most)");
    expect(text).toContain("HAVING (?prev__orders_2023 >= 1 )");
    expect(text).toContain("ORDER BY DESC (?prev__orders_2023)");
  });

  it("an exported join variable is the outer variable", () => {
    const text = sparql2(make(WITH_PREV, (p) => (p.filters = { is_set: { ref: "prev.c" } })));
    expect(text).toContain("FILTER(BOUND(?c))");
  });
});

describe("subplans on execution", () => {
  it("optional join keeps customers without 2023 orders", () => {
    expect(rowSet(run2(WITH_PREV))).toEqual(
      rowSet([
        { customer_name: "Ravi", prev__orders_2023: "1" },
        { customer_name: "Meera" },
        { customer_name: "Arjun" },
        { customer_name: "Sneha", prev__orders_2023: "1" },
        { customer_name: "Kabir" },
      ]),
    );
  });

  it("inner join keeps only matching customers", () => {
    const rows = run2(make(WITH_PREV, (p) => (p.subplans[0].join.mode = "inner")));
    expect(rowSet(rows)).toEqual(
      rowSet([
        { customer_name: "Ravi", prev__orders_2023: "1" },
        { customer_name: "Sneha", prev__orders_2023: "1" },
      ]),
    );
  });

  it("a single-row subplan is attached to every row", () => {
    const rows = run2(make(CUSTOMERS, (p) => {
      p.subplans = [OVERALL];
      p.select.push("overall.orders");
    }));
    expect(rows).toHaveLength(5);
    expect(new Set(rows.map((r) => r["overall__orders"]))).toEqual(new Set(["13"]));
  });

  it("nested single-row subplan computes from its aggregates", () => {
    const ratio = make(OVERALL, (s) => {
      s.plan.computed = [{ as: "per_customer", expr: { op: "/", left: { ref: "orders" }, right: { ref: "customers" } } }];
      s.plan.select = ["per_customer"];
    });
    const rows = run2(make(CUSTOMERS, (p) => {
      p.subplans = [ratio];
      p.select = ["overall.per_customer"];
      p.distinct = true;
    }));
    expect(rows.map((r) => Number(r["overall__per_customer"]))).toEqual([2.6]);
  });
});

describe("a join variable selected twice → DUPLICATE", () => {
  it("next to the outer variable", () => {
    const err = expectCompileError2(make(WITH_PREV, (p) => (p.select = ["c", "prev.c"])), "DUPLICATE", "select[1]");
    expect(err.message).toContain("already selected as 'c'");
  });

  it("two subplans joined to the same outer variable", () => {
    const again = make(PREV, (s) => (s.name = "again"));
    expectCompileError2(
      make(WITH_PREV, (p) => {
        p.subplans.push(again);
        p.select = ["prev.c", "again.c"];
      }),
      "DUPLICATE",
      "select[1]",
    );
  });

  it("selecting the export alone projects the outer variable", () => {
    expect(sparql2(make(WITH_PREV, (p) => (p.select = ["prev.c", "prev.orders_2023"])))).toContain("SELECT ?c ?prev__orders_2023 WHERE");
  });
});

describe("C9 single-row rule → JOIN", () => {
  it("join.on: [] without aggregates", () => {
    expectCompileError2(
      make(CUSTOMERS, (p) => {
        p.subplans = [make(OVERALL, (s) => {
          delete s.plan.aggregates;
          s.plan.select = ["o"];
        })];
      }),
      "JOIN",
      "subplans[0].join.on",
    );
  });

  it("join.on: [] with group_by", () => {
    expectCompileError2(
      make(CUSTOMERS, (p) => {
        p.subplans = [make(OVERALL, (s) => {
          s.plan.group_by = ["c"];
          s.plan.select = ["c", "orders"];
        })];
      }),
      "JOIN",
      "subplans[0].join.on",
    );
  });
});
