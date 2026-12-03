// Pure logic of the graph page: the toggles' filter and the layout input.
// It imports only types, so `node --test` runs it without a build.

import type { ElkNode } from "elkjs/lib/elk-api";
import type { AutoEdge, EdgeKind, Edits, Graph, GraphEdit, ManualEdge, Place, PRNode, RepoNode } from "./types.ts";

// linked: the PRs at either end of a PR edge, and your PRs that bump a dependency.
// mine: your PRs. reach: your PRs and the PRs that edges join to them. all: every PR honk lists.
export type Scope = "linked" | "mine" | "reach" | "all";
// repo: repo edges only. exact: exact edges, else the repo edge. likely: exact and likely edges, else the repo edge.
export type Mapping = "repo" | "exact" | "likely";

// showIdle: also show the PRs that the menu hides as idle.
// mentions: also show the body edges whose sentence does not say that the PR waits.
// repoDeps: with scope linked, also show the repo edges, and the boxes and
// PRs that only they bring in. The other scopes and the mapping "repo"
// always show repo edges.
export type Toggles = { scope: Scope; mapping: Mapping; showHidden: boolean; showIdle: boolean; mentions: boolean; repoDeps: boolean };

export const defaultToggles: Toggles = {
  scope: "linked",
  mapping: "likely",
  showHidden: false,
  showIdle: false,
  mentions: false,
  repoDeps: false,
};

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
  // tip names the PRs of the note with their titles, one on each line.
  tip?: string;
  // parts holds the edges between the same two ends, as one arrow. The
  // arrow takes the ID and the style of its strongest live part.
  parts?: ViewEdge[];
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
  head: string; // the text of the header, such as "1 of 4" or "2 shown of 4"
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
  if (e.parts) return e.parts.flatMap(autoEdges);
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

// liveParts and hiddenParts give the parts of an arrow that show and the
// parts that are hidden. An edge without parts is its own part.
export const liveParts = (e: ViewEdge): ViewEdge[] => (e.parts ? e.parts.filter((p) => !p.hidden) : e.hidden ? [] : [e]);
export const hiddenParts = (e: ViewEdge): ViewEdge[] => (e.parts ? e.parts.filter((p) => p.hidden) : e.hidden ? [e] : []);

// removeEdits gives the edits that take e off the canvas: a manual edge is
// deleted, and an auto edge is hidden. A folded edge does so for each PR edge
// under it, and an arrow for each live part. A hidden part stays hidden.
export function removeEdits(e: ViewEdge): GraphEdit[] {
  return liveParts(e)
    .flatMap((p) => p.under ?? [p])
    .flatMap((x): GraphEdit[] =>
      x.kind === "manual" ? [{ op: "delete_edge", from: x.from, to: x.to }] : autoEdges(x).map((a) => ({ op: "hide_edge", ...a })),
    );
}

// unhideEdits unhides the hidden parts of e.
export function unhideEdits(e: ViewEdge): GraphEdit[] {
  return hiddenParts(e)
    .flatMap(autoEdges)
    .map((a) => ({ op: "unhide_edge", ...a }));
}

// undoEdits gives the edits that undo es, in reverse order. A move and a
// reset of places have no undo here.
export function undoEdits(es: GraphEdit[]): GraphEdit[] {
  return es
    .flatMap((e): GraphEdit[] => {
      switch (e.op) {
        case "add_edge":
          return [{ ...e, op: "delete_edge" }];
        case "delete_edge":
          return [{ ...e, op: "add_edge" }];
        case "hide_edge":
          return [{ ...e, op: "unhide_edge" }];
        case "unhide_edge":
          return [{ ...e, op: "hide_edge" }];
        default:
          return [];
      }
    })
    .reverse();
}

const sameEdge = (a: { from: string; to: string }, b: { from: string; to: string }) => a.from === b.from && a.to === b.to;

// applyEdit gives the edits after e, as the server makes them. The page
// shows an edge edit at once, and puts the old edits back when the save fails.
export function applyEdit(ed: Edits, e: GraphEdit): Edits {
  switch (e.op) {
    case "add_edge":
      return ed.manual.some((m) => sameEdge(m, e)) ? ed : { ...ed, manual: [...ed.manual, { from: e.from, to: e.to }] };
    case "delete_edge":
      return { ...ed, manual: ed.manual.filter((m) => !sameEdge(m, e)) };
    case "hide_edge":
      return ed.hidden.some((h) => sameEdge(h, e) && h.kind === e.kind)
        ? ed
        : { ...ed, hidden: [...ed.hidden, { from: e.from, to: e.to, kind: e.kind }] };
    case "unhide_edge":
      return { ...ed, hidden: ed.hidden.filter((h) => !(sameEdge(h, e) && h.kind === e.kind)) };
    case "move":
      return { ...ed, places: { ...ed.places, [e.id]: { parent: e.parent, x: e.x, y: e.y } } };
    case "reset_places":
      return { ...ed, places: {} };
  }
}

// parseToggles reads toggles that the page saved. A field that is missing
// or has a bad value takes its default.
export function parseToggles(raw: string | null): Toggles {
  let o: unknown;
  try {
    o = JSON.parse(raw ?? "{}");
  } catch {
    return { ...defaultToggles };
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) return { ...defaultToggles };
  const r = o as Record<string, unknown>;
  const pick = <T>(v: unknown, ok: readonly T[], d: T): T => (ok.includes(v as T) ? (v as T) : d);
  const flag = (k: keyof Toggles) => (typeof r[k] === "boolean" ? (r[k] as boolean) : (defaultToggles[k] as boolean));
  return {
    scope: pick(r.scope, ["linked", "mine", "reach", "all"] as const, defaultToggles.scope),
    mapping: pick(r.mapping, ["repo", "exact", "likely"] as const, defaultToggles.mapping),
    showHidden: flag("showHidden"),
    showIdle: flag("showIdle"),
    mentions: flag("mentions"),
    repoDeps: flag("repoDeps"),
  };
}

// cycleEdges gives the IDs of the edges on a cycle. On a cycle, merge
// order has no meaning, and no one edge is more to blame than the others.
// The walk is on the PR edges under each edge, so a pile does not make a
// cycle that its PRs do not have. Each stack adds the order of its shown
// members, as the bottom PR merges first. Hidden edges and mentions do not count.
export function cycleEdges(v: View): Set<string> {
  const extra = new Set(v.extra);
  const next = new Map<string, Set<string>>();
  const link = (a: string, b: string) => next.set(a, (next.get(a) ?? new Set()).add(b));
  const live = v.edges.filter((e) => !e.hidden);
  // A mention does not say that a PR waits, so it sets no merge order. An
  // arrow counts through its live parts that are not mentions.
  const pairs = (e: ViewEdge) =>
    liveParts(e)
      .flatMap((p) => p.under ?? [p])
      .filter((u) => !(u.kind === "body" && !u.waits))
      .map((u) => [u.from, u.to] as const);
  for (const e of live) for (const [a, b] of pairs(e)) link(a, b);
  for (const s of v.stacks) {
    const col = s.members.filter((m) => !extra.has(m));
    for (let i = 0; i + 1 < col.length; i++) link(col[i], col[i + 1]);
  }
  const seen = new Map<string, Set<string>>();
  const reach = (start: string): Set<string> => {
    let out = seen.get(start);
    if (out) return out;
    out = new Set();
    const todo = [start];
    for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
      for (const n of next.get(id) ?? []) {
        if (!out.has(n)) {
          out.add(n);
          todo.push(n);
        }
      }
    }
    seen.set(start, out);
    return out;
  };
  return new Set(live.filter((e) => pairs(e).some(([a, b]) => reach(b).has(a))).map((e) => e.id));
}

// repoDepsApplies says whether Show repo deps changes the view: only with
// scope linked, and a mapping other than repo.
export function repoDepsApplies(t: Toggles): boolean {
  return t.scope === "linked" && t.mapping !== "repo";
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
  if (repoDepsApplies(t) && !t.repoDeps) {
    // A repo edge stays when it stands for a likely edge that the mapping drops.
    const repoOfPR = new Map(g.prs.map((p) => [p.id, p.repo]));
    const standIn = new Set(
      kinds.includes("likely") ? [] : g.edges.filter((e) => e.kind === "likely").map((e) => pair(repoOfPR.get(e.from) ?? "", e.to)),
    );
    auto = auto.filter((e) => e.kind !== "repo" || standIn.has(pair(e.from, e.to)));
  }
  const isHidden = (kind: string, from: string, to: string) => hidden.has(edgeID(kind, from, to));

  const manual = g.edits.manual.filter(
    (m) => (prs.has(m.from) && prs.has(m.to)) || (repos.has(m.from) && repos.has(m.to)),
  );
  const hiddenAuto = (e: { kind: EdgeKind; from: string; to: string }) => isHidden(e.kind, e.from, e.to);
  // An exact edge that shows names the PR that the dependent PR waits on.
  // Another PR of the same repo is then only a guess, so its likely edge goes.
  // Scope mine draws an edge only between two of your PRs.
  const ownEnds = (e: AutoEdge) => t.scope !== "mine" || (prs.get(e.from)?.scope === "mine" && prs.get(e.to)?.scope === "mine");
  const named = new Set(
    auto
      .filter((e) => e.kind === "exact" && !hiddenAuto(e) && prs.has(e.from) && prs.has(e.to) && ownEnds(e))
      .map((e) => pair(prs.get(e.from)!.repo, e.to)),
  );
  auto = auto.filter((e) => !(e.kind === "likely" && prs.has(e.from) && named.has(pair(prs.get(e.from)!.repo, e.to))));
  const prEdges = auto.filter((e) => e.kind !== "repo" && prs.has(e.from) && prs.has(e.to));
  const prLinks = [...prEdges.filter((e) => !hiddenAuto(e)), ...manual.filter((m) => prs.has(m.from))];
  const bumps = (e: AutoEdge) => e.bumped && prs.get(e.to)?.scope === "mine";

  // First the PRs and boxes, then the edges between them, so the result
  // does not depend on the order of the edges.
  const shown = new Set<string>();
  const extra = new Set<string>();
  if (t.scope === "all") {
    // A PR that only an edge reaches, such as a mention, shows only with an
    // edge that shows, as in the other scopes.
    all.filter((p) => p.scope !== "reached").forEach((p) => shown.add(p.id));
    prLinks.forEach((e) => {
      for (const id of [e.from, e.to]) if (prs.get(id)?.scope === "reached") shown.add(id);
    });
    if (t.showHidden) {
      prEdges
        .filter(hiddenAuto)
        .flatMap((e) => [e.from, e.to])
        .filter((id) => !shown.has(id) && prs.get(id)?.scope === "reached")
        .forEach((id) => extra.add(id));
    }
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
    // Size counts the PRs that the snapshot or the toggles leave out, too.
    const short = order.length < size;
    return {
      id,
      repo: ps[0].repo,
      number: info.get(id)?.number ?? 0,
      size,
      members: order.map((p) => p.id),
      folded,
      head: short ? `${order.length} shown of ${size}` : folded ? `${pos(order[0])} of ${size}` : `${size} PRs`,
    };
  });
  stacks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const pile = new Map<string, string>();
  for (const s of stacks.filter((s) => s.folded)) for (const m of s.members) pile.set(m, s.id);
  const num = new Map(v.prs.map((p) => [p.id, `#${p.number}`]));
  const title = new Map(v.prs.map((p) => [p.id, p.title]));
  const byNumber = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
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
    f.note = [...new Set(names)].sort(byNumber).join(", ");
    const named = new Set(f.under!.flatMap((u) => [u.from, u.to].filter((id) => pile.has(id))));
    f.tip = [...named]
      .map((id) => `${num.get(id)}${title.get(id) ? ` ${title.get(id)}` : ""}`)
      .sort(byNumber)
      .join("\n");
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
  const named = (id: string) => num.get(id) ?? id;
  return { ...v, edges: mergePairs(edges, extra, named), stacks, extra: [...v.extra, ...lost] };
}

// strength orders the kinds of the parts of an arrow. The arrow takes the
// style of its strongest part.
function strength(e: ViewEdge): number {
  switch (e.kind) {
    case "manual":
      return 0;
    case "exact":
      return 1;
    case "body":
      return e.waits ? 2 : 4;
    case "likely":
      return 3;
    case "repo":
      return 5;
    case "stack":
      return 6;
  }
}

// reasons gives one line for each edge in e: its kind and why it is there.
function reasons(e: ViewEdge, extra: ReadonlySet<string>, named: (id: string) => string): string[] {
  const end = e.hidden ? " (hidden)" : "";
  const quote = (u: ViewEdge) => (u.quote ? `: “${u.quote}”` : "");
  return (e.under ?? [e]).flatMap((u) => {
    const [a, b] = [named(u.from), named(u.to)];
    switch (u.kind) {
      case "manual":
        return [`yours: you drew ${a} → ${b}${end}`];
      case "exact":
        return [`exact: ${b} pins ${a}'s head${end}`];
      case "likely":
        return [`likely: ${a} is your open PR in the repo that ${b} pins${end}`];
      case "body":
        return [u.waits ? `waits: ${b}'s body says it waits on ${a}${end}${quote(u)}` : `mention: ${b}'s body names ${a}${end}${quote(u)}`];
      case "repo":
        return pinsOf(u, extra)
          .split("\n")
          .filter(Boolean)
          .map((l) => `repo: ${l}${end}`);
      case "stack":
        return [`stack: ${b} sits on ${a}`];
    }
  });
}

// mergePairs makes one arrow of the edges between the same two ends, in the
// same direction. The arrow is live when one of its parts is. Its label names
// each PR of the labels of its live parts once, and its tip gives each part's
// reason. A pair with one edge keeps that edge as it is.
function mergePairs(edges: ViewEdge[], extra: ReadonlySet<string>, named: (id: string) => string): ViewEdge[] {
  const groups = new Map<string, ViewEdge[]>();
  for (const e of edges) {
    const k = pair(e.from, e.to);
    groups.set(k, [...(groups.get(k) ?? []), e]);
  }
  const byNumber = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
  const out: ViewEdge[] = [];
  for (const e of edges) {
    const parts = groups.get(pair(e.from, e.to))!;
    if (parts.length === 1) {
      out.push(e);
      continue;
    }
    if (parts[0] !== e) continue;
    const order = [...parts].sort((a, b) => Number(a.hidden) - Number(b.hidden) || strength(a) - strength(b));
    const top = order[0];
    const live = order.filter((p) => !p.hidden);
    const note = [...new Set(live.flatMap((p) => noteOf(p, extra).split(", ")).filter(Boolean))].sort(byNumber).join(", ");
    const titles = [...new Set(order.flatMap((p) => (p.tip ? p.tip.split("\n") : [])))].sort(byNumber);
    const tip = [...new Set(order.flatMap((p) => reasons(p, extra, named)))].concat(titles).join("\n");
    // The parts give the label and the tip, so the arrow does not keep the
    // under, the note and the tip of its strongest part.
    const { under: _, note: __, tip: ___, ...rest } = top;
    out.push({ ...rest, hidden: live.length === 0, parts: order, ...(note ? { note } : {}), tip });
  }
  return out;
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
  // A folded and a fanned stack have the same width, so a fan does not widen the box.
  const w = CARD.w + 2 * pad + 2 * layer;
  if (folded) return { w, h: head + CARD.h + 2 * layer + pad };
  const k = Math.max(1, n);
  return { w, h: head + k * CARD.h + (k - 1) * gap + pad };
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

// noteOf gives the label of an edge. A box edge names the shown PRs that
// bump the pin, such as "#227, #230", or counts them when there are more
// than two. A box edge that no shown PR bumps has no label.
export function noteOf(e: ViewEdge, extra: ReadonlySet<string> = new Set()): string {
  if (e.hidden) return "";
  if (e.note) return e.note;
  if (e.kind !== "repo") return "";
  const bumps = shownMembers(e, extra).filter((m) => m.bumped);
  if (bumps.length > 2) return `${bumps.length} PRs`;
  const num = (m: Member) => Number(m.pr.slice(m.pr.lastIndexOf("#") + 1));
  return [...bumps].sort((a, b) => num(a) - num(b)).map((m) => `#${num(m)}`).join(", ");
}

// pinsOf gives the tooltip of a box edge: one line for each shown PR that pins the repo.
export function pinsOf(e: ViewEdge, extra: ReadonlySet<string> = new Set()): string {
  return shownMembers(e, extra)
    .map((m) => `${m.pr}: ${m.module} ${m.version}${m.bumped ? " (bumped)" : ""}`)
    .join("\n");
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

// stackCards gives the cards of a stack, and its size. portsFor gives the
// ports of a card in a fanned stack, from the y of the card's top.
function stackCards(s: StackView, portsFor: (id: string, top: number) => Record<string, number> | undefined): { w: number; h: number; cards: Laid[] } {
  const shown = s.folded ? s.members.slice(0, 1) : s.members;
  const cards = shown.map((id, i) => ({
    id,
    parent: s.id,
    x: STACK.pad,
    y: cardTop(i),
    w: CARD.w,
    h: CARD.h,
    ports: s.folded ? undefined : portsFor(id, cardTop(i)),
  }));
  return { ...stackSize(shown.length, s.folded), cards };
}

// placeNodes gives the places of ELK's result. Refit puts the saved places
// on after it. A card or a stack stays below its box's header, so it does
// not cover the header's handles. One that ELK did not lay out, as it shows
// only for a hidden edge, goes below the others of its box, and such a box
// goes below the other boxes, so it does not move them. Each repo box then
// fits its name, its ports, its cards and its stacks.
// The cards of a stack do not move on their own: a folded stack shows its
// top card, and a fanned stack shows a column of cards.
// Each node comes before the nodes in it, as React Flow needs.
export function placeNodes(v: View, laid: ElkNode): Laid[] {
  const elk = new Map<string, ElkNode>();
  for (const r of laid.children ?? []) {
    elk.set(r.id, r);
    for (const c of r.children ?? []) elk.set(c.id, c);
  }
  const at = (id: string) => {
    const n = elk.get(id);
    return n && { x: n.x ?? 0, y: n.y ?? 0 };
  };
  const stackOf = new Map(v.stacks.flatMap((s) => s.members.map((m) => [m, s] as const)));

  const inside = (s: StackView) => stackCards(s, (id, top) => portsOf(elk.get(s.id), id, top));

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
      const xy = at(item.id);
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
    const xy = at(r.id);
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

// Placed is a view with the places of its nodes and the routes of its
// edges. Places holds the saved places that it applied.
export type Placed = { view: View; nodes: Laid[]; routes: Record<string, Route>; places?: Record<string, Place> };

// absOf gives the place of each node on the canvas. A parent comes before its nodes.
function absOf(nodes: Laid[]): Map<string, XY> {
  const abs = new Map<string, XY>();
  for (const n of nodes) {
    const p = n.parent === undefined ? { x: 0, y: 0 } : (abs.get(n.parent) ?? { x: 0, y: 0 });
    abs.set(n.id, { x: p.x + n.x, y: p.y + n.y });
  }
  return abs;
}

const overlapX = (a: { x: number; w: number }, b: { x: number; w: number }) => a.x < b.x + b.w && b.x < a.x + a.w;

// push moves nodes down so that a node that grew or moved down does not
// cover the nodes under it. A node under one keeps its gap to it, up to GAP,
// so it moves down by as much as the node above it grew. Old gives the
// height of each node before it grew. Push changes y, and nothing moves up.
function push(nodes: Laid[], old: (n: Laid) => number) {
  const shift = new Map<Laid, number>();
  const byY = [...nodes].sort((a, b) => a.y - b.y);
  for (const c of byY) {
    let s = 0;
    for (const b of byY) {
      const bottom = b.y + old(b);
      const moved = shift.get(b) ?? 0;
      if (b === c || c.y < bottom || !overlapX(b, c) || (b.h <= old(b) && moved === 0)) continue;
      s = Math.max(s, b.y + moved + b.h + Math.min(GAP, c.y - bottom) - c.y);
    }
    shift.set(c, s);
  }
  for (const [n, s] of shift) n.y += s;
}

// bendEnd moves the last point of an orthogonal route to t. It keeps the
// route up to its last vertical segment, moves the end of that segment level
// with t, and runs level into t. Side is 1 when the route comes to t from
// the right, and -1 when it comes from the left.
export function bendEnd(points: XY[], t: XY, side: 1 | -1): XY[] {
  const last = points.length - 1;
  for (let i = last; i >= 1; i--) {
    const [a, b] = [points[i - 1], points[i]];
    if (Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) >= 0.5) {
      if (side * (b.x - t.x) <= 0) break;
      return [...points.slice(0, i), { x: b.x, y: t.y }, { ...t }];
    }
  }
  const a = points[last - 1] ?? points[0];
  if (Math.abs(a.y - t.y) < 0.5 && side * (a.x - t.x) > 0) return [...points.slice(0, last), { ...t }];
  const x = t.x + side * GAP;
  return [...points.slice(0, last), { x, y: a.y }, { x, y: t.y }, { ...t }];
}

const near = (p: XY, q: XY) => Math.abs(p.x - q.x) < 0.5 && Math.abs(p.y - q.y) < 0.5;

// crosses says whether a segment of the route runs through the rectangle.
function crosses(points: XY[], r: Rect): boolean {
  for (let i = 0; i + 1 < points.length; i++) {
    const [u, v] = [points[i], points[i + 1]];
    const [x0, x1, y0, y1] = [Math.min(u.x, v.x), Math.max(u.x, v.x), Math.min(u.y, v.y), Math.max(u.y, v.y)];
    if (x0 < r.x + r.w - 1 && x1 > r.x + 1 && y0 < r.y + r.h - 1 && y1 > r.y + 1) return true;
  }
  return false;
}

// labelOn puts a label of the size of l just above the longest level
// segment of a route, as ELK puts labels.
function labelOn(points: XY[], l: Rect): Rect {
  let best = { x: points[0].x, y: points[0].y, len: -1 };
  for (let i = 0; i + 1 < points.length; i++) {
    const [u, v] = [points[i], points[i + 1]];
    const len = Math.abs(u.x - v.x);
    if (Math.abs(u.y - v.y) < 0.5 && len > best.len) best = { x: (u.x + v.x) / 2, y: u.y, len };
  }
  return { x: best.x - l.w / 2, y: best.y - l.h - 2, w: l.w, h: l.h };
}

// refit gives the places of next from the places of prev without ELK. Next
// must hold the same nodes as prev; only the fanned stacks and the saved
// places may differ. A saved place applies only when it differs from the one
// that prev applied, as after a drag. A stack that fans or folds grows or
// shrinks down from its top. The nodes below it in its box move down when it
// grows, and so do the boxes below its box. Nothing moves up or sideways.
// An edge keeps its route. When an end moved, the route bends its last leg to
// the new port. A route that then runs through a node that moved or changed
// size goes, and the page draws a curve instead.
export function refit(prev: Placed, next: View, places: Record<string, Place>): Placed {
  const old = new Map(prev.nodes.map((n) => [n.id, n]));
  const oldAbs = absOf(prev.nodes);
  const was = new Map(prev.view.stacks.map((s) => [s.id, s]));
  const stacks = new Map(next.stacks.map((s) => [s.id, s]));
  const changed = new Set(
    next.stacks.filter((s) => was.get(s.id)?.folded !== s.folded || String(was.get(s.id)?.members) !== String(s.members)).map((s) => s.id),
  );
  const edges = routed(next);

  // sides gives a node one port for each routed edge that it ends, spread
  // over the height of a card from top, in the order of the other ends.
  const sides = (owner: string, top: number): Record<string, number> | undefined => {
    const yOf = (id: string) => oldAbs.get(id)?.y ?? 0;
    const out = edges.filter((e) => e.from === owner).sort((a, b) => yOf(a.to) - yOf(b.to));
    const into = edges.filter((e) => e.to === owner).sort((a, b) => yOf(a.from) - yOf(b.from));
    const ports: Record<string, number> = {};
    out.forEach((e, j) => (ports[outPort(e.id)] = top + (CARD.h * (j + 1)) / (out.length + 1)));
    into.forEach((e, j) => (ports[inPort(e.id)] = top + (CARD.h * (j + 1)) / (into.length + 1)));
    return out.length + into.length > 0 ? ports : undefined;
  };

  const list: Laid[] = [];
  for (const n of prev.nodes) {
    if (n.parent !== undefined && changed.has(n.parent)) continue;
    const m = { ...n };
    list.push(m);
    const s = stacks.get(n.id);
    if (s && changed.has(s.id)) {
      const { w, h, cards } = stackCards(s, (id) => sides(id, 0));
      Object.assign(m, { w, h, ports: s.folded ? sides(s.id, STACK.head) : undefined });
      list.push(...cards);
    }
  }
  const at = new Map(list.map((n) => [n.id, n]));
  const oldH = (n: Laid) => old.get(n.id)?.h ?? n.h;

  // A saved place that prev did not apply is a drag. It wins.
  for (const n of list) {
    const p = places[n.id];
    if (!p || p.parent !== (n.parent ?? "") || (n.parent !== undefined && stacks.has(n.parent))) continue;
    const q = prev.places?.[n.id];
    if (q && q.parent === p.parent && q.x === p.x && q.y === p.y) continue;
    if (n.parent === undefined) Object.assign(n, { x: p.x, y: p.y });
    else Object.assign(n, { x: Math.max(PAD, p.x), y: Math.max(HEADER, p.y) });
  }

  // In each box, a stack that grew pushes the nodes under it down, and they
  // push the nodes under them. Then each box fits its nodes.
  const tops = list.filter((n) => n.parent === undefined);
  for (const box of tops) {
    const kids = list.filter((n) => n.parent === box.id);
    push(kids, oldH);
    const h = Math.max(EMPTY.h, ...kids.map((c) => c.y + c.h + PAD));
    box.w = Math.max(box.w, ...kids.map((c) => c.x + c.w + PAD));
    // A box shrinks only by as much as its stacks shrank.
    const shrink = kids.filter((c) => changed.has(c.id)).reduce((d, c) => d + Math.min(0, c.h - oldH(c)), 0);
    box.h = Math.max(h, box.h + shrink);
    // ELK spread the box's ports over its old height. Spread them over the new one.
    const ys = Object.values(box.ports ?? {});
    const low = Math.max(0, ...ys);
    if (low > box.h - PAD) {
      const k = (box.h - PAD) / low;
      box.ports = Object.fromEntries(Object.entries(box.ports!).map(([id, y]) => [id, y * k]));
    }
  }
  push(tops, oldH);

  const abs = absOf(list);
  const rectOf = (n: Laid): Rect => ({ ...abs.get(n.id)!, w: n.w, h: n.h });
  const changedRect = list.filter((n) => {
    const o = old.get(n.id);
    const a = abs.get(n.id)!;
    const b = oldAbs.get(n.id);
    return !o || !b || !near(a, b) || o.w !== n.w || o.h !== n.h;
  });

  // A new edge to a stack that fanned or folded takes the port and the route
  // of the edge that it came from at its other end.
  const before = new Map(prev.view.edges.map((e) => [e.id, e]));
  const source = new Map<string, string[]>();
  for (const e of next.edges) {
    if (before.has(e.id)) continue;
    const mine = new Set(leafIDs(e));
    source.set(e.id, prev.view.edges.filter((f) => leafIDs(f).some((id) => mine.has(id))).map((f) => f.id));
  }
  for (const e of edges) {
    for (const [end, port] of [
      [e.from, outPort],
      [e.to, inPort],
    ] as const) {
      const n = at.get(end);
      if (!n || n.ports?.[port(e.id)] !== undefined) continue;
      const y = (source.get(e.id) ?? []).map((id) => n.ports?.[port(id)]).find((y) => y !== undefined);
      if (y !== undefined) n.ports = { ...n.ports, [port(e.id)]: y };
    }
  }

  // The ancestors of a node, and the node.
  const line = (id: string): string[] => {
    const n = at.get(id);
    return n ? [id, ...(n.parent === undefined ? [] : line(n.parent))] : [id];
  };
  const routes: Record<string, Route> = {};
  for (const e of edges) {
    const r = prev.routes[e.id] ?? (source.get(e.id) ?? []).map((id) => prev.routes[id]).find((r) => r !== undefined);
    const f = at.get(e.from);
    const t = at.get(e.to);
    const fy = f?.ports?.[outPort(e.id)];
    const ty = t?.ports?.[inPort(e.id)];
    if (!r || !f || !t || fy === undefined || ty === undefined) continue;
    const a = { x: abs.get(f.id)!.x, y: abs.get(f.id)!.y + fy };
    const b = { x: abs.get(t.id)!.x + t.w, y: abs.get(t.id)!.y + ty };
    let points = r.points;
    // An ELK route ends next to its port, as fitRoute allows.
    const close = (p: XY, q: XY) => Math.abs(p.x - q.x) <= 4 && Math.abs(p.y - q.y) <= 4;
    if (!close(points[points.length - 1], b)) points = bendEnd(points, b, 1);
    if (!close(points[0], a)) points = bendEnd([...points].reverse(), a, -1).reverse();
    const own = new Set([...line(e.from), ...line(e.to)]);
    if (changedRect.some((n) => !own.has(n.id) && crosses(points, rectOf(n)))) continue;
    if (points === r.points && prev.routes[e.id]) {
      routes[e.id] = r;
      continue;
    }
    // Only the first and the last leg of a bent route may touch its own ends,
    // and they leave to the left and come in from the right, from outside.
    const n = points.length;
    const wrong = points[1].x > points[0].x + 0.5 || points[n - 2].x < points[n - 1].x - 0.5;
    if (wrong || [f, t].some((n) => crosses(points.slice(1, -1), rectOf(n)))) continue;
    routes[e.id] = { points, ...(r.label ? { label: labelOn(points, r.label) } : {}) };
  }
  return { view: next, nodes: list, routes, places };
}

// leafIDs gives the IDs of the edges that e stands for: the edges under it
// and in its parts, or e itself.
function leafIDs(e: ViewEdge): string[] {
  if (e.parts) return e.parts.flatMap(leafIDs);
  return e.under ? e.under.map((u) => u.id) : [e.id];
}

// layoutKey gives what decides a full layout: the nodes and edges of the view
// with every stack folded. A change of the fanned stacks or of the saved
// places alone does not change it.
export function layoutKey(g: Graph, t: Toggles): string {
  const v = filterGraph(g, t);
  return JSON.stringify([
    v.repos.map((r) => r.id),
    v.prs.map((p) => p.id),
    v.stacks.map((s) => [s.id, s.members]),
    v.edges.map((e) => [e.id, e.hidden, noteOf(e, new Set(v.extra))]),
    v.extra,
  ]);
}

// Target is a node that the Connect picker offers. Text is what a search matches.
export type Target = { id: string; kind: "pr" | "repo"; label: string; title?: string; text: string };

// Toward gives the direction of a new edge from the selected node. An edge
// points from the dependency to the dependent. "on": the selected node waits
// on the target, so the edge goes from the target. "for": the target waits
// on the selected node, so the edge goes from the selected node.
export type Toward = "on" | "for";

export function nodeKind(id: string): "repo" | "pr" | "stack" {
  return !id.includes("#") ? "repo" : id.includes("#stack-") ? "stack" : "pr";
}

// edgeOf gives the ends of the edge between the selected node and a target.
export function edgeOf(selected: string, target: string, toward: Toward): { from: string; to: string } {
  return toward === "on" ? { from: target, to: selected } : { from: selected, to: target };
}

// hasManual tells if the manual edge from → to is there. The server keeps
// IDs in lower case.
export function hasManual(manual: ManualEdge[], from: string, to: string): boolean {
  const [f, t] = [from.toLowerCase(), to.toLowerCase()];
  return manual.some((m) => m.from.toLowerCase() === f && m.to.toLowerCase() === t);
}

// connectTargets gives the nodes on the canvas that a manual edge from or to
// the selected node can join, as the server's check allows: a repo with a
// repo, a PR with a PR, not the node itself, and not an edge that is there.
export function connectTargets(v: View, ids: Iterable<string>, selected: string, toward: Toward, manual: ManualEdge[]): Target[] {
  const kind = nodeKind(selected);
  if (kind === "stack") return [];
  const lower = (s: string) => s.toLowerCase();
  const prs = new Map(v.prs.map((p) => [p.id, p]));
  const repos = new Map(v.repos.map((r) => [r.id, r]));
  const out: Target[] = [];
  for (const id of new Set(ids)) {
    if (id === selected || nodeKind(id) !== kind) continue;
    const e = edgeOf(selected, id, toward);
    if (hasManual(manual, e.from, e.to)) continue;
    if (kind === "pr") {
      const p = prs.get(id);
      if (!p) continue;
      const label = `${p.repo}#${p.number}`;
      out.push({ id, kind, label, title: p.title, text: lower(`${label} ${p.title}`) });
    } else {
      const name = repos.get(id)?.name ?? id;
      out.push({ id, kind, label: name, text: lower(name === id ? id : `${name} ${id}`) });
    }
  }
  return out.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
}

// matchTargets keeps the targets whose text holds each word of the query.
// A word that is a number, with or without "#", puts the PRs with that
// number first.
export function matchTargets(ts: Target[], query: string): Target[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = ts.filter((t) => words.every((w) => t.text.includes(w)));
  const nums = words.filter((w) => /^#?\d+$/.test(w)).map((w) => `#${w.replace("#", "")}`);
  if (nums.length === 0) return hits;
  const exact = (t: Target) => t.kind === "pr" && nums.some((n) => t.label.endsWith(n));
  return [...hits.filter(exact), ...hits.filter((t) => !exact(t))];
}

// tabOrder gives the IDs of the nodes in the order that Tab visits them. Each
// node comes before its children. Nodes with the same parent go from top to
// bottom, then from left to right.
export function tabOrder(nodes: { id: string; parent?: string; x: number; y: number }[]): string[] {
  const kids = new Map<string | undefined, typeof nodes>();
  const ids = new Set(nodes.map((n) => n.id));
  for (const n of nodes) {
    const p = n.parent !== undefined && ids.has(n.parent) ? n.parent : undefined;
    kids.set(p, [...(kids.get(p) ?? []), n]);
  }
  const out: string[] = [];
  const walk = (p: string | undefined) => {
    for (const n of [...(kids.get(p) ?? [])].sort((a, b) => a.y - b.y || a.x - b.x)) {
      out.push(n.id);
      walk(n.id);
    }
  };
  walk(undefined);
  return out;
}

// findNodes gives the nodes on the canvas that hold each word of the query,
// in the order of ids. A PR matches by repo, number, title or author, and a
// box by its repo. A PR that a folded stack hides shows as its stack.
export function findNodes(v: View, ids: string[], query: string): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const has = (text: string) => words.every((w) => text.toLowerCase().includes(w));
  const pile = new Map(v.stacks.filter((s) => s.folded).flatMap((s) => s.members.slice(1).map((m) => [m, s.id] as const)));
  const hits = new Set<string>();
  for (const r of v.repos) if (has(`${r.id} ${r.name}`)) hits.add(r.id);
  for (const p of v.prs) {
    if (has(`${p.repo}#${p.number} ${p.title} ${p.author ?? ""}`)) hits.add(pile.get(p.id) ?? p.id);
  }
  return ids.filter((id) => hits.has(id));
}
