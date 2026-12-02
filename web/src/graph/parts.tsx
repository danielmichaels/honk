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
import { fitRoute, noteOf, pinsOf, roundPath, STACK, type Route, type StackView, type ViewEdge } from "./model.ts";
import type { PRNode } from "./types.ts";

// ports holds the y of each port handle, by handle ID.
type Ports = { ports?: Record<string, number> };
export type RepoBoxNode = Node<{ name: string } & Ports, "repo">;
export type CardNode = Node<{ pr: PRNode } & Ports, "pr">;
export type StackBoxNode = Node<{ stack: StackView } & Ports, "stack">;
// extra holds the IDs of the nodes that show only for a hidden edge.
// cycle is true for an edge that closes a cycle. dim is true for an edge
// that the selection does not reach, so its label fades with it.
export type DepEdge = Edge<{ edge: ViewEdge; route?: Route; extra: ReadonlySet<string>; cycle?: boolean; dim?: boolean }, "dep">;

export const UnhideContext = createContext<(e: ViewEdge) => void>(() => {});
// FanContext fans a folded stack, or folds a fanned one.
export const FanContext = createContext<(id: string) => void>(() => {});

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

// StackBox holds the cards of a stack. Only its chevron fans and folds it.
// Behind the top card of a folded stack it draws the edges of the cards under it.
export function StackBox({ data: { stack, ports } }: NodeProps<StackBoxNode>) {
  const fan = useContext(FanContext);
  const unhide = useContext(UnhideContext);
  const layers = stack.folded ? Math.min(2, stack.members.length - 1) : 0;
  return (
    <div className={`stack-box${stack.folded ? " folded" : ""}`}>
      <div className="stack-head" style={{ height: STACK.head }}>
        <button
          className="fan nodrag"
          title={stack.folded ? "Fan out the stack" : "Fold the stack"}
          aria-expanded={!stack.folded}
          onClick={(e) => {
            e.stopPropagation();
            fan(stack.id);
          }}
        >
          {stack.folded ? "▸" : "▾"}
        </button>
        <span title="The bottom PR merges first">stack</span>
        {stack.inner && (
          <button className="unhide-inner nodrag" title={`Hidden in the stack: ${stack.inner.note}`} onClick={() => unhide(stack.inner!)}>
            Unhide {stack.inner.note}
          </button>
        )}
        <span className="count">{stack.head}</span>
      </div>
      {Array.from({ length: layers }, (_, i) => layers - i).map((k) => (
        <div key={k} className="pile-layer" style={{ left: STACK.pad + k * STACK.layer, top: STACK.head + k * STACK.layer }} />
      ))}
      {/* The ends of edges without a port. No one draws an edge from a stack, so they do not show. */}
      <Handle className="port" type="source" position={Position.Left} isConnectable={false} />
      <Handle className="port" type="target" position={Position.Right} isConnectable={false} />
      <PortHandles ports={ports} />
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
      {pr.stack && (
        <>
          <Handle id="stack-out" className="port" type="source" position={Position.Bottom} isConnectable={false} />
          <Handle id="stack-in" className="port" type="target" position={Position.Top} isConnectable={false} />
        </>
      )}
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
  const cycle = !!p.data?.cycle;
  // The tooltip of the edge and its label: the cycle, the sentence of a body
  // edge, the PRs of a pile with their titles, or the pins of a box edge.
  const tip = [
    cycle && "cycle: merge order is unclear",
    e?.quote && `“${e.quote}”`,
    e?.tip,
    e?.members && pinsOf(e, extra),
  ]
    .filter(Boolean)
    .join("\n");
  return (
    <>
      <g>
        {tip && <title>{tip}</title>}
        <BaseEdge path={path} markerEnd={p.markerEnd} interactionWidth={14} />
      </g>
      {note && (
        <EdgeLabelRenderer>
          <div
            className={`edge-note nodrag nopan ${e?.kind ?? ""}${e?.bumped ? " bumped" : ""}${cycle ? " cycle" : ""}${p.data?.dim ? " dim" : ""}`}
            style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }}
            title={tip || undefined}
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
