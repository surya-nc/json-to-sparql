/**
 * Shared traversal of a plan in document order (the key order of SPEC §1),
 * plus path formatting. Used by check.ts and normalize.ts so both scan
 * references in exactly the same order.
 */
import type { Condition, ExcludeBlock, Expr, Node, Edge, Field, Operand, Plan, PlanBody, Subplan } from "../types.js";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export type Segment = string | number;

/** `["subplans", 1, "plan", "edges", 0, "to"]` → `subplans[1].plan.edges[0].to`. */
export function formatPath(segments: readonly Segment[]): string {
  let out = "";
  for (const seg of segments) {
    if (typeof seg === "number") out += `[${seg}]`;
    else out += out === "" ? seg : `.${seg}`;
  }
  return out;
}

export function at(base: string, ...segments: Segment[]): string {
  const tail = formatPath(segments);
  if (base === "") return tail;
  if (tail === "") return base;
  return tail.startsWith("[") ? base + tail : `${base}.${tail}`;
}

// ---------------------------------------------------------------------------
// Walking a plan body in document order
// ---------------------------------------------------------------------------

/** Where a reference occurs inside one plan body. */
export type Ctx =
  | { kind: "computed"; index: number }
  | { kind: "filters" }
  | { kind: "exclude"; block: number }
  | { kind: "group_by" }
  | { kind: "of" }
  | { kind: "having" }
  | { kind: "select" }
  | { kind: "order_by" };

export interface Visitor {
  node?(node: Node, path: string, block: number | null): void;
  edge?(edge: Edge, path: string, block: number | null): void;
  field?(field: Field, path: string, block: number | null): void;
  ref?(ref: string, path: string, ctx: Ctx): void;
  enumValue?(value: string, path: string): void;
  subplan?(subplan: Subplan, path: string): void;
}

export function walkOperand(op: Operand, path: string, ctx: Ctx, v: Visitor): void {
  if ("ref" in op) v.ref?.(op.ref, at(path, "ref"), ctx);
  else if (op.type === "enum") v.enumValue?.(String(op.value), at(path, "value"));
}

export function walkCondition(c: Condition, path: string, ctx: Ctx, v: Visitor): void {
  if ("and" in c) c.and.forEach((x, i) => walkCondition(x, at(path, "and", i), ctx, v));
  else if ("or" in c) c.or.forEach((x, i) => walkCondition(x, at(path, "or", i), ctx, v));
  else if ("not" in c) walkCondition(c.not, at(path, "not"), ctx, v);
  else if ("cmp" in c) {
    walkOperand(c.left, at(path, "left"), ctx, v);
    walkOperand(c.right, at(path, "right"), ctx, v);
  } else if ("in" in c) {
    walkOperand(c.in, at(path, "in"), ctx, v);
    c.values.forEach((x, i) => walkOperand(x, at(path, "values", i), ctx, v));
  } else if ("match" in c) walkOperand(c.left, at(path, "left"), ctx, v);
  else walkOperand(c.is_set, at(path, "is_set"), ctx, v);
}

export function walkExpr(e: Expr, path: string, ctx: Ctx, v: Visitor): void {
  if ("ref" in e || "value" in e) walkOperand(e, path, ctx, v);
  else if ("op" in e) {
    walkExpr(e.left, at(path, "left"), ctx, v);
    walkExpr(e.right, at(path, "right"), ctx, v);
  } else if (e.fn === "if") {
    walkCondition(e.cond, at(path, "cond"), ctx, v);
    walkExpr(e.then, at(path, "then"), ctx, v);
    if (e.else !== undefined) walkExpr(e.else, at(path, "else"), ctx, v);
  } else e.args.forEach((x, i) => walkExpr(x, at(path, "args", i), ctx, v));
}

export function walkExclude(block: ExcludeBlock, path: string, index: number, v: Visitor): void {
  const ctx: Ctx = { kind: "exclude", block: index };
  block.nodes?.forEach((n, i) => v.node?.(n, at(path, "nodes", i), index));
  block.edges?.forEach((e, i) => v.edge?.(e, at(path, "edges", i), index));
  block.fields?.forEach((f, i) => v.field?.(f, at(path, "fields", i), index));
  if (block.filters) walkCondition(block.filters, at(path, "filters"), ctx, v);
}

/** Visit one plan body in SPEC §1 key order. Subplans are reported, not entered. */
export function walkBody(body: PlanBody & { subplans?: Subplan[] }, base: string, v: Visitor): void {
  body.nodes.forEach((n, i) => v.node?.(n, at(base, "nodes", i), null));
  body.edges?.forEach((e, i) => v.edge?.(e, at(base, "edges", i), null));
  body.fields?.forEach((f, i) => v.field?.(f, at(base, "fields", i), null));
  body.computed?.forEach((c, i) =>
    walkExpr(c.expr, at(base, "computed", i, "expr"), { kind: "computed", index: i }, v),
  );
  if (body.filters) walkCondition(body.filters, at(base, "filters"), { kind: "filters" }, v);
  body.exclude?.forEach((b, i) => walkExclude(b, at(base, "exclude", i), i, v));
  body.subplans?.forEach((s, i) => v.subplan?.(s, at(base, "subplans", i)));
  body.group_by?.forEach((r, i) => v.ref?.(r, at(base, "group_by", i), { kind: "group_by" }));
  body.aggregates?.forEach((a, i) => {
    if (a.of !== undefined) v.ref?.(a.of, at(base, "aggregates", i, "of"), { kind: "of" });
  });
  if (body.having) walkCondition(body.having, at(base, "having"), { kind: "having" }, v);
  body.select?.forEach((r, i) => v.ref?.(r, at(base, "select", i), { kind: "select" }));
  body.order_by?.forEach((o, i) => v.ref?.(o.by, at(base, "order_by", i, "by"), { kind: "order_by" }));
}

export interface BodyRef {
  body: PlanBody;
  base: string;
  /** Subplan names visible from this body (only the main plan has any). */
  subplanNames: ReadonlySet<string>;
}

/** The main body followed by every subplan body, in document order. */
export function allBodies(plan: Plan): BodyRef[] {
  const out: BodyRef[] = [
    { body: plan, base: "", subplanNames: new Set((plan.subplans ?? []).map((s) => s.name)) },
  ];
  plan.subplans?.forEach((s, i) =>
    out.push({ body: s.plan, base: at("", "subplans", i, "plan"), subplanNames: new Set() }),
  );
  return out;
}

/** Walk the main body, entering each subplan body where it appears. */
export function walkPlan(plan: Plan, make: (b: BodyRef) => Visitor): void {
  const bodies = allBodies(plan);
  const main = bodies[0]!;
  const mainVisitor = make(main);
  walkBody(plan, "", {
    ...mainVisitor,
    subplan: (s, path) => {
      mainVisitor.subplan?.(s, path);
      const sub = bodies.find((b) => b.body === s.plan)!;
      walkBody(s.plan, sub.base, make(sub));
    },
  });
}

export function splitRef(ref: string): [string, string | undefined] {
  const dot = ref.indexOf(".");
  return dot < 0 ? [ref, undefined] : [ref.slice(0, dot), ref.slice(dot + 1)];
}

