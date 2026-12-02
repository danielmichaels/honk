package main

import (
	"context"
	"errors"
	"log/slog"
	"maps"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/mod/module"
)

func TestPinSHA(t *testing.T) {
	for v, want := range map[string]string{
		"v0.0.0-20191109021931-daa7c04131f5":                "daa7c04131f5",
		"v1.2.4-0.20191109021931-daa7c04131f5":              "daa7c04131f5",
		"v1.2.3-pre.0.20191109021931-daa7c04131f5":          "daa7c04131f5",
		"v2.0.1-0.20191109021931-daa7c04131f5+incompatible": "daa7c04131f5",
		"v0.0.0-20191109021931-daa7c04131f5+incompatible":   "daa7c04131f5",
		"v0.2.19-0.20261124233335-d1ebf0b2f817":             "d1ebf0b2f817",
		"v1.2.3":                                            "",
		"v1.2.3-rc.1":                                       "",
		"v2.0.0+incompatible":                               "",
		"":                                                  "",
	} {
		if got := pinSHA(v); got != want {
			t.Errorf("pinSHA(%q) = %q, want %q", v, got, want)
		}
	}
}

func TestParseGoMod(t *testing.T) {
	m, err := goModParser{}.Parse([]byte(`module github.com/AcmeCorp/engine

go 1.24

require (
	github.com/example-org/engine v0.2.19-0.20261124233335-d1ebf0b2f817
	github.com/example-org/runner.podman v0.0.0-20261120101010-aaaaaaaaaaaa
	github.com/nats-io/nats.go v1.37.0
	github.com/old/thing v1.0.0
	github.com/local/thing v1.0.0
)

replace github.com/old/thing => github.com/fork/thing v0.0.0-20261101000000-bbbbbbbbbbbb

replace github.com/local/thing => ../thing
`))
	if err != nil {
		t.Fatal(err)
	}
	if m.Module != "github.com/AcmeCorp/engine" {
		t.Errorf("module = %q", m.Module)
	}
	want := []Dep{
		{Module: "github.com/example-org/engine", Version: "v0.2.19-0.20261124233335-d1ebf0b2f817", SHA: "d1ebf0b2f817"},
		{Module: "github.com/example-org/runner.podman", Version: "v0.0.0-20261120101010-aaaaaaaaaaaa", SHA: "aaaaaaaaaaaa"},
		{Module: "github.com/nats-io/nats.go", Version: "v1.37.0"},
		{Module: "github.com/fork/thing", Version: "v0.0.0-20261101000000-bbbbbbbbbbbb", SHA: "bbbbbbbbbbbb"},
		{Module: "github.com/local/thing", Version: "v1.0.0"},
	}
	if !slices.Equal(m.Deps, want) {
		t.Errorf("deps =\n%+v\nwant\n%+v", m.Deps, want)
	}
}

func TestRepoOf(t *testing.T) {
	r := NewDepReader()
	r.modRepos["github.com/acmecorp/proxy-engine"] = "example-org/engine-proxy"
	for mod, want := range map[string]string{
		"github.com/example-org/engine":                  "example-org/engine",
		"github.com/example-org/engine/v2":               "example-org/engine",
		"github.com/example-org/engine/internal/models":  "example-org/engine",
		"github.com/AcmeCorp/proxy-engine":     "example-org/engine-proxy",
		"github.com/acmecorp/Proxy-Engine/sub": "example-org/engine-proxy",
		"github.com/AcmeCorp/proxy-engines":   "AcmeCorp/proxy-engines",
		"gopkg.in/yaml.v3":                           "",
		"go.uber.org/zap":                            "",
		"golang.org/x/mod":                           "",
		"github.com/onlyowner":                       "",
	} {
		if got, _ := r.locate(mod); got != want {
			t.Errorf("locate(%q) = %q, want %q", mod, got, want)
		}
	}
}

// fakeDeps is a depFetcher with fixed answers.
type fakeDeps struct {
	mu        sync.Mutex
	files     map[string]string // OID → go.mod; a missing OID gives Missing
	failHead  map[string]bool   // OID → a failed read of that commit
	readErr   error             // fails the whole read
	dropHead  map[string]bool   // OID → a commit in a failed batch
	pullsErr  error
	cardsErr  error
	pulls     map[string][]pullRef // repo@sha → PRs
	cards     map[string]PR        // URL → card
	changed   map[string][]string  // head SHA → the files that the PR changes
	truncated map[string]bool      // head SHA → the list is the first page only
	filesErr  error
	reads     []string // OIDs that readFiles got
	fileHits  []string // head SHAs that prFiles got
	pullHits  int
	cardRefs  []pullRef
}

func (f *fakeDeps) readFiles(_ context.Context, _ string, ats []fileAt) (map[string]fileResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, at := range ats {
		f.reads = append(f.reads, at.OID)
	}
	if f.readErr != nil {
		return nil, f.readErr
	}
	out := map[string]fileResult{}
	var err error
	for _, at := range ats {
		if f.dropHead[at.OID] {
			err = errors.New("batch failed")
			continue
		}
		switch text, ok := f.files[at.OID]; {
		case f.failHead[at.OID]:
			out[at.OID] = fileResult{Err: errors.New("saml")}
		case ok:
			out[at.OID] = fileResult{Text: text}
		default:
			out[at.OID] = fileResult{Missing: true}
		}
	}
	return out, err
}

func (f *fakeDeps) prFiles(_ context.Context, prs []PR) (map[string]fileList, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]fileList{}
	for _, p := range prs {
		f.fileHits = append(f.fileHits, p.HeadOID)
		if f.filesErr == nil {
			out[p.HeadOID] = fileList{Paths: f.changed[p.HeadOID], Truncated: f.truncated[p.HeadOID]}
		}
	}
	return out, f.filesErr
}

func (f *fakeDeps) commitPulls(_ context.Context, repo, sha string) ([]pullRef, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.pullHits++
	if f.pullsErr != nil {
		return nil, f.pullsErr
	}
	return f.pulls[repo+"@"+sha], nil
}

func (f *fakeDeps) pullCards(_ context.Context, refs []pullRef) ([]PR, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.cardRefs = append(f.cardRefs, refs...)
	if f.cardsErr != nil {
		return nil, f.cardsErr
	}
	var out []PR
	for _, r := range refs {
		if p, ok := f.cards[r.URL]; ok {
			out = append(out, p)
		}
	}
	return out, nil
}

const nexGoMod = `module github.com/AcmeCorp/engine

require (
	github.com/example-org/engine v0.2.19-0.20261124233335-d1ebf0b2f817
	github.com/example-org/runner.podman v0.0.0-20261120101010-aaaaaaaaaaaa
	github.com/example-org/runner.deno_isolate v0.0.0-20261121101010-cccccccccccc
	github.com/AcmeCorp/runner.vm v0.0.0-20261122101010-dddddddddddd
	github.com/other/lib v0.0.0-20261122101010-eeeeeeeeeeee
	github.com/nats-io/nats.go v1.37.0
)
`

// nexBaseGoMod is nex#227's go.mod at its base. At the head, nex#227 moves
// podman and deno_isolate up, adds firecracker and other/lib, and keeps nex.
const nexBaseGoMod = `module github.com/AcmeCorp/engine

require (
	github.com/example-org/engine v0.2.19-0.20261124233335-d1ebf0b2f817
	github.com/example-org/runner.podman v0.0.0-20261001101010-000000000000
	github.com/example-org/runner.deno_isolate v0.0.0-20261001101010-111111111111
	github.com/nats-io/nats.go v1.37.0
)
`

const (
	nex227 = "https://github.com/AcmeCorp/engine/pull/227"
	pod66  = "https://github.com/example-org/runner.podman/pull/66"
	deno30 = "https://github.com/example-org/runner.deno_isolate/pull/30"
)

func nexSnapshot() *Snapshot {
	return &Snapshot{
		Me: "joe",
		Mine: []PR{
			{URL: nex227, Repo: "AcmeCorp/engine", Number: 227, HeadOID: "head227", BaseOID: "base227"},
			{URL: pod66, Repo: "example-org/runner.podman", Number: 66, HeadOID: "head66"},
		},
	}
}

func nexFetcher() *fakeDeps {
	return &fakeDeps{
		files:   map[string]string{"head227": nexGoMod, "base227": nexBaseGoMod},
		changed: map[string][]string{"head66": {"main.go"}},
		pulls: map[string][]pullRef{
			// Each pin of nex#227 is a merged commit on main.
			"example-org/engine@d1ebf0b2f817":                       {{Repo: "example-org/engine", Number: 527, URL: "https://github.com/example-org/engine/pull/527"}},
			"example-org/runner.podman@aaaaaaaaaaaa":             {{Repo: "example-org/runner.podman", Number: 67, URL: "https://github.com/example-org/runner.podman/pull/67"}},
			"AcmeCorp/runner.vm@dddddddddddd": {{Repo: "AcmeCorp/runner.vm", Number: 20, URL: "https://github.com/AcmeCorp/runner.vm/pull/20"}},
			// This pin is in an open PR by someone else.
			"example-org/runner.deno_isolate@cccccccccccc": {
				{Repo: "example-org/runner.deno_isolate", Number: 24, URL: "https://github.com/example-org/runner.deno_isolate/pull/24"},
				{Repo: "example-org/runner.deno_isolate", Number: 30, URL: deno30, Open: true},
			},
		},
		cards: map[string]PR{deno30: {URL: deno30, Repo: "example-org/runner.deno_isolate", Number: 30, Title: "Add isolates", CI: "SUCCESS"}},
	}
}

var nexOrgs = []string{"AcmeCorp", "example-org"}

func edgeSet(es []DepEdge) map[string]bool {
	m := map[string]bool{}
	for _, e := range es {
		m[string(e.Kind)+" "+e.FromRepo+" "+e.FromPR+" -> "+e.ToPR] = true
	}
	return m
}

func TestDepEdges(t *testing.T) {
	r := NewDepReader()
	f := nexFetcher()
	r.Run(context.Background(), f, nexSnapshot(), nexOrgs)
	g := r.Graph()

	got := edgeSet(g.Edges)
	want := []string{
		"repo example-org/engine  -> " + nex227,
		"repo example-org/runner.podman  -> " + nex227,
		"repo example-org/runner.deno_isolate  -> " + nex227,
		"repo AcmeCorp/runner.vm  -> " + nex227,
		"repo other/lib  -> " + nex227,
		"likely example-org/runner.podman " + pod66 + " -> " + nex227,
		"exact example-org/runner.deno_isolate " + deno30 + " -> " + nex227,
	}
	for _, w := range want {
		if !got[w] {
			t.Errorf("missing edge %q", w)
		}
	}
	if len(g.Edges) != len(want) {
		t.Errorf("got %d edges, want %d: %v", len(g.Edges), len(want), got)
	}
	if p, ok := g.Reached[deno30]; !ok || p.Title != "Add isolates" || p.CI != "SUCCESS" {
		t.Errorf("reached = %+v", g.Reached)
	}
	if len(f.cardRefs) != 1 || f.cardRefs[0].URL != deno30 {
		t.Errorf("card refs = %+v", f.cardRefs)
	}
	// other/lib is not one of the orgs, so honk does not look up its pin.
	if f.pullHits != 4 {
		t.Errorf("commit pulls calls = %d, want 4", f.pullHits)
	}
	if deps := g.Deps[nex227]; len(deps) != 6 || deps[0].Repo != "example-org/engine" {
		t.Errorf("deps = %+v", deps)
	}
}

func TestDepOpenOnly(t *testing.T) {
	r := NewDepReader()
	r.Run(context.Background(), nexFetcher(), nexSnapshot(), nexOrgs)
	for _, e := range r.Graph().Edges {
		if e.Kind == EdgeExact && e.FromPR != deno30 {
			t.Errorf("exact edge from a merged PR: %+v", e)
		}
	}
}

func TestDepForOrgs(t *testing.T) {
	r := NewDepReader()
	r.Run(context.Background(), nexFetcher(), nexSnapshot(), nexOrgs)
	g := r.Graph()

	only := g.ForOrgs([]string{"acmecorp"})
	if len(only.Edges) != 1 || only.Edges[0].FromRepo != "AcmeCorp/runner.vm" {
		t.Errorf("edges = %+v", only.Edges)
	}
	if len(only.Reached) != 0 {
		t.Errorf("reached = %+v", only.Reached)
	}
	if deps := only.Deps[nex227]; len(deps) != 1 || deps[0].Repo != "AcmeCorp/runner.vm" {
		t.Errorf("deps = %+v", deps)
	}

	all := g.ForOrgs(nexOrgs)
	if len(all.Edges) != len(g.Edges)-1 { // less other/lib
		t.Errorf("got %d edges, want %d", len(all.Edges), len(g.Edges)-1)
	}
	if _, ok := all.Reached[deno30]; !ok {
		t.Errorf("reached = %+v", all.Reached)
	}
}

func TestDepModuleLine(t *testing.T) {
	r := NewDepReader()
	f := &fakeDeps{files: map[string]string{
		"h1": "module github.com/AcmeCorp/proxy-engine\n",
		"h2": "module github.com/example-org/app\nrequire github.com/AcmeCorp/proxy-engine v0.0.0-20261101000000-abcdefabcdef\n",
	}, changed: map[string][]string{"h1": {"caddy.go"}}}
	// b2 has no go.mod, so u2 adds proxy-engine.
	snap := &Snapshot{Mine: []PR{
		{URL: "u1", Repo: "example-org/engine-proxy", HeadOID: "h1"},
		{URL: "u2", Repo: "example-org/app", HeadOID: "h2", BaseOID: "b2"},
	}}
	r.Run(context.Background(), f, snap, []string{"example-org"})
	got := edgeSet(r.Graph().Edges)
	if !got["likely example-org/engine-proxy u1 -> u2"] || !got["repo example-org/engine-proxy  -> u2"] {
		t.Errorf("edges = %v", got)
	}
}

func TestDepCache(t *testing.T) {
	r := NewDepReader()
	clock := now
	r.now = func() time.Time { return clock }
	f := nexFetcher()
	snap := nexSnapshot()
	r.Run(context.Background(), f, snap, nexOrgs)
	r.Run(context.Background(), f, snap, nexOrgs)
	if len(f.reads) != 3 { // head227, base227 and head66, once each
		t.Errorf("reads = %v", f.reads)
	}
	if f.pullHits != 4 {
		t.Errorf("commit pulls calls = %d, want 4", f.pullHits)
	}

	clock = clock.Add(depRetry)
	r.Run(context.Background(), f, snap, nexOrgs)
	if len(f.reads) != 3 {
		t.Errorf("go.mod was read again: %v", f.reads)
	}
	if f.pullHits != 8 {
		t.Errorf("commit pulls calls = %d, want 8 after expiry", f.pullHits)
	}
}

func TestDepFailedRead(t *testing.T) {
	r := NewDepReader()
	clock := now
	r.now = func() time.Time { return clock }

	// A failed PR is cached like a success, so it does not warn every poll.
	f := &fakeDeps{files: map[string]string{"head227": nexGoMod}, failHead: map[string]bool{"head227": true}}
	snap := nexSnapshot()
	r.Run(context.Background(), f, snap, nexOrgs)
	r.Run(context.Background(), f, snap, nexOrgs)
	if len(f.reads) != 3 {
		t.Errorf("reads = %v", f.reads)
	}

	// A failed call is tried again after depRetry.
	r = NewDepReader()
	r.now = func() time.Time { return clock }
	f = &fakeDeps{readErr: errors.New("502")}
	r.Run(context.Background(), f, snap, nexOrgs)
	r.Run(context.Background(), f, snap, nexOrgs)
	if len(f.reads) != 3 {
		t.Errorf("reads = %v", f.reads)
	}
	clock = clock.Add(depRetry)
	r.Run(context.Background(), f, snap, nexOrgs)
	if len(f.reads) != 6 {
		t.Errorf("reads after retry = %v", f.reads)
	}

	// A bad go.mod gives no deps and no error.
	r = NewDepReader()
	r.Run(context.Background(), &fakeDeps{files: map[string]string{"head227": "require (((("}}, snap, nexOrgs)
	if g := r.Graph(); len(g.Edges) != 0 || len(g.Deps) != 0 {
		t.Errorf("graph = %+v", g)
	}
}

func TestReadDepsLeavesPollAlone(t *testing.T) {
	snap := nexSnapshot()
	tr := &tray{
		settings: Settings{ExcludeOrgs: []string{"other"}},
		seenOrgs: map[string]bool{"AcmeCorp": true, "example-org": true, "other": true},
		deps:     NewDepReader(),
		snap:     snap,
	}
	tr.readDeps(&fakeDeps{readErr: errors.New("502")}, snap)
	if tr.pollErr != nil || tr.snap != snap {
		t.Errorf("poll state changed: err %v", tr.pollErr)
	}

	orgs := tr.depOrgs()
	slices.Sort(orgs)
	if !slices.Equal(orgs, []string{"AcmeCorp", "example-org"}) {
		t.Errorf("dep orgs = %v", orgs)
	}

	tr.deps = NewDepReader()
	tr.readDeps(nexFetcher(), snap)
	for _, e := range tr.depGraph().Edges {
		if repoOwner(e.FromRepo) == "other" {
			t.Errorf("edge from a skipped org: %+v", e)
		}
	}
}

func TestParseGoModReplaceOrder(t *testing.T) {
	m, err := goModParser{}.Parse([]byte(`module example.com/app

require github.com/x/x v1.0.0

replace github.com/x/x => ../x

replace github.com/x/x v1.0.0 => github.com/fork/x v0.0.0-20261101000000-bbbbbbbbbbbb
`))
	if err != nil {
		t.Fatal(err)
	}
	want := Dep{Module: "github.com/fork/x", Version: "v0.0.0-20261101000000-bbbbbbbbbbbb", SHA: "bbbbbbbbbbbb"}
	if len(m.Deps) != 1 || m.Deps[0] != want {
		t.Errorf("deps = %+v, want %+v", m.Deps, want)
	}
}

func TestValidRepo(t *testing.T) {
	for repo, want := range map[string]bool{
		"example-org/runner.podman": true,
		"a_b/c-d.e":                true,
		"o/bad%2Fname":             false,
		"o/..":                     false,
		"o/":                       false,
		"o/a?b":                    false,
		"noslash":                  false,
	} {
		if got := validRepo(repo); got != want {
			t.Errorf("validRepo(%q) = %v, want %v", repo, got, want)
		}
	}

	r := NewDepReader()
	f := &fakeDeps{files: map[string]string{"h": "module github.com/o/app\nrequire github.com/o/bad%2Fname v0.0.0-20261101000000-abcdefabcdef\n"}}
	r.Run(context.Background(), f, &Snapshot{Mine: []PR{{URL: "u", Repo: "o/app", HeadOID: "h"}}}, []string{"o"})
	if f.pullHits != 0 {
		t.Errorf("commit pulls calls = %d, want 0", f.pullHits)
	}
	if deps := r.Graph().Deps["u"]; len(deps) != 1 || deps[0].SHA == "" {
		t.Errorf("deps = %+v", deps)
	}
}

// countWarns sets a default logger that counts the warnings with msg.
func countWarns(t *testing.T, msg string) *int {
	n := new(int)
	old := slog.Default()
	slog.SetDefault(slog.New(countHandler{msg: msg, n: n}))
	t.Cleanup(func() { slog.SetDefault(old) })
	return n
}

type countHandler struct {
	msg string
	n   *int
}

func (h countHandler) Enabled(context.Context, slog.Level) bool { return true }
func (h countHandler) Handle(_ context.Context, r slog.Record) error {
	if r.Message == h.msg {
		*h.n++
	}
	return nil
}
func (h countHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h countHandler) WithGroup(string) slog.Handler      { return h }

func TestDepPartialRead(t *testing.T) {
	warns := countWarns(t, "read manifests")
	r := NewDepReader()
	clock := now
	r.now = func() time.Time { return clock }
	f := nexFetcher()
	f.dropHead = map[string]bool{"head66": true}
	snap := nexSnapshot()

	r.Run(context.Background(), f, snap, nexOrgs)
	if len(r.Graph().Deps[nex227]) == 0 {
		t.Error("the batch that worked lost its result")
	}
	r.Run(context.Background(), f, snap, nexOrgs)
	clock = clock.Add(depRetry)
	r.Run(context.Background(), f, snap, nexOrgs)
	if !slices.Equal(f.reads, []string{"head227", "base227", "head66", "head66"}) {
		t.Errorf("reads = %v", f.reads)
	}
	if *warns != 1 {
		t.Errorf("warnings = %d, want 1", *warns)
	}
}

func TestDepPullsFailure(t *testing.T) {
	warns := countWarns(t, "commit pulls")
	r := NewDepReader()
	clock := now
	r.now = func() time.Time { return clock }
	f := nexFetcher()
	f.pullsErr = errors.New("403")
	snap := nexSnapshot()

	r.Run(context.Background(), f, snap, nexOrgs)
	r.Run(context.Background(), f, snap, nexOrgs)
	if f.pullHits != 4 {
		t.Errorf("commit pulls calls = %d, want 4: a failure is cached", f.pullHits)
	}
	for _, e := range r.Graph().Edges {
		if e.Kind == EdgeExact {
			t.Errorf("exact edge after a failed call: %+v", e)
		}
	}

	clock = clock.Add(depRetry)
	r.Run(context.Background(), f, snap, nexOrgs)
	if f.pullHits != 8 {
		t.Errorf("commit pulls calls = %d, want 8 after depRetry", f.pullHits)
	}
	if *warns != 4 {
		t.Errorf("warnings = %d, want 4: one per pin", *warns)
	}

	f.pullsErr = nil
	clock = clock.Add(depRetry)
	r.Run(context.Background(), f, snap, nexOrgs)
	if _, ok := edgeSet(r.Graph().Edges)["exact example-org/runner.deno_isolate "+deno30+" -> "+nex227]; !ok {
		t.Error("no exact edge after the call worked")
	}
}

func TestDepCardsFailure(t *testing.T) {
	r := NewDepReader()
	f := nexFetcher()
	snap := nexSnapshot()
	r.Run(context.Background(), f, snap, nexOrgs)

	f.cardsErr = errors.New("502")
	r.Run(context.Background(), f, snap, nexOrgs)
	if p, ok := r.Graph().Reached[deno30]; !ok || p.Title != "Add isolates" {
		t.Errorf("reached = %+v", r.Graph().Reached)
	}
	if len(f.cardRefs) != 2 {
		t.Errorf("card refs = %+v", f.cardRefs)
	}
}

func TestParseGoModIndirect(t *testing.T) {
	// The live case: shandler is a dep of a dep in nearly every Go PR.
	m, err := goModParser{}.Parse([]byte(`module github.com/AcmeCorp/engine

require (
	github.com/example-org/engine v0.2.19-0.20261124233335-d1ebf0b2f817
	example.dev/shandler v0.0.0-20260106145239-fd7f0bc7a73d // indirect
)
`))
	if err != nil {
		t.Fatal(err)
	}
	if len(m.Deps) != 2 || m.Deps[0].Indirect || !m.Deps[1].Indirect {
		t.Errorf("deps = %+v", m.Deps)
	}
}

func TestDepIndirect(t *testing.T) {
	const shandler = "example.dev/shandler v0.0.0-20260106145239-fd7f0bc7a73d"
	r := NewDepReader()
	f := &fakeDeps{
		files: map[string]string{
			"h24": "module example.dev/shandler\n",
			"h1":  "module github.com/o/app\nrequire " + shandler + " // indirect\n",
			"h2":  "module github.com/o/svc\nrequire " + shandler + "\n",
			"b2":  "module github.com/o/svc\nrequire " + shandler + " // indirect\n",
		},
		changed: map[string][]string{"h24": {"handler.go"}},
	}
	snap := &Snapshot{Mine: []PR{
		{URL: "u24", Repo: "o/slog-handler", HeadOID: "h24"},
		{URL: "u1", Repo: "o/app", HeadOID: "h1"},
		{URL: "u2", Repo: "o/svc", HeadOID: "h2", BaseOID: "b2"},
	}}
	r.Run(context.Background(), f, snap, []string{"o"})
	got := edgeSet(r.Graph().Edges)
	// An indirect dep makes no edge. A dep that turns direct at the same
	// version makes a repo edge, but it is not a bump, so no likely edge.
	want := map[string]bool{"repo o/slog-handler  -> u2": true}
	if !maps.Equal(got, want) {
		t.Errorf("edges = %v, want %v", got, want)
	}
	for _, e := range r.Graph().Edges {
		if e.Bumped {
			t.Errorf("bumped edge: %+v", e)
		}
	}
}

func TestModuleDir(t *testing.T) {
	r := NewDepReader()
	r.modRepos["example.dev/shandler"] = "some-dev/slog-handler"
	for mod, want := range map[string]string{
		"github.com/AcmeCorp/api-server/go/cp-shared":    "go/cp-shared/",
		"github.com/AcmeCorp/api-server/go/cp-shared/v3": "go/cp-shared/",
		"github.com/example-org/plugin-sdk/v2":                "",
		"github.com/example-org/engine":                                  "",
		"github.com/example-org/kit.go/natsext":                     "natsext/",
		"example.dev/shandler":                                      "",
		"example.dev/shandler/sub":                                  "sub/",
		"gopkg.in/yaml.v3":                                           "",
	} {
		if _, got := r.locate(mod); got != want {
			t.Errorf("locate(%q) dir = %q, want %q", mod, got, want)
		}
	}
}

func TestFileListTouches(t *testing.T) {
	l := fileList{Paths: []string{"web/app.ts", "go/cp-shared/x.go"}}
	if !l.touches("go/cp-shared/") || !l.touches("") || l.touches("go/cp-api/") || l.touches("go/cp/") {
		t.Error("touches is wrong")
	}
	if !(fileList{Truncated: true}).touches("go/cp-api/") {
		t.Error("a truncated list must match any folder")
	}
}

const (
	protect848 = "https://github.com/AcmeCorp/guard/pull/848"
	cp5098     = "https://github.com/AcmeCorp/api-server/pull/5098"
	cpPin      = "v0.0.0-20260713213642-9e7fa19daebd"
)

// cpCase is the live case of protect#848: it pins cp-shared at a commit that
// merged in July, and you have an unrelated open PR in api-server.
func cpCase(created time.Time, changed []string) (*Snapshot, *fakeDeps) {
	snap := &Snapshot{Mine: []PR{
		{URL: protect848, Repo: "AcmeCorp/guard", Number: 848, HeadOID: "hp", BaseOID: "bp"},
		{URL: cp5098, Repo: "AcmeCorp/api-server", Number: 5098, HeadOID: "hc", BaseOID: "bc", CreatedAt: created},
	}}
	f := &fakeDeps{
		files: map[string]string{
			"hp": "module github.com/AcmeCorp/guard\nrequire github.com/AcmeCorp/api-server/go/cp-shared " + cpPin + "\n",
			"bp": "module github.com/AcmeCorp/guard\nrequire github.com/AcmeCorp/api-server/go/cp-shared v0.0.0-20260601000000-aaaaaaaaaaaa\n",
			// api-server's own module pins cp-shared too: a self dep.
			"hc": "module github.com/AcmeCorp/api-server\nrequire github.com/AcmeCorp/api-server/go/cp-shared v0.0.0-20261101000000-bbbbbbbbbbbb\n",
		},
		changed: map[string][]string{"hc": changed},
	}
	return snap, f
}

func TestDepLikelyRules(t *testing.T) {
	july := time.Date(2026, 7, 1, 0, 0, 0, 0, time.UTC)
	nov := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	pinTime, _ := module.PseudoVersionTime(cpPin)
	likely := "likely AcmeCorp/api-server " + cp5098 + " -> " + protect848
	for _, c := range []struct {
		name      string
		created   time.Time
		changed   []string
		truncated bool
		want      bool
	}{
		{"opened before the pin, changes cp-shared", july, []string{"go/cp-shared/x.go"}, false, true},
		{"opened 5 minutes after the pin", pinTime.Add(5 * time.Minute), []string{"go/cp-shared/x.go"}, false, true},
		{"opened 30 days after the pin", pinTime.Add(30 * 24 * time.Hour), []string{"go/cp-shared/x.go"}, false, false},
		{"opened months after the pin", nov, []string{"go/cp-shared/x.go"}, false, false},
		{"changes another folder", july, []string{"web/app.ts", "go/cp-api/y.go"}, false, false},
		{"truncated list", july, []string{"web/app.ts"}, true, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			snap, f := cpCase(c.created, c.changed)
			f.truncated = map[string]bool{"hc": c.truncated}
			r := NewDepReader()
			r.Run(context.Background(), f, snap, []string{"AcmeCorp"})
			got := edgeSet(r.Graph().Edges)
			if got[likely] != c.want {
				t.Errorf("likely edge = %v, want %v: %v", got[likely], c.want, got)
			}
			if !got["repo AcmeCorp/api-server  -> "+protect848] {
				t.Errorf("no repo edge: %v", got)
			}
			for e := range got {
				if strings.HasSuffix(e, "-> "+cp5098) {
					t.Errorf("self dep made an edge: %s", e)
				}
			}
			if f.pullHits != 1 {
				t.Errorf("commit pulls calls = %d, want 1: the self dep is not looked up", f.pullHits)
			}
		})
	}
}

func TestDepBump(t *testing.T) {
	july := time.Date(2026, 7, 1, 0, 0, 0, 0, time.UTC)
	likely := "likely AcmeCorp/api-server " + cp5098 + " -> " + protect848
	for _, c := range []struct {
		name, base string
		bumped     bool
	}{
		{"moves the pin up", "v0.0.0-20260601000000-aaaaaaaaaaaa", true},
		{"keeps the pin", cpPin, false},
		{"the base moved past the head", "v0.0.0-20261001000000-cccccccccccc", false},
		{"adds the module", "", true},
	} {
		t.Run(c.name, func(t *testing.T) {
			snap, f := cpCase(july, []string{"go/cp-shared/x.go"})
			f.files["bp"] = "module github.com/AcmeCorp/guard\n"
			if c.base != "" {
				f.files["bp"] += "require github.com/AcmeCorp/api-server/go/cp-shared " + c.base + "\n"
			}
			r := NewDepReader()
			r.Run(context.Background(), f, snap, []string{"AcmeCorp"})
			g := r.Graph()
			if got := edgeSet(g.Edges)[likely]; got != c.bumped {
				t.Errorf("likely edge = %v, want %v", got, c.bumped)
			}
			for _, e := range g.Edges {
				if e.Bumped != c.bumped {
					t.Errorf("bumped = %v, want %v: %+v", e.Bumped, c.bumped, e)
				}
			}
		})
	}

	// A base that honk cannot read gives no bump.
	snap, f := cpCase(july, []string{"go/cp-shared/x.go"})
	f.failHead = map[string]bool{"bp": true}
	r := NewDepReader()
	r.Run(context.Background(), f, snap, []string{"AcmeCorp"})
	for _, e := range r.Graph().Edges {
		if e.Bumped || e.Kind == EdgeLikely {
			t.Errorf("edge without a base: %+v", e)
		}
	}
}

func TestDepBumpExact(t *testing.T) {
	r := NewDepReader()
	f := nexFetcher()
	r.Run(context.Background(), f, nexSnapshot(), nexOrgs)
	bumps := map[string]bool{}
	for _, e := range r.Graph().Edges {
		bumps[string(e.Kind)+" "+e.FromRepo] = e.Bumped
	}
	want := map[string]bool{
		"repo example-org/engine":                       false,
		"repo example-org/runner.podman":             true,
		"repo example-org/runner.deno_isolate":       true,
		"repo AcmeCorp/runner.vm": true,
		"repo other/lib":                            true,
		"exact example-org/runner.deno_isolate":      true,
		"likely example-org/runner.podman":           true,
	}
	if !maps.Equal(bumps, want) {
		t.Errorf("bumps = %v, want %v", bumps, want)
	}
}

func TestDepFileListCache(t *testing.T) {
	r := NewDepReader()
	clock := now
	r.now = func() time.Time { return clock }
	snap, f := cpCase(time.Time{}, []string{"go/cp-shared/x.go"})
	snap.Mine = append(snap.Mine, PR{URL: "https://github.com/AcmeCorp/docs/pull/1", Repo: "AcmeCorp/docs", Number: 1, HeadOID: "hd"})
	f.filesErr = errors.New("502")
	r.Run(context.Background(), f, snap, []string{"AcmeCorp"})
	r.Run(context.Background(), f, snap, []string{"AcmeCorp"})
	if !slices.Equal(f.fileHits, []string{"hc"}) {
		t.Errorf("file reads = %v: only PRs in a dependency repo, and a failure waits", f.fileHits)
	}
	for _, e := range r.Graph().Edges {
		if e.Kind == EdgeLikely {
			t.Errorf("likely edge without a file list: %+v", e)
		}
	}

	f.filesErr = nil
	clock = clock.Add(depRetry)
	r.Run(context.Background(), f, snap, []string{"AcmeCorp"})
	r.Run(context.Background(), f, snap, []string{"AcmeCorp"})
	if !slices.Equal(f.fileHits, []string{"hc", "hc"}) {
		t.Errorf("file reads = %v: a list is kept by head SHA", f.fileHits)
	}
	if !edgeSet(r.Graph().Edges)["likely AcmeCorp/api-server "+cp5098+" -> "+protect848] {
		t.Error("no likely edge after the list came")
	}
}

func TestDepPrune(t *testing.T) {
	r := NewDepReader()
	f := nexFetcher()
	snap := nexSnapshot()
	r.Run(context.Background(), f, snap, nexOrgs)
	if len(r.manifests) != 3 || len(r.files) != 1 || len(r.pulls) != 4 {
		t.Fatalf("caches: %d manifests, %d files, %d pulls", len(r.manifests), len(r.files), len(r.pulls))
	}
	r.warned[manifestKey("head227", "go.mod")] = true

	snap.Mine = snap.Mine[1:] // nex#227 merged
	r.Run(context.Background(), f, snap, nexOrgs)
	if len(r.manifests) != 1 || len(r.pulls) != 0 || len(r.warned) != 0 {
		t.Errorf("caches: %v manifests, %v pulls, %v warned", r.manifests, r.pulls, r.warned)
	}
	if len(r.files) != 0 {
		t.Errorf("files = %v: pod66 is no longer in a dependency repo of any PR", r.files)
	}
}
