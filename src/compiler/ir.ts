/**
 * The normalized, SPARQL-shaped intermediate structure produced by
 * normalize.ts and consumed by build.ts (and by function implementations).
 */

export const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
export const XSD = "http://www.w3.org/2001/XMLSchema#";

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

/** SPARQL 1.1 built-in functions the compiler emits. */
export type BuiltIn =
  | "STR"
  | "LCASE"
  | "UCASE"
  | "STRLEN"
  | "CONTAINS"
  | "STRSTARTS"
  | "STRENDS"
  | "REGEX"
  | "BOUND"
  | "YEAR"
  | "MONTH"
  | "DAY"
  | "ROUND"
  | "ABS"
  | "FLOOR"
  | "COALESCE"
  | "NOW"
  | "IF";

export type AggregateFunction = "COUNT" | "SUM" | "AVG" | "MIN" | "MAX";

export type Expr =
  | Term
  | { kind: "op"; op: Operator; args: Expr[] }
  | { kind: "in"; arg: Expr; list: Expr[] }
  | { kind: "call"; fn: BuiltIn; args: Expr[] }
  | { kind: "aggregate"; fn: AggregateFunction; distinct: boolean; arg: Expr | "*" };

export type Projection = { kind: "var"; name: string } | { kind: "expr"; expr: Expr; as: string };

export interface Bind {
  variable: string;
  expr: Expr;
}

/** One group graph pattern; the slots follow the SPEC §12 emission order. */
export interface Group {
  /** OPTIONAL groups only: the introducing optional edge, emitted first (SPEC §3). */
  lead?: Triple;
  /** 1. pinned-node VALUES (node order), then to_value-list VALUES (edge order) */
  values: Values[];
  /** 2. class triples (node order) */
  classTriples: Triple[];
  /** 3. edges (IR order) */
  edgeTriples: Triple[];
  /** 4. fields (IR order) */
  fieldTriples: Triple[];
  /** 5. dotted-ref triples (first-use order) */
  dottedTriples: Triple[];
  /** 6. OPTIONAL groups: optional edges (IR order), then optional fields (IR order) */
  optionals: Group[];
  /** 7. BINDs for row-level computed (IR order) */
  binds: Bind[];
  /** 8. the one FILTER for `filters` */
  filter?: Expr;
  /** 9. one FILTER NOT EXISTS per exclude block */
  notExists: Group[];
  /** 10. subplans (IR order): `{ SELECT … }`, or `OPTIONAL { SELECT … }` when optional */
  subqueries: { optional: boolean; query: SelectIR }[];
}

/** A SELECT: the main query body, or a subplan's sub-SELECT. */
export interface SelectIR {
  where: Group;
  /** select order; empty for ask */
  projection: Projection[];
  distinct: boolean;
  groupBy: Term[];
  /** aggregate aliases and post-aggregate computed already expanded */
  having?: Expr;
  orderBy: { expr: Expr; descending: boolean }[];
  limit?: number;
  offset?: number;
}

export interface NormalizedPlan extends SelectIR {
  queryType: "select" | "ask";
  prefixes: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Constructors
// ---------------------------------------------------------------------------

export const v = (name: string): Term => ({ kind: "var", name });
export const iri = (value: string): Term => ({ kind: "iri", value });
export const lit = (lexical: string, xsdType: string): Term => ({ kind: "literal", lexical, datatype: XSD + xsdType });
export const int = (n: number): Term => lit(String(n), "integer");
export const op = (o: Operator, ...args: Expr[]): Expr => ({ kind: "op", op: o, args });
export const call = (fn: BuiltIn, ...args: Expr[]): Expr => ({ kind: "call", fn, args });

export function emptyGroup(): Group {
  return {
    values: [],
    classTriples: [],
    edgeTriples: [],
    fieldTriples: [],
    dottedTriples: [],
    optionals: [],
    binds: [],
    notExists: [],
    subqueries: [],
  };
}

// ---------------------------------------------------------------------------
// Renaming (subplans, SPEC §10)
// ---------------------------------------------------------------------------

function renameTerm<T extends Term>(t: T, f: (name: string) => string): T {
  return t.kind === "var" ? { ...t, name: f(t.name) } : t;
}

function renameExpr(e: Expr, f: (name: string) => string): Expr {
  switch (e.kind) {
    case "var":
    case "iri":
    case "literal":
      return renameTerm(e, f);
    case "op":
      return { ...e, args: e.args.map((x) => renameExpr(x, f)) };
    case "in":
      return { ...e, arg: renameExpr(e.arg, f), list: e.list.map((x) => renameExpr(x, f)) };
    case "call":
      return { ...e, args: e.args.map((x) => renameExpr(x, f)) };
    case "aggregate":
      return { ...e, arg: e.arg === "*" ? "*" : renameExpr(e.arg, f) };
  }
}

function renameTriple(t: Triple, f: (name: string) => string): Triple {
  return { s: renameTerm(t.s, f), p: t.p, o: renameTerm(t.o, f) };
}

function renameGroup(g: Group, f: (name: string) => string): Group {
  const triples = (ts: Triple[]): Triple[] => ts.map((t) => renameTriple(t, f));
  return {
    ...(g.lead !== undefined && { lead: renameTriple(g.lead, f) }),
    values: g.values.map((x) => ({ variable: f(x.variable), iris: [...x.iris] })),
    classTriples: triples(g.classTriples),
    edgeTriples: triples(g.edgeTriples),
    fieldTriples: triples(g.fieldTriples),
    dottedTriples: triples(g.dottedTriples),
    optionals: g.optionals.map((x) => renameGroup(x, f)),
    binds: g.binds.map((b) => ({ variable: f(b.variable), expr: renameExpr(b.expr, f) })),
    ...(g.filter !== undefined && { filter: renameExpr(g.filter, f) }),
    notExists: g.notExists.map((x) => renameGroup(x, f)),
    subqueries: g.subqueries.map((x) => ({ optional: x.optional, query: renameSelect(x.query, f) })),
  };
}

/** Rename every variable of a SELECT (patterns, projection and modifiers). */
export function renameSelect(s: SelectIR, f: (name: string) => string): SelectIR {
  return {
    where: renameGroup(s.where, f),
    projection: s.projection.map((p) =>
      p.kind === "var" ? { kind: "var", name: f(p.name) } : { kind: "expr", expr: renameExpr(p.expr, f), as: f(p.as) },
    ),
    distinct: s.distinct,
    groupBy: s.groupBy.map((t) => renameTerm(t, f)),
    ...(s.having !== undefined && { having: renameExpr(s.having, f) }),
    orderBy: s.orderBy.map((o) => ({ expr: renameExpr(o.expr, f), descending: o.descending })),
    ...(s.limit !== undefined && { limit: s.limit }),
    ...(s.offset !== undefined && { offset: s.offset }),
  };
}
