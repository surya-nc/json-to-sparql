# JSON → SPARQL compiler — starter kit

Team 1 delivers a Plan IR JSON. This project turns it into SPARQL.

| Path | What |
|---|---|
| `CLAUDE.md` | Scope, rules and layout — Claude Code reads it automatically |
| `docs/SPEC.md` | The JSON template and exactly how each part becomes SPARQL |
| `docs/COMPILER-FLOW.md` | Dry run of the hardest example through all 5 compiler stages |
| `docs/PROMPTS.md` | Phase-by-phase prompts for Claude Code |
| `tests/golden/01-medium-joins/` | 7 classes, 6 joins, pins, to_value, aggregates |
| `tests/golden/02-every-feature/` | Every template feature: optional, computed, exclude, 3 subplans |

Each golden folder: `input.json` (from Team 1) · `compiler-config.json` (name map) · `kg.ttl` (test data) ·
`expected.rq` (target SPARQL, verified) · `expected-results.json` (rows the compiled query must return).

Start: `git init && git add . && git commit -m "spec + golden tests"`, run `claude` in this folder,
paste Phase 1 from `docs/PROMPTS.md`.
