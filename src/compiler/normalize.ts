/**
 * Stage 2 — NORMALIZE.
 *
 * Turns a checked Plan into a NormalizedPlan: catalog names become IRIs,
 * references become variables or expressions, and every pattern is placed
 * in its SPEC §12 slot. All decisions are made here; build.ts only converts
 * this structure into a SPARQL.js AST.
 *
 * Input must have passed check() — lookups that check() guarantees are
 * asserted, not re-validated.
 */
import { CompileError } from "./errors.js";
import type {
  Aggregate,
  CompilerConfig,
  Condition,
  Edge,
  LiteralOperand,
  Operand,
  Plan,
} from "../types.js";

// ---------------------------------------------------------------------------
// Normalized structure
// ---------------------------------------------------------------------------

export const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const XSD = "http://www.w3.org/2001/XMLSchema#";

export type Term =
  | { kind: "var"; name: string }
  | { kind: "iri"; value: string }
  | { kind: "literal"; lexical: string; datatype: string };

export interface Triple {
  s: Term;
  p: string;
  o: Term;
}

export interface Values {
  variable: string;
  iris: string[];
}

export type Operator = "&&" | "||" | "!" | "=" | "!=" | "<" | "<=" | ">" | ">=" | "+" | "-" | "*" | "/";
export type BuiltIn = "STR" | "LCASE" | "CONTAINS" | "STRSTARTS" | "STRENDS" | "REGEX" | "BOUND";
export type AggregateFunction = "COUNT" | "SUM" | "AVG" | "MIN" | "MAX";

export type Expr =
  | Term
  | { kind: "op"; op: Operator; args: Expr[] }
  | { kind: "in"; arg: Expr; list: Expr[] }
  | { kind: "call"; fn: BuiltIn; args: Expr[] }
  | { kind: "aggregate"; fn: AggregateFunction; distinct: boolean; arg: Expr | "*" };

export type Projection = { kind: "var"; name: string } | { kind: "expr"; expr: Expr; as: string };

/** One group graph pattern; each slot is one step of the SPEC §12 emission order. */
export interface Group {
  /** 1. pinned-node VALUES (node order), then to_value-list VALUES (edge order) */
  values: Values[];
  /** 2. class triples (node order) */
  classTriples: Triple[];
  /** 3. edges (IR order) */
  edgeTriples: Triple[];
  /** 4. required fields (IR order) */
  fieldTriples: Triple[];
  /** 5. dotted-ref triples (first-use order) */
  dottedTriples: Triple[];
  /** 8. the one FILTER for `filters` */
  filter?: Expr;
  // 6 OPTIONAL groups, 7 BINDs, 9 FILTER NOT EXISTS, 10 subplans: phases 4–5.
}

export interface NormalizedPlan {
  queryType: "select" | "ask";
  where: Group;
  /** select order; empty for ask */
  projection: Projection[];
  distinct: boolean;
  groupBy: Term[];
  /** aggregate aliases already expanded */
  having?: Expr;
  orderBy: { expr: Expr; descending: boolean }[];
  limit?: number;
  offset?: number;
  prefixes: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const v = (name: string): Term => ({ kind: "var", name });
const iri = (value: string): Term => ({ kind: "iri", value });
const lit = (lexical: string, type: string): Term => ({ kind: "literal", lexical, datatype: XSD + type });

function splitRef(ref: string): [string, string | undefined] {
  const dot = ref.indexOf(".");
  return dot < 0 ? [ref, undefined] : [ref.slice(0, dot), ref.slice(dot + 1)];
}

function lookup(map: Record<string, string>, name: string, what: string): string {
  if (!Object.hasOwn(map, name)) {
    throw new CompileError("INTERNAL", "", `unchecked ${what} '${name}' reached normalize`);
  }
  return map[name]!;
}

/** xsd:decimal lexical form of a JSON number (never exponent notation). */
export function decimalLexical(n: number): string {
  if (!Number.isFinite(n)) throw new CompileError("INTERNAL", "", `non-finite decimal ${n}`);
  return n.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 100 });
}

/** Reject constructs that later phases implement, instead of skipping them. */
function rejectUnimplemented(plan: Plan): void {
  const notYet = (path: string, what: string, phase: number): never => {
    throw new CompileError("INTERNAL", path, `${what} is not implemented yet (phase ${phase})`);
  };
  if (plan.computed?.length) notYet("computed[0]", "computed", 4);
  if (plan.exclude?.length) notYet("exclude[0]", "exclude", 4);
  if (plan.subplans?.length) notYet("subplans[0]", "subplans", 5);
  plan.edges?.forEach((e, i) => {
    if (e.optional === true) notYet(`edges[${i}].optional`, "optional edges", 4);
  });
  plan.fields?.forEach((f, i) => {
    if (f.optional === true) notYet(`fields[${i}].optional`, "optional fields", 4);
  });
}

// ---------------------------------------------------------------------------
// Normalize
// ---------------------------------------------------------------------------

export function normalize(plan: Plan, config: CompilerConfig): NormalizedPlan {
  rejectUnimplemented(plan);
  const { classes, properties, values } = config.names;

  const nodeVars = new Set(plan.nodes.map((n) => n.var));
  const fieldAliases = new Set((plan.fields ?? []).map((f) => f.as));

  // Dotted refs: "n.p" → variable n_p, triple emitted once, in first-use order.
  const dotted = new Map<string, string>();
  const dottedTriples: Triple[] = [];
  const dottedVar = (node: string, prop: string): Term => {
    const key = `${node}.${prop}`;
    let name = dotted.get(key);
    if (name === undefined) {
      name = `${node}_${prop}`;
      dotted.set(key, name);
      dottedTriples.push({ s: v(node), p: lookup(properties, prop, "property"), o: v(name) });
    }
    return v(name);
  };

  // Row-level reference: node, field or dotted ref → variable.
  const rowRef = (ref: string): Term => {
    const [head, prop] = splitRef(ref);
    if (prop !== undefined) return dottedVar(head, prop);
    if (nodeVars.has(head) || fieldAliases.has(head)) return v(head);
    throw new CompileError("INTERNAL", "", `reference '${ref}' is not row-level`);
  };

  // Aggregates: alias → expression. Built in IR order (registers dotted refs used in `of`).
  const aggregates = new Map<string, Expr>();
  const aggregateExpr = (a: Aggregate): Expr => ({
    kind: "aggregate",
    fn: a.fn.toUpperCase() as AggregateFunction,
    distinct: a.distinct === true,
    arg: a.of === undefined ? "*" : rowRef(a.of),
  });

  // Post-aggregate reference (having, select, order_by): aggregate alias → its expression.
  const postRef = (ref: string): Expr => aggregates.get(ref) ?? rowRef(ref);

  const literal = (op: LiteralOperand): Term => {
    switch (op.type) {
      case "string":
        return lit(String(op.value), "string");
      case "integer":
        return lit(String(op.value), "integer");
      case "decimal":
        return lit(decimalLexical(op.value as number), "decimal");
      case "boolean":
        return lit(String(op.value), "boolean");
      case "date":
        return lit(String(op.value), "date");
      case "datetime":
        return lit(String(op.value), "dateTime");
      case "enum":
        return iri(lookup(values, String(op.value), "value"));
    }
  };

  const operand = (op: Operand, resolveRef: (ref: string) => Expr): Expr =>
    "ref" in op ? resolveRef(op.ref) : literal(op);

  const condition = (c: Condition, resolveRef: (ref: string) => Expr): Expr => {
    const sub = (x: Condition): Expr => condition(x, resolveRef);
    const opnd = (x: Operand): Expr => operand(x, resolveRef);
    if ("and" in c) return { kind: "op", op: "&&", args: c.and.map(sub) };
    if ("or" in c) return { kind: "op", op: "||", args: c.or.map(sub) };
    if ("not" in c) return { kind: "op", op: "!", args: [sub(c.not)] };
    if ("cmp" in c) return { kind: "op", op: c.cmp, args: [opnd(c.left), opnd(c.right)] };
    if ("in" in c) return { kind: "in", arg: opnd(c.in), list: c.values.map(opnd) };
    if ("match" in c) {
      const text = lit(c.value, "string");
      const subject: Expr = { kind: "call", fn: "STR", args: [opnd(c.left)] };
      const ignoreCase = c.ignore_case === true;
      if (c.match === "regex") {
        return { kind: "call", fn: "REGEX", args: ignoreCase ? [subject, text, lit("i", "string")] : [subject, text] };
      }
      const fn: BuiltIn = c.match === "contains" ? "CONTAINS" : c.match === "starts_with" ? "STRSTARTS" : "STRENDS";
      const args: Expr[] = ignoreCase
        ? [
            { kind: "call", fn: "LCASE", args: [subject] },
            { kind: "call", fn: "LCASE", args: [text] },
          ]
        : [subject, text];
      return { kind: "call", fn, args };
    }
    const target = opnd(c.is_set);
    if (target.kind !== "var") {
      throw new CompileError("INTERNAL", "", "is_set needs a variable; an aggregate cannot be tested with BOUND");
    }
    return { kind: "call", fn: "BOUND", args: [target] };
  };

  // --- Group slots, in SPEC §12 order --------------------------------------

  const groupValues: Values[] = [];
  plan.nodes.forEach((n) => {
    if (n.pin !== undefined) groupValues.push({ variable: n.var, iris: [...n.pin] });
  });

  const classTriples: Triple[] = plan.nodes.map((n) => ({
    s: v(n.var),
    p: RDF_TYPE,
    o: iri(lookup(classes, n.class, "class")),
  }));

  const edgeTriples: Triple[] = (plan.edges ?? []).map((e: Edge, i) => {
    const s = v(e.from);
    const p = lookup(properties, e.property, "property");
    if (e.to !== undefined) return { s, p, o: v(e.to) };
    if (typeof e.to_value === "string") return { s, p, o: iri(lookup(values, e.to_value, "value")) };
    const fresh = `__e${i}`;
    groupValues.push({ variable: fresh, iris: e.to_value.map((x) => lookup(values, x, "value")) });
    return { s, p, o: v(fresh) };
  });

  const fieldTriples: Triple[] = (plan.fields ?? []).map((f) => {
    const [node, prop] = splitRef(f.ref);
    return { s: v(node), p: lookup(properties, prop!, "property"), o: v(f.as) };
  });

  // Sections that may register dotted refs, in SPEC §12 step-5 scan order:
  // (computed), filters, (exclude), group_by, aggregates, having, select, order_by.
  const filter = plan.filters ? condition(plan.filters, rowRef) : undefined;
  const groupBy = (plan.group_by ?? []).map(rowRef);
  (plan.aggregates ?? []).forEach((a) => aggregates.set(a.as, aggregateExpr(a)));
  const having = plan.having ? condition(plan.having, postRef) : undefined;

  const selected = new Set(plan.select ?? []);
  const projection: Projection[] = (plan.select ?? []).map((name) => {
    const agg = aggregates.get(name);
    if (agg !== undefined) return { kind: "expr", expr: agg, as: name };
    const term = rowRef(name);
    if (term.kind !== "var") throw new CompileError("INTERNAL", "", `select '${name}' is not a variable`);
    return { kind: "var", name: term.name };
  });

  // An aggregate alias that is selected is ordered by its variable; otherwise by its expression.
  const orderBy = (plan.order_by ?? []).map((o) => ({
    expr: aggregates.has(o.by) && selected.has(o.by) ? v(o.by) : postRef(o.by),
    descending: o.dir === "desc",
  }));

  const where: Group = {
    values: groupValues,
    classTriples,
    edgeTriples,
    fieldTriples,
    dottedTriples,
    ...(filter !== undefined && { filter }),
  };

  return {
    queryType: plan.query_type,
    where,
    projection,
    distinct: plan.distinct === true,
    groupBy,
    ...(having !== undefined && { having }),
    orderBy,
    ...(plan.limit !== undefined && { limit: plan.limit }),
    ...(plan.offset !== undefined && { offset: plan.offset }),
    prefixes: { ...config.prefixes },
  };
}
