# Plan IR v1.0 — Specification (compiler scope)

The Plan IR is the JSON Team 1 delivers (produced by their LLM, already resolved and validated). **Our job: turn it into SPARQL.** This document is the single source of truth for the compiler: if code and spec disagree, the spec wins (or the spec is changed first, on purpose).

---

## 0. Pipeline and responsibilities

```
question → LLM → Plan IR (pin_mentions) → Resolver → Plan IR (pin) → Validator → Policy → COMPILER → SPARQL
```

| Component | Does | Never does |
|---|---|---|
| LLM | Understands the question; fills the template | Writes SPARQL or IRIs |
| Resolver | `pin_mentions` → `pin` (label search restricted to the node's class) | Anything else |
| Validator | Checks the IR against the catalog; returns errors written for the LLM | Changes the IR |
| Policy | Applies default/max `limit` from config | Anything else |
| **Compiler (us)** | Translates resolved IR + static config → SPARQL | Lookups, network, guessing, interpreting meaning |

Everything left of the compiler belongs to Team 1. The compiler still checks its input (§13) and rejects anything it cannot translate exactly.

---

## 1. Top-level shape

```jsonc
{
  "ir_version": "1.0",            // required
  "intent": "string",             // required; ignored by the compiler
  "query_type": "select" | "ask", // required
  "nodes":      [Node],           // required, ≥1
  "edges":      [Edge],
  "fields":     [Field],
  "computed":   [Computed],
  "filters":    Condition,
  "exclude":    [ExcludeBlock],
  "subplans":   [Subplan],
  "group_by":   [Name],
  "aggregates": [Aggregate],
  "having":     Condition,
  "select":     [Name],           // required when query_type = select
  "distinct":   boolean,
  "order_by":   [{ "by": Name, "dir": "asc" | "desc" }],
  "limit":      integer ≥ 1,
  "offset":     integer ≥ 0
}
```
Alternative top-level shape: `{ "unsupported": "reason" }` — never compiled.

Omitted arrays/objects mean "not used". Unknown keys are an error.

**Identifiers** (`var`, `as`, subplan `name`): `^[a-z][a-z0-9_]{0,63}$`, unique across nodes, fields, computed, aggregates and subplan names within one plan.

**Catalog names** (`class`, `property`, `to_value`, enum values): short local names from the catalog name map (e.g. `Order`, `has_line`, `Delivered`). The compiler maps them to IRIs using the static name map in its config. An unknown name is a compile error.

---

## 2. Nodes

| Shape | Meaning | Written by |
|---|---|---|
| `{ "var": "o", "class": "Order" }` | Any thing of this class | LLM |
| `{ "var": "k", "class": "City", "pin_mentions": ["Mumbai", "Pune"] }` | One of these named records | LLM |
| `{ "var": "k", "class": "City", "pin": ["http://…/mumbai", "http://…/pune"] }` | One of these records (resolved) | Resolver |

- The compiler **rejects** any node that still has `pin_mentions`.
- `pin` with one or more IRIs compiles to `VALUES ?k { <…> <…> }` and the node stays a variable.
- Every node gets a class triple `?var rdf:type <Class>`, placed in the **outermost group where the node is first used directly** (main WHERE, an OPTIONAL group, an exclude block, or a subplan). A node used only inside an optional edge's group gets its class triple inside that OPTIONAL.

## 3. Edges

```jsonc
{ "from": "o", "property": "customer", "to": "c" }                       // node → node
{ "from": "o", "property": "status", "to_value": "Delivered" }           // node → fixed-list value
{ "from": "o", "property": "status", "to_value": ["Delivered","Shipped"] } // → any of these values
{ "from": "c", "property": "account_manager", "to": "m", "optional": true }
```
- Exactly one of `to` / `to_value`.
- Direction must match the catalog (`from` = domain, `to` = range).
- `to_value` with one value compiles to the constant IRI. With a list it compiles to the triple `?from <p> ?__e<i>` plus `VALUES ?__e<i> { <…> … }`, where `i` is the edge's index in its `edges` list (the `__` prefix cannot clash with an identifier). The fresh variable is never shared with a dotted ref of the same property.
- **Optional rule:** an edge with `optional: true` introduces an *optional node* (`to`). The compiler emits one `OPTIONAL { … }` group containing: that edge, the optional node's class triple, and every edge/field whose `from`/`ref` node is that optional node (recursively). Nothing else.
  - **Group nodes.** The optional node is in the group. A node reached by a non-optional edge from a group node joins the group when *all* its incoming edges come from group nodes; otherwise it stays in the enclosing group and the edge inside the OPTIONAL refers to it (a correlation). Pins, class triples, edges *from* group nodes and fields *on* group nodes (optional or not, as plain triples) go inside the group.
  - **Order inside the group:** the introducing edge first, then the §12 order for the rest (pins, class triples, edges, fields, nested OPTIONALs for optional edges from group nodes). A `to_value` list on an edge inside the group puts its `VALUES` inside the group.
  - An optional edge needs `to` (an optional `to_value` binds nothing). The optional node may have no other incoming edge, and inside an exclude block it must be a block-local node. A dotted ref may not name a group node (it would add a required triple outside the group): declare an optional field instead. Violations: `OPTIONAL_SCOPE` (C11).

## 4. Fields

```jsonc
{ "as": "customer_name", "ref": "c.name" }
{ "as": "phone", "ref": "c.phone", "optional": true }
```
- `ref` is exactly `node.property` (one hop). Multi-hop refs are an error — use edges.
- Required field → triple `?c <name> ?customer_name`.
- Optional field → `OPTIONAL { ?c <phone> ?phone }`; if its node is an optional node, it goes inside that node's OPTIONAL group instead.

## 5. References and operands

Every operand is exactly one of:

| Operand | Meaning |
|---|---|
| `{ "ref": "c" }` | A node (its IRI / variable) |
| `{ "ref": "o.order_date" }` | **Dotted ref:** property of a node. Creates one **required** triple `?o <order_date> ?o_order_date` (shared by every use of the same node+property). To read an optional value, declare an optional field and reference its alias instead. |
| `{ "ref": "customer_name" }` | A field, computed value or aggregate alias |
| `{ "ref": "overall.avg_customer_revenue" }` | An output of subplan `overall` |
| `{ "value": …, "type": T }` | Literal. `T` ∈ `string, integer, decimal, boolean, date, datetime, enum`. `enum` values are catalog fixed-list names and compile to their IRI. |

Dotted-ref ambiguity rule: `a.b` is a subplan output if `a` is a subplan name, otherwise a node property. Subplan names may not equal node vars.

## 6. Conditions (`filters`, `having`, `exclude[].filters`, `if.cond`)

| Condition | Shape | SPARQL |
|---|---|---|
| And | `{ "and": [C, C, …] }` | `(… && …)` |
| Or | `{ "or": [C, C, …] }` | `(… \|\| …)` |
| Not | `{ "not": C }` | `!(…)` |
| Compare | `{ "cmp": "=\|!=\|<\|<=\|>\|>=", "left": Op, "right": Op }` | `(a op b)` |
| In list | `{ "in": Op, "values": [Op, …] }` | `a IN (…)` |
| Text | `{ "match": "contains\|starts_with\|ends_with\|regex", "left": Op, "value": "text", "ignore_case": bool }` | `CONTAINS/STRSTARTS/STRENDS(STR(…), "text")`, with `LCASE` on both sides when `ignore_case`; `REGEX(STR(…), "text")`, with flag `"i"` when `ignore_case` (lower-casing a pattern would change its meaning) |
| Has value | `{ "is_set": Op }` | `BOUND(?x)` |

`filters` → one `FILTER(…)` in the main group. `having` → `HAVING(…)` with every aggregate alias replaced by its aggregate expression (SPARQL 1.1 forbids aliases in HAVING).

## 7. Computed

```jsonc
{ "as": "line_revenue", "expr": { "op": "*", "left": Op, "right": Op } }
{ "as": "days_late",    "expr": { "fn": "days_between", "args": [Op, Op] } }
{ "as": "late_order",   "expr": { "fn": "if", "cond": C, "then": Op, "else": Op } }   // else optional
```
- Expression = Operand | `{op: + - * /, left, right}` | `{fn, args}` | `{fn: "if", cond, then, else?}`. Expressions nest.
- Allowed `fn`: `year, month, day, days_between, lower, upper, length, round, abs, coalesce, now, if`. Implementations live in `src/compiler/functions/`. The default (`standard`) set uses only SPARQL 1.1 built-ins so it works on every triplestore; a dialect file may override a function (e.g. a native day-difference function) for speed.
- `days_between(a, b)` = b − a as an **integer number of days**. Standard implementation: difference of Julian Day Numbers computed from `YEAR/MONTH/DAY` with `FLOOR` (see golden 02 `expected.rq`):
  `JDN(d) = DAY(d) + FLOOR((153*m2 + 2)/5) + 365*y2 + FLOOR(y2/4) − FLOOR(y2/100) + FLOOR(y2/400) − 32045`, where `a = FLOOR((14 − MONTH(d))/12)`, `y2 = YEAR(d) + 4800 − a`, `m2 = MONTH(d) + 12a − 3`.
- `if` without `else` produces **no value**. Row-level (BIND): `IF(cond, then, ?__none)` where `?__none` is never bound. Post-aggregate (select expression, HAVING, ORDER BY): `IF(cond, then, COALESCE())` — an empty `COALESCE()` is an error, i.e. no value, and unlike `?__none` it is not an ungrouped variable. Counts skip it.
- **Row-level computed** (no aggregate aliases inside) → `BIND(expr AS ?as)`, emitted after all required triples and OPTIONAL groups of its group.
- **Post-aggregate computed** (references an aggregate alias, directly or via another post-aggregate computed) → a select expression `(expr AS ?as)` with aliases expanded to their aggregate expressions. Only allowed when the plan aggregates.

## 8. Exclude

```jsonc
"exclude": [ {
  "nodes":   [ { "var": "x", "class": "ReturnRequest" } ],   // local to this block
  "edges":   [ { "from": "x", "property": "return_of", "to": "o" },
               { "from": "x", "property": "return_status", "to_value": "Approved" } ],
  "fields":  [ … ],
  "filters": C
} ]
```
Each block → `FILTER NOT EXISTS { … }`. Block-local nodes are visible only inside the block. Outer nodes may be referenced.

Inside the block, §12 order applies to its own content: block-local pins and class triples, its edges and fields, dotted-ref triples of block-local nodes, its OPTIONAL groups, one FILTER for its `filters`. Outer nodes keep their class triples outside. A dotted ref to an outer node uses the outer group's shared triple (that is why §12 step 5 scans exclude blocks). A `to_value` list in block `b` uses variable `?__x<b>_e<i>`.

## 9. Group by, aggregates, having

```jsonc
"group_by":   ["c", "customer_name", "overall.avg_customer_revenue"],
"aggregates": [ { "as": "orders", "fn": "count", "of": "o", "distinct": true } ]
```
- `fn` ∈ `count, sum, avg, min, max`. `of` is any reference name (node, alias, dotted ref, subplan output); omitted `of` only for `count` (= `COUNT(*)`).
- If the plan has aggregates or `group_by`: every non-aggregate name in `select`, `having` or `order_by` must appear in `group_by` (subplan outputs included).

## 10. Subplans

```jsonc
{
  "name": "prev",
  "plan": { /* full plan shape without subplans, ir_version, intent, query_type */ },
  "join": { "on": [ { "outer": "c", "inner": "c" } ], "mode": "inner" | "optional" }
}
```
- One level deep. `plan.select` lists the exported names.
- `join.on: []` = single-row subplan attached to every outer row (e.g. an overall average). `mode` is ignored for `on: []` (always inner). To guarantee one row, such a subplan must have aggregates and no `group_by` (otherwise `JOIN`).
- **Renaming:** every variable inside the subplan is renamed `?<name>__<var>`, **except** inner join variables, which take the outer variable's name. This includes generated variables (dotted refs `?<name>__o_order_date`, list variables `?<name>____e1`, `?<name>____none`). Exported aliases become `?<name>__<alias>` and are referenced outside as `name.alias`; an exported join variable is the outer variable itself. A selected subplan output is projected under its variable name (e.g. column `delays__worst_delay`).
- `mode: inner` → `{ SELECT … }`; `mode: optional` → `OPTIONAL { SELECT … }`.
- A single-row subplan that itself aggregates and has post-aggregate computed outputs compiles as nested SELECT: the inner SELECT projects the aggregates (IR order) and carries the subplan's WHERE, `having`, `order_by`, `limit`, `offset`, `distinct`; the outer SELECT projects the exports, computed from the inner variables. Any other subplan compiles as one sub-SELECT, post-aggregate outputs expanded as in the main query.
- Subplans are emitted in IR order at step 10 of the main group (§12).

## 11. Output

- `select` → projection in the listed order. Names refer to nodes, fields, computed, aggregates or subplan outputs.
- `distinct: true` → `SELECT DISTINCT`.
- `order_by` → `ORDER BY ASC|DESC(?x)`; aliases allowed.
- `limit`, `offset` → as is (policy fills/caps `limit` before compile).
- `query_type: ask` → `ASK { … }`; `select`, `order_by`, `limit` not allowed.

## 12. Compiler guarantees

1. **Pure:** output depends only on (resolved IR, config). No I/O.
2. **Deterministic:** same input → byte-identical output. Emission order inside every group pattern:
   1. `VALUES` for pinned nodes (node order), then `VALUES` for `to_value` lists (edge order)
   2. class triples (node order)
   3. edges (IR order)
   4. required fields (IR order)
   5. dotted-ref triples (first-use order, scanning: computed, filters, exclude, group_by, aggregates, having, select, order_by)
   6. OPTIONAL groups (optional edges first in IR order, then optional fields in IR order)
   7. BINDs for row-level computed (IR order)
   8. one FILTER for `filters`
   9. one FILTER NOT EXISTS per exclude block
   10. subplans (IR order)
3. **Fail closed:** unknown name, leftover `pin_mentions`, unknown construct → `CompileError`. Never guess.
4. **Valid by construction:** build a SPARQL.js (or Traqula) AST and let the library print it; re-parse the output; a parse failure is a compiler bug.
5. **No meaning:** the compiler does not decide what a question means, does not add filters, does not pick join paths.

## 13. Input checks done by the compiler

Team 1 validates meaning (does the property belong to that class, is the join path right, etc.). The compiler only guarantees it can translate **exactly**, so before translating it checks:

| # | Check | Error code |
|---|---|---|
| C1 | JSON matches `schema/plan-ir.schema.json` (shape, no unknown keys) | `SCHEMA` |
| C2 | `{"unsupported": …}` → refuse | `UNSUPPORTED` |
| C3 | No `pin_mentions` anywhere (input must be resolved) | `UNRESOLVED` |
| C4 | Every class / property / value name exists in `config.names` | `UNKNOWN_NAME` |
| C5 | Every reference resolves (node, alias, dotted ref's node, subplan output); exclude-local nodes not used outside | `UNKNOWN_REF` |
| C6 | Identifiers unique; subplan names ≠ node vars | `DUPLICATE` |
| C7 | Grouping completeness (§9) — otherwise the SPARQL is invalid | `GROUPING` |
| C8 | Aggregates not used inside `filters` or row-level computed | `AGG_SCOPE` |
| C9 | Subplan join vars exist on both sides and are in `plan.select` | `JOIN` |
| C10 | `ask` has no select/order_by/limit | `ASK_SHAPE` |
| C11 | Optional groups are translatable (§3 optional rule) | `OPTIONAL_SCOPE` |

Every error is `CompileError { code, path, message }`, where `path` points into the JSON (e.g. `subplans[1].plan.edges[0].to`) so Team 1 can fix it.

### 13.1 Precise rules behind the checks

These rules make the checks above exact. Each one rejects input the compiler could not translate exactly; none adds meaning.

**Order.** Checks run in the order C2, C1, config, C3, C10, C4, C6, C5, C11, C9, C8, C7, each scanning the JSON in document order (the key order of §1, entering exclude blocks and subplans where they appear); the first failure is returned. `{"unsupported": …}` with any other key is `SCHEMA`.

**Paths.** `a.b[2].c` notation, root = `""`. A missing or unknown key points at that key (e.g. `subplans[0].join.mode`). C3 points at the node (`nodes[1]`).

**Schema (C1, `SCHEMA`).**
- Literal `value` must match `type`: `integer` → JSON integer; `decimal` → JSON number; `boolean` → JSON boolean; `date` → string `YYYY-MM-DD`; `datetime` → ISO 8601 string `YYYY-MM-DDThh:mm:ss[.fff][Z|±hh:mm]`; `string`, `enum` → string.
- Function arity: `days_between` 2, `coalesce` ≥ 1, `now` 0, every other `fn` exactly 1.
- Non-empty: `nodes`, `and`, `or`, `in.values`, `to_value` (list form), `select`, `pin`, subplan `plan.nodes` and `plan.select`. `select` and `group_by` have no repeated names. An exclude block has at least one key.
- `join.mode` is required when `join.on` is non-empty.
- `pin` entries are absolute IRIs (`scheme:…` with no spaces or `<>"{}|\^` and backtick).
- A reference has at most one dot (`a` or `a.b`); a field `ref` has exactly one.
- `pin_mentions` is accepted by the schema so that C3 reports it.
- The operand of `is_set` is a `ref` (`BOUND` needs a variable). It may not name an aggregate-valued name (in `having` or a post-aggregate computed): that is an expression, not a variable (`AGG_SCOPE`); compare it instead.
- `query_type: "select"` requires `select`. A subplan `plan` has no `subplans`, `ir_version`, `intent` or `query_type`.

**References (C5, `UNKNOWN_REF`).** Scopes: the main plan; each subplan plan (isolated: it sees only its own names); each exclude block (its own nodes and fields plus the enclosing plan's names). `a.b` is a subplan output when `a` is a subplan name of the enclosing plan, and `b` must then appear in that subplan's `plan.select`; otherwise `a` must be a node in scope. A field `ref` must name a node in scope. A computed value may reference only computed values listed **before** it.

**Uniqueness (C6, `DUPLICATE`).** Besides §1: exclude-local nodes and fields may not reuse a name of the enclosing plan (they may repeat across different exclude blocks). Names that would collide with compiler-generated variables are rejected: a dotted ref `n.p` uses variable `n_p`, which may not equal any identifier or any other dotted-ref variable of the same plan; no identifier may start with `<subplan name>__`. Two `select` names may not be the same variable: an exported join variable `s.k` is the outer variable it joins (§10), so selecting it next to that variable (or next to another export joined to it) is rejected at the later `select` entry (checked with C9).

**Join (C9, `JOIN`).** `outer` is a row-level name of the main plan (node, field or row-level computed). `inner` is a row-level name of the subplan that appears in its `plan.select`. The same `outer` or the same `inner` may not appear twice in one `join.on`. A subplan with `join.on: []` must have aggregates and no `group_by` (path `subplans[i].join.on`).

**Aggregate scope (C8, `AGG_SCOPE`).** An *aggregate-valued* name is an aggregate alias or a post-aggregate computed. It may not be used in `filters`, in exclude blocks, in an aggregate's `of`, in `group_by`, or as the operand of `is_set` (anywhere).

**Grouping (C7, `GROUPING`).** When a plan aggregates or groups, every non-aggregate name in `select`, `having` and `order_by` — including names used inside post-aggregate computed values referenced there, recursively — must appear in `group_by`.

**Ask (C10, `ASK_SHAPE`).** Only `select`, `order_by` and `limit` are rejected.

**Optional groups (C11, `OPTIONAL_SCOPE`).** Checked per group context (each plan body and each exclude block): the `to` of an optional edge has no other incoming edge, and in an exclude block it is block-local; no dotted ref names a node that is in an optional group. Optional edges without `to` are `SCHEMA`.

**Config.** `compiler-config.json` is checked against its shape (`prefixes`, `dialect` — currently only `standard` —, `names.classes|properties|values`, all values absolute IRIs, no unknown keys); a failure is `SCHEMA` with a path starting `config` (e.g. `config.names.classes`).

Semantic rules owned by Team 1's validator (listed so both sides agree): edge direction/domain/range, type compatibility, connectivity, **grain** (no sum/avg of a coarser node's value across finer nodes) and **missing values** (no sum/avg/min/max over a value that depends on an optional field).

## 14. Golden tests

`tests/golden/<NN-name>/` contains:

| File | Meaning |
|---|---|
| `kg.ttl` | Knowledge graph (schema + data) |
| `input.json` | The resolved Plan IR from Team 1 — **compiler input** |
| `compiler-config.json` | Prefixes, dialect, name map (classes, properties, values) |
| `expected.rq` | Reference SPARQL (hand-written; semantics matter, not exact text) |
| `expected-results.json` | Rows the query must return — **the real pass criterion** |

A golden test passes when `compile(input.json, compiler-config.json)` executed on `kg.ttl` returns exactly `expected-results.json` (row order significant when `order_by` is set). After the first pass, the compiler's output is snapshotted to `actual.rq` to detect unintended changes: the snapshot test compares byte-for-byte; `npm run snapshot` rewrites the files on purpose. `actual.rq` is checked out with LF line endings (`.gitattributes`).
