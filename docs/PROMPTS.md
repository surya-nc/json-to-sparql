# Claude Code prompts — one phase at a time

For each phase: paste the prompt → review the plan Claude Code proposes → approve → let it build → run `npm test` yourself → `git commit`.

---

## Phase 1 — Setup and test harness
```
Read CLAUDE.md, docs/SPEC.md and docs/COMPILER-FLOW.md fully.
Set up the project (TypeScript strict, ESM, vitest, deps from CLAUDE.md) and the npm scripts.
Create src/types.ts mirroring SPEC.md, and src/compiler/errors.ts (CompileError with code, path, message).
Create tests/golden.test.ts: for every folder in tests/golden/, load kg.ttl into oxigraph,
run expected.rq and assert the rows equal expected-results.json (proves the harness).
Add a second assertion per folder, marked todo for now, that will run compile(input.json,
compiler-config.json) and compare its rows the same way.
Propose your plan first. Do not write the compiler yet.
```

## Phase 2 — Stage 1: input checks
```
Write schema/plan-ir.schema.json (JSON Schema 2020-12) exactly per SPEC §1–§11, including
the {"unsupported": "..."} shape; unknown keys rejected. Then implement src/compiler/check.ts
with checks C1–C10 from SPEC §13, each returning CompileError { code, path, message }.
Tests: both golden input.json files pass; at least 20 negative tests (one or more per check)
asserting the exact code and path.
```

## Phase 3 — Core compiler → golden 01 passes
```
Implement normalize.ts, build.ts and print.ts for: nodes (class triples, pin → VALUES),
edges (to, to_value single/list), required fields, dotted refs, filters (and/or/not/cmp/in/
match/is_set), group_by, aggregates (count/sum/avg/min/max, distinct, count without of),
having (alias expansion), select, distinct, order_by, limit, offset, query_type ask.
Follow the emission order in SPEC §12 and build a SPARQL.js AST; re-parse the output.
Done when golden 01-medium-joins passes on result rows, plus unit tests per construct,
a determinism test (compile twice, identical text), and ask/distinct/offset tests.
Propose the normalized data structure first.
```

## Phase 4 — Optional, computed, exclude
```
Add: optional edges and optional fields (SPEC §3 optional rule, §2 class-triple placement),
computed (row-level BIND vs post-aggregate select expressions per SPEC §7, if without else
→ ?__none, coalesce, arithmetic), src/compiler/functions/standard.ts (days_between as JDN
difference, exactly as in SPEC §7 and golden 02 expected.rq), and exclude blocks with local
nodes (FILTER NOT EXISTS). Unit tests for each, including: a node used only through an
optional edge keeps its class triple inside that OPTIONAL; days_between returns 6 for
2024-06-14 → 2024-06-20 and handles month/year boundaries and leap years.
```

## Phase 5 — Subplans → golden 02 passes
```
Add subplans per SPEC §10: rename inner variables to <name>__<var> except join variables;
single-row subplans (join.on = []) with nested SELECT when they have post-aggregate computed
outputs; mode inner and optional; name.alias references in select, group_by, having and
computed. Use docs/COMPILER-FLOW.md as the reference walkthrough.
Done when golden 02-every-feature passes on result rows. Then write each golden's compiled
output to tests/golden/NN/actual.rq and add a snapshot test against it.
```

## Phase 6 — Hardening and packaging
```
1) Property-based tests with fast-check: generate random valid plans against the golden
   compiler-config name maps; every output must re-parse and execute on kg.ttl without error.
2) Review all CompileError messages: each must name the JSON path and say how to fix it.
3) Package: export compile and CompileError from src/index.ts, build to dist/, add a README
   with the API and 3 examples. (If an HTTP endpoint is wanted, add a tiny POST /compile
   wrapper in a separate folder; the compiler itself stays a pure function.)
```

---

## Adding a real example from Team 1
```
Add tests/golden/NN-name/ with input.json (from Team 1), compiler-config.json (name map from
the TTL), kg.ttl (small sample of real data), expected-results.json (rows you verified by hand)
and optionally expected.rq. Run the golden suite. If it fails, fix the compiler — or, if the
JSON uses something the spec doesn't define, propose the SPEC.md change first.
```
