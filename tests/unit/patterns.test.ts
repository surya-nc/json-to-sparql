/** Nodes, pins, edges, fields and dotted refs (SPEC §2–§5) and their emission order (§12). */
import { describe, expect, it } from "vitest";
import { BASE, make, run, sparql, whereLines } from "./helpers.js";

const TYPE = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";

describe("nodes", () => {
  it("every node gets a class triple, in node order", () => {
    expect(whereLines(sparql(BASE)).slice(0, 2)).toEqual([`?o ${TYPE} ex:Order.`, `?c ${TYPE} ex:Customer.`]);
  });

  it("an unconnected node still gets its class triple", () => {
    const lines = whereLines(sparql(make(BASE, (p) => p.nodes.push({ var: "w", class: "Warehouse" }))));
    expect(lines).toContain(`?w ${TYPE} ex:Warehouse.`);
  });

  it("a pin becomes VALUES and the node stays a variable with its class triple", () => {
    const text = sparql(
      make(BASE, (p) => (p.nodes[1].pin = ["http://example.org/data/customer/C1", "http://example.org/data/customer/C2"])),
    );
    expect(whereLines(text).slice(0, 5)).toEqual([
      "VALUES ?c {",
      "<http://example.org/data/customer/C1>",
      "<http://example.org/data/customer/C2>",
      "}",
      `?o ${TYPE} ex:Order.`,
    ]);
    expect(whereLines(text)).toContain(`?c ${TYPE} ex:Customer.`);
  });

  it("pinned VALUES follow node order", () => {
    const text = sparql(
      make(BASE, (p) => {
        p.nodes[1].pin = ["http://example.org/data/customer/C1"];
        p.nodes[0].pin = ["http://example.org/data/order/O1"];
      }),
    );
    expect(text.indexOf("VALUES ?o")).toBeLessThan(text.indexOf("VALUES ?c"));
  });

  it("pinned rows are restricted on execution", () => {
    const rows = run(
      make(BASE, (p) => {
        p.nodes[1].pin = ["http://example.org/data/customer/C3"];
        p.select = ["o", "customer_name"];
      }),
    );
    expect(rows).toEqual([{ o: "http://example.org/data/order/O5", customer_name: "Arjun" }]);
  });
});

describe("edges", () => {
  it("node → node edge", () => {
    expect(whereLines(sparql(BASE))).toContain("?o ex:customer ?c.");
  });

  it("single to_value becomes the constant IRI", () => {
    const lines = whereLines(sparql(make(BASE, (p) => p.edges.push({ from: "o", property: "status", to_value: "Delivered" }))));
    expect(lines.join("\n")).toMatch(/ex:status ex:Delivered/);
  });

  it("to_value list becomes ?__e<i> with VALUES after the pinned VALUES", () => {
    const text = sparql(
      make(BASE, (p) => {
        p.nodes[1].pin = ["http://example.org/data/customer/C1"];
        p.edges.push({ from: "o", property: "status", to_value: ["Delivered", "Cancelled"] });
      }),
    );
    const lines = whereLines(text);
    expect(lines.slice(0, 7)).toEqual([
      "VALUES ?c {",
      "<http://example.org/data/customer/C1>",
      "}",
      "VALUES ?__e1 {",
      "ex:Delivered",
      "ex:Cancelled",
      "}",
    ]);
    expect(lines.join("\n")).toMatch(/ex:status \?__e1/);
  });

  it("to_value list restricts rows on execution", () => {
    const plan = make(BASE, (p) => {
      p.edges.push({ from: "o", property: "status", to_value: ["Cancelled"] });
      p.select = ["o"];
    });
    plan.edges[1].to_value = ["Cancelled", "Pending"];
    expect(run(plan)).toEqual([{ o: "http://example.org/data/order/O3" }]);
  });
});

describe("fields and dotted refs", () => {
  it("required field becomes a triple to its alias", () => {
    expect(whereLines(sparql(BASE))).toContain("?c ex:name ?customer_name.");
  });

  it("a dotted ref creates one shared triple ?n_p", () => {
    const text = sparql(
      make(BASE, (p) => {
        p.filters = {
          and: [
            { cmp: ">=", left: { ref: "o.order_date" }, right: { value: "2024-01-01", type: "date" } },
            { cmp: "<", left: { ref: "o.order_date" }, right: { value: "2025-01-01", type: "date" } },
          ],
        };
      }),
    );
    expect(text.match(/ex:order_date \?o_order_date/g)).toHaveLength(1);
  });

  it("dotted-ref triples follow first-use order: filters, group_by, aggregates, having, select, order_by", () => {
    const text = sparql({
      ir_version: "1.0",
      intent: "order",
      query_type: "select",
      nodes: [
        { var: "o", class: "Order" },
        { var: "l", class: "OrderLine" },
        { var: "c", class: "Customer" },
      ],
      edges: [
        { from: "o", property: "has_line", to: "l" },
        { from: "o", property: "customer", to: "c" },
      ],
      filters: { is_set: { ref: "l.quantity" } },
      group_by: ["c", "c.name"],
      aggregates: [{ as: "first", fn: "min", of: "o.order_date" }],
      select: ["c.name", "first"],
    });
    const order = ["?l_quantity", "?c_name", "?o_order_date"].map((x) => text.indexOf(`${x}.`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order.every((i) => i > 0)).toBe(true);
  });

  it("emission order: VALUES, class triples, edges, fields, dotted refs, FILTER", () => {
    const lines = whereLines(
      sparql(
        make(BASE, (p) => {
          p.nodes[1].pin = ["http://example.org/data/customer/C1"];
          p.filters = { cmp: ">", left: { ref: "o.order_date" }, right: { value: "2024-01-01", type: "date" } };
        }),
      ),
    );
    expect(lines).toEqual([
      "VALUES ?c {",
      "<http://example.org/data/customer/C1>",
      "}",
      `?o ${TYPE} ex:Order.`,
      `?c ${TYPE} ex:Customer.`,
      "?o ex:customer ?c.",
      "?c ex:name ?customer_name.",
      "?o ex:order_date ?o_order_date.",
      'FILTER(?o_order_date > "2024-01-01"^^xsd:date)',
    ]);
  });
});
