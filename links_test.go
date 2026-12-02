package main

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

func linkList(ls []bodyLink) string {
	var out []string
	for _, l := range ls {
		s := l.id()
		if l.Waits {
			s += "+waits"
		}
		out = append(out, s)
	}
	return strings.Join(out, " ")
}

func TestParseLinksForms(t *testing.T) {
	body := "See nats-io/nats-server#123, https://github.com/Example-ORG/Platform/pull/7/files and #42.\n" +
		"Also [#43](https://github.com/own/repo/pull/43)."
	if got, want := linkList(parseLinks(body, "Own/Repo", 1)), "nats-io/nats-server#123 example-org/platform#7 own/repo#42 own/repo#43"; got != want {
		t.Errorf("links %q, want %q", got, want)
	}
}

func TestParseLinksSkips(t *testing.T) {
	cases := map[string]string{
		"fenced code":   "Text.\n```\nneeds a/b#1\n```\n",
		"tilde fence":   "~~~go\n#2\n~~~",
		"inline code":   "Run `gh pr view a/b#3` and ``x #4 y``.",
		"quoted reply":  "> needs a/b#5\n>#6",
		"html comment":  "<!-- link the PR, such as a/b#7 -->",
		"fixes":         "Fixes #8.",
		"closes colon":  "closes: a/b#9",
		"resolved url":  "Resolved https://github.com/a/b/pull/10",
		"FIXED":         "FIXED a/b#11",
		"self":          "This is own/repo#1 and #1.",
		"issue url":     "https://github.com/a/b/issues/12",
		"path":          "See a/b/c#13 and http://example.com/a/b#14.",
		"html entity":   "&#15;",
		"word":          "abc#16",
		"zero":          "#0",
		"not a number":  "#16abc",
		"in a fragment": "https://example.com/#17",
	}
	for name, body := range cases {
		if got := parseLinks(body, "own/repo", 1); len(got) != 0 {
			t.Errorf("%s: links %q, want none", name, linkList(got))
		}
	}
	// The fence ends, so the link after it counts.
	if got := linkList(parseLinks("```\nx\n```\nneeds a/b#2", "own/repo", 1)); got != "a/b#2+waits" {
		t.Errorf("after a fence: %q", got)
	}
	// A closing keyword only counts directly before the link.
	if got := linkList(parseLinks("Fixes the build, needs #3.", "own/repo", 1)); got != "own/repo#3+waits" {
		t.Errorf("keyword not before the link: %q", got)
	}
}

func TestParseLinksWaits(t *testing.T) {
	cases := map[string]bool{
		"Needs a/b#1.":                              true,
		"This PR depends on a/b#1.":                 true,
		"Requires #1 to merge first.":               true,
		"Blocked by a/b#1":                          true,
		"Merge after a/b#1.":                        true,
		"Stacked on top of a/b#1.":                  true,
		"It waits on a/b#1.":                        true,
		"Builds on https://github.com/a/b/pull/1":   true,
		"See a/b#1.":                                false,
		"a/b#1 needs this.":                         false,
		"Needs a review. See a/b#1.":                false,
		"Needs a review!\n\na/b#1":                  false,
		"- needs a review\n- a/b#1":                 false,
		"Needs the fix in\na/b#1 to land.":          false,
		"Stacked on #1.":                            true,
		"Based on a/b#1.":                           true,
		"Merge after https://github.com/a/b/pull/1": true,
		"Tested after the deploy, see a/b#1.":       false,
		"Tested after deploy. See a/b#1":            false,
		"Needs e.g. a/b#1":                          true,
		"Pinned to the commit of a/b#1.":            true,
		"go.mod is pinned to commit of a/b#1":       true,
		"Pinned to a/b#1.":                          false,
		"Pinned to Go 1.24; see a/b#1":              false,
		"Pinned the version. See a/b#1.":            false,
		"The pinned issue: a/b#1":                   false,
	}
	for body, want := range cases {
		ls := parseLinks(body, "a/c", 2)
		if len(ls) != 1 || ls[0].id() != prID("a/b", 1) && ls[0].id() != prID("a/c", 1) {
			t.Errorf("%q: links %q", body, linkList(ls))
			continue
		}
		if ls[0].Waits != want {
			t.Errorf("%q: waits %v, want %v", body, ls[0].Waits, want)
		}
	}
}

func TestParseLinksOnceAndQuote(t *testing.T) {
	ls := parseLinks("See a/b#1.\n\n- Needs a/b#1 (it adds the API).", "a/c", 2)
	if len(ls) != 1 || !ls[0].Waits || ls[0].Quote != "Needs a/b#1 (it adds the API)." {
		t.Errorf("links %+v", ls)
	}
	ls = parseLinks("Needs a/b#1. See a/b#1.", "a/c", 2)
	if len(ls) != 1 || !ls[0].Waits || ls[0].Quote != "Needs a/b#1." {
		t.Errorf("links %+v", ls)
	}
	long := "Needs a/b#1 " + strings.Repeat("and more ", 40)
	if q := parseLinks(long, "a/c", 2)[0].Quote; len([]rune(q)) != maxQuote || !strings.HasSuffix(q, "…") {
		t.Errorf("quote %q", q)
	}
}

func TestParseLinksCap(t *testing.T) {
	var b strings.Builder
	for i := range maxLinks + 10 {
		fmt.Fprintf(&b, "#%d ", i+10)
	}
	if got := parseLinks(b.String(), "a/b", 1); len(got) != maxLinks {
		t.Errorf("got %d links, want %d", len(got), maxLinks)
	}
}

type fakeLinks struct {
	mu      sync.Mutex
	refs    map[string]refResult // prID → answer; a ref not in it gives null
	err     error                // fails every ref
	refErrs map[string]error     // prID → a partial error, such as NOT_FOUND
	hits    []string
}

func (f *fakeLinks) resolveRefs(_ context.Context, refs []pullRef) (map[string]refResult, map[string]error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out, errs := map[string]refResult{}, map[string]error{}
	for _, r := range refs {
		id := prID(r.Repo, r.Number)
		f.hits = append(f.hits, id)
		switch {
		case f.err != nil:
			errs[id] = f.err
		case f.refErrs[id] != nil:
			errs[id] = f.refErrs[id]
		default:
			out[id] = f.refs[id]
		}
	}
	return out, errs
}

// cp5098Body is the start of the body of AcmeCorp/api-server#5098.
const cp5098Body = "Needs example-org/plugin-sdk#21 (the submodule points at its head)\n\n" +
	"Fixes #5000. See also #5097 and example-org/plugin-sdk#3, and nats-io/nats.go#9.\n" +
	"> needs example-org/plugin-sdk#22\n"

func linkCase() (*Snapshot, *fakeLinks) {
	snap := &Snapshot{Me: "joe", Mine: []PR{
		{URL: cp5098, Repo: "AcmeCorp/api-server", Number: 5098, UpdatedAt: now, Body: cp5098Body},
		{URL: "https://github.com/AcmeCorp/api-server/pull/5097", Repo: "AcmeCorp/api-server", Number: 5097, UpdatedAt: now},
	}}
	f := &fakeLinks{refs: map[string]refResult{
		"example-org/plugin-sdk#21": {IsPR: true, Open: true, Card: PR{URL: pc21, Repo: "example-org/plugin-sdk", Number: 21, Title: "Add the API"}},
		"example-org/plugin-sdk#3":  {IsPR: true, Card: PR{URL: "https://github.com/example-org/plugin-sdk/pull/3"}}, // merged
		"nats-io/nats.go#9":                {},                                                                                     // an issue
	}}
	return snap, f
}

var linkOrgs = []string{"AcmeCorp", "example-org", "nats-io"}

func TestLinkEdges(t *testing.T) {
	snap, f := linkCase()
	r := NewLinkReader()
	r.Run(context.Background(), f, snap, linkOrgs)
	g := r.Graph()

	var got []string
	for _, e := range g.Edges {
		got = append(got, fmt.Sprintf("%s %s -> %s waits=%v", e.Kind, e.FromPR, e.ToPR, e.Waits))
	}
	want := []string{
		"body " + pc21 + " -> " + cp5098 + " waits=true",
		"body " + snap.Mine[1].URL + " -> " + cp5098 + " waits=false",
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Errorf("edges\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if q := g.Edges[0].Quote; q != "Needs example-org/plugin-sdk#21 (the submodule points at its head)" {
		t.Errorf("quote %q", q)
	}
	if p, ok := g.Reached[pc21]; !ok || p.Title != "Add the API" || len(g.Reached) != 1 {
		t.Errorf("reached %+v", g.Reached)
	}
	// #5097 is in the snapshot, #5000 follows Fixes and #22 is in a quote.
	if got, want := strings.Join(f.hits, " "), "example-org/plugin-sdk#21 example-org/plugin-sdk#3 nats-io/nats.go#9"; got != want {
		t.Errorf("resolved %q, want %q", got, want)
	}

	// The page gets the edge with its kind, waits and quote.
	in := graphInput{Snap: snap, Deps: g.ForOrgs(linkOrgs), Now: now}
	pg := buildGraph(in)
	var body *AutoEdge
	for i, e := range pg.Edges {
		if e.Kind == EdgeBody && e.From == "example-org/plugin-sdk#21" {
			body = &pg.Edges[i]
		}
	}
	if body == nil || body.To != "acmecorp/api-server#5098" || !body.Waits || body.Quote == "" {
		t.Fatalf("graph edges %+v", pg.Edges)
	}
	var reached bool
	for _, p := range pg.PRs {
		reached = reached || (p.ID == "example-org/plugin-sdk#21" && p.Scope == ScopeReached && p.Title == "Add the API")
	}
	if !reached {
		t.Errorf("no card for the reached PR: %+v", pg.PRs)
	}
}

func TestLinkForOrgs(t *testing.T) {
	snap, f := linkCase()
	r := NewLinkReader()
	r.Run(context.Background(), f, snap, []string{"AcmeCorp"})
	if len(f.hits) != 0 {
		t.Errorf("resolved %v outside the orgs", f.hits)
	}
	g := r.Graph()
	if len(g.Edges) != 1 || g.Edges[0].FromRepo != "AcmeCorp/api-server" {
		t.Errorf("edges %+v", g.Edges)
	}

	r = NewLinkReader()
	r.Run(context.Background(), f, snap, linkOrgs)
	only := r.Graph().ForOrgs([]string{"AcmeCorp"})
	if len(only.Edges) != 1 || len(only.Reached) != 0 {
		t.Errorf("filtered graph %+v", only)
	}
}

func TestLinkCache(t *testing.T) {
	snap, f := linkCase()
	r := NewLinkReader()
	clock := now
	r.now = func() time.Time { return clock }
	r.Run(context.Background(), f, snap, linkOrgs)
	r.Run(context.Background(), f, snap, linkOrgs)
	if len(f.hits) != 3 {
		t.Errorf("resolved %v, want each link once", f.hits)
	}

	// A body only parses again when the PR changes.
	snap.Mine[0].Body = "nothing"
	r.Run(context.Background(), f, snap, linkOrgs)
	if len(r.Graph().Edges) != 2 {
		t.Errorf("the body parsed again without a change")
	}
	snap.Mine[0].UpdatedAt = now.Add(time.Minute)
	r.Run(context.Background(), f, snap, linkOrgs)
	if g := r.Graph(); len(g.Edges) != 0 || len(g.Reached) != 0 {
		t.Errorf("edges after the body changed: %+v", g.Edges)
	}
	if len(r.refs) != 0 || len(r.bodies) != 2 {
		t.Errorf("cache not pruned: %d refs, %d bodies", len(r.refs), len(r.bodies))
	}
	snap.Mine = snap.Mine[1:]
	r.Run(context.Background(), f, snap, linkOrgs)
	if len(r.bodies) != 1 {
		t.Errorf("bodies %d, want 1", len(r.bodies))
	}
}

func TestLinkExpiry(t *testing.T) {
	snap, f := linkCase()
	r := NewLinkReader()
	clock := now
	r.now = func() time.Time { return clock }
	r.Run(context.Background(), f, snap, linkOrgs)
	clock = clock.Add(depRetry)
	r.Run(context.Background(), f, snap, linkOrgs)
	if len(f.hits) != 6 {
		t.Errorf("resolved %d times, want 6 after expiry", len(f.hits))
	}
}

func TestLinkFailure(t *testing.T) {
	snap, f := linkCase()
	r := NewLinkReader()
	clock := now
	r.now = func() time.Time { return clock }
	warns := countWarns(t, "resolve body link")

	f.err = errors.New("502")
	r.Run(context.Background(), f, snap, linkOrgs)
	r.Run(context.Background(), f, snap, linkOrgs)
	if len(f.hits) != 3 || len(r.Graph().Edges) != 1 {
		t.Errorf("after a failure: %d calls, edges %+v", len(f.hits), r.Graph().Edges)
	}
	if *warns != 3 {
		t.Errorf("%d warnings, want one for each ref", *warns)
	}

	f.err = nil
	clock = clock.Add(depRetry)
	r.Run(context.Background(), f, snap, linkOrgs)
	if len(r.Graph().Edges) != 2 {
		t.Errorf("edges after the retry: %+v", r.Graph().Edges)
	}

	// A failure keeps the last answer.
	f.err = errors.New("502")
	clock = clock.Add(depRetry)
	r.Run(context.Background(), f, snap, linkOrgs)
	if len(r.Graph().Edges) != 2 {
		t.Errorf("edges after a second failure: %+v", r.Graph().Edges)
	}
}

func TestGraphBodyEdgeMerge(t *testing.T) {
	in := graphFixture()
	app, lib := in.Snap.Mine[0], in.Snap.Mine[2]
	in.Deps.Edges = []DepEdge{
		{Kind: EdgeBody, FromRepo: lib.Repo, FromPR: lib.URL, ToRepo: app.Repo, ToPR: app.URL, Quote: "See it."},
		{Kind: EdgeBody, FromRepo: lib.Repo, FromPR: lib.URL, ToRepo: app.Repo, ToPR: app.URL, Waits: true, Quote: "Needs it."},
	}
	g := buildGraph(in)
	if len(g.Edges) != 1 || !g.Edges[0].Waits || g.Edges[0].Quote != "Needs it." {
		t.Errorf("edges %+v", g.Edges)
	}
}

func TestHideBodyEdge(t *testing.T) {
	h := uiHandler(testHost, nil, graphFixture, testStore(t))
	if w := post(t, h, `{"op":"hide_edge","from":"nex/lib#3","to":"nex/app#7","kind":"body"}`); w.Code != 200 {
		t.Errorf("hide body edge: %d %s", w.Code, w.Body)
	}
}

func TestTrayMergesLinks(t *testing.T) {
	snap, f := linkCase()
	tr := &tray{seenOrgs: map[string]bool{"AcmeCorp": true, "example-org": true}, deps: NewDepReader(), links: NewLinkReader(), snap: snap}
	tr.readLinks(f, snap)
	g := tr.depGraph()
	if len(g.Edges) != 2 || len(g.Reached) != 1 {
		t.Errorf("dep graph %+v", g)
	}
}

// A header with a wait word and a colon carries waits to the list below it.
func TestParseLinksWaitList(t *testing.T) {
	cases := map[string]string{
		"Depends on:\n- o/r#4\n- o/r#5":            "o/r#4+waits o/r#5+waits",
		"Depends on:\n\n- #4":                      "me/self#4+waits",
		"Context. This PR needs:\n  1. #4\n\n* #5": "me/self#4+waits me/self#5+waits",
		"Depends on:\n- #4\nSee #5\n- #6":          "me/self#4+waits me/self#5 me/self#6",
		"Related:\n- #4":                           "me/self#4",
		"Needs #3 for this:\n- #4":                 "me/self#3+waits me/self#4+waits",
	}
	for body, want := range cases {
		if got := linkList(parseLinks(body, "me/self", 1)); got != want {
			t.Errorf("%q: links %q, want %q", body, got, want)
		}
	}
	if q := parseLinks("Depends on:\n- o/r#4 (the API)", "me/self", 1)[0].Quote; q != "Depends on: o/r#4 (the API)" {
		t.Errorf("quote %q", q)
	}
}

// Each line break ends a sentence, so a wait word does not reach the next line.
func TestParseLinksLineEndsSentence(t *testing.T) {
	if got := linkList(parseLinks("needs #22\nrelated: #23", "me/self", 1)); got != "me/self#22+waits me/self#23" {
		t.Errorf("links %q", got)
	}
}

func TestParseLinksNits(t *testing.T) {
	cases := map[string]string{
		"needs github.com/o/r/pull/11":                  "o/r#11+waits",
		"needs www.github.com/o/r/pull/28":              "o/r#28+waits",
		"<!-- unterminated #13":                         "",
		"see #3 <!-- open\n#2\n":                        "me/self#3",
		"    code #12":                                  "me/self#12",
		"[#5](https://github.com/o/r/pull/7)":           "o/r#7",
		"[o/r#5 and #6](https://github.com/o/r/pull/7)": "o/r#7",
		"[#5](https://example.com/x)":                   "me/self#5",
		"needs o.r/x#31":                                "",
		"needs o/r#0017":                                "",
		"see O/R#10 and o/r#10":                         "O/R#10",
	}
	for body, want := range cases {
		got := parseLinks(body, "me/self", 1)
		var ids []string
		for _, l := range got {
			s := l.Repo + "#" + fmt.Sprint(l.Number)
			if l.Waits {
				s += "+waits"
			}
			ids = append(ids, s)
		}
		if g := strings.Join(ids, " "); g != want {
			t.Errorf("%q: links %q, want %q", body, g, want)
		}
	}
}

// The cap counts every reference that the scan finds, skipped ones too, so
// the cost of a long body grows only with its length. The time limit is
// loose, for the race detector.
func TestParseLinksLongBody(t *testing.T) {
	var b strings.Builder
	for i := 1; b.Len() < 1<<18; i++ {
		fmt.Fprintf(&b, "- Merge #%d from x, fixes #%d\n", i+1, i+1)
	}
	start := time.Now()
	got := parseLinks(b.String(), "o/r", 1)
	if d := time.Since(start); d > 5*time.Second {
		t.Errorf("parse took %v", d)
	}
	if len(got) != maxLinks/2 {
		t.Errorf("got %d links, want %d", len(got), maxLinks/2)
	}
}

// A partial error, such as NOT_FOUND, keeps the last answer and logs once.
func TestLinkPartialError(t *testing.T) {
	snap, f := linkCase()
	r := NewLinkReader()
	clock := now
	r.now = func() time.Time { return clock }
	warns := countWarns(t, "resolve body link")
	r.Run(context.Background(), f, snap, linkOrgs)

	f.refErrs = map[string]error{"example-org/plugin-sdk#21": errors.New("NOT_FOUND")}
	for range 3 {
		clock = clock.Add(depRetry)
		r.Run(context.Background(), f, snap, linkOrgs)
	}
	if g := r.Graph(); len(g.Edges) != 2 || len(g.Reached) != 1 {
		t.Errorf("the last answer is lost: %+v", g)
	}
	if *warns != 1 {
		t.Errorf("%d warnings, want 1", *warns)
	}
}

func TestTrayReadingUntilBothRan(t *testing.T) {
	snap, f := linkCase()
	tr := &tray{seenOrgs: map[string]bool{"AcmeCorp": true, "example-org": true}, deps: NewDepReader(), links: NewLinkReader(), snap: snap}
	if !tr.graphInput().Reading {
		t.Error("not reading before any run")
	}
	tr.readLinks(f, snap)
	if !tr.graphInput().Reading {
		t.Error("not reading before the dependency run")
	}
	tr.deps.ran.Store(true)
	if tr.graphInput().Reading {
		t.Error("reading after both runs")
	}
}
