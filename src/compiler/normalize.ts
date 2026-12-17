/**
 * Stage 2 — NORMALIZE.
 *
 * Turns a checked Plan into a NormalizedPlan: catalog names become IRIs,
 * references become variables or expressions, and every pattern is placed
 * in its SPEC §12 slot (optional groups per §3, computed per §7, exclude
 * blocks per §8). All decisions are made here; build.ts only converts this
 * structure into a SPARQL.js AST.
 *
 * Input must have passed check(): lookups that check() guarantees are
 * asserted, not re-validated.
 */
import { internalError } from "./errors.js";
import { functionsFor, type FunctionSet } from "./functions/standard.js";
import {
  call,
  emptyGroup,
  iri,
  lit,
  RDF_TYPE,
  renameSelect,
  v,
  type AggregateFunction,
  type BuiltIn,
  type Expr,
  type Group,
  type NormalizedPlan,
  type Projection,
  type SelectIR,
  type Term,
  type Triple,
} from "./ir.js";
import { groupOptional, type Grouping } from "./optional.js";
import { splitRef, walkBody } from "./walk.js";
import type {
  CompilerConfig,
  Condition,
  Edge,
  Expr as PlanExpr,
  Field,
  LiteralOperand,
  Node,
  Plan,
  PlanBody,
} from "../types.js";

export type { NormalizedPlan } from "./ir.js";

const internal = (message: string, path = ""): never => {
  throw internalError(message, path);
};

function lookup(map: Record<string, string>, name: string, what: string): string {
  if (!Object.hasOwn(map, name)) internal(`unchecked ${what} '${name}' reached normalize`);
  return map[name]!;
}

/** xsd:decimal lexical form of a JSON number (never exponent notation). */
export function decimalLexical(n: number): string {
  if (!Number.isFinite(n)) internal(`non-finite decimal ${n}`);
  return n.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 100 });
}

type Resolver = (ref: string) => Expr;

// ---------------------------------------------------------------------------
// Pattern layout of one group context (a plan body or an exclude block)
// ---------------------------------------------------------------------------

interface LayoutInput {
  /** Nodes owned by this context (their pins and class triples live here or in its optional groups). */
  nodes: readonly Node[];
  edges: readonly Edge[];
  fields: readonly Field[];
  grouping: Grouping;
  /** Fresh variable for a to_value list on edge i. */
  listVar: (edgeIndex: number) => string;
  names: CompilerConfig["names"];
}

/** Fill slots 1–4 and 6 of the context's own group (returned) and of its optional groups. */
function layout(input: LayoutInput): Group {
  const { nodes, edges, fields, grouping, names } = input;
  const root = emptyGroup();
  const groups: Group[] = grouping.groups.map(() => emptyGroup());
  const target = (node: string): Group => {
    const home = grouping.home.get(node);
    return home == null ? root : groups[home]!;
  };

  for (const n of nodes) {
    const g = target(n.var);
    if (n.pin !== undefined) g.values.push({ variable: n.var, iris: [...n.pin] });
    g.classTriples.push({ s: v(n.var), p: RDF_TYPE, o: iri(lookup(names.classes, n.class, "class")) });
  }

  edges.forEach((e, i) => {
    const s = v(e.from);
    const p = lookup(names.properties, e.property, "property");
    if (e.optional === true) {
      const gi = grouping.groups.findIndex((g) => g.edge === i);
      groups[gi]!.lead = { s, p, o: v(e.to!) };
      return;
    }
    const g = target(e.from);
    if (e.to !== undefined) {
      g.edgeTriples.push({ s, p, o: v(e.to) });
    } else if (typeof e.to_value === "string") {
      g.edgeTriples.push({ s, p, o: iri(lookup(names.values, e.to_value, "value")) });
    } else {
      const fresh = input.listVar(i);
      g.values.push({ variable: fresh, iris: e.to_value!.map((x) => lookup(names.values, x, "value")) });
      g.edgeTriples.push({ s, p, o: v(fresh) });
    }
  });

  const optionalFields: Group[] = [];
  for (const f of fields) {
    const [node, prop] = splitRef(f.ref);
    const triple: Triple = { s: v(node), p: lookup(names.properties, prop!, "property"), o: v(f.as) };
    const g = target(node);
    if (g === root && f.optional === true) optionalFields.push({ ...emptyGroup(), fieldTriples: [triple] });
    else g.fieldTriples.push(triple);
  }

  grouping.groups.forEach((g, gi) => {
    (g.parent === null ? root : groups[g.parent]!).optionals.push(groups[gi]!);
  });
  root.optionals.push(...optionalFields);
  return root;
}

// ---------------------------------------------------------------------------
// Normalize
// ---------------------------------------------------------------------------

/** Maps a subplan output `name.alias` to its variable, or undefined when `name` is not a subplan. */
type SubplanOutputs = (subplan: string, alias: string) => string | undefined;

/**
 * Normalize one plan body (the main plan or a subplan's plan) into a SELECT.
 * Variables keep their IR names; subplans rename afterwards (renameSelect).
 * `nested`: single-row subplan with post-aggregate outputs (SPEC §10) —
 * inner SELECT projects the aggregates, outer SELECT computes the exports.
 */
function normalizeBody(
  body: PlanBody,
  config: CompilerConfig,
  fns: FunctionSet,
  outputs: SubplanOutputs,
  nested: boolean,
): SelectIR {
  const plan = body;
  const { names } = config;
  const isSubplanRef = (ref: string): boolean => {
    const [head, prop] = splitRef(ref);
    return prop !== undefined && outputs(head, prop) !== undefined;
  };

  const nodeVars = new Set(plan.nodes.map((n) => n.var));
  const fieldAliases = new Set((plan.fields ?? []).map((f) => f.as));
  const computed = plan.computed ?? [];
  const computedIndex = new Map(computed.map((c, i) => [c.as, i]));
  const aggregateDefs = new Map((plan.aggregates ?? []).map((a) => [a.as, a]));
  const blocks = plan.exclude ?? [];
  const blockNodes = blocks.map((b) => new Set((b.nodes ?? []).map((n) => n.var)));
  const blockFields = blocks.map((b) => new Set((b.fields ?? []).map((f) => f.as)));

  // --- Post-aggregate computed (SPEC §7): references an aggregate, directly or via another such computed.
  const postAggregate: boolean[] = [];
  const plainRefs = (e: PlanExpr): string[] => {
    const out: string[] = [];
    walkBody({ nodes: [], computed: [{ as: "_", expr: e }] }, "", { ref: (r) => out.push(r) });
    return out;
  };
  computed.forEach((c, i) => {
    postAggregate[i] = plainRefs(c.expr).some((r) => {
      if (aggregateDefs.has(r)) return true;
      const j = computedIndex.get(r);
      return j !== undefined && postAggregate[j] === true;
    });
  });
  const isPostAggregate = (name: string): boolean => {
    const i = computedIndex.get(name);
    return i !== undefined && postAggregate[i] === true;
  };

  // --- Dotted refs: one triple per node+property, in first-use order (SPEC §12 step 5).
  // Refs on outer nodes share the main group's triple; refs on block-local nodes stay in their block.
  const mainDotted = new Map<string, string>();
  const mainDottedTriples: Triple[] = [];
  const blockDotted = blocks.map(() => new Map<string, string>());
  const blockDottedTriples: Triple[][] = blocks.map(() => []);
  const register = (map: Map<string, string>, triples: Triple[], node: string, prop: string): void => {
    const key = `${node}.${prop}`;
    if (map.has(key)) return;
    const name = `${node}_${prop}`;
    map.set(key, name);
    triples.push({ s: v(node), p: lookup(names.properties, prop, "property"), o: v(name) });
  };
  walkBody(plan, "", {
    ref(ref, _path, ctx) {
      const [head, prop] = splitRef(ref);
      if (prop === undefined || isSubplanRef(ref)) return;
      if (ctx.kind === "exclude" && blockNodes[ctx.block]!.has(head)) {
        register(blockDotted[ctx.block]!, blockDottedTriples[ctx.block]!, head, prop);
      } else {
        register(mainDotted, mainDottedTriples, head, prop);
      }
    },
  });

  // --- Resolvers.
  const dottedTerm = (map: Map<string, string>, ref: string): Term => {
    const name = map.get(ref);
    return name === undefined ? internal(`dotted ref '${ref}' was not registered`) : v(name);
  };

  /** Row-level reference in the main group: node, field, row-level computed, dotted ref. */
  const rowRef: Resolver = (ref) => {
    const [head, prop] = splitRef(ref);
    if (prop !== undefined) {
      const output = outputs(head, prop);
      return output !== undefined ? v(output) : dottedTerm(mainDotted, ref);
    }
    if (nodeVars.has(ref) || fieldAliases.has(ref)) return v(ref);
    if (computedIndex.has(ref) && !isPostAggregate(ref)) return v(ref);
    return internal(`reference '${ref}' is not row-level`);
  };

  /** Row-level reference inside exclude block b: block-local names first, then the main group. */
  const blockRef =
    (b: number): Resolver =>
    (ref) => {
      const [head, prop] = splitRef(ref);
      if (prop !== undefined) return blockNodes[b]!.has(head) ? dottedTerm(blockDotted[b]!, ref) : rowRef(ref);
      if (blockNodes[b]!.has(ref) || blockFields[b]!.has(ref)) return v(ref);
      return rowRef(ref);
    };

  const aggregateExprs = new Map<string, Expr>();
  const aggregateExpr = (name: string): Expr => {
    let e = aggregateExprs.get(name);
    if (e === undefined) {
      const a = aggregateDefs.get(name)!;
      e = {
        kind: "aggregate",
        fn: a.fn.toUpperCase() as AggregateFunction,
        distinct: a.distinct === true,
        arg: a.of === undefined ? "*" : rowRef(a.of),
      };
      aggregateExprs.set(name, e);
    }
    return e;
  };

  /** Post-aggregate reference (having, select, order_by, post-aggregate computed). */
  const postExprs = new Map<string, Expr>();
  const postRef: Resolver = (ref) => {
    if (aggregateDefs.has(ref)) return aggregateExpr(ref);
    if (isPostAggregate(ref)) {
      let e = postExprs.get(ref);
      if (e === undefined) {
        e = expression(computed[computedIndex.get(ref)!]!.expr, postRef, NO_VALUE_POST);
        postExprs.set(ref, e);
      }
      return e;
    }
    return rowRef(ref);
  };

  // --- Expressions.
  const NO_VALUE_ROW: Expr = v("__none");
  const NO_VALUE_POST: Expr = call("COALESCE");

  const literal = (o: LiteralOperand): Term => {
    switch (o.type) {
      case "string":
        return lit(String(o.value), "string");
      case "integer":
        return lit(String(o.value), "integer");
      case "decimal":
        return lit(decimalLexical(o.value as number), "decimal");
      case "boolean":
        return lit(String(o.value), "boolean");
      case "date":
        return lit(String(o.value), "date");
      case "datetime":
        return lit(String(o.value), "dateTime");
      case "enum":
        return iri(lookup(names.values, String(o.value), "value"));
    }
  };

  function condition(c: Condition, resolve: Resolver, noValue: Expr): Expr {
    const sub = (x: Condition): Expr => condition(x, resolve, noValue);
    const operand = (x: PlanExpr): Expr => expression(x, resolve, noValue);
    if ("and" in c) return { kind: "op", op: "&&", args: c.and.map(sub) };
    if ("or" in c) return { kind: "op", op: "||", args: c.or.map(sub) };
    if ("not" in c) return { kind: "op", op: "!", args: [sub(c.not)] };
    if ("cmp" in c) return { kind: "op", op: c.cmp, args: [operand(c.left), operand(c.right)] };
    if ("in" in c) return { kind: "in", arg: operand(c.in), list: c.values.map(operand) };
    if ("match" in c) {
      const text = lit(c.value, "string");
      const subject = call("STR", operand(c.left));
      const ignoreCase = c.ignore_case === true;
      if (c.match === "regex") {
        return ignoreCase ? call("REGEX", subject, text, lit("i", "string")) : call("REGEX", subject, text);
      }
      const fn: BuiltIn = c.match === "contains" ? "CONTAINS" : c.match === "starts_with" ? "STRSTARTS" : "STRENDS";
      return ignoreCase ? call(fn, call("LCASE", subject), call("LCASE", text)) : call(fn, subject, text);
    }
    const target = operand(c.is_set);
    if (target.kind !== "var") internal("is_set needs a variable; an aggregate cannot be tested with BOUND");
    return call("BOUND", target);
  }

  function expression(e: PlanExpr, resolve: Resolver, noValue: Expr): Expr {
    if ("ref" in e) return resolve(e.ref);
    if ("value" in e) return literal(e);
    if ("op" in e) {
      return { kind: "op", op: e.op, args: [expression(e.left, resolve, noValue), expression(e.right, resolve, noValue)] };
    }
    if (e.fn === "if") {
      return fns.if(
        condition(e.cond, resolve, noValue),
        expression(e.then, resolve, noValue),
        e.else === undefined ? noValue : expression(e.else, resolve, noValue),
      );
    }
    return fns.call[e.fn](e.args.map((x) => expression(x, resolve, noValue)));
  }

  // --- Main group.
  const where = layout({
    nodes: plan.nodes,
    edges: plan.edges ?? [],
    fields: plan.fields ?? [],
    grouping: groupOptional(
      plan.nodes.map((n) => n.var),
      plan.edges ?? [],
    ).grouping,
    listVar: (i) => `__e${i}`,
    names,
  });
  where.dottedTriples = mainDottedTriples;
  computed.forEach((c, i) => {
    if (!postAggregate[i]) where.binds.push({ variable: c.as, expr: expression(c.expr, rowRef, NO_VALUE_ROW) });
  });
  if (plan.filters) where.filter = condition(plan.filters, rowRef, NO_VALUE_ROW);

  blocks.forEach((block, b) => {
    const g = layout({
      nodes: block.nodes ?? [],
      edges: block.edges ?? [],
      fields: block.fields ?? [],
      grouping: groupOptional(
        (block.nodes ?? []).map((n) => n.var),
        block.edges ?? [],
      ).grouping,
      listVar: (i) => `__x${b}_e${i}`,
      names,
    });
    g.dottedTriples = blockDottedTriples[b]!;
    if (block.filters) g.filter = condition(block.filters, blockRef(b), NO_VALUE_ROW);
    where.notExists.push(g);
  });

  // --- Solution modifiers and projection.
  const groupBy = (plan.group_by ?? []).map((r) => rowRef(r) as Term);
  const having = plan.having ? condition(plan.having, postRef, NO_VALUE_POST) : undefined;

  const selected = new Set(plan.select ?? []);
  const isAggregateValued = (name: string): boolean => aggregateDefs.has(name) || isPostAggregate(name);
  const projection: Projection[] = (plan.select ?? []).map((name, i) => {
    if (isAggregateValued(name)) return { kind: "expr", expr: postRef(name), as: name };
    const term = rowRef(name);
    return term.kind === "var" ? { kind: "var", name: term.name } : internal(`select '${name}' is not a variable`, `select[${i}]`);
  });

  // A selected aggregate-valued name is ordered by its variable; otherwise by its expression.
  const orderBy = (plan.order_by ?? []).map((o) => ({
    expr: isAggregateValued(o.by) && selected.has(o.by) ? v(o.by) : postRef(o.by),
    descending: o.dir === "desc",
  }));

  const select: SelectIR = {
    where,
    projection,
    distinct: plan.distinct === true,
    groupBy,
    ...(having !== undefined && { having }),
    orderBy,
    ...(plan.limit !== undefined && { limit: plan.limit }),
    ...(plan.offset !== undefined && { offset: plan.offset }),
  };
  if (!nested) return select;

  // Nested single-row SELECT: inner projects the aggregates (IR order), outer computes the exports from them.
  const inner: SelectIR = {
    ...select,
    projection: (plan.aggregates ?? []).map((a) => ({ kind: "expr", expr: aggregateExpr(a.as), as: a.as })),
  };
  const outerExprs = new Map<string, Expr>();
  const outerRef: Resolver = (ref) => {
    if (aggregateDefs.has(ref)) return v(ref);
    if (!isPostAggregate(ref)) return internal(`single-row subplan exports non-aggregate '${ref}'`);
    let e = outerExprs.get(ref);
    if (e === undefined) {
      e = expression(computed[computedIndex.get(ref)!]!.expr, outerRef, NO_VALUE_POST);
      outerExprs.set(ref, e);
    }
    return e;
  };
  const outerWhere = emptyGroup();
  outerWhere.subqueries.push({ optional: false, query: inner });
  return {
    where: outerWhere,
    projection: (plan.select ?? []).map((name) =>
      aggregateDefs.has(name) ? { kind: "var", name } : { kind: "expr", expr: outerRef(name), as: name },
    ),
    distinct: false,
    groupBy: [],
    orderBy: [],
  };
}

/** Normalize a checked plan: the main body, with each subplan as a renamed sub-SELECT (SPEC §10). */
export function normalize(plan: Plan, config: CompilerConfig): NormalizedPlan {
  const fns = functionsFor(config.dialect);
  const subplans = new Map((plan.subplans ?? []).map((s) => [s.name, s]));

  /** Variable of an exported name: the outer variable for a join variable, `<name>__<alias>` otherwise. */
  const outputs: SubplanOutputs = (name, alias) => {
    const s = subplans.get(name);
    if (s === undefined) return undefined;
    return s.join.on.find((pair) => pair.inner === alias)?.outer ?? `${name}__${alias}`;
  };

  const main = normalizeBody(plan, config, fns, outputs, false);

  for (const s of plan.subplans ?? []) {
    const exportsPostAggregate = (s.plan.select ?? []).some(
      (name) =>
        !(s.plan.aggregates ?? []).some((a) => a.as === name) && (s.plan.computed ?? []).some((c) => c.as === name),
    );
    const nested = s.join.on.length === 0 && exportsPostAggregate;
    const body = normalizeBody(s.plan, config, fns, () => undefined, nested);
    const joinNames = new Map(s.join.on.map((pair) => [pair.inner, pair.outer]));
    main.where.subqueries.push({
      optional: s.join.on.length > 0 && s.join.mode === "optional",
      query: renameSelect(body, (name) => joinNames.get(name) ?? `${s.name}__${name}`),
    });
  }

  return { ...main, queryType: plan.query_type, prefixes: { ...config.prefixes } };
}
