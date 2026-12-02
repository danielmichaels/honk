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
// mentions: also show the body edges whose sentence does not say that the PR waits.
export type Toggles = { scope: Scope; mapping: Mapping; showHidden: boolean; showIdle: boolean; mentions: boolean };

export const defaultToggles: Toggles = { scope: "linked", mapping: "likely", showHidden: false, showIdle: false, mentions: false };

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
  waits?: boolean;
  quote?: string;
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

  // The mapping picks among the go.mod kinds. Body edges do not depend on it.
  const kinds = mappingKinds[t.mapping];
  let auto = g.edges.filter((e) => kinds.includes(e.kind) || (e.kind === "body" && (e.waits || t.mentions)));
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

  // A go.mod PR edge that shows stands for the repo edge of the same dependency.
  const prShown = prEdges.filter((e) => onCanvas(e.from) && onCanvas(e.to) && visible(e));
  const covered = new Set(prShown.filter((e) => !hiddenAuto(e) && e.kind !== "body").map((e) => pair(repoOf(e.from), e.to)));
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
    ...(e.kind === "body" ? { waits: !!e.waits, quote: e.quote } : {}),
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
// The space between two ports of a box. It keeps their arrowheads apart.
const PORT_GAP = 20;
const EMPTY = { w: 220, h: HEADER + 2 * PAD };

// boxWidth gives the least width of a repo box that fits its name. It
// guesses 8px for each letter of the bold 13px name, and adds the padding.
export function boxWidth(name: string): number {
  return Math.max(EMPTY.w, Math.ceil(name.length * 8 + 2 * 14));
}

// shownMembers gives the members of e whose PR shows without Show hidden.
// A member whose PR shows only for a hidden edge does not count, so Show
// hidden does not change the label, and so does not move nodes.
export function shownMembers(e: ViewEdge, extra: ReadonlySet<string>): Member[] {
  return (e.members ?? []).filter((m) => !extra.has(m.pr));
}

// noteOf gives the label of a box edge: the number of shown PRs it stands
// for, or "bumped" for one bumped PR.
export function noteOf(e: ViewEdge, extra: ReadonlySet<string> = new Set()): string {
  if (e.hidden || e.kind !== "repo") return "";
  const shown = shownMembers(e, extra);
  if (shown.length > 1) return `${shown.length} PRs`;
  return shown[0]?.bumped ? "bumped" : "";
}

export const NOTE = { h: 14, letter: 6, pad: 10 };
const noteWidth = (text: string) => text.length * NOTE.letter + NOTE.pad;

// The handles of the ports of an edge. The page draws an edge between them.
export const outPort = (id: string) => `out:${id}`;
export const inPort = (id: string) => `in:${id}`;

// routed gives the edges that ELK lays out. A hidden edge, an edge to a
// node that shows only for a hidden edge, and a box edge whose PRs all show
// only for one do not count, so Show hidden does not move nodes.
export function routed(v: View): ViewEdge[] {
  const extra = new Set(v.extra);
  return v.edges.filter(
    (e) => !e.hidden && !extra.has(e.from) && !extra.has(e.to) && (!e.members || shownMembers(e, extra).length > 0),
  );
}

// ports gives a node one port for each edge that it ends: edges leave on the
// left and arrive on the right. ELK sets the order of the ports on each
// side, so the edges do not cross at the node.
function ports(id: string, edges: ViewEdge[]): Pick<ElkNode, "ports"> {
  const port = (pid: string, side: string) => ({ id: `${id}:${pid}`, width: 1, height: 1, layoutOptions: { "elk.port.side": side } });
  return {
    ports: [
      ...edges.filter((e) => e.from === id).map((e) => port(outPort(e.id), "WEST")),
      ...edges.filter((e) => e.to === id).map((e) => port(inPort(e.id), "EAST")),
    ],
  };
}

// elkGraph gives ELK's input for v. Only the routed edges count.
// A PR sits left of the PRs it depends on. ELK routes edges between nested
// boxes badly when they run to the left, so ELK gets each edge turned round
// and lays it out to the right. To ELK the dependency is then the head of
// the edge, so HEAD_LAYER puts the label in the layer next to the dependency.
export function elkGraph(v: View): ElkNode {
  const extra = new Set(v.extra);
  const edges = routed(v);
  const sided = { "elk.portConstraints": "FIXED_SIDE" };
  return {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.layered.considerModelOrder.strategy": "PREFER_EDGES",
      "elk.spacing.nodeNode": `${GAP}`,
      "elk.layered.spacing.nodeNodeBetweenLayers": `${3 * GAP}`,
      "elk.spacing.edgeNode": `${GAP}`,
      "elk.spacing.edgeEdge": `${GAP / 2}`,
      "elk.spacing.edgeLabel": "4",
      "elk.layered.edgeLabels.centerLabelPlacementStrategy": "HEAD_LAYER",
    },
    children: v.repos.filter((r) => !extra.has(r.id)).map((r) => {
      const cards = v.prs.filter((p) => p.repo === r.id && !extra.has(p.id));
      const w = boxWidth(r.name);
      const box = ports(r.id, edges);
      return {
        id: r.id,
        ...box,
        layoutOptions: {
          // A box without ports of its own lets ELK put the ports of its cards' edges on any side.
          ...(box.ports!.length > 0 ? sided : {}),
          "elk.spacing.portPort": `${PORT_GAP}`,
          "elk.padding": `[top=${HEADER + PAD},left=${PAD},bottom=${PAD},right=${PAD}]`,
          "elk.nodeSize.constraints": "[PORTS, MINIMUM_SIZE]",
          "elk.nodeSize.minimum": `(${w}, ${EMPTY.h})`,
        },
        ...(cards.length === 0 ? { width: w, height: EMPTY.h } : {}),
        children: cards.map((p) => ({ id: p.id, width: CARD.w, height: CARD.h, layoutOptions: sided, ...ports(p.id, edges) })),
      };
    }),
    edges: edges.map((e) => {
      const note = noteOf(e, extra);
      return {
        id: e.id,
        sources: [`${e.to}:${inPort(e.id)}`],
        targets: [`${e.from}:${outPort(e.id)}`],
        ...(note ? { labels: [{ id: `${e.id}:note`, text: note, width: noteWidth(note), height: NOTE.h }] } : {}),
      };
    }),
  };
}

export type XY = { x: number; y: number };
export type Rect = XY & { w: number; h: number };
// A route is the path that ELK gives an edge, on the canvas.
export type Route = { points: XY[]; label?: Rect };

// routesOf gives the routes of ELK's result, from the dependency to the
// dependent. ELK gives the points of an edge relative to the node that holds
// it, so routesOf adds that node's place.
export function routesOf(laid: ElkNode): Record<string, Route> {
  const abs = new Map<string, XY>([[laid.id, { x: 0, y: 0 }]]);
  const walk = (n: ElkNode, at: XY) => {
    for (const c of n.children ?? []) {
      const xy = { x: at.x + (c.x ?? 0), y: at.y + (c.y ?? 0) };
      abs.set(c.id, xy);
      walk(c, xy);
    }
  };
  walk(laid, { x: 0, y: 0 });
  const routes: Record<string, Route> = {};
  const all = (n: ElkNode): ElkNode[] => [n, ...(n.children ?? []).flatMap(all)];
  for (const n of all(laid)) {
    for (const e of n.edges ?? []) {
      const s = e.sections?.[0];
      if (!s) continue;
      const o = abs.get(e.container ?? n.id) ?? { x: 0, y: 0 };
      const move = (p: XY) => ({ x: p.x + o.x, y: p.y + o.y });
      const l = e.labels?.[0];
      routes[e.id] = {
        points: [s.startPoint, ...(s.bendPoints ?? []), s.endPoint].map(move).reverse(),
        ...(l ? { label: { ...move({ x: l.x ?? 0, y: l.y ?? 0 }), w: l.width ?? 0, h: l.height ?? 0 } } : {}),
      };
    }
  }
  return routes;
}

// fitRoute moves the ends of a route to the handles at from and to, and
// moves the bend next to each end with it, so the route stays orthogonal.
// It gives undefined when an end is far from its handle, as when the user
// has moved a node away from its laid place.
export function fitRoute(points: XY[], from: XY, to: XY, slack = 4): XY[] | undefined {
  const a = points[0];
  const b = points[points.length - 1];
  const far = (p: XY, q: XY) => Math.abs(p.x - q.x) > slack || Math.abs(p.y - q.y) > slack;
  if (points.length < 2 || far(a, from) || far(b, to)) return undefined;
  const out = points.map((p) => ({ ...p }));
  const last = out.length - 1;
  const level = (p: XY, q: XY) => Math.abs(p.y - q.y) < 0.5;
  if (out.length > 2) {
    if (level(out[1], a)) out[1].y = from.y;
    if (level(out[last - 1], b)) out[last - 1].y = to.y;
  }
  out[0] = { ...from };
  out[last] = { ...to };
  return out;
}

// roundPath gives an SVG path through points, with the corners rounded.
export function roundPath(points: XY[], radius = 8): string {
  let d = `M ${points[0].x} ${points[0].y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [p, q, r] = [points[i - 1], points[i], points[i + 1]];
    const k = Math.min(radius, Math.hypot(q.x - p.x, q.y - p.y) / 2, Math.hypot(r.x - q.x, r.y - q.y) / 2);
    const toward = (s: XY, len: number) => {
      const n = Math.hypot(s.x - q.x, s.y - q.y) || 1;
      return { x: q.x + ((s.x - q.x) * len) / n, y: q.y + ((s.y - q.y) * len) / n };
    };
    const a = toward(p, k);
    const b = toward(r, k);
    d += ` L ${a.x} ${a.y} Q ${q.x} ${q.y} ${b.x} ${b.y}`;
  }
  const z = points[points.length - 1];
  return `${d} L ${z.x} ${z.y}`;
}

// A placed node. A PR's x and y are relative to its repo box.
// Ports holds the y of each port handle, relative to its node.
export type Laid = { id: string; parent?: string; x: number; y: number; w: number; h: number; ports?: Record<string, number> };

function portsOf(n: ElkNode | undefined): Record<string, number> | undefined {
  if (!n?.ports?.length) return undefined;
  return Object.fromEntries(n.ports.map((p) => [p.id.slice(n.id.length + 1), (p.y ?? 0) + (p.height ?? 0) / 2]));
}

// placeNodes joins ELK's result and the saved places. A saved place wins when
// its parent is still the node's parent. A card stays below its box's header,
// so it does not cover the header's handles. A card that neither has a place
// goes below the other cards of its box, and such a box goes below the other
// boxes, so it does not move them. Each repo box then fits its name, its
// ports and its cards.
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
      if (xy) cards.set(id, { id, parent: r.id, x: Math.max(PAD, xy.x), y: Math.max(HEADER, xy.y), w: CARD.w, h: CARD.h, ports: portsOf(elk.get(id)) });
    }
    let y = Math.max(HEADER + PAD, ...[...cards.values()].map((c) => c.y + c.h + GAP));
    for (const id of ids.filter((id) => !cards.has(id))) {
      cards.set(id, { id, parent: r.id, x: PAD, y, w: CARD.w, h: CARD.h, ports: portsOf(elk.get(id)) });
      y += CARD.h + GAP;
    }
    const list = ids.map((id) => cards.get(id)!);
    const box = elk.get(r.id);
    const w = Math.max(boxWidth(r.name), box?.width ?? 0, ...list.map((c) => c.x + c.w + PAD));
    const h = Math.max(EMPTY.h, box?.height ?? 0, ...list.map((c) => c.y + c.h + PAD));
    const xy = at(r.id, "");
    (xy ? placed : late).push([{ id: r.id, ...(xy ?? { x: 0, y: 0 }), w, h, ports: portsOf(box) }, ...list]);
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
