import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Controls,
  MarkerType,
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
} from "@xyflow/react";
import { layout, type Layout } from "./layout.ts";
import { autoEdges, defaultToggles, filterGraph, inPort, outPort, type Mapping, type Scope, type Toggles, type View, type ViewEdge } from "./model.ts";
import { DepEdgeView, PRCard, RepoBox, UnhideContext, type CardNode, type DepEdge, type RepoBoxNode } from "./parts.tsx";
import type { Edits, Graph, GraphEdit } from "./types.ts";

const nodeTypes = { repo: RepoBox, pr: PRCard };
const edgeTypes = { dep: DepEdgeView };

const colors: Record<ViewEdge["kind"], string> = {
  repo: "#868e96",
  exact: "#1c7ed6",
  likely: "#1c7ed6",
  body: "#0ca678",
  manual: "#ae3ec9",
};

const bumpedColor = "#e8590c";

const kindNames: Record<ViewEdge["kind"], string> = {
  repo: "repo",
  exact: "exact",
  likely: "likely",
  body: "body",
  manual: "yours",
};

// The legend's entries: an edge kind, or one of its styles.
type LegendKey = ViewEdge["kind"] | "bumped" | "mention";

const legendNames: Partial<Record<LegendKey, string>> = {
  bumped: "repo, bumped",
  body: "body, waits",
  mention: "body, mention",
};

const isPR = (id: string) => id.includes("#");

type GraphNode = RepoBoxNode | CardNode;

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
  const [laid, setLaid] = useState<{ view: View } & Layout>();
  const [nodes, setNodes, onNodesChange] = useNodesState<GraphNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<DepEdge>([]);
  const [connecting, setConnecting] = useState(false);
  const { fitView } = useReactFlow();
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

  const view = useMemo(() => graph && filterGraph(graph, toggles), [graph, toggles]);

  useEffect(() => {
    if (!view || !graph) return;
    let stale = false;
    layout(view, graph.edits.places)
      .then((l) => !stale && setLaid({ view, ...l }))
      .catch((e) => setError(`layout: ${e}`));
    return () => {
      stale = true;
    };
  }, [view, graph]);

  useEffect(() => {
    if (!laid) return;
    const prs = new Map(laid.view.prs.map((p) => [p.id, p]));
    const repos = new Map(laid.view.repos.map((r) => [r.id, r]));
    setNodes((prev) => {
      const selected = new Set(prev.filter((n) => n.selected).map((n) => n.id));
      return laid.nodes.map((l): GraphNode => {
        const base = { id: l.id, position: { x: l.x, y: l.y }, deletable: false, selected: selected.has(l.id) };
        if (l.parent === undefined) {
          return { ...base, type: "repo", data: { name: repos.get(l.id)?.name ?? l.id, ports: l.ports }, style: { width: l.w, height: l.h } };
        }
        return {
          ...base,
          type: "pr",
          parentId: l.parent,
          extent: "parent",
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
    setEdges((prev) => {
      const selected = new Set(prev.filter((e) => e.selected).map((e) => e.id));
      return laid.view.edges.map((e): DepEdge => {
        const lit = focus !== undefined && (e.from === focus || e.to === focus || !!e.members?.some((m) => m.pr === focus));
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
          ...(route ? { sourceHandle: outPort(e.id), targetHandle: inPort(e.id) } : {}),
          type: "dep",
          className: cls,
          selected: selected.has(e.id),
          deletable: !e.hidden,
          zIndex: lit ? 1 : 0,
          markerEnd: { type: MarkerType.ArrowClosed, color: e.bumped && e.kind === "repo" ? bumpedColor : colors[e.kind], width: 16, height: 16 },
          data: { edge: e, route, extra },
        };
      });
    });
  }, [laid, focus, setEdges]);

  const removeEdge = useCallback(
    (e: ViewEdge) =>
      e.kind === "manual"
        ? edit({ op: "delete_edge", from: e.from, to: e.to })
        : edit(...autoEdges(e).map((a): GraphEdit => ({ op: "hide_edge", ...a }))),
    [edit],
  );

  const unhide = useCallback(
    (e: ViewEdge) => edit(...autoEdges(e).map((a): GraphEdit => ({ op: "unhide_edge", ...a }))),
    [edit],
  );

  // The page changes edges only through the server, so React Flow removes nothing itself.
  const onBeforeDelete: OnBeforeDelete<GraphNode, DepEdge> = useCallback(
    async ({ edges }) => {
      for (const e of edges) if (e.data) await removeEdge(e.data.edge);
      return false;
    },
    [removeEdge],
  );

  const isValidConnection = useCallback(
    (c: Connection | Edge) => c.source !== c.target && isPR(c.source) === isPR(c.target),
    [],
  );

  const onConnect = useCallback(
    (c: Connection) => edit({ op: "add_edge", from: c.source, to: c.target }),
    [edit],
  );

  const onNodeDragStop: OnNodeDrag<GraphNode> = useCallback(
    async (_, __, moved) => {
      const ok = await edit(
        ...moved.map((n): GraphEdit => ({ op: "move", id: n.id, parent: n.parentId ?? "", x: n.position.x, y: n.position.y })),
      );
      // A new layout object makes the nodes go back to their laid places.
      if (!ok) setLaid((l) => l && { ...l });
    },
    [edit],
  );

  const resetLayout = useCallback(async () => {
    fitted.current = false;
    await edit({ op: "reset_places" });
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
        <UnhideContext.Provider value={unhide}>
          <div className={`canvas${connecting ? " connecting" : ""}`}>
            <ReactFlow
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              edgeTypes={edgeTypes}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onBeforeDelete={onBeforeDelete}
              onConnect={onConnect}
              onConnectStart={() => setConnecting(true)}
              onConnectEnd={() => setConnecting(false)}
              isValidConnection={isValidConnection}
              onNodeDragStop={onNodeDragStop}
              onNodeDoubleClick={(_, n) => n.type === "pr" && window.open(n.data.pr.url, "_blank", "noreferrer")}
              deleteKeyCode={["Backspace", "Delete"]}
              zoomOnDoubleClick={false}
              minZoom={0.2}
              proOptions={{ hideAttribution: true }}
            >
              <Controls position="bottom-right" showInteractive={false} />
              <Panel position="bottom-left" className="legend">
                {(["repo", "bumped", "exact", "likely", "body", ...(toggles.mentions ? ["mention" as const] : []), "manual"] as const).map(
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
                  {selectedEdge.hidden ? (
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
      )}
    </div>
  );
}
