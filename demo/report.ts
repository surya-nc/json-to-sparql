/**
 * report.html for one demo run: a self-contained page (no network, works offline)
 * showing input → each stage → SPARQL, or where it failed. A view of state.json.
 */
import type { StageName, StageTrace } from "../src/index.js";

export interface ReportState {
  createdAt: string;
  inputPath: string;
  configPath: string;
  question: string | null;
  ok: boolean;
  failedStage?: StageName;
  error?: { code: string; path: string; message: string };
  input: unknown;
  config: unknown;
  stages: StageTrace[];
  output: string | null;
}

const STAGE_INFO: [StageName, string, string][] = [
  ["check", "Check", "Validate the plan and config against the schemas and the input rules (C1–C11)."],
  ["normalize", "Normalize", "Turn the checked plan into the compiler's own query model (SelectIR)."],
  ["build", "Build", "Build a SPARQL.js syntax tree from the model."],
  ["print", "Print", "Print the syntax tree as SPARQL text with the SPARQL.js Generator."],
  ["selfCheck", "Self-check", "Parse the printed SPARQL again; a failure here would be a compiler bug."],
];

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const pretty = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

function block(title: string, body: string, open = false, note = ""): string {
  return `<details${open ? " open" : ""}><summary>${esc(title)}${note ? ` <span class="note">${esc(note)}</span>` : ""}</summary><pre>${esc(body)}</pre></details>`;
}

export function renderReport(state: ReportState): string {
  const outputs = new Map(state.stages.map((s) => [s.stage, s.output]));
  const status = (stage: StageName) =>
    outputs.has(stage) ? "ok" : stage === state.failedStage ? "fail" : "skip";

  const pipeline = STAGE_INFO.map(([stage, label]) => {
    const st = status(stage);
    const mark = st === "ok" ? "✓" : st === "fail" ? "✗" : "·";
    return `<li class="${st}"><span class="mark">${mark}</span>${esc(label)}</li>`;
  }).join('<li class="arrow">→</li>');

  const stages = STAGE_INFO.map(([stage, label, what]) => {
    const st = status(stage);
    const body = st === "ok" ? block("Output", pretty(outputs.get(stage)), stage === "print") : "";
    const tag = st === "ok" ? "done" : st === "fail" ? "failed" : "skipped";
    return `<section class="stage ${st}"><h3>${esc(label)} <span class="tag">${tag}</span></h3><p>${esc(what)}</p>${body}</section>`;
  }).join("\n");

  const error = state.error
    ? `<section class="error"><h2>Compile error</h2><p class="code">${esc(state.error.code)} at <code>${esc(state.error.path || "(root)")}</code></p><p>${esc(state.error.message)}</p></section>`
    : "";

  const output =
    state.output !== null
      ? `<section class="output"><h2>Final SPARQL <button type="button" id="copy">Copy</button></h2><pre id="sparql">${esc(state.output)}</pre></section>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>json-to-sparql run ${esc(state.createdAt)}</title>
<style>
  :root { --fg:#1d1d1f; --muted:#6e6e73; --line:#e3e3e8; --bg:#fafafa; --ok:#1f7a3a; --okbg:#e8f5ec; --fail:#b3261e; --failbg:#fdecea; }
  @media (prefers-color-scheme: dark) { :root { --fg:#ececf0; --muted:#a1a1a8; --line:#34343a; --bg:#17171a; --ok:#6fd08c; --okbg:#173322; --fail:#ff8a80; --failbg:#3a1a18; } }
  * { box-sizing: border-box; }
  body { margin:0; font:15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color:var(--fg); background:var(--bg); }
  main { max-width: 980px; margin: 0 auto; padding: 32px 20px 64px; }
  h1 { font-size: 24px; margin: 0 0 4px; }
  h2 { font-size: 18px; margin: 32px 0 8px; }
  h3 { font-size: 16px; margin: 0 0 4px; }
  p { margin: 4px 0; }
  .meta { color: var(--muted); font-size: 13px; }
  .meta code { font-size: 12px; }
  .badge { display:inline-block; padding:2px 10px; border-radius:999px; font-size:13px; font-weight:600; vertical-align:middle; margin-left:8px; }
  .badge.ok { color:var(--ok); background:var(--okbg); } .badge.fail { color:var(--fail); background:var(--failbg); }
  ol.pipeline { list-style:none; padding:0; margin:24px 0; display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
  ol.pipeline li { padding:6px 12px; border:1px solid var(--line); border-radius:8px; font-weight:500; }
  ol.pipeline li.arrow { border:none; padding:0; color:var(--muted); }
  ol.pipeline li.ok { color:var(--ok); background:var(--okbg); border-color:transparent; }
  ol.pipeline li.fail { color:var(--fail); background:var(--failbg); border-color:transparent; }
  ol.pipeline li.skip { color:var(--muted); }
  .mark { margin-right:6px; }
  section.stage { border:1px solid var(--line); border-radius:10px; padding:14px 16px; margin:10px 0; }
  section.stage.skip { opacity:.55; }
  section.stage.fail { border-color:var(--fail); }
  .tag { font-size:12px; font-weight:500; color:var(--muted); margin-left:6px; }
  section.stage.ok .tag { color:var(--ok); } section.stage.fail .tag { color:var(--fail); }
  section.stage > p { color:var(--muted); font-size:14px; }
  .error { border:1px solid var(--fail); background:var(--failbg); border-radius:10px; padding:4px 16px 12px; }
  .error h2 { color:var(--fail); margin-top:12px; }
  .error .code { font-weight:600; }
  .question { margin:20px 0 0; padding:12px 16px; border-left:3px solid var(--muted); background:color-mix(in srgb, var(--line) 35%, transparent); border-radius:0 8px 8px 0; font-size:16px; }
  .question span { display:block; font-size:12px; font-weight:600; color:var(--muted); text-transform:uppercase; letter-spacing:.04em; margin-bottom:2px; }
  details { margin-top:8px; }
  summary { cursor:pointer; font-size:14px; font-weight:500; }
  .note { color:var(--muted); font-weight:400; font-size:12px; }
  pre { margin:8px 0 0; padding:12px; border:1px solid var(--line); border-radius:8px; overflow:auto; max-height:480px; font:12.5px/1.45 ui-monospace, Consolas, monospace; white-space:pre; }
  .output pre { max-height:none; }
  button { font:inherit; font-size:13px; padding:2px 10px; margin-left:8px; border:1px solid var(--line); border-radius:6px; background:transparent; color:var(--fg); cursor:pointer; }
</style>
</head>
<body>
<main>
  <h1>Compile run <span class="badge ${state.ok ? "ok" : "fail"}">${state.ok ? "compiled" : `failed at ${esc(state.failedStage ?? "")}`}</span></h1>
  <p class="meta">${esc(state.createdAt)}</p>
  <p class="meta">input <code>${esc(state.inputPath)}</code></p>
  <p class="meta">config <code>${esc(state.configPath)}</code></p>

  ${state.question !== null ? `<blockquote class="question"><span>Question</span>${esc(state.question)}</blockquote>` : ""}

  <ol class="pipeline">${pipeline}</ol>
  ${error}

  <h2>Inputs</h2>
  ${block("input.json", pretty(state.input))}
  ${block("config.json", pretty(state.config))}

  <h2>Stages</h2>
  ${stages}

  ${output}
</main>
<script>
  const b = document.getElementById("copy");
  if (b) b.addEventListener("click", () => navigator.clipboard.writeText(document.getElementById("sparql").textContent).then(() => { b.textContent = "Copied"; }));
</script>
</body>
</html>
`;
}
