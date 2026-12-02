package main

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"sync"
	"testing"
	"time"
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
		if got := r.repoOf(mod); got != want {
			t.Errorf("repoOf(%q) = %q, want %q", mod, got, want)
		}
	}
}

// fakeDeps is a depFetcher with fixed answers.
type fakeDeps struct {
	mu       sync.Mutex
	files    map[string]string // head SHA → go.mod; a missing head gives Missing
	failHead map[string]bool   // head SHA → a failed read of that PR
	readErr  error             // fails the whole read
	dropHead map[string]bool   // head SHA → a PR in a failed batch
	pullsErr error
	cardsErr error
	pulls    map[string][]pullRef // repo@sha → PRs
	cards    map[string]PR        // URL → card
	reads    []string             // head SHAs that readFiles got
	pullHits int
	cardRefs []pullRef
}

func (f *fakeDeps) readFiles(_ context.Context, _ string, prs []PR) (map[string]fileResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, p := range prs {
		f.reads = append(f.reads, p.HeadOID)
	}
	if f.readErr != nil {
		return nil, f.readErr
	}
	out := map[string]fileResult{}
	var err error
	for _, p := range prs {
		if f.dropHead[p.HeadOID] {
			err = errors.New("batch failed")
			continue
		}
		switch text, ok := f.files[p.HeadOID]; {
		case f.failHead[p.HeadOID]:
			out[p.HeadOID] = fileResult{Err: errors.New("saml")}
		case ok:
			out[p.HeadOID] = fileResult{Text: text}
		default:
			out[p.HeadOID] = fileResult{Missing: true}
		}
	}
	return out, err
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

const (
	nex227 = "https://github.com/AcmeCorp/engine/pull/227"
	pod66  = "https://github.com/example-org/runner.podman/pull/66"
	deno30 = "https://github.com/example-org/runner.deno_isolate/pull/30"
)

func nexSnapshot() *Snapshot {
	return &Snapshot{
		Me: "joe",
		Mine: []PR{
			{URL: nex227, Repo: "AcmeCorp/engine", Number: 227, HeadOID: "head227"},
			{URL: pod66, Repo: "example-org/runner.podman", Number: 66, HeadOID: "head66"},
		},
	}
}

func nexFetcher() *fakeDeps {
	return &fakeDeps{
		files: map[string]string{"head227": nexGoMod},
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
	}}
	snap := &Snapshot{Mine: []PR{
		{URL: "u1", Repo: "example-org/engine-proxy", HeadOID: "h1"},
		{URL: "u2", Repo: "example-org/app", HeadOID: "h2"},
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
	if len(f.reads) != 2 { // head227 and head66, once each
		t.Errorf("reads = %v", f.reads)
	}
	if f.pullHits != 4 {
		t.Errorf("commit pulls calls = %d, want 4", f.pullHits)
	}

	clock = clock.Add(depRetry)
	r.Run(context.Background(), f, snap, nexOrgs)
	if len(f.reads) != 2 {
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
	if len(f.reads) != 2 {
		t.Errorf("reads = %v", f.reads)
	}

	// A failed call is tried again after depRetry.
	r = NewDepReader()
	r.now = func() time.Time { return clock }
	f = &fakeDeps{readErr: errors.New("502")}
	r.Run(context.Background(), f, snap, nexOrgs)
	r.Run(context.Background(), f, snap, nexOrgs)
	if len(f.reads) != 2 {
		t.Errorf("reads = %v", f.reads)
	}
	clock = clock.Add(depRetry)
	r.Run(context.Background(), f, snap, nexOrgs)
	if len(f.reads) != 4 {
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
	if !slices.Equal(f.reads, []string{"head227", "head66", "head66"}) {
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
