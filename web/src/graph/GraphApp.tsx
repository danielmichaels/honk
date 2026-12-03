import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  Controls,
  MarkerType,
  NodeChangeset,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
  type OnBeforeDelete,
  type OnNodeDrag,
  type OnNodesChange,
} from "@xyflow/react";
import { Loading, Spinner, type Step } from "../Loading.tsx";
import { layout, type Layout } from "./layout.ts";
import {
  applyEdit,
  connectTargets,
  cycleEdges,
  edgeOf,
  findNodes,
  hasManual,
  filterGraph,
  hiddenParts,
  inPort,
  liveParts,
  layoutKey,
  nodeKind,
  outPort,
  parseToggles,
  pileMoves,
  pruneFanned,
  refit,
  removeEdits,
  repoDepsApplies,
  tabOrder,
  undoEdits,
  unhideEdits,
  type PileStart,
  type Mapping,
  type Scope,
  type Toggles,
  type Toward,
  type View,
  type ViewEdge,
} from "./model.ts";
import {
  ConnectPicker,
  DepEdgeView,
  FanContext,
  FindBar,
  PRCard,
  RepoBox,
  StackBox,
  UnhideContext,
  type CardNode,
  type DepEdge,
  type RepoBoxNode,
  type StackBoxNode,
} from "./parts.tsx";
import type { Edits, Graph, GraphEdit } from "./types.ts";

const nodeTypes = { repo: RepoBox, stack: StackBox, pr: PRCard };
const edgeTypes = { dep: DepEdgeView };

// The colors of the arrowheads. They match the colors in graph.css.
type Palette = Record<ViewEdge["kind"] | "bumped" | "cycle", string>;

const light: Palette = {
  repo: "#868e96",
  exact: "#1c7ed6",
  likely: "#1c7ed6",
  body: "#0ca678",
  manual: "#ae3ec9",
  stack: "#f08c00",
  bumped: "#e8590c",
  cycle: "#e03131",
};

const dark: Palette = {
  repo: "#adb5bd",
  exact: "#4dabf7",
  likely: "#4dabf7",
  body: "#38d9a9",
  manual: "#da77f2",
  stack: "#ffa94d",
  bumped: "#ff922b",
  cycle: "#ff6b6b",
};

const darkQuery = typeof window === "undefined" ? undefined : window.matchMedia("(prefers-color-scheme: dark)");

function useDark(): boolean {
  return useSyncExternalStore(
    (change) => {
      darkQuery?.addEventListener("change", change);
      return () => darkQuery?.removeEventListener("change", change);
    },
    () => !!darkQuery?.matches,
  );
}

const kindNames: Record<ViewEdge["kind"], string> = {
  repo: "repo",
  exact: "exact",
  likely: "likely",
  body: "body",
  manual: "yours",
  stack: "stack",
};

// The legend's entries: an edge kind, or one of its styles.
type LegendKey = ViewEdge["kind"] | "bumped" | "mention" | "cycle";

const legendNames: Partial<Record<LegendKey, string>> = {
  bumped: "repo, bumped",
  body: "body, waits",
  mention: "body, mention",
  cycle: "cycle",
};

const isStack = (id: string) => id.includes("#stack-");
const isPR = (id: string) => id.includes("#") && !isStack(id);

type GraphNode = RepoBoxNode | StackBoxNode | CardNode;

// The page keeps the fanned stacks in the browser, not in edges.json.
const FANNED_KEY = "honk.graph.fanned";
const TOGGLES_KEY = "honk.graph.toggles";

// How long the page waits before it asks for the graph again. The fast
// poll lasts at most readingFor after the page opens, while honk reads the
// dependencies, and at most refreshFor after a Refresh, while the readers run.
const POLL = { early: 3_000, fast: 5_000, normal: 60_000, readingFor: 180_000, refreshFor: 120_000 };

// A toast tells of a change, and can undo it for a short time.
type Toast = { text: string; undo: GraphEdit[] };
const TOAST_MS = 8_000;

// A move holds the places of the nodes before one drag, so Cmd+Z can put them back.
type Move = GraphEdit[];
const UNDO_MAX = 50;

// A browser with storage off, or with a full quota, throws. The page then
// keeps its state only until it closes.
function readStore(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStore(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // The state stays in the page.
  }
}

function loadFanned(): Set<string> {
  try {
    const ids: unknown = JSON.parse(readStore(FANNED_KEY) ?? "[]");
    return new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

async function sendEdit(e: GraphEdit): Promise<Edits> {
  const res = await fetch("/api/graph/edits", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(e),
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

// EdgeDetails gives the details of one edge in the edge panel. A part of an
// arrow names its kind first.
function EdgeDetails({ edge: e, part }: { edge: ViewEdge; part?: boolean }) {
  return (
    <>
      {part && (
        <div>
          {kindNames[e.kind]}
          {e.kind === "body" && (e.waits ? ", waits" : ", mention")}
          {e.hidden && " (hidden)"}
        </div>
      )}
      {e.quote && <blockquote className="quote">{e.quote}</blockquote>}
      {e.under?.map((u) => (
        <div key={u.id} className="muted">
          {u.from} → {u.to}
        </div>
      ))}
      {e.members
        ? e.members.map((m) => (
            <div key={m.pr} className="muted">
              {m.pr}: {m.module} {m.version}
              {m.bumped && " (bumped)"}
            </div>
          ))
        : e.module && (
            <div className="muted">
              {e.module} {e.version}
              {e.bumped && " (bumped)"}
            </div>
          )}
    </>
  );
}

export default function GraphApp() {
  return (
    <ReactFlowProvider>
      <GraphPage />
    </ReactFlowProvider>
  );
}

function GraphPage() {
  const [graph, setGraph] = useState<Graph>();
  const [error, setError] = useState<string>();
  // saveError is the error of the last edit. A poll does not clear it.
  const [saveError, setSaveError] = useState<string>();
  const [toast, setToast] = useState<Toast>();
  const [refreshing, setRefreshing] = useState(false);
  const [toggles, setToggles] = useState<Toggles>(() => parseToggles(readStore(TOGGLES_KEY)));
  const graphRef = useRef(graph);
  graphRef.current = graph;
  const palette = useDark() ? dark : light;
  const [fanned, setFanned] = useState<Set<string>>(loadFanned);
  const [laid, setLaid] = useState<{ view: View; key: string; places?: Graph["edits"]["places"] } & Layout>();
  const laidRef = useRef(laid);
  // Reset layout asks for a full layout, even when the nodes stay the same.
  const [epoch, setEpoch] = useState(0);
  const [nodes, setNodes, onNodesChange] = useNodesState<GraphNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<DepEdge>([]);
  const [connecting, setConnecting] = useState(false);
  // picking is the node that the Connect picker draws an edge from.
  const [picking, setPicking] = useState<string>();
  // refocus is the node that gets the focus back when the edge of a pick
  // lays out the page again. The next layout uses it once.
  const refocus = useRef<{ id: string; until: number }>(undefined);
  // find is the text of the find bar, or undefined while the bar is closed.
  const [find, setFind] = useState<string>();
  const [findAt, setFindAt] = useState(0);
  const findInput = useRef<HTMLInputElement>(null);
  const moves = useRef<Move[]>([]);
  const { fitView, getNode, getInternalNode, getZoom, setCenter } = useReactFlow<GraphNode, DepEdge>();
  const fitted = useRef(false);
  // An edit answers with the edits after it. A poll that was under way when
  // an edit was sent or landed holds older edits, so the page drops it.
  const landed = useRef(0);
  const sending = useRef(0);
  // started counts the edits that the page began, so a failed edit can tell
  // that a newer one began after it.
  const started = useRef(0);
  const opened = useRef(Date.now());
  const fastUntil = useRef(0);
  const poke = useRef(() => {});

  // Before the first poll honk answers 503, so the page asks again soon.
  // The 503 holds the error of a failed poll, if there is one.
  // Load gives the time to wait before the next poll. While honk reads the
  // dependencies for the first time, the page asks again soon.
  const load = useCallback(async () => {
    const seq = landed.current;
    try {
      const res = await fetch("/api/graph");
      if (res.status === 503) {
        const body = await res.json().catch(() => ({}));
        setError(body.error ? `honk cannot read GitHub: ${body.error}` : undefined);
        return POLL.early;
      }
      if (!res.ok) throw new Error(await res.text());
      const g: Graph = await res.json();
      const now = Date.now();
      const fast = (g.reading && now < opened.current + POLL.readingFor) || now < fastUntil.current;
      const wait = fast ? POLL.fast : POLL.normal;
      if (seq !== landed.current || sending.current > 0) return wait;
      setGraph(g);
      setError(undefined);
      return wait;
    } catch (e) {
      setError(String(e));
    }
    return POLL.normal;
  }, []);

  // The page does not poll while its tab is hidden. It loads once when the
  // tab shows again. Poke loads now, unless a load is under way.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let stop = false;
    let paused = false;
    let busy = false;
    const tick = async () => {
      clearTimeout(timer);
      if (document.visibilityState === "hidden") {
        paused = true;
        return;
      }
      busy = true;
      const wait = await load();
      busy = false;
      if (!stop) timer = setTimeout(tick, wait);
    };
    const onShow = () => {
      if (paused && document.visibilityState === "visible") {
        paused = false;
        tick();
      }
    };
    poke.current = () => {
      if (!busy && !paused) tick();
    };
    document.addEventListener("visibilitychange", onShow);
    tick();
    return () => {
      stop = true;
      clearTimeout(timer);
      poke.current = () => {};
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [load]);

  // Refresh asks honk to poll GitHub now, as the list page does. The
  // readers then run in the background, so the page polls fast for a time.
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await fetch("/api/prs?refresh=1");
      if (!res.ok) throw new Error(await res.text());
      fastUntil.current = Date.now() + POLL.refreshFor;
      poke.current();
    } catch (e) {
      setError(String(e));
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    writeStore(TOGGLES_KEY, JSON.stringify(toggles));
  }, [toggles]);

  // edit sends the edits in order, and stops at the first that fails. It
  // gives the edits that landed. An edge edit shows at once. When a save
  // fails, the page puts back the edits that the server holds. When another
  // edit began or landed in the meantime, those are not known, so the page
  // waits for the reload. The page lays out once, after the last answer.
  const edit = useCallback(async (...es: GraphEdit[]) => {
    const before = graphRef.current?.edits;
    const mine = ++started.current;
    const from = landed.current;
    const quick = es.every((e) => e.op !== "move" && e.op !== "reset_places");
    if (quick) setGraph((g) => g && { ...g, edits: es.reduce(applyEdit, g.edits) });
    let edits: Edits | undefined;
    const done: GraphEdit[] = [];
    sending.current++;
    try {
      for (const e of es) {
        edits = await sendEdit(e);
        landed.current++;
        done.push(e);
      }
      setSaveError(undefined);
    } catch (err) {
      setSaveError(`Cannot save the change: ${err instanceof Error ? err.message : err}`);
    } finally {
      sending.current--;
    }
    const ok = done.length === es.length;
    const alone = sending.current === 0 && started.current === mine && landed.current === from + done.length;
    const back = ok ? edits : alone ? (edits ?? before) : undefined;
    if (back) setGraph((g) => g && { ...g, edits: back });
    if (!ok) load();
    return { ok, done };
  }, [load]);

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(undefined), TOAST_MS);
    return () => clearTimeout(id);
  }, [toast]);

  const fan = useCallback((id: string) => {
    setFanned((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      writeStore(FANNED_KEY, JSON.stringify([...next]));
      return next;
    });
  }, []);

  // Forget the fanned stacks that the graph no longer has. A graph without
  // PRs may come from a bad poll, so it does not count.
  useEffect(() => {
    if (!graph || graph.prs.length === 0) return;
    setFanned((prev) => {
      const next = pruneFanned(prev, graph);
      if (next.size === prev.size) return prev;
      writeStore(FANNED_KEY, JSON.stringify([...next]));
      return next;
    });
  }, [graph]);

  const view = useMemo(() => graph && filterGraph(graph, toggles, fanned), [graph, toggles, fanned]);

  const key = useMemo(() => graph && `${epoch}:${layoutKey(graph, toggles)}`, [graph, toggles, epoch]);

  // ELK lays out the page again only when the nodes or edges change. A fan,
  // a fold, a drag or a poll that changes nothing keeps the other nodes in place.
  useEffect(() => {
    if (!view || !graph || !key) return;
    const done = (l: NonNullable<typeof laid>) => {
      laidRef.current = l;
      setLaid(l);
    };
    const prev = laidRef.current;
    if (prev?.key === key) {
      done({ ...refit(prev, view, graph.edits.places), key });
      return;
    }
    let stale = false;
    layout(view, graph.edits.places)
      .then((l) => !stale && done({ view, key, ...l, places: graph.edits.places }))
      .catch((e) => setError(`layout: ${e}`));
    return () => {
      stale = true;
    };
  }, [view, graph, key]);

  const focusNode = useCallback((id: string) => {
    document.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
  }, []);

  // A new layout moves nodes in the DOM, and a move takes the focus from a
  // node. React Flow also hides a node until it measures it again. So for a
  // short time each frame gives the focus back to the node that had it. A
  // layout that comes in that time takes over the watch. A click, a key, or
  // a focus on another element ends it.
  useEffect(() => {
    if (!laid) return;
    const had = document.activeElement as HTMLElement | null;
    const live = refocus.current && Date.now() < refocus.current.until ? refocus.current : undefined;
    const keep = had?.classList.contains("react-flow__node") ? had.dataset.id : live?.id;
    if (keep === undefined) {
      refocus.current = undefined;
      return;
    }
    const until = live?.until ?? Date.now() + 1000;
    refocus.current = { id: keep, until };
    let frame = 0;
    const onFocus = (ev: FocusEvent) => {
      if ((ev.target as HTMLElement).dataset?.id !== keep) end();
    };
    const stop = () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      document.removeEventListener("pointerdown", end, true);
      document.removeEventListener("keydown", end, true);
      document.removeEventListener("focusin", onFocus, true);
    };
    const end = () => {
      refocus.current = undefined;
      stop();
    };
    const retry = () => {
      if (document.activeElement === document.body) focusNode(keep);
      frame = requestAnimationFrame(retry);
    };
    const timer = setTimeout(end, until - Date.now());
    document.addEventListener("pointerdown", end, true);
    document.addEventListener("keydown", end, true);
    document.addEventListener("focusin", onFocus, true);
    frame = requestAnimationFrame(retry);
    return stop;
  }, [laid, focusNode]);

  useEffect(() => {
    if (!laid) return;
    const prs = new Map(laid.view.prs.map((p) => [p.id, p]));
    const repos = new Map(laid.view.repos.map((r) => [r.id, r]));
    const stacks = new Map(laid.view.stacks.map((s) => [s.id, s]));
    // Tab visits the nodes in the order of the DOM, which follows this list.
    const rank = new Map(tabOrder(laid.nodes).map((id, i) => [id, i]));
    const ordered = [...laid.nodes].sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
    setNodes((prev) => {
      const selected = new Set(prev.filter((n) => n.selected).map((n) => n.id));
      return ordered.map((l): GraphNode => {
        const base = { id: l.id, position: { x: l.x, y: l.y }, deletable: false, selected: selected.has(l.id) };
        if (l.parent === undefined) {
          const name = repos.get(l.id)?.name ?? l.id;
          return { ...base, type: "repo", ariaLabel: `Repo ${name}`, data: { name, ports: l.ports }, style: { width: l.w, height: l.h } };
        }
        const stack = stacks.get(l.id);
        if (stack) {
          return {
            ...base,
            type: "stack",
            ariaLabel: `Stack in ${stack.repo}, ${stack.folded ? "folded" : "fanned"}, ${stack.head}`,
            parentId: l.parent,
            extent: "parent",
            data: { stack, ports: l.ports },
            style: { width: l.w, height: l.h },
          };
        }
        const pr = prs.get(l.id)!;
        return {
          ...base,
          type: "pr",
          ariaLabel: `PR ${pr.repo}#${pr.number} ${pr.title}`,
          parentId: l.parent,
          // A drag of a card in a stack moves the stack, so the card has no extent.
          ...(stacks.has(l.parent) ? {} : { extent: "parent" as const }),
          data: { pr, ports: l.ports },
          style: { width: l.w, height: l.h },
        };
      });
    });
    if (!fitted.current && laid.nodes.length > 0) {
      fitted.current = true;
      fitView({ padding: 0.1 });
    }
  }, [laid, setNodes, fitView]);

  const focus = nodes.find((n) => n.selected)?.id;
  const selectedEdge = edges.find((e) => e.selected)?.data?.edge;
  // The Connect panel and its C key are for a selected card or box, while no edge is selected.
  const connectFrom = focus !== undefined && nodeKind(focus) !== "stack" && !selectedEdge ? focus : undefined;
  const connectRef = useRef(connectFrom);
  connectRef.current = connectFrom;

  // The picker closes for good when its node leaves the canvas.
  useEffect(() => {
    if (picking !== undefined && laid && !laid.nodes.some((n) => n.id === picking)) setPicking(undefined);
  }, [picking, laid]);

  // C opens the Connect picker for the selected card or box, unless the
  // focus is in a text field.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key.toLowerCase() !== "c" || ev.metaKey || ev.ctrlKey || ev.altKey || ev.repeat) return;
      if ((ev.target as HTMLElement).closest?.("input, textarea, select, [contenteditable]")) return;
      if (connectRef.current === undefined) return;
      ev.preventDefault();
      setPicking(connectRef.current);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const cycles = useMemo(() => (laid ? cycleEdges(laid.view) : new Set<string>()), [laid]);

  // The nodes and edges that the selected node lights. The top card of a
  // folded stack lights the edges of the stack. A lit edge lights its ends.
  const near = useMemo(() => {
    const ends = new Set<string>();
    const lit = new Set<string>();
    if (!laid || focus === undefined) return { ends, lit, nodes: ends };
    ends.add(focus);
    for (const s of laid.view.stacks) if (s.folded && s.members[0] === focus) ends.add(s.id);
    const nodes = new Set(ends);
    for (const e of laid.view.edges) {
      const members = (e.parts ?? [e]).flatMap((p) => p.members ?? []).map((m) => m.pr);
      if (!(ends.has(e.from) || ends.has(e.to) || members.some((id) => ends.has(id)))) continue;
      lit.add(e.id);
      [e.from, e.to, ...members].forEach((id) => nodes.add(id));
    }
    return { ends, lit, nodes };
  }, [laid, focus]);

  // hits are the nodes that the find bar matches, in the order that Tab visits them.
  const hits = useMemo(
    () => (laid && find ? findNodes(laid.view, tabOrder(laid.nodes), find) : []),
    [laid, find],
  );
  const hit = hits.length > 0 ? hits[Math.min(findAt, hits.length - 1)] : undefined;
  const finding = find !== undefined && find.trim() !== "";

  // centerOn moves the view to a node, and keeps the zoom unless the node is too small to read.
  const centerOn = useCallback(
    (id: string) => {
      const n = getInternalNode(id);
      if (!n) return;
      const { x, y } = n.internals.positionAbsolute;
      const w = n.measured.width ?? 0;
      const h = n.measured.height ?? 0;
      setCenter(x + w / 2, y + h / 2, { zoom: Math.max(getZoom(), 0.8), duration: 250 });
    },
    [getInternalNode, getZoom, setCenter],
  );

  // Each new text of the find bar goes to its first match.
  useEffect(() => setFindAt(0), [find]);
  useEffect(() => {
    if (hit !== undefined) centerOn(hit);
  }, [hit, centerOn]);

  const stepFind = useCallback(
    (step: number) => hits.length > 0 && setFindAt((i) => (Math.min(i, hits.length - 1) + step + hits.length) % hits.length),
    [hits.length],
  );

  // closeFind gives the focus to the current match, which then becomes the selection.
  const closeFind = useCallback(() => {
    setFind(undefined);
    if (hit !== undefined) requestAnimationFrame(() => focusNode(hit));
  }, [hit, focusNode]);

  // Cmd+F, or Ctrl+F, opens the find bar, or selects its text when it is open.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key.toLowerCase() !== "f" || !(ev.metaKey || ev.ctrlKey) || ev.altKey || ev.shiftKey) return;
      if (picking !== undefined) return;
      ev.preventDefault();
      setFind((f) => f ?? "");
      requestAnimationFrame(() => findInput.current?.select());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [picking]);

  // A node that the selection does not reach fades a little. A card is near
  // when its stack or box is, and a box or stack when one of its nodes is.
  // While the find bar has text, a node fades more when it does not match,
  // unless it holds a match.
  useEffect(() => {
    if (!laid) return;
    const parent = new Map(laid.nodes.map((n) => [n.id, n.parent]));
    const shown = new Set(near.nodes);
    for (const id of near.nodes) for (let p = parent.get(id); p !== undefined; p = parent.get(p)) shown.add(p);
    const isNear = (id: string) => shown.has(id) || near.nodes.has(parent.get(id) ?? "");
    const found = new Set(hits);
    const holds = new Set<string>();
    for (const id of hits) for (let p = parent.get(id); p !== undefined; p = parent.get(p)) holds.add(p);
    setNodes((prev) =>
      prev.map((n) => {
        const cls = finding
          ? n.id === hit
            ? "found current"
            : found.has(n.id)
              ? "found"
              : holds.has(n.id)
                ? undefined
                : "miss"
          : focus !== undefined && !isNear(n.id)
            ? "dim"
            : undefined;
        return n.className === cls ? n : { ...n, className: cls };
      }),
    );
  }, [laid, focus, near, hits, hit, finding, setNodes]);

  // Esc clears the selection, as a click on the empty canvas does.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      setNodes((ns) => (ns.some((n) => n.selected) ? ns.map((n) => (n.selected ? { ...n, selected: false } : n)) : ns));
      setEdges((es) => (es.some((e) => e.selected) ? es.map((e) => (e.selected ? { ...e, selected: false } : e)) : es));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setNodes, setEdges]);

  useEffect(() => {
    if (!laid) return;
    const extra = new Set(laid.view.extra);
    const ports = new Map(laid.nodes.map((n) => [n.id, n.ports ?? {}]));
    setEdges((prev) => {
      const selected = new Set(prev.filter((e) => e.selected).map((e) => e.id));
      return laid.view.edges.map((e): DepEdge => {
        const lit = near.lit.has(e.id);
        const cycle = cycles.has(e.id);
        const cls = [
          e.kind,
          e.kind === "repo" && e.bumped && "bumped",
          e.kind === "body" && !e.waits && "mention",
          e.hidden && "hidden",
          cycle && "cycle",
          lit && "lit",
          focus && !lit && "dim",
        ]
          .filter(Boolean)
          .join(" ");
        const route = laid.routes[e.id];
        return {
          id: e.id,
          source: e.from,
          target: e.to,
          ...(ports.get(e.from)?.[outPort(e.id)] !== undefined ? { sourceHandle: outPort(e.id) } : {}),
          ...(ports.get(e.to)?.[inPort(e.id)] !== undefined ? { targetHandle: inPort(e.id) } : {}),
          // An arrow with a stack part runs where the stack edge runs.
          ...((e.parts ?? [e]).some((p) => p.kind === "stack") ? { sourceHandle: "stack-out", targetHandle: "stack-in" } : {}),
          type: "dep",
          className: cls,
          selected: selected.has(e.id),
          deletable: !e.hidden && e.kind !== "stack",
          zIndex: lit ? 1 : 0,
          markerEnd: {
            type: MarkerType.ArrowClosed,
            color: cycle ? palette.cycle : e.bumped && e.kind === "repo" ? palette.bumped : palette[e.kind],
            width: 16,
            height: 16,
          },
          data: { edge: e, route, extra, cycle, dim: !!focus && !lit },
        };
      });
    });
  }, [laid, focus, near, cycles, palette, setEdges]);

  // removeEdges hides the auto edges and deletes the manual ones. A toast
  // can undo it through the same edits.
  const removeEdges = useCallback(
    async (list: ViewEdge[]) => {
      const es = list.flatMap(removeEdits);
      if (es.length === 0) return;
      const { ok, done } = await edit(...es);
      if (done.length === 0) return;
      // The toast counts each part of an arrow. A stack part stays.
      const parts = list.flatMap(liveParts).filter((p) => p.kind !== "stack");
      const manual = parts.filter((p) => p.kind === "manual").length;
      const auto = parts.length - manual;
      const what =
        parts.length === 1
          ? `Edge ${manual ? "removed" : "hidden"}`
          : manual === 0
            ? `${auto} edges hidden`
            : auto === 0
              ? `${manual} edges removed`
              : `${manual} ${manual === 1 ? "edge" : "edges"} removed, ${auto} hidden`;
      // A remove that partly failed can undo the part that landed. The error shows above.
      const text = ok ? what : `${done.length} of ${es.length} changes saved`;
      setToast({ text, undo: undoEdits(done) });
    },
    [edit],
  );

  const removeEdge = useCallback((e: ViewEdge) => removeEdges([e]), [removeEdges]);

  const unhide = useCallback((e: ViewEdge) => edit(...unhideEdits(e)), [edit]);

  // The page changes edges only through the server, so React Flow removes nothing itself.
  const onBeforeDelete: OnBeforeDelete<GraphNode, DepEdge> = useCallback(
    async ({ edges }) => {
      await removeEdges(edges.flatMap((e) => (e.data ? [e.data.edge] : [])));
      return false;
    },
    [removeEdges],
  );

  // A drop that would make a manual edge again is not valid, so it changes nothing.
  const isValidConnection = useCallback(
    (c: Connection | Edge) =>
      c.source !== c.target &&
      !isStack(c.source) &&
      !isStack(c.target) &&
      isPR(c.source) === isPR(c.target) &&
      !hasManual(graphRef.current?.edits.manual ?? [], c.source, c.target),
    [],
  );

  // addEdge draws a manual edge, from a drop or from the Connect picker. A
  // toast tells of the edge and can undo it. An edge that is there already
  // stays as it is, with no toast, so an undo cannot delete it.
  const addEdge = useCallback(
    async (from: string, to: string) => {
      if (hasManual(graphRef.current?.edits.manual ?? [], from, to)) return;
      const { ok, done } = await edit({ op: "add_edge", from, to });
      if (ok) setToast({ text: `Edge added: ${from} → ${to}`, undo: undoEdits(done) });
    },
    [edit],
  );

  const onConnect = useCallback((c: Connection) => addEdge(c.source, c.target), [addEdge]);

  // closePicker gives the focus back to the picker's node, unless the
  // focus went to another element, as after a click on another card.
  const closePicker = useCallback(
    (restore: boolean) => {
      if (picking === undefined) return;
      if (restore) requestAnimationFrame(() => focusNode(picking));
      setPicking(undefined);
    },
    [picking, focusNode],
  );

  const pick = useCallback(
    (target: string, toward: Toward) => {
      if (picking === undefined) return;
      const { from, to } = edgeOf(picking, target, toward);
      closePicker(true);
      refocus.current = { id: picking, until: Date.now() + 3000 };
      addEdge(from, to);
    },
    [picking, closePicker, addEdge],
  );

  // A node that takes keyboard focus becomes the selection, so the dimming
  // shows what it reaches. A click selects through React Flow.
  const onCanvasFocus = useCallback(
    (ev: ReactFocusEvent) => {
      const el = ev.target as HTMLElement;
      const id = el.classList.contains("react-flow__node") ? el.dataset.id : undefined;
      if (id === undefined || !el.matches(":focus-visible")) return;
      setNodes((ns) => ns.map((n) => (n.selected === (n.id === id) ? n : { ...n, selected: n.id === id })));
      setEdges((es) => (es.some((e) => e.selected) ? es.map((e) => (e.selected ? { ...e, selected: false } : e)) : es));
    },
    [setNodes, setEdges],
  );

  // React Flow moves a selected node with the arrow keys, but such a move is
  // not saved, and a card in a stack moves alone. So the page stops them.
  const onCanvasKeyCapture = useCallback((ev: ReactKeyboardEvent) => {
    const el = ev.target as HTMLElement;
    if (ev.key.startsWith("Arrow") && el.classList.contains("react-flow__node")) ev.stopPropagation();
  }, []);

  // Enter on a focused card opens the PR, as a double-click does.
  const onCanvasKey = useCallback(
    (ev: ReactKeyboardEvent) => {
      const el = ev.target as HTMLElement;
      if (ev.key !== "Enter" || ev.repeat || !el.classList.contains("react-flow__node-pr")) return;
      const n = getNode(el.dataset.id ?? "");
      if (n?.type === "pr") window.open(n.data.pr.url, "_blank", "noreferrer");
    },
    [getNode],
  );

  // A drag of a card in a stack moves the stack. React Flow moves the card
  // by the pointer from where the drag started, so the stack moves by as much.
  const pileDrag = useRef<PileStart>({ cards: new Map(), stacks: new Map() });
  // dragBefore holds the places of the dragged nodes when the drag started.
  const dragBefore = useRef<Record<string, GraphEdit>>({});

  const onNodeDragStart: OnNodeDrag<GraphNode> = useCallback(
    (_, __, dragged) => {
      const start: PileStart = { cards: new Map(), stacks: new Map() };
      const before: Record<string, GraphEdit> = {};
      const keep = (n: GraphNode) => {
        before[n.id] = { op: "move", id: n.id, parent: n.parentId ?? "", x: n.position.x, y: n.position.y };
      };
      for (const n of dragged) {
        keep(n);
        const s = n.type === "pr" && n.parentId && isStack(n.parentId) ? getNode(n.parentId) : undefined;
        if (!s) continue;
        keep(s);
        start.cards.set(n.id, { stack: s.id, at: n.position });
        start.stacks.set(s.id, s.position);
      }
      pileDrag.current = start;
      dragBefore.current = before;
    },
    [getNode],
  );

  const onNodesChangeAll: OnNodesChange<GraphNode> = useCallback(
    (changes) => {
      const all = changes.toArray();
      const moves = all.filter((c) => c.type === "position");
      if (pileDrag.current.cards.size === 0 || moves.length === 0) return onNodesChange(changes);
      const dragging = moves.some((c) => c.dragging);
      const piles = pileMoves(pileDrag.current, moves).map((m) => ({ type: "position" as const, ...m, dragging }));
      onNodesChange(new NodeChangeset([...all.filter((c) => c.type !== "position"), ...piles]));
    },
    [onNodesChange],
  );

  const onNodeDragStop: OnNodeDrag<GraphNode> = useCallback(
    async (_, __, moved) => {
      const start = pileDrag.current;
      pileDrag.current = { cards: new Map(), stacks: new Map() };
      const ids = pileMoves(start, moved.map((n) => ({ id: n.id }))).map((m) => m.id);
      const nodes = ids.map((id) => getNode(id)).filter((n) => n !== undefined);
      const before = dragBefore.current;
      dragBefore.current = {};
      // A click on a node is a drag that moves nothing, so it does not go on the undo stack.
      const changed = nodes.filter((n) => {
        const b = before[n.id];
        return !(b?.op === "move" && b.x === n.position.x && b.y === n.position.y);
      });
      if (changed.length === 0) return;
      const res = await edit(
        ...changed.map((n): GraphEdit => ({ op: "move", id: n.id, parent: n.parentId ?? "", x: n.position.x, y: n.position.y })),
      );
      if (res.ok) {
        const undo = changed.flatMap((n) => (before[n.id] ? [before[n.id]] : []));
        if (undo.length > 0) moves.current = [...moves.current, undo].slice(-UNDO_MAX);
      }
      // A new layout object makes the nodes go back to their laid places.
      if (!res.ok) setLaid((l) => l && { ...l });
    },
    [edit, getNode],
  );

  // Cmd+Z, or Ctrl+Z, puts the nodes of the last drag back where they were.
  // In a text field the key undoes the typing, as usual.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key.toLowerCase() !== "z" || !(ev.metaKey || ev.ctrlKey) || ev.altKey || ev.shiftKey) return;
      if ((ev.target as HTMLElement).closest?.("input, textarea, select, [contenteditable]")) return;
      const last = moves.current.pop();
      if (!last) return;
      ev.preventDefault();
      edit(...last).then((res) => {
        if (!res.ok) setLaid((l) => l && { ...l });
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [edit]);

  const resetLayout = useCallback(async () => {
    moves.current = [];
    fitted.current = false;
    await edit({ op: "reset_places" });
    setEpoch((n) => n + 1);
  }, [edit]);

  const nameOf = (id: string) => {
    const p = laid?.view.prs.find((p) => p.id === id);
    return p ? `${p.repo}#${p.number}` : (laid?.view.repos.find((r) => r.id === id)?.name ?? id);
  };
  const pickFrom = picking !== undefined && laid?.nodes.some((n) => n.id === picking) ? picking : undefined;
  const noEdges = laid !== undefined && laid.view.edges.every((e) => e.hidden);
  const noDeps = graph !== undefined && graph.edges.length === 0 && graph.edits.manual.length === 0;
  const setToggle = <K extends keyof Toggles>(k: K, v: Toggles[K]) => setToggles((t) => ({ ...t, [k]: v }));
  // Until the first poll, the first layout, and, for an empty view, the first
  // read of the dependencies, the canvas is blank. The page says why.
  const steps: Step[] = [
    { label: "Find your PRs on GitHub", state: graph ? "done" : "now" },
    { label: "Read go.mod files and PR bodies to link the PRs", state: !graph ? "todo" : graph.reading ? "now" : "done" },
  ];
  const waitingForLinks = graph?.reading === true && laid !== undefined && laid.nodes.length === 0;
  const blank = !error && graph !== undefined && (laid === undefined || waitingForLinks);

  return (
    <div className="graph-page">
      <header>
        <h1>🪿 honk</h1>
        {graph && <span className="me">@{graph.me}</span>}
        <a className="nav" href="/">
          ← PRs
        </a>
        <div className="tools">
          <label>
            Show
            <select value={toggles.scope} onChange={(e) => setToggle("scope", e.target.value as Scope)}>
              <option value="linked">PRs linked to other PRs</option>
              <option value="mine">Your PRs</option>
              <option value="reach">Your PRs and what they reach</option>
              <option value="all">All PRs honk lists</option>
            </select>
          </label>
          <label>
            Edges
            <select
              value={toggles.mapping}
              onChange={(e) => setToggle("mapping", e.target.value as Mapping)}
            >
              <option value="repo">Repo box only</option>
              <option value="exact">Exact</option>
              <option value="likely">Exact and likely</option>
            </select>
          </label>
          <label>
            <input
              type="checkbox"
              checked={toggles.showHidden}
              onChange={(e) => setToggle("showHidden", e.target.checked)}
            />
            Show hidden
          </label>
          <label>
            <input
              type="checkbox"
              checked={toggles.showIdle}
              onChange={(e) => setToggle("showIdle", e.target.checked)}
            />
            Show idle
          </label>
          {repoDepsApplies(toggles) && (
            <label title="Show the repos that the PRs pin in go.mod, as edges from box to box">
              <input
                type="checkbox"
                checked={toggles.repoDeps}
                onChange={(e) => setToggle("repoDeps", e.target.checked)}
              />
              Show repo deps
            </label>
          )}
          <label title="Show the PRs that a PR body names without saying that the PR waits on them">
            <input
              type="checkbox"
              checked={toggles.mentions}
              onChange={(e) => setToggle("mentions", e.target.checked)}
            />
            Show mentions
          </label>
          <button onClick={resetLayout} disabled={!graph}>
            Reset layout
          </button>
          <button onClick={refresh} disabled={refreshing}>
            {refreshing ? "Checking…" : "Refresh"}
          </button>
        </div>
      </header>
      {error && <p className="error">{error}</p>}
      {saveError && (
        <p className="error">
          {saveError}{" "}
          <button className="link" onClick={() => setSaveError(undefined)}>
            Dismiss
          </button>
        </p>
      )}
      {!graph && !error && <Loading title="Checking GitHub for your PRs…" note="The first check after honk starts can take a minute." steps={steps} />}
      {graph && (
        <FanContext.Provider value={fan}>
        <UnhideContext.Provider value={unhide}>
          <div className={`canvas${connecting ? " connecting" : ""}${finding ? " finding" : ""}`} onFocus={onCanvasFocus} onKeyDownCapture={onCanvasKeyCapture} onKeyDown={onCanvasKey}>
            {/* React Flow 13 follows the system color scheme by itself: it has no colorMode="system". */}
            <ReactFlow
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              edgeTypes={edgeTypes}
              onNodesChange={onNodesChangeAll}
              onEdgesChange={onEdgesChange}
              onBeforeDelete={onBeforeDelete}
              onConnect={onConnect}
              onConnectStart={() => setConnecting(true)}
              onConnectEnd={() => setConnecting(false)}
              isValidConnection={isValidConnection}
              edgesFocusable={false}
              onNodeDragStart={onNodeDragStart}
              onNodeDragStop={onNodeDragStop}
              onNodeDoubleClick={(_, n) => n.type === "pr" && window.open(n.data.pr.url, "_blank", "noreferrer")}
              deleteKeyCode={["Backspace", "Delete"]}
              zoomOnDoubleClick={false}
              minZoom={0.2}
              proOptions={{ hideAttribution: true }}
            >
              <Controls position="bottom-right" showInteractive={false} />
              {find !== undefined && (
                <Panel position="top-left">
                  <FindBar
                    input={findInput}
                    query={find}
                    at={hit === undefined ? 0 : hits.indexOf(hit) + 1}
                    count={hits.length}
                    onChange={setFind}
                    onStep={stepFind}
                    onClose={closeFind}
                  />
                </Panel>
              )}
              <Panel position="bottom-left" className="legend">
                {(
                  [
                    ...(!repoDepsApplies(toggles) || toggles.repoDeps ? (["repo", "bumped"] as const) : []),
                    "exact",
                    "likely",
                    "body",
                    ...(toggles.mentions ? ["mention" as const] : []),
                    "manual",
                    ...(laid?.view.stacks.some((s) => !s.folded) ? ["stack" as const] : []),
                    ...(cycles.size > 0 ? ["cycle" as const] : []),
                  ] as const
                ).map(
                  (k: LegendKey) => (
                    <span key={k} className={k}>
                      <svg width="36" height="8">
                        <line x1="1" y1="4" x2="35" y2="4" />
                      </svg>
                      {legendNames[k] ?? kindNames[k as ViewEdge["kind"]]}
                    </span>
                  ),
                )}
                {toggles.showHidden && (
                  <span className="hidden">
                    <svg width="36" height="8">
                      <line x1="1" y1="4" x2="35" y2="4" />
                    </svg>
                    hidden
                  </span>
                )}
              </Panel>
              {selectedEdge && (
                <Panel position="top-right" className="edge-info">
                  {selectedEdge.parts ? (
                    <>
                      <div>
                        {selectedEdge.parts.length} edges: {selectedEdge.from} → {selectedEdge.to}
                      </div>
                      {cycles.has(selectedEdge.id) && <div className="cycle-note">This edge closes a cycle: merge order is unclear.</div>}
                      {selectedEdge.parts.map((p) => (
                        <div key={p.id} className={`part${p.hidden ? " hidden-part" : ""}`}>
                          <EdgeDetails edge={p} part />
                        </div>
                      ))}
                    </>
                  ) : (
                    <>
                      <div>
                        {kindNames[selectedEdge.kind]} edge{selectedEdge.kind === "body" && !selectedEdge.waits && ", mention"}:{" "}
                        {selectedEdge.from} → {selectedEdge.to}
                      </div>
                      {cycles.has(selectedEdge.id) && <div className="cycle-note">This edge closes a cycle: merge order is unclear.</div>}
                      <EdgeDetails edge={selectedEdge} />
                    </>
                  )}
                  <div className="edge-buttons">
                    {liveParts(selectedEdge).some((p) => p.kind !== "stack") && (
                      <button onClick={() => removeEdge(selectedEdge)}>
                        {liveParts(selectedEdge).every((p) => p.kind === "manual" || p.kind === "stack") ? "Delete" : "Hide"}
                      </button>
                    )}
                    {hiddenParts(selectedEdge).length > 0 && (
                      <button onClick={() => unhide(selectedEdge)}>{selectedEdge.hidden ? "Unhide" : "Unhide hidden"}</button>
                    )}
                  </div>
                </Panel>
              )}
              {connectFrom && (
                <Panel position="top-right" className="edge-info node-info">
                  <div>
                    <b>{nameOf(connectFrom)}</b>
                    {nodeKind(connectFrom) === "pr" && <span className="muted"> {laid?.view.prs.find((p) => p.id === connectFrom)?.title}</span>}
                  </div>
                  <button aria-keyshortcuts="c" title="Draw an edge from the keyboard (C)" onClick={() => setPicking(connectFrom)}>
                    Connect to…
                  </button>
                </Panel>
              )}
              {graph.reading && !blank && (
                <Panel position="top-center" className="reading" role="status">
                  <Spinner /> Reading dependencies. More links can show.
                </Panel>
              )}
              {toast && (
                <Panel position="bottom-center" className="toast" role="status">
                  {toast.text} ·{" "}
                  <button
                    className="link"
                    onClick={() => {
                      const undo = toast.undo;
                      setToast(undefined);
                      edit(...undo);
                    }}
                  >
                    Undo
                  </button>
                </Panel>
              )}
              {noEdges && !graph.reading && (
                <Panel position="top-center" className="none">
                  {noDeps
                    ? "No dependencies found in go.mod or PR bodies. Drag from a handle, or select a node and press C, to draw one."
                    : "The toggles or hidden edges hide every edge. Change them to see more."}
                </Panel>
              )}
            </ReactFlow>
            {blank && (
              <div className="canvas-loading">
                {laid === undefined ? (
                  <Loading title="Drawing the graph…" steps={steps} />
                ) : (
                  <Loading
                    title="Reading dependencies…"
                    note="No PR links to another PR yet. honk reads go.mod files and PR bodies to find which PRs wait on which. The graph fills in when it ends."
                    steps={steps}
                  >
                    {toggles.scope === "linked" && <button onClick={() => setToggle("scope", "mine")}>Show your PRs while honk reads</button>}
                  </Loading>
                )}
              </div>
            )}
            {pickFrom && laid && (
              <ConnectPicker
                key={pickFrom}
                name={nameOf(pickFrom)}
                kind={nodeKind(pickFrom) === "pr" ? "pr" : "repo"}
                targets={(toward) => connectTargets(laid.view, laid.nodes.map((n) => n.id), pickFrom, toward, graph.edits.manual)}
                onPick={pick}
                onClose={closePicker}
              />
            )}
          </div>
        </UnhideContext.Provider>
        </FanContext.Provider>
      )}
    </div>
  );
}
