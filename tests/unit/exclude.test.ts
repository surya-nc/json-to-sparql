/** Exclude blocks → FILTER NOT EXISTS (SPEC §8). */
import { describe, expect, it } from "vitest";
import { flat, make, rowSet, run2, sparql2, whereLines, type Json } from "./helpers.js";

const TYPE = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";

/** Orders of customer C1. */
const ORDERS: Json = {
  ir_version: "1.0",
  intent: "test",
  query_type: "select",
  nodes: [
    { var: "c", class: "Customer", pin: ["http://example.org/data/customer/C1"] },
    { var: "o", class: "Order" },
  ],
  edges: [{ from: "o", property: "customer", to: "c" }],
  select: ["o"],
};

const APPROVED_RETURN: Json = {
  nodes: [{ var: "x", class: "ReturnRequest" }],
  edges: [
    { from: "x", property: "return_of", to: "o" },
    { from: "x", property: "return_status", to_value: "Approved" },
  ],
};

const withExclude = (...blocks: Json[]): Json => make(ORDERS, (p) => (p.exclude = blocks));
const orders = (plan: Json): string[] => run2(plan).map((r) => r["o"]!.replace("http://example.org/data/order/", "")).sort();

describe("exclude blocks", () => {
  it("compile to FILTER NOT EXISTS with the block's class triples and edges", () => {
    expect(flat(sparql2(withExclude(APPROVED_RETURN)))).toContain(
      `FILTER(NOT EXISTS { ?x ${TYPE} ex:ReturnRequest; ex:return_of ?o; ex:return_status ex:Approved. })`,
    );
  });

  it("come last, after the FILTER, one per block in IR order", () => {
    const lines = whereLines(
      sparql2(
        make(withExclude(APPROVED_RETURN, { fields: [{ as: "d", ref: "o.delivered_at" }] }), (p) => {
          p.filters = { is_set: { ref: "o" } };
        }),
      ),
    );
    const filter = lines.findIndex((l) => l.startsWith("FILTER(BOUND"));
    const blocks = lines.flatMap((l, i) => (l.startsWith("FILTER(NOT EXISTS") ? [i] : []));
    expect(blocks).toHaveLength(2);
    expect(filter).toBeLessThan(blocks[0]!);
    expect(lines.join(" ").indexOf("ReturnRequest")).toBeLessThan(lines.join(" ").indexOf("?d"));
  });

  it("outer nodes keep their class triple outside the block", () => {
    const text = sparql2(withExclude(APPROVED_RETURN));
    expect(text.match(/ex:Order[.;]/g)).toHaveLength(1);
    expect(text.search(/ex:Order[.;]/)).toBeLessThan(text.indexOf("NOT EXISTS"));
  });

  it("a to_value list in block b uses ?__x<b>_e<i> with its VALUES inside the block", () => {
    const text = flat(
      sparql2(
        withExclude(make(APPROVED_RETURN, (b) => (b.edges[1].to_value = ["Approved", "Rejected"]))),
      ),
    );
    expect(text).toContain("NOT EXISTS { VALUES ?__x0_e1 { ex:Approved ex:Rejected }");
    expect(text).toContain("ex:return_status ?__x0_e1.");
  });

  it("block filters become a FILTER inside the block", () => {
    const text = flat(
      sparql2(
        withExclude(
          make(APPROVED_RETURN, (b) => {
            b.edges.pop();
            b.filters = { cmp: "=", left: { ref: "x" }, right: { ref: "x" } };
          }),
        ),
      ),
    );
    expect(text).toContain("ex:return_of ?o. FILTER(?x = ?x) })");
  });

  it("a dotted ref on a block-local node stays in the block; on an outer node it uses the main triple", () => {
    const text = sparql2(
      withExclude({
        nodes: [{ var: "x", class: "ReturnRequest" }],
        edges: [{ from: "x", property: "return_of", to: "o" }],
        filters: {
          and: [
            { is_set: { ref: "x.return_status" } },
            { cmp: ">", left: { ref: "o.delivered_at" }, right: { value: "2024-01-01", type: "date" } },
          ],
        },
      }),
    );
    const notExists = text.indexOf("NOT EXISTS");
    expect(text.indexOf("ex:return_status ?x_return_status")).toBeGreaterThan(notExists);
    expect(text.indexOf("ex:delivered_at ?o_delivered_at")).toBeGreaterThan(0);
    expect(text.indexOf("ex:delivered_at ?o_delivered_at")).toBeLessThan(notExists);
    expect(text.match(/ex:delivered_at/g)).toHaveLength(1);
  });

  it("an optional edge inside a block becomes an OPTIONAL inside the NOT EXISTS", () => {
    const text = flat(
      sparql2(
        withExclude({
          nodes: [
            { var: "x", class: "ReturnRequest" },
            { var: "s", class: "ReturnStatus" },
          ],
          edges: [
            { from: "x", property: "return_of", to: "o" },
            { from: "x", property: "return_status", to: "s", optional: true },
          ],
        }),
      ),
    );
    expect(text).toContain(`NOT EXISTS { ?x ${TYPE} ex:ReturnRequest; ex:return_of ?o. OPTIONAL { ?x ex:return_status ?s. ?s ${TYPE} ex:ReturnStatus. } }`);
  });
});

describe("exclude on execution", () => {
  it("drops orders with an approved return", () => {
    expect(orders(ORDERS)).toEqual(["O1", "O12", "O2", "O3"]);
    expect(orders(withExclude(APPROVED_RETURN))).toEqual(["O1", "O12", "O2"]);
  });

  it("a block that matches nothing drops nothing", () => {
    const rejected = make(APPROVED_RETURN, (b) => (b.edges[1].to_value = "Rejected"));
    expect(orders(withExclude(rejected))).toEqual(["O1", "O12", "O2", "O3"]);
  });

  it("block filters on outer values", () => {
    const before2024 = { filters: { cmp: "<", left: { ref: "o.order_date" }, right: { value: "2024-01-01", type: "date" } } };
    expect(orders(withExclude(before2024))).toEqual(["O1", "O2", "O3"]);
  });

  it("two blocks both apply", () => {
    const before2024 = { filters: { cmp: "<", left: { ref: "o.order_date" }, right: { value: "2024-01-01", type: "date" } } };
    expect(rowSet(run2(withExclude(APPROVED_RETURN, before2024)))).toEqual(
      rowSet([{ o: "http://example.org/data/order/O1" }, { o: "http://example.org/data/order/O2" }]),
    );
  });
});
