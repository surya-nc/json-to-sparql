/** Computed values (SPEC §7): row-level BIND, post-aggregate expressions, functions, days_between. */
import { describe, expect, it } from "vitest";
import { CUSTOMERS, flat, make, rowSet, run2, sparql2, whereLines, type Json } from "./helpers.js";

const int = (n: number): Json => ({ value: n, type: "integer" });
const ref = (r: string): Json => ({ ref: r });

/** Orders with lines: qty × price per line. */
const LINES: Json = {
  ir_version: "1.0",
  intent: "test",
  query_type: "select",
  nodes: [
    { var: "c", class: "Customer" },
    { var: "o", class: "Order" },
    { var: "l", class: "OrderLine" },
  ],
  edges: [
    { from: "o", property: "customer", to: "c" },
    { from: "o", property: "has_line", to: "l" },
  ],
  fields: [
    { as: "customer_name", ref: "c.name" },
    { as: "qty", ref: "l.quantity" },
    { as: "price", ref: "l.unit_price" },
  ],
  computed: [{ as: "line_revenue", expr: { op: "*", left: ref("qty"), right: ref("price") } }],
  select: ["customer_name", "line_revenue"],
};

/** Orders per customer. */
const PER_CUSTOMER: Json = make(CUSTOMERS, (p) => {
  p.nodes.push({ var: "o", class: "Order" });
  p.edges = [{ from: "o", property: "customer", to: "c" }];
  p.group_by = ["c", "customer_name"];
  p.aggregates = [{ as: "orders", fn: "count", of: "o", distinct: true }];
  p.select = ["customer_name", "orders"];
});

describe("row-level computed → BIND", () => {
  it("BINDs come after OPTIONAL groups and before the FILTER", () => {
    const lines = whereLines(
      sparql2(
        make(LINES, (p) => {
          p.fields.push({ as: "phone", ref: "c.phone", optional: true });
          p.filters = { cmp: ">", left: ref("line_revenue"), right: int(100) };
        }),
      ),
    );
    const optional = lines.findIndex((l) => l.startsWith("OPTIONAL"));
    const bind = lines.findIndex((l) => l.startsWith("BIND"));
    const filter = lines.findIndex((l) => l.startsWith("FILTER"));
    expect(lines[bind]).toBe("BIND(?qty * ?price AS ?line_revenue)");
    expect([optional < bind, bind < filter]).toEqual([true, true]);
  });

  it("BINDs keep IR order and may use earlier computed values", () => {
    const text = sparql2(
      make(LINES, (p) => p.computed.push({ as: "doubled", expr: { op: "+", left: ref("line_revenue"), right: ref("line_revenue") } })),
    );
    expect(text.indexOf("AS ?line_revenue)")).toBeLessThan(text.indexOf("AS ?doubled)"));
    expect(text).toContain("BIND(?line_revenue + ?line_revenue AS ?doubled)");
  });

  it("dotted refs used in computed come first among dotted-ref triples", () => {
    const text = sparql2(
      make(LINES, (p) => {
        p.computed.push({ as: "y", expr: { fn: "year", args: [ref("o.due_date")] } });
        p.filters = { is_set: ref("o.order_date") };
      }),
    );
    expect(text.indexOf("?o_due_date.")).toBeLessThan(text.indexOf("?o_order_date."));
  });

  it("if without else gives no value: ?__none", () => {
    const text = sparql2(
      make(LINES, (p) =>
        p.computed.push({ as: "big", expr: { fn: "if", cond: { cmp: ">", left: ref("qty"), right: int(1) }, then: ref("l") } }),
      ),
    );
    expect(text).toContain("BIND(IF(?qty > 1 , ?l, ?__none) AS ?big)");
  });

  it("if with else", () => {
    const text = sparql2(
      make(LINES, (p) =>
        p.computed.push({
          as: "size",
          expr: { fn: "if", cond: { cmp: ">", left: ref("qty"), right: int(1) }, then: int(2), else: int(1) },
        }),
      ),
    );
    expect(text).toContain("BIND(IF(?qty > 1 , 2 , 1 ) AS ?size)");
  });

  it.each([
    [{ fn: "year", args: [ref("o.order_date")] }, "YEAR(?o_order_date)"],
    [{ fn: "month", args: [ref("o.order_date")] }, "MONTH(?o_order_date)"],
    [{ fn: "day", args: [ref("o.order_date")] }, "DAY(?o_order_date)"],
    [{ fn: "lower", args: [ref("customer_name")] }, "LCASE(?customer_name)"],
    [{ fn: "upper", args: [ref("customer_name")] }, "UCASE(?customer_name)"],
    [{ fn: "length", args: [ref("customer_name")] }, "STRLEN(?customer_name)"],
    [{ fn: "round", args: [ref("price")] }, "ROUND(?price)"],
    [{ fn: "abs", args: [ref("price")] }, "ABS(?price)"],
    [{ fn: "coalesce", args: [ref("price"), int(0)] }, "COALESCE(?price, 0 )"],
    [{ fn: "now", args: [] }, "NOW()"],
    [{ op: "-", left: ref("price"), right: { value: 1.5, type: "decimal" } }, '?price - "1.5"^^xsd:decimal'],
    [{ op: "/", left: ref("price"), right: int(2) }, "?price / 2 "],
  ])("%j → %s", (expr, printed) => {
    expect(sparql2(make(LINES, (p) => p.computed.push({ as: "x", expr })))).toContain(`BIND(${printed} AS ?x)`);
  });

  it("line revenue on execution", () => {
    const rows = run2(
      make(LINES, (p) => {
        p.nodes[1].pin = ["http://example.org/data/order/O1"];
        p.select = ["qty", "price", "line_revenue"];
      }),
    );
    expect(rows.every((r) => Number(r["qty"]) * Number(r["price"]) === Number(r["line_revenue"]))).toBe(true);
    expect(rows).toHaveLength(2);
  });
});

describe("post-aggregate computed → select expression", () => {
  const SHARE: Json = make(PER_CUSTOMER, (p) => {
    p.aggregates.push({ as: "lines", fn: "count" });
    p.computed = [{ as: "per_order", expr: { op: "/", left: ref("lines"), right: ref("orders") } }];
    p.select = ["customer_name", "per_order"];
  });

  it("is projected with aggregate aliases expanded", () => {
    expect(sparql2(SHARE)).toContain("((COUNT(*)) / (COUNT(DISTINCT ?o)) AS ?per_order)");
  });

  it("is not a BIND", () => {
    expect(sparql2(SHARE)).not.toContain("BIND");
  });

  it("expands other post-aggregate computed values it uses", () => {
    const text = sparql2(
      make(SHARE, (p) => {
        p.computed.push({ as: "pct", expr: { op: "*", left: ref("per_order"), right: int(100) } });
        p.select.push("pct");
      }),
    );
    expect(text).toContain("(((COUNT(*)) / (COUNT(DISTINCT ?o))) * 100  AS ?pct)");
  });

  it("is expanded in having", () => {
    const text = sparql2(make(SHARE, (p) => (p.having = { cmp: ">", left: ref("per_order"), right: int(1) })));
    expect(flat(text)).toContain("HAVING (((COUNT(*)) / (COUNT(DISTINCT ?o))) > 1 )");
  });

  it("order_by uses the variable when selected, the expression otherwise", () => {
    expect(sparql2(make(SHARE, (p) => (p.order_by = [{ by: "per_order", dir: "desc" }])))).toContain(
      "ORDER BY DESC (?per_order)",
    );
    const unselected = make(SHARE, (p) => {
      p.select = ["customer_name"];
      p.order_by = [{ by: "per_order", dir: "desc" }];
    });
    expect(sparql2(unselected)).toContain("ORDER BY DESC ((COUNT(*)) / (COUNT(DISTINCT ?o)))");
  });

  it("if without else uses COALESCE() and runs on oxigraph", () => {
    const busy = make(PER_CUSTOMER, (p) => {
      p.computed = [{ as: "busy", expr: { fn: "if", cond: { cmp: ">=", left: ref("orders"), right: int(3) }, then: ref("orders") } }];
      p.select = ["customer_name", "busy"];
    });
    expect(sparql2(busy)).toContain("(IF((COUNT(DISTINCT ?o)) >= 3 , COUNT(DISTINCT ?o), COALESCE()) AS ?busy)");
    expect(rowSet(run2(busy))).toEqual(
      rowSet([
        { customer_name: "Ravi", busy: "4" },
        { customer_name: "Meera", busy: "3" },
        { customer_name: "Arjun" },
        { customer_name: "Sneha", busy: "3" },
        { customer_name: "Kabir" },
      ]),
    );
  });
});

describe("days_between (standard = JDN difference)", () => {
  const date = (value: string): Json => ({ value, type: "date" });

  /** Evaluate days_between(a, b) on the store, in one row. */
  function daysBetween(a: Json, b: Json): number {
    const rows = run2(
      make(CUSTOMERS, (p) => {
        p.nodes[0].pin = ["http://example.org/data/customer/C1"];
        p.computed = [{ as: "d", expr: { fn: "days_between", args: [a, b] } }];
        p.select = ["d"];
      }),
    );
    expect(rows).toHaveLength(1);
    return Number(rows[0]!["d"]);
  }

  it.each([
    ["2024-06-14", "2024-06-20", 6],
    ["2024-06-20", "2024-06-14", -6],
    ["2024-06-14", "2024-06-14", 0],
    ["2024-01-31", "2024-02-01", 1],
    ["2024-04-30", "2024-05-01", 1],
    ["2023-12-31", "2024-01-01", 1],
    ["2024-02-28", "2024-03-01", 2],
    ["2023-02-28", "2023-03-01", 1],
    ["1900-02-28", "1900-03-01", 1],
    ["2000-02-28", "2000-03-01", 2],
    ["2000-01-01", "2024-01-01", 8766],
    ["1999-12-31", "2000-12-31", 366],
  ])("%s → %s = %i", (a, b, expected) => {
    expect(daysBetween(date(a), date(b))).toBe(expected);
  });

  it("works on datetime values", () => {
    const dt = (value: string): Json => ({ value, type: "datetime" });
    expect(daysBetween(dt("2024-02-28T23:00:00Z"), dt("2024-03-01T01:00:00Z"))).toBe(2);
  });

  it("matches the JDN structure of golden 02", () => {
    const text = sparql2(
      make(CUSTOMERS, (p) => {
        p.computed = [{ as: "d", expr: { fn: "days_between", args: [ref("c"), ref("c")] } }];
        p.select = ["d"];
      }),
    );
    const jdn =
      "(((((((DAY(?c)) + (FLOOR(((153  * (((MONTH(?c)) + (12  * (FLOOR((14  - (MONTH(?c))) / 12 )))) - 3 )) + 2 ) / 5 ))) + " +
      "(365  * (((YEAR(?c)) + 4800 ) - (FLOOR((14  - (MONTH(?c))) / 12 ))))) + " +
      "(FLOOR((((YEAR(?c)) + 4800 ) - (FLOOR((14  - (MONTH(?c))) / 12 ))) / 4 ))) - " +
      "(FLOOR((((YEAR(?c)) + 4800 ) - (FLOOR((14  - (MONTH(?c))) / 12 ))) / 100 ))) + " +
      "(FLOOR((((YEAR(?c)) + 4800 ) - (FLOOR((14  - (MONTH(?c))) / 12 ))) / 400 ))) - 32045 )";
    expect(text).toContain(`BIND(${jdn} - ${jdn} AS ?d)`);
  });

  it("order O2 was 6 days late", () => {
    const rows = run2({
      ir_version: "1.0",
      intent: "test",
      query_type: "select",
      nodes: [{ var: "o", class: "Order", pin: ["http://example.org/data/order/O2"] }],
      fields: [{ as: "delivered_at", ref: "o.delivered_at" }],
      computed: [{ as: "days_late", expr: { fn: "days_between", args: [ref("o.due_date"), ref("delivered_at")] } }],
      select: ["days_late"],
    });
    expect(rows.map((r) => Number(r["days_late"]))).toEqual([6]);
  });
});
