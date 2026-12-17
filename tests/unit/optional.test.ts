/** Optional edges and fields (SPEC §2 class-triple placement, §3 optional rule, §4) and check C11. */
import { describe, expect, it } from "vitest";
import { CUSTOMERS, expectCompileError2, flat, make, rowSet, run2, sparql2, whereLines, type Json } from "./helpers.js";

const TYPE = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";

/** Customers with their account manager's name, if any. */
const MANAGED: Json = make(CUSTOMERS, (p) => {
  p.nodes.push({ var: "m", class: "Employee" });
  p.edges = [{ from: "c", property: "account_manager", to: "m", optional: true }];
  p.fields.push({ as: "manager_name", ref: "m.name", optional: true });
  p.select = ["customer_name", "manager_name"];
});

describe("optional edges", () => {
  it("one OPTIONAL group: the edge first, then the node's class triple and its fields", () => {
    expect(flat(sparql2(MANAGED))).toContain(
      `OPTIONAL { ?c ex:account_manager ?m. ?m ${TYPE} ex:Employee; ex:name ?manager_name. }`,
    );
  });

  it("a node used only through an optional edge keeps its class triple inside that OPTIONAL", () => {
    const text = sparql2(MANAGED);
    const optionalAt = text.indexOf("OPTIONAL");
    expect(text.indexOf(`?m ${TYPE} ex:Employee`)).toBeGreaterThan(optionalAt);
    expect(text.match(/ex:Employee/g)).toHaveLength(1);
  });

  it("a required field on an optional node also goes inside the group", () => {
    const text = flat(sparql2(make(MANAGED, (p) => delete p.fields[1].optional)));
    expect(text).toContain(`OPTIONAL { ?c ex:account_manager ?m. ?m ${TYPE} ex:Employee; ex:name ?manager_name. }`);
  });

  it("a node reached from a group node joins the group; an optional edge from it nests", () => {
    const text = flat(
      sparql2(
        make(MANAGED, (p) => {
          p.nodes.push({ var: "k", class: "City" }, { var: "q", class: "City" });
          p.edges.push({ from: "m", property: "city", to: "k" }, { from: "m", property: "city", to: "q", optional: true });
        }),
      ),
    );
    expect(text).toContain(
      `OPTIONAL { ?c ex:account_manager ?m. ?m ${TYPE} ex:Employee. ?k ${TYPE} ex:City. ?m ex:city ?k; ex:name ?manager_name. OPTIONAL { ?m ex:city ?q. ?q ${TYPE} ex:City. } }`,
    );
  });

  it("a node also reached from outside the group stays outside (correlation inside the OPTIONAL)", () => {
    const text = sparql2(
      make(MANAGED, (p) => {
        p.nodes.push({ var: "city", class: "City" });
        p.edges.push({ from: "c", property: "city", to: "city" }, { from: "m", property: "city", to: "city" });
      }),
    );
    const lines = whereLines(text);
    expect(lines.indexOf(`?city ${TYPE} ex:City.`)).toBeLessThan(lines.findIndex((l) => l.startsWith("OPTIONAL")));
    expect(flat(text)).toContain(`OPTIONAL { ?c ex:account_manager ?m. ?m ${TYPE} ex:Employee; ex:city ?city; ex:name ?manager_name. }`);
  });

  it("a pin on an optional node goes inside the group, after the introducing edge", () => {
    const text = flat(sparql2(make(MANAGED, (p) => (p.nodes[1].pin = ["http://example.org/data/employee/E1"]))));
    expect(text).toContain(
      `OPTIONAL { ?c ex:account_manager ?m. VALUES ?m { <http://example.org/data/employee/E1> } ?m ${TYPE} ex:Employee; ex:name ?manager_name. }`,
    );
    expect(text.indexOf("VALUES")).toBeGreaterThan(text.indexOf("OPTIONAL"));
  });
});

describe("optional fields", () => {
  it("an optional field on a required node gets its own OPTIONAL", () => {
    const text = flat(
      sparql2(
        make(CUSTOMERS, (p) => {
          p.fields.push({ as: "phone", ref: "c.phone", optional: true });
          p.select.push("phone");
        }),
      ),
    );
    expect(text).toContain("OPTIONAL { ?c ex:phone ?phone. }");
  });

  it("optional-edge groups come before optional-field groups, each in IR order", () => {
    const text = sparql2(
      make(MANAGED, (p) => {
        p.fields.unshift({ as: "phone", ref: "c.phone", optional: true });
      }),
    );
    expect(text.indexOf("ex:account_manager")).toBeLessThan(text.indexOf("ex:phone"));
  });
});

describe("optional on execution", () => {
  it("keeps customers without a manager", () => {
    expect(rowSet(run2(MANAGED))).toEqual(
      rowSet([
        { customer_name: "Ravi", manager_name: "Priya" },
        { customer_name: "Meera" },
        { customer_name: "Arjun" },
        { customer_name: "Sneha", manager_name: "Karan" },
        { customer_name: "Kabir", manager_name: "Priya" },
      ]),
    );
  });

  it("is_set on an optional field finds the ones without", () => {
    const rows = run2(make(MANAGED, (p) => (p.filters = { not: { is_set: { ref: "manager_name" } } })));
    expect(rowSet(rows)).toEqual(rowSet([{ customer_name: "Meera" }, { customer_name: "Arjun" }]));
  });

  it("a pinned optional node only matches that record", () => {
    const rows = run2(make(MANAGED, (p) => (p.nodes[1].pin = ["http://example.org/data/employee/E2"])));
    expect(rows.filter((r) => r["manager_name"] !== undefined)).toEqual([
      { customer_name: "Sneha", manager_name: "Karan" },
    ]);
    expect(rows).toHaveLength(5);
  });
});

describe("C11 optional scope → OPTIONAL_SCOPE", () => {
  it("optional node with another incoming edge", () => {
    expectCompileError2(
      make(MANAGED, (p) => {
        p.nodes.push({ var: "o", class: "Order" });
        p.edges.push({ from: "o", property: "account_manager", to: "m" });
      }),
      "OPTIONAL_SCOPE",
      "edges[0].to",
    );
  });

  it("two optional edges to the same node", () => {
    expectCompileError2(
      make(MANAGED, (p) => p.edges.push({ from: "c", property: "account_manager", to: "m", optional: true })),
      "OPTIONAL_SCOPE",
      "edges[0].to",
    );
  });

  it("dotted ref on a node in an optional group", () => {
    const err = expectCompileError2(
      make(MANAGED, (p) => (p.filters = { is_set: { ref: "m.name" } })),
      "OPTIONAL_SCOPE",
      "filters.is_set.ref",
    );
    expect(err.message).toContain("declare an optional field");
  });

  it("an optional edge starting inside its own group (cycle)", () => {
    expectCompileError2(
      make(MANAGED, (p) => {
        p.nodes.push({ var: "k", class: "Customer" });
        p.edges = [
          { from: "k", property: "account_manager", to: "m", optional: true },
          { from: "m", property: "customer", to: "k" },
        ];
      }),
      "OPTIONAL_SCOPE",
      "edges[0].to",
    );
  });

  it("optional edge from an exclude block to an outer node", () => {
    expectCompileError2(
      make(MANAGED, (p) => {
        p.nodes.push({ var: "o", class: "Order" });
        p.edges.push({ from: "o", property: "customer", to: "c" });
        p.exclude = [
          {
            nodes: [{ var: "x", class: "ReturnRequest" }],
            edges: [{ from: "x", property: "return_of", to: "o", optional: true }],
          },
        ];
      }),
      "OPTIONAL_SCOPE",
      "exclude[0].edges[0].to",
    );
  });

  it("optional edge with to_value is a schema error", () => {
    expectCompileError2(
      make(CUSTOMERS, (p) => {
        p.nodes.push({ var: "o", class: "Order" });
        p.edges = [
          { from: "o", property: "customer", to: "c" },
          { from: "o", property: "status", to_value: "Delivered", optional: true },
        ];
      }),
      "SCHEMA",
      "edges[1].to",
    );
  });
});
