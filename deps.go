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
		m.Deps = append(m.Deps, Dep{Module: v.Path, Version: v.Version, SHA: pinSHA(v.Version)})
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

// fileResult is one file at the head of one PR.
type fileResult struct {
	Text    string
	Missing bool
	Err     error
}

// depFetcher is the part of GitHub that the reader uses. Tests use a fake.
type depFetcher interface {
	// readFiles reads the file at path at the head of each PR. The result maps
	// a head SHA to the file. After an error, the result still holds the PRs
	// that it could read, and a PR that is not in it failed.
	readFiles(ctx context.Context, path string, prs []PR) (map[string]fileResult, error)
	// commitPulls lists the PRs that hold a commit, open and closed.
	commitPulls(ctx context.Context, repo, sha string) ([]pullRef, error)
	// pullCards gets the card fields of PRs.
	pullCards(ctx context.Context, refs []pullRef) ([]PR, error)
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

// DepReader reads the manifests of PRs and keeps the dependencies it finds.
// The reader keeps every dependency. The org filter applies when the graph is served.
type DepReader struct {
	parsers []manifestParser
	now     func() time.Time
	running atomic.Bool

	mu        sync.Mutex
	manifests map[string]manifestEntry // head SHA + ":" + file name
	modRepos  map[string]string        // lower-case module path → repo, from the module line of each manifest
	pulls     map[string]pullsEntry    // lower-case repo + "@" + SHA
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
		reached:   map[string]PR{},
		warned:    map[string]bool{},
	}
}

// Run reads the manifests of the PRs in snap that it did not read yet, and
// reads again a manifest whose call failed more than depRetry ago. It looks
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

	r.mu.Lock()
	r.prs = prs
	r.edges = r.buildEdges(prs, snap.Mine)
	missing := r.missingCards(prs)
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

// warnOnce logs a failed call only the first time for key. Its caller holds r.mu.
func (r *DepReader) warnOnce(key, msg string, args ...any) {
	if r.warned[key] {
		return
	}
	r.warned[key] = true
	slog.Warn(msg, args...)
}

func manifestKey(head, file string) string { return head + ":" + file }

func (r *DepReader) readManifests(ctx context.Context, f depFetcher, prs []PR) {
	now := r.now()
	for _, parser := range r.parsers {
		file := parser.File()
		var todo []PR
		heads := map[string]bool{}
		r.mu.Lock()
		for _, p := range prs {
			if p.HeadOID == "" || heads[p.HeadOID] {
				continue
			}
			e, ok := r.manifests[manifestKey(p.HeadOID, file)]
			if !ok || (e.failed && !e.retryAt.IsZero() && !now.Before(e.retryAt)) {
				heads[p.HeadOID] = true
				todo = append(todo, p)
			}
		}
		r.mu.Unlock()
		if len(todo) == 0 {
			continue
		}

		files, err := f.readFiles(ctx, file, todo)
		r.mu.Lock()
		var failed []PR
		for _, p := range todo {
			k := manifestKey(p.HeadOID, file)
			res, ok := files[p.HeadOID]
			if !ok {
				failed = append(failed, p)
				r.manifests[k] = manifestEntry{failed: true, retryAt: now.Add(depRetry)}
				continue
			}
			delete(r.warned, k)
			r.manifests[k] = r.parseOne(parser, p, res)
		}
		if len(failed) > 0 {
			fresh := false
			for _, p := range failed {
				k := manifestKey(p.HeadOID, file)
				fresh = fresh || !r.warned[k]
				r.warned[k] = true
			}
			if fresh {
				slog.Warn("read manifests", "file", file, "prs", len(failed), "err", err)
			}
		}
		r.mu.Unlock()
	}
}

// parseOne parses one file. Its caller holds r.mu.
func (r *DepReader) parseOne(parser manifestParser, p PR, res fileResult) manifestEntry {
	switch {
	case res.Missing:
		return manifestEntry{}
	case res.Err != nil:
		slog.Warn("read manifest", "pr", p.URL, "file", parser.File(), "err", res.Err)
		return manifestEntry{failed: true}
	}
	m, err := parser.Parse([]byte(res.Text))
	if err != nil {
		slog.Warn("parse manifest", "pr", p.URL, "file", parser.File(), "err", err)
		return manifestEntry{failed: true}
	}
	if m.Module != "" {
		r.modRepos[strings.ToLower(m.Module)] = p.Repo
	}
	return manifestEntry{Manifest: m}
}

// repoOf maps a module path to its repo. A module line that honk read wins
// over the path, because a module can name a repo that does not exist. Its
// caller holds r.mu.
func (r *DepReader) repoOf(mod string) string {
	p := strings.ToLower(mod)
	for {
		if repo, ok := r.modRepos[p]; ok {
			return repo
		}
		i := strings.LastIndex(p, "/")
		if i < 0 {
			break
		}
		p = p[:i]
	}
	return repoFromPath(mod)
}

// deps gives the deps of all manifests of a PR. Its caller holds r.mu.
func (r *DepReader) deps(p PR) []Dep {
	var out []Dep
	for _, parser := range r.parsers {
		out = append(out, r.manifests[manifestKey(p.HeadOID, parser.File())].Deps...)
	}
	return out
}

func pullsKey(repo, sha string) string { return strings.ToLower(repo) + "@" + sha }

func (r *DepReader) readPulls(ctx context.Context, f depFetcher, prs []PR, orgs []string) {
	type pin struct{ repo, sha string }
	now := r.now()
	var todo []pin
	r.mu.Lock()
	seen := map[string]bool{}
	for _, p := range prs {
		for _, d := range r.deps(p) {
			repo := r.repoOf(d.Module)
			if d.SHA == "" || !validRepo(repo) || strings.EqualFold(repo, p.Repo) || !containsFold(orgs, repoOwner(repo)) {
				continue
			}
			k := pullsKey(repo, d.SHA)
			if e, ok := r.pulls[k]; seen[k] || (ok && now.Before(e.expires)) {
				continue
			}
			seen[k] = true
			todo = append(todo, pin{repo, d.SHA})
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
		for _, d := range r.deps(p) {
			repo := r.repoOf(d.Module)
			if d.SHA == "" || repo == "" || strings.EqualFold(repo, p.Repo) {
				continue
			}
			if c, ok := canon[strings.ToLower(repo)]; ok {
				repo = c
			}
			e := DepEdge{Kind: EdgeRepo, Module: d.Module, Version: d.Version, SHA: d.SHA, FromRepo: repo, ToRepo: p.Repo, ToPR: p.URL}
			add(e)
			for _, ref := range r.pulls[pullsKey(repo, d.SHA)].open {
				e.Kind, e.FromPR = EdgeExact, ref.URL
				add(e)
			}
			for _, m := range mine {
				if strings.EqualFold(m.Repo, repo) {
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
			d.Repo = r.repoOf(d.Module)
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

func (g githubDeps) readFiles(ctx context.Context, path string, prs []PR) (map[string]fileResult, error) {
	out := map[string]fileResult{}
	var errs []error
	for batch := range slices.Chunk(prs, depBatch) {
		var q strings.Builder
		vars := map[string]any{"path": path}
		q.WriteString("query($path: String!")
		for i, p := range batch {
			owner, name, _ := strings.Cut(p.Repo, "/")
			vars[fmt.Sprintf("o%d", i)], vars[fmt.Sprintf("n%d", i)], vars[fmt.Sprintf("s%d", i)] = owner, name, p.HeadOID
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
				res.Err = fmt.Errorf("cannot find commit %s", p.HeadOID)
			case repo.Object.File == nil:
				res.Missing = true
			case repo.Object.File.Object == nil || repo.Object.File.Object.Text == nil:
				res.Err = fmt.Errorf("%s is not a text file", path)
			case repo.Object.File.Object.IsTruncated:
				res.Err = fmt.Errorf("%s is too large", path)
			default:
				res.Text = *repo.Object.File.Object.Text
			}
			out[p.HeadOID] = res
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
