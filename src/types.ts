/**
 * TypeScript types mirroring docs/SPEC.md (Plan IR v1.0, compiler scope).
 * Section numbers refer to SPEC.md. These are shape types only; the
 * authoritative input validation is schema/plan-ir.schema.json (check C1).
 */

// ---------------------------------------------------------------------------
// Scalars
// ---------------------------------------------------------------------------

/** Identifier (`var`, `as`, subplan `name`): `^[a-z][a-z0-9_]{0,63}$` (§1). */
export type Identifier = string;

/** Catalog short name (`class`, `property`, `to_value`, enum values), mapped via `config.names` (§1). */
export type CatalogName = string;

/**
 * Reference name (§5): a node var, a field / computed / aggregate alias,
 * a dotted ref `node.property`, or a subplan output `subplan.alias`.
 */
export type RefName = string;

/** Absolute IRI string. */
export type Iri = string;

// ---------------------------------------------------------------------------
// §2 Nodes
// ---------------------------------------------------------------------------

export interface Node {
  var: Identifier;
  class: CatalogName;
  /** Written by the LLM; the compiler rejects any node that still has it (C3). */
  pin_mentions?: string[];
  /** Written by the resolver; compiles to `VALUES ?var { <…> … }`. */
  pin?: Iri[];
}

// ---------------------------------------------------------------------------
// §3 Edges
// ---------------------------------------------------------------------------

interface EdgeBase {
  from: Identifier;
  property: CatalogName;
  optional?: boolean;
}

/** Node → node edge. */
export interface NodeEdge extends EdgeBase {
  to: Identifier;
  to_value?: never;
}

/** Node → fixed-list value(s) edge. */
export interface ValueEdge extends EdgeBase {
  to_value: CatalogName | CatalogName[];
  to?: never;
}

/** Exactly one of `to` / `to_value`. */
export type Edge = NodeEdge | ValueEdge;

// ---------------------------------------------------------------------------
// §4 Fields
// ---------------------------------------------------------------------------

export interface Field {
  as: Identifier;
  /** Exactly `node.property` (one hop). */
  ref: RefName;
  optional?: boolean;
}

// ---------------------------------------------------------------------------
// §5 Operands
// ---------------------------------------------------------------------------

export type LiteralType =
  | "string"
  | "integer"
  | "decimal"
  | "boolean"
  | "date"
  | "datetime"
  | "enum";

export interface RefOperand {
  ref: RefName;
}

export interface LiteralOperand {
  value: string | number | boolean;
  type: LiteralType;
}

export type Operand = RefOperand | LiteralOperand;

// ---------------------------------------------------------------------------
// §6 Conditions
// ---------------------------------------------------------------------------

export type CompareOp = "=" | "!=" | "<" | "<=" | ">" | ">=";
export type MatchKind = "contains" | "starts_with" | "ends_with" | "regex";

export interface AndCondition {
  and: Condition[];
}

export interface OrCondition {
  or: Condition[];
}

export interface NotCondition {
  not: Condition;
}

export interface CompareCondition {
  cmp: CompareOp;
  left: Operand;
  right: Operand;
}

export interface InCondition {
  in: Operand;
  values: Operand[];
}

export interface MatchCondition {
  match: MatchKind;
  left: Operand;
  value: string;
  ignore_case?: boolean;
}

export interface IsSetCondition {
  is_set: Operand;
}

export type Condition =
  | AndCondition
  | OrCondition
  | NotCondition
  | CompareCondition
  | InCondition
  | MatchCondition
  | IsSetCondition;

// ---------------------------------------------------------------------------
// §7 Computed
// ---------------------------------------------------------------------------

export type ArithmeticOp = "+" | "-" | "*" | "/";

/** Functions callable through `{ fn, args }` (`if` has its own shape). */
export type FunctionName =
  | "year"
  | "month"
  | "day"
  | "days_between"
  | "lower"
  | "upper"
  | "length"
  | "round"
  | "abs"
  | "coalesce"
  | "now";

export interface ArithmeticExpr {
  op: ArithmeticOp;
  left: Expr;
  right: Expr;
}

export interface FunctionExpr {
  fn: FunctionName;
  args: Expr[];
}

export interface IfExpr {
  fn: "if";
  cond: Condition;
  then: Expr;
  /** Omitted → no value (`?__none`). */
  else?: Expr;
}

export type Expr = Operand | ArithmeticExpr | FunctionExpr | IfExpr;

export interface Computed {
  as: Identifier;
  expr: Expr;
}

// ---------------------------------------------------------------------------
// §8 Exclude
// ---------------------------------------------------------------------------

export interface ExcludeBlock {
  /** Local to this block. */
  nodes?: Node[];
  edges?: Edge[];
  fields?: Field[];
  filters?: Condition;
}

// ---------------------------------------------------------------------------
// §9 Aggregates
// ---------------------------------------------------------------------------

export type AggregateFn = "count" | "sum" | "avg" | "min" | "max";

export interface Aggregate {
  as: Identifier;
  fn: AggregateFn;
  /** Omitted only for `count` (= `COUNT(*)`). */
  of?: RefName;
  distinct?: boolean;
}

// ---------------------------------------------------------------------------
// §11 Output
// ---------------------------------------------------------------------------

export type SortDirection = "asc" | "desc";

export interface OrderBy {
  by: RefName;
  dir: SortDirection;
}

// ---------------------------------------------------------------------------
// §1 / §10 Plan shapes
// ---------------------------------------------------------------------------

/** Body shared by the top-level plan and subplan plans. */
export interface PlanBody {
  nodes: Node[];
  edges?: Edge[];
  fields?: Field[];
  computed?: Computed[];
  filters?: Condition;
  exclude?: ExcludeBlock[];
  group_by?: RefName[];
  aggregates?: Aggregate[];
  having?: Condition;
  select?: RefName[];
  distinct?: boolean;
  order_by?: OrderBy[];
  limit?: number;
  offset?: number;
}

/** Full plan shape without subplans, ir_version, intent, query_type (§10). */
export type SubplanPlan = PlanBody;

export interface JoinOn {
  outer: Identifier;
  inner: Identifier;
}

export type JoinMode = "inner" | "optional";

export interface Join {
  /** `[]` = single-row subplan attached to every outer row. */
  on: JoinOn[];
  /** Ignored for `on: []` (always inner). */
  mode?: JoinMode;
}

export interface Subplan {
  name: Identifier;
  plan: SubplanPlan;
  join: Join;
}

export type QueryType = "select" | "ask";

export interface Plan extends PlanBody {
  ir_version: "1.0";
  /** Ignored by the compiler. */
  intent: string;
  query_type: QueryType;
  subplans?: Subplan[];
}

/** Alternative top-level shape — never compiled (C2). */
export interface UnsupportedPlan {
  unsupported: string;
}

export type PlanInput = Plan | UnsupportedPlan;

// ---------------------------------------------------------------------------
// Compiler config (golden compiler-config.json)
// ---------------------------------------------------------------------------

export interface NameMap {
  classes: Record<CatalogName, Iri>;
  properties: Record<CatalogName, Iri>;
  values: Record<CatalogName, Iri>;
}

export interface CompilerConfig {
  /** Prefix label → namespace IRI, used when printing. */
  prefixes: Record<string, Iri>;
  /** Function implementation set (`standard` = SPARQL 1.1 built-ins only). */
  dialect: string;
  names: NameMap;
}
