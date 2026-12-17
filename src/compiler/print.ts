/**
 * Stages 4–5 — PRINT and SELF-CHECK.
 *
 * The SPARQL.js Generator prints the AST; the Parser re-reads the text.
 * A parse failure means the compiler built something invalid: INTERNAL.
 */
import sparqljs from "sparqljs";
import type { SparqlQuery } from "sparqljs";
import { internalError } from "./errors.js";

/** Stage 4: print the AST as SPARQL text. */
export function generate(query: SparqlQuery): string {
  try {
    return new sparqljs.Generator({ prefixes: query.prefixes }).stringify(query);
  } catch (e) {
    throw internalError(`SPARQL generation failed: ${(e as Error).message}`);
  }
}

/** What the self-check found: the text parses back as a query of this type. */
export interface SelfCheckResult {
  parses: true;
  queryType: string;
}

/** Stage 5: re-parse the printed text. */
export function selfCheck(text: string): SelfCheckResult {
  let parsed;
  try {
    parsed = new sparqljs.Parser().parse(text);
  } catch (e) {
    throw internalError(`generated SPARQL does not parse: ${(e as Error).message}\n${text}`);
  }
  return { parses: true, queryType: "queryType" in parsed ? parsed.queryType : parsed.type };
}

/** Stages 4–5 together. */
export function print(query: SparqlQuery): string {
  const text = generate(query);
  selfCheck(text);
  return text;
}
