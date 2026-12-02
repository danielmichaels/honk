import { createContext, useContext } from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  Handle,
  Position,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import { fitRoute, noteOf, roundPath, shownMembers, type Route, type ViewEdge } from "./model.ts";
import type { PRNode } from "./types.ts";

// ports holds the y of each port handle, by handle ID.
type Ports = { ports?: Record<string, number> };
export type RepoBoxNode = Node<{ name: string } & Ports, "repo">;
export type CardNode = Node<{ pr: PRNode } & Ports, "pr">;
// extra holds the IDs of the nodes that show only for a hidden edge.
export type DepEdge = Edge<{ edge: ViewEdge; route?: Route; extra: ReadonlySet<string> }, "dep">;

export const UnhideContext = createContext<(e: ViewEdge) => void>(() => {});

// PortHandles gives one handle for each port that ELK laid out. An edge that
// ELK routed ends at its own port, so no two edges end at the same point.
// The handles for drag-to-connect come first, so an edge without a handle ID
// ends at them.
function PortHandles({ ports }: Ports) {
  return Object.entries(ports ?? {}).map(([id, y]) => {
    const out = id.startsWith("out:");
    return (
      <Handle
        key={id}
        id={id}
        className="port"
        type={out ? "source" : "target"}
        position={out ? Position.Left : Position.Right}
        isConnectable={false}
        style={{ top: y }}
      />
    );
  });
}

export function RepoBox({ data }: NodeProps<RepoBoxNode>) {
  const slash = data.name.indexOf("/");
  return (
    <div className="repo-box">
      <div className="repo-head" title={data.name}>
        <Handle type="source" position={Position.Left} />
        <span className="name">
          <span className="owner">{data.name.slice(0, slash + 1)}</span>
          {data.name.slice(slash + 1)}
        </span>
        <Handle type="target" position={Position.Right} />
      </div>
      <PortHandles ports={data.ports} />
    </div>
  );
}

export function PRCard({ data: { pr, ports } }: NodeProps<CardNode>) {
  const ci = pr.ci?.toLowerCase();
  return (
    <div className={`card ${pr.scope}`}>
      <Handle type="target" position={Position.Right} />
      <div className="card-top">
        <span className="num">#{pr.number}</span>
        <span className="title" title={pr.title}>
          {pr.title}
        </span>
        <a className="open nodrag" href={pr.url} target="_blank" rel="noreferrer" title="Open on GitHub">
          ↗
        </a>
      </div>
      <div className="card-meta">
        {ci && <span className={`ci ${ci}`} title={`CI: ${ci}`} />}
        {pr.draft && <span className="tag">draft</span>}
        {pr.stack && (
          <span className="tag">
            stack {pr.stack.position}/{pr.stack.size}
          </span>
        )}
        {pr.action && (
          <span className="action">
            {pr.icon} {pr.action}
          </span>
        )}
        <span className="reason">{pr.reason ?? (pr.author ? `@${pr.author}` : "")}</span>
      </div>
      <Handle type="source" position={Position.Left} />
      <PortHandles ports={ports} />
    </div>
  );
}

// DepEdgeView draws an edge along the route that ELK gave it. When an end
// is not where ELK laid it out, as after a drag, it draws a bezier instead.
export function DepEdgeView(p: EdgeProps<DepEdge>) {
  const unhide = useContext(UnhideContext);
  const e = p.data?.edge;
  const route = p.data?.route;
  const fit = route && fitRoute(route.points, { x: p.sourceX, y: p.sourceY }, { x: p.targetX, y: p.targetY });
  let path: string;
  let x: number;
  let y: number;
  if (fit) {
    path = roundPath(fit);
    const l = route.label;
    [x, y] = l ? [l.x + l.w / 2, l.y + l.h / 2] : [fit[0].x, fit[0].y];
  } else {
    [path, x, y] = getBezierPath(p);
  }
  const extra = p.data?.extra ?? new Set<string>();
  const note = e ? noteOf(e, extra) : "";
  return (
    <>
      {e?.quote ? (
        <g>
          <title>{`“${e.quote}”`}</title>
          <BaseEdge path={path} markerEnd={p.markerEnd} interactionWidth={14} />
        </g>
      ) : (
        <BaseEdge path={path} markerEnd={p.markerEnd} interactionWidth={14} />
      )}
      {note && (
        <EdgeLabelRenderer>
          <div
            className={`edge-note nodrag nopan${e?.bumped ? " bumped" : ""}`}
            style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }}
            title={e && shownMembers(e, extra).map((m) => `${m.pr}: ${m.module} ${m.version}${m.bumped ? " (bumped)" : ""}`).join("\n")}
          >
            {note}
          </div>
        </EdgeLabelRenderer>
      )}
      {e?.hidden && (
        <EdgeLabelRenderer>
          <button
            className="unhide nodrag nopan"
            style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }}
            onClick={() => unhide(e)}
          >
            Unhide
          </button>
        </EdgeLabelRenderer>
      )}
    </>
  );
}
