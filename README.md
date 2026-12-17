# JSON → SPARQL compiler

Team 1 delivers a **Plan IR** JSON (already resolved and validated). This package turns it into SPARQL, and does nothing else.

```
input.json + compiler-config.json ─► compile() ─► SPARQL string   (or CompileError { code, path, message })
```

- **Pure and deterministic.** It does no I/O, uses no clock or randomness, and the same input always gives byte-identical output.
- **Fails closed.** Anything it cannot translate exactly is a `CompileError` that names the JSON path and says how to fix it. It never guesses and never skips.
- **Never hand-writes SPARQL.** It builds a SPARQL.js AST, prints it, and re-parses the output as a self-check.

The JSON format and how each part becomes SPARQL are specified in [`docs/SPEC.md`](docs/SPEC.md); the JSON Schema is [`schema/plan-ir.schema.json`](schema/plan-ir.schema.json).

## Usage

Requires Node 20.10 or later. The package is ESM only.

```sh
npm install
npm run build        # → dist/
```

```ts
import { compile, CompileError } from "json-to-sparql";

try {
  const sparql = compile(plan, config);
} catch (e) {
  if (e instanceof CompileError) {
    console.error(String(e)); // e.g. "UNKNOWN_NAME at nodes[1].class: unknown class 'Custmer'; did you mean 'Customer'?"
    // e.code, e.path, e.message; JSON.stringify(e) gives { code, path, message }
  } else throw e;
}
```

### `compile(plan: unknown, config: CompilerConfig): string`

`plan` is the Plan IR exactly as Team 1 sends it; it is fully checked before anything else happens. The result is a SPARQL 1.1 `SELECT` or `ASK` query.

### `compileTrace(plan: unknown, config: CompilerConfig): CompileTrace`

Runs the same stages as `compile`, but returns each stage's output (`check`, `normalize`, `build`, `print`, `selfCheck`) and, at the end, either `output` (the SPARQL) or `error` plus `failedStage`. It never throws and is just as pure: use it to show or debug what the compiler did. `npm run demo` is built on it.

### `CompileError`

| Field | Meaning |
|---|---|
| `code` | One of the codes below |
| `path` | Where in the input the problem is, in `a.b[2].c` notation (`""` = the whole plan; `config.…` = the config) |
| `message` | What is wrong and how to fix it |

| Code | Meaning (SPEC §13) |
|---|---|
| `SCHEMA` | The plan or config does not match its JSON Schema (shape, types, unknown keys, invalid dates) |
| `UNSUPPORTED` | The plan is `{"unsupported": …}`: the question cannot be expressed, so there is nothing to compile |
| `UNRESOLVED` | A node still has `pin_mentions`; names like "Mumbai" must be resolved to IRIs first |
| `UNKNOWN_NAME` | A class, property or value name is not in `config.names` |
| `UNKNOWN_REF` | A reference does not resolve (node, alias, dotted ref, subplan output) |
| `DUPLICATE` | Two definitions share a name, or two names would share a SPARQL variable |
| `GROUPING` | A non-aggregate name is used next to aggregates without being in `group_by` |
| `AGG_SCOPE` | An aggregate is used where only row values exist (filters, row-level computed values, …) |
| `JOIN` | A subplan join is invalid, or a `join.on: []` subplan is not single-row |
| `ASK_SHAPE` | An `ask` plan has `select`, `order_by` or `limit` |
| `OPTIONAL_SCOPE` | An optional group cannot be translated exactly (SPEC §3) |
| `INTERNAL` | A compiler bug, not an input problem. Please report it with the input |

### Config

```jsonc
{
  "prefixes": { "ex": "http://example.org/onto#", "xsd": "http://www.w3.org/2001/XMLSchema#" },
  "dialect": "standard",               // only "standard" for now (SPARQL 1.1 built-ins)
  "names": {                           // the only way names become IRIs
    "classes":    { "Customer": "http://example.org/onto#Customer" },
    "properties": { "name": "http://example.org/onto#name" },
    "values":     { "Cancelled": "http://example.org/onto#Cancelled" }
  }
}
```

Schema: [`schema/compiler-config.schema.json`](schema/compiler-config.schema.json).

## Examples

All three use the config of [`tests/golden/01-medium-joins`](tests/golden/01-medium-joins/compiler-config.json). The SPARQL shown is the compiler's real output; `tests/readme.test.ts` keeps this file in sync.

### 1. Joins, a pin and a filter

Orders placed in 2024 by customers in Mumbai.

**Input**

```json
{
  "ir_version": "1.0",
  "intent": "orders placed in 2024 by customers in Mumbai",
  "query_type": "select",
  "nodes": [
    { "var": "c", "class": "Customer" },
    { "var": "city", "class": "City", "pin": ["http://example.org/data/city/mumbai"] },
    { "var": "o", "class": "Order" }
  ],
  "edges": [
    { "from": "o", "property": "customer", "to": "c" },
    { "from": "c", "property": "city", "to": "city" }
  ],
  "fields": [
    { "as": "customer_name", "ref": "c.name" },
    { "as": "order_date", "ref": "o.order_date" }
  ],
  "filters": { "cmp": ">=", "left": { "ref": "order_date" }, "right": { "value": "2024-01-01", "type": "date" } },
  "select": ["customer_name", "order_date"],
  "order_by": [{ "by": "order_date", "dir": "asc" }]
}
```

**Output**

```sparql
PREFIX ex: <http://example.org/onto#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
SELECT ?customer_name ?order_date WHERE {
  VALUES ?city {
    <http://example.org/data/city/mumbai>
  }
  ?c <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> ex:Customer.
  ?city <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> ex:City.
  ?o <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> ex:Order;
    ex:customer ?c.
  ?c ex:city ?city;
    ex:name ?customer_name.
  ?o ex:order_date ?order_date.
  FILTER(?order_date >= "2024-01-01"^^xsd:date)
}
ORDER BY (?order_date)
```

### 2. Aggregates, having and limit

Customers with at least two orders, most orders first.

**Input**

```json
{
  "ir_version": "1.0",
  "intent": "customers with at least two orders",
  "query_type": "select",
  "nodes": [
    { "var": "c", "class": "Customer" },
    { "var": "o", "class": "Order" }
  ],
  "edges": [{ "from": "o", "property": "customer", "to": "c" }],
  "fields": [{ "as": "customer_name", "ref": "c.name" }],
  "group_by": ["c", "customer_name"],
  "aggregates": [{ "as": "orders", "fn": "count", "of": "o", "distinct": true }],
  "having": { "cmp": ">=", "left": { "ref": "orders" }, "right": { "value": 2, "type": "integer" } },
  "select": ["customer_name", "orders"],
  "order_by": [{ "by": "orders", "dir": "desc" }],
  "limit": 5
}
```

**Output**

```sparql
PREFIX ex: <http://example.org/onto#>
SELECT ?customer_name (COUNT(DISTINCT ?o) AS ?orders) WHERE {
  ?c <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> ex:Customer.
  ?o <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> ex:Order;
    ex:customer ?c.
  ?c ex:name ?customer_name.
}
GROUP BY ?c ?customer_name
HAVING ((COUNT(DISTINCT ?o)) >= 2 )
ORDER BY DESC (?orders)
LIMIT 5
```

### 3. An optional edge and an exclude block

Orders with their warehouse if known, leaving out cancelled orders.

**Input**

```json
{
  "ir_version": "1.0",
  "intent": "orders with their warehouse, except cancelled ones",
  "query_type": "select",
  "nodes": [
    { "var": "o", "class": "Order" },
    { "var": "w", "class": "Warehouse" }
  ],
  "edges": [{ "from": "o", "property": "shipped_from", "to": "w", "optional": true }],
  "fields": [{ "as": "order_date", "ref": "o.order_date" }],
  "exclude": [{ "edges": [{ "from": "o", "property": "status", "to_value": "Cancelled" }] }],
  "select": ["o", "order_date", "w"]
}
```

**Output**

```sparql
PREFIX ex: <http://example.org/onto#>
SELECT ?o ?order_date ?w WHERE {
  ?o <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> ex:Order;
    ex:order_date ?order_date.
  OPTIONAL {
    ?o ex:shipped_from ?w.
    ?w <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> ex:Warehouse.
  }
  FILTER(NOT EXISTS { ?o ex:status ex:Cancelled. })
}
```

## Demo: compile your own files

```powershell
npm run demo ./demo/examples/01-medium-joins/input.json ./demo/examples/01-medium-joins/config.json
```

This builds the package, compiles the plan and creates `demo/<timestamp>/` (for example `demo/2026-12-17T14-03-22/`):

| File | Contents |
|---|---|
| `00-input.json`, `00-config.json` | the files you passed in |
| `00-question.md` | the user question, if a `question.md` sits next to the input |
| `01-check.json` | the checked plan and config |
| `02-normalize.json` | the compiler's query model (SelectIR) |
| `03-build.json` | the SPARQL.js syntax tree |
| `04-print.rq` | the printed SPARQL |
| `05-self-check.json` | the result of parsing the SPARQL again |
| `output.rq` | the final query (what `compile` returns) |
| `error.json` | only on failure: `{ stage, code, path, message }` |
| `state.json` | everything above in one file |
| `report.html` | a page showing input → each stage → SPARQL; open it in a browser |

If a stage fails, the run stops there: the files of the stages that passed are written, plus `error.json`, and the command exits with 1. A missing file or invalid JSON exits with 2 and writes nothing. To print only the SPARQL, without a folder: `npm run demo -- ./input.json ./config.json --stdout`. Run folders are not committed.

Ready-made examples, each with the user question it answers (`question.md`), the plan (`input.json`) and the name map (`config.json`):

| Example | Question |
|---|---|
| `demo/examples/01-medium-joins/` | Which Electronics products sold the most units in 2024, for delivered Pune-warehouse orders to Mumbai customers? |
| `demo/examples/02-every-feature/` | Who are our best customers in Mumbai and Pune for 2024, with revenue, orders, change vs 2023, late orders, Express share and more? |

The report shows the question at the top.

## Development

| Command | What it does |
|---|---|
| `npm test` | All tests: unit, golden, property-based, packaging |
| `npm run golden` | Golden tests only |
| `npm run snapshot` | Rewrite `tests/golden/*/actual.rq` after an intended output change |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | Clean build to `dist/` |
| `npm run demo <input> <config>` | Compile files and write each stage to `demo/<timestamp>/` |

### Tests

- **Golden tests** (`tests/golden/NN-name/`): `compile(input.json, compiler-config.json)`, run on `kg.ttl` in oxigraph, must return exactly `expected-results.json`; row order counts only when the plan has `order_by`. Output is also compared byte for byte with `actual.rq`.
- **Unit tests** (`tests/unit/`): one file per SPEC section, with SPARQL-text and execution checks. `messages.test.ts` triggers every error site and checks that each message names a real path and says how to fix it.
- **Property tests** (`tests/property.test.ts`, fast-check, fixed seed): random valid plans over the golden name maps must compile, run and compile deterministically. Randomly broken plans must fail with a `CompileError` at a real path, never a crash.

### Adding a real example from Team 1

Add `tests/golden/NN-name/` with:
- `input.json`, from Team 1;
- `compiler-config.json`, the name map from the TTL;
- `kg.ttl`, a small sample of real data;
- `expected-results.json`, rows verified by hand;
- optionally `expected.rq`.

Run `npm run golden`, then `npm run snapshot` to record `actual.rq`. If the JSON uses something the spec does not define, propose the `docs/SPEC.md` change first.

### Layout

```
src/index.ts                 compile, compileTrace, CompileError
src/types.ts                 TypeScript types mirroring SPEC.md
src/compiler/check.ts        stage 1: schema + checks C1–C11
src/compiler/normalize.ts    stage 2: names → IRIs, variables, groups, subplan renaming
src/compiler/build.ts        stage 3: SPARQL.js AST (emission order SPEC §12)
src/compiler/print.ts        stages 4–5: generate + re-parse
demo/run.ts                  npm run demo: writes each stage to demo/<timestamp>/
demo/report.ts               report.html for a demo run
demo/examples/               example questions with input.json + config.json (goldens 01, 02)
src/compiler/functions/      function implementations per dialect
schema/                      JSON Schemas for the plan and the config
docs/                        SPEC.md, COMPILER-FLOW.md, PROMPTS.md
```
