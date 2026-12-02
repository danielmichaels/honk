// Pure logic of the graph page: the toggles' filter and the layout input.
// It imports only types, so `node --test` runs it without a build.

import type { ElkNode } from "elkjs/lib/elk-api";
import type { EdgeKind, Graph, Place, PRNode, RepoNode } from "./types.ts";

// mine: your PRs. reach: your PRs and the PRs that edges join to them. all: every PR honk lists.
export type Scope = "mine" | "reach" | "all";
// repo: repo edges only. exact: exact edges, else the repo edge. likely: exact and likely edges, else the repo edge.
export type Mapping = "repo" | "exact" | "likely";

// showIdle: also show the PRs that the menu hides as idle.
export type Toggles = { scope: Scope; mapping: Mapping; showHidden: boolean; showIdle: boolean };

export const defaultToggles: Toggles = { scope: "reach", mapping: "likely", showHidden: false, showIdle: false };

export type ViewEdge = {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind | "manual";
  hidden: boolean;
  module?: string;
  version?: string;
};

export type View = {
  repos: RepoNode[];
  prs: PRNode[];
  edges: ViewEdge[];
};

export function edgeID(kind: string, from: string, to: string): string {
  return `${kind}:${from}->${to}`;
}

const pair = (from: string, to: string) => `${from}->${to}`;

const mappingKinds: Record<Mapping, EdgeKind[]> = {
  repo: ["repo"],
  exact: ["repo", "exact"],
  likely: ["repo", "exact", "likely"],
};

// filterGraph gives the part of g that the toggles show.
// An idle PR that does not show takes its edges with it.
export function filterGraph(g: Graph, t: Toggles): View {
  const all = t.showIdle ? g.prs : g.prs.filter((p) => !p.idle);
  const prs = new Map(all.map((p) => [p.id, p]));
  const repos = new Set(g.repos.map((r) => r.id));
  const hidden = new Set(g.edits.hidden.map((h) => edgeID(h.kind, h.from, h.to)));

  const kinds = mappingKinds[t.mapping];
  let auto = g.edges.filter((e) => kinds.includes(e.kind));
  // The server sends an exact and a likely edge when both apply. Show one.
  const exact = new Set(auto.filter((e) => e.kind === "exact").map((e) => pair(e.from, e.to)));
  auto = auto.filter((e) => !(e.kind === "likely" && exact.has(pair(e.from, e.to))));
  const isHidden = (kind: string, from: string, to: string) => hidden.has(edgeID(kind, from, to));

  const manual = g.edits.manual.filter(
    (m) => (prs.has(m.from) && prs.has(m.to)) || (repos.has(m.from) && repos.has(m.to)),
  );

  const shown = new Set<string>();
  if (t.scope === "all") {
    all.forEach((p) => shown.add(p.id));
  } else {
    all.filter((p) => p.scope === "mine").forEach((p) => shown.add(p.id));
    if (t.scope === "reach") {
      const links = new Map<string, string[]>();
      const link = (a: string, b: string) => links.set(a, [...(links.get(a) ?? []), b]);
      for (const e of [...auto.filter((e) => e.kind !== "repo" && !isHidden(e.kind, e.from, e.to)), ...manual]) {
        if (prs.has(e.from) && prs.has(e.to)) {
          link(e.from, e.to);
          link(e.to, e.from);
        }
      }
      const todo = [...shown];
      for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
        for (const next of links.get(id) ?? []) {
          if (!shown.has(next)) {
            shown.add(next);
            todo.push(next);
          }
        }
      }
    }
  }

  const edges: ViewEdge[] = [];
  const keep = (e: { from: string; to: string; kind: EdgeKind }, extra: Partial<ViewEdge>) => {
    const h = isHidden(e.kind, e.from, e.to);
    if (!h || t.showHidden) {
      edges.push({ id: edgeID(e.kind, e.from, e.to), from: e.from, to: e.to, kind: e.kind, hidden: h, ...extra });
    }
  };

  // A PR edge that shows stands for the repo edge of the same dependency.
  const covered = new Set<string>();
  for (const e of auto) {
    if (e.kind !== "repo" && shown.has(e.from) && shown.has(e.to)) {
      keep(e, { module: e.module, version: e.version });
      if (!isHidden(e.kind, e.from, e.to)) covered.add(pair(prs.get(e.from)!.repo, e.to));
    }
  }
  const shownRepos = new Set([...shown].map((id) => prs.get(id)!.repo));
  for (const e of auto) {
    if (e.kind === "repo" && shown.has(e.to) && !covered.has(pair(e.from, e.to))) {
      const before = edges.length;
      keep(e, { module: e.module, version: e.version });
      if (edges.length > before) shownRepos.add(e.from);
    }
  }
  for (const m of manual) {
    const ok = prs.has(m.from) ? shown.has(m.from) && shown.has(m.to) : shownRepos.has(m.from) && shownRepos.has(m.to);
    if (ok) edges.push({ id: edgeID("manual", m.from, m.to), from: m.from, to: m.to, kind: "manual", hidden: false });
  }

  return {
    repos: g.repos.filter((r) => shownRepos.has(r.id)),
    prs: g.prs.filter((p) => shown.has(p.id)),
    edges,
  };
}

export const CARD = { w: 260, h: 76 };
export const HEADER = 34;
export const PAD = 12;
const EMPTY = { w: 220, h: HEADER + 2 * PAD };

// elkGraph gives ELK's input for v. Hidden edges do not count, so Show hidden does not move nodes.
// Edges run from right to left, so a PR sits left of the PRs it depends on.
export function elkGraph(v: View): ElkNode {
  return {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "LEFT",
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.spacing.nodeNode": "24",
      "elk.layered.spacing.nodeNodeBetweenLayers": "64",
      "elk.spacing.edgeNode": "24",
    },
    children: v.repos.map((r) => {
      const cards = v.prs.filter((p) => p.repo === r.id);
      return {
        id: r.id,
        layoutOptions: { "elk.padding": `[top=${HEADER + PAD},left=${PAD},bottom=${PAD},right=${PAD}]` },
        ...(cards.length === 0 ? { width: EMPTY.w, height: EMPTY.h } : {}),
        children: cards.map((p) => ({ id: p.id, width: CARD.w, height: CARD.h })),
      };
    }),
    edges: v.edges.filter((e) => !e.hidden).map((e) => ({ id: e.id, sources: [e.from], targets: [e.to] })),
  };
}

// A placed node. A PR's x and y are relative to its repo box.
export type Laid = { id: string; parent?: string; x: number; y: number; w: number; h: number };

// placeNodes joins ELK's result and the saved places. A saved place wins when
// its parent is still the node's parent. A card stays below its box's header,
// so it does not cover the header's handles. Each repo box then fits its cards.
// Each repo comes before its cards, as React Flow needs.
export function placeNodes(v: View, laid: ElkNode, places: Record<string, Place>): Laid[] {
  const elk = new Map<string, ElkNode>();
  for (const r of laid.children ?? []) {
    elk.set(r.id, r);
    for (const c of r.children ?? []) elk.set(c.id, c);
  }
  const at = (id: string, parent: string) => {
    const p = places[id];
    if (p && p.parent === parent) return { x: p.x, y: p.y };
    const n = elk.get(id);
    return { x: n?.x ?? 0, y: n?.y ?? 0 };
  };

  const out: Laid[] = [];
  for (const r of v.repos) {
    const cards = v.prs
      .filter((p) => p.repo === r.id)
      .map((p) => {
        const { x, y } = at(p.id, r.id);
        return { id: p.id, parent: r.id, x: Math.max(PAD, x), y: Math.max(HEADER, y), w: CARD.w, h: CARD.h };
      });
    const w = Math.max(EMPTY.w, ...cards.map((c) => c.x + c.w + PAD));
    const h = Math.max(EMPTY.h, ...cards.map((c) => c.y + c.h + PAD));
    out.push({ id: r.id, ...at(r.id, ""), w, h }, ...cards);
  }
  return out;
}
