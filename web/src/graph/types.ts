// The JSON of GET /api/graph. It matches Graph in graph.go.

export type EdgeKind = "repo" | "exact" | "likely" | "body";

export type RepoNode = { id: string; name: string };

export type StackNode = { id: string; repo: string; number: number; size: number };

export type PRNode = {
  id: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  author?: string;
  draft: boolean;
  ci?: string;
  action?: string;
  icon?: string;
  reason?: string;
  scope: "mine" | "snapshot" | "reached";
  idle: boolean;
  stack?: { id: string; position: number; size: number };
  updated_at?: string;
};

export type AutoEdge = {
  from: string;
  to: string;
  kind: EdgeKind;
  module: string;
  version: string;
  bumped?: boolean; // the dependent PR adds the module or moves its version up
  waits?: boolean; // a body edge whose sentence says that the PR waits
  quote?: string; // the sentence of a body edge
};

export type ManualEdge = { from: string; to: string };

export type HiddenEdge = { from: string; to: string; kind: EdgeKind };

export type Place = { parent: string; x: number; y: number };

export type Edits = {
  manual: ManualEdge[];
  hidden: HiddenEdge[];
  places: Record<string, Place>;
};

export type Graph = {
  me: string;
  repos: RepoNode[];
  stacks: StackNode[];
  prs: PRNode[];
  edges: AutoEdge[];
  edits: Edits;
  // reading is true until honk has read the dependencies once since it started.
  reading?: boolean;
};

// The body of POST /api/graph/edits. It matches GraphEdit in graph.go.
export type GraphEdit =
  | { op: "add_edge" | "delete_edge"; from: string; to: string }
  | { op: "hide_edge" | "unhide_edge"; from: string; to: string; kind: EdgeKind }
  | { op: "move"; id: string; parent: string; x: number; y: number }
  | { op: "reset_places" };
