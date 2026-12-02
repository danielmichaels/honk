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
import type { ViewEdge } from "./model.ts";
import type { PRNode } from "./types.ts";

export type RepoBoxNode = Node<{ name: string }, "repo">;
export type CardNode = Node<{ pr: PRNode }, "pr">;
export type DepEdge = Edge<{ edge: ViewEdge }, "dep">;

export const UnhideContext = createContext<(e: ViewEdge) => void>(() => {});

export function RepoBox({ data }: NodeProps<RepoBoxNode>) {
  return (
    <div className="repo-box">
      <div className="repo-head">
        <Handle type="source" position={Position.Left} />
        <span>{data.name}</span>
        <Handle type="target" position={Position.Right} />
      </div>
    </div>
  );
}

export function PRCard({ data: { pr } }: NodeProps<CardNode>) {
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
    </div>
  );
}

// edgeNote is the label of a repo edge: whether it is bumped, and how many PRs it stands for.
function edgeNote(e: ViewEdge): string {
  const n = e.members?.length ?? 0;
  return [e.bumped && "bumped", n > 1 && `${n} PRs`].filter(Boolean).join(" · ");
}

export function DepEdgeView(p: EdgeProps<DepEdge>) {
  const [path, x, y] = getBezierPath(p);
  const unhide = useContext(UnhideContext);
  const e = p.data?.edge;
  const note = e && !e.hidden ? edgeNote(e) : "";
  return (
    <>
      <BaseEdge path={path} markerEnd={p.markerEnd} interactionWidth={14} />
      {note && (
        <EdgeLabelRenderer>
          <div
            className={`edge-note nodrag nopan${e?.bumped ? " bumped" : ""}`}
            style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }}
            title={e?.members?.map((m) => `${m.pr}: ${m.module} ${m.version}`).join("\n")}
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
