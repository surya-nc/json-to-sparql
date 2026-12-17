# JSON → SPARQL compiler

**Scope:** Team 1 delivers a Plan IR JSON (already resolved and validated). We turn it into SPARQL. Nothing else.

```
input.json + compiler-config.json ─► compile() ─► SPARQL string   (or CompileError { code, path, message })
```

## Read first
- `docs/SPEC.md` — authoritative spec of the JSON and of how each part becomes SPARQL. Follow it exactly. If something is unclear, stop and ask; never invent semantics.
- `docs/COMPILER-FLOW.md` — full dry run of the hardest example through every compiler stage.
- `tests/golden/*` — inputs with expected SPARQL and expected result rows. These define "done".

## Not our job
Understanding questions, calling an LLM, resolving names like "Mumbai" to IRIs, semantic validation (join paths, domain/range), running queries in production, formatting answers.

## Hard rules
1. **Pure function:** `compile(plan, config) → string`. No network, files, database, LLM, randomness or clock.
2. **Deterministic:** same input → byte-identical output (emission order: SPEC §12).
3. **Fail closed:** anything unknown or unresolved → `CompileError { code, path, message }` (SPEC §13). Never guess, never silently skip.
4. **Never hand-write SPARQL strings.** Build a SPARQL.js AST (`sparqljs` + `rdf-data-factory`) and print it with the SPARQL.js Generator. Re-parse the output; failure = `INTERNAL` error (compiler bug).
5. **No meaning:** never add filters, pick paths or reinterpret the JSON.
6. Names → IRIs only via `config.names`.
7. Functions (`days_between`, …) live in `src/compiler/functions/standard.ts` using only SPARQL 1.1 built-ins; dialect files may override later.

## Stack
TypeScript (strict), Node 20+, ESM, `vitest`. Runtime deps: `sparqljs`, `rdf-data-factory`, `ajv`. Test-only deps: `oxigraph` (in-memory store to execute golden queries), `n3`.

## Target layout
```
src/
  index.ts                 export { compile, CompileError }
  types.ts                 TypeScript types mirroring SPEC.md
  compiler/
    check.ts               stage 1: schema + checks C1–C10
    normalize.ts           stage 2: names→IRIs, variables, dotted refs, computed split, alias table, subplan renaming
    build.ts               stage 3: normalized plan → SPARQL.js AST (emission order SPEC §12)
    print.ts               stages 4–5: generate + re-parse
    functions/standard.ts  function implementations (days_between = JDN difference)
    errors.ts              CompileError
schema/plan-ir.schema.json
tests/
  golden/NN-name/          input.json, compiler-config.json, kg.ttl, expected.rq, expected-results.json
  golden.test.ts           compile → execute on kg.ttl → compare to expected-results.json
  unit/                    one file per template section + negative tests
```

## Working style
- One phase at a time (`docs/PROMPTS.md`). Propose a plan before coding each phase; wait for approval.
- Test first for each construct. Run `npm test` after every change; never finish a phase with failing tests.
- A golden test passes on **result rows**, not on SPARQL text.
- If the spec needs changing, propose the SPEC.md edit first and explain why.

## Commands (create in phase 1)
`npm test` · `npm run golden` · `npm run typecheck`
