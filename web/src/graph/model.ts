// Pure logic of the graph page: the toggles' filter and the layout input.
// It imports only types, so `node --test` runs it without a build.

import type { ElkNode } from "elkjs/lib/elk-api";
import type { AutoEdge, EdgeKind, Graph, GraphEdit, Place, PRNode, RepoNode } from "./types.ts";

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
  // A stack edge joins two cards that are next to each other in a fanned stack.
  kind: EdgeKind | "manual" | "stack";
  hidden: boolean;
  module?: string;
  version?: string;
  bumped?: boolean;
  members?: Member[];
  waits?: boolean;
  quote?: string;
  // An edge to a folded stack ends on the stack, and stands for the PR edges
  // in under. Its note names the PRs of the stack that those edges join.
  under?: ViewEdge[];
  note?: string;
};

// StackView is one stack on the canvas. Members holds the PRs that show, in
// the order of the column: the bottom PR, which merges first, comes first. A
// PR that shows only for a hidden edge comes after the others. A folded stack
// shows only its first member. Inner holds the hidden edges between members
// of a folded stack, which show only with Show hidden, so the pile can unhide them.
export type StackView = {
  id: string;
  repo: string;
  number: number;
  size: number;
  members: string[];
  folded: boolean;
  head: string; // the text of the header, such as "1 of 4"
  inner?: ViewEdge;
};

export type View = {
  repos: RepoNode[];
  prs: PRNode[];
  edges: ViewEdge[];
  stacks: StackView[];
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
  if (e.under) return e.under.flatMap(autoEdges);
  if (e.kind === "manual" || e.kind === "stack") return [];
  if (e.members) return e.members.map((m) => ({ from: e.from, to: m.pr, kind: e.kind as EdgeKind }));
  return [{ from: e.from, to: e.to, kind: e.kind }];
}

const pair = (from: string, to: string) => `${from}->${to}`;

const mappingKinds: Record<Mapping, EdgeKind[]> = {
  repo: ["repo"],
  exact: ["repo", "exact"],
  likely: ["repo", "exact", "likely"],
};

// removeEdits gives the edits that take e off the canvas: a manual edge is
// deleted, and an auto edge is hidden. A folded edge does so for each PR edge under it.
export function removeEdits(e: ViewEdge): GraphEdit[] {
  return (e.under ?? [e]).flatMap((x): GraphEdit[] =>
    x.kind === "manual" ? [{ op: "delete_edge", from: x.from, to: x.to }] : autoEdges(x).map((a) => ({ op: "hide_edge", ...a })),
  );
}

export function unhideEdits(e: ViewEdge): GraphEdit[] {
  return autoEdges(e).map((a) => ({ op: "unhide_edge", ...a }));
}

// filterGraph gives the part of g that the toggles show. Fanned holds the
// IDs of the stacks that show as a column. Any other stack shows as a pile.
// An idle PR that does not show takes its edges with it.
// A stack shows the members that the scope and Show idle keep. The toggles
// do not bring in the other members, and the header still counts them.
export function filterGraph(g: Graph, t: Toggles, fanned: ReadonlySet<string> = new Set()): View {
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

  return foldStacks(
    {
      repos: g.repos.filter((r) => onBoard(r.id)),
      prs: g.prs.filter((p) => onCanvas(p.id)),
      edges,
      stacks: [],
      extra: [...extra, ...extraBoxes],
    },
    g,
    fanned,
  );
}

// foldStacks puts the PRs of v into their stacks. An edge to a member of a
// folded stack then ends on the stack. The edges of one kind between the
// same two ends become one edge, and an edge inside a folded stack goes.
// A fanned stack gets a stack edge between each two of its members.
function foldStacks(v: View, g: Graph, fanned: ReadonlySet<string>): View {
  const extra = new Set(v.extra);
  const info = new Map(g.stacks.map((s) => [s.id, s]));
  const byStack = new Map<string, PRNode[]>();
  for (const p of v.prs) if (p.stack) byStack.set(p.stack.id, [...(byStack.get(p.stack.id) ?? []), p]);

  const stacks = [...byStack].map(([id, ps]): StackView => {
    const pos = (p: PRNode) => p.stack!.position;
    const order = [...ps].sort((a, b) => Number(extra.has(a.id)) - Number(extra.has(b.id)) || pos(a) - pos(b));
    const size = info.get(id)?.size ?? ps[0].stack!.size;
    const folded = !fanned.has(id);
    const shown = order.length === size ? `${size} PRs` : `${order.length} of ${size} PRs`;
    return {
      id,
      repo: ps[0].repo,
      number: info.get(id)?.number ?? 0,
      size,
      members: order.map((p) => p.id),
      folded,
      head: folded ? `${pos(order[0])} of ${size}` : shown,
    };
  });
  stacks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const pile = new Map<string, string>();
  for (const s of stacks.filter((s) => s.folded)) for (const m of s.members) pile.set(m, s.id);
  const num = new Map(v.prs.map((p) => [p.id, `#${p.number}`]));
  const edges: ViewEdge[] = [];
  const merged = new Map<string, ViewEdge>();
  for (const e of v.edges) {
    const from = pile.get(e.from) ?? e.from;
    const to = pile.get(e.to) ?? e.to;
    if (from === e.from && to === e.to) {
      edges.push(e);
      continue;
    }
    if (from === to) {
      if (e.hidden) {
        const s = stacks.find((s) => s.id === from)!;
        s.inner ??= { id: edgeID("inner", from, to), from, to, kind: e.kind, hidden: true, under: [] };
        s.inner.under!.push(e);
      }
      continue;
    }
    const id = edgeID(e.kind, from, to) + (e.hidden ? ":hidden" : "");
    let f = merged.get(id);
    if (!f) {
      f = { ...e, id, from, to, under: [] };
      merged.set(id, f);
      edges.push(f);
    }
    f.under!.push(e);
    if (e.waits && !f.waits) [f.waits, f.quote] = [true, e.quote];
  }
  for (const f of merged.values()) {
    const names = f.under!.map((u) => {
      const a = pile.has(u.from) ? num.get(u.from) : undefined;
      const b = pile.has(u.to) ? num.get(u.to) : undefined;
      return a && b ? `${a} → ${b}` : (a ?? b)!;
    });
    f.note = [...new Set(names)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).join(", ");
  }

  for (const s of stacks) {
    if (s.inner) s.inner.note = s.inner.under!.map((u) => `${num.get(u.from)} → ${num.get(u.to)}`).join(", ");
  }

  for (const s of stacks.filter((s) => !s.folded)) {
    const col = s.members.filter((m) => !extra.has(m));
    for (let i = 0; i + 1 < col.length; i++) {
      edges.push({ id: edgeID("stack", col[i], col[i + 1]), from: col[i], to: col[i + 1], kind: "stack", hidden: false });
    }
  }

  const lost = stacks.filter((s) => s.members.every((m) => extra.has(m))).map((s) => s.id);
  return { ...v, edges, stacks, extra: [...v.extra, ...lost] };
}

export const CARD = { w: 260, h: 76 };
export const HEADER = 34;
export const PAD = 12;
const GAP = 16;
// The space between two ports of a box. It keeps their arrowheads apart.
const PORT_GAP = 20;
const EMPTY = { w: 220, h: HEADER + 2 * PAD };
// A stack has a header, and a small padding round its cards. A folded stack
// shows two more cards' edges behind its top card, LAYER apart.
export const STACK = { head: 26, pad: 8, gap: 24, layer: 4 };

// stackSize gives the size of a stack that shows n cards.
export function stackSize(n: number, folded: boolean): { w: number; h: number } {
  const { head, pad, gap, layer } = STACK;
  if (folded) return { w: CARD.w + 2 * pad + 2 * layer, h: head + CARD.h + 2 * layer + pad };
  const k = Math.max(1, n);
  return { w: CARD.w + 2 * pad, h: head + k * CARD.h + (k - 1) * gap + pad };
}

// cardTop gives the y of the i-th card in a stack.
const cardTop = (i: number) => STACK.head + i * (CARD.h + STACK.gap);

// fannedOf maps each member of a fanned stack to its stack.
function fannedOf(v: View): Map<string, StackView> {
  return new Map(v.stacks.filter((s) => !s.folded).flatMap((s) => s.members.map((m) => [m, s] as const)));
}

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
  if (e.hidden) return "";
  if (e.note) return e.note;
  if (e.kind !== "repo") return "";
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
// only for one do not count, so Show hidden does not move nodes. ELK does not
// see the cards of a fanned stack, so an edge inside one does not count either.
export function routed(v: View): ViewEdge[] {
  const extra = new Set(v.extra);
  const fanned = fannedOf(v);
  const inside = (e: ViewEdge) => fanned.has(e.from) && fanned.get(e.from) === fanned.get(e.to);
  return v.edges.filter(
    (e) =>
      !e.hidden &&
      e.kind !== "stack" &&
      !inside(e) &&
      !extra.has(e.from) &&
      !extra.has(e.to) &&
      (!e.members || shownMembers(e, extra).length > 0),
  );
}

// fannedPorts gives the ports of a fanned stack. ELK sees the stack as one
// node, so the ports of each card sit on the stack's sides, level with the
// card. The ID of a port starts with the ID of its card. The column holds
// every member, also one that shows only for a hidden edge, so ELK and
// placeNodes give the stack the same size. Show hidden can then move other nodes.
function fannedPorts(s: StackView, edges: ViewEdge[]): Pick<ElkNode, "ports" | "layoutOptions"> {
  const col = s.members;
  const { w } = stackSize(col.length, false);
  const ports = col.flatMap((id, i) => {
    const side = (list: ViewEdge[], pid: (e: ViewEdge) => string, west: boolean) =>
      list.map((e, j) => ({
        id: `${id}:${pid(e)}`,
        x: west ? -1 : w,
        y: cardTop(i) + (CARD.h * (j + 1)) / (list.length + 1) - 0.5,
        width: 1,
        height: 1,
        layoutOptions: { "elk.port.side": west ? "WEST" : "EAST" },
      }));
    return [
      ...side(edges.filter((e) => e.from === id), (e) => outPort(e.id), true),
      ...side(edges.filter((e) => e.to === id), (e) => inPort(e.id), false),
    ];
  });
  return { ports, layoutOptions: { "elk.portConstraints": "FIXED_POS" } };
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
      const stacks = v.stacks.filter((s) => s.repo === r.id && !extra.has(s.id));
      const stacked = new Set(v.stacks.flatMap((s) => s.members));
      const cards = v.prs.filter((p) => p.repo === r.id && !extra.has(p.id) && !stacked.has(p.id));
      const piles = stacks.map((s): ElkNode => {
        const { w, h } = stackSize(s.members.length, s.folded);
        const sides = s.folded ? { layoutOptions: sided, ...ports(s.id, edges) } : fannedPorts(s, edges);
        return { id: s.id, width: w, height: h, ...sides };
      });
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
        ...(cards.length + piles.length === 0 ? { width: w, height: EMPTY.h } : {}),
        children: [
          ...cards.map((p) => ({ id: p.id, width: CARD.w, height: CARD.h, layoutOptions: sided, ...ports(p.id, edges) })),
          ...piles,
        ],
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
function placesOf(laid: ElkNode): Map<string, XY> {
  const abs = new Map<string, XY>([[laid.id, { x: 0, y: 0 }]]);
  const walk = (n: ElkNode, at: XY) => {
    for (const c of n.children ?? []) {
      const xy = { x: at.x + (c.x ?? 0), y: at.y + (c.y ?? 0) };
      abs.set(c.id, xy);
      walk(c, xy);
    }
  };
  walk(laid, { x: 0, y: 0 });
  return abs;
}

export function routesOf(laid: ElkNode): Record<string, Route> {
  const abs = placesOf(laid);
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

// cardRoutes moves the end of each route at a fanned stack's side in to the
// side of its card. The last segment is level, so the route stays orthogonal.
export function cardRoutes(v: View, laid: ElkNode, routes: Record<string, Route>): Record<string, Route> {
  const abs = placesOf(laid);
  const fanned = fannedOf(v);
  const out = { ...routes };
  for (const e of v.edges) {
    const r = routes[e.id];
    if (!r) continue;
    const points = r.points.map((p) => ({ ...p }));
    const from = fanned.get(e.from);
    const to = fanned.get(e.to);
    if (from && abs.has(from.id)) points[0].x = abs.get(from.id)!.x + STACK.pad;
    if (to && abs.has(to.id)) points[points.length - 1].x = abs.get(to.id)!.x + STACK.pad + CARD.w;
    if (from || to) out[e.id] = { ...r, points };
  }
  return out;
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

// A placed node. A PR's x and y are relative to its parent: a repo box or a
// stack. A stack's x and y are relative to its repo box.
// Ports holds the y of each port handle, relative to its node.
export type Laid = { id: string; parent?: string; x: number; y: number; w: number; h: number; ports?: Record<string, number> };

function portsOf(n: ElkNode | undefined, owner = n?.id, top = 0): Record<string, number> | undefined {
  const mine = (n?.ports ?? []).filter((p) => p.id.startsWith(`${owner}:`));
  if (!mine.length) return undefined;
  return Object.fromEntries(mine.map((p) => [p.id.slice(owner!.length + 1), (p.y ?? 0) + (p.height ?? 0) / 2 - top]));
}

// placeNodes joins ELK's result and the saved places. A saved place wins when
// its parent is still the node's parent. A card or a stack stays below its
// box's header, so it does not cover the header's handles. One that neither
// has a place goes below the others of its box, and such a box goes below
// the other boxes, so it does not move them. Each repo box then fits its
// name, its ports, its cards and its stacks.
// The cards of a stack do not move on their own: a folded stack shows its
// top card, and a fanned stack shows a column of cards.
// Each node comes before the nodes in it, as React Flow needs.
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
  const stackOf = new Map(v.stacks.flatMap((s) => s.members.map((m) => [m, s] as const)));

  // inside gives the cards of a stack, and its size.
  const inside = (s: StackView): { w: number; h: number; cards: Laid[] } => {
    const n = elk.get(s.id);
    const shown = s.folded ? s.members.slice(0, 1) : s.members;
    const cards = shown.map((id, i) => ({
      id,
      parent: s.id,
      x: STACK.pad,
      y: cardTop(i),
      w: CARD.w,
      h: CARD.h,
      ports: s.folded ? undefined : portsOf(n, id, cardTop(i)),
    }));
    return { ...stackSize(shown.length, s.folded), cards };
  };

  const placed: Laid[][] = [];
  const late: Laid[][] = [];
  for (const r of v.repos) {
    // A stack takes the place of its first PR in the list.
    const items: { id: string; stack?: StackView }[] = [];
    for (const p of v.prs.filter((p) => p.repo === r.id)) {
      const s = stackOf.get(p.id);
      if (!s) items.push({ id: p.id });
      else if (!items.some((i) => i.id === s.id)) items.push({ id: s.id, stack: s });
    }
    const groups = new Map<string, Laid[]>();
    const lone: typeof items = [];
    for (const item of items) {
      const xy = at(item.id, r.id);
      if (!xy) {
        lone.push(item);
        continue;
      }
      const ins = item.stack && inside(item.stack);
      const top: Laid = {
        id: item.id,
        parent: r.id,
        x: Math.max(PAD, xy.x),
        y: Math.max(HEADER, xy.y),
        w: ins?.w ?? CARD.w,
        h: ins?.h ?? CARD.h,
        ports: portsOf(elk.get(item.id)),
      };
      groups.set(item.id, [top, ...(ins?.cards ?? [])]);
    }
    let y = Math.max(HEADER + PAD, ...[...groups.values()].map(([c]) => c.y + c.h + GAP));
    for (const item of lone) {
      const ins = item.stack && inside(item.stack);
      const top: Laid = { id: item.id, parent: r.id, x: PAD, y, w: ins?.w ?? CARD.w, h: ins?.h ?? CARD.h, ports: portsOf(elk.get(item.id)) };
      groups.set(item.id, [top, ...(ins?.cards ?? [])]);
      y += top.h + GAP;
    }
    const list = items.map((i) => groups.get(i.id)!);
    const tops = list.map(([c]) => c);
    const box = elk.get(r.id);
    const w = Math.max(boxWidth(r.name), box?.width ?? 0, ...tops.map((c) => c.x + c.w + PAD));
    const h = Math.max(EMPTY.h, box?.height ?? 0, ...tops.map((c) => c.y + c.h + PAD));
    const xy = at(r.id, "");
    (xy ? placed : late).push([{ id: r.id, ...(xy ?? { x: 0, y: 0 }), w, h, ports: portsOf(box) }, ...list.flat()]);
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

// PileStart holds where a drag started: each dragged card in a stack, with
// its stack, and each of those stacks.
export type PileStart = { cards: Map<string, { stack: string; at: XY }>; stacks: Map<string, XY> };

export type Move = { id: string; position?: XY };

// pileMoves turns the moves of dragged cards in stacks into moves of their
// stacks. Each stack moves by the distance that its card moved from where
// the drag started. Two cards of one stack give one move.
export function pileMoves(start: PileStart, moves: Move[]): Move[] {
  const out = new Map<string, Move>();
  for (const m of moves) {
    const c = start.cards.get(m.id);
    if (!c) {
      out.set(m.id, m);
      continue;
    }
    const s = start.stacks.get(c.stack)!;
    const p = m.position;
    out.set(c.stack, { id: c.stack, position: p && { x: Math.max(0, s.x + p.x - c.at.x), y: Math.max(0, s.y + p.y - c.at.y) } });
  }
  return [...out.values()];
}

// pruneFanned keeps the fanned stacks that g still has.
export function pruneFanned(fanned: ReadonlySet<string>, g: Graph): Set<string> {
  const ids = new Set(g.stacks.map((s) => s.id));
  return new Set([...fanned].filter((id) => ids.has(id)));
}
