import assert from "node:assert/strict";
import { test } from "node:test";
import { layout } from "./layout.ts";
import { elkGraph, filterGraph, HEADER, PAD, type Toggles } from "./model.ts";
import type { Graph, PRNode } from "./types.ts";

const pr = (repo: string, n: number, scope: PRNode["scope"]): PRNode => ({
  id: `${repo}#${n}`,
  repo,
  number: n,
  title: `PR ${n}`,
  url: `https://github.com/${repo}/pull/${n}`,
  draft: false,
  scope,
  idle: false,
});

// The shape of graphFixture in ui_test.go: nex/app#7 depends on nex/lib.
function fixture(): Graph {
  const dep = { module: "github.com/nex/lib", version: "v0.0.0-x" };
  return {
    me: "me",
    repos: [
      { id: "nex/app", name: "Nex/App" },
      { id: "nex/lib", name: "nex/lib" },
      { id: "nex/svc", name: "nex/svc" },
    ],
    stacks: [],
    prs: [pr("nex/app", 7, "mine"), pr("nex/app", 8, "mine"), pr("nex/lib", 3, "mine"), pr("nex/lib", 4, "reached"), pr("nex/svc", 9, "snapshot")],
    edges: [
      { from: "nex/lib", to: "nex/app#7", kind: "repo", ...dep },
      { from: "nex/lib#4", to: "nex/app#7", kind: "exact", ...dep },
      { from: "nex/lib#3", to: "nex/app#7", kind: "exact", ...dep },
      { from: "nex/lib#3", to: "nex/app#7", kind: "likely", ...dep },
    ],
    edits: { manual: [], hidden: [], places: {} },
  };
}

const ids = (v: { edges: { id: string }[] }) => v.edges.map((e) => e.id).sort();
const t = (over: Partial<Toggles>): Toggles => ({ scope: "all", mapping: "likely", showHidden: false, showIdle: false, ...over });

test("mapping picks the edge kinds, and exact wins over likely", () => {
  const g = fixture();
  assert.deepEqual(ids(filterGraph(g, t({ mapping: "repo" }))), ["repo:nex/lib->nex/app#7"]);
  assert.deepEqual(ids(filterGraph(g, t({ mapping: "exact" }))), [
    "exact:nex/lib#3->nex/app#7",
    "exact:nex/lib#4->nex/app#7",
  ]);
  assert.deepEqual(ids(filterGraph(g, t({ mapping: "likely" }))), [
    "exact:nex/lib#3->nex/app#7",
    "exact:nex/lib#4->nex/app#7",
  ]);
  g.edges = g.edges.filter((e) => e.kind !== "exact");
  assert.deepEqual(ids(filterGraph(g, t({ mapping: "likely" }))), ["likely:nex/lib#3->nex/app#7"]);
  assert.deepEqual(ids(filterGraph(g, t({ mapping: "exact" }))), ["repo:nex/lib->nex/app#7"]);
});

test("scope picks the PRs", () => {
  const g = fixture();
  const prs = (s: Toggles["scope"]) => filterGraph(g, t({ scope: s })).prs.map((p) => p.id);
  assert.deepEqual(prs("mine"), ["nex/app#7", "nex/app#8", "nex/lib#3"]);
  assert.deepEqual(prs("reach"), ["nex/app#7", "nex/app#8", "nex/lib#3", "nex/lib#4"]);
  assert.deepEqual(prs("all"), ["nex/app#7", "nex/app#8", "nex/lib#3", "nex/lib#4", "nex/svc#9"]);
  assert.deepEqual(
    filterGraph(g, t({ scope: "all" })).repos.map((r) => r.id),
    ["nex/app", "nex/lib", "nex/svc"],
  );
});

test("a repo edge shows when no PR edge stands for it", () => {
  const g = fixture();
  g.edits.hidden = [
    { from: "nex/lib#3", to: "nex/app#7", kind: "exact" },
    { from: "nex/lib#4", to: "nex/app#7", kind: "exact" },
  ];
  assert.deepEqual(ids(filterGraph(g, t({}))), ["repo:nex/lib->nex/app#7"]);
  const v = filterGraph(g, t({ showHidden: true }));
  assert.deepEqual(
    v.edges.filter((e) => e.hidden).map((e) => e.id).sort(),
    ["exact:nex/lib#3->nex/app#7", "exact:nex/lib#4->nex/app#7"],
  );
  assert.equal(elkGraph(v).edges?.length, 1);
});

test("scope mine keeps the repo box of a repo edge", () => {
  const g = fixture();
  g.prs = g.prs.filter((p) => p.repo !== "nex/lib");
  g.edges = g.edges.filter((e) => e.kind === "repo");
  const v = filterGraph(g, t({ scope: "mine" }));
  assert.deepEqual(v.repos.map((r) => r.id), ["nex/app", "nex/lib"]);
  assert.deepEqual(ids(v), ["repo:nex/lib->nex/app#7"]);
});

test("manual edges join PRs to PRs and repos to repos", () => {
  const g = fixture();
  g.edits.manual = [
    { from: "nex/app#8", to: "nex/svc#9" },
    { from: "nex/svc", to: "nex/app" },
    { from: "nex/app#8", to: "gone/repo#1" },
  ];
  const reach = filterGraph(g, t({ scope: "reach" }));
  assert.ok(reach.prs.some((p) => p.id === "nex/svc#9"));
  assert.deepEqual(
    reach.edges.filter((e) => e.kind === "manual").map((e) => e.id),
    ["manual:nex/app#8->nex/svc#9", "manual:nex/svc->nex/app"],
  );
});

test("ELK lays out nested boxes, and a saved place wins", async () => {
  const g = fixture();
  g.edits.places = {
    "nex/app#8": { parent: "nex/app", x: 400, y: 300 },
    "nex/app#7": { parent: "nex/other", x: 999, y: 999 },
  };
  const v = filterGraph(g, t({}));
  const laid = await layout(v, g.edits.places);
  assert.deepEqual(
    laid.map((n) => n.id),
    ["nex/app", "nex/app#7", "nex/app#8", "nex/lib", "nex/lib#3", "nex/lib#4", "nex/svc", "nex/svc#9"],
  );
  const at = new Map(laid.map((n) => [n.id, n]));
  const app = at.get("nex/app")!;
  const lib = at.get("nex/lib")!;
  const app7 = at.get("nex/app#7")!;
  assert.ok(app.x + app7.x + app7.w <= lib.x, "the dependent is left of its dependency");
  assert.equal(at.get("nex/app#8")!.x, 400);
  assert.ok(at.get("nex/app#7")!.x < 999, "a place in another parent does not apply");
  assert.ok(at.get("nex/app#7")!.y >= HEADER);
  assert.ok(app.w >= 400 + 260 && app.h >= 300 + 76, "the box fits a moved card");
});

test("a card stays out of its box's header", async () => {
  const g = fixture();
  g.edits.places = { "nex/app#8": { parent: "nex/app", x: -40, y: 3 } };
  const laid = await layout(filterGraph(g, t({})), g.edits.places);
  const card = laid.find((n) => n.id === "nex/app#8")!;
  assert.equal(card.x, PAD);
  assert.equal(card.y, HEADER);
});

test("a dependent card is left of its dependency in the same box", async () => {
  const g = fixture();
  g.edits.manual = [{ from: "nex/app#8", to: "nex/app#7" }];
  const at = new Map((await layout(filterGraph(g, t({})), {})).map((n) => [n.id, n]));
  const top = at.get("nex/app#8")!;
  const bottom = at.get("nex/app#7")!;
  assert.ok(bottom.x + bottom.w <= top.x, "app#7 is left of app#8");
});

test("Show idle off hides idle PRs, their edges, and boxes left empty", () => {
  const g = fixture();
  const idle = (id: string) => (g.prs.find((p) => p.id === id)!.idle = true);
  idle("nex/lib#3");
  idle("nex/svc#9");
  g.edits.manual = [{ from: "nex/app#8", to: "nex/svc#9" }];

  const off = filterGraph(g, t({}));
  assert.deepEqual(off.prs.map((p) => p.id), ["nex/app#7", "nex/app#8", "nex/lib#4"]);
  assert.deepEqual(ids(off), ["exact:nex/lib#4->nex/app#7"]);
  assert.deepEqual(off.repos.map((r) => r.id), ["nex/app", "nex/lib"]);

  const on = filterGraph(g, t({ showIdle: true }));
  assert.equal(on.prs.length, 5);
  assert.deepEqual(ids(on), ["exact:nex/lib#3->nex/app#7", "exact:nex/lib#4->nex/app#7", "manual:nex/app#8->nex/svc#9"]);

  idle("nex/app#7");
  const mine = filterGraph(g, t({ scope: "reach" }));
  assert.deepEqual(mine.prs.map((p) => p.id), ["nex/app#8"]);
  assert.deepEqual(mine.repos.map((r) => r.id), ["nex/app"]);
  assert.deepEqual(ids(mine), []);
});

test("a repo box with no shown PR stays for its repo edge", () => {
  const g = fixture();
  g.prs.filter((p) => p.repo === "nex/lib").forEach((p) => (p.idle = true));
  g.edges = g.edges.filter((e) => e.kind === "repo");
  const v = filterGraph(g, t({}));
  assert.deepEqual(v.repos.map((r) => r.id), ["nex/app", "nex/lib", "nex/svc"]);
  assert.deepEqual(ids(v), ["repo:nex/lib->nex/app#7"]);
});
