/**
 * Optional groups (SPEC §3 optional rule).
 *
 * Within one group context (a plan body, or an exclude block), every optional
 * edge introduces an OPTIONAL group rooted at its `to` node. A node reached by
 * non-optional edges joins a group when *all* its incoming edges come from
 * nodes of that group; otherwise it stays where it is and the edge inside the
 * OPTIONAL refers to it.
 *
 * Shared by check.ts (C11) and normalize.ts so both see the same grouping.
 */
import type { Edge } from "../types.js";

export interface OptionalGroup {
  /** Index of the introducing optional edge in the context's `edges`. */
  edge: number;
  /** The optional node. */
  root: string;
  /** Enclosing optional group, or null for the context's own group. */
  parent: number | null;
}

export interface Grouping {
  /** One per optional edge, in IR order. */
  groups: OptionalGroup[];
  /** Group of each local node (absent or null = the context's own group). */
  home: Map<string, number | null>;
}

export interface GroupingViolation {
  /** Index of the offending edge in the context's `edges`. */
  edge: number;
  message: string;
}

/**
 * @param local node vars that belong to this context (plan nodes, or an exclude block's own nodes)
 * @param edges the context's edges
 */
export function groupOptional(
  local: readonly string[],
  edges: readonly Edge[],
): { grouping: Grouping; violation?: GroupingViolation } {
  const localSet = new Set(local);
  const incoming = new Map<string, number[]>();
  edges.forEach((e, i) => {
    if (e.to === undefined) return;
    const list = incoming.get(e.to) ?? [];
    list.push(i);
    incoming.set(e.to, list);
  });

  const home = new Map<string, number | null>();
  const groups: OptionalGroup[] = [];
  const fail = (edge: number, message: string) => ({ grouping: { groups, home }, violation: { edge, message } });

  // Roots.
  for (const [i, e] of edges.entries()) {
    if (e.optional !== true) continue;
    if (e.to === undefined) return fail(i, "an optional edge needs 'to'; add a target node");
    if (!localSet.has(e.to)) {
      return fail(i, `optional edge points to '${e.to}', which is not a node of this block; an optional node must be block-local`);
    }
    if ((incoming.get(e.to) ?? []).length > 1) {
      return fail(
        i,
        `optional node '${e.to}' has other incoming edges; it may only be reached through its optional edge (remove the other edges or make this edge required)`,
      );
    }
    home.set(e.to, groups.length);
    groups.push({ edge: i, root: e.to, parent: null });
  }

  // Closure: a node joins a group when all its incoming edges are non-optional and come from that group.
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of local) {
      if (home.get(node) != null) continue;
      const inc = incoming.get(node) ?? [];
      if (inc.length === 0) continue;
      const homes = new Set(
        inc.map((i) => {
          const e = edges[i]!;
          return e.optional === true ? null : (home.get(e.from) ?? null);
        }),
      );
      const [only] = homes;
      if (homes.size === 1 && only !== null && only !== undefined) {
        home.set(node, only);
        changed = true;
      }
    }
  }

  // Parents, and no cycles between groups.
  for (const g of groups) g.parent = home.get(edges[g.edge]!.from) ?? null;
  for (const [gi, g] of groups.entries()) {
    const seen = new Set<number>([gi]);
    for (let p = g.parent; p !== null; p = groups[p]!.parent) {
      if (seen.has(p)) {
        return fail(g.edge, `optional edge to '${g.root}' starts inside its own optional group (a cycle); break the cycle or make the edge required`);
      }
      seen.add(p);
    }
  }

  return { grouping: { groups, home } };
}
