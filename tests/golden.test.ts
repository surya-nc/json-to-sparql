import { describe, expect, it } from "vitest";
import { compile } from "../src/index.js";
import {
  listGoldenCases,
  loadStore,
  normalizeRows,
  selectRows,
} from "./support/golden.js";

const cases = listGoldenCases();

describe("golden tests", () => {
  it("finds at least one golden folder", () => {
    expect(cases.length).toBeGreaterThan(0);
  });

  describe.each(cases)("$name", (golden) => {
    // Proves the harness: the hand-written reference query returns the expected rows.
    it("expected.rq on kg.ttl returns expected-results.json", () => {
      const store = loadStore(golden.kg);
      const rows = selectRows(store, golden.expectedQuery);
      expect(normalizeRows(rows, golden.ordered)).toEqual(
        normalizeRows(golden.expectedRows, golden.ordered),
      );
    });

    // TODO(phase 3: golden 01, phase 5: golden 02): enable once compile() is implemented.
    it.skip("compile(input.json, compiler-config.json) on kg.ttl returns expected-results.json", () => {
      const sparql = compile(golden.input, golden.config);
      const store = loadStore(golden.kg);
      const rows = selectRows(store, sparql);
      expect(normalizeRows(rows, golden.ordered)).toEqual(
        normalizeRows(golden.expectedRows, golden.ordered),
      );
    });
  });
});
