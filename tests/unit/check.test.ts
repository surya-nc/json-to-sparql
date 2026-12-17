import { describe, expect, it } from "vitest";
import { check } from "../../src/compiler/check.js";
import { CompileError, type CompileErrorCode } from "../../src/compiler/errors.js";
import { compile } from "../../src/index.js";
import { listGoldenCases } from "../support/golden.js";

// Test fixtures are built by mutating plain JSON, so they are loosely typed on purpose.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const EX = "http://example.org/onto#";

const CONFIG: Json = {
  prefixes: { ex: EX },
  dialect: "standard",
  names: {
    classes: Object.fromEntries(
      ["Customer", "Order", "OrderLine", "ReturnRequest", "Employee"].map((n) => [n, EX + n]),
    ),
    properties: Object.fromEntries(
      ["customer", "name", "phone", "order_date", "has_line", "quantity", "status", "return_of", "account_manager"].map(
        (n) => [n, EX + n],
      ),
    ),
    values: Object.fromEntries(["Delivered", "Shipped"].map((n) => [n, EX + n])),
  },
};

const BASE: Json = {
  ir_version: "1.0",
  intent: "test",
  query_type: "select",
  nodes: [
    { var: "c", class: "Customer" },
    { var: "o", class: "Order" },
  ],
  edges: [{ from: "o", property: "customer", to: "c" }],
  fields: [{ as: "customer_name", ref: "c.name" }],
  select: ["customer_name"],
};

/** A subplan exporting `c` and `orders`, joined on `c`. */
const SUBPLAN: Json = {
  name: "prev",
  plan: {
    nodes: [
      { var: "c", class: "Customer" },
      { var: "o", class: "Order" },
    ],
    edges: [{ from: "o", property: "customer", to: "c" }],
    group_by: ["c"],
    aggregates: [{ as: "orders", fn: "count", of: "o", distinct: true }],
    select: ["c", "orders"],
  },
  join: { on: [{ outer: "c", inner: "c" }], mode: "optional" },
};

/** Grouped base: orders per customer. */
const GROUPED: Json = {
  ...BASE,
  group_by: ["c", "customer_name"],
  aggregates: [{ as: "orders", fn: "count", of: "o", distinct: true }],
  select: ["customer_name", "orders"],
};

function make(base: Json, mutate: (p: Json) => void): Json {
  const p = structuredClone(base);
  mutate(p);
  return p;
}

function errorOf(input: unknown, config: unknown = CONFIG): CompileError {
  try {
    check(input, config);
  } catch (e) {
    if (e instanceof CompileError) return e;
    throw e;
  }
  throw new Error("expected check() to throw a CompileError");
}

function expectError(input: unknown, code: CompileErrorCode, path: string, config: unknown = CONFIG): CompileError {
  const err = errorOf(input, config);
  expect({ code: err.code, path: err.path }, err.message).toEqual({ code, path });
  expect(err.message.length).toBeGreaterThan(0);
  return err;
}

// ---------------------------------------------------------------------------

describe("check: valid input", () => {
  it.each(listGoldenCases().map((g) => [g.name, g] as const))("golden %s passes", (_name, g) => {
    expect(() => check(g.input, g.config)).not.toThrow();
  });

  it("base fixtures pass", () => {
    expect(() => check(BASE, CONFIG)).not.toThrow();
    expect(() => check(GROUPED, CONFIG)).not.toThrow();
    expect(() => check(make(GROUPED, (p) => (p.subplans = [SUBPLAN])), CONFIG)).not.toThrow();
  });

  it("returns the plan and config unchanged", () => {
    const result = check(BASE, CONFIG);
    expect(result.plan).toBe(BASE);
    expect(result.config).toBe(CONFIG);
  });

  it("compile() runs check first", () => {
    expect(() => compile({ unsupported: "no" }, CONFIG)).toThrow(expect.objectContaining({ code: "UNSUPPORTED" }));
    expect(() => compile(make(BASE, (p) => (p.nodes[0].class = "Client")), CONFIG)).toThrow(
      expect.objectContaining({ code: "UNKNOWN_NAME" }),
    );
    expect(typeof compile(BASE, CONFIG)).toBe("string");
  });
});

describe("C1 schema → SCHEMA", () => {
  it("missing required top-level key", () => {
    expectError(make(BASE, (p) => delete p.ir_version), "SCHEMA", "ir_version");
  });

  it("unknown top-level key", () => {
    expectError(make(BASE, (p) => (p.foo = 1)), "SCHEMA", "foo");
  });

  it("wrong ir_version", () => {
    expectError(make(BASE, (p) => (p.ir_version = "2.0")), "SCHEMA", "ir_version");
  });

  it("bad identifier", () => {
    expectError(make(BASE, (p) => (p.nodes[0].var = "Cust")), "SCHEMA", "nodes[0].var");
  });

  it("edge with both to and to_value", () => {
    expectError(make(BASE, (p) => (p.edges[0].to_value = "Delivered")), "SCHEMA", "edges[0]");
  });

  it("edge with neither to nor to_value", () => {
    expectError(make(BASE, (p) => delete p.edges[0].to), "SCHEMA", "edges[0].to_value");
  });

  it("empty to_value list", () => {
    expectError(make(BASE, (p) => (p.edges[0] = { from: "o", property: "status", to_value: [] })), "SCHEMA", "edges[0].to_value");
  });

  it("multi-hop field ref", () => {
    expectError(make(BASE, (p) => (p.fields[0].ref = "o.customer.name")), "SCHEMA", "fields[0].ref");
  });

  it("multi-hop operand ref", () => {
    expectError(
      make(BASE, (p) => (p.filters = { is_set: { ref: "o.customer.name" } })),
      "SCHEMA",
      "filters.is_set.ref",
    );
  });

  it("integer literal with a string value", () => {
    expectError(
      make(BASE, (p) => (p.filters = { cmp: ">", left: { ref: "o.order_date" }, right: { value: "3", type: "integer" } })),
      "SCHEMA",
      "filters.right.value",
    );
  });

  it("date literal in the wrong format", () => {
    expectError(
      make(BASE, (p) => (p.filters = { cmp: ">", left: { ref: "o.order_date" }, right: { value: "01/02/2024", type: "date" } })),
      "SCHEMA",
      "filters.right.value",
    );
  });

  it("decimal literal given as a string", () => {
    expectError(
      make(BASE, (p) => (p.filters = { cmp: ">", left: { ref: "o.order_date" }, right: { value: "1.5", type: "decimal" } })),
      "SCHEMA",
      "filters.right.value",
    );
  });

  it("unknown condition shape", () => {
    expectError(make(BASE, (p) => (p.filters = { between: [1, 2] })), "SCHEMA", "filters");
  });

  it("empty and", () => {
    expectError(make(BASE, (p) => (p.filters = { and: [] })), "SCHEMA", "filters.and");
  });

  it("unknown key inside a condition", () => {
    expectError(
      make(BASE, (p) => (p.filters = { is_set: { ref: "customer_name" }, extra: true })),
      "SCHEMA",
      "filters.extra",
    );
  });

  it("is_set on a literal", () => {
    expectError(
      make(BASE, (p) => (p.filters = { is_set: { value: 1, type: "integer" } })),
      "SCHEMA",
      "filters.is_set.ref",
    );
    expect(errorOf(make(BASE, (p) => (p.filters = { is_set: { value: 1, type: "integer" } })))).toHaveProperty(
      "message",
      expect.stringContaining("BOUND needs a variable"),
    );
  });

  it("days_between with one argument", () => {
    expectError(
      make(BASE, (p) => (p.computed = [{ as: "d", expr: { fn: "days_between", args: [{ ref: "o.order_date" }] } }])),
      "SCHEMA",
      "computed[0].expr.args",
    );
  });

  it("unknown function", () => {
    expectError(
      make(BASE, (p) => (p.computed = [{ as: "d", expr: { fn: "sqrt", args: [{ ref: "o.order_date" }] } }])),
      "SCHEMA",
      "computed[0].expr.fn",
    );
  });

  it("select query without select", () => {
    expectError(make(BASE, (p) => delete p.select), "SCHEMA", "select");
  });

  it("repeated name in select", () => {
    expectError(make(BASE, (p) => (p.select = ["customer_name", "customer_name"])), "SCHEMA", "select");
  });

  it("sum without of", () => {
    expectError(make(GROUPED, (p) => (p.aggregates = [{ as: "orders", fn: "sum" }])), "SCHEMA", "aggregates[0].of");
  });

  it("pin entry that is not an absolute IRI", () => {
    expectError(make(BASE, (p) => (p.nodes[0].pin = ["mumbai city"])), "SCHEMA", "nodes[0].pin[0]");
  });

  it("join with a non-empty on and no mode", () => {
    expectError(
      make(GROUPED, (p) => (p.subplans = [make(SUBPLAN, (s) => delete s.join.mode)])),
      "SCHEMA",
      "subplans[0].join.mode",
    );
  });

  it("subplan plan with a key only the top level may have", () => {
    expectError(
      make(GROUPED, (p) => (p.subplans = [make(SUBPLAN, (s) => (s.plan.ir_version = "1.0"))])),
      "SCHEMA",
      "subplans[0].plan.ir_version",
    );
  });

  it("nested subplans", () => {
    expectError(
      make(GROUPED, (p) => (p.subplans = [make(SUBPLAN, (s) => (s.plan.subplans = []))])),
      "SCHEMA",
      "subplans[0].plan.subplans",
    );
  });

  it("empty exclude block", () => {
    expectError(make(BASE, (p) => (p.exclude = [{}])), "SCHEMA", "exclude[0]");
  });
});

describe("C2 unsupported → UNSUPPORTED", () => {
  it("refuses the unsupported shape", () => {
    expectError({ unsupported: "needs a time series" }, "UNSUPPORTED", "unsupported");
  });

  it("unsupported with other keys is a schema error", () => {
    expectError({ unsupported: "x", nodes: [] }, "SCHEMA", "nodes");
  });
});

describe("config → SCHEMA under config", () => {
  it("missing names", () => {
    expectError(BASE, "SCHEMA", "config.names", make(CONFIG, (c) => delete c.names));
  });

  it("unknown dialect", () => {
    expectError(BASE, "SCHEMA", "config.dialect", make(CONFIG, (c) => (c.dialect = "virtuoso")));
  });

  it("name mapped to a non-IRI", () => {
    expectError(
      BASE,
      "SCHEMA",
      "config.names.classes.Customer",
      make(CONFIG, (c) => (c.names.classes.Customer = "not an iri")),
    );
  });
});

describe("C3 resolved → UNRESOLVED", () => {
  it("main node with pin_mentions", () => {
    const err = expectError(make(BASE, (p) => (p.nodes[1].pin_mentions = ["#42"])), "UNRESOLVED", "nodes[1]");
    expect(err.message).toContain("'o'");
  });

  it("exclude-local node with pin_mentions", () => {
    expectError(
      make(BASE, (p) => (p.exclude = [{ nodes: [{ var: "x", class: "ReturnRequest", pin_mentions: ["R1"] }] }])),
      "UNRESOLVED",
      "exclude[0].nodes[0]",
    );
  });

  it("subplan node with pin_mentions", () => {
    expectError(
      make(GROUPED, (p) => (p.subplans = [make(SUBPLAN, (s) => (s.plan.nodes[0].pin_mentions = ["Ravi"]))])),
      "UNRESOLVED",
      "subplans[0].plan.nodes[0]",
    );
  });
});

describe("C4 names → UNKNOWN_NAME", () => {
  it("unknown class", () => {
    expectError(make(BASE, (p) => (p.nodes[0].class = "Client")), "UNKNOWN_NAME", "nodes[0].class");
  });

  it("unknown edge property, with a suggestion", () => {
    const err = expectError(
      make(BASE, (p) => p.edges.push({ from: "o", property: "hasLine", to: "c" })),
      "UNKNOWN_NAME",
      "edges[1].property",
    );
    expect(err.message).toContain("did you mean 'has_line'");
  });

  it("unknown value in a to_value list", () => {
    expectError(
      make(BASE, (p) => p.edges.push({ from: "o", property: "status", to_value: ["Delivered", "Lost"] })),
      "UNKNOWN_NAME",
      "edges[1].to_value[1]",
    );
  });

  it("unknown property in a field ref", () => {
    expectError(make(BASE, (p) => (p.fields[0].ref = "c.full_name")), "UNKNOWN_NAME", "fields[0].ref");
  });

  it("unknown property in a dotted ref", () => {
    expectError(
      make(BASE, (p) => (p.filters = { is_set: { ref: "o.shipped_on" } })),
      "UNKNOWN_NAME",
      "filters.is_set.ref",
    );
  });

  it("unknown enum literal", () => {
    expectError(
      make(BASE, (p) => (p.filters = { in: { ref: "o" }, values: [{ value: "Returned", type: "enum" }] })),
      "UNKNOWN_NAME",
      "filters.values[0].value",
    );
  });

  it("a subplan output is not checked as a property", () => {
    const p = make(GROUPED, (q) => {
      q.subplans = [SUBPLAN];
      q.group_by.push("prev.orders");
      q.select.push("prev.orders");
    });
    expect(() => check(p, CONFIG)).not.toThrow();
  });
});

describe("C5 references → UNKNOWN_REF", () => {
  it("edge to an unknown node", () => {
    expectError(make(BASE, (p) => (p.edges[0].to = "k")), "UNKNOWN_REF", "edges[0].to");
  });

  it("select of an unknown name", () => {
    expectError(make(BASE, (p) => (p.select = ["phone"])), "UNKNOWN_REF", "select[0]");
  });

  it("field on an unknown node", () => {
    expectError(make(BASE, (p) => (p.fields[0].ref = "k.name")), "UNKNOWN_REF", "fields[0].ref");
  });

  it("subplan output that is not exported", () => {
    expectError(
      make(GROUPED, (p) => {
        p.subplans = [SUBPLAN];
        p.group_by.push("prev.customers");
      }),
      "UNKNOWN_REF",
      "group_by[2]",
    );
  });

  it("exclude-local node used outside its block", () => {
    expectError(
      make(BASE, (p) => {
        p.exclude = [{ nodes: [{ var: "x", class: "ReturnRequest" }], edges: [{ from: "x", property: "return_of", to: "o" }] }];
        p.filters = { is_set: { ref: "x" } };
      }),
      "UNKNOWN_REF",
      "filters.is_set.ref",
    );
  });

  it("exclude block may use outer nodes and its own nodes", () => {
    const p = make(BASE, (q) => {
      q.exclude = [
        {
          nodes: [{ var: "x", class: "ReturnRequest" }],
          edges: [{ from: "x", property: "return_of", to: "o" }],
          filters: { is_set: { ref: "x" } },
        },
      ];
    });
    expect(() => check(p, CONFIG)).not.toThrow();
  });

  it("computed referencing a later computed", () => {
    expectError(
      make(BASE, (p) => {
        p.computed = [
          { as: "a", expr: { op: "+", left: { ref: "b" }, right: { value: 1, type: "integer" } } },
          { as: "b", expr: { value: 1, type: "integer" } },
        ];
      }),
      "UNKNOWN_REF",
      "computed[0].expr.left.ref",
    );
  });

  it("computed referencing itself", () => {
    expectError(
      make(BASE, (p) => (p.computed = [{ as: "a", expr: { op: "+", left: { ref: "a" }, right: { value: 1, type: "integer" } } }])),
      "UNKNOWN_REF",
      "computed[0].expr.left.ref",
    );
  });

  it("subplan cannot see outer names", () => {
    expectError(
      make(GROUPED, (p) => (p.subplans = [make(SUBPLAN, (s) => s.plan.select.push("customer_name"))])),
      "UNKNOWN_REF",
      "subplans[0].plan.select[2]",
    );
  });
});

describe("C6 uniqueness → DUPLICATE", () => {
  it("field alias equal to a node var", () => {
    expectError(make(BASE, (p) => (p.fields[0].as = "c")), "DUPLICATE", "fields[0].as");
  });

  it("subplan name equal to a node var", () => {
    expectError(
      make(GROUPED, (p) => (p.subplans = [make(SUBPLAN, (s) => (s.name = "o"))])),
      "DUPLICATE",
      "subplans[0].name",
    );
  });

  it("aggregate alias equal to a computed alias", () => {
    expectError(
      make(GROUPED, (p) => (p.computed = [{ as: "orders", expr: { value: 1, type: "integer" } }])),
      "DUPLICATE",
      "aggregates[0].as",
    );
  });

  it("exclude-local node reusing an outer name", () => {
    expectError(
      make(BASE, (p) => (p.exclude = [{ nodes: [{ var: "c", class: "ReturnRequest" }] }])),
      "DUPLICATE",
      "exclude[0].nodes[0].var",
    );
  });

  it("exclude-local names may repeat across blocks", () => {
    const block = { nodes: [{ var: "x", class: "ReturnRequest" }], edges: [{ from: "x", property: "return_of", to: "o" }] };
    expect(() => check(make(BASE, (p) => (p.exclude = [block, block])), CONFIG)).not.toThrow();
  });

  it("identifier equal to a dotted-ref variable", () => {
    expectError(
      make(BASE, (p) => {
        p.fields.push({ as: "o_order_date", ref: "o.order_date" });
        p.filters = { is_set: { ref: "o.order_date" } };
      }),
      "DUPLICATE",
      "filters.is_set.ref",
    );
  });

  it("two dotted refs sharing one variable", () => {
    const cfg = make(CONFIG, (c) => (c.names.properties.date = EX + "date"));
    expectError(
      make(BASE, (p) => {
        p.nodes.push({ var: "o_order", class: "Order" });
        p.filters = {
          and: [{ is_set: { ref: "o.order_date" } }, { is_set: { ref: "o_order.date" } }],
        };
      }),
      "DUPLICATE",
      "filters.and[1].is_set.ref",
      cfg,
    );
  });

  it("identifier starting with a subplan prefix", () => {
    expectError(
      make(GROUPED, (p) => {
        p.subplans = [SUBPLAN];
        p.fields.push({ as: "prev__orders", ref: "c.phone" });
      }),
      "DUPLICATE",
      "fields[1].as",
    );
  });

  it("duplicate inside a subplan plan", () => {
    expectError(
      make(GROUPED, (p) => (p.subplans = [make(SUBPLAN, (s) => (s.plan.aggregates[0].as = "o"))])),
      "DUPLICATE",
      "subplans[0].plan.aggregates[0].as",
    );
  });
});

describe("C7 grouping → GROUPING", () => {
  it("selected field missing from group_by", () => {
    const err = expectError(
      make(GROUPED, (p) => {
        p.fields.push({ as: "phone", ref: "c.phone", optional: true });
        p.select.splice(1, 0, "phone");
      }),
      "GROUPING",
      "select[1]",
    );
    expect(err.message).toContain("'phone' is selected next to aggregates but missing from group_by");
  });

  it("order_by of an ungrouped dotted ref", () => {
    expectError(
      make(GROUPED, (p) => (p.order_by = [{ by: "o.order_date", dir: "asc" }])),
      "GROUPING",
      "order_by[0].by",
    );
  });

  it("having with an ungrouped name", () => {
    expectError(
      make(GROUPED, (p) => (p.having = { cmp: ">", left: { ref: "orders" }, right: { ref: "o" } })),
      "GROUPING",
      "having.right.ref",
    );
  });

  it("ungrouped name inside a selected post-aggregate computed", () => {
    const err = expectError(
      make(GROUPED, (p) => {
        p.fields.push({ as: "qty", ref: "o.has_line" });
        p.computed = [{ as: "ratio", expr: { op: "/", left: { ref: "orders" }, right: { ref: "qty" } } }];
        p.select.push("ratio");
      }),
      "GROUPING",
      "select[2]",
    );
    expect(err.message).toContain("post-aggregate computed 'ratio'");
  });

  it("group_by without aggregates still requires grouping", () => {
    expectError(
      make(BASE, (p) => {
        p.group_by = ["c"];
      }),
      "GROUPING",
      "select[0]",
    );
  });

  it("subplan output must be grouped too", () => {
    const p = make(GROUPED, (q) => {
      q.subplans = [SUBPLAN];
      q.select.push("prev.orders");
    });
    expectError(p, "GROUPING", "select[2]");
    const ok = make(p, (q) => q.group_by.push("prev.orders"));
    expect(() => check(ok, CONFIG)).not.toThrow();
  });
});

describe("C8 aggregate scope → AGG_SCOPE", () => {
  it("aggregate alias in filters", () => {
    expectError(
      make(GROUPED, (p) => (p.filters = { cmp: ">", left: { ref: "orders" }, right: { value: 1, type: "integer" } })),
      "AGG_SCOPE",
      "filters.left.ref",
    );
  });

  it("post-aggregate computed in filters", () => {
    expectError(
      make(GROUPED, (p) => {
        p.computed = [{ as: "double", expr: { op: "*", left: { ref: "orders" }, right: { value: 2, type: "integer" } } }];
        p.filters = { cmp: ">", left: { ref: "double" }, right: { value: 1, type: "integer" } };
      }),
      "AGG_SCOPE",
      "filters.left.ref",
    );
  });

  it("aggregate of an aggregate", () => {
    expectError(
      make(GROUPED, (p) => p.aggregates.push({ as: "most", fn: "max", of: "orders" })),
      "AGG_SCOPE",
      "aggregates[1].of",
    );
  });

  it("aggregate alias in group_by", () => {
    expectError(make(GROUPED, (p) => p.group_by.push("orders")), "AGG_SCOPE", "group_by[2]");
  });

  it("aggregate alias in exclude filters", () => {
    expectError(
      make(GROUPED, (p) => (p.exclude = [{ filters: { cmp: ">", left: { ref: "orders" }, right: { value: 1, type: "integer" } } }])),
      "AGG_SCOPE",
      "exclude[0].filters.left.ref",
    );
  });
});

describe("C9 joins → JOIN", () => {
  it("inner join variable not in plan.select", () => {
    expectError(
      make(GROUPED, (p) => (p.subplans = [make(SUBPLAN, (s) => (s.plan.select = ["orders"]))])),
      "JOIN",
      "subplans[0].join.on[0].inner",
    );
  });

  it("outer join variable that does not exist", () => {
    expectError(
      make(GROUPED, (p) => (p.subplans = [make(SUBPLAN, (s) => (s.join.on[0].outer = "k"))])),
      "JOIN",
      "subplans[0].join.on[0].outer",
    );
  });

  it("outer join variable that is an aggregate", () => {
    expectError(
      make(GROUPED, (p) => (p.subplans = [make(SUBPLAN, (s) => (s.join.on[0].outer = "orders"))])),
      "JOIN",
      "subplans[0].join.on[0].outer",
    );
  });

  it("inner join variable that is an aggregate", () => {
    expectError(
      make(GROUPED, (p) => (p.subplans = [make(SUBPLAN, (s) => (s.join.on[0].inner = "orders"))])),
      "JOIN",
      "subplans[0].join.on[0].inner",
    );
  });

  it("same inner variable joined twice", () => {
    expectError(
      make(GROUPED, (p) =>
        (p.subplans = [make(SUBPLAN, (s) => s.join.on.push({ outer: "customer_name", inner: "c" }))]),
      ),
      "JOIN",
      "subplans[0].join.on[1].inner",
    );
  });
});

describe("C10 ask → ASK_SHAPE", () => {
  const ask = make(BASE, (p) => {
    p.query_type = "ask";
    delete p.select;
  });

  it("plain ask passes", () => {
    expect(() => check(ask, CONFIG)).not.toThrow();
  });

  it("ask with select", () => {
    expectError(make(ask, (p) => (p.select = ["customer_name"])), "ASK_SHAPE", "select");
  });

  it("ask with order_by", () => {
    expectError(make(ask, (p) => (p.order_by = [{ by: "customer_name", dir: "asc" }])), "ASK_SHAPE", "order_by");
  });

  it("ask with limit", () => {
    expectError(make(ask, (p) => (p.limit = 1)), "ASK_SHAPE", "limit");
  });
});

describe("check order", () => {
  it("UNRESOLVED is reported before UNKNOWN_NAME", () => {
    expectError(
      make(BASE, (p) => {
        p.nodes[0].class = "Client";
        p.nodes[1].pin_mentions = ["#1"];
      }),
      "UNRESOLVED",
      "nodes[1]",
    );
  });

  it("the first error in document order wins", () => {
    expectError(
      make(BASE, (p) => {
        p.nodes[1].class = "Purchase";
        p.edges[0].property = "buyer";
      }),
      "UNKNOWN_NAME",
      "nodes[1].class",
    );
  });
});
