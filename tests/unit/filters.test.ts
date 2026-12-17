/** Conditions and literals (SPEC §5–§6). */
import { describe, expect, it } from "vitest";
import { BASE, make, run, sparql, type Json } from "./helpers.js";

/** Compile BASE with `filters` and return the FILTER line. */
function filterOf(filters: Json): string {
  const text = sparql(make(BASE, (p) => (p.filters = filters)));
  const line = text.split("\n").find((l) => l.trim().startsWith("FILTER"));
  if (line === undefined) throw new Error(`no FILTER in:\n${text}`);
  return line.trim();
}

const NAME = { ref: "customer_name" };
const str = (value: string): Json => ({ value, type: "string" });

describe("literals", () => {
  it.each([
    [{ value: "Ravi", type: "string" }, '"Ravi"'],
    [{ value: 3, type: "integer" }, "3 "],
    [{ value: 2.5, type: "decimal" }, '"2.5"^^xsd:decimal'],
    [{ value: 0.0000001, type: "decimal" }, '"0.0000001"^^xsd:decimal'],
    [{ value: true, type: "boolean" }, '"true"^^xsd:boolean'],
    [{ value: "2024-01-01", type: "date" }, '"2024-01-01"^^xsd:date'],
    [{ value: "2024-01-01T10:00:00Z", type: "datetime" }, '"2024-01-01T10:00:00Z"^^xsd:dateTime'],
    [{ value: "Delivered", type: "enum" }, "ex:Delivered"],
  ])("%j prints as %s", (literal, printed) => {
    expect(filterOf({ cmp: "=", left: NAME, right: literal })).toBe(`FILTER(?customer_name = ${printed})`);
  });
});

describe("conditions", () => {
  it("cmp", () => {
    expect(filterOf({ cmp: "!=", left: NAME, right: str("Ravi") })).toBe('FILTER(?customer_name != "Ravi")');
  });

  it("and folds left: ((a && b) && c)", () => {
    const eq = (v: string): Json => ({ cmp: "=", left: NAME, right: str(v) });
    expect(filterOf({ and: [eq("a"), eq("b"), eq("c")] })).toBe(
      'FILTER(((?customer_name = "a") && (?customer_name = "b")) && (?customer_name = "c"))',
    );
  });

  it("or", () => {
    const eq = (v: string): Json => ({ cmp: "=", left: NAME, right: str(v) });
    expect(filterOf({ or: [eq("a"), eq("b")] })).toBe('FILTER((?customer_name = "a") || (?customer_name = "b"))');
  });

  it("single-item and is the item itself", () => {
    expect(filterOf({ and: [{ cmp: "=", left: NAME, right: str("a") }] })).toBe('FILTER(?customer_name = "a")');
  });

  it("not", () => {
    expect(filterOf({ not: { cmp: "=", left: NAME, right: str("a") } })).toBe('FILTER(!(?customer_name = "a"))');
  });

  it("in", () => {
    expect(filterOf({ in: NAME, values: [str("Ravi"), str("Meera")] })).toBe(
      'FILTER(?customer_name IN("Ravi", "Meera"))',
    );
  });

  it.each([
    ["contains", "CONTAINS"],
    ["starts_with", "STRSTARTS"],
    ["ends_with", "STRENDS"],
  ])("match %s", (match, fn) => {
    expect(filterOf({ match, left: NAME, value: "av" })).toBe(`FILTER(${fn}(STR(?customer_name), "av"))`);
  });

  it("match with ignore_case puts LCASE on both sides", () => {
    expect(filterOf({ match: "contains", left: NAME, value: "AV", ignore_case: true })).toBe(
      'FILTER(CONTAINS(LCASE(STR(?customer_name)), LCASE("AV")))',
    );
  });

  it("regex, and regex with ignore_case uses the i flag", () => {
    expect(filterOf({ match: "regex", left: NAME, value: "^R" })).toBe('FILTER(REGEX(STR(?customer_name), "^R"))');
    expect(filterOf({ match: "regex", left: NAME, value: "^\\D", ignore_case: true })).toBe(
      'FILTER(REGEX(STR(?customer_name), "^\\\\D", "i"))',
    );
  });

  it("is_set", () => {
    expect(filterOf({ is_set: NAME })).toBe("FILTER(BOUND(?customer_name))");
  });

  it("a node operand is its variable", () => {
    expect(filterOf({ cmp: "=", left: { ref: "c" }, right: { ref: "c" } })).toBe("FILTER(?c = ?c)");
  });
});

describe("conditions on execution", () => {
  const names = (filters: Json): string[] =>
    run(
      make(BASE, (p) => {
        p.filters = filters;
        p.distinct = true;
      }),
    )
      .map((r) => r["customer_name"]!)
      .sort();

  it("ignore_case contains", () => {
    expect(names({ match: "contains", left: NAME, value: "EER", ignore_case: true })).toEqual(["Meera"]);
  });

  it("case-sensitive contains finds nothing", () => {
    expect(names({ match: "contains", left: NAME, value: "EER" })).toEqual([]);
  });

  it("regex with ignore_case", () => {
    expect(names({ match: "regex", left: NAME, value: "^(ravi|arjun)$", ignore_case: true })).toEqual(["Arjun", "Ravi"]);
  });

  it("date range on a dotted ref", () => {
    const rows = run(
      make(BASE, (p) => {
        p.select = ["o"];
        p.filters = { cmp: "<", left: { ref: "o.order_date" }, right: { value: "2024-01-01", type: "date" } };
      }),
    );
    expect(rows).toEqual([{ o: "http://example.org/data/order/O6" }]);
  });
});
