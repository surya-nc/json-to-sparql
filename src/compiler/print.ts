/**
 * Stages 4–5 — PRINT and SELF-CHECK.
 *
 * The SPARQL.js Generator prints the AST; the Parser re-reads the text.
 * A parse failure means the compiler built something invalid: INTERNAL.
 */
import sparqljs from "sparqljs";
import type { SparqlQuery } from "sparqljs";
import { CompileError } from "./errors.js";

export function print(query: SparqlQuery): string {
  let text: string;
  try {
    text = new sparqljs.Generator({ prefixes: query.prefixes }).stringify(query);
  } catch (e) {
    throw new CompileError("INTERNAL", "", `SPARQL generation failed: ${(e as Error).message}`);
  }
  try {
    new sparqljs.Parser().parse(text);
  } catch (e) {
    throw new CompileError("INTERNAL", "", `generated SPARQL does not parse: ${(e as Error).message}\n${text}`);
  }
  return text;
}
