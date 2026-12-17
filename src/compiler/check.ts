/**
 * Stage 1 — CHECK (SPEC §13, §13.1).
 *
 * `check(input, config)` validates the raw input and returns it typed as a
 * `Plan`, or throws the first `CompileError` found. Order of checks:
 * C2, C1, config, C3, C10, C4, C6, C5, C9, C8, C7 — each scanning in
 * document order (key order of SPEC §1).
 */
import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import planSchema from "../../schema/plan-ir.schema.json" with { type: "json" };
import configSchema from "../../schema/compiler-config.schema.json" with { type: "json" };
import { CompileError } from "./errors.js";
import type {
  CompilerConfig,
  Condition,
  Edge,
  ExcludeBlock,
  Expr,
  Field,
  Node,
  Operand,
  Plan,
  PlanBody,
  Subplan,
} from "../types.js";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

type Segment = string | number;

/** `["subplans", 1, "plan", "edges", 0, "to"]` → `subplans[1].plan.edges[0].to`. */
export function formatPath(segments: readonly Segment[]): string {
  let out = "";
  for (const seg of segments) {
    if (typeof seg === "number") out += `[${seg}]`;
    else out += out === "" ? seg : `.${seg}`;
  }
  return out;
}

function at(base: string, ...segments: Segment[]): string {
  const tail = formatPath(segments);
  if (base === "") return tail;
  if (tail === "") return base;
  return tail.startsWith("[") ? base + tail : `${base}.${tail}`;
}

// ---------------------------------------------------------------------------
// C1 / config — JSON Schema
// ---------------------------------------------------------------------------

const ajv = new Ajv2020({
  strict: true,
  strictTypes: false,
  strictRequired: false,
  allowUnionTypes: true,
  allErrors: false,
  verbose: true,
});
ajv.addKeyword("x-message");

const validatePlan: ValidateFunction = ajv.compile(planSchema);
const validateConfig: ValidateFunction = ajv.compile(configSchema);

function pointerToSegments(pointer: string): Segment[] {
  if (pointer === "") return [];
  return pointer
    .slice(1)
    .split("/")
    .map((raw) => raw.replace(/~1/g, "/").replace(/~0/g, "~"))
    .map((seg) => (/^(0|[1-9][0-9]*)$/.test(seg) ? Number(seg) : seg));
}

function schemaError(error: ErrorObject, root: Segment[]): CompileError {
  const segments = [...root, ...pointerToSegments(error.instancePath)];
  const params = error.params as Record<string, unknown>;
  const parent = error.parentSchema as Record<string, unknown> | undefined;
  const custom = typeof parent?.["x-message"] === "string" ? (parent["x-message"] as string) : undefined;
  let message: string;
  switch (error.keyword) {
    case "required":
      segments.push(String(params["missingProperty"]));
      message = custom ?? `missing required key '${String(params["missingProperty"])}'`;
      break;
    case "additionalProperties":
      segments.push(String(params["additionalProperty"]));
      message = `unknown key '${String(params["additionalProperty"])}'`;
      break;
    case "unevaluatedProperties":
      segments.push(String(params["unevaluatedProperty"]));
      message = `unknown key '${String(params["unevaluatedProperty"])}'`;
      break;
    default:
      message = custom ?? error.message ?? "invalid value";
  }
  return new CompileError("SCHEMA", formatPath(segments), message);
}

// ---------------------------------------------------------------------------
// Walking a plan body in document order
// ---------------------------------------------------------------------------

/** Where a reference occurs inside one plan body. */
type Ctx =
  | { kind: "computed"; index: number }
  | { kind: "filters" }
  | { kind: "exclude"; block: number }
  | { kind: "group_by" }
  | { kind: "of" }
  | { kind: "having" }
  | { kind: "select" }
  | { kind: "order_by" };

interface Visitor {
  node?(node: Node, path: string, block: number | null): void;
  edge?(edge: Edge, path: string, block: number | null): void;
  field?(field: Field, path: string, block: number | null): void;
  ref?(ref: string, path: string, ctx: Ctx): void;
  enumValue?(value: string, path: string): void;
  subplan?(subplan: Subplan, path: string): void;
}

function walkOperand(op: Operand, path: string, ctx: Ctx, v: Visitor): void {
  if ("ref" in op) v.ref?.(op.ref, at(path, "ref"), ctx);
  else if (op.type === "enum") v.enumValue?.(String(op.value), at(path, "value"));
}

function walkCondition(c: Condition, path: string, ctx: Ctx, v: Visitor): void {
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

function walkExpr(e: Expr, path: string, ctx: Ctx, v: Visitor): void {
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

function walkExclude(block: ExcludeBlock, path: string, index: number, v: Visitor): void {
  const ctx: Ctx = { kind: "exclude", block: index };
  block.nodes?.forEach((n, i) => v.node?.(n, at(path, "nodes", i), index));
  block.edges?.forEach((e, i) => v.edge?.(e, at(path, "edges", i), index));
  block.fields?.forEach((f, i) => v.field?.(f, at(path, "fields", i), index));
  if (block.filters) walkCondition(block.filters, at(path, "filters"), ctx, v);
}

/** Visit one plan body in SPEC §1 key order. Subplans are reported, not entered. */
function walkBody(body: PlanBody & { subplans?: Subplan[] }, base: string, v: Visitor): void {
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

interface BodyRef {
  body: PlanBody;
  base: string;
  /** Subplan names visible from this body (only the main plan has any). */
  subplanNames: ReadonlySet<string>;
}

/** The main body followed by every subplan body, in document order. */
function allBodies(plan: Plan): BodyRef[] {
  const out: BodyRef[] = [
    { body: plan, base: "", subplanNames: new Set((plan.subplans ?? []).map((s) => s.name)) },
  ];
  plan.subplans?.forEach((s, i) =>
    out.push({ body: s.plan, base: at("", "subplans", i, "plan"), subplanNames: new Set() }),
  );
  return out;
}

/** Walk the main body, entering each subplan body where it appears. */
function walkPlan(plan: Plan, make: (b: BodyRef) => Visitor): void {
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

function splitRef(ref: string): [string, string | undefined] {
  const dot = ref.indexOf(".");
  return dot < 0 ? [ref, undefined] : [ref.slice(0, dot), ref.slice(dot + 1)];
}

// ---------------------------------------------------------------------------
// "did you mean" suggestions for C4
// ---------------------------------------------------------------------------

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = Math.min(up + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length]!;
}

function suggest(name: string, known: Record<string, string>): string {
  const squash = (s: string): string => s.toLowerCase().replace(/[_\s-]/g, "");
  let best: { name: string; score: number } | undefined;
  for (const candidate of Object.keys(known).sort()) {
    const score = squash(candidate) === squash(name) ? 0 : editDistance(name, candidate);
    if (score <= 2 && (best === undefined || score < best.score)) best = { name: candidate, score };
  }
  return best ? ` (did you mean '${best.name}'?)` : "";
}

// ---------------------------------------------------------------------------
// C3, C10, C4
// ---------------------------------------------------------------------------

function checkResolved(plan: Plan): void {
  walkPlan(plan, () => ({
    node(n, path) {
      if (n.pin_mentions !== undefined) {
        throw new CompileError(
          "UNRESOLVED",
          path,
          `node '${n.var}' still has pin_mentions; input must be resolved (pin) before compiling`,
        );
      }
    },
  }));
}

function checkAskShape(plan: Plan): void {
  if (plan.query_type !== "ask") return;
  for (const key of ["select", "order_by", "limit"] as const) {
    if (plan[key] !== undefined) {
      throw new CompileError("ASK_SHAPE", key, `an ask query may not have '${key}'; remove it`);
    }
  }
}

function checkNames(plan: Plan, config: CompilerConfig): void {
  const { classes, properties, values } = config.names;
  const has = (map: Record<string, string>, name: string): boolean => Object.hasOwn(map, name);
  const fail = (path: string, kind: string, name: string, map: Record<string, string>): never => {
    throw new CompileError("UNKNOWN_NAME", path, `unknown ${kind} '${name}'${suggest(name, map)}`);
  };
  const property = (name: string, path: string): void => {
    if (!has(properties, name)) fail(path, "property", name, properties);
  };
  const value = (name: string, path: string): void => {
    if (!has(values, name)) fail(path, "value", name, values);
  };

  walkPlan(plan, ({ subplanNames }) => ({
    node(n, path) {
      if (!has(classes, n.class)) fail(at(path, "class"), "class", n.class, classes);
    },
    edge(e, path) {
      property(e.property, at(path, "property"));
      if (e.to_value !== undefined) {
        if (typeof e.to_value === "string") value(e.to_value, at(path, "to_value"));
        else e.to_value.forEach((x, i) => value(x, at(path, "to_value", i)));
      }
    },
    field(f, path) {
      property(splitRef(f.ref)[1]!, at(path, "ref"));
    },
    ref(ref, path) {
      const [head, prop] = splitRef(ref);
      if (prop !== undefined && !subplanNames.has(head)) property(prop, path);
    },
    enumValue: value,
  }));
}

// ---------------------------------------------------------------------------
// Symbol tables (used by C6, C5, C9, C8, C7)
// ---------------------------------------------------------------------------

type SymbolKind = "node" | "field" | "computed" | "aggregate";

interface Sym {
  kind: SymbolKind;
  index: number;
}

interface Scope {
  base: string;
  body: PlanBody;
  symbols: Map<string, Sym>;
  /** Subplan name → exported names (main plan only). */
  subplans: Map<string, ReadonlySet<string>>;
  /** Per exclude block: local node vars and local field aliases. */
  excludeNodes: Map<string, true>[];
  excludeFields: Map<string, true>[];
  /** Computed index → aggregate-valued (post-aggregate). Filled by classify(). */
  aggComputed: boolean[];
}

function buildScope(b: BodyRef, plan: Plan): Scope {
  const symbols = new Map<string, Sym>();
  const add = (name: string, kind: SymbolKind, index: number): void => {
    if (!symbols.has(name)) symbols.set(name, { kind, index });
  };
  b.body.nodes.forEach((n, i) => add(n.var, "node", i));
  b.body.fields?.forEach((f, i) => add(f.as, "field", i));
  b.body.computed?.forEach((c, i) => add(c.as, "computed", i));
  b.body.aggregates?.forEach((a, i) => add(a.as, "aggregate", i));
  const subplans = new Map<string, ReadonlySet<string>>();
  if (b.base === "") plan.subplans?.forEach((s) => subplans.set(s.name, new Set(s.plan.select ?? [])));
  return {
    base: b.base,
    body: b.body,
    symbols,
    subplans,
    excludeNodes: (b.body.exclude ?? []).map((x) => new Map((x.nodes ?? []).map((n) => [n.var, true]))),
    excludeFields: (b.body.exclude ?? []).map((x) => new Map((x.fields ?? []).map((f) => [f.as, true]))),
    aggComputed: [],
  };
}

type Resolved =
  | { type: "symbol"; name: string; sym: Sym }
  | { type: "local" } // exclude-local node or field
  | { type: "dotted"; node: string; prop: string }
  | { type: "output"; subplan: string; alias: string };

function isNodeInScope(scope: Scope, name: string, block: number | null): boolean {
  if (block !== null && scope.excludeNodes[block]?.has(name)) return true;
  return scope.symbols.get(name)?.kind === "node";
}

function blockOf(ctx: Ctx): number | null {
  return ctx.kind === "exclude" ? ctx.block : null;
}

/** Resolve a reference (SPEC §5). Throws UNKNOWN_REF. */
function resolve(scope: Scope, ref: string, path: string, ctx: Ctx): Resolved {
  const [head, tail] = splitRef(ref);
  const block = blockOf(ctx);
  if (tail !== undefined) {
    const exports = scope.subplans.get(head);
    if (exports !== undefined) {
      if (!exports.has(tail)) {
        throw new CompileError(
          "UNKNOWN_REF",
          path,
          `subplan '${head}' does not export '${tail}'; add it to its plan.select or fix the name`,
        );
      }
      return { type: "output", subplan: head, alias: tail };
    }
    if (!isNodeInScope(scope, head, block)) {
      throw new CompileError("UNKNOWN_REF", path, `'${head}' in '${ref}' is not a node or subplan in scope`);
    }
    return { type: "dotted", node: head, prop: tail };
  }
  if (block !== null && (scope.excludeNodes[block]?.has(head) || scope.excludeFields[block]?.has(head))) {
    return { type: "local" };
  }
  const sym = scope.symbols.get(head);
  if (sym === undefined) {
    throw new CompileError("UNKNOWN_REF", path, `unknown reference '${head}'`);
  }
  if (ctx.kind === "computed" && sym.kind === "computed" && sym.index >= ctx.index) {
    throw new CompileError(
      "UNKNOWN_REF",
      path,
      `computed '${head}' is not defined before this point; a computed value may only use computed values listed before it`,
    );
  }
  return { type: "symbol", name: head, sym };
}

/** Is this resolved reference aggregate-valued (aggregate alias or post-aggregate computed)? */
function isAggValued(scope: Scope, r: Resolved): boolean {
  if (r.type !== "symbol") return false;
  if (r.sym.kind === "aggregate") return true;
  return r.sym.kind === "computed" && scope.aggComputed[r.sym.index] === true;
}

/** Plain references used by an expression, with their paths. */
function exprRefs(e: Expr, path: string, ctx: Ctx): { ref: string; path: string }[] {
  const out: { ref: string; path: string }[] = [];
  walkExpr(e, path, ctx, { ref: (ref, p) => out.push({ ref, path: p }) });
  return out;
}

/** Mark post-aggregate computed values (SPEC §7). Requires C5 to have passed. */
function classify(scope: Scope): void {
  scope.body.computed?.forEach((c, i) => {
    const ctx: Ctx = { kind: "computed", index: i };
    scope.aggComputed[i] = exprRefs(c.expr, "", ctx).some(({ ref, path }) =>
      isAggValued(scope, resolve(scope, ref, path, ctx)),
    );
  });
}

// ---------------------------------------------------------------------------
// C6 — uniqueness
// ---------------------------------------------------------------------------

function checkUnique(plan: Plan): void {
  const subplanNames = (plan.subplans ?? []).map((s) => s.name);

  for (const b of allBodies(plan)) {
    const { body, base } = b;
    const seen = new Map<string, string>();
    const claim = (name: string, path: string, what: string): void => {
      const first = seen.get(name);
      if (first !== undefined) {
        throw new CompileError("DUPLICATE", path, `${what} '${name}' is already defined at ${first || "(root)"}`);
      }
      seen.set(name, path);
    };

    // §1 order: nodes, fields, computed, subplans, aggregates.
    body.nodes.forEach((n, i) => claim(n.var, at(base, "nodes", i, "var"), "identifier"));
    body.fields?.forEach((f, i) => claim(f.as, at(base, "fields", i, "as"), "identifier"));
    body.computed?.forEach((c, i) => claim(c.as, at(base, "computed", i, "as"), "identifier"));
    if (base === "") {
      plan.subplans?.forEach((s, i) => claim(s.name, at(base, "subplans", i, "name"), "identifier"));
    }
    body.aggregates?.forEach((a, i) => claim(a.as, at(base, "aggregates", i, "as"), "identifier"));

    // Exclude-local names: unique within the block and against the plan.
    const allIdentifiers: { name: string; path: string }[] = [...seen].map(([name, path]) => ({ name, path }));
    body.exclude?.forEach((block, bi) => {
      const local = new Map<string, string>();
      const claimLocal = (name: string, path: string): void => {
        const clash = seen.get(name) ?? local.get(name);
        if (clash !== undefined) {
          throw new CompileError(
            "DUPLICATE",
            path,
            `exclude-local name '${name}' is already defined at ${clash || "(root)"}; rename it`,
          );
        }
        local.set(name, path);
        allIdentifiers.push({ name, path });
      };
      block.nodes?.forEach((n, i) => claimLocal(n.var, at(base, "exclude", bi, "nodes", i, "var")));
      block.fields?.forEach((f, i) => claimLocal(f.as, at(base, "exclude", bi, "fields", i, "as")));
    });

    // No main-plan identifier may start with '<subplan>__' (renamed subplan variables).
    if (base === "") {
      for (const { name, path } of allIdentifiers) {
        const owner = subplanNames.find((s) => name.startsWith(`${s}__`));
        if (owner !== undefined) {
          throw new CompileError(
            "DUPLICATE",
            path,
            `identifier '${name}' collides with variables generated for subplan '${owner}' ('${owner}__…'); rename it`,
          );
        }
      }
    }

    // Dotted refs `n.p` use variable `n_p`.
    const identifierNames = new Set(allIdentifiers.map((x) => x.name));
    const dottedVars = new Map<string, string>(); // variable → "n.p"
    const visitor: Visitor = {
      ref(ref, path) {
        const [head, prop] = splitRef(ref);
        if (prop === undefined || b.subplanNames.has(head)) return;
        const variable = `${head}_${prop}`;
        const owner = dottedVars.get(variable);
        if (owner !== undefined && owner !== ref) {
          throw new CompileError(
            "DUPLICATE",
            path,
            `dotted refs '${owner}' and '${ref}' would both use variable ?${variable}; rename a node`,
          );
        }
        if (identifierNames.has(variable)) {
          throw new CompileError(
            "DUPLICATE",
            path,
            `dotted ref '${ref}' uses variable ?${variable}, which is also an identifier; rename the identifier`,
          );
        }
        const subOwner = base === "" ? subplanNames.find((s) => variable.startsWith(`${s}__`)) : undefined;
        if (subOwner !== undefined) {
          throw new CompileError(
            "DUPLICATE",
            path,
            `dotted ref '${ref}' uses variable ?${variable}, which collides with subplan '${subOwner}' variables; rename the node`,
          );
        }
        dottedVars.set(variable, ref);
      },
    };
    walkBody({ ...body, subplans: [] }, base, visitor);
  }
}

// ---------------------------------------------------------------------------
// C5 — references
// ---------------------------------------------------------------------------

function checkRefs(plan: Plan, scopes: Map<PlanBody, Scope>): void {
  walkPlan(plan, (b) => {
    const scope = scopes.get(b.body)!;
    const node = (name: string, path: string, block: number | null): void => {
      if (!isNodeInScope(scope, name, block)) {
        throw new CompileError("UNKNOWN_REF", path, `'${name}' is not a node in scope`);
      }
    };
    return {
      edge(e, path, block) {
        node(e.from, at(path, "from"), block);
        if (e.to !== undefined) node(e.to, at(path, "to"), block);
      },
      field(f, path, block) {
        node(splitRef(f.ref)[0], at(path, "ref"), block);
      },
      ref(ref, path, ctx) {
        resolve(scope, ref, path, ctx);
      },
    };
  });
}

// ---------------------------------------------------------------------------
// C9 — subplan joins
// ---------------------------------------------------------------------------

function isRowLevel(scope: Scope, name: string): boolean {
  const sym = scope.symbols.get(name);
  if (sym === undefined || sym.kind === "aggregate") return false;
  return !(sym.kind === "computed" && scope.aggComputed[sym.index] === true);
}

function checkJoins(plan: Plan, scopes: Map<PlanBody, Scope>): void {
  const outerScope = scopes.get(plan)!;
  plan.subplans?.forEach((s, si) => {
    const innerScope = scopes.get(s.plan)!;
    const exported = new Set(s.plan.select ?? []);
    const outers = new Set<string>();
    const inners = new Set<string>();
    s.join.on.forEach((pair, j) => {
      const path = at("", "subplans", si, "join", "on", j);
      if (!isRowLevel(outerScope, pair.outer)) {
        throw new CompileError(
          "JOIN",
          at(path, "outer"),
          `join variable '${pair.outer}' must be a node, field or row-level computed of the outer plan`,
        );
      }
      if (!exported.has(pair.inner) || !isRowLevel(innerScope, pair.inner)) {
        throw new CompileError(
          "JOIN",
          at(path, "inner"),
          `join variable '${pair.inner}' must be a node, field or row-level computed of subplan '${s.name}' listed in its plan.select`,
        );
      }
      if (outers.has(pair.outer)) {
        throw new CompileError("JOIN", at(path, "outer"), `outer join variable '${pair.outer}' is used twice`);
      }
      if (inners.has(pair.inner)) {
        throw new CompileError("JOIN", at(path, "inner"), `inner join variable '${pair.inner}' is used twice`);
      }
      outers.add(pair.outer);
      inners.add(pair.inner);
    });
  });
}

// ---------------------------------------------------------------------------
// C8 — aggregate scope
// ---------------------------------------------------------------------------

const ROW_LEVEL_CONTEXTS: Record<string, string> = {
  filters: "filters",
  exclude: "an exclude block",
  of: "an aggregate's 'of'",
  group_by: "group_by",
};

function checkAggScope(plan: Plan, scopes: Map<PlanBody, Scope>): void {
  walkPlan(plan, (b) => {
    const scope = scopes.get(b.body)!;
    return {
      ref(ref, path, ctx) {
        const where = ROW_LEVEL_CONTEXTS[ctx.kind];
        if (where === undefined) return;
        if (isAggValued(scope, resolve(scope, ref, path, ctx))) {
          throw new CompileError(
            "AGG_SCOPE",
            path,
            `'${ref}' is an aggregate value and cannot be used in ${where}; use it in having, select or order_by instead`,
          );
        }
      },
    };
  });
}

// ---------------------------------------------------------------------------
// C7 — grouping completeness
// ---------------------------------------------------------------------------

function checkGrouping(plan: Plan, scopes: Map<PlanBody, Scope>): void {
  walkPlan(plan, (b) => {
    const scope = scopes.get(b.body)!;
    const body = b.body;
    const grouped = new Set(body.group_by ?? []);
    const active = (body.aggregates?.length ?? 0) > 0 || (body.group_by?.length ?? 0) > 0;
    const where: Partial<Record<Ctx["kind"], string>> = {
      having: "used in having",
      select: "selected",
      order_by: "used in order_by",
    };

    const require = (ref: string, path: string, ctx: Ctx, via: string): void => {
      const r = resolve(scope, ref, path, ctx);
      if (r.type === "symbol" && r.sym.kind === "aggregate") return;
      if (r.type === "symbol" && r.sym.kind === "computed" && scope.aggComputed[r.sym.index] === true) {
        const computed = body.computed![r.sym.index]!;
        const inner: Ctx = { kind: "computed", index: r.sym.index };
        for (const x of exprRefs(computed.expr, "", inner)) require(x.ref, path, inner, ref);
        return;
      }
      if (!grouped.has(ref)) {
        const how = via === "" ? where[ctx.kind] : `used by post-aggregate computed '${via}'`;
        throw new CompileError(
          "GROUPING",
          path,
          `'${ref}' is ${how} next to aggregates but missing from group_by; add it to group_by`,
        );
      }
    };

    return {
      ref(ref, path, ctx) {
        if (!active || where[ctx.kind] === undefined) return;
        require(ref, path, ctx, "");
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/** Validate input + config (SPEC §13). Returns the input typed as a Plan, or throws CompileError. */
export function check(input: unknown, config: unknown): { plan: Plan; config: CompilerConfig } {
  // C2 + C1
  if (!validatePlan(input)) throw schemaError(validatePlan.errors![0]!, []);
  if (typeof input === "object" && input !== null && "unsupported" in input) {
    throw new CompileError(
      "UNSUPPORTED",
      "unsupported",
      `the plan is marked unsupported: ${String((input as { unsupported: unknown }).unsupported)}`,
    );
  }
  const plan = input as Plan;

  // config
  if (!validateConfig(config)) throw schemaError(validateConfig.errors![0]!, ["config"]);
  const cfg = config as CompilerConfig;

  checkResolved(plan); // C3
  checkAskShape(plan); // C10
  checkNames(plan, cfg); // C4
  checkUnique(plan); // C6

  const scopes = new Map<PlanBody, Scope>();
  for (const b of allBodies(plan)) scopes.set(b.body, buildScope(b, plan));

  checkRefs(plan, scopes); // C5
  for (const scope of scopes.values()) classify(scope);
  checkJoins(plan, scopes); // C9
  checkAggScope(plan, scopes); // C8
  checkGrouping(plan, scopes); // C7

  return { plan, config: cfg };
}
