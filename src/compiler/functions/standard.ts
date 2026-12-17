/**
 * Standard function set (SPEC §7): SPARQL 1.1 built-ins only, so it runs on
 * every triplestore. A dialect file may later override single functions
 * (e.g. a native day difference) by spreading this object.
 */
import type { FunctionName } from "../../types.js";
import { internalError } from "../errors.js";
import { call, int, op, type Expr } from "../ir.js";

/** Implementation of a `{ fn, args }` function; arity is guaranteed by the schema. */
export type FunctionImpl = (args: Expr[]) => Expr;

export interface FunctionSet {
  call: Record<FunctionName, FunctionImpl>;
  /** `{ fn: "if" }`; `otherwise` is the else branch or the "no value" expression. */
  if: (cond: Expr, then: Expr, otherwise: Expr) => Expr;
}

const arg = (args: Expr[], i: number): Expr => {
  const a = args[i];
  if (a === undefined) throw internalError(`function called without argument ${i}`);
  return a;
};

/** Left-associated chain: a op1 b op2 c … → ((a op1 b) op2 c). */
function chain(first: Expr, ...rest: [ "+" | "-", Expr][]): Expr {
  return rest.reduce((acc, [o, x]) => op(o, acc, x), first);
}

/**
 * Julian Day Number of a date, from YEAR/MONTH/DAY with FLOOR (SPEC §7):
 *   a  = FLOOR((14 − MONTH(d)) / 12)
 *   y2 = YEAR(d) + 4800 − a
 *   m2 = MONTH(d) + 12a − 3
 *   JDN = DAY(d) + FLOOR((153·m2 + 2) / 5) + 365·y2 + FLOOR(y2/4) − FLOOR(y2/100) + FLOOR(y2/400) − 32045
 */
export function julianDayNumber(d: Expr): Expr {
  const a = call("FLOOR", op("/", op("-", int(14), call("MONTH", d)), int(12)));
  const y2 = op("-", op("+", call("YEAR", d), int(4800)), a);
  const m2 = op("-", op("+", call("MONTH", d), op("*", int(12), a)), int(3));
  return chain(
    call("DAY", d),
    ["+", call("FLOOR", op("/", op("+", op("*", int(153), m2), int(2)), int(5)))],
    ["+", op("*", int(365), y2)],
    ["+", call("FLOOR", op("/", y2, int(4)))],
    ["-", call("FLOOR", op("/", y2, int(100)))],
    ["+", call("FLOOR", op("/", y2, int(400)))],
    ["-", int(32045)],
  );
}

export const standard: FunctionSet = {
  call: {
    year: (args) => call("YEAR", arg(args, 0)),
    month: (args) => call("MONTH", arg(args, 0)),
    day: (args) => call("DAY", arg(args, 0)),
    /** days_between(a, b) = b − a, in whole days. */
    days_between: (args) => op("-", julianDayNumber(arg(args, 1)), julianDayNumber(arg(args, 0))),
    lower: (args) => call("LCASE", arg(args, 0)),
    upper: (args) => call("UCASE", arg(args, 0)),
    length: (args) => call("STRLEN", arg(args, 0)),
    round: (args) => call("ROUND", arg(args, 0)),
    abs: (args) => call("ABS", arg(args, 0)),
    coalesce: (args) => call("COALESCE", ...args),
    now: () => call("NOW"),
  },
  if: (cond, then, otherwise) => call("IF", cond, then, otherwise),
};

/** Function set for a config dialect (the config schema allows only "standard"). */
export function functionsFor(dialect: string): FunctionSet {
  if (dialect === "standard") return standard;
  throw internalError(`no function set for dialect '${dialect}'`, "config.dialect");
}
