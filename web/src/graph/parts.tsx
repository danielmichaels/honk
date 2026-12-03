import { createContext, useContext, useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from "react";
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
import { fitRoute, matchTargets, noteOf, pinsOf, roundPath, STACK, type Route, type StackView, type Target, type Toward, type ViewEdge } from "./model.ts";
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
          className="fan nodrag nokey"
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
          <button className="unhide-inner nodrag nokey" title={`Hidden in the stack: ${stack.inner.note}`} onClick={() => unhide(stack.inner!)}>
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
        <a className="open nodrag nokey" href={pr.url} target="_blank" rel="noreferrer" title="Open on GitHub" tabIndex={-1}>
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
  // edge, the PRs of a pile with their titles, or the pins of a box edge. The
  // tip of an arrow with parts holds each part's reason.
  const one = !e?.parts;
  const tip = [
    cycle && "cycle: merge order is unclear",
    one && e?.quote && `“${e.quote}”`,
    e?.tip,
    one && e?.members && pinsOf(e, extra),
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

// ConnectPicker draws a manual edge from the keyboard. It lists the nodes
// that the selected node can join, and a pick makes the edge as a drop does.
// Focus stays in the dialog until a pick, Esc, or a click outside it.
export function ConnectPicker({
  name,
  kind,
  targets,
  onPick,
  onClose,
}: {
  name: string;
  kind: "pr" | "repo";
  targets: (toward: Toward) => Target[];
  onPick: (target: string, toward: Toward) => void;
  onClose: (restore: boolean) => void;
}) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [toward, setToward] = useState<Toward>("on");
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const all = targets(toward);
  const shown = matchTargets(all, query);
  const at = Math.min(active, shown.length - 1);
  const noun = kind === "pr" ? "PR" : "repo";

  useEffect(() => input.current?.focus(), []);
  useEffect(() => setActive(0), [query, toward]);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [at, shown.length]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose(true);
    } else if (e.key === "Tab") {
      // Tab and Shift+Tab go round the dialog's controls.
      const stops = [...(box.current?.querySelectorAll<HTMLElement>("input, button") ?? [])];
      const i = stops.indexOf(document.activeElement as HTMLElement);
      const next = stops[(i + (e.shiftKey ? -1 : 1) + stops.length) % stops.length];
      if (next) {
        e.preventDefault();
        next.focus();
      }
    }
  };

  const onInputKey = (e: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[e.key];
    if (step !== undefined && shown.length > 0) {
      e.preventDefault();
      setActive(Math.max(0, Math.min(shown.length - 1, at + step)));
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing && shown[at]) {
      e.preventDefault();
      onPick(shown[at].id, toward);
    }
  };

  const option = (t: Target) => `${id}-opt-${shown.indexOf(t)}`;
  const them = `the ${noun} you pick`;
  return (
    <div
      ref={box}
      // The dialog takes the focus on a click on its text, so the click does not close it.
      tabIndex={-1}
      className="picker"
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${id}-title`}
      onKeyDown={onKeyDown}
      onBlur={(e) => {
        const to = e.relatedTarget as HTMLElement | null;
        if (!box.current?.contains(to)) onClose(to === null);
      }}
    >
      <div id={`${id}-title`} className="picker-title">
        Connect <b>{name}</b>
      </div>
      <div className="toward" role="group" aria-label="Direction">
        <button type="button" aria-pressed={toward === "on"} onClick={() => setToward("on")}>
          This {noun} waits on…
        </button>
        <button type="button" aria-pressed={toward === "for"} onClick={() => setToward("for")}>
          …waits on this {noun}
        </button>
      </div>
      <div className="muted">
        {toward === "on" ? `${name} waits on ${them}. The edge goes from ${them} to ${name}.` : `The ${noun} you pick waits on ${name}. The edge goes from ${name} to ${them}.`}
      </div>
      <label htmlFor={`${id}-input`} className="muted">
        Find a {noun} by repo, number{kind === "pr" ? " or title" : ""}
      </label>
      <input
        ref={input}
        id={`${id}-input`}
        type="text"
        role="combobox"
        aria-expanded="true"
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={shown[at] ? option(shown[at]) : undefined}
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onInputKey}
      />
      <ul ref={list} id={`${id}-list`} role="listbox" aria-label={`${noun}s`}>
        {shown.map((t, i) => (
          <li
            key={t.id}
            id={option(t)}
            role="option"
            aria-selected={i === at}
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => setActive(i)}
            onClick={() => onPick(t.id, toward)}
          >
            <span className="label">{t.label}</span>
            {t.title && <span className="title">{t.title}</span>}
          </li>
        ))}
      </ul>
      {shown.length === 0 && (
        <div className="muted" role="status">
          {all.length === 0 ? `No other ${noun} on the canvas can take this edge.` : `No ${noun} matches.`}
        </div>
      )}
      <div className="hint muted">↑ ↓ move · Enter connects · Tab goes to the direction buttons · Esc closes</div>
    </div>
  );
}

// FindBar finds nodes on the canvas by repo, number, title or author. Enter
// goes to the next match, Shift+Enter to the one before. Esc closes the bar.
export function FindBar({
  input,
  query,
  at,
  count,
  onChange,
  onStep,
  onClose,
}: {
  input: RefObject<HTMLInputElement | null>;
  query: string;
  at: number;
  count: number;
  onChange: (query: string) => void;
  onStep: (step: number) => void;
  onClose: () => void;
}) {
  useEffect(() => input.current?.focus(), [input]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      onStep(e.shiftKey ? -1 : 1);
    }
  };

  return (
    <div className="find" role="search" onKeyDown={onKeyDown}>
      <input
        ref={input}
        type="text"
        aria-label="Find a PR or repo"
        placeholder="Find a PR or repo"
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(e) => onChange(e.target.value)}
      />
      <span className="count muted" role="status">
        {query.trim() === "" ? "" : count === 0 ? "No matches" : `${at} of ${count}`}
      </span>
      <button type="button" aria-label="Previous match" title="Previous match (Shift+Enter)" disabled={count === 0} onClick={() => onStep(-1)}>
        ↑
      </button>
      <button type="button" aria-label="Next match" title="Next match (Enter)" disabled={count === 0} onClick={() => onStep(1)}>
        ↓
      </button>
      <button type="button" aria-label="Close" title="Close (Esc)" onClick={onClose}>
        ×
      </button>
    </div>
  );
}
