package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const testHost = "127.0.0.1:1234"

func testStore(t *testing.T) *edgeStore {
	return newEdgeStore(filepath.Join(t.TempDir(), "honk", "edges.json"))
}

func TestUIRefusesOtherHosts(t *testing.T) {
	h := uiHandler(testHost, nil, nil, testStore(t))
	for host, want := range map[string]int{
		testHost:            http.StatusOK,
		"evil.example:1234": http.StatusForbidden,
	} {
		r := httptest.NewRequest("GET", "/", nil)
		r.Host = host
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Errorf("host %s: status %d, want %d", host, w.Code, want)
		}
	}
}

func TestUIServesGraphPage(t *testing.T) {
	h := uiHandler(testHost, nil, nil, testStore(t))
	want, err := webDist.ReadFile("web/dist/graph.html")
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/graph", "/graph/"} {
		w := do(t, h, "GET", path, "", nil)
		if w.Code != http.StatusOK {
			t.Errorf("GET %s: status %d, want %d", path, w.Code, http.StatusOK)
			continue
		}
		if w.Body.String() != string(want) {
			t.Errorf("GET %s does not give graph.html:\n%s", path, w.Body)
		}
		if ct := w.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
			t.Errorf("GET %s: Content-Type %q, want text/html", path, ct)
		}
	}
}

var graphNow = time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC)

func graphFixture() graphInput {
	app := PR{URL: "https://github.com/Nex/App/pull/7", Title: "Use new lib", Number: 7, Repo: "Nex/App", Author: "me",
		UpdatedAt: graphNow, CI: "FAILURE", Stack: Stack{Number: 2, Position: 1, Size: 2}}
	app2 := PR{URL: "https://github.com/Nex/App/pull/8", Title: "Top of stack", Number: 8, Repo: "Nex/App", Author: "me",
		UpdatedAt: graphNow, IsDraft: true, Stack: Stack{Number: 2, Position: 2, Size: 2}}
	lib := PR{URL: "https://github.com/nex/lib/pull/3", Title: "Lib change", Number: 3, Repo: "nex/lib", Author: "me", UpdatedAt: graphNow}
	other := PR{URL: "https://github.com/nex/svc/pull/9", Title: "Svc", Number: 9, Repo: "nex/svc", Author: "ann",
		UpdatedAt: graphNow, RequestedUsers: []string{"me"}}
	reached := PR{URL: "https://github.com/nex/lib/pull/4", Title: "Bob's lib change", Number: 4, Repo: "nex/lib", Author: "bob"}
	edge := func(k EdgeKind, from, to string) DepEdge {
		return DepEdge{Kind: k, Module: "github.com/nex/lib", Version: "v0.0.0-x", SHA: "abc", FromRepo: "nex/lib", FromPR: from, ToRepo: "Nex/App", ToPR: to}
	}
	return graphInput{
		Snap: &Snapshot{Me: "me", ReviewRequests: []PR{other}, Mine: []PR{app, app2, lib}},
		Deps: DepGraph{
			Edges: []DepEdge{
				edge(EdgeRepo, "", app.URL),
				edge(EdgeRepo, "", app.URL), // a second module of the same repo
				edge(EdgeExact, reached.URL, app.URL),
				edge(EdgeExact, lib.URL, app.URL),
				edge(EdgeLikely, lib.URL, app.URL),
				edge(EdgeExact, "https://github.com/nex/lib/pull/5", app.URL), // honk could not get its card
			},
			Reached: map[string]PR{reached.URL: reached},
		},
		Now: graphNow,
	}
}

func do(t *testing.T, h http.Handler, method, path, body string, hdr map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Host = testHost
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

var okHeaders = map[string]string{"Origin": "http://" + testHost, "Content-Type": "application/json"}

func post(t *testing.T, h http.Handler, body string) *httptest.ResponseRecorder {
	t.Helper()
	return do(t, h, "POST", "/api/graph/edits", body, okHeaders)
}

func TestGraphShape(t *testing.T) {
	h := uiHandler(testHost, nil, graphFixture, testStore(t))
	for _, body := range []string{
		`{"op":"add_edge","from":"Nex/Lib","to":"nex/app"}`,
		`{"op":"hide_edge","from":"nex/lib#3","to":"nex/app#7","kind":"likely"}`,
	} {
		if w := post(t, h, body); w.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", body, w.Code, w.Body)
		}
	}
	w := do(t, h, "GET", "/api/graph", "", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("status %d: %s", w.Code, w.Body)
	}
	var g Graph
	if err := json.Unmarshal(w.Body.Bytes(), &g); err != nil {
		t.Fatal(err)
	}

	var repos, stacks []string
	for _, r := range g.Repos {
		repos = append(repos, r.ID+"="+r.Name)
	}
	for _, s := range g.Stacks {
		stacks = append(stacks, fmt.Sprintf("%s/%d", s.ID, s.Size))
	}
	if got, want := strings.Join(repos, " "), "nex/app=Nex/App nex/lib=nex/lib nex/svc=nex/svc"; got != want {
		t.Errorf("repos %q, want %q", got, want)
	}
	if got, want := strings.Join(stacks, " "), "nex/app#stack-2/2"; got != want {
		t.Errorf("stacks %q, want %q", got, want)
	}

	prs := map[string]PRNode{}
	var ids []string
	for _, p := range g.PRs {
		prs[p.ID] = p
		ids = append(ids, p.ID+":"+p.Scope)
	}
	if got, want := strings.Join(ids, " "), "nex/app#7:mine nex/app#8:mine nex/lib#3:mine nex/lib#4:reached nex/lib#5:reached nex/svc#9:snapshot"; got != want {
		t.Errorf("prs %q, want %q", got, want)
	}
	a := prs["nex/app#7"]
	if a.Action != string(KindFixTests) || a.Icon != kindIcon[KindFixTests] || a.Reason != "CI failed" || a.CI != "FAILURE" || a.Author != "me" || a.Repo != "nex/app" {
		t.Errorf("app#7 card %+v", a)
	}
	if a.Stack == nil || a.Stack.ID != "nex/app#stack-2" || a.Stack.Position != 1 || a.Stack.Size != 2 {
		t.Errorf("app#7 stack %+v", a.Stack)
	}
	if b := prs["nex/app#8"]; !b.Draft || b.Action != "" {
		t.Errorf("app#8 card %+v", b)
	}
	if s := prs["nex/svc#9"]; s.Action != string(KindReview) {
		t.Errorf("svc#9 action %q", s.Action)
	}
	if r := prs["nex/lib#4"]; r.Title != "Bob's lib change" || r.Author != "bob" {
		t.Errorf("reached card %+v", r)
	}

	want := "nex/lib>nex/app#7:repo nex/lib#4>nex/app#7:exact nex/lib#3>nex/app#7:exact nex/lib#3>nex/app#7:likely nex/lib#5>nex/app#7:exact"
	if got := edgeList(g); got != want {
		t.Errorf("edges\n got %s\nwant %s", got, want)
	}
	if len(g.Edits.Manual) != 1 || g.Edits.Manual[0] != (ManualEdge{From: "nex/lib", To: "nex/app"}) {
		t.Errorf("edits %+v", g.Edits)
	}
	// The page, not the server, leaves out a hidden edge.
	if len(g.Edits.Hidden) != 1 || !strings.Contains(edgeList(g), "nex/lib#3>nex/app#7:likely") {
		t.Errorf("hidden edge: edits %+v, edges %s", g.Edits.Hidden, edgeList(g))
	}
}

func edgeList(g Graph) string {
	var edges []string
	for _, e := range g.Edges {
		edges = append(edges, fmt.Sprintf("%s>%s:%s", e.From, e.To, e.Kind))
	}
	return strings.Join(edges, " ")
}

func TestGraphURLCase(t *testing.T) {
	in := graphFixture()
	app := in.Snap.Mine[0].URL
	in.Deps = DepGraph{Edges: []DepEdge{
		{Kind: EdgeExact, FromRepo: "nex/lib", FromPR: "https://github.com/nex/lib/pull/5", ToPR: app},
		{Kind: EdgeLikely, FromRepo: "Nex/Lib", FromPR: "https://github.com/Nex/Lib/pull/5", ToPR: app},
		{Kind: EdgeExact, FromRepo: "Nex/Lib", FromPR: "https://github.com/Nex/Lib/pull/3", ToPR: app},
	}}
	g := buildGraph(in)
	want := "nex/lib#5>nex/app#7:exact nex/lib#5>nex/app#7:likely nex/lib#3>nex/app#7:exact"
	if got := edgeList(g); got != want {
		t.Errorf("edges\n got %s\nwant %s", got, want)
	}
	n := 0
	for _, p := range g.PRs {
		if p.ID == "nex/lib#5" {
			n++
		}
		if p.ID == "nex/lib#3" && p.Scope != ScopeMine {
			t.Errorf("lib#3 scope %q, want mine", p.Scope)
		}
	}
	if n != 1 {
		t.Errorf("%d nodes for nex/lib#5, want 1", n)
	}
}

// A PR is idle when the menu skips it for its age. A reached PR has no
// update time, but it is never idle.
func TestGraphIdleMatchesMenu(t *testing.T) {
	in := graphFixture()
	in.Opt = Options{StaleAfter: 60 * 24 * time.Hour}
	in.Snap.Mine[0].UpdatedAt = graphNow.Add(-in.Opt.StaleAfter - time.Hour)
	in.Snap.ReviewRequests[0].UpdatedAt = graphNow.Add(-in.Opt.StaleAfter)

	fresh := buildGraph(graphInput{Snap: in.Snap, Deps: in.Deps, Now: in.Now})
	g := buildGraph(in)
	menu := map[string]bool{}
	for _, a := range Decide(in.Snap, in.Now, in.Opt) {
		menu[prID(a.Repo, a.Number)] = true
	}
	before := map[string]PRNode{}
	for _, p := range fresh.PRs {
		before[p.ID] = p
		if p.Idle {
			t.Errorf("%s is idle with no idle setting", p.ID)
		}
	}
	var idle []string
	for _, p := range g.PRs {
		if p.Idle {
			idle = append(idle, p.ID)
		}
		if hid := before[p.ID].Action != "" && !menu[p.ID]; hid != p.Idle {
			t.Errorf("%s: idle %v, but the menu hides it: %v", p.ID, p.Idle, hid)
		}
	}
	if got, want := strings.Join(idle, " "), "nex/app#7"; got != want {
		t.Errorf("idle %q, want %q", got, want)
	}
}

func TestGraphDropsStaleEdges(t *testing.T) {
	in := graphFixture()
	gone := "https://github.com/nex/old/pull/1"
	in.Deps = DepGraph{
		Edges: []DepEdge{
			{Kind: EdgeRepo, FromRepo: "nex/gone", ToPR: gone},
			{Kind: EdgeExact, FromRepo: "nex/lib", FromPR: "https://github.com/nex/lib/pull/4", ToPR: gone},
		},
		Reached: map[string]PR{"https://github.com/nex/lib/pull/4": {URL: "https://github.com/nex/lib/pull/4", Number: 4, Repo: "nex/lib"}},
	}
	g := buildGraph(in)
	if len(g.Edges) != 0 {
		t.Errorf("edges %s, want none", edgeList(g))
	}
	for _, p := range g.PRs {
		if p.Scope == ScopeReached || strings.HasPrefix(p.ID, "nex/old") {
			t.Errorf("node %s of a stale edge", p.ID)
		}
	}
	for _, r := range g.Repos {
		if r.ID == "nex/gone" || r.ID == "nex/old" {
			t.Errorf("repo %s of a stale edge", r.ID)
		}
	}
}

func TestGraphBeforePoll(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want string
	}{
		{nil, ""},
		{errors.New("bad credentials"), "bad credentials"},
	} {
		h := uiHandler(testHost, nil, func() graphInput { return graphInput{Err: tc.err} }, testStore(t))
		w := do(t, h, "GET", "/api/graph", "", nil)
		if w.Code != http.StatusServiceUnavailable {
			t.Errorf("status %d, want 503", w.Code)
		}
		var body struct{ Error string }
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || body.Error != tc.want {
			t.Errorf("body %q, want error %q", w.Body, tc.want)
		}
	}
}

func TestGraphKeepsSnapshotAfterFailedPoll(t *testing.T) {
	h := uiHandler(testHost, nil, func() graphInput {
		in := graphFixture()
		in.Err = errors.New("timeout")
		return in
	}, testStore(t))
	if w := do(t, h, "GET", "/api/graph", "", nil); w.Code != http.StatusOK {
		t.Errorf("status %d, want 200", w.Code)
	}
}

func TestGraphEdits(t *testing.T) {
	store := testStore(t)
	h := uiHandler(testHost, nil, graphFixture, store)
	steps := []struct {
		body  string
		check func(EdgeEdits) bool
	}{
		{`{"op":"add_edge","from":"nex/lib#3","to":"nex/app#7"}`,
			func(e EdgeEdits) bool {
				return len(e.Manual) == 1 && e.Manual[0] == ManualEdge{"nex/lib#3", "nex/app#7"}
			}},
		{`{"op":"add_edge","from":"nex/lib#3","to":"nex/app#7"}`,
			func(e EdgeEdits) bool { return len(e.Manual) == 1 }},
		{`{"op":"add_edge","from":"nex/lib","to":"nex/app"}`,
			func(e EdgeEdits) bool { return len(e.Manual) == 2 }},
		{`{"op":"delete_edge","from":"nex/lib#3","to":"nex/app#7"}`,
			func(e EdgeEdits) bool { return len(e.Manual) == 1 && e.Manual[0] == ManualEdge{"nex/lib", "nex/app"} }},
		{`{"op":"hide_edge","from":"nex/lib#3","to":"nex/app#7","kind":"likely"}`,
			func(e EdgeEdits) bool {
				return len(e.Hidden) == 1 && e.Hidden[0] == HiddenEdge{"nex/lib#3", "nex/app#7", EdgeLikely}
			}},
		{`{"op":"hide_edge","from":"nex/lib","to":"nex/app#7","kind":"repo"}`,
			func(e EdgeEdits) bool { return len(e.Hidden) == 2 }},
		{`{"op":"unhide_edge","from":"nex/lib#3","to":"nex/app#7","kind":"likely"}`,
			func(e EdgeEdits) bool { return len(e.Hidden) == 1 && e.Hidden[0].Kind == EdgeRepo }},
		{`{"op":"move","id":"nex/app#7","parent":"nex/app#stack-2","x":10.5,"y":-3}`,
			func(e EdgeEdits) bool { return e.Places["nex/app#7"] == Place{"nex/app#stack-2", 10.5, -3} }},
		{`{"op":"move","id":"nex/app","x":0,"y":0}`,
			func(e EdgeEdits) bool { return len(e.Places) == 2 && e.Places["nex/app"] == Place{} }},
		{`{"op":"reset_places"}`,
			func(e EdgeEdits) bool { return len(e.Places) == 0 && len(e.Manual) == 1 && len(e.Hidden) == 1 }},
	}
	for _, s := range steps {
		w := post(t, h, s.body)
		if w.Code != http.StatusOK {
			t.Fatalf("%s: status %d %s", s.body, w.Code, w.Body)
		}
		var got EdgeEdits
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		if !s.check(got) {
			t.Fatalf("%s: edits %+v", s.body, got)
		}
		saved, err := store.Load()
		if err != nil || !s.check(saved) {
			t.Fatalf("%s: saved %+v, %v", s.body, saved, err)
		}
	}

	fi, err := os.Stat(store.path)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Errorf("file mode %v, want 0600", fi.Mode().Perm())
	}
	if di, _ := os.Stat(filepath.Dir(store.path)); di.Mode().Perm() != 0o700 {
		t.Errorf("dir mode %v, want 0700", di.Mode().Perm())
	}
}

func TestGraphEditRefusals(t *testing.T) {
	h := uiHandler(testHost, nil, graphFixture, testStore(t))
	good := `{"op":"reset_places"}`
	ct := "application/json"
	self := "http://" + testHost
	cases := []struct {
		name string
		body string
		hdr  map[string]string
		want int
	}{
		{"no origin", good, map[string]string{"Content-Type": ct}, http.StatusForbidden},
		{"other site", good, map[string]string{"Origin": "https://evil.example", "Content-Type": ct}, http.StatusForbidden},
		{"dev port", good, map[string]string{"Origin": "http://localhost:5173", "Content-Type": ct}, http.StatusForbidden},
		{"https origin", good, map[string]string{"Origin": "https://" + testHost, "Content-Type": ct}, http.StatusForbidden},
		{"null origin", good, map[string]string{"Origin": "null", "Content-Type": ct}, http.StatusForbidden},
		{"form body", good, map[string]string{"Origin": self, "Content-Type": "application/x-www-form-urlencoded"}, http.StatusUnsupportedMediaType},
		{"text body", good, map[string]string{"Origin": self, "Content-Type": "text/plain"}, http.StatusUnsupportedMediaType},
		{"no type", good, map[string]string{"Origin": self}, http.StatusUnsupportedMediaType},
		{"charset", good, map[string]string{"Origin": self, "Content-Type": "application/json; charset=utf-8"}, http.StatusOK},
		{"too big", good + strings.Repeat(" ", maxEditBody), okHeaders, http.StatusRequestEntityTooLarge},
		{"just under the cap", good + strings.Repeat(" ", maxEditBody-len(good)), okHeaders, http.StatusOK},
		{"unknown op", `{"op":"drop_table"}`, okHeaders, http.StatusBadRequest},
		{"unknown field", `{"op":"reset_places","extra":1}`, okHeaders, http.StatusBadRequest},
		{"two values", good + good, okHeaders, http.StatusBadRequest},
		{"not json", `op=reset_places`, okHeaders, http.StatusBadRequest},
		{"repo to pr", `{"op":"add_edge","from":"nex/lib","to":"nex/app#7"}`, okHeaders, http.StatusBadRequest},
		{"stack edge", `{"op":"add_edge","from":"nex/app#stack-2","to":"nex/lib#stack-1"}`, okHeaders, http.StatusBadRequest},
		{"self edge", `{"op":"add_edge","from":"nex/app#7","to":"Nex/App#7"}`, okHeaders, http.StatusBadRequest},
		{"bad repo", `{"op":"add_edge","from":"nex/..","to":"nex/app"}`, okHeaders, http.StatusBadRequest},
		{"bad id", `{"op":"move","id":"nex/app#0","x":1,"y":1}`, okHeaders, http.StatusBadRequest},
		{"hide bad kind", `{"op":"hide_edge","from":"nex/lib","to":"nex/app#7","kind":"manual"}`, okHeaders, http.StatusBadRequest},
		{"hide to repo", `{"op":"hide_edge","from":"nex/lib","to":"nex/app","kind":"repo"}`, okHeaders, http.StatusBadRequest},
		{"move no y", `{"op":"move","id":"nex/app#7","x":1}`, okHeaders, http.StatusBadRequest},
		{"move huge", `{"op":"move","id":"nex/app#7","x":1e999,"y":1}`, okHeaders, http.StatusBadRequest},
		{"move string", `{"op":"move","id":"nex/app#7","x":"NaN","y":1}`, okHeaders, http.StatusBadRequest},
		{"pr parent", `{"op":"move","id":"nex/app#7","parent":"nex/app#8","x":1,"y":1}`, okHeaders, http.StatusBadRequest},
		{"field of another op", `{"op":"reset_places","id":"nex/app"}`, okHeaders, http.StatusBadRequest},
	}
	for _, c := range cases {
		if w := do(t, h, "POST", "/api/graph/edits", c.body, c.hdr); w.Code != c.want {
			t.Errorf("%s: status %d, want %d (%s)", c.name, w.Code, c.want, strings.TrimSpace(w.Body.String()))
		}
	}
}

func TestGraphEditKeepsBadFile(t *testing.T) {
	store := testStore(t)
	if err := os.MkdirAll(filepath.Dir(store.path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(store.path, []byte("{oops"), 0o600); err != nil {
		t.Fatal(err)
	}
	h := uiHandler(testHost, nil, graphFixture, store)
	if w := post(t, h, `{"op":"reset_places"}`); w.Code != http.StatusInternalServerError {
		t.Errorf("status %d, want 500", w.Code)
	}
	if raw, _ := os.ReadFile(store.path); string(raw) != "{oops" {
		t.Errorf("file changed to %q", raw)
	}
	if w := do(t, h, "GET", "/api/graph", "", nil); w.Code != http.StatusOK {
		t.Errorf("GET with a bad file: status %d", w.Code)
	}
}

func TestGraphEditsAtOnce(t *testing.T) {
	store := testStore(t)
	h := uiHandler(testHost, nil, graphFixture, store)
	const n = 20
	var wg sync.WaitGroup
	for i := range n {
		wg.Go(func() {
			body := fmt.Sprintf(`{"op":"add_edge","from":"nex/lib#%d","to":"nex/app#7"}`, i+1)
			if i%2 == 1 {
				body = fmt.Sprintf(`{"op":"move","id":"nex/lib#%d","x":%d,"y":0}`, i+1, i)
			}
			if w := post(t, h, body); w.Code != http.StatusOK {
				t.Errorf("%s: status %d", body, w.Code)
			}
		})
	}
	wg.Wait()
	ed, err := store.Load()
	if err != nil {
		t.Fatal(err)
	}
	if len(ed.Manual) != n/2 || len(ed.Places) != n/2 {
		t.Errorf("got %d edges and %d places, want %d of each", len(ed.Manual), len(ed.Places), n/2)
	}
}

func TestTrayGraphInputWhileDepsRun(t *testing.T) {
	snap := nexSnapshot()
	tr := &tray{seenOrgs: map[string]bool{"AcmeCorp": true, "example-org": true}, deps: NewDepReader(), links: NewLinkReader(), snap: snap}
	var wg sync.WaitGroup
	wg.Go(func() { tr.readDeps(nexFetcher(), snap) })
	wg.Go(func() {
		for range 50 {
			if in := tr.graphInput(); in.Snap != nil {
				buildGraph(in)
			}
		}
	})
	wg.Wait()
	if g := buildGraph(tr.graphInput()); len(g.Edges) == 0 {
		t.Error("no edges after the dependency run")
	}
}

// Two modules of one repo give one edge, bumped when either module is.
func TestGraphBumped(t *testing.T) {
	in := graphFixture()
	in.Deps.Edges[1].Bumped = true
	g := buildGraph(in)
	for _, e := range g.Edges {
		if want := e.Kind == EdgeRepo; e.Bumped != want {
			t.Errorf("edge %+v: bumped %v, want %v", e, e.Bumped, want)
		}
	}
}

func TestGraphReading(t *testing.T) {
	for _, reading := range []bool{true, false} {
		h := uiHandler(testHost, nil, func() graphInput {
			in := graphFixture()
			in.Reading = reading
			return in
		}, testStore(t))
		w := do(t, h, "GET", "/api/graph", "", nil)
		var g struct {
			Reading *bool `json:"reading"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &g); err != nil || g.Reading == nil || *g.Reading != reading {
			t.Errorf("reading %v: body %s", reading, w.Body)
		}
	}
}
