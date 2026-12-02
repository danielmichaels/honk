package main

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"errors"
	"fmt"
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
		{Module: "github.com/local/thing", Version: "v1.0.0", Local: "../thing"},
	}
	if !slices.Equal(m.Deps, want) {
		t.Errorf("deps =\n%+v\nwant\n%+v", m.Deps, want)
	}
}

func TestRepoOf(t *testing.T) {
	r := NewDepReader()
	r.modRepos["github.com/acmecorp/proxy-engine"] = modHome{repo: "example-org/engine-proxy"}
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
	files     map[string]string            // commit OID → the root go.mod
	tree      map[string]map[string]string // commit OID → path → text of more files
	links     map[string]map[string]string // commit OID → path → the gitlink's commit
	failHead  map[string]bool              // commit OID → a failed read of that commit
	readErr   error                        // fails every read
	dropHead  map[string]bool              // commit OID → a commit in a failed batch
	failTree  map[string]bool              // repo → a failed read of every tree that is not a commit's root
	pullsErr  error
	cardsErr  error
	pulls     map[string][]pullRef // repo@sha → PRs
	cards     map[string]PR        // URL → card
	changed   map[string][]string  // head SHA → the files that the PR changes
	truncated map[string]bool      // head SHA → the list is the first page only
	filesErr  error
	reads     []string // OIDs that readTrees got
	blobReads []string // OIDs that readBlobs got
	fileHits  []string // head SHAs that prFiles got
	pullHits  int
	cardRefs  []pullRef
}

func fakeOID(prefix, s string) string {
	h := sha1.Sum([]byte(s))
	return prefix + hex.EncodeToString(h[:8])
}

// objects builds the git objects of every commit: the root tree of a commit
// is under the commit OID, and other trees and blobs are under hashes of
// their content, so two commits share a folder that did not change.
func (f *fakeDeps) objects() (trees map[string][]treeEntry, blobs map[string]string) {
	trees, blobs = map[string][]treeEntry{}, map[string]string{}
	var build func(paths map[string]string, links map[string]string) []treeEntry
	build = func(paths, links map[string]string) []treeEntry {
		var out []treeEntry
		subs, subLinks := map[string]map[string]string{}, map[string]map[string]string{}
		for p, text := range paths {
			if dir, rest, ok := strings.Cut(p, "/"); ok {
				if subs[dir] == nil {
					subs[dir] = map[string]string{}
				}
				subs[dir][rest] = text
				continue
			}
			oid := fakeOID("b", text)
			blobs[oid] = text
			out = append(out, treeEntry{Name: p, Type: "blob", OID: oid})
		}
		for p, oid := range links {
			if dir, rest, ok := strings.Cut(p, "/"); ok {
				if subLinks[dir] == nil {
					subLinks[dir] = map[string]string{}
				}
				subLinks[dir][rest] = oid
				continue
			}
			out = append(out, treeEntry{Name: p, Type: "commit", OID: oid})
		}
		for _, dir := range slices.Sorted(maps.Keys(subs)) {
			entries := build(subs[dir], subLinks[dir])
			delete(subLinks, dir)
			oid := fakeOID("t", fmt.Sprint(entries))
			trees[oid] = entries
			out = append(out, treeEntry{Name: dir, Type: "tree", OID: oid})
		}
		for dir, l := range subLinks {
			entries := build(nil, l)
			oid := fakeOID("t", fmt.Sprint(entries))
			trees[oid] = entries
			out = append(out, treeEntry{Name: dir, Type: "tree", OID: oid})
		}
		slices.SortFunc(out, func(a, b treeEntry) int { return strings.Compare(a.Name, b.Name) })
		return out
	}
	commits := map[string]bool{}
	for _, m := range []map[string]string{f.files} {
		for c := range m {
			commits[c] = true
		}
	}
	for c := range f.tree {
		commits[c] = true
	}
	for c := range f.links {
		commits[c] = true
	}
	for c := range commits {
		paths := maps.Clone(f.tree[c])
		if paths == nil {
			paths = map[string]string{}
		}
		if text, ok := f.files[c]; ok {
			paths["go.mod"] = text
		}
		trees[c] = build(paths, f.links[c])
	}
	return trees, blobs
}

func (f *fakeDeps) readTrees(_ context.Context, ats []fileAt) (map[string]treeResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, at := range ats {
		f.reads = append(f.reads, at.OID)
	}
	if f.readErr != nil {
		return nil, f.readErr
	}
	trees, _ := f.objects()
	out := map[string]treeResult{}
	var err error
	for _, at := range ats {
		if old, ok := out[at.OID]; ok && old.Err == nil {
			continue
		}
		switch entries, ok := trees[at.OID]; {
		case f.dropHead[at.OID]:
			err = errors.New("batch failed")
		case f.failHead[at.OID], f.failTree[at.Repo] && strings.HasPrefix(at.OID, "t"):
			out[at.OID] = treeResult{Err: errors.New("saml")}
		case ok:
			out[at.OID] = treeResult{Entries: entries}
		default:
			out[at.OID] = treeResult{Entries: []treeEntry{}}
		}
	}
	return out, err
}

func (f *fakeDeps) readBlobs(_ context.Context, ats []fileAt) (map[string]fileResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, at := range ats {
		f.blobReads = append(f.blobReads, at.OID)
	}
	if f.readErr != nil {
		return nil, f.readErr
	}
	_, blobs := f.objects()
	out := map[string]fileResult{}
	for _, at := range ats {
		if text, ok := blobs[at.OID]; ok {
			out[at.OID] = fileResult{Text: text}
		} else {
			out[at.OID] = fileResult{Err: errors.New("no blob")}
		}
	}
	return out, nil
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
	r.modRepos["example.dev/shandler"] = modHome{repo: "some-dev/slog-handler"}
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
	if len(r.listings) != 3 || len(r.trees) != 3 || len(r.manifests) != 2 || len(r.files) != 1 || len(r.pulls) != 4 {
		t.Fatalf("caches: %d listings, %d trees, %d manifests, %d files, %d pulls", len(r.listings), len(r.trees), len(r.manifests), len(r.files), len(r.pulls))
	}
	r.warned[manifestKey("head227", "tree")] = true

	snap.Mine = snap.Mine[1:] // nex#227 merged
	r.Run(context.Background(), f, snap, nexOrgs)
	if len(r.listings) != 1 || len(r.trees) != 1 || len(r.manifests) != 0 || len(r.pulls) != 0 || len(r.warned) != 0 {
		t.Errorf("caches: %v listings, %v trees, %v manifests, %v pulls, %v warned", r.listings, r.trees, r.manifests, r.pulls, r.warned)
	}
	if len(r.files) != 0 {
		t.Errorf("files = %v: pod66 is no longer in a dependency repo of any PR", r.files)
	}
}

func listedFiles(r *DepReader, oid string) []string {
	var out []string
	for _, f := range r.listings[oid].files {
		out = append(out, f.Dir+f.File)
	}
	slices.Sort(out)
	return out
}

func TestDepWalk(t *testing.T) {
	mod := func(name string) string { return "module example.com/" + name + "\n" }
	for _, c := range []struct {
		name  string
		files map[string]string
		want  []string
	}{
		{"root and nested", map[string]string{"go.mod": mod("a"), "cmd/nex/go.mod": mod("b"), "cmd/nex/main.go": "package main"}, []string{"cmd/nex/go.mod", "go.mod"}},
		{"nested only", map[string]string{"tests/go.mod": mod("t"), "tools/go.mod": mod("u"), "README.md": "hi"}, []string{"tests/go.mod", "tools/go.mod"}},
		{"skipped folders", map[string]string{
			"go.mod": mod("a"), "vendor/x/go.mod": mod("v"), "pkg/testdata/go.mod": mod("td"),
			".github/go.mod": mod("gh"), "_old/go.mod": mod("old"), "web/node_modules/go.mod": mod("nm"),
		}, []string{"go.mod"}},
		{"depth", map[string]string{"a/b/c/d/go.mod": mod("d4"), "a/b/c/d/e/go.mod": mod("d5")}, []string{"a/b/c/d/go.mod"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := NewDepReader()
			f := &fakeDeps{tree: map[string]map[string]string{"h": c.files}}
			r.Run(context.Background(), f, &Snapshot{Mine: []PR{{URL: "u", Repo: "o/r", HeadOID: "h"}}}, nil)
			if got := listedFiles(r, "h"); !slices.Equal(got, c.want) {
				t.Errorf("files = %v, want %v", got, c.want)
			}
		})
	}

	warns := countWarns(t, "manifest search cut short")
	files := map[string]string{}
	for i := range walkFiles + 5 {
		files[fmt.Sprintf("m%02d/go.mod", i)] = mod(fmt.Sprint(i))
	}
	r := NewDepReader()
	f := &fakeDeps{tree: map[string]map[string]string{"h": files}}
	snap := &Snapshot{Mine: []PR{{URL: "u", Repo: "o/r", HeadOID: "h"}}}
	r.Run(context.Background(), f, snap, nil)
	r.Run(context.Background(), f, snap, nil)
	if got := listedFiles(r, "h"); len(got) != walkFiles {
		t.Errorf("got %d files, want %d", len(got), walkFiles)
	}
	if *warns != 1 {
		t.Errorf("warnings = %d, want 1", *warns)
	}
}

func TestDepWalkCache(t *testing.T) {
	shared := "module github.com/o/r/lib\nrequire github.com/o/dep v0.0.0-20261101000000-aaaaaaaaaaaa\n"
	f := &fakeDeps{tree: map[string]map[string]string{
		"h": {"lib/go.mod": shared, "svc/go.mod": "module github.com/o/r/svc\nrequire github.com/o/dep v0.0.0-20261102000000-bbbbbbbbbbbb\n"},
		"b": {"lib/go.mod": shared, "svc/go.mod": "module github.com/o/r/svc\n"},
	}}
	snap := &Snapshot{Mine: []PR{{URL: "u", Repo: "o/r", HeadOID: "h", BaseOID: "b"}}}
	r := NewDepReader()
	r.Run(context.Background(), f, snap, nil)
	r.Run(context.Background(), f, snap, nil)
	// h, b, lib/ once for both, and svc/ twice as it differs.
	if len(f.reads) != 5 {
		t.Errorf("tree reads = %v", f.reads)
	}
	if len(f.blobReads) != 3 {
		t.Errorf("blob reads = %v", f.blobReads)
	}
}

func TestDepMerge(t *testing.T) {
	f := &fakeDeps{tree: map[string]map[string]string{"h": {
		"a/go.mod": "module github.com/o/r/a\nrequire (\n github.com/x/lib v1.2.0\n github.com/x/ind v1.0.0 // indirect\n)\n",
		"b/go.mod": "module github.com/o/r/b\nrequire (\n github.com/x/lib v1.3.0\n github.com/x/ind v1.0.0\n)\n",
		"c/go.mod": "module github.com/o/r/c\nrequire github.com/x/lib v1.1.0\n",
	}}}
	r := NewDepReader()
	r.Run(context.Background(), f, &Snapshot{Mine: []PR{{URL: "u", Repo: "o/r", HeadOID: "h"}}}, nil)
	got := map[string]Dep{}
	for _, d := range r.Graph().Deps["u"] {
		got[d.Module] = d
	}
	if len(got) != 2 || got["github.com/x/lib"].Version != "v1.3.0" || got["github.com/x/ind"].Indirect {
		t.Errorf("deps = %+v", got)
	}
}

func TestDepSiblings(t *testing.T) {
	// The repo was renamed, so its module lines name the old repo.
	f := &fakeDeps{tree: map[string]map[string]string{"h": {
		"go/a/go.mod": "module github.com/o/old/go/a\nrequire github.com/o/old/go/b v0.0.0-20261101000000-aaaaaaaaaaaa\n",
		"go/b/go.mod": "module github.com/o/old/go/b\nrequire (\n github.com/o/lib v0.0.0-20261101000000-bbbbbbbbbbbb\n github.com/x/y v0.0.0-20261101000000-cccccccccccc\n)\nreplace github.com/o/lib => ../lib\n",
	}}}
	r := NewDepReader()
	r.Run(context.Background(), f, &Snapshot{Mine: []PR{{URL: "u", Repo: "o/new", HeadOID: "h"}}}, []string{"o"})
	if got := edgeSet(r.Graph().Edges); !maps.Equal(got, map[string]bool{"repo x/y  -> u": true}) {
		t.Errorf("edges = %v", got)
	}
}

func TestDepBumpPerPath(t *testing.T) {
	const (
		old = "v0.0.0-20261001000000-aaaaaaaaaaaa"
		up  = "v0.0.0-20261101000000-bbbbbbbbbbbb"
	)
	req := func(mod, v string) string {
		return "module github.com/o/r/" + mod + "\nrequire github.com/o/dep " + v + "\n"
	}
	for _, c := range []struct {
		name       string
		head, base map[string]string
		want       bool
	}{
		{"one module moves up", map[string]string{"a/go.mod": req("a", up), "b/go.mod": req("b", old)}, map[string]string{"a/go.mod": req("a", old), "b/go.mod": req("b", old)}, true},
		{"no module moves", map[string]string{"a/go.mod": req("a", old), "b/go.mod": req("b", up)}, map[string]string{"a/go.mod": req("a", old), "b/go.mod": req("b", up)}, false},
		{"an added go.mod", map[string]string{"a/go.mod": req("a", old), "b/go.mod": req("b", old)}, map[string]string{"a/go.mod": req("a", old)}, true},
		{"a go.mod moves, same version", map[string]string{"b/go.mod": req("b", up)}, map[string]string{"b/go.mod": req("b", up), "a/go.mod": req("a", old)}, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := &fakeDeps{tree: map[string]map[string]string{"h": c.head, "b": c.base}}
			r := NewDepReader()
			r.Run(context.Background(), f, &Snapshot{Mine: []PR{{URL: "u", Repo: "o/r", HeadOID: "h", BaseOID: "b"}}}, nil)
			es := r.Graph().Edges
			if len(es) != 1 || es[0].Bumped != c.want {
				t.Errorf("edges = %+v, want bumped %v", es, c.want)
			}
		})
	}
}

func TestDepLearnedDir(t *testing.T) {
	// A vanity module path in a folder of a monorepo.
	f := &fakeDeps{
		tree: map[string]map[string]string{
			"hm": {"go/lib/go.mod": "module example.com/lib/v2\n", "go/lib/x.go": "package lib"},
			"ha": {"go.mod": "module github.com/o/app\nrequire example.com/lib/v2 v2.0.0-20261101000000-abcdefabcdef\n"},
		},
		changed: map[string][]string{"hm": {"go/lib/x.go"}},
	}
	snap := &Snapshot{Mine: []PR{
		{URL: "um", Repo: "o/mono", HeadOID: "hm"},
		{URL: "ua", Repo: "o/app", HeadOID: "ha", BaseOID: "ba"},
	}}
	r := NewDepReader()
	r.Run(context.Background(), f, snap, []string{"o"})
	if repo, dir := r.locate("example.com/lib/v2"); repo != "o/mono" || dir != "go/lib/" {
		t.Errorf("locate = %q %q", repo, dir)
	}
	if repo, dir := r.locate("example.com/lib/v2/sub"); repo != "o/mono" || dir != "go/lib/sub/" {
		t.Errorf("locate sub = %q %q", repo, dir)
	}
	if !edgeSet(r.Graph().Edges)["likely o/mono um -> ua"] {
		t.Errorf("edges = %v", edgeSet(r.Graph().Edges))
	}
}

func TestParseGitmodules(t *testing.T) {
	got := parseGitmodules(`# a comment
[submodule "a"]
	path = go/a
	url = https://github.com/o/a
[submodule "b"]
	path = go/b
	url = https://github.com/o/b.git
[core]
	path = not/a/submodule
[submodule "c"]
	url = git@github.com:o2/c.git
	path = go/c
[submodule "d"]
	path = d
	url = ../d
[submodule "e"]
	path = e
	url = ../../o3/e.git
[submodule "f"]
	path = f
	url = https://gitlab.com/o/f
[submodule "g"]
	path = g
	url = ssh://git@github.com/o/g.git
[submodule "h"]
	path = h
	url = ../../../h
`)
	want := map[string]string{
		"go/a": "o/a", "go/b": "o/b", "go/c": "o2/c", "d": "o/d", "e": "o3/e", "f": "", "g": "o/g", "h": "",
	}
	if len(got) != len(want) {
		t.Errorf("submodules = %v", got)
	}
	for p, repo := range want {
		if r := submoduleRepo(got[p], "o/super"); r != repo {
			t.Errorf("%s: %q → %q, want %q", p, got[p], r, repo)
		}
	}
}

const (
	pc21   = "https://github.com/example-org/plugin-sdk/pull/21"
	pcHead = "eeaafdba9cbade557be31def51833915c015d68a"
	pcBase = "1111111111111111111111111111111111111111"
)

// subCase is the live case of api-server#5098: cp-server requires
// plugin-sdk at a tag, and replaces it with the submodule that points
// at the head of plugin-sdk#21.
func subCase(baseLink string) (*Snapshot, *fakeDeps) {
	gitmodules := "[submodule \"go/plugin-sdk\"]\n\tpath = go/plugin-sdk\n\turl = https://github.com/example-org/plugin-sdk\n"
	server := `module github.com/AcmeCorp/api-server/go/cp-server

require (
	github.com/example-org/plugin-sdk/v2 v2.0.0-rc.3
	github.com/AcmeCorp/api-server/go/cp-shared v0.0.0
)

replace (
	github.com/AcmeCorp/api-server/go/cp-shared v0.0.0 => ../cp-shared
	github.com/example-org/plugin-sdk/v2 => ../plugin-sdk
)
`
	files := map[string]string{
		".gitmodules":          gitmodules,
		"go/cp-server/go.mod":  server,
		"go/cp-shared/go.mod":  "module github.com/AcmeCorp/api-server/go/cp-shared\n",
		"go/cp-shared/main.go": "package shared",
	}
	snap := &Snapshot{Mine: []PR{
		{URL: cp5098, Repo: "AcmeCorp/api-server", Number: 5098, HeadOID: "hc", BaseOID: "bc"},
		{URL: pc21, Repo: "example-org/plugin-sdk", Number: 21, HeadOID: pcHead, CreatedAt: time.Date(2026, 11, 25, 0, 0, 0, 0, time.UTC)},
	}}
	f := &fakeDeps{
		tree:    map[string]map[string]string{"hc": files, "bc": files},
		links:   map[string]map[string]string{"hc": {"go/plugin-sdk": pcHead}},
		changed: map[string][]string{pcHead: {"component.go"}},
		pulls:   map[string][]pullRef{"example-org/plugin-sdk@" + pcHead: {{Repo: "example-org/plugin-sdk", Number: 21, URL: pc21, Open: true}}},
	}
	if baseLink != "" {
		f.links["bc"] = map[string]string{"go/plugin-sdk": baseLink}
	}
	return snap, f
}

func TestDepSubmodule(t *testing.T) {
	snap, f := subCase(pcBase)
	r := NewDepReader()
	r.Run(context.Background(), f, snap, []string{"AcmeCorp", "example-org"})
	g := r.Graph()
	want := map[string]bool{
		"repo example-org/plugin-sdk  -> " + cp5098:               true,
		"exact example-org/plugin-sdk " + pc21 + " -> " + cp5098:  true,
		"likely example-org/plugin-sdk " + pc21 + " -> " + cp5098: true,
	}
	if got := edgeSet(g.Edges); !maps.Equal(got, want) {
		t.Errorf("edges = %v, want %v", got, want)
	}
	for _, e := range g.Edges {
		if e.Module != "github.com/example-org/plugin-sdk/v2" || e.Version != pcHead[:12] || e.SHA != pcHead || !e.Bumped {
			t.Errorf("edge = %+v", e)
		}
	}
	if f.pullHits != 1 {
		t.Errorf("commit pulls calls = %d, want 1", f.pullHits)
	}
	var sub Dep
	for _, d := range g.Deps[cp5098] {
		if d.Module == "go/plugin-sdk" {
			sub = d
		}
	}
	if sub.Repo != "example-org/plugin-sdk" || sub.SHA != pcHead || sub.Version != pcHead[:12] {
		t.Errorf("submodule dep = %+v", sub)
	}
}

func TestDepSubmoduleBump(t *testing.T) {
	for _, c := range []struct {
		name, base string
		bumped     bool
	}{
		{"the pointer moves", pcBase, true},
		{"the pointer stays", pcHead, false},
		{"a new submodule", "", true},
	} {
		t.Run(c.name, func(t *testing.T) {
			snap, f := subCase(c.base)
			r := NewDepReader()
			r.Run(context.Background(), f, snap, []string{"AcmeCorp", "example-org"})
			got := edgeSet(r.Graph().Edges)
			if got["likely example-org/plugin-sdk "+pc21+" -> "+cp5098] != c.bumped {
				t.Errorf("edges = %v, want likely %v", got, c.bumped)
			}
			for _, e := range r.Graph().Edges {
				if e.Bumped != c.bumped {
					t.Errorf("edge = %+v, want bumped %v", e, c.bumped)
				}
			}
		})
	}
}

func TestDepBumpFollowsPin(t *testing.T) {
	const (
		v1 = "v0.0.0-20261001000000-aaaaaaaaaaaa"
		v2 = "v0.0.0-20261101000000-bbbbbbbbbbbb"
		v3 = "v0.0.0-20261201000000-cccccccccccc"
	)
	req := func(mod, v, note string) string {
		return "module github.com/o/r/" + mod + "\nrequire github.com/o/dep " + v + note + "\n"
	}
	for _, c := range []struct {
		name       string
		head, base map[string]string
		version    string
	}{
		{"an indirect dep moves", map[string]string{"a/go.mod": req("a", v1, ""), "b/go.mod": req("b", v2, " // indirect")},
			map[string]string{"a/go.mod": req("a", v1, ""), "b/go.mod": req("b", v1, " // indirect")}, v1},
		{"a lower pin moves", map[string]string{"a/go.mod": req("a", v2, ""), "b/go.mod": req("b", v3, "")},
			map[string]string{"a/go.mod": req("a", v1, ""), "b/go.mod": req("b", v3, "")}, v3},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := &fakeDeps{tree: map[string]map[string]string{"h": c.head, "b": c.base}}
			r := NewDepReader()
			r.Run(context.Background(), f, &Snapshot{Mine: []PR{{URL: "u", Repo: "o/r", HeadOID: "h", BaseOID: "b"}}}, nil)
			es := r.Graph().Edges
			if len(es) != 1 || es[0].Version != c.version || es[0].Bumped {
				t.Errorf("edges = %+v, want %s and no bump", es, c.version)
			}
		})
	}
}

func TestDepLocalLoses(t *testing.T) {
	const (
		v1 = "v0.0.0-20261001000000-aaaaaaaaaaaa"
		v2 = "v0.0.0-20261101000000-bbbbbbbbbbbb"
	)
	f := &fakeDeps{tree: map[string]map[string]string{"h": {
		"a/go.mod": "module github.com/o/r/a\nrequire github.com/x/y " + v2 + "\nreplace github.com/x/y => ../../../y\n",
		"b/go.mod": "module github.com/o/r/b\nrequire github.com/x/y " + v1 + "\n",
	}}}
	r := NewDepReader()
	r.Run(context.Background(), f, &Snapshot{Mine: []PR{{URL: "u", Repo: "o/r", HeadOID: "h"}}}, []string{"x"})
	es := r.Graph().Edges
	if len(es) != 1 || es[0].FromRepo != "x/y" || es[0].Version != v1 {
		t.Errorf("edges = %+v", es)
	}
}

func TestDepCutNoBump(t *testing.T) {
	const v1 = "v0.0.0-20261001000000-aaaaaaaaaaaa"
	head, base := map[string]string{}, map[string]string{}
	for i := 1; i <= walkFiles+1; i++ {
		text := fmt.Sprintf("module github.com/o/r/m%02d\nrequire github.com/o/dep %s\n", i, v1)
		base[fmt.Sprintf("m%02d/go.mod", i)] = text
		if i != 1 {
			head[fmt.Sprintf("m%02d/go.mod", i)] = text
		}
	}
	f := &fakeDeps{tree: map[string]map[string]string{"h": head, "b": base}}
	r := NewDepReader()
	r.Run(context.Background(), f, &Snapshot{Mine: []PR{{URL: "u", Repo: "o/r", HeadOID: "h", BaseOID: "b"}}}, nil)
	es := r.Graph().Edges
	if len(es) != 1 || es[0].Bumped {
		t.Errorf("edges = %+v, want one edge and no bump", es)
	}
}

func TestDepTreeCap(t *testing.T) {
	files := map[string]string{}
	for i := range walkTrees + 100 {
		files[fmt.Sprintf("d%03d/x.txt", i)] = fmt.Sprint(i)
	}
	f := &fakeDeps{tree: map[string]map[string]string{"h": files}}
	r := NewDepReader()
	r.Run(context.Background(), f, &Snapshot{Mine: []PR{{URL: "u", Repo: "o/r", HeadOID: "h"}}}, nil)
	if len(f.reads) != walkTrees || !r.listings["h"].cut {
		t.Errorf("read %d trees, cut %v; want %d and a cut", len(f.reads), r.listings["h"].cut, walkTrees)
	}
}

func TestDepBaseGitmodulesFails(t *testing.T) {
	snap, f := subCase(pcHead)
	base := maps.Clone(f.tree["bc"])
	base[".gitmodules"] += "# base\n"
	f.tree["bc"] = base
	r := NewDepReader()
	r.Run(context.Background(), dropBlob{f, base[".gitmodules"]}, snap, []string{"AcmeCorp", "example-org"})
	es := r.Graph().Edges
	if len(es) == 0 {
		t.Fatal("no edges")
	}
	for _, e := range es {
		if e.Bumped || e.Kind == EdgeLikely {
			t.Errorf("edge = %+v: an unread base .gitmodules moves nothing", e)
		}
	}
}

// dropBlob is a fetcher whose blob call fails for one text.
type dropBlob struct {
	*fakeDeps
	drop string
}

func (d dropBlob) readBlobs(ctx context.Context, ats []fileAt) (map[string]fileResult, error) {
	out, err := d.fakeDeps.readBlobs(ctx, ats)
	for oid, res := range out {
		if res.Text == d.drop {
			delete(out, oid)
		}
	}
	return out, err
}

func TestDepTreeErrorRetry(t *testing.T) {
	r := NewDepReader()
	clock := now
	r.now = func() time.Time { return clock }
	lib := "module github.com/o/lib\n"
	f := &fakeDeps{
		tree:     map[string]map[string]string{"ha": {"lib/go.mod": lib}, "hb": {"lib/go.mod": lib}},
		failTree: map[string]bool{"o/a": true},
		failHead: map[string]bool{"hc": true},
	}
	snap := &Snapshot{Mine: []PR{
		{URL: "ua", Repo: "o/a", HeadOID: "ha"},
		{URL: "ub", Repo: "o/b", HeadOID: "hb"},
		{URL: "uc", Repo: "o/c", HeadOID: "hc"},
	}}
	r.Run(context.Background(), f, snap, nil)
	if got := listedFiles(r, "hb"); !slices.Equal(got, []string{"lib/go.mod"}) {
		t.Errorf("o/b files = %v: an error of o/a must not fail o/b", got)
	}
	if !r.listings["hc"].failed {
		t.Fatal("hc did not fail")
	}
	delete(f.failHead, "hc")
	clock = clock.Add(depRetry)
	r.Run(context.Background(), f, snap, nil)
	if r.listings["hc"].failed {
		t.Error("hc was not read again after depRetry")
	}
}

func TestDepLearnOrder(t *testing.T) {
	f := &fakeDeps{tree: map[string]map[string]string{
		"h1": {"new/go.mod": "module example.com/m\n"},
		"b1": {"old/go.mod": "module example.com/m\n"},
		"h2": {"z/go.mod": "module example.com/n\n"},
		"h3": {"a/go.mod": "module example.com/n\n"},
	}}
	prs := []PR{
		{URL: "u1", Repo: "o/r", HeadOID: "h1", BaseOID: "b1"},
		{URL: "u2", Repo: "o/r", HeadOID: "h2"},
		{URL: "u3", Repo: "o/r", HeadOID: "h3"},
	}
	for _, order := range [][]PR{prs, {prs[2], prs[1], prs[0]}} {
		r := NewDepReader()
		r.Run(context.Background(), f, &Snapshot{Mine: order}, nil)
		if _, dir := r.locate("example.com/m"); dir != "old/" {
			t.Errorf("m dir = %q, want the base's", dir)
		}
		if _, dir := r.locate("example.com/n"); dir != "a/" {
			t.Errorf("n dir = %q, want the smallest", dir)
		}
		r.Run(context.Background(), f, &Snapshot{Mine: order[:1]}, nil)
		if _, ok := r.modRepos["example.com/n"]; ok && order[0].URL == "u1" {
			t.Error("modRepos kept a module that no PR has")
		}
	}
}

func TestSubmoduleURLForms(t *testing.T) {
	for u, want := range map[string]string{
		"ssh://github.com/o/a.git":          "o/a",
		"https://user@github.com/o/b":       "o/b",
		"https://www.github.com/o/c":        "o/c",
		"HTTPS://GitHub.com/o/d.git":        "o/d",
		"git@GITHUB.com:o/e.git":            "o/e",
		"ssh://git@github.com:o/f":          "o/f",
		"https://github.com.evil.com/o/g":   "",
		"github.com/o/h":                    "",
		"https://gitlab.com/o/i":            "",
		"https://github.com/o/j/extra/path": "",
	} {
		if got := submoduleRepo(u, "o/super"); got != want {
			t.Errorf("submoduleRepo(%q) = %q, want %q", u, got, want)
		}
	}
}

func TestDepReplaceOutsideRepo(t *testing.T) {
	for _, local := range []string{"/go/plugin-sdk", `..\plugin-sdk`} {
		snap, f := subCase(pcBase)
		files := maps.Clone(f.tree["hc"])
		files["go/cp-server/go.mod"] = strings.Replace(files["go/cp-server/go.mod"], "=> ../plugin-sdk", "=> "+local, 1)
		f.tree["hc"] = files
		r := NewDepReader()
		r.Run(context.Background(), f, snap, []string{"AcmeCorp", "example-org"})
		for _, d := range r.Graph().Deps[cp5098] {
			if d.Module == "github.com/example-org/plugin-sdk/v2" && d.Submodule != "" {
				t.Errorf("%s: replace pins the submodule: %+v", local, d)
			}
		}
	}
}
