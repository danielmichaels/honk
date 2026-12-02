package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/mod/modfile"
	"golang.org/x/mod/module"
	"golang.org/x/mod/semver"
)

// The dependency reader finds PRs that wait on other PRs. A PR's go.mod pins
// each repo it waits on by a pseudo-version, and a pseudo-version holds a
// commit SHA. The reader turns each pin into candidate edges of a graph.

// Dep is one requirement in a manifest, after replace directives.
type Dep struct {
	Module  string `json:"module"`
	Version string `json:"version"`
	SHA     string `json:"sha,omitempty"`  // the commit of a pseudo-version; empty for a tag
	Repo    string `json:"repo,omitempty"` // owner/name; set by Graph, empty when honk cannot map the module to a repo
	// Indirect marks a dep of a dep. It makes no edge, but it counts at the
	// base, so a dep that turns direct at the same version is not a bump.
	Indirect bool `json:"indirect,omitempty"`
}

// Manifest is what a parser gets from one manifest file.
type Manifest struct {
	Module string // the name the file declares for its own module
	Deps   []Dep
}

// manifestParser reads one kind of manifest, such as go.mod.
type manifestParser interface {
	File() string
	Parse(data []byte) (Manifest, error)
}

type goModParser struct{}

func (goModParser) File() string { return "go.mod" }

func (goModParser) Parse(data []byte) (Manifest, error) {
	f, err := modfile.Parse("go.mod", data, nil)
	if err != nil {
		return Manifest{}, err
	}
	var m Manifest
	if f.Module != nil {
		m.Module = f.Module.Mod.Path
	}
	for _, r := range f.Require {
		v := r.Mod
		// A replace to a local path has no version, and honk does not follow it.
		if rep := findReplace(f.Replace, v); rep != nil && rep.New.Version != "" {
			v = rep.New
		}
		m.Deps = append(m.Deps, Dep{Module: v.Path, Version: v.Version, SHA: pinSHA(v.Version), Indirect: r.Indirect})
	}
	return m, nil
}

// findReplace finds the replace for v. As in Go, a replace that names a
// version wins over one that does not.
func findReplace(reps []*modfile.Replace, v module.Version) *modfile.Replace {
	var bare *modfile.Replace
	for _, rep := range reps {
		switch {
		case rep.Old.Path != v.Path:
		case rep.Old.Version == v.Version:
			return rep
		case rep.Old.Version == "" && bare == nil:
			bare = rep
		}
	}
	return bare
}

// pinSHA gives the short commit SHA in a pseudo-version, or "" for any other version.
func pinSHA(v string) string {
	if !module.IsPseudoVersion(v) {
		return ""
	}
	rev, err := module.PseudoVersionRev(v)
	if err != nil {
		return ""
	}
	return rev
}

// repoFromPath gives owner/name for a github.com module path. A /v2 suffix
// or a subpackage maps to the same repo. Other hosts, vanity paths and
// gopkg.in give "".
func repoFromPath(mod string) string {
	rest, ok := strings.CutPrefix(mod, "github.com/")
	if !ok {
		return ""
	}
	parts := strings.SplitN(rest, "/", 3)
	if len(parts) < 2 || parts[0] == "" || parts[1] == "" {
		return ""
	}
	return parts[0] + "/" + parts[1]
}

// validRepo reports whether repo is owner/name with only the characters
// that GitHub allows, so it is safe in a URL path.
func validRepo(repo string) bool {
	owner, name, ok := strings.Cut(repo, "/")
	return ok && validRepoPart(owner) && validRepoPart(name)
}

func validRepoPart(s string) bool {
	if s == "" || s == "." || s == ".." {
		return false
	}
	for _, c := range s {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '.' || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

func repoOwner(repo string) string {
	owner, _, _ := strings.Cut(repo, "/")
	return owner
}

// EdgeKind says how sure honk is that a PR waits on another.
type EdgeKind string

const (
	EdgeRepo   EdgeKind = "repo"   // the dependency repo → the dependent PR's repo
	EdgeExact  EdgeKind = "exact"  // an open PR that holds the pinned SHA → the dependent PR
	EdgeLikely EdgeKind = "likely" // one of your open PRs in the dependency repo → the dependent PR
)

// DepEdge is one candidate edge. It always points from the dependency to the
// PR that depends on it.
type DepEdge struct {
	Kind     EdgeKind `json:"kind"`
	Module   string   `json:"module"`
	Version  string   `json:"version"`
	SHA      string   `json:"sha"`
	FromRepo string   `json:"from_repo"`
	FromPR   string   `json:"from_pr,omitempty"` // a PR URL; empty for a repo edge
	ToRepo   string   `json:"to_repo"`
	ToPR     string   `json:"to_pr"`
	Bumped   bool     `json:"bumped,omitempty"` // the dependent PR adds the module or moves its version up
}

// DepGraph is what the reader knows after its last run.
type DepGraph struct {
	Deps    map[string][]Dep // PR URL → the deps of its manifests
	Edges   []DepEdge
	Reached map[string]PR // PR URL → card fields of a PR that an edge reaches and the snapshot does not hold
}

// ForOrgs keeps only the dependencies whose repo owner is one of orgs.
func (g DepGraph) ForOrgs(orgs []string) DepGraph {
	out := DepGraph{Deps: map[string][]Dep{}, Reached: map[string]PR{}}
	for u, deps := range g.Deps {
		var keep []Dep
		for _, d := range deps {
			if d.Repo != "" && containsFold(orgs, repoOwner(d.Repo)) {
				keep = append(keep, d)
			}
		}
		if len(keep) > 0 {
			out.Deps[u] = keep
		}
	}
	for _, e := range g.Edges {
		if !containsFold(orgs, repoOwner(e.FromRepo)) {
			continue
		}
		out.Edges = append(out.Edges, e)
		if p, ok := g.Reached[e.FromPR]; ok {
			out.Reached[e.FromPR] = p
		}
	}
	return out
}

// pullRef is a PR that holds a commit.
type pullRef struct {
	Repo   string
	Number int
	URL    string
	Open   bool
}

// fileAt is a commit of a repo to read a file at.
type fileAt struct {
	Repo string
	OID  string
	PR   string // the URL of the PR that the commit is the head or base of, for logs
}

// fileResult is one file at one commit.
type fileResult struct {
	Text    string
	Missing bool
	Err     error
}

// depFetcher is the part of GitHub that the reader uses. Tests use a fake.
type depFetcher interface {
	// readFiles reads the file at path at each commit. The result maps an OID
	// to the file. After an error, the result still holds the commits that it
	// could read, and a commit that is not in it failed.
	readFiles(ctx context.Context, path string, at []fileAt) (map[string]fileResult, error)
	// commitPulls lists the PRs that hold a commit, open and closed.
	commitPulls(ctx context.Context, repo, sha string) ([]pullRef, error)
	// pullCards gets the card fields of PRs.
	pullCards(ctx context.Context, refs []pullRef) ([]PR, error)
	// prFiles lists the files that each PR changes. The result maps a head
	// SHA to the list. A PR that is not in it failed.
	prFiles(ctx context.Context, prs []PR) (map[string]fileList, error)
}

// fileList is the files that a PR changes.
type fileList struct {
	Paths     []string
	Truncated bool // GitHub gave only the first page
}

// touches reports whether the PR changes a file in dir, a folder such as
// "go/cp-shared/". Every file is in the root folder "". A truncated list
// can hold a file in any folder.
func (l fileList) touches(dir string) bool {
	if dir == "" || l.Truncated {
		return true
	}
	return slices.ContainsFunc(l.Paths, func(p string) bool { return strings.HasPrefix(p, dir) })
}

// depRetry is how long honk keeps the PRs that hold a commit, and how long it
// waits after a failed call before it tries again.
const depRetry = 10 * time.Minute

type manifestEntry struct {
	Manifest
	failed  bool
	retryAt time.Time // zero means honk never reads the file again
}

type pullsEntry struct {
	open    []pullRef
	expires time.Time
}

type filesEntry struct {
	fileList
	failed  bool
	retryAt time.Time
}

// DepReader reads the manifests of PRs and keeps the dependencies it finds.
// The reader keeps every dependency. The org filter applies when the graph is served.
type DepReader struct {
	parsers []manifestParser
	now     func() time.Time
	running atomic.Bool

	mu        sync.Mutex
	manifests map[string]manifestEntry // commit OID + ":" + file name, for the head and the base of each PR
	modRepos  map[string]string        // lower-case module path → repo, from the module line of each manifest
	pulls     map[string]pullsEntry    // lower-case repo + "@" + SHA
	files     map[string]filesEntry    // head SHA of one of your PRs in a dependency repo
	prs       []PR                     // the PRs of the last snapshot
	reached   map[string]PR
	edges     []DepEdge
	warned    map[string]bool // keys of failed calls that logged; a success clears the key
}

func NewDepReader() *DepReader {
	return &DepReader{
		parsers:   []manifestParser{goModParser{}},
		now:       time.Now,
		manifests: map[string]manifestEntry{},
		modRepos:  map[string]string{},
		pulls:     map[string]pullsEntry{},
		files:     map[string]filesEntry{},
		reached:   map[string]PR{},
		warned:    map[string]bool{},
	}
}

// Run reads the manifests at the head and the base of the PRs in snap that it
// did not read yet, and reads again a manifest whose call failed more than
// depRetry ago. It lists the files that your PRs in dependency repos change. It looks
// up the PRs that hold a pinned commit only for repos whose owner is one of
// orgs, and only when the cached answer is older than depRetry. Then it builds
// the edges again from the cache, and gets the cards of the reached PRs. A
// failure only logs. When a run is still busy, Run does nothing.
func (r *DepReader) Run(ctx context.Context, f depFetcher, snap *Snapshot, orgs []string) {
	if !r.running.CompareAndSwap(false, true) {
		return
	}
	defer r.running.Store(false)

	prs := snapshotPRs(snap)
	r.readManifests(ctx, f, prs)
	r.readPulls(ctx, f, prs, orgs)
	r.readFileLists(ctx, f, prs, snap.Mine, orgs)

	r.mu.Lock()
	r.prs = prs
	r.edges = r.buildEdges(prs, snap.Mine)
	missing := r.missingCards(prs)
	r.prune(prs, snap.Mine)
	r.mu.Unlock()

	r.readCards(ctx, f, missing)
}

// snapshotPRs gives each PR of the snapshot once.
func snapshotPRs(snap *Snapshot) []PR {
	var out []PR
	seen := map[string]bool{}
	for _, set := range [][]PR{snap.ReviewRequests, snap.Reviewed, snap.Mine} {
		for _, p := range set {
			if !seen[p.URL] {
				seen[p.URL] = true
				out = append(out, p)
			}
		}
	}
	return out
}

// prune drops the cache entries that no PR of the snapshot uses, and their
// log-once marks. A PR that comes back is read again. Its caller holds r.mu.
func (r *DepReader) prune(prs, mine []PR) {
	used := map[string]bool{"files": true}
	depRepos := map[string]bool{}
	for _, p := range prs {
		for _, parser := range r.parsers {
			used[manifestKey(p.HeadOID, parser.File())] = true
			used[manifestKey(p.BaseOID, parser.File())] = true
		}
		for _, pn := range r.pins(p) {
			used[pullsKey(pn.repo, pn.SHA)] = true
			depRepos[strings.ToLower(pn.repo)] = true
		}
	}
	for _, m := range mine {
		if depRepos[strings.ToLower(m.Repo)] {
			used[m.HeadOID] = true
		}
	}
	for k := range r.manifests {
		if !used[k] {
			delete(r.manifests, k)
		}
	}
	for k := range r.pulls {
		if !used[k] {
			delete(r.pulls, k)
		}
	}
	for k := range r.files {
		if !used[k] {
			delete(r.files, k)
		}
	}
	for k := range r.warned {
		if !used[k] {
			delete(r.warned, k)
		}
	}
}

// warnOnce logs a failed call only the first time for key. Its caller holds r.mu.
func (r *DepReader) warnOnce(key, msg string, args ...any) {
	if r.warned[key] {
		return
	}
	r.warned[key] = true
	slog.Warn(msg, args...)
}

func manifestKey(oid, file string) string { return oid + ":" + file }

func (r *DepReader) readManifests(ctx context.Context, f depFetcher, prs []PR) {
	now := r.now()
	for _, parser := range r.parsers {
		file := parser.File()
		var todo []fileAt
		oids := map[string]bool{}
		r.mu.Lock()
		for _, p := range prs {
			for _, oid := range []string{p.HeadOID, p.BaseOID} {
				if oid == "" || oids[oid] {
					continue
				}
				e, ok := r.manifests[manifestKey(oid, file)]
				if !ok || (e.failed && !e.retryAt.IsZero() && !now.Before(e.retryAt)) {
					oids[oid] = true
					todo = append(todo, fileAt{Repo: p.Repo, OID: oid, PR: p.URL})
				}
			}
		}
		r.mu.Unlock()
		if len(todo) == 0 {
			continue
		}

		files, err := f.readFiles(ctx, file, todo)
		r.mu.Lock()
		var failed []fileAt
		for _, at := range todo {
			k := manifestKey(at.OID, file)
			res, ok := files[at.OID]
			if !ok {
				failed = append(failed, at)
				r.manifests[k] = manifestEntry{failed: true, retryAt: now.Add(depRetry)}
				continue
			}
			delete(r.warned, k)
			r.manifests[k] = r.parseOne(parser, at, res)
		}
		if len(failed) > 0 {
			fresh := false
			for _, at := range failed {
				k := manifestKey(at.OID, file)
				fresh = fresh || !r.warned[k]
				r.warned[k] = true
			}
			if fresh {
				slog.Warn("read manifests", "file", file, "commits", len(failed), "err", err)
			}
		}
		r.mu.Unlock()
	}
}

// parseOne parses one file. Its caller holds r.mu.
func (r *DepReader) parseOne(parser manifestParser, at fileAt, res fileResult) manifestEntry {
	switch {
	case res.Missing:
		return manifestEntry{}
	case res.Err != nil:
		slog.Warn("read manifest", "pr", at.PR, "oid", at.OID, "file", parser.File(), "err", res.Err)
		return manifestEntry{failed: true}
	}
	m, err := parser.Parse([]byte(res.Text))
	if err != nil {
		slog.Warn("parse manifest", "pr", at.PR, "oid", at.OID, "file", parser.File(), "err", err)
		return manifestEntry{failed: true}
	}
	if m.Module != "" {
		r.modRepos[strings.ToLower(m.Module)] = at.Repo
	}
	return manifestEntry{Manifest: m}
}

// locate maps a module path to its repo and to the module's folder in that
// repo. A module line that honk read wins over the path, because a module
// can name a repo that does not exist. Its caller holds r.mu.
func (r *DepReader) locate(mod string) (repo, dir string) {
	p := strings.ToLower(mod)
	for {
		if repo, ok := r.modRepos[p]; ok {
			return repo, moduleDir(mod, len(p))
		}
		i := strings.LastIndex(p, "/")
		if i < 0 {
			break
		}
		p = p[:i]
	}
	repo = repoFromPath(mod)
	if repo == "" {
		return "", ""
	}
	return repo, moduleDir(mod, len("github.com/")+len(repo))
}

// moduleDir gives the folder of mod in its repo, as "go/cp-shared/", when
// mod[:root] is the path of the repo's root. A root module gives "". A major
// version suffix such as /v2 can be a branch and not a folder, so honk drops it.
func moduleDir(mod string, root int) string {
	parts := strings.Split(strings.Trim(mod[root:], "/"), "/")
	if last := parts[len(parts)-1]; len(last) > 1 && last[0] == 'v' && strings.Trim(last[1:], "0123456789") == "" {
		parts = parts[:len(parts)-1]
	}
	dir := strings.Join(parts, "/")
	if dir == "" {
		return ""
	}
	return dir + "/"
}

// deps gives the deps of all manifests of a PR's head. Its caller holds r.mu.
func (r *DepReader) deps(p PR) []Dep {
	out, _ := r.depsAt(p.HeadOID)
	return out
}

// depsAt gives the deps of all manifests at a commit. ok is false when honk
// did not read a manifest there. Its caller holds r.mu.
func (r *DepReader) depsAt(oid string) (deps []Dep, ok bool) {
	if oid == "" {
		return nil, false
	}
	for _, parser := range r.parsers {
		e, read := r.manifests[manifestKey(oid, parser.File())]
		if !read || e.failed {
			return nil, false
		}
		deps = append(deps, e.Deps...)
	}
	return deps, true
}

// bumped reports whether d, a dep at a PR's head, is new or has a higher
// version than at the base. The base is the tip of the base branch, so a
// base that moved past the head does not count as a bump.
func bumped(d Dep, base []Dep) bool {
	for _, b := range base {
		if b.Module == d.Module {
			return semver.Compare(d.Version, b.Version) > 0
		}
	}
	return true
}

// pin is a dep that can make an edge: a commit of a module in another repo.
type pin struct {
	Dep
	bumped bool
	repo   string
	dir    string    // the module's folder in repo
	at     time.Time // the commit time in the pseudo-version
}

// pins gives the deps of p that can make edges. A tag is a release, so no
// PR waits on it. A module in p's own repo is p's own code. An indirect dep
// is a dep of a dep, which p does not pin for its own code. Its caller holds r.mu.
func (r *DepReader) pins(p PR) []pin {
	var out []pin
	base, known := r.depsAt(p.BaseOID)
	for _, d := range r.deps(p) {
		repo, dir := r.locate(d.Module)
		if d.SHA == "" || d.Indirect || repo == "" || strings.EqualFold(repo, p.Repo) {
			continue
		}
		at, _ := module.PseudoVersionTime(d.Version)
		out = append(out, pin{Dep: d, bumped: known && bumped(d, base), repo: repo, dir: dir, at: at})
	}
	return out
}

func pullsKey(repo, sha string) string { return strings.ToLower(repo) + "@" + sha }

func (r *DepReader) readPulls(ctx context.Context, f depFetcher, prs []PR, orgs []string) {
	type ask struct{ repo, sha string }
	now := r.now()
	var todo []ask
	r.mu.Lock()
	seen := map[string]bool{}
	for _, p := range prs {
		for _, pn := range r.pins(p) {
			if !validRepo(pn.repo) || !containsFold(orgs, repoOwner(pn.repo)) {
				continue
			}
			k := pullsKey(pn.repo, pn.SHA)
			if e, ok := r.pulls[k]; seen[k] || (ok && now.Before(e.expires)) {
				continue
			}
			seen[k] = true
			todo = append(todo, ask{pn.repo, pn.SHA})
		}
	}
	r.mu.Unlock()

	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)
	for _, pn := range todo {
		wg.Go(func() {
			sem <- struct{}{}
			defer func() { <-sem }()
			refs, err := f.commitPulls(ctx, pn.repo, pn.sha)
			var open []pullRef
			for _, ref := range refs {
				if ref.Open {
					open = append(open, ref)
				}
			}
			k := pullsKey(pn.repo, pn.sha)
			r.mu.Lock()
			if err != nil {
				r.warnOnce(k, "commit pulls", "repo", pn.repo, "sha", pn.sha, "err", err)
			} else {
				delete(r.warned, k)
			}
			r.pulls[k] = pullsEntry{open: open, expires: now.Add(depRetry)}
			r.mu.Unlock()
		})
	}
	wg.Wait()
}

// readFileLists lists the files that your PRs in dependency repos change,
// for the repos whose owner is one of orgs. A list is kept by head SHA, and a
// failed call is tried again after depRetry.
func (r *DepReader) readFileLists(ctx context.Context, f depFetcher, prs, mine []PR, orgs []string) {
	now := r.now()
	var todo []PR
	r.mu.Lock()
	depRepos := map[string]bool{}
	for _, p := range prs {
		for _, pn := range r.pins(p) {
			if validRepo(pn.repo) && containsFold(orgs, repoOwner(pn.repo)) {
				depRepos[strings.ToLower(pn.repo)] = true
			}
		}
	}
	heads := map[string]bool{}
	for _, m := range mine {
		if m.HeadOID == "" || heads[m.HeadOID] || !depRepos[strings.ToLower(m.Repo)] {
			continue
		}
		e, ok := r.files[m.HeadOID]
		if !ok || (e.failed && !now.Before(e.retryAt)) {
			heads[m.HeadOID] = true
			todo = append(todo, m)
		}
	}
	r.mu.Unlock()
	if len(todo) == 0 {
		return
	}

	lists, err := f.prFiles(ctx, todo)
	r.mu.Lock()
	defer r.mu.Unlock()
	var failed int
	for _, m := range todo {
		l, ok := lists[m.HeadOID]
		if !ok {
			failed++
			r.files[m.HeadOID] = filesEntry{failed: true, retryAt: now.Add(depRetry)}
			continue
		}
		r.files[m.HeadOID] = filesEntry{fileList: l}
	}
	if failed > 0 {
		r.warnOnce("files", "pr files", "prs", failed, "err", err)
	} else {
		delete(r.warned, "files")
	}
}

// pinGrace is how long before a PR opens its commits can be. You often
// commit, push and pin, and open the PR later.
const pinGrace = 14 * 24 * time.Hour

// likely reports whether m, one of your PRs in the repo of pn, can be the PR
// that pn waits on. The dependent PR must bump the module, as a PR that
// waits on new code moves its pin. A PR that opened long after the pinned
// commit did not make it, and a PR that does not change the module's folder
// does not change the module. Its caller holds r.mu.
func (r *DepReader) likely(m PR, pn pin) bool {
	if !pn.bumped || (!m.CreatedAt.IsZero() && pn.at.Before(m.CreatedAt.Add(-pinGrace))) {
		return false
	}
	e, ok := r.files[m.HeadOID]
	return ok && !e.failed && e.touches(pn.dir)
}

// buildEdges makes the candidate edges of each pin. It does not filter by org.
// Its caller holds r.mu.
func (r *DepReader) buildEdges(prs, mine []PR) []DepEdge {
	canon := map[string]string{}
	for _, p := range prs {
		canon[strings.ToLower(p.Repo)] = p.Repo
	}
	var out []DepEdge
	seen := map[DepEdge]bool{}
	add := func(e DepEdge) {
		k := DepEdge{Kind: e.Kind, FromRepo: strings.ToLower(e.FromRepo), FromPR: e.FromPR, ToPR: e.ToPR}
		if e.FromPR == e.ToPR || seen[k] {
			return
		}
		seen[k] = true
		out = append(out, e)
	}
	for _, p := range prs {
		for _, pn := range r.pins(p) {
			repo := pn.repo
			if c, ok := canon[strings.ToLower(repo)]; ok {
				repo = c
			}
			e := DepEdge{Kind: EdgeRepo, Module: pn.Module, Version: pn.Version, SHA: pn.SHA, FromRepo: repo, ToRepo: p.Repo, ToPR: p.URL, Bumped: pn.bumped}
			add(e)
			for _, ref := range r.pulls[pullsKey(repo, pn.SHA)].open {
				e.Kind, e.FromPR = EdgeExact, ref.URL
				add(e)
			}
			for _, m := range mine {
				if strings.EqualFold(m.Repo, repo) && r.likely(m, pn) {
					e.Kind, e.FromPR = EdgeLikely, m.URL
					add(e)
				}
			}
		}
	}
	return out
}

// missingCards lists the PRs that edges reach and the snapshot does not hold.
// Its caller holds r.mu.
func (r *DepReader) missingCards(prs []PR) []pullRef {
	inSnap := map[string]bool{}
	for _, p := range prs {
		inSnap[p.URL] = true
	}
	var out []pullRef
	seen := map[string]bool{}
	for _, e := range r.edges {
		if e.Kind != EdgeExact || inSnap[e.FromPR] || seen[e.FromPR] {
			continue
		}
		seen[e.FromPR] = true
		for _, ref := range r.pulls[pullsKey(e.FromRepo, e.SHA)].open {
			if ref.URL == e.FromPR {
				out = append(out, ref)
				break
			}
		}
	}
	return out
}

// readCards gets fresh card fields for the reached PRs. After a failure it
// keeps the cards of the last run.
func (r *DepReader) readCards(ctx context.Context, f depFetcher, refs []pullRef) {
	var cards []PR
	var err error
	if len(refs) > 0 {
		if cards, err = f.pullCards(ctx, refs); err != nil {
			slog.Warn("reached PR cards", "prs", len(refs), "err", err)
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	next := map[string]PR{}
	for _, ref := range refs {
		if p, ok := r.reached[ref.URL]; ok {
			next[ref.URL] = p
		}
	}
	for _, p := range cards {
		next[p.URL] = p
	}
	r.reached = next
}

// Graph gives a copy of what the last run found, with the repo of each dep
// mapped by what honk knows now.
func (r *DepReader) Graph() DepGraph {
	r.mu.Lock()
	defer r.mu.Unlock()
	g := DepGraph{Deps: map[string][]Dep{}, Edges: slices.Clone(r.edges), Reached: maps.Clone(r.reached)}
	for _, p := range r.prs {
		deps := r.deps(p)
		if len(deps) == 0 {
			continue
		}
		out := make([]Dep, len(deps))
		for i, d := range deps {
			d.Repo, _ = r.locate(d.Module)
			out[i] = d
		}
		g.Deps[p.URL] = out
	}
	return g
}

// depBatch is how many PRs go in one GraphQL call.
const depBatch = 50

// githubDeps reads dependencies from GitHub with a Client.
type githubDeps struct{ c *Client }

func (g githubDeps) readFiles(ctx context.Context, path string, ats []fileAt) (map[string]fileResult, error) {
	out := map[string]fileResult{}
	var errs []error
	for batch := range slices.Chunk(ats, depBatch) {
		var q strings.Builder
		vars := map[string]any{"path": path}
		q.WriteString("query($path: String!")
		for i, p := range batch {
			owner, name, _ := strings.Cut(p.Repo, "/")
			vars[fmt.Sprintf("o%d", i)], vars[fmt.Sprintf("n%d", i)], vars[fmt.Sprintf("s%d", i)] = owner, name, p.OID
			fmt.Fprintf(&q, ", $o%d: String!, $n%d: String!, $s%d: GitObjectID!", i, i, i)
		}
		q.WriteString(") {")
		for i := range batch {
			fmt.Fprintf(&q, " p%d: repository(owner: $o%d, name: $n%d) { object(oid: $s%d) { ... on Commit { file(path: $path) { object { ... on Blob { text isTruncated } } } } } }", i, i, i, i)
		}
		q.WriteString(" }")

		var data map[string]*struct {
			Object *struct {
				File *struct {
					Object *struct {
						Text        *string `json:"text"`
						IsTruncated bool    `json:"isTruncated"`
					} `json:"object"`
				} `json:"file"`
			} `json:"object"`
		}
		if err := g.c.graphql(ctx, q.String(), vars, &data); err != nil {
			errs = append(errs, err)
			continue
		}
		for i, p := range batch {
			repo := data[fmt.Sprintf("p%d", i)]
			var res fileResult
			switch {
			case repo == nil:
				res.Err = fmt.Errorf("cannot read repo %s", p.Repo)
			case repo.Object == nil:
				res.Err = fmt.Errorf("cannot find commit %s", p.OID)
			case repo.Object.File == nil:
				res.Missing = true
			case repo.Object.File.Object == nil || repo.Object.File.Object.Text == nil:
				res.Err = fmt.Errorf("%s is not a text file", path)
			case repo.Object.File.Object.IsTruncated:
				res.Err = fmt.Errorf("%s is too large", path)
			default:
				res.Text = *repo.Object.File.Object.Text
			}
			out[p.OID] = res
		}
	}
	return out, errors.Join(errs...)
}

func (g githubDeps) commitPulls(ctx context.Context, repo, sha string) ([]pullRef, error) {
	owner, name, _ := strings.Cut(repo, "/")
	u := fmt.Sprintf("%s/repos/%s/%s/commits/%s/pulls?per_page=100", apiBase, url.PathEscape(owner), url.PathEscape(name), url.PathEscape(sha))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	raw, err := g.c.do(req)
	if err != nil {
		return nil, err
	}
	var pulls []struct {
		Number  int    `json:"number"`
		State   string `json:"state"`
		HTMLURL string `json:"html_url"`
		Base    struct {
			Repo struct {
				FullName string `json:"full_name"`
			} `json:"repo"`
		} `json:"base"`
	}
	if err := json.Unmarshal(raw, &pulls); err != nil {
		return nil, fmt.Errorf("decode commit pulls: %w", err)
	}
	out := make([]pullRef, 0, len(pulls))
	for _, p := range pulls {
		out = append(out, pullRef{Repo: p.Base.Repo.FullName, Number: p.Number, URL: p.HTMLURL, Open: p.State == "open"})
	}
	return out, nil
}

func (g githubDeps) pullCards(ctx context.Context, refs []pullRef) ([]PR, error) {
	var out []PR
	for batch := range slices.Chunk(refs, depBatch) {
		var q strings.Builder
		vars := map[string]any{}
		q.WriteString("query(")
		for i, ref := range batch {
			owner, name, _ := strings.Cut(ref.Repo, "/")
			vars[fmt.Sprintf("o%d", i)], vars[fmt.Sprintf("n%d", i)], vars[fmt.Sprintf("x%d", i)] = owner, name, ref.Number
			fmt.Fprintf(&q, "$o%d: String!, $n%d: String!, $x%d: Int!, ", i, i, i)
		}
		q.WriteString(") {")
		for i := range batch {
			fmt.Fprintf(&q, " p%d: repository(owner: $o%d, name: $n%d) { pullRequest(number: $x%d) { ...pr } }", i, i, i, i)
		}
		q.WriteString(" }")
		q.WriteString(prFields)

		var data map[string]*struct {
			PullRequest *gqlPR `json:"pullRequest"`
		}
		if err := g.c.graphql(ctx, q.String(), vars, &data); err != nil {
			return out, err
		}
		for _, repo := range data {
			if repo != nil && repo.PullRequest != nil {
				out = append(out, repo.PullRequest.toPR())
			}
		}
	}
	return out, nil
}

// prFilesPage is how many changed files honk reads of one PR. A PR that
// changes more counts as changing every folder.
const prFilesPage = 100

func (g githubDeps) prFiles(ctx context.Context, prs []PR) (map[string]fileList, error) {
	out := map[string]fileList{}
	var errs []error
	for batch := range slices.Chunk(prs, depBatch) {
		var q strings.Builder
		vars := map[string]any{}
		q.WriteString("query(")
		for i, p := range batch {
			owner, name, _ := strings.Cut(p.Repo, "/")
			vars[fmt.Sprintf("o%d", i)], vars[fmt.Sprintf("n%d", i)], vars[fmt.Sprintf("x%d", i)] = owner, name, p.Number
			fmt.Fprintf(&q, "$o%d: String!, $n%d: String!, $x%d: Int!, ", i, i, i)
		}
		q.WriteString(") {")
		for i := range batch {
			fmt.Fprintf(&q, " p%d: repository(owner: $o%d, name: $n%d) { pullRequest(number: $x%d) { files(first: %d) { nodes { path } pageInfo { hasNextPage } } } }", i, i, i, i, prFilesPage)
		}
		q.WriteString(" }")

		var data map[string]*struct {
			PullRequest *struct {
				Files *struct {
					Nodes []struct {
						Path string `json:"path"`
					} `json:"nodes"`
					PageInfo struct {
						HasNextPage bool `json:"hasNextPage"`
					} `json:"pageInfo"`
				} `json:"files"`
			} `json:"pullRequest"`
		}
		if err := g.c.graphql(ctx, q.String(), vars, &data); err != nil {
			errs = append(errs, err)
			continue
		}
		for i, p := range batch {
			repo := data[fmt.Sprintf("p%d", i)]
			if repo == nil || repo.PullRequest == nil {
				continue
			}
			// GitHub gives no list for a PR too large to diff.
			files := repo.PullRequest.Files
			if files == nil {
				out[p.HeadOID] = fileList{Truncated: true}
				continue
			}
			l := fileList{Truncated: files.PageInfo.HasNextPage}
			for _, n := range files.Nodes {
				l.Paths = append(l.Paths, n.Path)
			}
			out[p.HeadOID] = l
		}
	}
	return out, errors.Join(errs...)
}
