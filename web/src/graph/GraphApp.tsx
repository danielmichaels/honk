import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { layout, type Layout } from "./layout.ts";
import {
  defaultToggles,
  filterGraph,
  inPort,
  layoutKey,
  outPort,
  pileMoves,
  pruneFanned,
  refit,
  removeEdits,
  repoDepsApplies,
  unhideEdits,
  type PileStart,
  type Mapping,
  type Scope,
  type Toggles,
  type View,
  type ViewEdge,
} from "./model.ts";
import {
  DepEdgeView,
  FanContext,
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

const colors: Record<ViewEdge["kind"], string> = {
  repo: "#868e96",
  exact: "#1c7ed6",
  likely: "#1c7ed6",
  body: "#0ca678",
  manual: "#ae3ec9",
  stack: "#f08c00",
};

const bumpedColor = "#e8590c";

const kindNames: Record<ViewEdge["kind"], string> = {
  repo: "repo",
  exact: "exact",
  likely: "likely",
  body: "body",
  manual: "yours",
  stack: "stack",
};

// The legend's entries: an edge kind, or one of its styles.
type LegendKey = ViewEdge["kind"] | "bumped" | "mention";

const legendNames: Partial<Record<LegendKey, string>> = {
  bumped: "repo, bumped",
  body: "body, waits",
  mention: "body, mention",
};

const isStack = (id: string) => id.includes("#stack-");
const isPR = (id: string) => id.includes("#") && !isStack(id);

type GraphNode = RepoBoxNode | StackBoxNode | CardNode;

// The page keeps the fanned stacks in the browser, not in edges.json.
const FANNED_KEY = "honk.graph.fanned";

function loadFanned(): Set<string> {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(FANNED_KEY) ?? "[]");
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
  const [toggles, setToggles] = useState<Toggles>(defaultToggles);
  const [fanned, setFanned] = useState<Set<string>>(loadFanned);
  const [laid, setLaid] = useState<{ view: View; key: string; places?: Graph["edits"]["places"] } & Layout>();
  const laidRef = useRef(laid);
  // Reset layout asks for a full layout, even when the nodes stay the same.
  const [epoch, setEpoch] = useState(0);
  const [nodes, setNodes, onNodesChange] = useNodesState<GraphNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<DepEdge>([]);
  const [connecting, setConnecting] = useState(false);
  const { fitView, getNode } = useReactFlow<GraphNode, DepEdge>();
  const fitted = useRef(false);
  // An edit answers with the edits after it. A poll that was under way when
  // an edit was sent or landed holds older edits, so the page drops it.
  const landed = useRef(0);
  const sending = useRef(0);

  // Before the first poll honk answers 503, so the page asks again soon.
  // The 503 holds the error of a failed poll, if there is one.
  const load = useCallback(async () => {
    const seq = landed.current;
    try {
      const res = await fetch("/api/graph");
      if (res.status === 503) {
        const body = await res.json().catch(() => ({}));
        setError(body.error ? `honk cannot read GitHub: ${body.error}` : undefined);
        return false;
      }
      if (!res.ok) throw new Error(await res.text());
      const g: Graph = await res.json();
      if (seq !== landed.current || sending.current > 0) return true;
      setGraph(g);
      setError(undefined);
    } catch (e) {
      setError(String(e));
    }
    return true;
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let stop = false;
    const tick = async () => {
      const polled = await load();
      if (!stop) timer = setTimeout(tick, polled ? 60_000 : 3_000);
    };
    tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [load]);

  // edit sends the edits in order, and stops at the first that fails. The
  // page lays out once, after the last answer.
  const edit = useCallback(async (...es: GraphEdit[]) => {
    let edits: Edits | undefined;
    let ok = true;
    sending.current++;
    try {
      for (const e of es) {
        edits = await sendEdit(e);
        landed.current++;
      }
      setError(undefined);
    } catch (err) {
      ok = false;
      setError(String(err));
    } finally {
      sending.current--;
    }
    if (edits) setGraph((g) => g && { ...g, edits });
    return ok;
  }, []);

  const fan = useCallback((id: string) => {
    setFanned((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      localStorage.setItem(FANNED_KEY, JSON.stringify([...next]));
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
      localStorage.setItem(FANNED_KEY, JSON.stringify([...next]));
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

  useEffect(() => {
    if (!laid) return;
    const prs = new Map(laid.view.prs.map((p) => [p.id, p]));
    const repos = new Map(laid.view.repos.map((r) => [r.id, r]));
    const stacks = new Map(laid.view.stacks.map((s) => [s.id, s]));
    setNodes((prev) => {
      const selected = new Set(prev.filter((n) => n.selected).map((n) => n.id));
      return laid.nodes.map((l): GraphNode => {
        const base = { id: l.id, position: { x: l.x, y: l.y }, deletable: false, selected: selected.has(l.id) };
        if (l.parent === undefined) {
          return { ...base, type: "repo", data: { name: repos.get(l.id)?.name ?? l.id, ports: l.ports }, style: { width: l.w, height: l.h } };
        }
        const stack = stacks.get(l.id);
        if (stack) {
          return { ...base, type: "stack", parentId: l.parent, extent: "parent", data: { stack, ports: l.ports }, style: { width: l.w, height: l.h } };
        }
        return {
          ...base,
          type: "pr",
          parentId: l.parent,
          // A drag of a card in a stack moves the stack, so the card has no extent.
          ...(stacks.has(l.parent) ? {} : { extent: "parent" as const }),
          data: { pr: prs.get(l.id)!, ports: l.ports },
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

  useEffect(() => {
    if (!laid) return;
    const extra = new Set(laid.view.extra);
    const ports = new Map(laid.nodes.map((n) => [n.id, n.ports ?? {}]));
    // The top card of a folded stack lights the edges of the stack.
    const ends = new Set(focus === undefined ? [] : [focus]);
    for (const s of laid.view.stacks) if (s.folded && s.members[0] === focus) ends.add(s.id);
    setEdges((prev) => {
      const selected = new Set(prev.filter((e) => e.selected).map((e) => e.id));
      return laid.view.edges.map((e): DepEdge => {
        const lit = ends.has(e.from) || ends.has(e.to) || !!e.members?.some((m) => ends.has(m.pr));
        const cls = [
          e.kind,
          e.kind === "repo" && e.bumped && "bumped",
          e.kind === "body" && !e.waits && "mention",
          e.hidden && "hidden",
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
          ...(e.kind === "stack" ? { sourceHandle: "stack-out", targetHandle: "stack-in" } : {}),
          type: "dep",
          className: cls,
          selected: selected.has(e.id),
          deletable: !e.hidden && e.kind !== "stack",
          zIndex: lit ? 1 : 0,
          markerEnd: { type: MarkerType.ArrowClosed, color: e.bumped && e.kind === "repo" ? bumpedColor : colors[e.kind], width: 16, height: 16 },
          data: { edge: e, route, extra },
        };
      });
    });
  }, [laid, focus, setEdges]);

  const removeEdge = useCallback((e: ViewEdge) => edit(...removeEdits(e)), [edit]);

  const unhide = useCallback((e: ViewEdge) => edit(...unhideEdits(e)), [edit]);

  // The page changes edges only through the server, so React Flow removes nothing itself.
  const onBeforeDelete: OnBeforeDelete<GraphNode, DepEdge> = useCallback(
    async ({ edges }) => {
      for (const e of edges) if (e.data) await removeEdge(e.data.edge);
      return false;
    },
    [removeEdge],
  );

  const isValidConnection = useCallback(
    (c: Connection | Edge) =>
      c.source !== c.target && !isStack(c.source) && !isStack(c.target) && isPR(c.source) === isPR(c.target),
    [],
  );

  const onConnect = useCallback(
    (c: Connection) => edit({ op: "add_edge", from: c.source, to: c.target }),
    [edit],
  );

  // A drag of a card in a stack moves the stack. React Flow moves the card
  // by the pointer from where the drag started, so the stack moves by as much.
  const pileDrag = useRef<PileStart>({ cards: new Map(), stacks: new Map() });

  const onNodeDragStart: OnNodeDrag<GraphNode> = useCallback(
    (_, __, dragged) => {
      const start: PileStart = { cards: new Map(), stacks: new Map() };
      for (const n of dragged) {
        const s = n.type === "pr" && n.parentId && isStack(n.parentId) ? getNode(n.parentId) : undefined;
        if (!s) continue;
        start.cards.set(n.id, { stack: s.id, at: n.position });
        start.stacks.set(s.id, s.position);
      }
      pileDrag.current = start;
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
      const ok = await edit(
        ...nodes.map((n): GraphEdit => ({ op: "move", id: n.id, parent: n.parentId ?? "", x: n.position.x, y: n.position.y })),
      );
      // A new layout object makes the nodes go back to their laid places.
      if (!ok) setLaid((l) => l && { ...l });
    },
    [edit, getNode],
  );

  const resetLayout = useCallback(async () => {
    fitted.current = false;
    await edit({ op: "reset_places" });
    setEpoch((n) => n + 1);
  }, [edit]);

  const selectedEdge = edges.find((e) => e.selected)?.data?.edge;
  const noEdges = laid !== undefined && laid.view.edges.every((e) => e.hidden);
  const noDeps = graph !== undefined && graph.edges.length === 0 && graph.edits.manual.length === 0;

  return (
    <div className="graph-page">
      <header>
        <h1>🪿 honk</h1>
        {graph && <span className="me">@{graph.me}</span>}
        <a className="nav" href="/">
          List
        </a>
        <div className="tools">
          <label>
            Show
            <select value={toggles.scope} onChange={(e) => setToggles({ ...toggles, scope: e.target.value as Scope })}>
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
              onChange={(e) => setToggles({ ...toggles, mapping: e.target.value as Mapping })}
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
              onChange={(e) => setToggles({ ...toggles, showHidden: e.target.checked })}
            />
            Show hidden
          </label>
          <label>
            <input
              type="checkbox"
              checked={toggles.showIdle}
              onChange={(e) => setToggles({ ...toggles, showIdle: e.target.checked })}
            />
            Show idle
          </label>
          {repoDepsApplies(toggles) && (
            <label title="Show the repos that the PRs pin in go.mod, as edges from box to box">
              <input
                type="checkbox"
                checked={toggles.repoDeps}
                onChange={(e) => setToggles({ ...toggles, repoDeps: e.target.checked })}
              />
              Show repo deps
            </label>
          )}
          <label title="Show the PRs that a PR body names without saying that the PR waits on them">
            <input
              type="checkbox"
              checked={toggles.mentions}
              onChange={(e) => setToggles({ ...toggles, mentions: e.target.checked })}
            />
            Show mentions
          </label>
          <button onClick={resetLayout} disabled={!graph}>
            Reset layout
          </button>
        </div>
      </header>
      {error && <p className="error">{error}</p>}
      {!graph && !error && <p className="none">Checking GitHub…</p>}
      {graph && (
        <FanContext.Provider value={fan}>
        <UnhideContext.Provider value={unhide}>
          <div className={`canvas${connecting ? " connecting" : ""}`}>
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
              onNodeDragStart={onNodeDragStart}
              onNodeDragStop={onNodeDragStop}
              onNodeDoubleClick={(_, n) => n.type === "pr" && window.open(n.data.pr.url, "_blank", "noreferrer")}
              deleteKeyCode={["Backspace", "Delete"]}
              zoomOnDoubleClick={false}
              minZoom={0.2}
              proOptions={{ hideAttribution: true }}
            >
              <Controls position="bottom-right" showInteractive={false} />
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
                  ] as const
                ).map(
                  (k: LegendKey) => (
                    <span key={k} className={k}>
                      <svg width="28" height="8">
                        <line x1="0" y1="4" x2="28" y2="4" />
                      </svg>
                      {legendNames[k] ?? kindNames[k as ViewEdge["kind"]]}
                    </span>
                  ),
                )}
                {toggles.showHidden && (
                  <span className="hidden">
                    <svg width="28" height="8">
                      <line x1="0" y1="4" x2="28" y2="4" />
                    </svg>
                    hidden
                  </span>
                )}
              </Panel>
              {selectedEdge && (
                <Panel position="top-right" className="edge-info">
                  <div>
                    {kindNames[selectedEdge.kind]} edge{selectedEdge.kind === "body" && !selectedEdge.waits && ", mention"}:{" "}
                    {selectedEdge.from} → {selectedEdge.to}
                  </div>
                  {selectedEdge.quote && <blockquote className="quote">{selectedEdge.quote}</blockquote>}
                  {selectedEdge.under?.map((u) => (
                    <div key={u.id} className="muted">
                      {u.from} → {u.to}
                    </div>
                  ))}
                  {selectedEdge.members ? (
                    selectedEdge.members.map((m) => (
                      <div key={m.pr} className="muted">
                        {m.pr}: {m.module} {m.version}
                        {m.bumped && " (bumped)"}
                      </div>
                    ))
                  ) : (
                    selectedEdge.module && (
                      <div className="muted">
                        {selectedEdge.module} {selectedEdge.version}
                        {selectedEdge.bumped && " (bumped)"}
                      </div>
                    )
                  )}
                  {selectedEdge.kind === "stack" ? null : selectedEdge.hidden ? (
                    <button onClick={() => unhide(selectedEdge)}>Unhide</button>
                  ) : (
                    <button onClick={() => removeEdge(selectedEdge)}>
                      {selectedEdge.kind === "manual" ? "Delete" : "Hide"}
                    </button>
                  )}
                </Panel>
              )}
              {noEdges && (
                <Panel position="top-center" className="none">
                  {noDeps
                    ? "No dependencies found in go.mod or PR bodies. Drag from a handle to draw one."
                    : "The toggles or hidden edges hide every edge. Change them to see more."}
                </Panel>
              )}
            </ReactFlow>
          </div>
        </UnhideContext.Provider>
        </FanContext.Provider>
      )}
    </div>
  );
}
