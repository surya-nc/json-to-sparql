# Compiler flow — dry run on golden 02 (every feature)

Input: `tests/golden/02-every-feature/input.json` + `compiler-config.json`
Output: SPARQL equivalent to `expected.rq` (same result rows as `expected-results.json`)

```
input.json ─► 1 CHECK ─► 2 NORMALIZE ─► 3 BUILD AST ─► 4 PRINT ─► 5 SELF-CHECK ─► SPARQL
```

The question behind the JSON (for context only — the compiler never sees it):
> For customers in Mumbai or Pune, 2024 Delivered/Shipped orders, ignoring orders with an approved
> return and refurbished products: per customer revenue, orders, avg line value, change vs 2023, late
> orders, worst delay, express share, first order. Keep customers above the overall average customer
> revenue or with 3+ orders. Phone and account manager if known. Highest revenue first, top 10.

---

## Stage 1 — CHECK (SPEC §13)

| Check | On this input |
|---|---|
| C1 schema | ✅ shape valid, no unknown keys |
| C2 unsupported | ✅ not present |
| C3 resolved | ✅ `city` has `pin: [mumbai, pune]`, no `pin_mentions` |
| C4 names | ✅ `Customer, City, Order, OrderLine, Product, OrderStatus, Priority, Employee, ReturnRequest`; properties `customer, city, has_line, product, status, priority, account_manager, name, phone, delivered_at, quantity, unit_price, due_date, order_date, return_of, return_status`; values `Delivered, Shipped, Express, Approved` all in `config.names` |
| C5 refs | ✅ e.g. `prev.revenue_2023` → subplan `prev` exports `revenue_2023`; `x` used only inside its exclude block |
| C6 unique | ✅ no clashes; subplans `overall, prev, delays` ≠ node vars |
| C7 grouping | ✅ `customer_name, phone, manager_name, overall.avg_customer_revenue, delays.worst_delay` all in group_by |
| C8 aggregate scope | ✅ aggregates only in aggregates / post-aggregate computed / having |
| C9 joins | ✅ `prev` and `delays` join on `c`, and both export `c` |

Example failures (what Team 1 would get back):
```
CompileError { code: "UNRESOLVED",   path: "nodes[1]",           message: "node 'city' still has pin_mentions; input must be resolved" }
CompileError { code: "UNKNOWN_NAME", path: "edges[2].property",   message: "unknown property 'hasLine' (did you mean 'has_line'?)" }
CompileError { code: "GROUPING",     path: "select[1]",           message: "'phone' is selected next to aggregates but missing from group_by" }
```

---

## Stage 2 — NORMALIZE (build the symbol table)

### 2.1 Names → IRIs (from `config.names`)
`Order → ex:Order`, `has_line → ex:has_line`, `Delivered → ex:Delivered`, …

### 2.2 Variables

| Source | Name in JSON | SPARQL variable | Kind |
|---|---|---|---|
| node | `c, city, o, l, p, st, pr` | `?c ?city ?o ?l ?p ?st ?pr` | required node |
| node (optional) | `m` | `?m` | optional node (via optional edge `account_manager`) |
| pin | `city` | `VALUES ?city {mumbai pune}` | pinned node |
| field | `customer_name, qty, price, product_name` | same names | required |
| field (optional) | `phone, delivered_at` | same names | optional, own OPTIONAL |
| field (optional, on optional node) | `manager_name` (`m.name`) | `?manager_name` | inside `m`'s OPTIONAL |
| dotted ref | `o.due_date` (first used in computed) | `?o_due_date` | required triple |
| dotted ref | `o.order_date` (first used in filters) | `?o_order_date` | required triple |
| exclude-local node | `x` | `?x` | only inside NOT EXISTS |

### 2.3 Computed — split by when it is evaluated

| Name | Uses an aggregate? | Emitted as |
|---|---|---|
| `line_revenue` | no | `BIND` (row level) |
| `days_late` | no | `BIND` with `days_between` (standard = JDN difference) |
| `late_order` | no | `BIND(IF(cond, ?o, ?__none))` — no `else` = no value |
| `express_order` | no | `BIND(IF(?pr = ex:Express, ?o, ?__none))` |
| `express_share` | yes (`express_orders`, `orders`) | select expression, aliases expanded |
| `revenue_change` | yes (`revenue`) + subplan output | select expression with `COALESCE(?prev__revenue_2023, 0)` |

### 2.4 Aggregate alias table (used to expand aliases in HAVING / post-aggregate computed)

| Alias | Expression |
|---|---|
| `orders` | `COUNT(DISTINCT ?o)` |
| `revenue` | `SUM(?line_revenue)` |
| `avg_line_value` | `AVG(?line_revenue)` |
| `late_orders` | `COUNT(DISTINCT ?late_order)` |
| `express_orders` | `COUNT(DISTINCT ?express_order)` (not selected, only used by `express_share`) |
| `first_order` | `MIN(?o_order_date)` |

### 2.5 Subplan renaming (SPEC §10)

| Subplan | Join | Inner vars become | Exports become |
|---|---|---|---|
| `overall` | `on: []` (single row) | `?overall__o ?overall__c ?overall__l ?overall__st ?overall__qty …` | `?overall__avg_customer_revenue` |
| `prev` | on `c`, optional | `?prev__o …` but **`c` stays `?c`** | `?prev__revenue_2023` |
| `delays` | on `c`, optional | `?delays__o ?delays__x …`, **`c` stays `?c`** | `?delays__worst_delay` |

`overall` has a post-aggregate computed output (`total / customers`) → nested SELECT (inner aggregates, outer computes).

---

## Stage 3 — BUILD AST (section by section, SPEC §12 order)

| # | From JSON | SPARQL produced |
|---|---|---|
| 1 | `nodes[city].pin` | `VALUES ?city { <…/mumbai> <…/pune> }` |
| 2 | `nodes` (required) | `?c rdf:type ex:Customer .` … `?pr rdf:type ex:Priority .` (7 lines) |
| 3 | `edges` (required) | `?o ex:customer ?c . ?c ex:city ?city . ?o ex:has_line ?l . ?l ex:product ?p . ?o ex:status ?st . ?o ex:priority ?pr .` |
| 4 | `fields` (required) | `?c ex:name ?customer_name . ?l ex:quantity ?qty . ?l ex:unit_price ?price . ?p ex:name ?product_name .` |
| 5 | dotted refs | `?o ex:due_date ?o_due_date . ?o ex:order_date ?o_order_date .` |
| 6 | optional edge + its node + its field | `OPTIONAL { ?c ex:account_manager ?m . ?m rdf:type ex:Employee . ?m ex:name ?manager_name . }` |
| 6 | optional fields | `OPTIONAL { ?c ex:phone ?phone . }` `OPTIONAL { ?o ex:delivered_at ?delivered_at . }` |
| 7 | row-level computed | 4 × `BIND(…)` |
| 8 | `filters` | `FILTER(date range && ?st IN (ex:Delivered, ex:Shipped) && !(CONTAINS(LCASE(STR(?product_name)), "refurbished")))` |
| 9 | `exclude[0]` | `FILTER NOT EXISTS { ?x rdf:type ex:ReturnRequest . ?x ex:return_of ?o . ?x ex:return_status ex:Approved . }` |
| 10 | `subplans` | `{ SELECT … overall … }`, `OPTIONAL { SELECT ?c … prev … GROUP BY ?c }`, `OPTIONAL { SELECT ?c … delays … GROUP BY ?c }` |
| — | `select` | projection in JSON order; aggregates as `(AGG AS ?alias)`; post-aggregate computed expanded |
| — | `group_by` | `GROUP BY ?c ?customer_name ?phone ?manager_name ?overall__avg_customer_revenue ?prev__revenue_2023 ?delays__worst_delay` |
| — | `having` | `HAVING((SUM(?line_revenue) > ?overall__avg_customer_revenue) \|\| (COUNT(DISTINCT ?o) >= 3))` |
| — | `order_by, limit, offset` | `ORDER BY DESC(?revenue) LIMIT 10 OFFSET 0` |

## Stage 4 — PRINT
SPARQL.js `Generator.stringify(ast)` → text. Never concatenate SPARQL strings by hand.

## Stage 5 — SELF-CHECK
SPARQL.js `Parser.parse(text)`. If it throws → `CompileError { code: "INTERNAL" }` — a compiler bug.

---

## Result when executed on `kg.ttl`

| customer | phone | manager | orders | revenue | avg line | vs 2023 | late | worst delay (days) | express share | first order | overall avg |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Ravi | +91 98200 11111 | Priya | 2 | 75600 | 25200 | 30600 | 1 | 6 | 0.5 | 2024-02-01 | 67360 |
| Meera | | | 3 | 16800 | 5600 | 16800 | 1 | 2 | 0.333… | 2024-03-03 | 67360 |
