// Pure logic of the graph page: the toggles' filter and the layout input.
// It imports only types, so `node --test` runs it without a build.

import type { ElkNode } from "elkjs/lib/elk-api";
import type { AutoEdge, EdgeKind, Graph, Place, PRNode, RepoNode } from "./types.ts";

// linked: the PRs at either end of a PR edge, and your PRs that bump a dependency.
// mine: your PRs. reach: your PRs and the PRs that edges join to them. all: every PR honk lists.
export type Scope = "linked" | "mine" | "reach" | "all";
// repo: repo edges only. exact: exact edges, else the repo edge. likely: exact and likely edges, else the repo edge.
export type Mapping = "repo" | "exact" | "likely";

// showIdle: also show the PRs that the menu hides as idle.
export type Toggles = { scope: Scope; mapping: Mapping; showHidden: boolean; showIdle: boolean };

export const defaultToggles: Toggles = { scope: "linked", mapping: "likely", showHidden: false, showIdle: false };

// Member is one PR that a repo edge reaches. A repo edge runs from box to box
// and stands for the repo edges of its members.
export type Member = { pr: string; module: string; version: string; bumped: boolean };

export type ViewEdge = {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind | "manual";
  hidden: boolean;
  module?: string;
  version?: string;
  bumped?: boolean;
  members?: Member[];
};

export type View = {
  repos: RepoNode[];
  prs: PRNode[];
  edges: ViewEdge[];
  // The IDs of the PRs and boxes that show only for a hidden edge. ELK does
  // not lay them out, so Show hidden does not move the rest.
  extra: string[];
};

export function edgeID(kind: string, from: string, to: string): string {
  return `${kind}:${from}->${to}`;
}

// autoEdges gives the auto edges that e stands for, as hide_edge names them.
// A repo edge stands for one repo edge per member.
export function autoEdges(e: ViewEdge): { from: string; to: string; kind: EdgeKind }[] {
  if (e.kind === "manual") return [];
  if (e.members) return e.members.map((m) => ({ from: e.from, to: m.pr, kind: e.kind as EdgeKind }));
  return [{ from: e.from, to: e.to, kind: e.kind }];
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
  const hiddenAuto = (e: { kind: EdgeKind; from: string; to: string }) => isHidden(e.kind, e.from, e.to);
  const prEdges = auto.filter((e) => e.kind !== "repo" && prs.has(e.from) && prs.has(e.to));
  const prLinks = [...prEdges.filter((e) => !hiddenAuto(e)), ...manual.filter((m) => prs.has(m.from))];
  const bumps = (e: AutoEdge) => e.bumped && prs.get(e.to)?.scope === "mine";

  // First the PRs and boxes, then the edges between them, so the result
  // does not depend on the order of the edges.
  const shown = new Set<string>();
  const extra = new Set<string>();
  if (t.scope === "all") {
    all.forEach((p) => shown.add(p.id));
  } else if (t.scope === "linked") {
    prLinks.forEach((e) => shown.add(e.from).add(e.to));
    auto.filter((e) => bumps(e) && !hiddenAuto(e)).forEach((e) => shown.add(e.to));
    if (t.showHidden) {
      const ends = [...prEdges.filter(hiddenAuto).flatMap((e) => [e.from, e.to]), ...auto.filter((e) => bumps(e) && hiddenAuto(e)).map((e) => e.to)];
      ends.filter((id) => !shown.has(id)).forEach((id) => extra.add(id));
    }
  } else {
    all.filter((p) => p.scope === "mine").forEach((p) => shown.add(p.id));
    if (t.scope === "reach") {
      const links = new Map<string, string[]>();
      const link = (a: string, b: string) => links.set(a, [...(links.get(a) ?? []), b]);
      for (const e of prLinks) {
        link(e.from, e.to);
        link(e.to, e.from);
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
  const onCanvas = (id: string) => shown.has(id) || extra.has(id);
  const repoOf = (id: string) => prs.get(id)!.repo;
  const visible = (e: AutoEdge) => !hiddenAuto(e) || t.showHidden;

  // A PR edge that shows stands for the repo edge of the same dependency.
  const prShown = prEdges.filter((e) => onCanvas(e.from) && onCanvas(e.to) && visible(e));
  const covered = new Set(prShown.filter((e) => !hiddenAuto(e)).map((e) => pair(repoOf(e.from), e.to)));
  const repoEdges = auto.filter((e) => e.kind === "repo" && onCanvas(e.to) && !covered.has(pair(e.from, e.to)) && visible(e));

  // A box shows for its PRs, and for the repo edges that bring it in. With
  // scope linked repo edges are context: only a bumped one brings its box in,
  // and any other shows only between boxes that show.
  const opens = (e: AutoEdge) => t.scope !== "linked" || !!e.bumped;
  const boxes = new Set([...shown].map(repoOf));
  repoEdges.filter((e) => opens(e) && !hiddenAuto(e) && shown.has(e.to)).forEach((e) => boxes.add(e.from));
  const extraBoxes = new Set(
    [...[...extra].map(repoOf), ...repoEdges.filter(opens).map((e) => e.from)].filter((r) => !boxes.has(r)),
  );
  const onBoard = (r: string) => boxes.has(r) || extraBoxes.has(r);

  const edges: ViewEdge[] = prShown.map((e) => ({
    id: edgeID(e.kind, e.from, e.to),
    from: e.from,
    to: e.to,
    kind: e.kind,
    hidden: hiddenAuto(e),
    module: e.module,
    version: e.version,
  }));

  // Repo edges run from box to box.
  const bundles = new Map<string, ViewEdge>();
  for (const e of repoEdges.filter((e) => onBoard(e.from))) {
    const h = hiddenAuto(e);
    const to = repoOf(e.to);
    const id = edgeID("repo", e.from, to) + (h ? ":hidden" : "");
    let b = bundles.get(id);
    if (!b) {
      b = { id, from: e.from, to, kind: "repo", hidden: h, bumped: false, members: [] };
      bundles.set(id, b);
      edges.push(b);
    }
    b.members!.push({ pr: e.to, module: e.module, version: e.version, bumped: !!e.bumped });
    b.bumped ||= !!e.bumped;
  }

  for (const m of manual) {
    const ok = prs.has(m.from) ? onCanvas(m.from) && onCanvas(m.to) : onBoard(m.from) && onBoard(m.to);
    if (ok) edges.push({ id: edgeID("manual", m.from, m.to), from: m.from, to: m.to, kind: "manual", hidden: false });
  }

  return {
    repos: g.repos.filter((r) => onBoard(r.id)),
    prs: g.prs.filter((p) => onCanvas(p.id)),
    edges,
    extra: [...extra, ...extraBoxes],
  };
}

export const CARD = { w: 260, h: 76 };
export const HEADER = 34;
export const PAD = 12;
const GAP = 16;
const EMPTY = { w: 220, h: HEADER + 2 * PAD };

// ports gives a node one port on each side where the page draws its handles:
// edges leave on the left and arrive on the right. A card's ports sit at its
// middle. ELK sets a box's size, so its ports keep only their side.
function ports(id: string, card: boolean): Pick<ElkNode, "ports" | "layoutOptions"> {
  const y = card ? CARD.h / 2 : HEADER / 2;
  return {
    layoutOptions: { "elk.portConstraints": card ? "FIXED_POS" : "FIXED_SIDE" },
    ports: [
      { id: `${id}:out`, x: 0, y, width: 1, height: 1, layoutOptions: { "elk.port.side": "WEST" } },
      { id: `${id}:in`, x: CARD.w, y, width: 1, height: 1, layoutOptions: { "elk.port.side": "EAST" } },
    ],
  };
}

// elkGraph gives ELK's input for v. Hidden edges and the nodes that show only
// for them do not count, so Show hidden does not move nodes.
// Edges run from right to left, so a PR sits left of the PRs it depends on.
export function elkGraph(v: View): ElkNode {
  const extra = new Set(v.extra);
  return {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "LEFT",
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.layered.considerModelOrder.strategy": "PREFER_EDGES",
      "elk.spacing.nodeNode": `${GAP}`,
      "elk.layered.spacing.nodeNodeBetweenLayers": `${3 * GAP}`,
      "elk.spacing.edgeNode": `${GAP}`,
    },
    children: v.repos.filter((r) => !extra.has(r.id)).map((r) => {
      const cards = v.prs.filter((p) => p.repo === r.id && !extra.has(p.id));
      const box = ports(r.id, false);
      return {
        id: r.id,
        ...box,
        layoutOptions: { ...box.layoutOptions, "elk.padding": `[top=${HEADER + PAD},left=${PAD},bottom=${PAD},right=${PAD}]` },
        ...(cards.length === 0 ? { width: EMPTY.w, height: EMPTY.h } : {}),
        children: cards.map((p) => ({ id: p.id, width: CARD.w, height: CARD.h, ...ports(p.id, true) })),
      };
    }),
    edges: v.edges
      .filter((e) => !e.hidden && !extra.has(e.from) && !extra.has(e.to))
      .map((e) => ({ id: e.id, sources: [`${e.from}:out`], targets: [`${e.to}:in`] })),
  };
}

// A placed node. A PR's x and y are relative to its repo box.
export type Laid = { id: string; parent?: string; x: number; y: number; w: number; h: number };

// placeNodes joins ELK's result and the saved places. A saved place wins when
// its parent is still the node's parent. A card stays below its box's header,
// so it does not cover the header's handles. A card that neither has a place
// goes below the other cards of its box, and such a box goes below the other
// boxes, so it does not move them. Each repo box then fits its cards.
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
    return n && { x: n.x ?? 0, y: n.y ?? 0 };
  };

  const placed: Laid[][] = [];
  const late: Laid[][] = [];
  for (const r of v.repos) {
    const ids = v.prs.filter((p) => p.repo === r.id).map((p) => p.id);
    const cards = new Map<string, Laid>();
    for (const id of ids) {
      const xy = at(id, r.id);
      if (xy) cards.set(id, { id, parent: r.id, x: Math.max(PAD, xy.x), y: Math.max(HEADER, xy.y), w: CARD.w, h: CARD.h });
    }
    let y = Math.max(HEADER + PAD, ...[...cards.values()].map((c) => c.y + c.h + GAP));
    for (const id of ids.filter((id) => !cards.has(id))) {
      cards.set(id, { id, parent: r.id, x: PAD, y, w: CARD.w, h: CARD.h });
      y += CARD.h + GAP;
    }
    const list = ids.map((id) => cards.get(id)!);
    const w = Math.max(EMPTY.w, ...list.map((c) => c.x + c.w + PAD));
    const h = Math.max(EMPTY.h, ...list.map((c) => c.y + c.h + PAD));
    const xy = at(r.id, "");
    (xy ? placed : late).push([{ id: r.id, ...(xy ?? { x: 0, y: 0 }), w, h }, ...list]);
  }

  const tops = placed.map((b) => b[0]);
  let x = Math.min(0, ...tops.map((b) => b.x));
  const y = Math.max(0, ...tops.map((b) => b.y + b.h + 3 * GAP));
  for (const [box] of late) {
    Object.assign(box, { x, y });
    x += box.w + GAP;
  }
  const order = new Map(v.repos.map((r, i) => [r.id, i]));
  return [...placed, ...late].sort((a, b) => order.get(a[0].id)! - order.get(b[0].id)!).flat();
}
