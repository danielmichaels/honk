import assert from "node:assert/strict";
import { test } from "node:test";
import { layout } from "./layout.ts";
import { applyEdit, autoEdges, liveParts, connectTargets, hasManual, cycleEdges, edgeOf, findNodes, matchTargets, nodeKind, tabOrder, parseToggles, undoEdits, defaultToggles, elkGraph, filterGraph, fitRoute, HEADER, inPort, noteOf, bendEnd, layoutKey, outPort, PAD, pinsOf, repoDepsApplies, pileMoves, pruneFanned, refit, removeEdits, roundPath, routesOf, unhideEdits, type Laid, type PileStart, type Placed, type Rect, type Toggles, type View, type ViewEdge } from "./model.ts";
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

// The default toggles with Show repo deps on.
const withDeps: Toggles = { ...defaultToggles, repoDeps: true };

const nodesOf = async (...a: Parameters<typeof layout>) => (await layout(...a)).nodes;
const ids = (v: { edges: { id: string }[] }) => v.edges.map((e) => e.id).sort();
const t = (over: Partial<Toggles>): Toggles => ({ scope: "all", mapping: "likely", showHidden: false, showIdle: false, mentions: false, repoDeps: false, ...over });

test("mapping picks the edge kinds, and exact wins over likely", () => {
  const g = fixture();
  assert.deepEqual(ids(filterGraph(g, t({ mapping: "repo" }))), ["repo:nex/lib->nex/app"]);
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
  assert.deepEqual(ids(filterGraph(g, t({ mapping: "exact" }))), ["repo:nex/lib->nex/app"]);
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
  assert.deepEqual(ids(filterGraph(g, t({}))), ["repo:nex/lib->nex/app"]);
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
  assert.deepEqual(ids(v), ["repo:nex/lib->nex/app"]);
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
  const laid = await nodesOf(v, g.edits.places);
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
  const laid = await nodesOf(filterGraph(g, t({})), g.edits.places);
  const card = laid.find((n) => n.id === "nex/app#8")!;
  assert.equal(card.x, PAD);
  assert.equal(card.y, HEADER);
});

test("a dependent card is left of its dependency in the same box", async () => {
  const g = fixture();
  g.edits.manual = [{ from: "nex/app#8", to: "nex/app#7" }];
  const at = new Map((await nodesOf(filterGraph(g, t({})), {})).map((n) => [n.id, n]));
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
  assert.deepEqual(ids(v), ["repo:nex/lib->nex/app"]);
});

test("the default shows PRs linked to PRs, with exact and likely edges", () => {
  assert.deepEqual(defaultToggles, { scope: "linked", mapping: "likely", showHidden: false, showIdle: false, mentions: false, repoDeps: false });
});

// cp#5098's body says "Needs pc#21". Its body also names svc#9 in passing.
function bodyFixture(): Graph {
  const g = fixture();
  g.repos.push({ id: "ce/cp", name: "ce/cp" }, { id: "sio/pc", name: "sio/pc" });
  g.prs.push(pr("ce/cp", 5098, "mine"), pr("sio/pc", 21, "reached"));
  const body = { module: "", version: "" };
  g.edges.push(
    { from: "sio/pc#21", to: "ce/cp#5098", kind: "body", waits: true, quote: "Needs sio/pc#21 (the submodule points at its head)", ...body },
    { from: "nex/svc#9", to: "ce/cp#5098", kind: "body", quote: "See nex/svc#9.", ...body },
  );
  return g;
}

test("a body edge that waits links PRs by default, and a mention needs its toggle", () => {
  const g = bodyFixture();
  const v = filterGraph(g, defaultToggles);
  assert.ok(v.prs.some((p) => p.id === "sio/pc#21"));
  assert.ok(!v.prs.some((p) => p.id === "nex/svc#9"));
  const waits = v.edges.find((e) => e.id === "body:sio/pc#21->ce/cp#5098");
  assert.equal(waits?.waits, true);
  assert.equal(waits?.quote, "Needs sio/pc#21 (the submodule points at its head)");
  assert.ok(!ids(v).includes("body:nex/svc#9->ce/cp#5098"));

  const on = filterGraph(g, { ...defaultToggles, mentions: true });
  assert.ok(on.prs.some((p) => p.id === "nex/svc#9"));
  assert.equal(on.edges.find((e) => e.id === "body:nex/svc#9->ce/cp#5098")?.waits, false);

  // The mapping picks go.mod edges only.
  assert.ok(ids(filterGraph(g, { ...defaultToggles, mapping: "repo" })).includes("body:sio/pc#21->ce/cp#5098"));
});

test("a body edge hides as other auto edges do, and does not stand for a repo edge", () => {
  const g = bodyFixture();
  g.edges.push({ from: "sio/pc", to: "ce/cp#5098", kind: "repo", module: "github.com/sio/pc", version: "v0.0.0-x", bumped: true });
  const v = filterGraph(g, withDeps);
  assert.ok(ids(v).includes("repo:sio/pc->ce/cp"));

  const e = v.edges.find((e) => e.kind === "body")!;
  assert.deepEqual(autoEdges(e), [{ from: "sio/pc#21", to: "ce/cp#5098", kind: "body" }]);
  g.edits.hidden.push(...autoEdges(e));
  const hidden = filterGraph(g, withDeps);
  assert.ok(!ids(hidden).includes(e.id));
  assert.equal(filterGraph(g, { ...withDeps, showHidden: true }).edges.find((x) => x.id === e.id)?.hidden, true);
});

// The live case: CE/nex#227 bumps example-org/engine, where your PR nex#529 is
// open. nex#227 also pins catalog, and bumps runner.podman, whose change has merged.
function linkedFixture(): Graph {
  const mod = (m: string) => ({ module: `github.com/${m}`, version: "v0.0.0-x" });
  return {
    me: "me",
    repos: ["ce/nex", "sio/nex", "ce/catalog", "sio/podman", "ce/exo", "sio/ui"].map((id) => ({ id, name: id })),
    stacks: [],
    prs: [pr("ce/nex", 227, "mine"), pr("sio/nex", 529, "mine"), pr("ce/exo", 84, "mine"), pr("ce/nex", 226, "snapshot")],
    edges: [
      { from: "sio/nex", to: "ce/nex#227", kind: "repo", bumped: true, ...mod("sio/nex") },
      { from: "sio/nex#529", to: "ce/nex#227", kind: "likely", bumped: true, ...mod("sio/nex") },
      { from: "ce/catalog", to: "ce/nex#227", kind: "repo", ...mod("ce/catalog") },
      { from: "sio/podman", to: "ce/nex#227", kind: "repo", bumped: true, ...mod("sio/podman") },
      { from: "sio/ui", to: "ce/exo#84", kind: "repo", ...mod("sio/ui") },
      { from: "sio/podman", to: "ce/nex#226", kind: "repo", ...mod("sio/podman") },
    ],
    edits: { manual: [], hidden: [], places: {} },
  };
}

test("scope linked shows PR edges, and bumped repo edges box to box", () => {
  const g = linkedFixture();
  const v = filterGraph(g, withDeps);
  assert.deepEqual(v.prs.map((p) => p.id), ["ce/nex#227", "sio/nex#529"]);
  assert.deepEqual(v.repos.map((r) => r.id), ["ce/nex", "sio/nex", "sio/podman"]);
  assert.deepEqual(ids(v), ["likely:sio/nex#529->ce/nex#227", "repo:sio/podman->ce/nex"]);
  assert.equal(v.edges.find((e) => e.kind === "repo")!.bumped, true);

  // With likely off, the bump of sio/nex shows as a repo edge.
  const exact = filterGraph(g, { ...withDeps, mapping: "exact" });
  assert.deepEqual(exact.prs.map((p) => p.id), ["ce/nex#227"]);
  assert.deepEqual(ids(exact), ["repo:sio/nex->ce/nex", "repo:sio/podman->ce/nex"]);

  // A repo edge that is not bumped shows only between boxes that show.
  g.prs.push(pr("ce/catalog", 5, "snapshot"));
  g.edges.push({ from: "ce/catalog#5", to: "sio/nex#529", kind: "exact", module: "m", version: "v" });
  assert.ok(ids(filterGraph(g, withDeps)).includes("repo:ce/catalog->ce/nex"));
});

test("repo edges to PRs in one box make one edge, and hide as one", () => {
  const g = linkedFixture();
  g.prs[3].scope = "mine";
  const v = filterGraph(g, t({ scope: "mine" }));
  const podman = v.edges.find((e) => e.id === "repo:sio/podman->ce/nex")!;
  assert.deepEqual(podman.members?.map((m) => m.pr), ["ce/nex#227", "ce/nex#226"]);
  assert.equal(podman.bumped, true);
  assert.equal(v.edges.filter((e) => e.from === "sio/podman").length, 1);
  assert.deepEqual(autoEdges(podman), [
    { from: "sio/podman", to: "ce/nex#227", kind: "repo" },
    { from: "sio/podman", to: "ce/nex#226", kind: "repo" },
  ]);

  // A hidden member leaves the edge. With Show hidden it is a hidden part
  // of the same arrow.
  g.edits.hidden = [{ from: "sio/podman", to: "ce/nex#226", kind: "repo" }];
  const after = filterGraph(g, t({ scope: "mine", showHidden: true }));
  const split = after.edges.filter((e) => e.from === "sio/podman");
  assert.equal(split.length, 1);
  assert.deepEqual([split[0].id, split[0].hidden, split[0].members?.map((m) => m.pr)], ["repo:sio/podman->ce/nex", false, ["ce/nex#227"]]);
  assert.deepEqual(
    split[0].parts?.map((e) => [e.id, e.hidden, e.members?.map((m) => m.pr)]),
    [
      ["repo:sio/podman->ce/nex", false, ["ce/nex#227"]],
      ["repo:sio/podman->ce/nex:hidden", true, ["ce/nex#226"]],
    ],
  );
  assert.equal(elkGraph(after).edges?.filter((e) => e.id.startsWith("repo:sio/podman")).length, 1);
});

test("a shown PR edge stands for the repo edge of its member", () => {
  const g = linkedFixture();
  const v = filterGraph(g, t({ scope: "mine" }));
  assert.ok(!ids(v).includes("repo:sio/nex->ce/nex"));
  assert.ok(ids(v).includes("likely:sio/nex#529->ce/nex#227"));
});

test("Show hidden in scope linked brings back the PRs of hidden edges", () => {
  const g = linkedFixture();
  g.edits.hidden = [
    { from: "sio/nex#529", to: "ce/nex#227", kind: "likely" },
    { from: "sio/nex", to: "ce/nex#227", kind: "repo" },
    { from: "sio/podman", to: "ce/nex#227", kind: "repo" },
  ];
  const off = filterGraph(g, withDeps);
  assert.deepEqual(off.prs.map((p) => p.id), []);
  assert.deepEqual(ids(off), []);

  const on = filterGraph(g, { ...withDeps, showHidden: true });
  assert.deepEqual(on.prs.map((p) => p.id), ["ce/nex#227", "sio/nex#529"]);
  assert.deepEqual(on.extra.sort(), ["ce/nex", "ce/nex#227", "sio/nex", "sio/nex#529", "sio/podman"]);
  assert.deepEqual(ids(on), [
    "likely:sio/nex#529->ce/nex#227",
    "repo:sio/nex->ce/nex:hidden",
    "repo:sio/podman->ce/nex:hidden",
  ]);
  assert.ok(on.edges.every((e) => e.hidden));
});

test("the linked view does not depend on the order of the edges", () => {
  const g = linkedFixture();
  g.edits.hidden = [{ from: "sio/nex#529", to: "ce/nex#227", kind: "likely" }];
  g.edges.push({ from: "sio/ui", to: "ce/nex#227", kind: "repo", module: "m", version: "v" });
  for (const showHidden of [false, true]) {
    const a = filterGraph(g, { ...withDeps, showHidden });
    const b = filterGraph({ ...g, edges: [...g.edges].reverse() }, { ...withDeps, showHidden });
    assert.deepEqual(a.repos.map((r) => r.id).sort(), b.repos.map((r) => r.id).sort());
    assert.deepEqual(a.prs, b.prs);
    assert.deepEqual(ids(a), ids(b));
    assert.deepEqual(a.extra.sort(), b.extra.sort());
  }
});

test("Show hidden does not move the nodes that show without it", async () => {
  const g = linkedFixture();
  g.prs.push(pr("sio/nex", 530, "mine"), pr("ce/exo", 90, "snapshot"));
  g.edges.push(
    { from: "sio/nex#530", to: "ce/nex#227", kind: "likely", module: "m", version: "v" },
    { from: "sio/nex#530", to: "ce/exo#90", kind: "exact", module: "m", version: "v" },
  );
  g.edits.hidden = [{ from: "sio/nex#530", to: "ce/exo#90", kind: "exact" }];
  const off = await nodesOf(filterGraph(g, defaultToggles), {});
  const onView = filterGraph(g, { ...defaultToggles, showHidden: true });
  assert.deepEqual(onView.extra, ["ce/exo#90", "ce/exo"]);
  const on = new Map((await nodesOf(onView, {})).map((n) => [n.id, n]));
  for (const n of off) {
    const m = on.get(n.id)!;
    assert.deepEqual([m.x, m.y], [n.x, n.y], n.id);
  }
  const top = Math.max(...off.filter((n) => !n.parent).map((n) => n.y + n.h));
  assert.ok(on.get("ce/exo")!.y > top, "a box for a hidden edge goes below the others");
});

// The screenshot case: five dependency boxes bump two PRs each in one box.
function fanIn(): Graph {
  const deps = ["d/a", "d/b", "d/c", "d/d", "d/e"];
  return {
    me: "me",
    repos: [{ id: "t/app", name: "t/app" }, ...deps.map((id) => ({ id, name: id }))],
    stacks: [],
    prs: [pr("t/app", 1, "mine"), pr("t/app", 2, "mine")],
    edges: deps.flatMap((from) =>
      [1, 2].map((n) => ({ from, to: `t/app#${n}`, kind: "repo" as const, module: from, version: "v1", bumped: true })),
    ),
    edits: { manual: [], hidden: [], places: {} },
  };
}

test("a box has one port for each box edge into it, in the order of their sources", async () => {
  const v = filterGraph(fanIn(), withDeps);
  const into = v.edges.filter((e) => e.to === "t/app");
  assert.equal(into.length, 5);
  const { nodes, routes } = await layout(v, {});
  const at = new Map(nodes.map((n) => [n.id, n]));
  const box = at.get("t/app")!;
  const ys = into.map((e) => box.ports![inPort(e.id)]);
  assert.ok(ys.every((y) => y !== undefined && y >= 0 && y <= box.h));
  assert.equal(new Set(ys).size, 5, "no two edges end at one point");
  const bySource = [...into].sort((a, b) => at.get(a.from)!.y - at.get(b.from)!.y);
  const byPort = [...into].sort((a, b) => box.ports![inPort(a.id)] - box.ports![inPort(b.id)]);
  assert.deepEqual(byPort.map((e) => e.id), bySource.map((e) => e.id), "the edges do not cross at the box");
  for (const e of into) {
    const end = routes[e.id].points.at(-1)!;
    assert.ok(Math.abs(end.x - (box.x + box.w)) <= 2, e.id);
    assert.ok(Math.abs(end.y - (box.y + box.ports![inPort(e.id)])) <= 2, e.id);
  }
});

test("box edge labels sit toward their source and do not overlap", async () => {
  const v = filterGraph(fanIn(), withDeps);
  const { nodes, routes } = await layout(v, {});
  const at = new Map(nodes.map((n) => [n.id, n]));
  const into = v.edges.filter((e) => e.to === "t/app");
  assert.ok(into.every((e) => noteOf(e) === "#1, #2"));
  const labels = into.map((e) => routes[e.id].label!);
  const meets = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  for (let i = 0; i < labels.length; i++) for (let j = i + 1; j < labels.length; j++) assert.ok(!meets(labels[i], labels[j]), `${i} and ${j}`);
  const box = at.get("t/app")!;
  for (const e of into) {
    const l = routes[e.id].label!;
    const src = at.get(e.from)!;
    assert.ok(src.x - (l.x + l.w) <= l.x - (box.x + box.w), `${e.id}: the label is not nearer the target`);
  }
});

test("a bumped box edge names the PRs that bump the pin, and a grey one has no label", () => {
  const e = { id: "x", from: "a", to: "b", kind: "repo" as const, hidden: false, bumped: true };
  const m = { module: "m", version: "v", bumped: true };
  const quiet = { ...m, bumped: false };
  assert.equal(noteOf({ ...e, members: [{ pr: "b#1", ...m }] }), "#1");
  assert.equal(noteOf({ ...e, members: [{ pr: "b#227", ...m }, { pr: "b#230", ...quiet }] }), "#227", "only the PR that bumps");
  assert.equal(noteOf({ ...e, members: [{ pr: "b#230", ...m }, { pr: "b#227", ...m }] }), "#227, #230");
  assert.equal(noteOf({ ...e, members: [1, 2, 3].map((n) => ({ pr: `b#${n}`, ...m })) }), "3 PRs");
  const grey = { ...e, bumped: false, members: [{ pr: "b#1", ...quiet }, { pr: "b#2", ...quiet }] };
  assert.equal(noteOf(grey), "");
  assert.equal(pinsOf(grey), "b#1: m v\nb#2: m v");
  assert.equal(noteOf({ ...e, hidden: true, members: [{ pr: "b#1", ...m }] }), "");
});

test("routesOf makes ELK's routes absolute and runs them from the dependency", () => {
  const routes = routesOf({
    id: "root",
    children: [{ id: "box", x: 100, y: 50, children: [{ id: "card", x: 10, y: 20 }] }],
    edges: [
      {
        id: "e",
        sources: ["card"],
        targets: ["other"],
        container: "box",
        sections: [{ id: "s", startPoint: { x: 0, y: 0 }, bendPoints: [{ x: 20, y: 0 }, { x: 20, y: 30 }], endPoint: { x: 40, y: 30 } }],
        labels: [{ id: "l", text: "2 PRs", x: 25, y: 5, width: 40, height: 14 }],
      },
      { id: "bare", sources: ["a"], targets: ["b"] },
    ],
  });
  assert.deepEqual(routes.e.points, [
    { x: 140, y: 80 },
    { x: 120, y: 80 },
    { x: 120, y: 50 },
    { x: 100, y: 50 },
  ]);
  assert.deepEqual(routes.e.label, { x: 125, y: 55, w: 40, h: 14 });
  assert.equal(routes.bare, undefined);
});

test("fitRoute snaps a route to its handles, and gives up on a moved end", () => {
  const pts = [
    { x: 100, y: 10 },
    { x: 50, y: 10 },
    { x: 50, y: 40 },
    { x: 0, y: 40 },
  ];
  assert.deepEqual(fitRoute(pts, { x: 101, y: 11 }, { x: -1, y: 41 }), [
    { x: 101, y: 11 },
    { x: 50, y: 11 },
    { x: 50, y: 41 },
    { x: -1, y: 41 },
  ]);
  assert.equal(fitRoute(pts, { x: 300, y: 10 }, { x: 0, y: 40 }), undefined);
  const d = roundPath(pts);
  assert.ok(d.startsWith("M 100 10") && d.endsWith("L 0 40"));
  assert.equal(d.match(/Q/g)?.length, 2);
});

test("Show hidden does not change the label of a box edge to a PR that shows only for a hidden edge", async () => {
  const dep = { module: "m", version: "v" };
  const g: Graph = {
    me: "me",
    repos: ["s", "t", "r", "q"].map((id) => ({ id, name: id })),
    stacks: [],
    prs: [pr("s", 1, "mine"), pr("t", 1, "mine"), pr("t", 2, "reached"), pr("q", 1, "mine")],
    edges: [
      { from: "t#1", to: "s#1", kind: "exact", ...dep },
      { from: "q#1", to: "t#1", kind: "exact", ...dep },
      { from: "t#2", to: "s#1", kind: "exact", ...dep },
      { from: "r", to: "s#1", kind: "repo", bumped: true, ...dep },
      { from: "r", to: "t#1", kind: "repo", ...dep },
      { from: "r", to: "t#2", kind: "repo", ...dep },
    ],
    edits: { manual: [], hidden: [{ from: "t#2", to: "s#1", kind: "exact" }], places: {} },
  };
  const off = filterGraph(g, withDeps);
  const on = filterGraph(g, { ...withDeps, showHidden: true });
  assert.deepEqual(on.extra, ["t#2"]);
  const bundle = on.edges.find((e) => e.id === "repo:r->t")!;
  assert.equal(bundle.members?.length, 2);
  assert.equal(noteOf(bundle, new Set(on.extra)), noteOf(off.edges.find((e) => e.id === "repo:r->t")!, new Set(off.extra)));
  assert.deepEqual(elkGraph(on), elkGraph(off));

  const a = await layout(off, {});
  const b = new Map((await layout(on, {})).nodes.map((n) => [n.id, n]));
  // Box t grows to hold t#2 below its other card. Nothing else changes.
  for (const n of a.nodes) {
    const m = b.get(n.id)!;
    assert.deepEqual([m.x, m.y, m.ports], [n.x, n.y, n.ports], n.id);
    if (n.id !== "t") assert.deepEqual([m.w, m.h], [n.w, n.h], n.id);
  }
});

// o/app#101..104 are a stack of four. #104 is idle. lib#5 changes the
// module that #102 and #103 use, and #101's body says that #102 waits on it.
function stackFixture(): Graph {
  const sid = "o/app#stack-9";
  const at = (n: number, position: number): PRNode => ({ ...pr("o/app", n, "mine"), stack: { id: sid, position, size: 4 } });
  const dep = { module: "github.com/o/lib", version: "v0.0.0-x" };
  return {
    me: "me",
    repos: ["o/app", "o/lib", "o/other"].map((id) => ({ id, name: id })),
    stacks: [{ id: sid, repo: "o/app", number: 9, size: 4 }],
    // The server sorts by number, and the stack order differs from it here.
    prs: [at(101, 2), at(102, 1), at(103, 3), { ...at(104, 4), idle: true }, pr("o/lib", 5, "mine"), pr("o/other", 7, "snapshot")],
    edges: [
      { from: "o/lib#5", to: "o/app#103", kind: "exact", ...dep },
      { from: "o/lib#5", to: "o/app#101", kind: "exact", ...dep },
      { from: "o/app#102", to: "o/app#101", kind: "body", waits: true, quote: "Needs #102", module: "", version: "" },
    ],
    edits: { manual: [{ from: "o/app#103", to: "o/other#7" }], hidden: [], places: {} },
  };
}

const SID = "o/app#stack-9";
const fanOut = new Set([SID]);

test("a stack holds its shown PRs, bottom first, and its header counts the whole stack", () => {
  const v = filterGraph(stackFixture(), defaultToggles);
  assert.deepEqual(v.stacks, [
    { id: SID, repo: "o/app", number: 9, size: 4, members: ["o/app#102", "o/app#101", "o/app#103"], folded: true, head: "3 shown of 4" },
  ]);
  const fanned = filterGraph(stackFixture(), defaultToggles, fanOut).stacks[0];
  assert.equal(fanned.folded, false);
  assert.equal(fanned.head, "3 shown of 4");

  // When the bottom PR does not show, the next one is on top.
  const g = stackFixture();
  g.prs.find((p) => p.id === "o/app#102")!.idle = true;
  const top = filterGraph(g, defaultToggles).stacks[0];
  assert.deepEqual(top.members, ["o/app#101", "o/app#103"]);
  assert.equal(top.head, "2 shown of 4");

  // A whole stack names the place of its top card, or counts its PRs.
  const mine: Toggles = { ...defaultToggles, scope: "mine", showIdle: true };
  assert.equal(filterGraph(stackFixture(), mine).stacks[0].head, "1 of 4");
  assert.equal(filterGraph(stackFixture(), mine, fanOut).stacks[0].head, "4 PRs");
});

test("an edge to a folded stack ends on the stack, with a label that names its PRs", () => {
  const v = filterGraph(stackFixture(), defaultToggles);
  assert.deepEqual(ids(v), ["exact:o/lib#5->o/app#stack-9", "manual:o/app#stack-9->o/other#7"]);
  const lib = v.edges.find((e) => e.kind === "exact")!;
  assert.equal(lib.to, SID);
  assert.deepEqual(lib.under?.map((u) => u.to), ["o/app#103", "o/app#101"]);
  assert.equal(noteOf(lib), "#101, #103");
  assert.equal(lib.tip, "#101 PR 101\n#103 PR 103");
  assert.equal(noteOf(v.edges.find((e) => e.kind === "manual")!), "#103");
  assert.deepEqual(elkGraph(v).edges?.find((e) => e.id === lib.id)?.labels?.[0].text, "#101, #103");
});

test("an edge to a fanned stack goes back to its card, and stack edges join the cards", () => {
  const v = filterGraph(stackFixture(), defaultToggles, fanOut);
  // #101's body waits on #102, the card under it: the body edge and the
  // stack edge make one arrow, in the style of the body edge.
  assert.deepEqual(ids(v), [
    "body:o/app#102->o/app#101",
    "exact:o/lib#5->o/app#101",
    "exact:o/lib#5->o/app#103",
    "manual:o/app#103->o/other#7",
    "stack:o/app#101->o/app#103",
  ]);
  const body = v.edges.find((e) => e.kind === "body")!;
  assert.deepEqual(body.parts?.map((p) => p.id), ["body:o/app#102->o/app#101", "stack:o/app#102->o/app#101"]);
  assert.deepEqual(removeEdits(body), [{ op: "hide_edge", from: "o/app#102", to: "o/app#101", kind: "body" }]);
  assert.ok(v.edges.every((e) => !e.under && !e.note));
  // ELK sees the stack as one node, so the edges inside it do not go to ELK.
  assert.deepEqual(elkGraph(v).edges?.map((e) => e.id).sort(), [
    "exact:o/lib#5->o/app#101",
    "exact:o/lib#5->o/app#103",
    "manual:o/app#103->o/other#7",
  ]);
});

test("a delete on a folded edge hides or deletes each PR edge under it", () => {
  const g = stackFixture();
  const v = filterGraph(g, defaultToggles);
  const lib = v.edges.find((e) => e.kind === "exact")!;
  assert.deepEqual(removeEdits(lib), [
    { op: "hide_edge", from: "o/lib#5", to: "o/app#103", kind: "exact" },
    { op: "hide_edge", from: "o/lib#5", to: "o/app#101", kind: "exact" },
  ]);
  assert.deepEqual(removeEdits(v.edges.find((e) => e.kind === "manual")!), [
    { op: "delete_edge", from: "o/app#103", to: "o/other#7" },
  ]);

  g.edits.hidden = autoEdges(lib);
  const shown = filterGraph(g, { ...defaultToggles, showHidden: true });
  const hidden = shown.edges.find((e) => e.id === "exact:o/lib#5->o/app#stack-9:hidden")!;
  assert.equal(hidden.hidden, true);
  assert.equal(noteOf(hidden), "");
  assert.deepEqual(unhideEdits(hidden).map((e) => e.op), ["unhide_edge", "unhide_edge"]);
});

test("a folded stack shows its top card, and a fanned one a column with routes to the cards", async () => {
  const g = stackFixture();
  // A place from before the stack, and a place of the stack in its box.
  g.edits.places = { "o/app#101": { parent: "o/app", x: 500, y: 500 }, [SID]: { parent: "o/app", x: 40, y: 60 } };

  const folded = await nodesOf(filterGraph(g, defaultToggles), g.edits.places);
  const inStack = folded.filter((n) => n.parent === SID);
  assert.deepEqual(inStack.map((n) => n.id), ["o/app#102"]);
  const stack = folded.find((n) => n.id === SID)!;
  assert.deepEqual([stack.parent, stack.x, stack.y], ["o/app", 40, 60]);
  assert.ok(folded.findIndex((n) => n.id === SID) < folded.findIndex((n) => n.id === "o/app#102"), "the stack comes before its card");

  const v = filterGraph(g, defaultToggles, fanOut);
  const { nodes, routes } = await layout(v, {});
  const at = new Map(nodes.map((n) => [n.id, n]));
  const col = ["o/app#102", "o/app#101", "o/app#103"].map((id) => at.get(id)!);
  assert.ok(col.every((c) => c.parent === SID && c.x === col[0].x));
  assert.ok(col[0].y < col[1].y && col[1].y < col[2].y, "the bottom PR is first");
  const s = at.get(SID)!;
  const app = at.get("o/app")!;
  assert.ok(s.h >= col[2].y + col[2].h, "the stack holds its column");

  // The edge from lib#5 ends on the right side of card #103, level with its port.
  const e = "exact:o/lib#5->o/app#103";
  const end = routes[e].points.at(-1)!;
  const card = col[2];
  assert.ok(Math.abs(end.x - (app.x + s.x + card.x + card.w)) <= 1, `${end.x}`);
  assert.ok(Math.abs(end.y - (app.y + s.y + card.y + card.ports![inPort(e)])) <= 1, `${end.y}`);
});

test("with Show hidden, a fanned stack holds a card of a hidden edge, and does not overlap the cards below it", async () => {
  const g = stackFixture();
  g.prs.push(pr("o/app", 200, "mine"), pr("o/app", 201, "mine"));
  g.edges.push(
    { from: "o/lib#5", to: "o/app#200", kind: "exact", module: "m", version: "v" },
    { from: "o/lib#5", to: "o/app#201", kind: "exact", module: "m", version: "v" },
  );
  g.edits.hidden = [{ from: "o/lib#5", to: "o/app#103", kind: "exact" }];
  g.edits.manual = [];
  const v = filterGraph(g, { ...defaultToggles, showHidden: true }, fanOut);
  assert.deepEqual(v.stacks[0].members, ["o/app#102", "o/app#101", "o/app#103"]);
  assert.ok(v.extra.includes("o/app#103"));
  const nodes = await nodesOf(v, {});
  const s = nodes.find((n) => n.id === SID)!;
  const last = nodes.find((n) => n.id === "o/app#103")!;
  assert.equal(last.parent, SID);
  assert.ok(last.y + last.h <= s.h, "the stack holds its last card");
  const meets = (a: Laid, b: Laid) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  for (const n of nodes.filter((n) => n.parent === "o/app" && n.id !== SID)) assert.ok(!meets(s, n), `the stack overlaps ${n.id}`);
});

test("a drag of cards in two stacks moves each stack by its own card's distance, with one move per stack", () => {
  const start: PileStart = {
    cards: new Map([
      ["a#1", { stack: "a#stack-1", at: { x: 8, y: 26 } }],
      ["a#2", { stack: "a#stack-1", at: { x: 8, y: 126 } }],
      ["b#1", { stack: "b#stack-2", at: { x: 8, y: 126 } }],
    ]),
    stacks: new Map([
      ["a#stack-1", { x: 100, y: 50 }],
      ["b#stack-2", { x: 300, y: 400 }],
    ]),
  };
  const moves = pileMoves(start, [
    { id: "a#1", position: { x: 18, y: 46 } },
    { id: "a#2", position: { x: 18, y: 146 } },
    { id: "b#1", position: { x: 18, y: 146 } },
    { id: "c#9", position: { x: 1, y: 2 } },
  ]);
  assert.deepEqual(moves, [
    { id: "a#stack-1", position: { x: 110, y: 70 } },
    { id: "b#stack-2", position: { x: 310, y: 420 } },
    { id: "c#9", position: { x: 1, y: 2 } },
  ]);
  // At drag stop the cards have no position: one move goes out for each stack.
  assert.deepEqual(pileMoves(start, [{ id: "a#1" }, { id: "a#2" }, { id: "b#1" }]).map((m) => m.id), ["a#stack-1", "b#stack-2"]);
});

test("the page forgets the fanned stacks that the graph no longer has", () => {
  const kept = pruneFanned(new Set([SID, "o/app#stack-1"]), stackFixture());
  assert.deepEqual([...kept], [SID]);
});

test("with Show hidden, a folded stack can unhide a hidden edge between its members", () => {
  const g = stackFixture();
  g.edits.hidden = [{ from: "o/app#102", to: "o/app#101", kind: "body" }];
  assert.equal(filterGraph(g, defaultToggles).stacks[0].inner, undefined);
  const s = filterGraph(g, { ...defaultToggles, showHidden: true }).stacks[0];
  assert.equal(s.inner?.note, "#102 → #101");
  assert.deepEqual(unhideEdits(s.inner!), [{ op: "unhide_edge", from: "o/app#102", to: "o/app#101", kind: "body" }]);
  // Fanned, the hidden edge shows between the cards, as before.
  assert.ok(ids(filterGraph(g, { ...defaultToggles, showHidden: true }, fanOut)).includes("body:o/app#102->o/app#101"));
});

// fanFixture lays out the stack fixture folded, with card #200 under the
// pile in its box, and box o/other right under box o/app.
async function fanFixture(): Promise<{ g: Graph; folded: Placed }> {
  const g = stackFixture();
  g.prs.push(pr("o/app", 200, "mine"));
  g.edges.push({ from: "o/lib#5", to: "o/app#200", kind: "exact", module: "m", version: "v" });
  const view = filterGraph(g, defaultToggles);
  const { nodes, routes } = await layout(view, {});
  const at = new Map(nodes.map((n) => [n.id, n]));
  const app = at.get("o/app")!;
  const pile = at.get(SID)!;
  const card = at.get("o/app#200")!;
  Object.assign(card, { x: pile.x, y: pile.y + pile.h + 16 });
  app.h = Math.max(app.h, card.y + card.h + PAD);
  const other = at.get("o/other")!;
  Object.assign(other, { x: app.x + 20, y: app.y + app.h + 10 });
  // Box o/lib stays beside o/app.
  const lib = at.get("o/lib")!;
  lib.x = Math.max(lib.x, app.x + app.w + 100);
  // The routes from lib#5 start at its new place, and the one to #200 ends at its new place.
  const libAbs = absPlaces(nodes).get("o/lib#5")!;
  const cardAbs = absPlaces(nodes).get("o/app#200")!;
  for (const [id, r] of Object.entries(routes)) {
    const e = view.edges.find((e) => e.id === id)!;
    if (e.from !== "o/lib#5") continue;
    const s = { x: libAbs.x, y: libAbs.y + nodes.find((n) => n.id === "o/lib#5")!.ports![outPort(id)] };
    if (e.to === "o/app#200") {
      // A route as ELK draws it: level out of lib#5, down between the boxes, and level into #200.
      const t = { x: cardAbs.x + card.w, y: cardAbs.y + card.ports![inPort(id)] };
      const x = (app.x + app.w + libAbs.x) / 2;
      routes[id] = { points: [s, { x, y: s.y }, { x, y: t.y }, t] };
    } else routes[id] = { points: bendEnd([...r.points].reverse(), s, -1).reverse() };
  }
  return { g, folded: { view, nodes, routes } };
}

const absPlaces = (nodes: Laid[]) => {
  const abs = new Map<string, { x: number; y: number }>();
  for (const n of nodes) {
    const p = n.parent === undefined ? { x: 0, y: 0 } : abs.get(n.parent)!;
    abs.set(n.id, { x: p.x + n.x, y: p.y + n.y });
  }
  return abs;
};

test("a fan grows the pile down, and moves only the nodes below it", async () => {
  const { g, folded } = await fanFixture();
  const fanned = refit(folded, filterGraph(g, defaultToggles, fanOut), {});
  const before = absPlaces(folded.nodes);
  const after = absPlaces(fanned.nodes);
  const was = new Map(folded.nodes.map((n) => [n.id, n]));
  const now = new Map(fanned.nodes.map((n) => [n.id, n]));
  const d = now.get(SID)!.h - was.get(SID)!.h;
  assert.ok(d > 0);
  assert.deepEqual(now.get(SID)!.y, was.get(SID)!.y, "the pile keeps its top");
  assert.equal(now.get("o/app#200")!.y, was.get("o/app#200")!.y + d, "a card under the pile moves down by as much");
  assert.equal(now.get("o/app")!.h, was.get("o/app")!.h + d, "the box grows by as much");
  assert.equal(now.get("o/other")!.y, was.get("o/other")!.y + d, "a box under the box moves down by as much");
  const below = new Set(["o/app#200", "o/other", "o/other#7"]);
  for (const [id, p] of before) {
    if (below.has(id) || id.startsWith("o/app#10")) continue;
    assert.deepEqual(after.get(id), p, `${id} keeps its place`);
  }
  // The column of cards, bottom first.
  assert.deepEqual(fanned.nodes.filter((n) => n.parent === SID).map((n) => n.id), ["o/app#102", "o/app#101", "o/app#103"]);

  // Fold again: the pile shrinks, and nothing moves up.
  const back = refit(fanned, filterGraph(g, defaultToggles), {});
  const again = new Map(back.nodes.map((n) => [n.id, n]));
  assert.equal(again.get(SID)!.h, was.get(SID)!.h);
  assert.equal(again.get(SID)!.w, now.get(SID)!.w, "a fold does not widen the pile");
  for (const [id, p] of absPlaces(fanned.nodes)) if (absPlaces(back.nodes).has(id)) assert.deepEqual(absPlaces(back.nodes).get(id), p, id);
  assert.deepEqual(back.nodes.filter((n) => n.parent === SID).map((n) => n.id), ["o/app#102"]);
});

// orthogonal says whether each segment of a route is level or upright.
const orthogonal = (points: { x: number; y: number }[]) =>
  points.slice(1).every((q, i) => Math.abs(q.x - points[i].x) < 0.5 || Math.abs(q.y - points[i].y) < 0.5);

test("after a fan, routes to moved ends bend their last leg to the new ports, and other routes stay", async () => {
  const { g, folded } = await fanFixture();
  const next = filterGraph(g, defaultToggles, fanOut);
  const fanned = refit(folded, next, {});
  const now = new Map(fanned.nodes.map((n) => [n.id, n]));
  const abs = absPlaces(fanned.nodes);
  const lib = folded.nodes.find((n) => n.id === "o/lib#5")!;
  const into = "exact:o/lib#5->o/app#103";
  const card = now.get("o/app#103")!;
  assert.ok(card.ports![inPort(into)] > 0 && card.ports![inPort(into)] < card.h, "the card has a port for its edge");
  // At lib#5 the edge takes the port of the folded edge that it came from.
  assert.equal(now.get("o/lib#5")!.ports![outPort(into)], lib.ports![outPort("exact:o/lib#5->o/app#stack-9")]);

  const end = (id: string, to: string) => ({ x: abs.get(to)!.x + now.get(to)!.w, y: abs.get(to)!.y + now.get(to)!.ports![inPort(id)] });
  for (const [id, to] of [
    [into, "o/app#103"],
    ["exact:o/lib#5->o/app#200", "o/app#200"],
  ]) {
    const r = fanned.routes[id];
    assert.ok(r, `${id} keeps a route`);
    assert.deepEqual(r.points.at(-1), end(id, to), `${id} ends on its new port`);
    assert.ok(orthogonal(r.points), `${id} stays orthogonal`);
    // The route keeps the start of the old route, at lib#5.
    const base = folded.routes[id] ?? folded.routes["exact:o/lib#5->o/app#stack-9"];
    assert.deepEqual(r.points[0], base.points[0]);
  }
  const moved = new Set(["o/app#200", "o/other", "o/other#7", ...next.stacks[0].members]);
  for (const [id, r] of Object.entries(fanned.routes)) {
    const e = next.edges.find((e) => e.id === id)!;
    if (!moved.has(e.from) && !moved.has(e.to) && e.to !== SID) assert.equal(r, folded.routes[id], `${id} keeps its route`);
  }
});

test("bendEnd keeps a route up to its last upright leg and runs level into the new end", () => {
  const pts = [
    { x: 300, y: 10 },
    { x: 200, y: 10 },
    { x: 200, y: 50 },
    { x: 100, y: 50 },
  ];
  assert.deepEqual(bendEnd(pts, { x: 100, y: 90 }, 1), [
    { x: 300, y: 10 },
    { x: 200, y: 10 },
    { x: 200, y: 90 },
    { x: 100, y: 90 },
  ]);
  // A straight route gets a new elbow next to the end.
  const bent = bendEnd([pts[0], { x: 100, y: 10 }], { x: 100, y: 60 }, 1);
  assert.ok(orthogonal(bent));
  assert.deepEqual(bent.at(-1), { x: 100, y: 60 });
});

test("a kept route that a grown pile now covers goes", async () => {
  const { g, folded } = await fanFixture();
  // Box o/other goes far to the right, so nothing pushes it, and lib#5 gets an edge to other#7.
  const other = folded.nodes.find((n) => n.id === "o/other")!;
  other.x += 2000;
  g.edits.manual.push({ from: "o/lib#5", to: "o/other#7" });
  const id = "manual:o/lib#5->o/other#7";
  const view = filterGraph(g, defaultToggles);
  const abs = absPlaces(folded.nodes);
  const lib = folded.nodes.find((n) => n.id === "o/lib#5")!;
  const card = folded.nodes.find((n) => n.id === "o/other#7")!;
  lib.ports = { ...lib.ports, [outPort(id)]: 10 };
  card.ports = { ...card.ports, [inPort(id)]: 10 };
  // The route runs under the folded pile, where the fanned pile will be.
  const pile = abs.get(SID)!;
  const y = pile.y + folded.nodes.find((n) => n.id === SID)!.h + 8;
  const s = { x: abs.get("o/lib#5")!.x, y: abs.get("o/lib#5")!.y + 10 };
  const t = { x: abs.get("o/other#7")!.x + card.w, y: abs.get("o/other#7")!.y + 10 };
  const x = pile.x - 30;
  const points = [s, { x, y: s.y }, { x, y }, { x: t.x + 20, y }, { x: t.x + 20, y: t.y }, t];
  const prev: Placed = { ...folded, view, routes: { ...folded.routes, [id]: { points } } };
  const kept = refit(prev, view, {});
  assert.ok(kept.routes[id], "a refit with no change keeps the route");
  const fanned = refit(prev, filterGraph(g, defaultToggles, fanOut), {});
  assert.equal(fanned.routes[id], undefined);
});

test("saved places apply once: a poll does not move back a node that a fan pushed down", async () => {
  const { g, folded } = await fanFixture();
  const c = folded.nodes.find((n) => n.id === "o/app#200")!;
  const o = folded.nodes.find((n) => n.id === "o/other")!;
  const places = { "o/app#200": { parent: "o/app", x: c.x, y: c.y }, "o/other": { parent: "", x: o.x, y: o.y } };
  const start: Placed = { ...folded, places };
  const fanned = refit(start, filterGraph(g, defaultToggles, fanOut), places);
  const poll = refit(fanned, filterGraph(structuredClone(g), defaultToggles, fanOut), places);
  for (const id of ["o/app#200", "o/other"]) {
    const f = fanned.nodes.find((n) => n.id === id)!;
    assert.ok(f.y > (id === "o/other" ? o.y : c.y), `${id} moved down`);
    assert.equal(poll.nodes.find((n) => n.id === id)!.y, f.y, `${id} stays down after a poll`);
  }
});

test("a push in a box carries on to the nodes under the nodes that it moved", async () => {
  const { g, folded } = await fanFixture();
  g.prs.push(pr("o/app", 201, "mine"));
  g.edges.push({ from: "o/lib#5", to: "o/app#201", kind: "exact", module: "m", version: "v" });
  const view = filterGraph(g, defaultToggles);
  const { nodes, routes } = await layout(view, {});
  const at = new Map(nodes.map((n) => [n.id, n]));
  const pile = at.get(SID)!;
  // #200 is under the pile. #201 is under #200, but beside the pile.
  Object.assign(at.get("o/app#200")!, { x: pile.x + 200, y: pile.y + pile.h + 16 });
  Object.assign(at.get("o/app#201")!, { x: pile.x + 420, y: pile.y + pile.h + 16 + 80 });
  const app = at.get("o/app")!;
  app.w = Math.max(app.w, pile.x + 420 + 260 + PAD);
  app.h = Math.max(app.h, pile.y + pile.h + 16 + 80 + 76 + PAD);
  for (const n of nodes) if (n.parent === undefined && n.id !== "o/app") n.x = Math.max(n.x, app.x + app.w + 100);
  const f = new Map(refit({ view, nodes, routes }, filterGraph(g, defaultToggles, fanOut), {}).nodes.map((n) => [n.id, n]));
  const a = f.get("o/app#200")!;
  const b = f.get("o/app#201")!;
  assert.ok(a.y > at.get("o/app#200")!.y, "#200 moved down");
  assert.ok(b.y >= a.y + a.h, "#201 moved down out of its way");
  void folded;
});

test("a fold spreads the box's ports over the box when the box shrinks", async () => {
  const { g } = await fanFixture();
  const view = filterGraph(g, defaultToggles, fanOut);
  const { nodes, routes } = await layout(view, {});
  const app = nodes.find((n) => n.id === "o/app")!;
  // Give the box a port low on its side, as ELK does for a tall box.
  app.ports = { ...app.ports, "in:x": app.h - 20 };
  const folded = refit({ view, nodes, routes }, filterGraph(g, defaultToggles), {});
  const box = folded.nodes.find((n) => n.id === "o/app")!;
  assert.ok(box.h < app.h, "the box shrank");
  assert.ok(Object.values(box.ports!).every((y) => y <= box.h - PAD), "each port is on the box");
});

test("a fan, a drag and a poll do not change the layout key; a new PR does", () => {
  const g = stackFixture();
  const k = layoutKey(g, defaultToggles);
  assert.equal(layoutKey({ ...g, edits: { ...g.edits, places: { [SID]: { parent: "o/app", x: 1, y: 2 } } } }, defaultToggles), k);
  assert.equal(layoutKey(structuredClone(g), defaultToggles), k);
  g.prs.push(pr("o/app", 300, "mine"));
  g.edges.push({ from: "o/lib#5", to: "o/app#300", kind: "exact", module: "m", version: "v" });
  assert.notEqual(layoutKey(g, defaultToggles), k);
});

test("refit puts a dragged node at its saved place, and moves no other node up or sideways", async () => {
  const { g, folded } = await fanFixture();
  const places = { "o/app#200": { parent: "o/app", x: 400, y: 300 } };
  const moved = refit(folded, filterGraph(g, defaultToggles), places);
  const was = new Map(folded.nodes.map((n) => [n.id, n]));
  for (const n of moved.nodes) {
    if (n.id === "o/app#200") assert.deepEqual([n.x, n.y], [400, 300]);
    else if (n.id === "o/other") assert.ok(n.y >= was.get(n.id)!.y && n.x === was.get(n.id)!.x, "the grown box pushes the box under it down");
    else if (n.id !== "o/app") assert.deepEqual([n.x, n.y], [was.get(n.id)!.x, was.get(n.id)!.y], n.id);
  }
  assert.ok(moved.nodes.find((n) => n.id === "o/app")!.w >= 400 + 260, "the box fits the card");
});

test("the default view drops a repo box that only repo edges bring in, and Show repo deps brings it back", () => {
  const g = linkedFixture();
  const quiet = filterGraph(g, defaultToggles);
  // sio/nex has a card that a PR edge reaches, so it stays.
  assert.deepEqual(quiet.repos.map((r) => r.id), ["ce/nex", "sio/nex"]);
  assert.deepEqual(ids(quiet), ["likely:sio/nex#529->ce/nex#227"]);
  assert.ok(quiet.repos.every((r) => quiet.prs.some((p) => p.repo === r.id)), "each box has a card");

  const deps = filterGraph(g, withDeps);
  assert.deepEqual(deps.repos.map((r) => r.id), ["ce/nex", "sio/nex", "sio/podman"]);
  assert.deepEqual(ids(deps), ["likely:sio/nex#529->ce/nex#227", "repo:sio/podman->ce/nex"]);
  assert.equal(noteOf(deps.edges.find((e) => e.kind === "repo")!), "#227");

  // The other scopes keep their repo edges.
  assert.ok(ids(filterGraph(g, t({ scope: "mine" }))).includes("repo:sio/podman->ce/nex"));
  assert.notEqual(layoutKey(g, withDeps), layoutKey(g, defaultToggles));
});

test("a pile maps its edges as before when repo edges are off, and a repo edge to it names the bumping PR", () => {
  const g = stackFixture();
  g.repos.push({ id: "o/dep", name: "o/dep" });
  g.edges.push(
    { from: "o/dep", to: "o/app#101", kind: "repo", module: "github.com/o/dep", version: "v2", bumped: true },
    { from: "o/dep", to: "o/app#102", kind: "repo", module: "github.com/o/dep", version: "v1" },
  );
  const quiet = filterGraph(g, defaultToggles);
  assert.ok(!quiet.repos.some((r) => r.id === "o/dep"));
  assert.deepEqual(ids(quiet), ["exact:o/lib#5->o/app#stack-9", "manual:o/app#stack-9->o/other#7"]);
  assert.equal(noteOf(quiet.edges[0]), "#101, #103");

  const deps = filterGraph(g, withDeps);
  const repo = deps.edges.find((e) => e.id === "repo:o/dep->o/app")!;
  assert.deepEqual(repo.members?.map((m) => m.pr), ["o/app#101", "o/app#102"]);
  assert.equal(noteOf(repo), "#101");
  assert.ok(ids(deps).includes("exact:o/lib#5->o/app#stack-9"));
});

test("with Exact only, a bumped repo edge stands for the likely edge that the mapping drops, without Show repo deps", () => {
  const g = linkedFixture();
  const v = filterGraph(g, { ...defaultToggles, mapping: "exact" });
  assert.deepEqual(v.prs.map((p) => p.id), ["ce/nex#227"]);
  assert.deepEqual(ids(v), ["repo:sio/nex->ce/nex"]);
  assert.equal(noteOf(v.edges[0]), "#227");
});

test("Show repo deps applies only with scope linked and a mapping other than repo", () => {
  assert.equal(repoDepsApplies(defaultToggles), true);
  assert.equal(repoDepsApplies({ ...defaultToggles, mapping: "exact" }), true);
  assert.equal(repoDepsApplies({ ...defaultToggles, mapping: "repo" }), false);
  assert.equal(repoDepsApplies({ ...defaultToggles, scope: "mine" }), false);
});

test("a saved place goes on after ELK: a route to a moved node bends to it, and its label moves with it", async () => {
  const g = stackFixture();
  const v = filterGraph(g, defaultToggles);
  const base = await layout(v, {});
  const pile = base.nodes.find((n) => n.id === SID)!;
  const moved = await layout(v, { [SID]: { parent: "o/app", x: pile.x, y: pile.y + 150 } });
  const at = absPlaces(moved.nodes);
  const s = moved.nodes.find((n) => n.id === SID)!;
  assert.equal(s.y, pile.y + 150);
  const id = "exact:o/lib#5->o/app#stack-9";
  const r = moved.routes[id];
  assert.ok(r, "the route bends, so the page does not draw a curve");
  assert.deepEqual(r.points.at(-1), { x: at.get(SID)!.x + s.w, y: at.get(SID)!.y + s.ports![inPort(id)] });
  assert.ok(orthogonal(r.points));
  const l = r.label!;
  assert.ok(
    r.points.some((p, i) => i > 0 && Math.abs(p.y - r.points[i - 1].y) < 0.5 && Math.abs(p.y - (l.y + l.h + 2)) < 0.5),
    "the label sits just above the route",
  );
});

test("a bent route that would run through its own end nodes goes, and the page draws a curve", async () => {
  const deps = ["d/a", "d/b"];
  const g: Graph = {
    me: "me",
    repos: [{ id: "t/app", name: "t/app" }, ...deps.map((id) => ({ id, name: id }))],
    stacks: [],
    prs: [pr("t/app", 1, "mine")],
    edges: deps.map((from) => ({ from, to: "t/app#1", kind: "repo" as const, module: from, version: "v1", bumped: true })),
    edits: { manual: [], hidden: [], places: {} },
  };
  const v = filterGraph(g, withDeps);
  assert.ok((await layout(v, {})).routes["repo:d/a->t/app"]);
  // Box d/a goes far to the left of t/app, which depends on it. A bend would
  // run level through t/app into its right side.
  const l = await layout(v, { "d/a": { parent: "", x: -900, y: 600 } });
  assert.equal(l.routes["repo:d/a->t/app"], undefined);
  assert.ok(l.routes["repo:d/b->t/app"], "the other route stays");
});

test("a mention PR shows only with Show mentions, in every scope", () => {
  const g = bodyFixture();
  g.prs.push(pr("x/y", 1, "reached"));
  g.repos.push({ id: "x/y", name: "x/y" });
  g.edges.push({ from: "x/y#1", to: "ce/cp#5098", kind: "body", quote: "See x/y#1.", module: "", version: "" });
  for (const scope of ["linked", "mine", "reach", "all"] as const) {
    const off = filterGraph(g, { ...defaultToggles, scope });
    assert.ok(!off.prs.some((p) => p.id === "x/y#1"), scope);
    assert.ok(!off.repos.some((r) => r.id === "x/y"), scope);
  }
  for (const scope of ["linked", "reach", "all"] as const) {
    assert.ok(filterGraph(g, { ...defaultToggles, scope, mentions: true }).prs.some((p) => p.id === "x/y#1"), scope);
  }
  // A hidden mention brings its PR back only with Show hidden.
  g.edits.hidden = [{ from: "x/y#1", to: "ce/cp#5098", kind: "body" }];
  const all = { ...defaultToggles, scope: "all" as const, mentions: true };
  assert.ok(!filterGraph(g, all).prs.some((p) => p.id === "x/y#1"));
  assert.deepEqual(filterGraph(g, { ...all, showHidden: true }).extra.includes("x/y#1"), true);
});

test("cycleEdges marks the edges on a cycle, and no edge of a chain", () => {
  const e = (from: string, to: string, kind: ViewEdge["kind"] = "exact", hidden = false): ViewEdge => ({ id: `${kind}:${from}->${to}`, from, to, kind, hidden });
  const view = (edges: ViewEdge[]): View => ({ repos: [], prs: [], edges, stacks: [], extra: [] });
  assert.deepEqual([...cycleEdges(view([e("a", "b"), e("b", "c"), e("a", "c")]))], []);
  assert.deepEqual([...cycleEdges(view([e("a", "b"), e("b", "c"), { ...e("c", "a", "body"), waits: true }, e("c", "d")]))].sort(), [
    "body:c->a",
    "exact:a->b",
    "exact:b->c",
  ]);
  // "Needs b" in a, and "Follow-up: a" in b: the mention sets no merge order.
  const waits: ViewEdge = { ...e("b", "a", "body"), waits: true };
  const mention: ViewEdge = { ...e("a", "b", "body"), waits: false };
  assert.deepEqual([...cycleEdges(view([waits, mention]))], []);
  assert.deepEqual([...cycleEdges(view([waits, { ...mention, id: "pile", under: [mention] }]))], []);
  assert.deepEqual([...cycleEdges(view([waits, { ...mention, waits: true }]))].sort(), ["body:a->b", "body:b->a"]);
  // A hidden edge does not close a cycle.
  assert.deepEqual([...cycleEdges(view([e("a", "b"), e("b", "a", "exact", true)]))], []);

  // #102 is the bottom of the stack, so #101 waits on it. A manual edge
  // that makes #102 wait on #103 closes a cycle through the stack's order.
  const g = stackFixture();
  g.edits.manual.push({ from: "o/app#103", to: "o/app#102" });
  const fanned = filterGraph(g, defaultToggles, fanOut);
  assert.deepEqual([...cycleEdges(fanned)].sort(), [
    "body:o/app#102->o/app#101",
    "manual:o/app#103->o/app#102",
    "stack:o/app#101->o/app#103",
  ]);
  // A folded pile drops the edges inside it, so no drawn edge is on the cycle.
  assert.deepEqual([...cycleEdges(filterGraph(g, defaultToggles))], []);

  // A pile does not make a cycle that its PRs do not have: lib#5 feeds
  // #101, and #102, below it, waits on nothing that lib#5 reaches.
  const h = stackFixture();
  h.edits.manual.push({ from: "o/app#102", to: "o/lib#5" });
  assert.deepEqual([...cycleEdges(filterGraph(h, defaultToggles))], []);
  h.edits.manual.push({ from: "o/app#103", to: "o/lib#5" });
  assert.deepEqual([...cycleEdges(filterGraph(h, defaultToggles))].sort(), [
    "exact:o/lib#5->o/app#stack-9",
    "manual:o/app#stack-9->o/lib#5",
  ]);
});

test("undoEdits reverts the edits of a delete, and applyEdit makes them as the server does", () => {
  const g = stackFixture();
  const v = filterGraph(g, defaultToggles);
  const lib = v.edges.find((e) => e.kind === "exact")!;
  const del = removeEdits(lib);
  assert.deepEqual(undoEdits(del), [
    { op: "unhide_edge", from: "o/lib#5", to: "o/app#101", kind: "exact" },
    { op: "unhide_edge", from: "o/lib#5", to: "o/app#103", kind: "exact" },
  ]);
  const manual = removeEdits(v.edges.find((e) => e.kind === "manual")!);
  assert.deepEqual(undoEdits(manual), [{ op: "add_edge", from: "o/app#103", to: "o/other#7" }]);

  const before = g.edits;
  const after = [...del, ...manual].reduce(applyEdit, before);
  assert.equal(after.hidden.length, 2);
  assert.equal(after.manual.length, 0);
  assert.deepEqual(undoEdits([...del, ...manual]).reduce(applyEdit, after), before);
  assert.equal(applyEdit(after, del[0]), after);
});

test("parseToggles keeps good fields and drops bad ones", () => {
  assert.deepEqual(parseToggles(null), defaultToggles);
  assert.deepEqual(parseToggles("{bad"), defaultToggles);
  assert.deepEqual(parseToggles("[1]"), defaultToggles);
  assert.deepEqual(parseToggles('"linked"'), defaultToggles);
  const all: Toggles = { scope: "reach", mapping: "exact", showHidden: true, showIdle: true, mentions: true, repoDeps: true };
  assert.deepEqual(parseToggles(JSON.stringify(all)), all);
  assert.deepEqual(parseToggles('{"scope":"nope","mapping":"repo","showIdle":"yes","mentions":true,"extra":1}'), {
    ...defaultToggles,
    mapping: "repo",
    mentions: true,
  });
});

test("connectTargets offers the same kind, not the node itself or an edge that is there", () => {
  const g = fixture();
  g.edits.manual = [{ from: "nex/lib#3", to: "nex/app#8" }];
  const v = filterGraph(g, { ...defaultToggles, scope: "all" });
  const ids = [...v.repos.map((r) => r.id), ...v.prs.map((p) => p.id), "nex/app#stack-1"];
  const on = connectTargets(v, ids, "nex/app#8", "on", g.edits.manual);
  assert.deepEqual(on.map((t) => t.id), ["nex/app#7", "nex/lib#4", "nex/svc#9"]);
  assert.deepEqual(on[0], { id: "nex/app#7", kind: "pr", label: "nex/app#7", title: "PR 7", text: "nex/app#7 pr 7" });
  // The edge nex/lib#3 → nex/app#8 is there only in the "on" direction.
  assert.ok(connectTargets(v, ids, "nex/app#8", "for", g.edits.manual).some((t) => t.id === "nex/lib#3"));
  assert.ok(connectTargets(v, ids, "nex/lib#3", "on", g.edits.manual).some((t) => t.id === "nex/app#8"));
  assert.ok(!connectTargets(v, ids, "nex/lib#3", "for", g.edits.manual).some((t) => t.id === "nex/app#8"));

  const repos = connectTargets(v, ids, "nex/app", "for", []);
  assert.deepEqual(repos.map((t) => [t.id, t.text]), [["nex/lib", "nex/lib"], ["nex/svc", "nex/svc"]]);
  assert.deepEqual(connectTargets(v, ["nex/lib", "nex/app"], "nex/lib", "on", []).map((t) => t.text), ["nex/app nex/app"]);
  assert.deepEqual(connectTargets(v, ids, "nex/app#stack-1", "on", []), []);
  // A node that the canvas does not show is not a target.
  assert.deepEqual(connectTargets(v, ["nex/app#7"], "nex/app#8", "on", []).map((t) => t.id), ["nex/app#7"]);
});

test("edgeOf points from the dependency to the dependent", () => {
  assert.deepEqual(edgeOf("a#1", "b#2", "on"), { from: "b#2", to: "a#1" });
  assert.deepEqual(edgeOf("a#1", "b#2", "for"), { from: "a#1", to: "b#2" });
  assert.equal(nodeKind("o/r"), "repo");
  assert.equal(nodeKind("o/r#3"), "pr");
  assert.equal(nodeKind("o/r#stack-3"), "stack");
});

test("matchTargets matches each word and puts an exact number first", () => {
  const t = (repo: string, n: number, title: string) => {
    const label = `${repo}#${n}`;
    return { id: label, kind: "pr" as const, label, title, text: `${label} ${title}`.toLowerCase() };
  };
  const ts = [t("o/a", 112, "Fix the cache"), t("o/a", 12, "Add a flag"), t("o/b", 12, "Cache flag"), t("o/b", 3, "Docs")];
  assert.deepEqual(matchTargets(ts, ""), ts);
  assert.deepEqual(matchTargets(ts, "  CACHE ").map((x) => x.id), ["o/a#112", "o/b#12"]);
  assert.deepEqual(matchTargets(ts, "12").map((x) => x.id), ["o/a#12", "o/b#12", "o/a#112"]);
  assert.deepEqual(matchTargets(ts, "o/b #12").map((x) => x.id), ["o/b#12"]);
  assert.deepEqual(matchTargets(ts, "nothing"), []);
});

test("findNodes matches each word, and gives a hidden PR as its folded stack", () => {
  const v: View = {
    repos: [{ id: "o/a", name: "o/a" }],
    prs: [
      { ...pr("o/a", 1, "mine"), title: "Fix the cache", author: "ann" },
      { ...pr("o/a", 2, "mine"), title: "Add a flag" },
      { ...pr("o/a", 3, "mine"), title: "Cache flag" },
    ],
    stacks: [{ id: "o/a#stack-2", repo: "o/a", number: 2, size: 2, members: ["o/a#2", "o/a#3"], folded: true, head: "1 of 2" }],
    edges: [],
    extra: [],
  };
  const ids = ["o/a", "o/a#1", "o/a#stack-2", "o/a#2"];
  assert.deepEqual(findNodes(v, ids, " "), []);
  assert.deepEqual(findNodes(v, ids, "CACHE"), ["o/a#1", "o/a#stack-2"]);
  assert.deepEqual(findNodes(v, ids, "flag add"), ["o/a#2"]);
  assert.deepEqual(findNodes(v, ids, "ann"), ["o/a#1"]);
  assert.deepEqual(findNodes(v, ids, "#3"), ["o/a#stack-2"]);
  assert.deepEqual(findNodes(v, ids, "o/a"), ids);
});

test("tabOrder visits each node before its children, top to bottom, then left to right", () => {
  const order = tabOrder([
    { id: "b", x: 400, y: 0 },
    { id: "b#2", parent: "b", x: 10, y: 120 },
    { id: "b#1", parent: "b", x: 10, y: 40 },
    { id: "a", x: 0, y: 0 },
    { id: "c", x: 0, y: 300 },
    { id: "a#stack-1", parent: "a", x: 10, y: 40 },
    { id: "a#5", parent: "a#stack-1", x: 8, y: 26 },
    { id: "a#9", parent: "a", x: 300, y: 40 },
    { id: "lost", parent: "gone", x: 0, y: 100 },
  ]);
  assert.deepEqual(order, ["a", "a#stack-1", "a#5", "a#9", "b", "b#1", "b#2", "lost", "c"]);
});

test("hasManual finds a manual edge in either case, in its own direction only", () => {
  const manual = [{ from: "o/a#1", to: "o/b#2" }];
  assert.ok(hasManual(manual, "o/a#1", "o/b#2"));
  assert.ok(hasManual(manual, "O/A#1", "o/B#2"));
  assert.ok(!hasManual(manual, "o/b#2", "o/a#1"));
  assert.ok(!hasManual([], "o/a#1", "o/b#2"));
});

// sio/pc#21 and #23 are a stack, and ce/cp#5098 waits on it: its submodule
// pins #21's head, and its body says that it waits on #21.
function pileFixture(): Graph {
  const sid = "sio/pc#stack-1";
  const at = (n: number, position: number): PRNode => ({ ...pr("sio/pc", n, "mine"), stack: { id: sid, position, size: 2 } });
  const dep = { module: "go/plugin-sdk", version: "eeaafdba9cba" };
  return {
    me: "me",
    repos: ["ce/cp", "sio/pc"].map((id) => ({ id, name: id })),
    stacks: [{ id: sid, repo: "sio/pc", number: 1, size: 2 }],
    prs: [pr("ce/cp", 5098, "mine"), at(21, 1), at(23, 2)],
    edges: [
      { from: "sio/pc", to: "ce/cp#5098", kind: "repo", ...dep, bumped: true },
      { from: "sio/pc#21", to: "ce/cp#5098", kind: "exact", ...dep, bumped: true },
      { from: "sio/pc#21", to: "ce/cp#5098", kind: "body", module: "", version: "", waits: true, quote: "Waits on #21" },
    ],
    edits: { manual: [], hidden: [], places: {} },
  };
}
const PILE = "sio/pc#stack-1";
const CP = "ce/cp#5098";

test("three kinds of edges from a folded pile to one PR make one arrow in the exact style", () => {
  const v = filterGraph(pileFixture(), defaultToggles);
  const arrows = v.edges.filter((e) => e.from === PILE && e.to === CP);
  assert.equal(arrows.length, 1);
  const a = arrows[0];
  assert.equal(a.kind, "exact");
  assert.equal(a.id, `exact:${PILE}->${CP}`);
  assert.equal(noteOf(a), "#21");
  assert.deepEqual(a.parts?.map((p) => [p.kind, p.waits]), [["exact", undefined], ["body", true]]);
  assert.deepEqual(a.tip?.split("\n"), ["exact: #5098 pins #21's head", "waits: #5098's body says it waits on #21: “Waits on #21”", "#21 PR 21"]);
  assert.deepEqual(elkGraph(v).edges?.map((e) => [e.id, e.labels?.[0].text]), [[a.id, "#21"]]);

  // A mention from #23 as well is a third kind in the same arrow.
  const g = pileFixture();
  g.edges.push({ from: "sio/pc#23", to: CP, kind: "body", module: "", version: "", waits: false, quote: "See #23" });
  g.edges.push({ from: "sio/pc#23", to: CP, kind: "likely", module: "go/plugin-sdk", version: "eeaafdba9cba", bumped: true });
  const three = filterGraph(g, { ...defaultToggles, mentions: true }).edges;
  assert.deepEqual(three.map((e) => [e.id, e.parts?.map((p) => p.kind), noteOf(e)]), [[a.id, ["exact", "body"], "#21, #23"]]);

  // Without the exact edge, the body edge that waits is the strongest.
  g.edges = g.edges.filter((e) => e.kind !== "exact");
  const w = filterGraph(g, defaultToggles).edges;
  assert.deepEqual(w.map((e) => [e.id, e.waits, noteOf(e)]), [[`body:${PILE}->${CP}`, true, "#21, #23"]]);
});

const likely23 = { from: "sio/pc#23", to: CP, kind: "likely", module: "go/plugin-sdk", version: "eeaafdba9cba", bumped: true } as const;

test("an exact edge that shows drops the likely edge from another PR of its repo to the same PR", () => {
  const g = pileFixture();
  g.edges = g.edges.filter((e) => e.kind !== "body");
  g.edges.push(likely23);
  const v = filterGraph(g, defaultToggles);
  assert.deepEqual(v.edges.map((e) => [e.id, e.kind, noteOf(e), !!e.parts]), [[`exact:${PILE}->${CP}`, "exact", "#21", false]]);
  const f = filterGraph(g, defaultToggles, new Set([PILE]));
  assert.deepEqual(ids(f).filter((id) => !id.startsWith("stack:")), ["exact:sio/pc#21->ce/cp#5098"]);

  // A hidden exact edge does not drop it, and with Show hidden the two make one live arrow.
  g.edits.hidden = [{ from: "sio/pc#21", to: CP, kind: "exact" }];
  assert.deepEqual(filterGraph(g, defaultToggles).edges.map((e) => [e.id, noteOf(e)]), [[`likely:${PILE}->${CP}`, "#23"]]);
  const on = filterGraph(g, { ...defaultToggles, showHidden: true }).edges;
  assert.deepEqual(on.map((e) => [e.id, e.hidden, e.parts?.map((p) => [p.kind, p.hidden])]), [[`likely:${PILE}->${CP}`, false, [["likely", false], ["exact", true]]]]);
  assert.ok(on[0].tip?.includes("likely: #23 is your open PR in the repo that #5098 pins"));
});

test("an exact edge from an idle PR does not drop the likely edge while Show idle is off", () => {
  const g = pileFixture();
  g.edges = g.edges.filter((e) => e.kind !== "body");
  g.edges.push(likely23);
  g.prs.find((p) => p.id === "sio/pc#21")!.idle = true;
  assert.deepEqual(ids(filterGraph(g, defaultToggles)), [`likely:${PILE}->${CP}`]);
  assert.deepEqual(ids(filterGraph(g, { ...defaultToggles, showIdle: true })), [`exact:${PILE}->${CP}`]);
});

test("Hide does not show on a hidden edge: its parts are not live", () => {
  const g = pileFixture();
  g.edges = g.edges.filter((e) => e.kind !== "body");
  g.edits.hidden = [{ from: "sio/pc#21", to: CP, kind: "exact" }];
  const [e] = filterGraph(g, { ...defaultToggles, showHidden: true }).edges;
  assert.equal(e.hidden, true);
  assert.deepEqual(liveParts(e), []);
  assert.deepEqual(removeEdits(e), []);
  assert.deepEqual(unhideEdits(e), [{ op: "unhide_edge", from: "sio/pc#21", to: CP, kind: "exact" }]);
});

test("a fan of a pile with one arrow gives each new arrow the port of the arrow it came from", async () => {
  const g = pileFixture();
  g.edges.push({ from: "sio/pc#23", to: CP, kind: "body", module: "", version: "", waits: true, quote: "Waits on #23" });
  const view = filterGraph(g, defaultToggles);
  const folded: Placed = { view, ...(await layout(view, {})), places: {} };
  const fanned = refit(folded, filterGraph(g, defaultToggles, new Set([PILE])), {});
  const was = folded.nodes.find((n) => n.id === CP)!.ports![inPort(`exact:${PILE}->${CP}`)];
  const now = fanned.nodes.find((n) => n.id === CP)!.ports!;
  for (const id of ["exact:sio/pc#21->ce/cp#5098", "body:sio/pc#23->ce/cp#5098"]) {
    assert.equal(now[inPort(id)], was, id);
    assert.ok(fanned.routes[id], `${id} keeps a route`);
  }
});

test("a remove of an arrow hides or deletes each of its parts, and its undo brings them all back", () => {
  const g = pileFixture();
  g.edits.manual.push({ from: "sio/pc#21", to: CP });
  const v = filterGraph(g, defaultToggles);
  const a = v.edges.find((e) => e.to === CP)!;
  assert.equal(a.kind, "manual");
  assert.equal(a.parts?.length, 3);
  const es = removeEdits(a);
  assert.deepEqual(es, [
    { op: "delete_edge", from: "sio/pc#21", to: CP },
    { op: "hide_edge", from: "sio/pc#21", to: CP, kind: "exact" },
    { op: "hide_edge", from: "sio/pc#21", to: CP, kind: "body" },
  ]);
  const removed = es.reduce(applyEdit, g.edits);
  assert.deepEqual(filterGraph({ ...g, edits: removed }, defaultToggles).edges, []);
  const back = undoEdits(es).reduce(applyEdit, removed);
  assert.deepEqual(back.manual, g.edits.manual);
  assert.deepEqual(back.hidden, []);
  assert.deepEqual(filterGraph({ ...g, edits: back }, defaultToggles).edges.map((e) => e.parts?.map((p) => p.id)), [a.parts!.map((p) => p.id)]);
});

test("a hidden and a live edge between two nodes make one live arrow, and only hidden edges make a hidden one", () => {
  const g = pileFixture();
  g.edits.hidden = [{ from: "sio/pc#21", to: CP, kind: "body" }];
  const off = filterGraph(g, defaultToggles);
  assert.deepEqual(off.edges.map((e) => [e.id, e.hidden, !!e.parts]), [[`exact:${PILE}->${CP}`, false, false]]);

  const on = filterGraph(g, { ...defaultToggles, showHidden: true });
  assert.equal(on.edges.length, 1);
  const a = on.edges[0];
  assert.deepEqual([a.id, a.kind, a.hidden, noteOf(a)], [`exact:${PILE}->${CP}`, "exact", false, "#21"]);
  assert.ok(a.tip?.includes("waits: #5098's body says it waits on #21 (hidden): “Waits on #21”"));
  // Hide takes the live part, and Unhide the hidden one.
  assert.deepEqual(removeEdits(a), [{ op: "hide_edge", from: "sio/pc#21", to: CP, kind: "exact" }]);
  assert.deepEqual(unhideEdits(a), [{ op: "unhide_edge", from: "sio/pc#21", to: CP, kind: "body" }]);
  // Show hidden does not change what ELK lays out.
  assert.deepEqual(elkGraph(on).edges, elkGraph(off).edges);

  g.edits.hidden.push({ from: "sio/pc#21", to: CP, kind: "exact" });
  const all = filterGraph(g, { ...defaultToggles, showHidden: true });
  assert.deepEqual(all.edges.map((e) => [e.id, e.hidden, e.parts?.length]), [[`exact:${PILE}->${CP}:hidden`, true, 2]]);
  assert.deepEqual(unhideEdits(all.edges[0]).length, 2);
  assert.deepEqual(removeEdits(all.edges[0]), []);
});

test("an arrow counts for cycles only through its live parts that are not mentions", () => {
  const e = (from: string, to: string, kind: ViewEdge["kind"], more: Partial<ViewEdge> = {}): ViewEdge => ({ id: `${kind}:${from}->${to}`, from, to, kind, hidden: false, ...more });
  const view = (edges: ViewEdge[]): View => ({ repos: [], prs: [], edges, stacks: [], extra: [] });
  const waits = e("b", "a", "body", { waits: true });
  const mention = e("a", "b", "body", { waits: false });
  const likely = e("a", "b", "likely", { hidden: true });
  assert.deepEqual([...cycleEdges(view([waits, { ...mention, parts: [mention, likely] }]))], []);
  const live = { ...likely, hidden: false };
  assert.deepEqual([...cycleEdges(view([waits, { ...live, parts: [live, mention] }]))].sort(), ["body:b->a", "likely:a->b"]);
});

test("two edges in opposite directions between two nodes stay two arrows", () => {
  const g = pileFixture();
  g.edits.manual.push({ from: CP, to: "sio/pc#23" });
  const v = filterGraph(g, defaultToggles);
  assert.deepEqual(ids(v), [`exact:${PILE}->${CP}`, `manual:${CP}->${PILE}`]);
});
