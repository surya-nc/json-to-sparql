/**
 * Stage 3 — BUILD AST.
 *
 * Mechanical conversion of a NormalizedPlan into a SPARQL.js query AST.
 * No decisions are made here: order and content come from normalize.ts.
 */
import { DataFactory } from "rdf-data-factory";
import sparqljs from "sparqljs";
import type * as S from "sparqljs";
import { internalError } from "./errors.js";
import type { Expr, Group, NormalizedPlan, SelectIR, Term, Triple } from "./ir.js";

const factory = new DataFactory();

function term(t: Term): S.VariableTerm | S.IriTerm | S.LiteralTerm {
  switch (t.kind) {
    case "var":
      return factory.variable(t.name);
    case "iri":
      return factory.namedNode(t.value);
    case "literal":
      return factory.literal(t.lexical, factory.namedNode(t.datatype));
  }
}

function triple(t: Triple): S.Triple {
  return {
    subject: term(t.s) as S.Triple["subject"],
    predicate: factory.namedNode(t.p),
    object: term(t.o),
  };
}

function operation(operator: string, args: Array<S.Expression | S.Pattern>): S.OperationExpression {
  return { type: "operation", operator, args };
}

/** n-ary && / || become left-nested binary operations: ((a && b) && c). */
function fold(operator: string, args: S.Expression[]): S.Expression {
  const [first, ...rest] = args;
  if (first === undefined) throw internalError(`empty ${operator}`);
  return rest.reduce<S.Expression>((acc, x) => operation(operator, [acc, x]), first);
}

export function expression(e: Expr): S.Expression {
  switch (e.kind) {
    case "var":
    case "iri":
    case "literal":
      return term(e);
    case "op": {
      const args = e.args.map(expression);
      if (e.op === "&&" || e.op === "||") return fold(e.op, args);
      return operation(e.op, args);
    }
    case "in":
      return operation("in", [expression(e.arg), e.list.map(expression)]);
    case "call":
      return operation(e.fn.toLowerCase(), e.args.map(expression));
    case "aggregate":
      return {
        type: "aggregate",
        aggregation: e.fn.toLowerCase(),
        distinct: e.distinct,
        expression: e.arg === "*" ? new sparqljs.Wildcard() : expression(e.arg),
      };
  }
}

/** Group slots in SPEC §12 order; an optional group's introducing edge comes first (SPEC §3). */
export function group(g: Group): S.Pattern[] {
  const patterns: S.Pattern[] = [];
  const triples = [...g.classTriples, ...g.edgeTriples, ...g.fieldTriples, ...g.dottedTriples];
  if (g.lead !== undefined) {
    if (g.values.length === 0) triples.unshift(g.lead);
    else patterns.push({ type: "bgp", triples: [triple(g.lead)] });
  }
  for (const values of g.values) {
    patterns.push({
      type: "values",
      values: values.iris.map((value) => ({ [`?${values.variable}`]: factory.namedNode(value) })),
    });
  }
  if (triples.length > 0) patterns.push({ type: "bgp", triples: triples.map(triple) });
  for (const optional of g.optionals) patterns.push({ type: "optional", patterns: group(optional) });
  for (const bind of g.binds) {
    patterns.push({ type: "bind", variable: factory.variable(bind.variable), expression: expression(bind.expr) });
  }
  if (g.filter !== undefined) patterns.push({ type: "filter", expression: expression(g.filter) });
  for (const block of g.notExists) {
    patterns.push({
      type: "filter",
      expression: operation("notexists", [{ type: "group", patterns: group(block) }]),
    });
  }
  for (const sub of g.subqueries) {
    const query = select(sub.query, {});
    patterns.push(sub.optional ? { type: "optional", patterns: [query] } : { type: "group", patterns: [query] });
  }
  return patterns;
}

/** Solution modifiers SPARQL 1.1 allows on both SELECT and ASK. */
type Modifiers = Pick<S.SelectQuery, "group" | "having" | "order" | "limit" | "offset">;

function modifiers(plan: SelectIR): Modifiers {
  const out: Modifiers = {};
  if (plan.groupBy.length > 0) out.group = plan.groupBy.map((t) => ({ expression: term(t) }));
  if (plan.having !== undefined) out.having = [expression(plan.having)];
  if (plan.orderBy.length > 0) {
    out.order = plan.orderBy.map((o) => ({
      expression: expression(o.expr),
      ...(o.descending && { descending: true }),
    }));
  }
  if (plan.limit !== undefined) out.limit = plan.limit;
  if (plan.offset !== undefined) out.offset = plan.offset;
  return out;
}

/** A SELECT query: the main query, or a sub-SELECT (empty prefixes). */
function select(s: SelectIR, prefixes: Record<string, string>): S.SelectQuery {
  const variables: S.Variable[] = s.projection.map((p) =>
    p.kind === "var"
      ? factory.variable(p.name)
      : { expression: expression(p.expr), variable: factory.variable(p.as) },
  );
  return {
    type: "query",
    prefixes,
    queryType: "SELECT",
    variables,
    where: group(s.where),
    ...(s.distinct && { distinct: true }),
    ...modifiers(s),
  };
}

export function build(plan: NormalizedPlan): S.SelectQuery | (S.AskQuery & Modifiers) {
  if (plan.queryType === "ask") {
    return { type: "query", prefixes: { ...plan.prefixes }, queryType: "ASK", where: group(plan.where), ...modifiers(plan) };
  }
  return select(plan, { ...plan.prefixes });
}
