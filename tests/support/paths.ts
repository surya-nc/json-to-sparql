/**
 * Resolve a CompileError path (`a.b[2].c`; `config.…` points into the config) in the input.
 * A missing last key counts as resolved: "missing required key" errors point at it.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function pathResolves(path: string, input: any, config: any): boolean {
  const segments: (string | number)[] =
    path === "" ? [] : path.split(/\.|(?=\[)/).map((s) => (s.startsWith("[") ? Number(s.slice(1, -1)) : s));
  let value = input;
  if (segments[0] === "config") {
    value = config;
    segments.shift();
  }
  for (const [i, seg] of segments.entries()) {
    if (value === null || typeof value !== "object") return false;
    if (!Object.hasOwn(value, seg)) return i === segments.length - 1;
    value = value[seg];
  }
  return true;
}
